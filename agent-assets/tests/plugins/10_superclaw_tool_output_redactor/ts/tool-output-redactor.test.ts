// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

const SECRET_NAME = "CONTAINER_PLUGIN_TEST_TOKEN";
const originalSecret = process.env[SECRET_NAME];

afterEach(() => {
  if (originalSecret === undefined) delete process.env[SECRET_NAME];
  else process.env[SECRET_NAME] = originalSecret;
});

describe("container tool output redactor", () => {
  test("redacts a sensitive environment value from tool output and title", async () => {
    process.env[SECRET_NAME] = "test-secret-value";
    const hooks = await loadPlugin("10_superclaw_tool_output_redactor.ts", {
      client: { app: { log: async () => {} } } as never,
    });
    const output = {
      title: "Found test-secret-value",
      output: `${SECRET_NAME}=test-secret-value`,
      metadata: {},
    };
    await hooks["tool.execute.after"]?.(
      { tool: "bash", sessionID: "ses_test", callID: "call_test", args: {} } as never,
      output as never,
    );
    expect(output.title).toBe("Found <redacted>");
    expect(output.output).toBe(`${SECRET_NAME}=<redacted>`);
  });

  test("does not change non-string output fields", async () => {
    process.env[SECRET_NAME] = "test-secret-value";
    const hooks = await loadPlugin("10_superclaw_tool_output_redactor.ts", {
      client: { app: { log: async () => {} } } as never,
    });
    const output = { title: 42, output: { value: "test-secret-value" } };
    await hooks["tool.execute.after"]?.(
      { tool: "read", sessionID: "ses_test", callID: "call_test", args: {} } as never,
      output as never,
    );
    expect(output).toEqual({ title: 42, output: { value: "test-secret-value" } });
  });
});
