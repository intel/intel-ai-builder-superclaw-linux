// SPDX-License-Identifier: Apache-2.0
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { applyEdits, getNodeValue, modify, parseTree, visit, type ParseError } from "jsonc-parser";
import { RuntimeMcpNameSchema, RuntimeMcpUpdateSchema, type RuntimeExtensionDiagnostic, type RuntimeMcpPage,
  type RuntimeMcpUpdate, type RuntimeMcpView } from "@superclaw/contracts";
import { ProjectConfigError } from "../../errors";
import type { ProjectExtensionFiles } from "../../types";
import { errno } from "../../../errno";
import { logger } from "../../../log";
import { ROOT_PROJECT_CONFIG_NAMES } from "./layout";

const log = logger("adapter");
function invalid(message: string): never { throw new ProjectConfigError("invalid", message); }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
async function checkWorkspaceConfig(storage: ProjectExtensionFiles): Promise<void> {
  for (const name of ROOT_PROJECT_CONFIG_NAMES) {
    try { await lstat(join(storage.workspace, name)); }
    catch (error) { if (errno(error) === "ENOENT") continue; throw error; }
    invalid(`Workspace root ${name} is present. Review and migrate configuration to .opencode/opencode.json on the host before using MCP management`);
  }
}
async function configuration(storage: ProjectExtensionFiles): Promise<{ text: string; mcp: Record<string, unknown> }> {
  await storage.directory([]);
  try {
    await lstat(join(storage.root, "opencode.jsonc"));
    invalid("Merge project opencode.jsonc into opencode.json before using MCP management");
  } catch (error) { if (errno(error) !== "ENOENT") throw error; }
  let text: string;
  try {
    const bytes = await storage.read(["opencode.json"], 1_000_000);
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { return invalid("Project opencode.json must use UTF-8"); }
  }
  catch (error) { if (errno(error) !== "ENOENT") throw error; text = "{}\n"; }
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || !tree) invalid("Project opencode.json must be a valid configuration object");
  const value: unknown = getNodeValue(tree);
  if (!record(value)) invalid("Project opencode.json must be a valid configuration object");
  const objects: Set<string>[] = [];
  visit(text, {
    onObjectBegin: () => { objects.push(new Set()); },
    onObjectProperty: (name) => {
      const names = objects.at(-1)!;
      if (names.has(name)) invalid("Project opencode.json contains duplicate object keys");
      names.add(name);
    },
    onObjectEnd: () => { objects.pop(); },
  }, { allowTrailingComma: true });
  const mcp = value.mcp;
  if (mcp !== undefined && !record(mcp)) invalid("Project mcp configuration must be an object");
  return { text, mcp: mcp === undefined ? {} : mcp };
}
function remote(value: unknown): RuntimeMcpUpdate {
  const result = RuntimeMcpUpdateSchema.safeParse(value);
  if (!result.success) invalid("Project MCP entries must use supported remote configuration fields");
  return result.data;
}
function checkName(name: string): void {
  if (!RuntimeMcpNameSchema.safeParse(name).success) invalid("Invalid MCP name");
}
export const projectMcp = {
  async list(storage: ProjectExtensionFiles): Promise<RuntimeMcpPage> {
    return storage.run<RuntimeMcpPage>(false, async () => {
      let config;
      try { config = await configuration(storage); }
      catch (error) { if (errno(error) !== "ENOENT") throw error; return { type: "remote", items: [], diagnostics: [], next_cursor: null }; }
      const items: RuntimeMcpView[] = [];
      const diagnostics: RuntimeExtensionDiagnostic[] = [];
      for (const [name, value] of Object.entries(config.mcp).sort(([a], [b]) => a.localeCompare(b))) {
        if (record(value) && value.type === "local") continue;
        if (!RuntimeMcpNameSchema.safeParse(name).success) {
          diagnostics.push({ name, reason: "unsupported_name" });
          continue;
        }
        if (!record(value) || value.type !== "remote") {
          diagnostics.push({ name, reason: "unsupported_entry" });
          continue;
        }
        const parsed = RuntimeMcpUpdateSchema.safeParse(value);
        if (!parsed.success) {
          diagnostics.push({ name, reason: "unsupported_configuration" });
          continue;
        }
        const { headers, ...entry } = parsed.data;
        items.push({ name, ...entry, headers: Object.fromEntries(Object.keys(headers ?? {}).map((key) => [key, null])) });
      }
      return { type: "remote", items, diagnostics, next_cursor: null };
    }, () => checkWorkspaceConfig(storage));
  },
  async put(storage: ProjectExtensionFiles, name: string, input: RuntimeMcpUpdate): Promise<void> {
    checkName(name);
    const next = remote(input);
    await storage.run(true, async () => {
      const config = await configuration(storage);
      if (Object.hasOwn(config.mcp, name)) {
        const previous = remote(config.mcp[name]);
        if (next.headers === undefined && previous.headers !== undefined) next.headers = previous.headers;
      }
      const text = applyEdits(config.text, modify(config.text, ["mcp", name], next,
        { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } }));
      if (Buffer.byteLength(text) > 1_000_000) invalid("Project configuration exceeds 1000000 bytes");
      await storage.replaceFile("opencode.json", text);
      log.info("extensions.mcp_saved", { count: 1 });
    }, () => checkWorkspaceConfig(storage));
  },
  async remove(storage: ProjectExtensionFiles, name: string): Promise<void> {
    checkName(name);
    await storage.run(true, async () => {
      const config = await configuration(storage);
      if (!Object.hasOwn(config.mcp, name)) {
        throw new ProjectConfigError("not_found", "MCP entry not found");
      }
      const current = config.mcp[name];
      if (!record(current) || current.type !== "remote") invalid("Only remote project MCP entries can be deleted");
      await storage.replaceFile("opencode.json", applyEdits(config.text, modify(config.text, ["mcp", name], undefined, {})));
      log.info("extensions.mcp_deleted", { count: 1 });
    }, () => checkWorkspaceConfig(storage));
  },
};
