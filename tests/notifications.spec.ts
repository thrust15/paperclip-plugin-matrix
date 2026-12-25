import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, Company, Issue, Project } from "@paperclipai/plugin-sdk";
import type { TestHarness } from "@paperclipai/plugin-sdk/testing";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { FakeHomeserver, HOMESERVER } from "./fake-homeserver.js";

const COMPANY = "co-1";
const DEFAULT_ROOM = "!default";
const PROJECT_ROOM = "!backend";

const config = {
  homeserverUrl: HOMESERVER,
  accessToken: "token-ref",
  paperclipUrl: "https://paperclip.example.com/",
  defaultRoom: DEFAULT_ROOM,
};

// The harness's entity types are the full server shapes; tests fill in only the fields the plugin reads.
const company = { id: COMPANY, name: "Acme", issuePrefix: "ACME" } as Company;
const projects = [
  { id: "proj-backend", companyId: COMPANY, name: "Backend" },
  { id: "proj-docs", companyId: COMPANY, name: "Docs" },
] as Project[];
const agents = [{ id: "agent-1", companyId: COMPANY, name: "Builder" }] as Agent[];
// The SDK does not export the Approval type, so take it from the harness.
type Approval = NonNullable<Parameters<TestHarness["seed"]>[0]["approvals"]>[number];

function issue(fields: Partial<Issue>): Issue {
  return {
    id: "issue-1",
    companyId: COMPANY,
    projectId: null,
    identifier: "ACME-7",
    title: "Fix the login page",
    status: "todo",
    assigneeAgentId: null,
    ...fields,
  } as Issue;
}

async function setUp(pluginConfig: Record<string, unknown> = config) {
  const homeserver = new FakeHomeserver().install();
  const harness = createTestHarness({ manifest, config: pluginConfig });
  harness.seed({ companies: [company], projects, agents });
  await plugin.definition.setup(harness.ctx);
  // Picked in the Backend project's Matrix tab.
  await harness.performAction(
    "setProjectRoom",
    { projectId: "proj-backend", roomId: PROJECT_ROOM },
    { companyId: COMPANY, actor: { type: "user", userId: "user-alice", companyId: COMPANY } },
  );
  return { harness, homeserver };
}

afterEach(async () => {
  await plugin.definition.onShutdown?.();
  vi.unstubAllGlobals();
});

describe("other notifications", () => {
  it("asks for an approval, naming who requested it", async () => {
    const { harness, homeserver } = await setUp();
    const approval = { id: "appr-1", companyId: COMPANY, type: "hire_agent", requestedByAgentId: "agent-1", status: "pending" } as Approval;
    harness.seed({ approvals: [approval] });

    await harness.emit("approval.created", {}, { companyId: COMPANY, entityType: "approval", entityId: "appr-1" });

    const [message] = homeserver.messagesIn(DEFAULT_ROOM);
    expect(message.body).toMatch(/approval/i);
    expect(message.body).toContain("hire agent");
    expect(message.body).toContain("Builder");
    expect(message.formatted_body).toContain('href="https://paperclip.example.com/ACME/approvals/appr-1"');
  });

  it("reports a failed run on an issue without a room with its agent, issue and error, in the project's room", async () => {
    const { harness, homeserver } = await setUp();
    harness.seed({ issues: [issue({ projectId: "proj-backend" })] });

    await harness.emit(
      "agent.run.failed",
      { runId: "run-1", agentId: "agent-1", issueId: "issue-1", error: "Process exited with code 1" },
      { companyId: COMPANY, entityType: "heartbeat_run", entityId: "run-1" },
    );

    // The run worked on a Backend issue, so the Backend room hears about it.
    const [message] = homeserver.messagesIn(PROJECT_ROOM);
    expect(message.body).toContain("Builder");
    expect(message.body).toContain("ACME-7");
    expect(message.body).toContain("Process exited with code 1");
  });

  it("tells a budget warning apart from a reached limit", async () => {
    const { harness, homeserver } = await setUp();
    const base = { companyId: COMPANY, entityType: "budget_incident" };

    await harness.emit("budget.incident.opened", { scopeType: "agent", scopeId: "agent-1", amountObserved: 8_000, amountLimit: 10_000 }, { ...base, entityId: "inc-1" });
    await harness.emit("budget.incident.opened", { scopeType: "company", scopeId: COMPANY, amountObserved: 10_250, amountLimit: 10_000 }, { ...base, entityId: "inc-2" });

    const [warning, limit] = homeserver.messagesIn(DEFAULT_ROOM);
    expect(warning.body).toContain("Builder");
    expect(warning.body).toContain("$80.00 of $100.00");
    expect(warning.body).not.toMatch(/paused/i);
    expect(limit.body).toContain("Acme");
    expect(limit.body).toMatch(/paused/i);
  });
});

describe("rooms", () => {
  const budget = (harness: TestHarness) =>
    harness.emit("budget.incident.opened", { scopeType: "company", scopeId: COMPANY, amountObserved: 8_000, amountLimit: 10_000 }, { companyId: COMPANY, entityType: "budget_incident", entityId: "inc-1" });

  it("posts to a room given as an alias", async () => {
    const { harness, homeserver } = await setUp({ ...config, defaultRoom: "#general:example.com" });
    homeserver.aliases.set("#general:example.com", "!general");

    await budget(harness);

    expect(homeserver.messagesIn("!general")).toHaveLength(1);
  });

  it("sends nothing when no room is set", async () => {
    const { harness, homeserver } = await setUp({ homeserverUrl: HOMESERVER, accessToken: "token-ref" });

    await budget(harness);

    expect(homeserver.sent).toHaveLength(0);
  });

  it("joins the default room when the settings are saved", async () => {
    const { homeserver } = await setUp();

    await plugin.definition.onConfigChanged?.(config, { companyId: COMPANY });

    expect(homeserver.joined).toEqual([DEFAULT_ROOM]);
  });

  it("offers the rooms the bot is in, by name, in a project's Matrix tab", async () => {
    const { harness, homeserver } = await setUp();
    homeserver.joined.push(DEFAULT_ROOM, PROJECT_ROOM, "!unnamed");
    homeserver.roomNames.set(DEFAULT_ROOM, "General");
    homeserver.roomNames.set(PROJECT_ROOM, "Backend team");

    const choices = await harness.getData("projectRoom", { companyId: COMPANY, projectId: "proj-backend" });

    expect(choices).toEqual({
      connected: true,
      rooms: [
        { roomId: "!unnamed", name: "!unnamed" },
        { roomId: PROJECT_ROOM, name: "Backend team" },
        { roomId: DEFAULT_ROOM, name: "General" },
      ],
      selected: PROJECT_ROOM,
    });
  });
});
