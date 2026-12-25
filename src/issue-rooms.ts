import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { linkedAmong, linkedMatrixUser } from "./links.js";
import { errorMessage, invite, membership, openRoom, request, roomIdOf, sendNotice, setRoomState, whoAmI, type Matrix, type SentEvent } from "./matrix.js";
import { agentCommentNotice, agentName, issueLabel, issueThread, multiLineNotice, notice, pageUrl, type Notice } from "./messages.js";

// Each issue that involves a linked person has its own Matrix room, and the people involved are
// invited to it. Issues that only agents work on get no room. The rooms of open issues are listed in
// one space.

// Room names are cut off on a phone long before this.
const MAX_ROOM_NAME_LENGTH = 120;
const CLOSED_MARK = "✅";
const CLOSED_STATUSES = new Set<string>(["done", "cancelled"]);
const OPEN_STATUSES = ["in_progress", "in_review", "blocked", "todo"] satisfies Issue["status"][];

// What the plugin last made of a room, so it only sends what changed. `people` are those it invited.
type IssueRoom = { roomId: string; people: string[]; name: string; inSpace: boolean };
type Space = { roomId: string; people: string[] };

const issueRoomKey = (companyId: string, issueId: string) =>
  ({ scopeKind: "company", scopeId: companyId, namespace: "rooms-by-issue", stateKey: issueId }) as const;
const roomIssueKey = (companyId: string, roomId: string) =>
  ({ scopeKind: "company", scopeId: companyId, namespace: "issue-rooms", stateKey: roomId }) as const;
const spaceKey = (companyId: string) => ({ scopeKind: "company", scopeId: companyId, stateKey: "matrixSpace" }) as const;

async function issueRoom(ctx: PluginContext, companyId: string, issueId: string): Promise<IssueRoom | null> {
  return ((await ctx.state.get(issueRoomKey(companyId, issueId))) as IssueRoom | null) ?? null;
}

// The issue whose own room this is, or null.
export async function issueOfRoom(ctx: PluginContext, companyId: string, roomId: string): Promise<string | null> {
  return ((await ctx.state.get(roomIssueKey(companyId, roomId))) as string | null) ?? null;
}

// A chat with an agent is an issue too, with an owner and no meaningful status.
export function isClosed(issue: Issue): boolean {
  return !issue.conversationAgentId && CLOSED_STATUSES.has(issue.status);
}

// Opens the room in Matrix apps. The server name tells other servers where to find it.
export function roomLink(roomId: string, serverName: string): string {
  return `https://matrix.to/#/${encodeURIComponent(roomId)}?via=${encodeURIComponent(serverName)}`;
}

export async function botServerName(ctx: PluginContext, matrix: Matrix): Promise<string> {
  const { userId } = await whoAmI(ctx, matrix);
  return userId.slice(userId.indexOf(":") + 1);
}

// Work on one issue's room, or on the space, goes one step at a time. Two events arriving together
// would otherwise each open a room.
const inProgress = new Map<string, Promise<void>>();

function inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (inProgress.get(key) ?? Promise.resolve()).then(work);
  const settled = result.then(() => {}, () => {});
  inProgress.set(key, settled);
  void settled.then(() => {
    if (inProgress.get(key) === settled) inProgress.delete(key);
  });
  return result;
}

// Linked people in the default room. A question that names nobody is for all of them.
async function defaultRoomPeople(ctx: PluginContext, matrix: Matrix, companyId: string): Promise<string[]> {
  if (!matrix.defaultRoom) return [];
  const roomId = await roomIdOf(ctx, matrix, matrix.defaultRoom);
  const { joined } = await request<{ joined: Record<string, unknown> }>(ctx, matrix, `/rooms/${encodeURIComponent(roomId)}/joined_members`);
  return linkedAmong(ctx, companyId, Object.keys(joined));
}

// The linked people an issue involves: those who created it, are assigned to it, commented on it, own
// the chat, or were asked or answered something in it.
async function peopleInvolved(ctx: PluginContext, matrix: Matrix, companyId: string, issue: Issue): Promise<string[]> {
  const comments = await ctx.issues.listComments(issue.id, companyId);
  const interactions = await ctx.issues.listInteractions(issue.id, companyId);
  const userIds = new Set([
    issue.createdByUserId,
    issue.assigneeUserId,
    issue.conversationUserId,
    ...comments.map((comment) => comment.authorUserId),
    ...interactions.flatMap((interaction) => [interaction.addresseeUserId, interaction.resolvedByUserId]),
  ]);
  const linked = await Promise.all([...userIds].map((userId) => (userId ? linkedMatrixUser(ctx, companyId, userId) : null)));
  const asksAnyone = interactions.some((interaction) => interaction.status === "pending" && !interaction.addresseeAgentId && !interaction.addresseeUserId);
  const asked = asksAnyone ? await defaultRoomPeople(ctx, matrix, companyId) : [];
  return [...new Set([...linked.filter((id) => id !== null), ...asked])];
}

