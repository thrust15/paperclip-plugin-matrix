import type { TestHarness } from "@paperclipai/plugin-sdk/testing";

// Paperclip refuses calls from the plugin's own loop that do not name the company, which state kept
// for an issue or project does not; the harness allows them. This makes the harness as strict, except
// while `duringCall` runs something, as Paperclip does while it waits for a call it made.
export function restrictState(harness: TestHarness) {
  const { state } = harness.ctx;
  let calls = 0;
  for (const method of ["get", "set", "delete"] as const) {
    const original = state[method].bind(state) as (...args: unknown[]) => Promise<unknown>;
    (state as unknown as Record<string, unknown>)[method] = async (key: { scopeKind: string }, ...rest: unknown[]) => {
      if (key.scopeKind !== "company" && calls === 0) throw new Error("Missing or unknown invocation scope");
      return original(key, ...rest);
    };
  }
  return async function duringCall<T>(work: () => Promise<T>): Promise<T> {
    calls += 1;
    try {
      return await work();
    } finally {
      calls -= 1;
    }
  };
}
