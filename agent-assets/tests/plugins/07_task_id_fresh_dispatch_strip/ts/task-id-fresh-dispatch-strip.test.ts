// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

async function hooks() {
  return loadPlugin("07_task_id_fresh_dispatch_strip.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

function input(tool = "task") {
  return { tool, callID: "call_1234567890", sessionID: "ses_test" };
}

describe("container task-id fresh dispatch strip", () => {
  test("removes a non-session task id from a new dispatch", async () => {
    const pluginHooks = await hooks();
    const output = { args: { prompt: "Process the document", task_id: "convert_scanned_to_markdown" } };
    await pluginHooks["tool.execute.before"]?.(input() as never, output as never);
    expect(output.args).toEqual({ prompt: "Process the document" });
  });

  test("keeps a genuine session id", async () => {
    const pluginHooks = await hooks();
    const output = { args: { prompt: "Resume", task_id: "ses_abc123" } };
    await pluginHooks["tool.execute.before"]?.(input() as never, output as never);
    expect(output.args.task_id).toBe("ses_abc123");
  });

  test("removes alternate task-id spellings and non-string values", async () => {
    const pluginHooks = await hooks();
    const output = { args: { taskId: "label", taskID: 42 } };
    await pluginHooks["tool.execute.before"]?.(input() as never, output as never);
    expect(output.args).toEqual({});
  });

  test("does not modify another tool's arguments", async () => {
    const pluginHooks = await hooks();
    const output = { args: { task_id: "not-a-session" } };
    await pluginHooks["tool.execute.before"]?.(input("read") as never, output as never);
    expect(output.args.task_id).toBe("not-a-session");
  });
});
