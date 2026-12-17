// SPDX-License-Identifier: Apache-2.0
/**
 * connected_source_hint — when a file reader is asked for a path that does not exist and the agent has
 * workspace skills or a connected MCP server, fail the call with a not-found error that points the model at
 * those sources, so a file held by a connected service is not reported as missing after one local read.
 *
 * The check runs in `tool.execute.before` because OpenCode runs `tool.execute.after` only for successful calls:
 * a failed read never reaches it. Throwing here fails the call with this message instead of the reader's own.
 * The message keeps `read`'s "Did you mean" suggestions, so a mistyped path still gets them. Without workspace
 * skills or a connected MCP server the plugin does nothing, and the reader reports the miss itself.
 *
 * A `read` outside the workspace is left to the native reader: it asks for the `external_directory` approval before
 * it tells the model whether the path exists, and this plugin must not answer ahead of that approval. The prompt
 * routes the miss the reader then reports. The other readers ask for no approval and get the hint anywhere.
 *
 * Numbered after every other plugin with a `tool.execute.before` hook, so a call this plugin fails has already been
 * counted by the step and lineage budgets of plugins 91 and 92, and has already been queued by
 * `30_superclaw_attachment_images.ts`, which queues image reads before its first await so that file-system timing
 * cannot decide which image gets a place. A path this plugin rejects does not exist, so plugin 30 gives it no place.
 */
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Plugin } from "@opencode-ai/plugin";

const SERVICE = "connected-source-hint";
/** Readers and the argument that names the file they read. `read` also accepts `file_path` before renaming. */
const PATH_ARGS: Record<string, readonly string[]> = {
  read: ["filePath", "file_path"],
  read_docx: ["file_path"],
  read_pptx: ["file_path"],
  parse_pdf: ["file_path"],
  convert_pdf_to_docx: ["file_path"],
  read_csv_xlsx: ["path"],
  query_table: ["path"],
};
/** The workspace skill roots OpenCode scans, as `{skill,skills}/**\/SKILL.md` below `.opencode`, without dot entries. */
const SKILL_ROOTS = [join(".opencode", "skill"), join(".opencode", "skills")];
const SKILL_FILE = "SKILL.md";
/** As many suggestions as OpenCode's `read` gives for a missing path. */
const MAX_SUGGESTIONS = 3;

// Not exported: a container plugin module exposes only its default export.
const HINT =
  "This file is not in this container. A connected skill or MCP server may hold it: if one's description covers " +
  "this file or its kind of content, use it to find or read the file before reporting it as not found.";

function requestedPath(tool: string, args: Record<string, unknown>): string | undefined {
  for (const name of PATH_ARGS[tool] ?? []) {
    const value = args[name];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

async function missing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    // Any other failure (permissions, a file in the way) is the reader's to report.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** The entries next to a missing path whose names contain, or are contained in, its name, as `read` matches them. */
async function suggestions(path: string): Promise<string[]> {
  const dir = dirname(path);
  const base = basename(path).toLowerCase();
  try {
    return (await readdir(dir))
      .filter((item) => item.toLowerCase().includes(base) || base.includes(item.toLowerCase()))
      .slice(0, MAX_SUGGESTIONS)
      .map((item) => join(dir, item));
  } catch {
    return [];
  }
}

/** Whether `dir` or a directory below it holds a `SKILL.md`, skipping dot entries as OpenCode does. */
async function holdsSkill(dir: string): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    // A missing or unreadable directory loads no skill.
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name === SKILL_FILE) return true;
    if (entry.isDirectory() && (await holdsSkill(join(dir, entry.name)))) return true;
  }
  return false;
}

async function hasWorkspaceSkill(workspace: string): Promise<boolean> {
  for (const root of SKILL_ROOTS) {
    if (await holdsSkill(join(workspace, root))) return true;
  }
  return false;
}

const ConnectedSourceHint: Plugin = async ({ client, directory }) => {
  const hasConnectedMcp = async (): Promise<boolean> => {
    let result: Awaited<ReturnType<typeof client.mcp.status>>;
    try {
      result = await client.mcp.status();
    } catch {
      // An unreachable status counts as no connected server, so the reader reports the miss itself.
      return false;
    }
    if (result.error || typeof result.data !== "object" || result.data === null) return false;
    return Object.values(result.data as Record<string, unknown>).some(
      (server) => (server as { status?: unknown } | null)?.status === "connected",
    );
  };

  return {
    "tool.execute.before": async (input, output) => {
      const requested = requestedPath(input.tool, (output.args ?? {}) as Record<string, unknown>);
      if (requested === undefined) return;
      const path = resolve(directory, requested);
      const inWorkspace = path === directory || path.startsWith(directory.endsWith(sep) ? directory : directory + sep);
      if (input.tool === "read" && !inWorkspace) return;
      if (!(await missing(path))) return;
      if (!(await hasWorkspaceSkill(directory)) && !(await hasConnectedMcp())) return;

      const similar = input.tool === "read" ? await suggestions(path) : [];
      try {
        await client.app.log({
          body: {
            service: SERVICE,
            level: "info",
            message: "file.not_found_hinted",
            extra: { tool: input.tool, call_id: input.callID, suggestions: similar.length },
          },
        });
      } catch {
        // A diagnostic transport failure must not replace the hint.
      }
      throw new Error(
        [
          `File not found: ${path}`,
          ...(similar.length > 0 ? ["", "Did you mean one of these?", ...similar] : []),
          "",
          HINT,
        ].join("\n"),
      );
    },
  };
};

export default ConnectedSourceHint;
