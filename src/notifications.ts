import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { approvalCreated, approvalDecided, updateInteractionMessages } from "./decisions.js";
import { connect, errorMessage, sendNotice, type Matrix } from "./matrix.js";
import { commentTransactionId, ensureIssueRoom, isClosed, postAboutIssue, refreshIssueRoom } from "./issue-rooms.js";
import { agentCommentNotice, agentName, issueLabel, notice, pageUrl, roomFor, transactionId, type Notice } from "./messages.js";
import { MESSAGE_ORIGIN } from "./threads.js";

// Long run errors, such as stack traces, would bury the room; the full error is in Paperclip.
const MAX_ERROR_LENGTH = 300;

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

async function post(ctx: PluginContext, matrix: Matrix, event: PluginEvent, projectId: string | null, message: Notice) {
  const room = await roomFor(ctx, matrix, event.companyId, projectId);
  if (room) await sendNotice(ctx, matrix, room, transactionId(event), message);
}

// A new issue that involves someone gets its room, whose first message introduces the issue. Issues
// asked for from Matrix get theirs when the plugin creates them.
async function issueCreated(ctx: PluginContext, matrix: Matrix, event: PluginEvent) {
  const issue = event.entityId ? await ctx.issues.get(event.entityId, event.companyId) : null;
  if (!issue || issue.originKind === MESSAGE_ORIGIN) return;
  await ensureIssueRoom(ctx, matrix, event.companyId, issue.id);
}

const CLOSED_NEWS: Partial<Record<string, string>> = { done: "Done", cancelled: "Cancelled" };

// Paperclip reports a changed status in several forms. An edit has `status` and `_previous.status`. When
// an agent's run closes the issue there is `toStatus` and `fromStatus` instead, and when Paperclip itself
// reopens it for a new message, `reopenedFrom` or `previousStatus` holds the old status.
type StatusPayload = {
  status?: string;
  toStatus?: string;
  _previous?: { status?: string };
  fromStatus?: string;
  reopenedFrom?: string;
  previousStatus?: string;
};

function statusChange(payload: StatusPayload): { from?: string; to?: string } {
  return {
    from: payload._previous?.status ?? payload.fromStatus ?? payload.reopenedFrom ?? payload.previousStatus,
    to: payload.status ?? payload.toStatus,
  };
}

// Closing and reopening are news. Other changes only matter to the room itself: its name, and who is
// in it.
async function issueUpdated(ctx: PluginContext, matrix: Matrix, event: PluginEvent) {
  const { entityId: issueId, companyId } = event;
  if (!issueId) return;
  const payload = event.payload as StatusPayload & { assigneeUserId?: string | null };
  const { from, to } = statusChange(payload);
  const closed = to ? CLOSED_NEWS[to] : undefined;
  const reopened = Boolean(to && !closed && from && CLOSED_NEWS[from]);

  if ((closed && from && from !== to) || reopened) {
    const issue = await ctx.issues.get(issueId, companyId);
    if (!issue) return;
    const link = await pageUrl(ctx, matrix, companyId, `issues/${issue.identifier ?? issue.id}`);
    const news = notice(`${reopened ? "Reopened" : closed}: ${issueLabel(issue)}`, link);
    await postAboutIssue(ctx, matrix, companyId, issueId, transactionId(event), news, { recall: reopened && !isClosed(issue) });
  } else if (payload.assigneeUserId) {
    await ensureIssueRoom(ctx, matrix, companyId, issueId);
  } else {
    await refreshIssueRoom(ctx, matrix, companyId, issueId);
  }
}

async function runFailed(ctx: PluginContext, matrix: Matrix, event: PluginEvent) {
  const payload = event.payload as { runId?: string; agentId?: string; issueId?: string | null; error?: string | null };
  const agent = (await agentName(ctx, payload.agentId, event.companyId)) ?? "An agent";
  const issue = payload.issueId ? await ctx.issues.get(payload.issueId, event.companyId) : null;
  const error = payload.error ? `: ${payload.error.slice(0, MAX_ERROR_LENGTH)}` : "";
  const summary = `${agent}'s run failed${issue ? ` on ${issue.identifier ?? issue.title}` : ""}${error}`;
  const link = payload.agentId && payload.runId
    ? await pageUrl(ctx, matrix, event.companyId, `agents/${payload.agentId}/runs/${payload.runId}`)
    : null;
  // A failure on an issue without a room is still worth knowing, so it goes to the shared room.
  const posted = issue && (await postAboutIssue(ctx, matrix, event.companyId, issue.id, transactionId(event), notice(summary, link)));
  if (!posted) await post(ctx, matrix, event, issue?.projectId ?? null, notice(summary, link));
  if (issue) await updateInteractionMessages(ctx, matrix, event.companyId, issue.id);
}

