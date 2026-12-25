import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, Company, Issue, IssueComment } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { BOT_USER, FakeHomeserver, HOMESERVER } from "./fake-homeserver.js";
import { restrictState } from "./scoped-state.js";

const COMPANY = "co-1";
const ROOM = "!general";
const ALICE = "@alice:example.com";
const BOB = "@bob:example.com";
const MALLORY = "@mallory:example.com";

const config = { homeserverUrl: HOMESERVER, accessToken: "token-ref", defaultRoom: ROOM, paperclipUrl: "https://paperclip.example.com" };

type Member = NonNullable<Parameters<TestHarness["seed"]>[0]["accessMembers"]>[number];
const member = (userId: string) =>
  ({ id: `member-${userId}`, companyId: COMPANY, principalType: "user", principalId: userId, status: "active", membershipRole: "member" }) as Member;

const issue = (fields: Partial<Issue> = {}) =>
  ({
    id: "issue-1",
    companyId: COMPANY,
    projectId: null,
    identifier: "ACME-7",
    title: "Fix the login page",
    status: "todo",
    assigneeAgentId: "agent-1",
    createdByUserId: "user-alice",
    ...fields,
  }) as Issue;
const comment = (fields: Partial<IssueComment> = {}) =>
  ({ id: "comment-1", companyId: COMPANY, issueId: "issue-1", body: "Found it.", authorAgentId: "agent-1", authorUserId: null, createdAt: "2026-12-25T12:00:00Z", ...fields }) as unknown as IssueComment;

const issueEvent = { companyId: COMPANY, entityType: "issue", entityId: "issue-1" };
const created = (harness: TestHarness) => harness.emit("issue.created", {}, issueEvent);
const changed = (harness: TestHarness, from: Issue["status"], fields: Partial<Issue>) => {
  harness.seed({ issues: [issue(fields)] });
  return harness.emit("issue.updated", { ...fields, _previous: { status: from } }, issueEvent);
};
const commented = (harness: TestHarness, actorType: "agent" | "user" | "plugin", commentId = "comment-1") =>
  harness.emit("issue.comment.created", { commentId, identifier: "ACME-7" }, { ...issueEvent, actorType, actorId: "someone" });

// Starts the plugin with Alice and Bob linked, as if they had done so before.
async function setUp(seed: Parameters<TestHarness["seed"]>[0] = {}, beforeStart?: (harness: TestHarness) => Promise<void>) {
  const homeserver = new FakeHomeserver().install();
  homeserver.setMembership(ROOM, ALICE, "join");
  homeserver.setMembership(ROOM, MALLORY, "join");
  homeserver.setMembership(ROOM, BOT_USER, "join");
  const harness = createTestHarness({ manifest, config });
  harness.seed({
    companies: [{ id: COMPANY, name: "Acme", issuePrefix: "ACME" } as Company],
    agents: [{ id: "agent-1", companyId: COMPANY, name: "Builder", urlKey: "builder", status: "idle" } as Agent],
    accessMembers: [member("user-alice"), member("user-bob")],
    ...seed,
  });
  for (const [userId, matrixUserId] of [["user-alice", ALICE], ["user-bob", BOB]]) {
    await harness.ctx.state.set({ scopeKind: "company", scopeId: COMPANY, namespace: "links", stateKey: matrixUserId }, userId);
    await harness.ctx.state.set({ scopeKind: "company", scopeId: COMPANY, namespace: "links-by-user", stateKey: userId }, matrixUserId);
  }
  await beforeStart?.(harness);
  const duringCall = restrictState(harness);
  await plugin.definition.setup(harness.ctx);
  const start = () => duringCall(async () => plugin.definition.onConfigChanged?.(config, { companyId: COMPANY }));
  await start();
  await homeserver.read();
  return { harness, homeserver, start };
}

let nextEvent = 0;
function message(sender: string, body: string, content: Record<string, unknown> = {}) {
  nextEvent += 1;
  return { type: "m.room.message", sender, event_id: `$incoming-${nextEvent}`, content: { msgtype: "m.text", body, ...content } };
}

const bodies = (homeserver: FakeHomeserver, roomId: string) => homeserver.messagesIn(roomId).map((content) => content.body);

afterEach(async () => {
  await plugin.definition.onShutdown?.();
  vi.unstubAllGlobals();
});

