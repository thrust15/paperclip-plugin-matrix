import { setTimeout as sleep } from "node:timers/promises";
import type { EnvSecretRefBinding, PluginContext } from "@paperclipai/plugin-sdk";

export const NOT_CONFIGURED = "Set the homeserver address and access token in the plugin settings.";

export type Matrix = {
  homeserverUrl: string;
  // Looks up the bot's token the first time it is needed, so an event that leads to no message costs none.
  token: () => Promise<string>;
  // Paperclip's own address for links in messages, without a trailing slash. Null when not set.
  paperclipUrl: string | null;
  // A room ID (!abc) or alias (#name:server), as typed in the settings.
  defaultRoom: string | null;
  // The agent that gets work asked for outside a project's room, by URL key or name. Null when not set.
  defaultAgent: string | null;
  // Paperclip's fetch refuses private addresses, so a homeserver on a private network is called directly.
  privateNetwork: boolean;
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// Paperclip lets a plugin look up secrets 30 times a minute, and a busy minute has more events than that.
// It gives only this message to recognise the limit by. Waiting is better than losing the news.
const SECRET_LIMIT = /rate limit exceeded/i;
const SECRET_RETRY_MS = 5_000;
const SECRET_ATTEMPTS = 25;

async function resolveToken(ctx: PluginContext, companyId: string, secret: EnvSecretRefBinding): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await ctx.secrets.resolve(secret, { companyId, configPath: "accessToken" });
    } catch (error) {
      if (attempt === SECRET_ATTEMPTS || !SECRET_LIMIT.test(errorMessage(error))) throw error;
      await sleep(SECRET_RETRY_MS);
    }
  }
}

export async function connect(ctx: PluginContext, companyId: string): Promise<Matrix | null> {
  const config = await ctx.config.get(companyId);
  const homeserverUrl = trimmed(config.homeserverUrl)?.replace(/\/+$/, "");
  if (!homeserverUrl || !config.accessToken) return null;

  // Kept no longer than this connection, which serves one event: Paperclip forbids caching secret values.
  let token: Promise<string> | null = null;
  return {
    homeserverUrl,
    token: () => (token ??= resolveToken(ctx, companyId, config.accessToken as EnvSecretRefBinding)),
    paperclipUrl: trimmed(config.paperclipUrl)?.replace(/\/+$/, "") ?? null,
    defaultRoom: trimmed(config.defaultRoom),
    defaultAgent: trimmed(config.defaultAgent),
    privateNetwork: config.privateNetwork === true,
  };
}

// A refusal by the homeserver. `errcode` is Matrix's name for the reason, such as M_ROOM_IN_USE.
export class MatrixError extends Error {
  constructor(status: number, readonly errcode: string | undefined, error: string | undefined) {
    super(`Matrix answered HTTP ${status}${errcode ? `: ${errcode} ${error ?? ""}` : ""}`);
  }
}

type RequestOptions = { method?: string; body?: unknown; maxWaitMs?: number };

// Homeservers limit how fast an account may send, and say how long to wait before trying again. After a
// burst, Synapse allows one message per five seconds, so a few new rooms in a row need some patience.
// A longer wait than this fails the request.
const MAX_RATE_LIMIT_WAIT_MS = 60_000;
const MAX_ATTEMPTS = 10;
// New rooms have a limit of their own: after ten at once, Synapse allows about one a minute.
const MAX_ROOM_WAIT_MS = 5 * 60_000;

// Calls the Matrix client-server API and returns the parsed JSON body. Matrix reports errors as
// JSON with `errcode` and `error`, so those become the thrown message.
export async function request<T>(ctx: PluginContext, matrix: Matrix, path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${await matrix.token()}` };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const url = `${matrix.homeserverUrl}/_matrix/client/v3${path}`;
  const init = { method: options.method ?? "GET", headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) };
  for (let attempt = 1; ; attempt += 1) {
    // Bypassing ctx.http.fetch is safe because only an instance admin can set the homeserver address.
    // The timeout matches ctx.http.fetch's.
    const response = matrix.privateNetwork
      ? await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
      : await ctx.http.fetch(url, init);
    const body = (await response.json().catch(() => ({}))) as T & { errcode?: string; error?: string; retry_after_ms?: number };
    const wait = body.retry_after_ms ?? 1000;
    if (response.status === 429 && attempt < MAX_ATTEMPTS && wait <= (options.maxWaitMs ?? MAX_RATE_LIMIT_WAIT_MS)) {
      await sleep(wait);
      continue;
    }
    if (!response.ok) {
      throw new MatrixError(response.status, body.errcode, body.error);
    }
    return body;
  }
}

// Messages are sent to room IDs; an alias is looked up in the room directory first.
export async function roomIdOf(ctx: PluginContext, matrix: Matrix, room: string): Promise<string> {
  if (!room.startsWith("#")) return room;
  const { room_id } = await request<{ room_id: string }>(ctx, matrix, `/directory/room/${encodeURIComponent(room)}`);
  return room_id;
}

// The bot's own account. People's clients put its display name in a message's text when they mention it.
export type Bot = { userId: string; displayName: string | null };

export async function whoAmI(ctx: PluginContext, matrix: Matrix): Promise<Bot> {
  const { user_id } = await request<{ user_id: string }>(ctx, matrix, "/account/whoami");
  // An account without a display name gets a 404.
  const profile = await request<{ displayname?: string }>(ctx, matrix, `/profile/${encodeURIComponent(user_id)}`).catch(() => ({ displayname: undefined }));
  return { userId: user_id, displayName: profile.displayname ?? null };
}

export async function joinRoom(ctx: PluginContext, matrix: Matrix, room: string): Promise<void> {
  await request(ctx, matrix, `/join/${encodeURIComponent(room)}`, { method: "POST", body: {} });
}

// Creates a room with an alias, or returns the room that already has that alias. Matrix has no
// transaction ID for creating rooms; the alias does that job, so asking twice gives one room.
export async function openRoom(ctx: PluginContext, matrix: Matrix, aliasName: string, serverName: string, body: Record<string, unknown>): Promise<string> {
  try {
    const { room_id } = await request<{ room_id: string }>(ctx, matrix, "/createRoom", {
      method: "POST",
      body: { visibility: "private", preset: "private_chat", room_alias_name: aliasName, ...body },
      maxWaitMs: MAX_ROOM_WAIT_MS,
    });
    return room_id;
  } catch (error) {
    if (!(error instanceof MatrixError) || error.errcode !== "M_ROOM_IN_USE") throw error;
    return roomIdOf(ctx, matrix, `#${aliasName}:${serverName}`);
  }
}

