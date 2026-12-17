// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin, PLUGINS_DIR } from "../../harness";

const HINT = "This file is not in this container. A connected skill or MCP server may hold it";

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "connected-source-hint-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

/** Adds a skill at `.opencode/<dir>/SKILL.md`, by default the Adapter's one-level `skills/<name>` layout. */
function addWorkspaceSkill(dir = "skills/library"): void {
  mkdirSync(join(workspace, ".opencode", dir), { recursive: true });
  writeFileSync(join(workspace, ".opencode", dir, "SKILL.md"), "---\nname: x\n---\n");
}

type Failures = { status?: boolean; log?: boolean };

async function before(tool: string, args: Record<string, unknown>, mcp: Record<string, unknown> = {}, fail: Failures = {}) {
  const logs: Record<string, unknown>[] = [];
  const hooks = await loadPlugin("98_superclaw_connected_source_hint.ts", {
    directory: workspace,
    client: {
      app: {
        log: async (input: { body: Record<string, unknown> }) => {
          if (fail.log) throw new Error("log transport down");
          logs.push(input.body);
        },
      },
      mcp: {
        status: async () => {
          if (fail.status) throw new Error("status transport down");
          return { data: mcp };
        },
      },
    } as never,
  });
  const run = hooks["tool.execute.before"]?.(
    { tool, sessionID: "ses_test", callID: "call_1" } as never,
    { args } as never,
  );
  return { run: run ?? Promise.resolve(), logs };
}

describe("container connected source hint", () => {
  test("points a missing workspace read at a connected MCP server", async () => {
    const { run, logs } = await before("read", { filePath: "report.md" }, { homedm: { status: "connected" } });
    await expect(run).rejects.toThrow(`File not found: ${join(workspace, "report.md")}\n\n${HINT}`);
    expect(logs).toEqual([
      expect.objectContaining({ message: "file.not_found_hinted", extra: { tool: "read", call_id: "call_1", suggestions: 0 } }),
    ]);
  });

  test.each([
    ["read_docx", { file_path: "report.docx" }],
    ["read_csv_xlsx", { path: "sales.xlsx" }],
  ])("points a missing %s path, resolved under the workspace, at a workspace skill", async (tool, args) => {
    addWorkspaceSkill();
    const { run } = await before(tool, args);
    await expect(run).rejects.toThrow(`File not found: ${join(workspace, Object.values(args)[0])}`);
    await expect(run).rejects.toThrow(HINT);
  });

  test.each(["skills/family/library", "skill/library"])("finds a workspace skill at .opencode/%s", async (dir) => {
    addWorkspaceSkill(dir);
    await expect((await before("read", { filePath: "report.md" })).run).rejects.toThrow(HINT);
  });

  test("keeps read's suggestions for a mistyped workspace path", async () => {
    addWorkspaceSkill();
    writeFileSync(join(workspace, "report-final.md"), "x");
    const { run } = await before("read", { filePath: join(workspace, "report") });
    await expect(run).rejects.toThrow(`Did you mean one of these?\n${join(workspace, "report-final.md")}\n\n${HINT}`);
  });

  test("leaves a missing read outside the workspace to the reader and its approval", async () => {
    addWorkspaceSkill();
    const { run, logs } = await before("read", { filePath: "/nas/report.md" }, { homedm: { status: "connected" } });
    await expect(run).resolves.toBeUndefined();
    expect(logs).toEqual([]);
  });

  test("points a missing path outside the workspace at a connected source for a reader without approval", async () => {
    addWorkspaceSkill();
    await expect((await before("read_docx", { file_path: "/nas/report.docx" })).run)
      .rejects.toThrow(`File not found: /nas/report.docx\n\n${HINT}`);
  });

  test("still gives the hint when logging fails", async () => {
    const { run } = await before("read", { filePath: "report.md" }, { homedm: { status: "connected" } }, { log: true });
    await expect(run).rejects.toThrow(HINT);
  });

  test("leaves the miss to the reader when the MCP status is unreachable and there is no skill", async () => {
    const { run } = await before("read", { filePath: "report.md" }, {}, { status: true });
    await expect(run).resolves.toBeUndefined();
  });

  test("leaves a missing path to the reader without workspace skills or a connected MCP server", async () => {
    mkdirSync(join(workspace, ".opencode", "skills", "no-skill-file"), { recursive: true });
    addWorkspaceSkill("skills/.hidden/library");
    const { run, logs } = await before("read", { filePath: "report.md" }, { homedm: { status: "failed" } });
    await expect(run).resolves.toBeUndefined();
    expect(logs).toEqual([]);
  });

  test("leaves existing files and other tools alone", async () => {
    addWorkspaceSkill();
    writeFileSync(join(workspace, "notes.md"), "x");
    await expect((await before("read", { filePath: join(workspace, "notes.md") })).run).resolves.toBeUndefined();
    await expect((await before("bash", { command: "cat /nas/report.md" })).run).resolves.toBeUndefined();
  });

  test("leaves an existing file outside the workspace to the reader and its approval", async () => {
    addWorkspaceSkill();
    const outside = mkdtempSync(join(tmpdir(), "connected-source-hint-outside-"));
    try {
      writeFileSync(join(outside, "report.md"), "x");
      const { run, logs } = await before("read", { filePath: join(outside, "report.md") }, { homedm: { status: "connected" } });
      await expect(run).resolves.toBeUndefined();
      expect(logs).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("runs after every other tool.execute.before hook", () => {
    const own = "98_superclaw_connected_source_hint.ts";
    const others = readdirSync(PLUGINS_DIR)
      .filter((file) => file !== own && readFileSync(join(PLUGINS_DIR, file), "utf8").includes('"tool.execute.before"'));
    expect(others.length).toBeGreaterThan(0);
    expect(others.filter((file) => file > own)).toEqual([]);
  });

  test("a hinted miss still counts against the step and lineage budgets", async () => {
    const saved = { step: process.env.SUPERCLAW_STEP_BUDGET, lineage: process.env.SUPERCLAW_LINEAGE_BUDGET };
    process.env.SUPERCLAW_STEP_BUDGET = "2";
    process.env.SUPERCLAW_LINEAGE_BUDGET = "2";
    try {
      addWorkspaceSkill();
      const client = { app: { log: async () => {} }, mcp: { status: async () => ({ data: {} }) } } as never;
      // OpenCode runs the hooks in file-name order and stops at the first that throws.
      const chain = await Promise.all(
        ["91_superclaw_step_horizon.ts", "92_superclaw_lineage_budget.ts", "98_superclaw_connected_source_hint.ts"]
          .map((file) => loadPlugin(file, { directory: workspace, client })),
      );
      for (const hooks of chain) {
        await hooks["chat.message"]?.({ sessionID: "root" } as never, {
          message: { id: "user-1", role: "user", sessionID: "root" },
          parts: [{ type: "text", text: "Read report.md" }],
        } as never);
      }
      const read = async (callID: string) => {
        for (const hooks of chain) {
          await hooks["tool.execute.before"]?.({ tool: "read", sessionID: "root", callID } as never,
            { args: { filePath: "report.md" } } as never);
        }
      };
      await expect(read("one")).rejects.toThrow(HINT);
      await expect(read("two")).rejects.toThrow(HINT);
      await expect(read("three")).rejects.toThrow("STEP BUDGET");
    } finally {
      for (const [name, value] of [["SUPERCLAW_STEP_BUDGET", saved.step], ["SUPERCLAW_LINEAGE_BUDGET", saved.lineage]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