// Agents ask questions and request confirmations during their runs, and Paperclip sends no event
// for that, so the plugin looks when a run on an issue ends. A person's answer in Paperclip wakes the
// agent, so the next run's end also updates the message to show the answer.
async function runFinished(ctx: PluginContext, matrix: Matrix, event: PluginEvent) {
  const { issueId } = event.payload as { issueId?: string | null };
  if (issueId) await updateInteractionMessages(ctx, matrix, event.companyId, issueId);
}

// Agents' comments go to the issue's room. Comments copied from Matrix are recorded as the plugin's, so
// they are not posted back. Comments people write in Paperclip stay in Paperclip, but commenting
// involves them in the issue, so it gets a room.
async function commentCreated(ctx: PluginContext, matrix: Matrix, event: PluginEvent) {
  const issueId = event.entityId;
  if (!issueId) return;
  if (event.actorType === "user") {
    await ensureIssueRoom(ctx, matrix, event.companyId, issueId);
    return;
  }
  if (event.actorType !== "agent") return;

  // The event carries only the start of the comment.
  const { commentId, identifier } = event.payload as { commentId?: string; identifier?: string | null };
  const comment = (await ctx.issues.listComments(issueId, event.companyId)).find((candidate) => candidate.id === commentId);
  if (!comment) return;
  const news = await agentCommentNotice(ctx, matrix, event.companyId, { id: issueId, identifier: identifier ?? null }, comment);
  await postAboutIssue(ctx, matrix, event.companyId, issueId, commentTransactionId(comment.id), news);
}

// Paperclip opens an incident when spending crosses a budget's warning level, and again when it
// reaches the limit, which pauses the work. Amounts are in cents.
async function budgetIncident(ctx: PluginContext, matrix: Matrix, event: PluginEvent) {
  const payload = event.payload as { scopeType?: string; scopeId?: string; amountObserved?: number; amountLimit?: number };
  if (!payload.scopeId || payload.amountObserved === undefined || payload.amountLimit === undefined) return;

  let scope: string | null = null;
  if (payload.scopeType === "agent") scope = await agentName(ctx, payload.scopeId, event.companyId);
  if (payload.scopeType === "project") scope = (await ctx.projects.get(payload.scopeId, event.companyId))?.name ?? null;
  if (payload.scopeType === "company") scope = (await ctx.companies.get(event.companyId))?.name ?? null;

  const spent = `${scope ?? "A budget"} has spent ${dollars(payload.amountObserved)} of ${dollars(payload.amountLimit)}.`;
  const summary = payload.amountObserved >= payload.amountLimit
    ? `Budget limit reached: ${spent} Its work is paused.`
    : `Budget warning: ${spent}`;
  const link = await pageUrl(ctx, matrix, event.companyId, "costs");
  await post(ctx, matrix, event, payload.scopeType === "project" ? payload.scopeId : null, notice(summary, link));
}

const handlers = {
  "issue.created": issueCreated,
  "issue.updated": issueUpdated,
  "approval.created": approvalCreated,
  "approval.decided": approvalDecided,
  "agent.run.finished": runFinished,
  "agent.run.failed": runFailed,
  "budget.incident.opened": budgetIncident,
  "issue.comment.created": commentCreated,
} as const;

export function registerNotifications(ctx: PluginContext) {
  for (const [eventType, handler] of Object.entries(handlers)) {
    ctx.events.on(eventType as keyof typeof handlers, async (event) => {
      try {
        const matrix = await connect(ctx, event.companyId);
        if (matrix) await handler(ctx, matrix, event);
      } catch (error) {
        ctx.logger.warn("Could not post a Paperclip event to Matrix", { eventType, eventId: event.eventId, error: errorMessage(error) });
      }
    });
  }
}
