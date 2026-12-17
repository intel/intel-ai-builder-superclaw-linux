// SPDX-License-Identifier: Apache-2.0
/**
 * Declare the workspace files a tool call created or changed in the call's `metadata.artifacts`, where the Adapter
 * reads artifacts for every tool. Detection follows the file system and the workspace's ignore files, so it holds no
 * list of tools, commands or file types, and it changes only metadata: the output the model reads is untouched.
 */
import type { Plugin } from "@opencode-ai/plugin";
import ignore, { type Ignore } from "ignore";
import { closeSync, lstatSync, openSync, opendirSync, readFileSync, readSync, type Dirent } from "node:fs";
import { join } from "node:path";

/** Files declared per call: the value of `artifacts.per_turn`, which this profile cannot import. */
const MAX_DECLARED = 100;
/** Entries one scan evaluates; together with the listing limit it bounds how long a scan takes. */
const MAX_ENTRIES = 20_000;
/** Entries read from one directory listing, which is read and sorted without yielding. */
const MAX_LISTING = 20_000;
/** Entries of a directory's head, and of each piece of a tail, evaluated between two yields to the event loop. */
const CHUNK = 1000;
const MAX_PENDING = 1024;
const MAX_REMEMBERED = 10_000;
/** File systems with one-second timestamps can stamp a write up to a second before the call started. */
const MARGIN_MS = 1000;
const SLOW_MS = 200;
const MAX_IGNORE_BYTES = 64 * 1024;
const MAX_IGNORE_PATTERNS = 1000;
/**
 * Directories that package managers and interpreters fill with installed dependencies and caches. They are not
 * results of the work and can hold more entries than one scan reads, so they are not read, whatever the ignore files say.
 */
const DEPENDENCY_DIRECTORIES = new Set(["node_modules", "bower_components", "jspm_packages", "site-packages", "__pycache__"]);
/** The file that marks a Python virtual environment, whatever the directory is called. */
const VIRTUAL_ENVIRONMENT = "pyvenv.cfg";
/** The Cache Directory Tagging Specification: a cache directory holds this file, starting with the signature. */
const CACHE_TAG = "CACHEDIR.TAG";
const CACHE_SIGNATURE = Buffer.from("Signature: 8a477f597d28d172789f06886806bc55");

type Changed = { path: string; depth: number; stamp: string };
type IgnoreSkipReason = "too_large" | "too_many_patterns" | "unreadable";
/** The matcher of one ignore file, with the workspace-relative directory it belongs to ("" for the root). */
type Matcher = { base: string; rules: Ignore };
/** The matchers that apply to the entries of a directory, each list deepest first: `.ignore` files win over `.gitignore`. */
type Rules = { ignores: Matcher[]; gitignores: Matcher[] };
type Directory = { path: string; depth: number; rules: Rules };
type Tail = { directory: Directory; entries: Dirent[]; next: number };
type Scan = { changed: Changed[]; entries: number; limited?: "entries" | "listing"; ignoreSkipped: Set<IgnoreSkipReason> };

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/** Drop the oldest entries of an insertion-ordered map until it holds at most `limit`. */
function trim(map: Map<string, unknown>, limit: number): void {
  for (const key of map.keys()) {
    if (map.size <= limit) return;
    map.delete(key);
  }
}
const gone = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(String(object(error)?.code));
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const byName = (a: Dirent, b: Dirent): number => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const relative = (matcher: Matcher, path: string): string => matcher.base ? path.slice(matcher.base.length + 1) : path;

/** The ignore file `name` of a directory as a matcher; a file the scan does not apply adds its reason to `skipped`. */
function ignoreFile(root: string, directory: string, name: string, skipped: Set<IgnoreSkipReason>): Matcher | undefined {
  const file = join(root, directory, name);
  let text: string;
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) return undefined;
    if (info.size > MAX_IGNORE_BYTES) { skipped.add("too_large"); return undefined; }
    const data = readFileSync(file);
    if (data.length > MAX_IGNORE_BYTES) { skipped.add("too_large"); return undefined; }
    text = data.toString("utf8");
  } catch (error) {
    if (!gone(error)) skipped.add("unreadable");
    return undefined;
  }
  const patterns = text.split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("#")).length;
  if (patterns > MAX_IGNORE_PATTERNS) { skipped.add("too_many_patterns"); return undefined; }
  // Git on Linux matches case-sensitively.
  return { base: directory, rules: ignore({ ignorecase: false }).add(text) };
}

