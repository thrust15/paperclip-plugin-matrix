import type { Agent, Issue, PluginContext, Project } from "@paperclipai/plugin-sdk";
import { COMMAND, handleCommand } from "./commands.js";
import { sayCannotRead, sayIfCannotRead } from "./encryption.js";
import { completeLink, LINK_COMMAND, linkedUser } from "./links.js";
import manifest from "./manifest.js";
import { errorMessage, joinRoom, sendNotice, sendReaction, type Bot, type Matrix } from "./matrix.js";
import { botServerName, ensureIssueRoom, isClosed, issueOfRoom, roomLink } from "./issue-rooms.js";
import { issueLabel, issueOfThread, notice, pageUrl, rememberIssueThread } from "./messages.js";
import { projectOfRoom } from "./project-rooms.js";

// What people write in Matrix. In an issue's own room (see issue-rooms.ts) everything a linked person
// writes is a comment on the issue. Elsewhere, a message to the bot asks for work.

// Issues created from a Matrix message. originId is the message's event ID.
export const MESSAGE_ORIGIN = `plugin:${manifest.id}:message` as const;

// Long enough for a one-line request; the whole message is the issue's description.
const MAX_TITLE_LENGTH = 120;

export type RoomEvent = {
  type: string;
  sender: string;
  event_id: string;
  content: {
    msgtype?: string;
    body?: string;
    "m.mentions"?: { user_ids?: string[] };
    "m.relates_to"?: { rel_type?: string; event_id?: string; key?: string; "m.in_reply_to"?: { event_id?: string } };
  };
};

// The state events an invite carries. The bot's own membership event says who invited it.
export type InviteEvent = { type: string; sender: string; state_key?: string; content: { membership?: string; is_direct?: boolean } };

const FILE_TYPES = new Set(["m.image", "m.file", "m.audio", "m.video"]);

// Paperclip refuses to give work to agents in these states.
const UNASSIGNABLE_STATUSES = new Set(["terminated", "pending_approval"]);

const directRoomKey = (companyId: string, roomId: string) =>
  ({ scopeKind: "company", scopeId: companyId, namespace: "direct-rooms", stateKey: roomId }) as const;
const copiedReplyKey = (companyId: string, eventId: string) =>
  ({ scopeKind: "company", scopeId: companyId, namespace: "copied-replies", stateKey: eventId }) as const;

// Handles one message someone sent in a room the bot is in: a link code, a command, a comment on an
// issue, or a request for work. Only linked people's comments and requests count; everything else is ignored.
export async function handleRoomEvent(ctx: PluginContext, matrix: Matrix, bot: Bot, companyId: string, roomId: string, event: RoomEvent) {
  // An encrypted message, or encryption being turned on: the bot will hear nothing more here.
  if (event.type === "m.room.encrypted" || event.type === "m.room.encryption") {
    await sayCannotRead(ctx, matrix, companyId, roomId);
    return;
  }
  if (event.type === "m.room.message" && FILE_TYPES.has(event.content.msgtype ?? "")) {
    await refuseFile(ctx, matrix, companyId, roomId, event);
    return;
  }
  // Only typed text; the bot's own messages are notices, so this also skips them.
  if (event.type !== "m.room.message" || event.content.msgtype !== "m.text" || !event.content.body) return;
  // An edit arrives as a new message, "* " and the corrected text. The original was already handled.
  if (event.content["m.relates_to"]?.rel_type === "m.replace") return;
  const body = event.content.body.trim();

  const linkCode = LINK_COMMAND.exec(body)?.[1];
  if (linkCode) {
    if (await completeLink(ctx, companyId, event.sender, linkCode)) await sendReaction(ctx, matrix, roomId, event.event_id, "✅");
    return;
  }

  const command = COMMAND.exec(body);
  if (command) {
    await handleCommand(ctx, matrix, companyId, roomId, event, (command[1] ?? "").trim().toLowerCase());
    return;
  }

  // In an issue's room it does not matter whether it is a plain message, a reply or in a thread.
  const relation = event.content["m.relates_to"];
  const roomIssueId = await issueOfRoom(ctx, companyId, roomId);
  if (roomIssueId) {
    const text = withoutBotMention(relation?.["m.in_reply_to"] ? withoutQuote(body) : body, bot);
    if (text) await copyToIssue(ctx, matrix, companyId, roomId, event, roomIssueId, text);
    return;
  }

  // A message in any thread is a reply there, never a new request: Matrix threads cannot hold threads.
  if (relation?.rel_type === "m.thread") {
    const issueId = relation.event_id ? await issueOfThread(ctx, companyId, relation.event_id) : null;
    if (issueId) await copyToIssue(ctx, matrix, companyId, roomId, event, issueId, body, relation.event_id);
    return;
  }
  if (await asksBot(ctx, bot, companyId, roomId, event)) await startWork(ctx, matrix, bot, companyId, roomId, event, body);
}

