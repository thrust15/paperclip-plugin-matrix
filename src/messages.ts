import type { IssueComment, PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { Marked } from "marked";
import type { Matrix, SentEvent } from "./matrix.js";
import { projectRoom } from "./project-rooms.js";

// What the plugin's messages say and where they go, shared by plain notifications and decisions.

const threadKey = (companyId: string, issueId: string) =>
  ({ scopeKind: "company", scopeId: companyId, namespace: "threads-by-issue", stateKey: issueId }) as const;
const issueKey = (companyId: string, rootEventId: string) =>
  ({ scopeKind: "company", scopeId: companyId, namespace: "threads", stateKey: rootEventId }) as const;

// Issues have their own rooms (see issue-rooms.ts). A thread belongs to an issue in two cases: someone
// asked for the issue in that thread, or it was posted by a version of this plugin that used threads.
// Replies in it still become comments.

// The root of the issue's Matrix thread, or null if it has none.
export async function issueThread(ctx: PluginContext, companyId: string, issueId: string): Promise<SentEvent | null> {
  return ((await ctx.state.get(threadKey(companyId, issueId))) as SentEvent | null) ?? null;
}

// The issue whose thread starts at this event, or null.
export async function issueOfThread(ctx: PluginContext, companyId: string, rootEventId: string): Promise<string | null> {
  return ((await ctx.state.get(issueKey(companyId, rootEventId))) as string | null) ?? null;
}

export async function rememberIssueThread(ctx: PluginContext, companyId: string, issueId: string, root: SentEvent) {
  await ctx.state.set(threadKey(companyId, issueId), root);
  await ctx.state.set(issueKey(companyId, root.eventId), issueId);
}

export type Notice = { text: string; html: string };

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Agents write Markdown. HTML inside it is shown as text: Matrix clients silently drop tags they do
// not allow, which would hide parts of a comment.
const markdown = new Marked({ renderer: { html: ({ text }) => escapeHtml(text) } });

export function markdownToHtml(text: string): string {
  return markdown.parse(text, { async: false });
}

export function notice(summary: string, link: string | null): Notice {
  return {
    text: link ? `${summary}\n${link}` : summary,
    html: link ? `${escapeHtml(summary)} <a href="${escapeHtml(link)}">Open in Paperclip</a>` : escapeHtml(summary),
  };
}

export function multiLineNotice(lines: string[], link: string | null): Notice {
  const text = lines.join("\n");
  return {
    text: link ? `${text}\n${link}` : text,
    html: `${escapeHtml(text).replaceAll("\n", "<br>")}${link ? `<br><a href="${escapeHtml(link)}">Open in Paperclip</a>` : ""}`,
  };
}

// Paperclip's web pages live under the company's issue prefix, such as /ACME/issues/ACME-7.
export async function pageUrl(ctx: PluginContext, matrix: Matrix, companyId: string, path: string): Promise<string | null> {
  if (!matrix.paperclipUrl) return null;
  const company = await ctx.companies.get(companyId);
  return company ? `${matrix.paperclipUrl}/${company.issuePrefix}/${path}` : null;
}

// Well under Matrix's 64 KiB limit on an event, and about a screenful.
const MAX_COMMENT_LENGTH = 4000;

export async function agentCommentNotice(
  ctx: PluginContext,
  matrix: Matrix,
  companyId: string,
  issue: { id: string; identifier: string | null },
  comment: Pick<IssueComment, "authorAgentId" | "body">,
): Promise<Notice> {
  const agent = (await agentName(ctx, comment.authorAgentId, companyId)) ?? "An agent";
  const cut = comment.body.length > MAX_COMMENT_LENGTH;
  const body = cut ? `${comment.body.slice(0, MAX_COMMENT_LENGTH)}…` : comment.body;
  const link = cut ? await pageUrl(ctx, matrix, companyId, `issues/${issue.identifier ?? issue.id}`) : null;
  return {
    text: `${agent}:\n${body}${link ? `\n\nThe rest is in Paperclip: ${link}` : ""}`,
    html: `<strong>${escapeHtml(agent)}:</strong>${markdownToHtml(body)}${link ? `<p><a href="${escapeHtml(link)}">Read the rest in Paperclip</a></p>` : ""}`,
  };
}

export function issueLabel(issue: { identifier: string | null; title: string }): string {
  return issue.identifier ? `${issue.identifier} ${issue.title}` : issue.title;
}

export async function agentName(ctx: PluginContext, agentId: string | null | undefined, companyId: string): Promise<string | null> {
  if (!agentId) return null;
  return (await ctx.agents.get(agentId, companyId))?.name ?? null;
}

// Where news goes that does not belong in an issue's own room: the project's room if it has one,
// otherwise the default room.
export async function roomFor(ctx: PluginContext, matrix: Matrix, companyId: string, projectId: string | null): Promise<string | null> {
  return (projectId ? await projectRoom(ctx, companyId, projectId) : null) ?? matrix.defaultRoom;
}

// Using the event ID as the transaction ID means a redelivered event is not posted twice.
export const transactionId = (event: PluginEvent) => `paperclip-${event.eventId}`;