// Invites people who are not in the room. Returns those who are now in it or invited; a refused invite,
// such as one over the homeserver's limit, is tried again with the next news.
async function bringIn(ctx: PluginContext, matrix: Matrix, roomId: string, people: string[]): Promise<string[]> {
  const present: string[] = [];
  for (const person of people) {
    try {
      const current = await membership(ctx, matrix, roomId, person);
      if (current !== "join" && current !== "invite") await invite(ctx, matrix, roomId, person);
      present.push(person);
    } catch (error) {
      ctx.logger.warn("Could not invite someone to a Matrix room", { roomId, person, error: errorMessage(error) });
    }
  }
  return present;
}

// The space that lists open issues' rooms, opened when first needed.
function ensureSpace(ctx: PluginContext, matrix: Matrix, companyId: string, serverName: string, people: string[]): Promise<string> {
  return inOrder(`space:${companyId}`, async () => {
    const saved = (await ctx.state.get(spaceKey(companyId))) as Space | null;
    const missing = people.filter((person) => !saved?.people.includes(person));
    if (saved && missing.length === 0) return saved.roomId;
    const roomId = saved?.roomId ?? (await openRoom(ctx, matrix, `paperclip-space-${companyId}`, serverName, {
      name: "Paperclip",
      topic: "Open Paperclip issues that involve you",
      creation_content: { type: "m.space" },
      // Only the bot posts in a space, and only to list rooms.
      power_level_content_override: { events_default: 100 },
      invite: people,
    }));
    const present = await bringIn(ctx, matrix, roomId, missing);
    await ctx.state.set(spaceKey(companyId), { roomId, people: [...(saved?.people ?? []), ...present] } satisfies Space);
    return roomId;
  });
}

function roomName(issue: Issue): string {
  // A chat's title already says who it is with.
  const label = issue.conversationAgentId ? issue.title : issueLabel(issue);
  const name = `${isClosed(issue) ? `${CLOSED_MARK} ` : ""}${label}`;
  return name.length > MAX_ROOM_NAME_LENGTH ? `${name.slice(0, MAX_ROOM_NAME_LENGTH)}…` : name;
}

// Brings the room's name and its place in the space in line with the issue. A failure must not stop
// the news being posted; it is put right with the next news.
async function updateRoom(ctx: PluginContext, matrix: Matrix, companyId: string, issue: Issue, room: IssueRoom): Promise<IssueRoom> {
  let current = room;
  try {
    const name = roomName(issue);
    if (current.name !== name) {
      await setRoomState(ctx, matrix, room.roomId, "m.room.name", "", { name });
      current = { ...current, name };
    }
    const inSpace = !isClosed(issue);
    if (current.inSpace !== inSpace) {
      const serverName = await botServerName(ctx, matrix);
      const space = await ensureSpace(ctx, matrix, companyId, serverName, current.people);
      // An entry without content is how Matrix takes a room out of a space.
      await setRoomState(ctx, matrix, space, "m.space.child", room.roomId, inSpace ? { via: [serverName] } : {});
      current = { ...current, inSpace };
    }
  } catch (error) {
    ctx.logger.warn("Could not update an issue's Matrix room", { issueId: issue.id, roomId: room.roomId, error: errorMessage(error) });
  }
  if (current !== room) await ctx.state.set(issueRoomKey(companyId, issue.id), current);
  return current;
}

async function introduction(ctx: PluginContext, matrix: Matrix, companyId: string, issue: Issue): Promise<Notice> {
  const link = await pageUrl(ctx, matrix, companyId, `issues/${issue.identifier ?? issue.id}`);
  if (issue.conversationAgentId) return notice(`${issue.title}. What you write in this room goes to the chat.`, link);
  const agent = await agentName(ctx, issue.assigneeAgentId, companyId);
  const status = issue.status.replaceAll("_", " ");
  const lines = [issueLabel(issue), `Status: ${status}${agent ? `, assigned to ${agent}` : ""}.`, "What you write in this room becomes your comment on the issue."];
  return multiLineNotice(lines, link);
}

