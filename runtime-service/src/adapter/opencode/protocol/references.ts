// SPDX-License-Identifier: Apache-2.0
// Artifacts and citations come from structured tool data; reply text is only searched for those known values.
import { isAbsolute, relative, sep } from "node:path";
import type { LocatedCitation } from "../../types";
import { DEFAULT_LIMIT_TABLE, RuntimeExternalArtifactDeclarationSchema, RuntimeWorkspaceArtifactSchema, type RuntimeSource } from "@superclaw/contracts";
import { object, type NativeObject } from "./values";

export type WebSource = RuntimeSource;

const limit = (id: string) => DEFAULT_LIMIT_TABLE.limits.find((item) => item.id === id)!.value; // The limit table defines both.
/** Entries of `metadata.artifacts` read per call: a turn cannot publish more of both kinds together. */
const ARTIFACT_DECLARATION_LIMIT = limit("artifacts.per_turn") + limit("external_artifacts.per_turn");

/** A completed tool part's state metadata, or undefined for any other part. */
function completedMetadata(part: NativeObject): NativeObject | undefined {
  const state = object(part.state);
  return part.type === "tool" && state?.status === "completed" ? object(state.metadata) ?? {} : undefined;
}
const strings = (values: unknown[]): string[] => values.filter((value): value is string => typeof value === "string" && value.length > 0);

