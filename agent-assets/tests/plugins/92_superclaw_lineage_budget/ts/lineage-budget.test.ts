// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

const ENV_NAME = "SUPERCLAW_LINEAGE_BUDGET";
const savedBudget = process.env[ENV_NAME];

afterEach(() => {
  if (savedBudget === undefined) delete process.env[ENV_NAME];
  else process.env[ENV_NAME] = savedBudget;
});

async function createHooks() {
  process.env[ENV_NAME] = "2";
  return loadPlugin("92_superclaw_lineage_budget.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

function call(sessionID: string, callID: string) {
  return { tool: "read", sessionID, callID };
}

describe("container lineage budget", () => {
  test("uses the product budget when launched without a Runtime environment", async () => {
    delete process.env[ENV_NAME];
    const messages: string[] = [];
    await loadPlugin("92_superclaw_lineage_budget.ts", {
      client: { app: { log: async ({ body }: { body: { message: string } }) => { messages.push(body.message); } } } as never,
    });
    expect(messages[0]).toContain("budget=250");
  });

  test("counts parent and child tool calls against the same lineage limit", async () => {
    const hooks = await createHooks();
    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "ses_child", parentID: "ses_parent" } },
      },
    } as never);
    await hooks["tool.execute.before"]?.(call("ses_parent", "parent-call") as never, {} as never);
    await hooks["tool.execute.before"]?.(call("ses_child", "child-call") as never, {} as never);
    await expect(
      hooks["tool.execute.before"]?.(call("ses_parent", "over-budget") as never, {} as never),
    ).rejects.toThrow(/CROSS-SESSION BUDGET EXHAUSTED/);
  });

  test("allows calls until the limit is reached", async () => {
    const hooks = await createHooks();
    await expect(
      hooks["tool.execute.before"]?.(call("ses_root", "call-1") as never, {} as never),
    ).resolves.toBeUndefined();
    await expect(
      hooks["tool.execute.before"]?.(call("ses_root", "call-2") as never, {} as never),
    ).resolves.toBeUndefined();
    await expect(
      hooks["tool.execute.before"]?.(call("ses_root", "call-3") as never, {} as never),
    ).rejects.toThrow(/CROSS-SESSION BUDGET EXHAUSTED/);
  });

  test("resumed children share the new parent turn, not the old one", async () => {
    const hooks = await createHooks();
    const turn = (id: string) => ({ message: { role: "user", id, sessionID: "ses_parent" }, parts: [] });
    await hooks["chat.message"]?.({} as never, turn("user-1") as never);
    await hooks.event?.({ event: { type: "session.created", properties: { info: { id: "ses_child", parentID: "ses_parent" } } } } as never);
    for (const id of ["a", "b"]) await hooks["tool.execute.before"]?.(call("ses_child", id) as never, {} as never);
    await hooks["chat.message"]?.({} as never, turn("user-2") as never);
    await hooks["tool.execute.before"]?.(call("ses_child", "c") as never, {} as never);
    await hooks["tool.execute.before"]?.(call("ses_parent", "d") as never, {} as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_parent", "e") as never, {} as never)).rejects.toThrow(/CROSS-SESSION BUDGET EXHAUSTED/);
  });
  test("compaction continuation retains the lineage budget", async () => {
    const hooks = await createHooks();
    const transform = hooks["experimental.chat.messages.transform"];
    await hooks["chat.message"]?.({} as never,
      { message: { role: "user", id: "real", sessionID: "ses_compact_lineage" }, parts: [] } as never);
    for (const id of ["a", "b"]) await hooks["tool.execute.before"]?.(call("ses_compact_lineage", id) as never, {} as never);
    await transform?.({} as never, { messages: [
      { info: { role: "user", id: "real", sessionID: "ses_compact_lineage" }, parts: [] },
      { info: { role: "user", id: "continue", sessionID: "ses_compact_lineage" },
        parts: [{ type: "text", synthetic: true, metadata: { compaction_continue: true } }] },
    ] } as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_compact_lineage", "c") as never, {} as never)).rejects.toThrow(/CROSS-SESSION BUDGET EXHAUSTED/);
  });
  test("the same call ID in one session counts only once", async () => {
    const hooks = await createHooks();
    for (const id of ["a", "a", "b"]) await hooks["tool.execute.before"]?.(call("ses_dedup_lineage", id) as never, {} as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_dedup_lineage", "c") as never, {} as never)).rejects.toThrow(/CROSS-SESSION BUDGET EXHAUSTED/);
  });
  test("warns before exhaustion and clears deleted roots", async () => {
    const hooks = await createHooks();
    const input = call("ses_cleanup_lineage", "a");
    await hooks["tool.execute.before"]?.(input as never, {} as never);
    const output = { system: ["base"] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: input.sessionID, model: {} } as never, output as never);
    expect(output.system[1]).toContain("remaining tool calls: 1");
    await hooks["tool.execute.before"]?.(call("ses_cleanup_lineage", "b") as never, {} as never);
    await hooks.event?.({ event: { type: "session.deleted", properties: { sessionID: "ses_cleanup_lineage" } } } as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_cleanup_lineage", "c") as never, {} as never)).resolves.toBeUndefined();
  });
  test("rejects invalid configured budgets", async () => {
    process.env[ENV_NAME] = "0";
    await expect(loadPlugin("92_superclaw_lineage_budget.ts", { client: { app: { log: async () => {} } } as never }))
      .rejects.toThrow(/Invalid SUPERCLAW_LINEAGE_BUDGET/);
  });
});
