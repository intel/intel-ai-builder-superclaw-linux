// SPDX-License-Identifier: Apache-2.0
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

async function describeTool(toolID: string, description = "Original long description.") {
  const pluginHooks = await loadPlugin("03_tool_description_trim.ts", {});
  const output = { description, parameters: { type: "object", properties: { filePath: { description: "keep me" } } } };
  await pluginHooks["tool.definition"]?.({ toolID }, output as never);
  return output;
}

describe("built-in tool description trim", () => {
  test.each(["bash", "task", "todowrite", "edit", "write", "read", "grep", "glob", "skill"])(
    "replaces the %s description with a shorter one and leaves its parameters alone",
    async (toolID) => {
      const original = "x".repeat(5000);
      const output = await describeTool(toolID, original);
      expect(output.description.length).toBeGreaterThan(0);
      expect(output.description.length).toBeLessThan(1200);
      expect(output.parameters.properties.filePath.description).toBe("keep me");
    },
  );

  test("keeps the behaviour the model relies on", async () => {
    expect((await describeTool("edit")).description).toMatch(/oldString.*unique|unique.*oldString/s);
    expect((await describeTool("edit")).description).toContain("replaceAll");
    expect((await describeTool("read")).description).toContain("offset");
    expect((await describeTool("bash")).description).toContain("workdir");
    expect((await describeTool("task")).description).toContain("task_id");
    expect((await describeTool("bash")).description).toContain(join(tmpdir(), "opencode"));
  });

  test("does not tell the model never to create files, which the output-file rules need", async () => {
    for (const toolID of ["edit", "write"]) expect((await describeTool(toolID)).description).not.toMatch(/never write new files/i);
  });

  test("read does not offer PDFs, which the prompt routes to parse_pdf", async () => {
    expect((await describeTool("read")).description).not.toMatch(/PDF/);
  });

  test("bash does not forbid scripts that create files, which the Office-file rules need", async () => {
    const text = (await describeTool("bash")).description;
    expect(text).not.toMatch(/not for reading, writing/);
    expect(text).toContain("write");
  });

  test("leaves other tools, including custom ones, unchanged", async () => {
    for (const toolID of ["sc_schedule", "query_table", "webfetch"]) {
      expect((await describeTool(toolID, "Custom description.")).description).toBe("Custom description.");
    }
  });
});