async function openIssueRoom(ctx: PluginContext, matrix: Matrix, companyId: string, issue: Issue, people: string[]): Promise<IssueRoom> {
  const serverName = await botServerName(ctx, matrix);
  const name = roomName(issue);
  const link = await pageUrl(ctx, matrix, companyId, `issues/${issue.identifier ?? issue.id}`);
  const roomId = await openRoom(ctx, matrix, `paperclip-${issue.id}`, serverName, { name, ...(link ? { topic: link } : {}), invite: people });
  // Checked even after creating it: a room opened just before the plugin stopped is found again here.
  const room: IssueRoom = { roomId, people: await bringIn(ctx, matrix, roomId, people), name, inSpace: false };
  await ctx.state.set(roomIssueKey(companyId, roomId), issue.id);
  await ctx.state.set(issueRoomKey(companyId, issue.id), room);

  await sendNotice(ctx, matrix, roomId, `opened-${issue.id}`, await introduction(ctx, matrix, companyId, issue));
  // An issue that starts to involve someone later has a history; the latest agent comment says where it is.
  const latest = (await ctx.issues.listComments(issue.id, companyId))
    .filter((comment) => comment.authorAgentId)
    .reduce<{ id: string; at: number; notice: () => Promise<Notice> } | null>((newest, comment) => {
      const at = new Date(comment.createdAt).getTime();
      return newest && newest.at >= at ? newest : { id: comment.id, at, notice: () => agentCommentNotice(ctx, matrix, companyId, issue, comment) };
    }, null);
  if (latest) await sendNotice(ctx, matrix, roomId, commentTransactionId(latest.id), await latest.notice());

  // An issue asked for from Matrix gets a link under the message that asked, so it needs no pointer.
  const thread = await issueThread(ctx, companyId, issue.id);
  if (thread && thread.eventId !== issue.originId) {
    const moved = `This issue now has its own room: ${roomLink(roomId, serverName)}`;
    await sendNotice(ctx, matrix, thread.roomId, `moved-${issue.id}`, notice(moved, null), thread.eventId).catch((error) => {
      ctx.logger.warn("Could not point an old thread to its room", { issueId: issue.id, error: errorMessage(error) });
    });
  }
  return room;
}

// The same comment can be posted as the latest one in a new room and as news; the shared ID makes it one message.
export const commentTransactionId = (commentId: string) => `comment-${commentId}`;

// `recall` invites people back who left the room: for a question to them, or when work starts again.
type RoomOptions = { recall?: boolean };

async function findOrOpenRoom(ctx: PluginContext, matrix: Matrix, companyId: string, issueId: string, { recall = false }: RoomOptions): Promise<IssueRoom | null> {
  // Read when its turn comes, so an earlier event waiting here cannot put back an old title or status.
  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue) return null;
  const people = await peopleInvolved(ctx, matrix, companyId, issue);
  let room = await issueRoom(ctx, companyId, issue.id);
  if (!room) {
    if (people.length === 0) return null;
    room = await openIssueRoom(ctx, matrix, companyId, issue, people);
  } else {
    const known = room.people;
    const wanted = people.filter((person) => recall || !known.includes(person));
    if (wanted.length > 0) {
      const present = await bringIn(ctx, matrix, room.roomId, wanted);
      // Those who could not be invited are left out, so the next news tries them again.
      room = { ...room, people: [...known.filter((person) => !wanted.includes(person)), ...present] };
      await ctx.state.set(issueRoomKey(companyId, issue.id), room);
    }
  }
  return updateRoom(ctx, matrix, companyId, issue, room);
}

// The issue's room, opened if the issue involves someone and has none yet; null if it involves nobody.
export function ensureIssueRoom(ctx: PluginContext, matrix: Matrix, companyId: string, issueId: string, options: RoomOptions = {}): Promise<IssueRoom | null> {
  return inOrder(issueId, () => findOrOpenRoom(ctx, matrix, companyId, issueId, options));
}

// Shows a changed title or status on a room the issue already has.
export async function refreshIssueRoom(ctx: PluginContext, matrix: Matrix, companyId: string, issueId: string): Promise<void> {
  await inOrder(issueId, async () => {
    const room = await issueRoom(ctx, companyId, issueId);
    const issue = room && (await ctx.issues.get(issueId, companyId));
    if (issue) await updateRoom(ctx, matrix, companyId, issue, room);
  });
}

// Posts in the issue's room. Returns the message posted, or null when the issue involves nobody.
export function postAboutIssue(ctx: PluginContext, matrix: Matrix, companyId: string, issueId: string, txnId: string, message: Notice, options: RoomOptions = {}): Promise<SentEvent | null> {
  return inOrder(issueId, async () => {
    const room = await findOrOpenRoom(ctx, matrix, companyId, issueId, options);
    return room ? sendNotice(ctx, matrix, room.roomId, txnId, message) : null;
  });
}

// Opens the rooms that open issues should have, such as after installing this version or for a
// question asked while the plugin was stopped. `afterEach` runs for every open issue that has a room.
export async function openMissingRooms(ctx: PluginContext, matrix: Matrix, companyId: string, stopped: () => boolean, afterEach: (issueId: string) => Promise<void>) {
  for (const status of OPEN_STATUSES) {
    for (const issue of await ctx.issues.list({ companyId, status })) {
      if (stopped()) return;
      try {
        if (await ensureIssueRoom(ctx, matrix, companyId, issue.id)) await afterEach(issue.id);
      } catch (error) {
        ctx.logger.warn("Could not open a room for an issue", { issueId: issue.id, error: errorMessage(error) });
      }
    }
  }
}
