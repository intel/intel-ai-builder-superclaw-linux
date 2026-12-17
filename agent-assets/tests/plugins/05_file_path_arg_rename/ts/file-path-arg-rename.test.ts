// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

async function hooks() {
  return loadPlugin("05_file_path_arg_rename.ts", {
    client: { app: { log: async () => {} } } as never,
  });
}

describe("container file path argument rename", () => {
  test.each(["read", "write", "edit"])("renames file_path for %s", async (tool) => {
    const pluginHooks = await hooks();
    const output = { args: { file_path: "/workspace/file.txt", content: "data" } };
    await pluginHooks["tool.execute.before"]?.(
      { tool, callID: "call_1234567890", sessionID: "ses_test" } as never,
      output as never,
    );
    expect(output.args).toEqual({ filePath: "/workspace/file.txt", content: "data" });
  });

  test("does not overwrite an existing filePath", async () => {
    const pluginHooks = await hooks();
    const output = { args: { filePath: "/keep", file_path: "/drop" } };
    await pluginHooks["tool.execute.before"]?.(
      { tool: "read", callID: "call", sessionID: "ses_test" } as never,
      output as never,
    );
    expect(output.args).toEqual({ filePath: "/keep" });
  });

  test("leaves unrelated tools and arguments unchanged", async () => {
    const pluginHooks = await hooks();
    const output = { args: { file_path: "/workspace/file.txt" } };
    await pluginHooks["tool.execute.before"]?.(
      { tool: "bash", callID: "call", sessionID: "ses_test" } as never,
      output as never,
    );
    expect(output.args).toEqual({ file_path: "/workspace/file.txt" });
  });
});