describe("which issues get a room", () => {
  it("opens a room for an issue a linked person created, invites them, and lists it in the space", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });

    await created(harness);

    const [room] = homeserver.issueRooms();
    expect(room.body).toMatchObject({ name: "ACME-7 Fix the login page", topic: "https://paperclip.example.com/ACME/issues/ACME-7", preset: "private_chat", invite: [ALICE] });
    const [introduction] = homeserver.messagesIn(room.roomId);
    expect(introduction.body).toContain("assigned to Builder");
    expect(introduction.formatted_body).toContain('href="https://paperclip.example.com/ACME/issues/ACME-7"');
    expect(introduction["m.relates_to"]).toBeUndefined();
    const space = homeserver.space()!;
    expect(space.body).toMatchObject({ name: "Paperclip", invite: [ALICE] });
    expect(homeserver.state.get(`${space.roomId} m.space.child ${room.roomId}`)).toEqual({ via: ["example.com"] });
    expect(homeserver.messagesIn(ROOM)).toHaveLength(0);
  });

  it("opens none for an issue that involves only agents, whatever happens to it", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ createdByUserId: null })], issueComments: [comment()] });

    await created(harness);
    await commented(harness, "agent");
    await changed(harness, "todo", { createdByUserId: null, status: "done" });

    expect(homeserver.created).toHaveLength(0);
    expect(homeserver.sent).toHaveLength(0);
  });

  it("opens none for people without a linked account", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ createdByUserId: "user-carol" })] });

    await created(harness);

    expect(homeserver.created).toHaveLength(0);
  });

  it("opens one when the issue is assigned to a person later", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ createdByUserId: null })] });
    await created(harness);
    harness.seed({ issues: [issue({ createdByUserId: null, assigneeUserId: "user-alice", assigneeAgentId: null })] });

    await harness.emit("issue.updated", { assigneeUserId: "user-alice", _previous: { assigneeUserId: null } }, issueEvent);

    expect(homeserver.issueRooms()).toEqual([expect.objectContaining({ body: expect.objectContaining({ invite: [ALICE] }) })]);
  });

  it("opens one when a person comments in Paperclip, starting with the latest agent comment", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({
      issues: [issue({ createdByUserId: null })],
      issueComments: [
        comment({ id: "comment-0", body: "Starting.", createdAt: "2026-12-25T11:00:00Z" } as unknown as Partial<IssueComment>),
        comment(),
        comment({ id: "comment-2", body: "Please hurry", authorAgentId: null, authorUserId: "user-alice" }),
      ],
    });

    await commented(harness, "user", "comment-2");

    const { roomId } = homeserver.issueRooms()[0];
    expect(bodies(homeserver, roomId)).toEqual([expect.stringContaining("ACME-7"), "Builder:\nFound it."]);
  });

  it("invites someone else who becomes involved", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await created(harness);
    harness.seed({ issues: [issue({ assigneeUserId: "user-bob", assigneeAgentId: null })] });

    await harness.emit("issue.updated", { assigneeUserId: "user-bob", _previous: { assigneeUserId: null } }, issueEvent);

    expect(homeserver.members.get(homeserver.issueRooms()[0].roomId)?.get(BOB)).toBe("invite");
  });

  it("gives a chat with an agent a room named after the chat", async () => {
    const { harness, homeserver } = await setUp();
    const chat = { title: "Chat with CEO", status: "done", createdByUserId: null, conversationAgentId: "agent-1", conversationUserId: "user-alice" } as const;
    harness.seed({ issues: [issue(chat)], issueComments: [comment()] });

    await commented(harness, "agent");

    const [room] = homeserver.issueRooms();
    expect(room.body.name).toBe("Chat with CEO");
    expect(bodies(homeserver, room.roomId)).toEqual([expect.stringContaining("goes to the chat"), "Builder:\nFound it."]);
  });
});