/** The rules for the entries of a directory: its own ignore files, deeper than every inherited one, come first. */
function directoryRules(root: string, directory: Directory, skipped: Set<IgnoreSkipReason>): Rules {
  const own = ignoreFile(root, directory.path, ".ignore", skipped);
  const git = ignoreFile(root, directory.path, ".gitignore", skipped);
  if (!own && !git) return directory.rules;
  return {
    ignores: own ? [own, ...directory.rules.ignores] : directory.rules.ignores,
    gitignores: git ? [git, ...directory.rules.gitignores] : directory.rules.gitignores,
  };
}

/**
 * The rules that apply below an entry the rules admit, or `undefined` when they exclude it, by ripgrep's precedence: the
 * first matcher that ignores or re-includes the entry decides. When a matcher re-includes a directory, the matchers
 * after it that exclude the directory stop applying to it, as they would otherwise exclude everything below it.
 */
function admitted(rules: Rules, path: string, directory: boolean): Rules | undefined {
  const suffix = directory ? "/" : "";
  const order = [...rules.ignores, ...rules.gitignores];
  for (const [n, matcher] of order.entries()) {
    const result = matcher.rules.test(relative(matcher, path) + suffix);
    if (result.ignored) return undefined;
    if (!result.unignored) continue;
    if (!directory) return rules;
    const overridden = new Set(order.slice(n + 1).filter((lower) => lower.rules.test(`${relative(lower, path)}/`).ignored));
    if (!overridden.size) return rules;
    return { ignores: rules.ignores.filter((matcher) => !overridden.has(matcher)),
      gitignores: rules.gitignores.filter((matcher) => !overridden.has(matcher)) };
  }
  return rules;
}

/** A directory below the workspace root that holds a virtual environment or a tagged cache. */
function marked(root: string, path: string): boolean {
  if (lstatSync(join(root, path, VIRTUAL_ENVIRONMENT), { throwIfNoEntry: false })?.isFile()) return true;
  const tag = join(root, path, CACHE_TAG);
  if (!lstatSync(tag, { throwIfNoEntry: false })?.isFile()) return false;
  let descriptor: number;
  try { descriptor = openSync(tag, "r"); } catch (error) { if (gone(error)) return false; throw error; }
  try {
    const head = Buffer.alloc(CACHE_SIGNATURE.length);
    return readSync(descriptor, head, 0, head.length, 0) === head.length && head.equals(CACHE_SIGNATURE);
  } finally { closeSync(descriptor); }
}

/** At most `MAX_LISTING` entries of a directory in name order, whether more were left, or `undefined` when it is gone. */
function list(root: string, path: string): { entries: Dirent[]; capped: boolean } | undefined {
  let handle: ReturnType<typeof opendirSync>;
  try { handle = opendirSync(join(root, path)); } catch (error) { if (gone(error)) return undefined; throw error; }
  const entries: Dirent[] = [];
  let capped = false;
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (entries.length === MAX_LISTING) { capped = true; break; }
      entries.push(entry);
    }
  } finally { handle.closeSync(); }
  return { entries: entries.sort(byName), capped };
}

/**
 * Regular files whose `ctime` is at or after `since`, outside hidden entries, ignored entries and dependency
 * directories, in scan order: the head of every directory comes before the rest of any tail.
 */
async function scan(root: string, since: number): Promise<Scan> {
  const result: Scan = { changed: [], entries: 0, ignoreSkipped: new Set() };
  const directories: Directory[] = [{ path: "", depth: 1, rules: { ignores: [], gitignores: [] } }];
  const tails: Tail[] = [];
  let capped = false;
  /** Evaluate one entry; false once the entry limit stops the scan before it. */
  const evaluate = (directory: Directory, entry: Dirent): boolean => {
    if (result.entries === MAX_ENTRIES) return false;
    result.entries++;
    if (entry.name.startsWith(".")) return true;
    const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (DEPENDENCY_DIRECTORIES.has(entry.name)) return true;
      const rules = admitted(directory.rules, path, true);
      if (rules) directories.push({ path, depth: directory.depth + 1, rules });
      return true;
    }
    if (!entry.isFile()) return true; // Symbolic links are not followed; devices, sockets and pipes are not files.
    const info = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!info?.isFile() || info.ctimeMs < since) return true;
    // Only a changed file is tested, because matching costs time per pattern and an unchanged file is never declared.
    if (admitted(directory.rules, path, false)) result.changed.push({ path, depth: directory.depth, stamp: `${info.ctimeMs}:${info.size}` });
    return true;
  };
  /** Evaluate up to one chunk of a listing from `from`; the index after the last entry evaluated, or -1 after a stop. */
  const evaluateChunk = (directory: Directory, entries: Dirent[], from: number): number => {
    const chunk = entries.slice(from, from + CHUNK);
    for (const entry of chunk) if (!evaluate(directory, entry)) return -1;
    return from + chunk.length;
  };
  for (let queued = 0; ;) {
    const directory = directories[queued];
    if (directory) {
      queued++;
      if (directory.path && marked(root, directory.path)) continue;
      const listing = list(root, directory.path);
      if (!listing) continue; // Removed since its parent was read.
      capped ||= listing.capped;
      const inside = { ...directory, rules: directoryRules(root, directory, result.ignoreSkipped) };
      const next = evaluateChunk(inside, listing.entries, 0);
      if (next < 0) return { ...result, limited: capped ? "listing" : "entries" };
      if (next < listing.entries.length) tails.push({ directory: inside, entries: listing.entries, next });
      await yieldToEventLoop();
      continue;
    }
    const tail = tails[0];
    if (!tail) break;
    tail.next = evaluateChunk(tail.directory, tail.entries, tail.next);
    if (tail.next < 0) return { ...result, limited: capped ? "listing" : "entries" };
    if (tail.next === tail.entries.length) tails.shift();
    await yieldToEventLoop();
  }
  return capped ? { ...result, limited: "listing" } : result;
}