function workspacePaths(paths: string[], workspace: string): string[] {
  return [...new Set(paths.filter(isAbsolute).map((path) => relative(workspace, path))
    .filter((path) => path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
    .map((path) => path.split(sep).join("/")))];
}

export interface ProducedArtifacts {
  /** Workspace-relative paths, deduplicated; paths outside the workspace are dropped. */
  readonly paths: readonly string[];
  /** Valid external file declarations in array order, first per source and case-sensitive ID within the call. */
  readonly external: readonly { source: string; externalFileId: string; name: string; mediaType: string }[];
  /** The declaration is incomplete: the tool marked it so, or declared more entries than are read. */
  readonly truncated: boolean;
}

/**
 * What a completed tool declares in `metadata.artifacts`, whatever the tool: an entry with a string `path` is a
 * workspace file and only its `path` is read; any other entry is an external file declaration. No tool-specific field
 * is read, so a profile whose tools declare nothing publishes no workspace artifacts.
 */
export function producedArtifacts(part: NativeObject, workspace: string): ProducedArtifacts {
  const metadata = completedMetadata(part);
  if (!metadata) return { paths: [], external: [], truncated: false };
  const declared = Array.isArray(metadata.artifacts) ? metadata.artifacts : [];
  const entries = declared.slice(0, ARTIFACT_DECLARATION_LIMIT).map((value) => ({ value, path: object(value)?.path }));
  const external: ProducedArtifacts["external"][number][] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.path === "string") continue;
    const parsed = RuntimeExternalArtifactDeclarationSchema.safeParse(entry.value);
    if (!parsed.success) continue;
    const { source, external_file_id: externalFileId, name, media_type: mediaType } = parsed.data;
    const key = `${source}\u0000${externalFileId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    external.push({ source, externalFileId, name, mediaType });
  }
  return { paths: workspacePaths(strings(entries.map((entry) => entry.path)), workspace)
      .filter((path) => RuntimeWorkspaceArtifactSchema.shape.path.safeParse(path).success),
    external, truncated: metadata.artifacts_truncated === true || declared.length > ARTIFACT_DECLARATION_LIMIT };
}

/**
 * Workspace-relative paths of files a completed tool showed the agent: the file `read` opened and the paths `glob` listed,
 * one absolute path per output line on the pin. Runtime still checks that each one cited exists.
 */
export function observedPaths(part: NativeObject, workspace: string): string[] {
  if (!completedMetadata(part)) return [];
  const state = object(part.state);
  let paths: string[] = [];
  if (part.tool === "read") {
    const file = object(state?.input)?.filePath;
    paths = typeof file === "string" ? [isAbsolute(file) ? file : `${workspace}${sep}${file}`] : [];
  } else if (part.tool === "glob" && typeof state?.output === "string") {
    paths = state.output.split("\n").map((line) => line.trim());
  }
  return workspacePaths(paths, workspace);
}

/** An http(s) URL without credentials, at most 2048 characters. */
export function webUrl(value: string): boolean {
  if (value.length > 2048 || !/^https?:\/\/\S+$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch { return false; }
}

// Public URL targets use lowercase schemes; preserve the source's path, query and fragment verbatim.
const normalizedScheme = (url: string) => url.replace(/^https?:/i, (scheme) => scheme.toLowerCase());

/** Web pages a completed search or fetch returned; the execution deduplicates and limits them. */
export function* webSources(part: NativeObject): Generator<WebSource> {
  const metadata = completedMetadata(part);
  if (!metadata) return;
  if (part.tool === "webfetch") {
    const url = object(object(part.state)?.input)?.url;
    if (typeof url === "string" && webUrl(url)) yield { url: normalizedScheme(url), title: null };
    return;
  }
  if (part.tool !== "sc_search_web" || !Array.isArray(metadata.source_pages)) return;
  for (const page of metadata.source_pages) {
    const entry = object(page);
    if (typeof entry?.url !== "string" || !webUrl(entry.url)) continue;
    yield { url: normalizedScheme(entry.url),
      title: typeof entry.title === "string" && entry.title ? entry.title.slice(0, 2048) : null };
  }
}

const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;
const PATH_BEFORE = /[A-Za-z0-9_./-]/;
const PATH_AFTER = /[A-Za-z0-9_/-]/;
// A bare workspace path ends at whitespace, quotes, angle brackets, backticks or full-width punctuation.
const WORKSPACE_PATH = /`\/workspace\/([^`\n]+)`|\/workspace\/([^\s<>"'`，。、；：！？（）《》「」『』【】“”‘’]+)/g;
const CONTROL = /[\u0000-\u001f\u007f]/;

type Candidate = LocatedCitation;

function codeRanges(text: string): [number, number][] {
  return [...text.matchAll(CODE_BLOCK)].map((match) => [match.index, match.index + match[0].length]);
}

/** The path does not go on at `end`. */
function ends(text: string, end: number): boolean {
  const after = text[end];
  if (after === undefined) return true;
  if (PATH_AFTER.test(after)) return false;
  return !(after === "." && /[A-Za-z0-9]/.test(text[end + 1] ?? ""));
}

function bounded(text: string, start: number, end: number): boolean {
  const before = text[start - 1];
  return !(before !== undefined && PATH_BEFORE.test(before)) && ends(text, end);
}

/** The workspace path syntax of the file API: relative, no empty, `.` or `..` segments, backslashes or control characters. */
function workspacePath(value: string): boolean {
  return value !== "" && !value.includes("\\") && !CONTROL.test(value) && value.split("/").every((part) => part && part !== "." && part !== "..");
}

/** Full `/workspace/...` paths the reply names, whole inside backticks, otherwise up to the end of the path. */
function namedFiles(text: string): Candidate[] {
  const found: Candidate[] = [];
  for (const match of text.matchAll(WORKSPACE_PATH)) {
    const quoted = match[1] !== undefined;
    const value = quoted ? `/workspace/${match[1]}` : match[0].replace(/[.,;:!?*)\]]+$/, "");
    const start = match.index + (quoted ? 1 : 0), end = start + value.length;
    const path = value.slice("/workspace/".length).replace(/\/$/, "");
    const before = text[start - 1];
    if (!quoted && before !== undefined && PATH_BEFORE.test(before)) continue;
    if (workspacePath(path)) found.push({ start, end, text: value, target: { kind: "file", path } });
  }
  return found;
}

const directory = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** A directory mention ends here: after one optional `/`, the path does not go on. */
const directoryEnds = (text: string, end: number): boolean => ends(text, text[end] === "/" ? end + 1 : end);

/**
 * Where the text names a directory, in text order: `/workspace/<dir>`, or `<dir>` written with a `/` or inside
 * backticks so that it is not an ordinary word. A `/workspace` path that names none of `directories` is a mention of
 * another place and carries no directory.
 */
function directoryMentions(text: string, directories: readonly string[]): { start: number; directory?: string }[] {
  const mentions: { start: number; directory?: string }[] = [];
  const root = "/workspace";
  for (let at = text.indexOf(root); at >= 0; at = text.indexOf(root, at + 1)) {
    if (PATH_BEFORE.test(text[at - 1] ?? "")) continue;
    // Of nested directories that both end here, as `my` and `my dir` can, the longer one is the one written.
    const named = directories.filter((name) => text.startsWith(name && `/${name}`, at + root.length) &&
      directoryEnds(text, at + root.length + (name ? name.length + 1 : 0))).sort((a, b) => b.length - a.length)[0];
    mentions.push({ start: at, directory: named });
  }
  for (const name of new Set(directories)) {
    if (!name) continue;
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
      const end = at + name.length;
      if (PATH_BEFORE.test(text[at - 1] ?? "")) continue; // Also the tail of a `/workspace/` path, found above.
      const written = name.includes("/") || text[end] === "/" || (text[at - 1] === "`" && text[end] === "`");
      if (written && directoryEnds(text, end)) mentions.push({ start: at, directory: name });
    }
  }
  // Of nested directories that both start here, as `reports/my` and `reports/my dir` can, the longer one is the one
  // written, whatever the order of the files.
  return mentions.sort((a, b) => a.start - b.start || (b.directory?.length ?? 0) - (a.directory?.length ?? 0))
    .filter((mention, index, sorted) => sorted[index - 1]?.start !== mention.start);
}

/** Starts of the occurrences of `form` that stand alone as a path or file name. */
function* occurrences(text: string, form: string): Generator<number> {
  for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
    // A bare extensionless name can be an ordinary word, even if it names a real file at the workspace root.
    if (!form.includes("/") && !/\.[^.]+$/.test(form) && !(text[at - 1] === "`" && text[at + form.length] === "`")) continue;
    if (bounded(text, at, at + form.length)) yield at;
  }
}

function pathCitations(text: string, paths: readonly string[], kind: "artifact" | "file"): Candidate[] {
  const sharing = new Map<string, string[]>();
  for (const path of paths) { const name = path.split("/").at(-1)!; sharing.set(name, [...(sharing.get(name) ?? []), path]); }
  const found: Candidate[] = [];
  for (const path of paths) {
    const name = path.split("/").at(-1)!;
    // A file at the workspace root has its name as its relative path; a shared name is located below.
    const forms = new Set([`/workspace/${path}`, ...(path === name ? [] : [path]), ...(sharing.get(name)!.length === 1 ? [name] : [])]);
    for (const form of forms) {
      for (const at of occurrences(text, form)) found.push({ start: at, end: at + form.length, text: form, target: { kind, path } });
    }
  }
  // A name several files share is the file in the directory the text named last before it. Without one it is a
  // path relative to the workspace root, as any bare name is.
  for (const [name, files] of sharing) {
    if (files.length === 1 || !text.includes(name)) continue;
    const mentions = directoryMentions(text, files.map(directory));
    for (const at of occurrences(text, name)) {
      const named = mentions.findLast((mention) => mention.start < at)?.directory ?? "";
      const path = files.find((file) => directory(file) === named);
      if (path) found.push({ start: at, end: at + name.length, text: name, target: { kind, path } });
    }
  }
  return found;
}

const rank = { artifact: 0, file: 1 } as const;

/**
 * File citations in one completed root text part: occurrences of the turn's artifact paths and observed files,
 * and full `/workspace/...` paths, outside code blocks, without overlaps. Known paths take precedence over inferred
 * longer bare paths; an explicitly backtick-quoted full path stays whole. At most `limit` citations are kept.
 */
export function locateCitations(text: string, artifacts: readonly string[],
  observed: readonly string[], limit: number): LocatedCitation[] {
  const code = codeRanges(text);
  const produced = new Set(artifacts);
  const named = namedFiles(text).map((item) => item.target.kind === "file" && produced.has(item.target.path)
    ? { ...item, target: { kind: "artifact" as const, path: item.target.path } } : item);
  const known = [...pathCitations(text, artifacts, "artifact"),
    ...pathCitations(text, observed.filter((path) => !produced.has(path)), "file")];
  const inferred = named.filter((item) => text[item.start - 1] === "`" ||
    !known.some((path) => path.start === item.start && path.end < item.end));
  const candidates = [...known, ...inferred]
    .filter((item) => !code.some(([start, end]) => item.start < end && item.end > start))
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || rank[a.target.kind] - rank[b.target.kind]);
  const kept: LocatedCitation[] = [];
  for (const item of candidates) {
    if (kept.length === limit) break;
    if (kept.length && item.start < kept.at(-1)!.end) continue;
    kept.push(item);
  }
  return kept;
}