// A linked person's message about an issue becomes their comment on it.
async function copyToIssue(ctx: PluginContext, matrix: Matrix, companyId: string, roomId: string, event: RoomEvent, issueId: string, body: string, threadRoot?: string) {
  const userId = await linkedUser(ctx, companyId, event.sender);
  if (!userId) return;
  // The sync loop reads a message again if the plugin stops before saving its position.
  if (await ctx.state.get(copiedReplyKey(companyId, event.event_id))) return;

  try {
    await ctx.issues.createComment(issueId, body, companyId, { actorUserId: userId });
  } catch (error) {
    const reason = `Could not add this to the issue: ${errorMessage(error)}`;
    await sendNotice(ctx, matrix, roomId, `not-copied-${event.event_id}`, notice(reason, null), threadRoot);
    return;
  }
  await ctx.state.set(copiedReplyKey(companyId, event.event_id), issueId);
  await sendReaction(ctx, matrix, roomId, event.event_id, "✅");

  // Paperclip wakes the agent for a comment right away, except on a closed issue. It reopens a done issue
  // for it a little later, but not one a person closed, which a plugin cannot see, nor a cancelled one.
  // Without this, the tick would suggest someone is going to answer.
  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue || !isClosed(issue)) return;
  const link = await pageUrl(ctx, matrix, companyId, `issues/${issue.identifier ?? issue.id}`);
  const label = issue.identifier ?? "this issue";
  const closed = issue.status === "done"
    ? `Added. ${label} was already done. If an agent closed it, Paperclip reopens it for your message within a few minutes. If you closed it yourself, reopen it in Paperclip.`
    : `Added, but ${label} is ${issue.status}, so no agent is told. Reopen it in Paperclip if it needs more work.`;
  await sendNotice(ctx, matrix, roomId, `closed-${event.event_id}`, notice(closed, link), threadRoot);
}

// Paperclip has no way for a plugin to add files to an issue. Saying so beats ignoring a photo.
async function refuseFile(ctx: PluginContext, matrix: Matrix, companyId: string, roomId: string, event: RoomEvent) {
  if (!(await issueOfRoom(ctx, companyId, roomId)) || !(await linkedUser(ctx, companyId, event.sender))) return;
  const reason = "I can only pass on text. Add this file to the issue in Paperclip.";
  await sendNotice(ctx, matrix, roomId, `no-file-${event.event_id}`, notice(reason, null));
}

// Every message in a direct message room is for the bot; elsewhere a message must mention it.
// Clients count the sender of the message being replied to as mentioned, so outside direct messages a
// reply is not a request, or replying to one of the bot's notices would start work.
async function asksBot(ctx: PluginContext, bot: Bot, companyId: string, roomId: string, event: RoomEvent): Promise<boolean> {
  if (await ctx.state.get(directRoomKey(companyId, roomId))) return true;
  if (event.content["m.relates_to"]?.["m.in_reply_to"]) return false;
  return event.content["m.mentions"]?.user_ids?.includes(bot.userId) ?? false;
}

// Someone invited the bot to a room. Only linked people's invites are accepted, so strangers cannot
// pull the bot into their rooms. A direct message invite makes every message in that room a request.
export async function handleInvite(ctx: PluginContext, matrix: Matrix, bot: Bot, companyId: string, roomId: string, inviteState: InviteEvent[]) {
  const invite = inviteState.find((event) => event.type === "m.room.member" && event.state_key === bot.userId);
  if (invite?.content.membership !== "invite" || !(await linkedUser(ctx, companyId, invite.sender))) return;
  await joinRoom(ctx, matrix, roomId);
  if (invite.content.is_direct) await ctx.state.set(directRoomKey(companyId, roomId), true);
  // Element encrypts direct messages unless told not to.
  await sayIfCannotRead(ctx, matrix, companyId, roomId);
}

// Clients start a message that mentions someone with their display name, or their Matrix ID when
// typed by hand, such as "Paperclip: fix the login page". That prefix is not part of the request.
function withoutBotMention(body: string, bot: Bot): string {
  for (const name of [bot.userId, bot.displayName]) {
    if (name && body.startsWith(name)) return body.slice(name.length).replace(/^[:,]?\s*/, "");
  }
  return body;
}

