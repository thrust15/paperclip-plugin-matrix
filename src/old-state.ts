import type { PluginContext } from "@paperclipai/plugin-sdk";
import { errorMessage } from "./matrix.js";

// The sync loop makes calls of its own, outside any call from Paperclip. Paperclip accepts those only
// if they name the company, and state kept for an issue or a project does not. So the plugin keeps all
// its state for the company. Versions up to 0.1.1 did not, and the loop's work sometimes stopped
// half-way. This copies what they kept, for issues that are not closed. It must run while handling a
// call from Paperclip, where any state can be read. The old state stays, so going back works.

const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export async function carryOverOldState(ctx: PluginContext, companyId: string) {
  const copy = async (scopeKind: "issue" | "project", scopeId: string, oldKey: { namespace?: string; stateKey: string }, namespace: string, stateKey: string) => {
    const target = { scopeKind: "company", scopeId: companyId, namespace, stateKey } as const;
    const old = await ctx.state.get({ scopeKind, scopeId, ...oldKey });
    if (old === null || old === undefined) return false;
    if ((await ctx.state.get(target)) === null) await ctx.state.set(target, old);
    return true;
  };
  try {
    for (const project of await ctx.projects.list({ companyId })) {
      await copy("project", project.id, { stateKey: "matrixRoom" }, "project-rooms", project.id);
    }
    for (const issue of await ctx.issues.list({ companyId })) {
      if (CLOSED_STATUSES.has(issue.status)) continue;
      if (!(await copy("issue", issue.id, { stateKey: "matrixThread" }, "threads-by-issue", issue.id))) continue;
      for (const interaction of await ctx.issues.listInteractions(issue.id, companyId)) {
        await copy("issue", issue.id, { namespace: "interaction-messages", stateKey: interaction.id }, "interaction-messages", interaction.id);
      }
    }
  } catch (error) {
    ctx.logger.warn("Could not carry over what an earlier version saved", { companyId, error: errorMessage(error) });
  }
}
