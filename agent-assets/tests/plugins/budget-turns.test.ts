// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { loadPlugin } from "./harness";

const savedStep = process.env.SUPERCLAW_STEP_BUDGET;
const savedLineage = process.env.SUPERCLAW_LINEAGE_BUDGET;
afterEach(() => {
  if (savedStep === undefined) delete process.env.SUPERCLAW_STEP_BUDGET;
  else process.env.SUPERCLAW_STEP_BUDGET = savedStep;
  if (savedLineage === undefined) delete process.env.SUPERCLAW_LINEAGE_BUDGET;
  else process.env.SUPERCLAW_LINEAGE_BUDGET = savedLineage;
});

for (const file of ["91_superclaw_step_horizon.ts", "92_superclaw_lineage_budget.ts", "93_superclaw_repeat_command_guard.ts"]) {
  test(`${file}: compaction replay preserves the budget and real input re-arms it`, async () => {
    process.env.SUPERCLAW_STEP_BUDGET = "2";
    process.env.SUPERCLAW_LINEAGE_BUDGET = "2";
    const hooks = await loadPlugin(file, {
      directory: import.meta.dir,
      client: { app: { log: async () => {} } } as never,
    });
    const message = (id: string) => ({
      message: { id, role: "user", sessionID: "root" },
      parts: [{ type: "text", text: "Generate a report" }],
    });
    await hooks["chat.message"]?.({ sessionID: "root" } as never, message("user-1") as never);
    const call = (id: string) => hooks["tool.execute.before"]?.(
      { sessionID: "root", callID: id, tool: "bash" } as never,
      { args: { command: "check-report" } } as never,
    );
    await call("one");
    await call("two");
    await expect(call("three")).rejects.toThrow();

    // Compaction transforms an older history, then replays non-synthetic text
    // under a new user ID. Neither path admits a new user input via chat.message.
    for (const id of ["older-user", "overflow-replay"]) {
      const input = message(id);
      await hooks["experimental.chat.messages.transform"]?.({} as never,
        { messages: [{ info: input.message, parts: input.parts }] } as never);
      await expect(call(id)).rejects.toThrow();
    }
    // Even identical text is a fresh turn when genuinely submitted by the user.
    await hooks["chat.message"]?.({ sessionID: "root" } as never, message("user-2") as never);
    await expect(call("four")).resolves.toBeUndefined();
  });
}