/** Reasons an ignore file was not applied that this process has logged; each is logged once. */
const loggedIgnoreSkips = new Set<IgnoreSkipReason>();

const SuperclawWorkspaceArtifacts: Plugin = async ({ directory, client }) => {
  const starts = new Map<string, number>();
  // What was last declared for a path, so that a file is declared again only when it changed again.
  const declared = new Map<string, string>();
  // A repeated condition is logged when it starts, not for every call.
  const reported = { limited: false, slow: false, failed: false };
  const log = async (message: string, extra: Record<string, unknown>): Promise<void> => {
    try { await client.app.log({ body: { service: "superclaw-workspace-artifacts", level: "warn", message, extra } }); }
    catch { /* A diagnostic transport failure must not fail a tool. */ }
  };
  const key = (input: { sessionID: string; callID: string }) => `${input.sessionID}\u0000${input.callID}`;

  return {
    "tool.execute.before": async (input) => {
      starts.set(key(input), Date.now());
      trim(starts, MAX_PENDING);
    },
    "tool.execute.after": async (input, output) => {
      const start = starts.get(key(input));
      starts.delete(key(input));
      // The pin passes no result for a subtask command that failed.
      const result = object(output);
      if (start === undefined || !result) return;
      const fields = { session_id: input.sessionID, call_id: input.callID };
      const began = performance.now();
      try {
        const found = await scan(directory, start - MARGIN_MS);
        // From here to the recording, nothing yields, so parallel calls cannot declare the same change twice.
        const fresh = found.changed.filter((file) => declared.get(file.path) !== file.stamp)
          .sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : 1));
        const files = fresh.slice(0, MAX_DECLARED);
        const truncated = fresh.length > files.length || found.limited !== undefined;
        if (files.length || truncated) {
          const metadata = object(result.metadata);
          const own = Array.isArray(metadata?.artifacts) ? metadata.artifacts : [];
          result.metadata = {
            ...metadata,
            ...(files.length ? { artifacts: [...own, ...files.map((file) => ({ path: join(directory, file.path) }))] } : {}),
            ...(truncated ? { artifacts_truncated: true } : {}),
          };
        }
        for (const file of files) {
          declared.delete(file.path);
          declared.set(file.path, file.stamp);
        }
        trim(declared, MAX_REMEMBERED);
        const duration = Math.round(performance.now() - began);
        // The conditions are updated before any log is sent, so a parallel call does not log the same start again.
        const limitStarts = found.limited !== undefined && !reported.limited;
        const slowStarts = duration > SLOW_MS && !reported.slow;
        const skips = [...found.ignoreSkipped].filter((reason) => !loggedIgnoreSkips.has(reason));
        Object.assign(reported, { limited: found.limited !== undefined, slow: duration > SLOW_MS, failed: false });
        for (const reason of skips) loggedIgnoreSkips.add(reason);
        if (limitStarts) await log("artifacts.scan_limited", { ...fields, reason: found.limited });
        if (slowStarts) await log("artifacts.scan_slow", { ...fields, entries: found.entries, duration_ms: duration });
        for (const reason of skips) await log("artifacts.ignore_file_skipped", { ...fields, reason });
      } catch (error) {
        const code = object(error)?.code;
        const failStarts = !reported.failed;
        reported.failed = true;
        if (failStarts) {
          await log("artifacts.scan_failed", { ...fields, error: error instanceof Error ? error.name : typeof error,
            ...(typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? { code } : {}) });
        }
      }
    },
  };
};

export default SuperclawWorkspaceArtifacts;