export async function setRoomState(ctx: PluginContext, matrix: Matrix, roomId: string, type: string, stateKey: string, content: unknown): Promise<void> {
  const path = `/rooms/${encodeURIComponent(roomId)}/state/${type}/${encodeURIComponent(stateKey)}`;
  await request(ctx, matrix, path, { method: "PUT", body: content });
}

// A person's membership of a room: "join", "invite", "leave", "ban", or null if they were never in it.
export async function membership(ctx: PluginContext, matrix: Matrix, roomId: string, matrixUserId: string): Promise<string | null> {
  const path = `/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(matrixUserId)}`;
  try {
    return (await request<{ membership: string }>(ctx, matrix, path)).membership;
  } catch (error) {
    if (error instanceof MatrixError && error.errcode === "M_NOT_FOUND") return null;
    throw error;
  }
}

export async function invite(ctx: PluginContext, matrix: Matrix, roomId: string, matrixUserId: string): Promise<void> {
  await request(ctx, matrix, `/rooms/${encodeURIComponent(roomId)}/invite`, { method: "POST", body: { user_id: matrixUserId } });
}

export type SentEvent = { roomId: string; eventId: string };

async function sendEvent(ctx: PluginContext, matrix: Matrix, roomId: string, type: string, txnId: string, content: unknown): Promise<SentEvent> {
  const path = `/rooms/${encodeURIComponent(roomId)}/send/${type}/${encodeURIComponent(txnId)}`;
  const { event_id } = await request<{ event_id: string }>(ctx, matrix, path, { method: "PUT", body: content });
  return { roomId, eventId: event_id };
}

// Posts a notice: the message type Matrix gives bots, so other bots do not answer it. With
// `threadRoot`, the notice goes in that event's thread; clients without threads show it as a reply.
// The homeserver ignores a repeated transaction ID, so giving the same `txnId` twice posts once.
export async function sendNotice(
  ctx: PluginContext,
  matrix: Matrix,
  room: string,
  txnId: string,
  message: { text: string; html: string },
  threadRoot?: string,
): Promise<SentEvent> {
  const roomId = await roomIdOf(ctx, matrix, room);
  return sendEvent(ctx, matrix, roomId, "m.room.message", txnId, {
    msgtype: "m.notice",
    body: message.text,
    format: "org.matrix.custom.html",
    formatted_body: message.html,
    ...(threadRoot
      ? { "m.relates_to": { rel_type: "m.thread", event_id: threadRoot, is_falling_back: true, "m.in_reply_to": { event_id: threadRoot } } }
      : {}),
  });
}

// Replaces a notice's text. Clients show the new text in place of the old, marked as edited; the body
// outside `m.new_content` is what clients without edits show, starred by convention.
export async function editNotice(ctx: PluginContext, matrix: Matrix, original: SentEvent, txnId: string, message: { text: string; html: string }) {
  const content = { msgtype: "m.notice", body: message.text, format: "org.matrix.custom.html", formatted_body: message.html };
  await sendEvent(ctx, matrix, original.roomId, "m.room.message", txnId, {
    ...content,
    body: `* ${message.text}`,
    formatted_body: `* ${message.html}`,
    "m.new_content": content,
    "m.relates_to": { rel_type: "m.replace", event_id: original.eventId },
  });
}

export async function sendReaction(ctx: PluginContext, matrix: Matrix, roomId: string, eventId: string, key: string): Promise<void> {
  await sendEvent(ctx, matrix, roomId, "m.reaction", `reaction-${eventId}-${key}`, {
    "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key },
  });
}
