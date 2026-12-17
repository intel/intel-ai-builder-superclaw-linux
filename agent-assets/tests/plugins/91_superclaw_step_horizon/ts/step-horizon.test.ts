// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadPlugin } from "../../harness";

const ENV_NAME = "SUPERCLAW_STEP_BUDGET";
const savedBudget = process.env[ENV_NAME];

afterEach(() => {
  if (savedBudget === undefined) delete process.env[ENV_NAME];
  else process.env[ENV_NAME] = savedBudget;
});

async function createHooks() {
  process.env[ENV_NAME] = "2";
  return loadPlugin("91_superclaw_step_horizon.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

function turn(sessionID: string, messageID: string) {
  return {
    message: { id: messageID, role: "user", sessionID }, parts: [],
  };
}

function call(sessionID: string, callID: string) {
  return { tool: "read", sessionID, callID };
}

describe("container step horizon", () => {
  test("the primary agent is capped at the agreed 100 model steps", () => {
    const config = JSON.parse(readFileSync(resolve(import.meta.dir, "../../../../agent-config/pro/opencode.jsonc"), "utf8"));
    // Native model steps include the final text-only step.
    expect(config.agent["superclaw-default"].steps).toBe(100);
  });
  test("uses the product budget when launched without a Runtime environment", async () => {
    delete process.env[ENV_NAME];
    const messages: string[] = [];
    const hooks = await loadPlugin("91_superclaw_step_horizon.ts", {
      client: { app: { log: async ({ body }: { body: { message: string } }) => { messages.push(body.message); } } } as never,
    });
    expect(messages[0]).toContain("budget=100");
    for (let n = 0; n < 21; n++) {
      await hooks["tool.execute.before"]?.(call("default-budget", String(n)) as never, {} as never);
    }
  });

  test("blocks tool calls after the configured per-turn budget", async () => {
    const hooks = await createHooks();
    await hooks["chat.message"]?.(
      {} as never,
      turn("ses_step", "user-1") as never,
    );
    await hooks["tool.execute.before"]?.(call("ses_step", "call-1") as never, {} as never);
    await hooks["tool.execute.before"]?.(call("ses_step", "call-2") as never, {} as never);
    await expect(
      hooks["tool.execute.before"]?.(call("ses_step", "call-3") as never, {} as never),
    ).rejects.toThrow(/STEP BUDGET EXHAUSTED/);
  });

  test("starts a fresh budget after a new user turn", async () => {
    const hooks = await createHooks();
    const transform = hooks["chat.message"];
    await transform?.({} as never, turn("ses_turn", "user-1") as never);
    await hooks["tool.execute.before"]?.(call("ses_turn", "call-1") as never, {} as never);
    await hooks["tool.execute.before"]?.(call("ses_turn", "call-2") as never, {} as never);
    await expect(
      hooks["tool.execute.before"]?.(call("ses_turn", "call-3") as never, {} as never),
    ).rejects.toThrow(/STEP BUDGET EXHAUSTED/);

    await transform?.({} as never, turn("ses_turn", "user-2") as never);
    await expect(
      hooks["tool.execute.before"]?.(call("ses_turn", "call-4") as never, {} as never),
    ).resolves.toBeUndefined();
  });

  test("a resumed child uses the parent's new turn budget", async () => {
    const hooks = await createHooks();
    await hooks["chat.message"]?.({} as never, turn("ses_parent", "user-1") as never);
    await hooks.event?.({ event: { type: "session.created", properties: { info: { id: "ses_child", parentID: "ses_parent" } } } } as never);
    for (const id of ["a", "b"]) await hooks["tool.execute.before"]?.(call("ses_child", id) as never, {} as never);
    await hooks["chat.message"]?.({} as never, turn("ses_parent", "user-2") as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_child", "c") as never, {} as never)).resolves.toBeUndefined();
  });
  test("compaction continuation is not a new user turn", async () => {
    const hooks = await createHooks();
    const transform = hooks["experimental.chat.messages.transform"];
    await hooks["chat.message"]?.({} as never, turn("ses_compact_step", "user-1") as never);
    for (const id of ["a", "b"]) await hooks["tool.execute.before"]?.(call("ses_compact_step", id) as never, {} as never);
    await transform?.({} as never, { messages: [
      { info: { id: "user-1", role: "user", sessionID: "ses_compact_step" }, parts: [] },
      { info: { id: "synthetic-continue", role: "user", sessionID: "ses_compact_step" },
        parts: [{ type: "text", synthetic: true, metadata: { compaction_continue: true } }] },
    ] } as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_compact_step", "c") as never, {} as never)).rejects.toThrow(/STEP BUDGET EXHAUSTED/);
  });
  test("the same call ID does not consume budget twice", async () => {
    const hooks = await createHooks();
    for (const id of ["a", "a", "b"]) await hooks["tool.execute.before"]?.(call("ses_dedup_step", id) as never, {} as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_dedup_step", "c") as never, {} as never)).rejects.toThrow(/STEP BUDGET EXHAUSTED/);
  });
  test("warns before exhaustion and clears deleted sessions", async () => {
    const hooks = await createHooks();
    const input = call("ses_cleanup_step", "a");
    await hooks["tool.execute.before"]?.(input as never, {} as never);
    const output = { system: ["base"] };
    await hooks["experimental.chat.system.transform"]?.({ sessionID: input.sessionID, model: {} } as never, output as never);
    expect(output.system[1]).toContain("remaining tool calls: 1");
    await hooks["tool.execute.before"]?.(call("ses_cleanup_step", "b") as never, {} as never);
    await hooks.event?.({ event: { type: "session.deleted", properties: { sessionID: "ses_cleanup_step" } } } as never);
    await expect(hooks["tool.execute.before"]?.(call("ses_cleanup_step", "c") as never, {} as never)).resolves.toBeUndefined();
  });
  test("rejects invalid configured budgets", async () => {
    process.env[ENV_NAME] = "-1";
    await expect(loadPlugin("91_superclaw_step_horizon.ts", { client: { app: { log: async () => {} } } as never }))
      .rejects.toThrow(/Invalid SUPERCLAW_STEP_BUDGET/);
  });
});