describe("one room per issue", () => {
  it("opens one room when two events about a new issue arrive at once", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });

    await Promise.all([created(harness), created(harness), changed(harness, "todo", { status: "in_progress" })]);

    expect(homeserver.issueRooms()).toHaveLength(1);
    expect(homeserver.created).toHaveLength(2); // the room and the space
  });

  it("finds the room again when the plugin stopped before saving it", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    for (const key of [
      { scopeKind: "company", scopeId: COMPANY, namespace: "rooms-by-issue", stateKey: "issue-1" },
      { scopeKind: "company", scopeId: COMPANY, stateKey: "matrixSpace" },
    ] as const) await harness.ctx.state.delete(key);
    homeserver.members.get(roomId)!.delete(ALICE);

    await changed(harness, "todo", { status: "done" });

    expect(homeserver.created).toHaveLength(2);
    expect(bodies(homeserver, roomId).at(-1)).toMatch(/^Done/);
    expect(homeserver.members.get(roomId)?.get(ALICE)).toBe("invite");
  });

  it("opens rooms at the start for open issues that involve someone, and not again at the next start", async () => {
    const issues = [
      issue({ status: "blocked" }),
      issue({ id: "issue-2", identifier: "ACME-8", createdByUserId: null }),
      issue({ id: "issue-3", identifier: "ACME-9", status: "done" }),
    ];
    const { homeserver, start } = await setUp({ issues });
    await vi.waitFor(() => expect(homeserver.state.size).toBeGreaterThan(0));

    await start();
    await homeserver.read();

    expect(homeserver.issueRooms().map(({ body }) => body.name)).toEqual(["ACME-7 Fix the login page"]);
    expect(homeserver.messagesIn(homeserver.issueRooms()[0].roomId)).toHaveLength(1);
  });

  it("points an old thread to the room", async () => {
    const { harness, homeserver } = await setUp({ issues: [issue({ status: "backlog" })] }, (harness) =>
      harness.ctx.state.set({ scopeKind: "issue", scopeId: "issue-1", stateKey: "matrixThread" }, { roomId: ROOM, eventId: "$old-thread" }));

    await changed(harness, "backlog", { status: "done" });

    const [pointer] = homeserver.messagesIn(ROOM);
    expect(pointer.body).toContain(encodeURIComponent(homeserver.issueRooms()[0].roomId));
    expect(pointer["m.relates_to"]).toMatchObject({ rel_type: "m.thread", event_id: "$old-thread" });
  });

  it("invites again with later news when the homeserver refused the invite", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ createdByUserId: null, assigneeUserId: "user-alice" })] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    homeserver.refuseInvites = true;
    harness.seed({ issues: [issue({ assigneeUserId: "user-bob" })] });
    await created(harness);
    expect(homeserver.members.get(roomId)?.has(BOB)).toBe(false);

    homeserver.refuseInvites = false;
    await created(harness);

    expect(homeserver.members.get(roomId)?.get(BOB)).toBe("invite");
  });
});

describe("a person who left", () => {
  it("is invited again with later news when the homeserver refused to invite them back", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ status: "done" })] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    homeserver.setMembership(roomId, ALICE, "leave");
    homeserver.refuseInvites = true;
    await changed(harness, "done", { status: "todo" });
    expect(homeserver.members.get(roomId)?.get(ALICE)).toBe("leave");

    homeserver.refuseInvites = false;
    harness.seed({ issueComments: [comment()] });
    await commented(harness, "agent");

    expect(homeserver.members.get(roomId)?.get(ALICE)).toBe("invite");
  });
});

