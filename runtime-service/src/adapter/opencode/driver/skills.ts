// SPDX-License-Identifier: Apache-2.0
// Which workspace skills the native process loaded. It skips a `SKILL.md` with no string `name`, a YAML error and a
// directory it cannot enter without anything reaching the container log, so the Adapter compares what it loaded with
// what the workspace holds and logs the difference.
import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { AdapterError } from "../../errors";
import type { LoadedSkills } from "../../types";
import { errorFields, logger } from "../../../log";
import type { OpenCodeClient } from "../protocol/client";
import { OPENCODE_EXTENSION_LAYOUT } from "./layout";
import { object } from "../protocol/values";

const log = logger("adapter");
/** The native process scans `{skill,skills}/**\/SKILL.md` below each `.opencode` directory, without dot entries. */
const ROOTS = ["skill", "skills"] as const;
const SKILL_FILE = "SKILL.md";
const LISTED = 10;

export type SkippedReason = "not_loaded" | "unreadable";
export interface SkillAudit {
  /** Skills the native process loaded, from every source. */
  readonly loaded: number;
  /** `SKILL.md` files found under the workspace's `.opencode`. */
  readonly workspace: number;
  /** Directories relative to the workspace's `.opencode`, such as `skills/report`, sorted. */
  readonly notLoaded: readonly string[];
  readonly unreadable: readonly string[];
}

function denied(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === "EACCES" || code === "EPERM";
}
/** Missing, or a broken or looping link, which the native scan ignores as well. */
function absent(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG";
}

interface Found { readonly files: Map<string, string>; readonly unreadable: string[] }

/** Follows symbolic links as the native scan does; `seen` stops a link cycle. */
async function walk(dir: string, rel: string, found: Found, seen: Set<string>): Promise<void> {
  let real: string;
  try { real = await realpath(dir); } catch (error) {
    if (absent(error)) return;
    if (denied(error)) { found.unreadable.push(rel); return; }
    throw error;
  }
  if (seen.has(real)) return;
  seen.add(real);
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (error) {
    if (absent(error)) return;
    if (denied(error)) { found.unreadable.push(rel); return; }
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try { const target = await stat(path); isDir = target.isDirectory(); isFile = target.isFile(); }
      catch (error) { if (absent(error) || denied(error)) continue; throw error; }
    }
    if (isDir) await walk(path, `${rel}/${entry.name}`, found, seen);
    else if (isFile && entry.name === SKILL_FILE) {
      try { await access(path, constants.R_OK); found.files.set(await realpath(path), rel); }
      catch (error) { if (!denied(error)) throw error; found.unreadable.push(rel); }
    }
  }
}

async function loadedFiles(client: Pick<OpenCodeClient, "json">): Promise<{ count: number; files: Map<string, string> }> {
  const { value } = await client.json("GET", "/skill");
  if (!Array.isArray(value)) throw new AdapterError("protocol_error");
  const files = new Map<string, string>();
  for (const item of value) {
    const entry = object(item);
    const location = entry?.location;
    if (typeof entry?.name !== "string") throw new AdapterError("protocol_error");
    if (typeof location !== "string") continue;
    // Built-in skills have no file; a location that no longer resolves cannot match a workspace file either.
    try { files.set(await realpath(location), entry.name); } catch (error) { if (!absent(error) && !denied(error)) throw error; }
  }
  return { count: value.length, files };
}

/**
 * Split the native skills into those loaded from their own managed directory under the same name and all others.
 * A location that no longer resolves, such as a deleted project file or `<built-in>`, is compared as reported.
 */
export async function loadedWorkspaceSkills(client: Pick<OpenCodeClient, "json">, workspace: string): Promise<LoadedSkills> {
  const [{ value }, root] = await Promise.all([client.json("GET", "/skill"), realpath(workspace)]);
  if (!Array.isArray(value)) throw new AdapterError("protocol_error");
  const { root: extensions, skills } = OPENCODE_EXTENSION_LAYOUT;
  const managed = new Set<string>(), elsewhere = new Set<string>();
  for (const item of value) {
    const entry = object(item);
    if (typeof entry?.name !== "string") throw new AdapterError("protocol_error");
    let location = typeof entry.location === "string" && isAbsolute(entry.location) ? entry.location : undefined;
    if (location) {
      try { location = await realpath(location); } catch (error) { if (!absent(error) && !denied(error)) throw error; }
    }
    const path = location ? relative(root, location).split(sep).join("/") : undefined;
    (path === `${extensions}/${skills}/${entry.name}/SKILL.md` ? managed : elsewhere).add(entry.name);
  }
  return { managed: [...managed], elsewhere: [...elsewhere] };
}

/** Compare the skills the native process reports with the `SKILL.md` files under `<workspace>/.opencode`. */
export async function auditSkills(client: Pick<OpenCodeClient, "json">, workspace: string): Promise<SkillAudit> {
  const found: Found = { files: new Map(), unreadable: [] };
  const seen = new Set<string>();
  const [loaded] = await Promise.all([loadedFiles(client),
    (async () => { for (const root of ROOTS) await walk(join(workspace, ".opencode", root), root, found, seen); })()]);
  const notLoaded = [...found.files].filter(([file]) => !loaded.files.has(file)).map(([, rel]) => rel);
  return { loaded: loaded.count, workspace: found.files.size + found.unreadable.length,
    notLoaded: notLoaded.toSorted(), unreadable: found.unreadable.toSorted() };
}

/** Log the audit; it is diagnostic only, so a failure is logged and never thrown. */
export async function reportSkills(client: Pick<OpenCodeClient, "json">, workspace: string): Promise<void> {
  const started = performance.now();
  let audit: SkillAudit;
  try { audit = await auditSkills(client, workspace); } catch (error) {
    log.warn("skills.audit_failed", { ...errorFields(error), duration_ms: Math.round(performance.now() - started) });
    return;
  }
  log.info("skills.loaded", { count: audit.loaded, workspace_count: audit.workspace, duration_ms: Math.round(performance.now() - started) });
  const skipped: Record<SkippedReason, readonly string[]> = { not_loaded: audit.notLoaded, unreadable: audit.unreadable };
  for (const [reason, dirs] of Object.entries(skipped)) {
    if (dirs.length) log.warn("skills.skipped", { reason, count: dirs.length, skills: dirs.slice(0, LISTED).join(",") });
  }
}