// Older clients start a reply with the message it answers, as lines marked "> " and an empty line.
function withoutQuote(body: string): string {
  return body.replace(/^(?:>.*\n)+\n?/, "").trim();
}

function titleOf(request: string): string {
  const firstLine = request.split("\n")[0].trim();
  return firstLine.length > MAX_TITLE_LENGTH ? `${firstLine.slice(0, MAX_TITLE_LENGTH)}…` : firstLine;
}

// "@url-key" as a whole word, as the Forgejo plugin matches it. A Matrix ID such as
// @builder:example.com names a person, not the agent with URL key "builder".
function mentionsAgent(text: string, urlKey: string): boolean {
  const escaped = urlKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])@${escaped}(?![\\w-]|:\\S)`, "i").test(text);
}

// An agent the request mentions, otherwise the project's lead agent, otherwise the default agent.
async function chooseAgent(ctx: PluginContext, matrix: Matrix, companyId: string, project: Project | null, request: string): Promise<Agent | null> {
  const agents = (await ctx.agents.list({ companyId })).filter((agent) => !UNASSIGNABLE_STATUSES.has(agent.status));
  const mentioned = agents.find((agent) => mentionsAgent(request, agent.urlKey));
  if (mentioned) return mentioned;
  const lead = agents.find((agent) => agent.id === project?.leadAgentId);
  if (lead) return lead;
  const wanted = matrix.defaultAgent?.toLowerCase();
  return agents.find((agent) => agent.urlKey.toLowerCase() === wanted || agent.name.toLowerCase() === wanted) ?? null;
}

// A linked person's request becomes an issue they created, assigned to an agent and ready for it to
// start. The issue gets its own room, where the conversation carries on; replies in a thread under
// their message also become comments.
async function startWork(ctx: PluginContext, matrix: Matrix, bot: Bot, companyId: string, roomId: string, event: RoomEvent, body: string) {
  const userId = await linkedUser(ctx, companyId, event.sender);
  const request = withoutBotMention(body, bot);
  if (!userId || !request) return;
  // The sync loop reads a message again if the plugin stops before saving its position.
  const [existing] = await ctx.issues.list({ companyId, originKind: MESSAGE_ORIGIN, originId: event.event_id });
  if (existing) return;

  const project = await projectOfRoom(ctx, companyId, roomId);
  const agent = await chooseAgent(ctx, matrix, companyId, project, request);
  if (!agent) {
    const reason = "No agent to give this to. Mention one as @url-key, or set a default agent in the plugin settings.";
    await sendNotice(ctx, matrix, roomId, `no-agent-${event.event_id}`, notice(reason, null), event.event_id);
    return;
  }

  let issue: Issue;
  try {
    issue = await ctx.issues.create({
      companyId,
      projectId: project?.id,
      title: titleOf(request),
      description: request,
      status: "todo",
      assigneeAgentId: agent.id,
      originKind: MESSAGE_ORIGIN,
      originId: event.event_id,
      actor: { actorUserId: userId },
    });
  } catch (error) {
    // Paperclip checks more than the plugin can, such as the agent's reporting line.
    const reason = `Could not create the issue: ${errorMessage(error)}`;
    await sendNotice(ctx, matrix, roomId, `not-created-${event.event_id}`, notice(reason, null), event.event_id);
    return;
  }
  await rememberIssueThread(ctx, companyId, issue.id, { roomId, eventId: event.event_id });
  await sendReaction(ctx, matrix, roomId, event.event_id, "✅");
  // The homeserver may make a new room wait for minutes. Other messages must not wait with it.
  void announceIssue(ctx, matrix, companyId, roomId, event.event_id, issue, agent).catch((error) => {
    ctx.logger.warn("Could not announce an issue asked for from Matrix", { issueId: issue.id, error: errorMessage(error) });
  });
}

// Opens the new issue's room and links to it under the message that asked.
async function announceIssue(ctx: PluginContext, matrix: Matrix, companyId: string, roomId: string, requestEventId: string, issue: Issue, agent: Agent) {
  const room = await ensureIssueRoom(ctx, matrix, companyId, issue.id).catch((error) => {
    ctx.logger.warn("Could not open a room for a new issue", { issueId: issue.id, error: errorMessage(error) });
    return null;
  });
  const link = await pageUrl(ctx, matrix, companyId, `issues/${issue.identifier ?? issue.id}`);
  const where = room ? ` Its room: ${roomLink(room.roomId, await botServerName(ctx, matrix))}` : "";
  await sendNotice(ctx, matrix, roomId, `created-${issue.id}`, notice(`Created ${issueLabel(issue)}, assigned to ${agent.name}.${where}`, link), requestEventId);
}