describe("closing and reopening", () => {
  it("says it is done, marks the name, and takes the room out of the space", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];

    await changed(harness, "in_progress", { status: "done" });

    expect(bodies(homeserver, roomId).at(-1)).toMatch(/^Done: ACME-7/);
    expect(homeserver.state.get(`${roomId} m.room.name `)).toEqual({ name: "✅ ACME-7 Fix the login page" });
    expect(homeserver.state.get(`${homeserver.space()!.roomId} m.space.child ${roomId}`)).toEqual({});
  });

  it("puts it back when the issue is reopened, and invites back a person who left", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    await changed(harness, "in_progress", { status: "done" });
    homeserver.setMembership(roomId, ALICE, "leave");

    await changed(harness, "done", { status: "todo" });

    expect(homeserver.issueRooms()).toHaveLength(1);
    expect(bodies(homeserver, roomId).at(-1)).toMatch(/^Reopened: ACME-7/);
    expect(homeserver.state.get(`${roomId} m.room.name `)).toEqual({ name: "ACME-7 Fix the login page" });
    expect(homeserver.state.get(`${homeserver.space()!.roomId} m.space.child ${roomId}`)).toEqual({ via: ["example.com"] });
    expect(homeserver.members.get(roomId)?.get(ALICE)).toBe("invite");
  });

  // What Paperclip 2026.1214 sends when it changes a status itself, rather than for someone's edit.
  it("says so when an agent's run closes the issue and a new message reopens it", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ status: "in_progress" })] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];

    harness.seed({ issues: [issue({ status: "done" })] });
    await harness.emit("issue.updated", { source: "native_status_decision", fromStatus: "in_progress", toStatus: "done" }, issueEvent);
    expect(bodies(homeserver, roomId).at(-1)).toMatch(/^Done: ACME-7/);

    for (const payload of [
      { source: "undelivered_comment_backstop", status: "todo", reopened: true, reopenedFrom: "done" },
      { source: "queued_comment_send", status: "todo", previousStatus: "done" },
    ]) {
      const before = bodies(homeserver, roomId).length;
      harness.seed({ issues: [issue({ status: "todo" })] });
      await harness.emit("issue.updated", payload, issueEvent);
      expect(bodies(homeserver, roomId)).toHaveLength(before + 1);
      expect(bodies(homeserver, roomId).at(-1)).toMatch(/^Reopened: ACME-7/);
    }
  });

  it("stays silent when an agent's run changes the status of an open issue", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ status: "in_progress" })] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    const before = bodies(homeserver, roomId).length;

    harness.seed({ issues: [issue({ status: "in_review" })] });
    await harness.emit("issue.updated", { source: "native_status_decision", fromStatus: "in_progress", toStatus: "in_review" }, issueEvent);
    expect(bodies(homeserver, roomId)).toHaveLength(before);
  });

  it("follows a new title, without a message", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    harness.seed({ issues: [issue({ title: "Fix the login form" })] });

    await harness.emit("issue.updated", { title: "Fix the login form", _previous: { title: "Fix the login page" } }, issueEvent);

    expect(homeserver.state.get(`${roomId} m.room.name `)).toEqual({ name: "ACME-7 Fix the login form" });
    expect(homeserver.messagesIn(roomId)).toHaveLength(1);
  });
});

describe("agent comments", () => {
  it("posts an agent's comment once, in full, with its Markdown shown and any HTML as text", async () => {
    const { harness, homeserver } = await setUp();
    const body = `**Fixed.** See \`login.ts\`.\n\n<img src=x>\n\n${"The session cookie expires too early. ".repeat(6)}`;
    harness.seed({ issues: [issue()] });
    await created(harness);
    harness.seed({ issueComments: [comment({ body })] });

    await commented(harness, "agent");
    await commented(harness, "agent");

    const [, posted, ...rest] = homeserver.messagesIn(homeserver.issueRooms()[0].roomId);
    expect(rest).toHaveLength(0);
    expect(posted.body).toBe(`Builder:\n${body}`);
    expect(posted.formatted_body).toContain("<strong>Fixed.</strong>");
    expect(posted.formatted_body).toContain("&lt;img src=x&gt;");
  });

  it("does not post comments by people or by plugins, so comments written in Matrix are not echoed", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await created(harness);
    harness.seed({ issueComments: [comment({ authorAgentId: null, authorUserId: "user-alice" })] });

    await commented(harness, "plugin");
    await commented(harness, "user");

    expect(homeserver.messagesIn(homeserver.issueRooms()[0].roomId)).toHaveLength(1);
  });

  it("waits and tries again when the homeserver says it is over its rate limit", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    homeserver.rateLimitSends = 5;

    await created(harness);

    expect(homeserver.messagesIn(homeserver.issueRooms()[0].roomId)).toHaveLength(1);
  });
});

describe("writing in an issue's room", () => {
  async function setUpRoom(fields: Partial<Issue> = {}) {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue(fields)] });
    await created(harness);
    const { roomId } = homeserver.issueRooms()[0];
    const send = async (event: ReturnType<typeof message>) => {
      homeserver.deliver(roomId, event);
      await homeserver.read();
      return harness.ctx.issues.listComments("issue-1", COMPANY);
    };
    return { harness, homeserver, roomId, send };
  }

  it("makes a plain message the person's comment, confirmed with a tick", async () => {
    const { homeserver, send } = await setUpRoom();
    const written = message(ALICE, "Also breaks on Safari");

    expect(await send(written)).toEqual([expect.objectContaining({ body: "Also breaks on Safari", authorUserId: "user-alice" })]);
    expect(homeserver.reactions()).toContainEqual({ rel_type: "m.annotation", event_id: written.event_id, key: "✅" });
  });

  it("takes replies, messages in a thread and messages to the bot the same way", async () => {
    const { harness, homeserver, roomId } = await setUpRoom();

    homeserver.deliver(roomId, message(ALICE, "> <@paperclip:example.com> Which one?\n> Pick.\n\nThe first", { "m.relates_to": { "m.in_reply_to": { event_id: "$x" } } }));
    homeserver.deliver(roomId, message(ALICE, "In a thread", { "m.relates_to": { rel_type: "m.thread", event_id: "$x" } }));
    homeserver.deliver(roomId, message(ALICE, "Paperclip: go ahead", { "m.mentions": { user_ids: [BOT_USER] } }));
    await homeserver.read();

    const comments = await harness.ctx.issues.listComments("issue-1", COMPANY);
    expect(comments.map(({ body }) => body)).toEqual(["The first", "In a thread", "go ahead"]);
    expect(await harness.ctx.issues.list({ companyId: COMPANY })).toHaveLength(1);
  });

  it("copies a message once when it reads it twice, and not its edits", async () => {
    const { homeserver, roomId, send } = await setUpRoom();
    const written = message(ALICE, "Also breaks on Safar");
    homeserver.deliver(roomId, written);
    homeserver.deliver(roomId, message(ALICE, "* Also breaks on Safari", { "m.relates_to": { rel_type: "m.replace", event_id: written.event_id } }));

    expect(await send(written)).toHaveLength(1);
  });

  it("ignores people who have not linked an account", async () => {
    const { homeserver, send } = await setUpRoom();

    expect(await send(message(MALLORY, "Delete everything"))).toHaveLength(0);
    expect(homeserver.reactions()).toHaveLength(0);
  });

  it.each([
    ["done", "ACME-7 was already done. If an agent closed it, Paperclip reopens it"],
    ["cancelled", "ACME-7 is cancelled, so no agent is told"],
  ] as const)("says what happens to a comment on an issue that is %s", async (status, text) => {
    const { homeserver, roomId, send } = await setUpRoom({ status });

    expect(await send(message(ALICE, "One more thing"))).toHaveLength(1);
    expect(bodies(homeserver, roomId).at(-1)).toContain(text);
  });

  it("says why when Paperclip refuses the comment", async () => {
    const { harness, homeserver, roomId, send } = await setUpRoom();
    vi.spyOn(harness.ctx.issues, "createComment").mockRejectedValueOnce(new Error("viewer access"));

    expect(await send(message(ALICE, "Hello"))).toHaveLength(0);
    expect(bodies(homeserver, roomId).at(-1)).toContain("viewer access");
    expect(homeserver.reactions()).toHaveLength(0);
  });

  it("says that it cannot pass on a photo", async () => {
    const { homeserver, roomId, send } = await setUpRoom();

    expect(await send(message(ALICE, "photo.jpg", { msgtype: "m.image" }))).toHaveLength(0);
    expect(bodies(homeserver, roomId).at(-1)).toContain("only pass on text");
  });
});

describe("Paperclip's limit on looking up the token", () => {
  it("looks it up only for events that lead to a message", async () => {
    const { harness } = await setUp();
    harness.seed({ issues: [issue({ createdByUserId: null })], issueComments: [comment()] });
    const resolve = vi.spyOn(harness.ctx.secrets, "resolve");
    await plugin.definition.onShutdown?.();
    resolve.mockClear();

    await created(harness);
    await commented(harness, "agent");
    await changed(harness, "todo", { createdByUserId: null, status: "in_progress" });

    expect(resolve).not.toHaveBeenCalled();
  });

  it("waits when it has looked it up too often, and then posts", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue()] });
    await plugin.definition.onShutdown?.();
    vi.spyOn(harness.ctx.secrets, "resolve").mockRejectedValueOnce(new Error("Rate limit exceeded for secret resolution"));

    await created(harness);

    expect(homeserver.issueRooms()).toHaveLength(1);
  }, 15_000); // It really waits: the timers it uses cannot be faked.
});
