// SPDX-License-Identifier: Apache-2.0
import type { Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXTENSION_SKILL_LIMITS, RuntimeExtensionNameSchema, type RuntimeExtensionDiagnostic, type RuntimeSkill,
  type RuntimeMcpPage, type RuntimeMcpUpdate, type RuntimeSkillDetail, type RuntimeSkillPage } from "@superclaw/contracts";
import { AdapterError, ProjectConfigError } from "../adapter/errors";
import type { AgentAdapter, LoadedSkills, ProjectExtensionLayout } from "../adapter/types";
import { atomicRename } from "../atomic-rename";
import { errno } from "../errno";
import { ExtensionError, ExtensionStorage, invalid } from "./extension-storage";
import { errorFields, logger } from "../log";

const log = logger("runtime");
const LIMIT = EXTENSION_SKILL_LIMITS;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decode(bytes: Uint8Array): string {
  try { return utf8.decode(bytes); } catch { return invalid("Skill files and archive names must use UTF-8"); }
}
function frontmatter(text: string, name: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match || match[1]!.length > 65_536) invalid("SKILL.md requires YAML frontmatter no larger than 65536 characters");
  let value: unknown;
  try { value = Bun.YAML.parse(match[1]!); } catch { return invalid("SKILL.md frontmatter is not valid YAML"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("SKILL.md frontmatter must be a mapping");
  const fields = value as Record<string, unknown>;
  if (fields.name !== name) invalid("SKILL.md frontmatter name must match the requested skill name");
  if (typeof fields.description !== "string" || !fields.description.trim()) invalid("SKILL.md frontmatter description is required");
  return fields.description;
}
function checkName(name: string): void {
  if (!RuntimeExtensionNameSchema.safeParse(name).success) invalid("Skill name must contain 1-64 lowercase letters, digits or hyphens");
}
function archivePath(value: string, directory: boolean): string {
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value) || value.includes("\\")) invalid("Archive paths must be relative and must not contain backslashes");
  let path = value.replace(/^(?:\.\/)+/, "");
  if (directory) path = path.replace(/\/$/, "");
  if (directory && (path === "" || path === ".")) return "";
  const parts = path.split("/");
  if (Buffer.byteLength(path) > 255 || parts.length > 16 || parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
    invalid("Archive paths must be nonempty, traversal-free, at most 255 bytes and 16 segments");
  }
  return path;
}
interface PackageFile { path: string; bytes: Buffer }
function unpack(bytes: Buffer): { files: PackageFile[]; directories: string[] } {
  const files: PackageFile[] = [], directories: string[] = [], seen = new Set<string>();
  const field = (header: Buffer, start: number, length: number): string => {
    const value = header.subarray(start, start + length);
    const zero = value.indexOf(0);
    return decode(zero < 0 ? value : value.subarray(0, zero));
  };
  const octal = (header: Buffer, start: number, length: number): number => {
    const value = field(header, start, length).trim();
    if (!/^[0-7]+$/.test(value)) invalid("Invalid tar numeric field");
    const result = Number.parseInt(value, 8);
    if (!Number.isSafeInteger(result)) invalid("Invalid tar size");
    return result;
  };
  let offset = 0, total = 0, entries = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (bytes.length % 512 !== 0 || bytes.length < offset + 1024 || !bytes.subarray(offset).every((byte) => byte === 0)) invalid("Invalid tar terminator");
      for (const file of files) {
        if (file.path !== "SKILL.md" && file.path.split("/").at(-1) === "SKILL.md") invalid("A package may contain only its root SKILL.md");
        if ([...seen].some((other) => other.startsWith(file.path + "/"))) invalid("An archive file cannot also be a parent directory");
      }
      return { files, directories };
    }
    if (++entries > 400) throw new ExtensionError("payload_too_large", "A skill archive may contain at most 400 entries, including directories");
    const checksum = octal(header, 148, 8);
    const sum = header.reduce((value, byte, index) => value + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (checksum !== sum || !["ustar", "ustar "].includes(field(header, 257, 6))) invalid("Expected an uncompressed ustar archive with valid checksums");
    const type = header[156];
    if (type !== 0 && type !== 48 && type !== 53) invalid("Archive links, special files and extended headers are not supported");
    const size = octal(header, 124, 12);
    const prefix = field(header, 345, 155);
    const name = field(header, 0, 100);
    const directory = type === 53;
    const path = archivePath(prefix ? `${prefix}/${name}` : name, directory);
    if (directory && size !== 0) invalid("Tar directory entries must be empty");
    if (path && seen.has(path)) invalid("Duplicate archive entry");
    if (path) seen.add(path);
    if (directory && path) directories.push(path);
    offset += 512;
    if (size > LIMIT.file_bytes || total + size > LIMIT.total_bytes || (!directory && files.length >= LIMIT.files)) {
      throw new ExtensionError("payload_too_large", "Skill limit exceeded: 10 MB per file, 50 MB total, 200 files");
    }
    if (offset + Math.ceil(size / 512) * 512 > bytes.length) invalid("Truncated tar entry");
    if (!directory) { files.push({ path, bytes: bytes.subarray(offset, offset + size) }); total += size; }
    offset += Math.ceil(size / 512) * 512;
  }
  return invalid("Truncated tar archive");
}
async function bodyBytes(request: Request): Promise<Buffer> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) invalid("Invalid Content-Length");
  if (length !== null && Number(length) > LIMIT.archive_bytes) throw new ExtensionError("payload_too_large", "Skill archive exceeds 51000000 bytes");
  if (!request.body) invalid("A skill tar body is required");
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT.archive_bytes) {
        await reader.cancel();
        throw new ExtensionError("payload_too_large", "Skill archive exceeds 51000000 bytes");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (length !== null && Number(length) !== size) invalid("Skill body length does not match Content-Length");
  return Buffer.concat(chunks, size);
}

export class RuntimeExtensions {
  readonly storage: ExtensionStorage;
  constructor(workspace: string, private readonly agent: AgentAdapter, private readonly layout: ProjectExtensionLayout) {
    this.storage = new ExtensionStorage(workspace, layout.root);
  }

  private async detail(name: string): Promise<RuntimeSkillDetail> {
    checkName(name);
    const root = await this.storage.directory([this.layout.skills, name]);
    const files: RuntimeSkillDetail["files"] = [];
    let total = 0;
    const walk = async (directory: string, prefix: string, depth: number): Promise<void> => {
      if (depth > 16) invalid("Skill directory is too deeply nested");
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const info = await lstat(join(directory, entry.name));
        if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) invalid("Skill contains a link or special file");
        if (info.isDirectory()) await walk(join(directory, entry.name), path, depth + 1);
        else {
          total += info.size;
          if (info.size > LIMIT.file_bytes || total > LIMIT.total_bytes || files.length >= LIMIT.files) invalid("Stored skill exceeds package limits");
          files.push({ path, size: info.size });
        }
      }
    };
    await walk(root, "", 0);
    const markdown = await this.storage.read([this.layout.skills, name, "SKILL.md"], LIMIT.file_bytes);
    return { name, files: files.sort((a, b) => a.path.localeCompare(b.path)), skill_md: decode(markdown) };
  }

  get(name: string): Promise<RuntimeSkillDetail> { return this.storage.run(false, () => this.detail(name)); }

  /** Asked outside the workspace transaction, so a slow native query never holds it. */
  private async native(): Promise<LoadedSkills> {
    if (!this.agent.loadedSkills) throw new ExtensionError("upstream_failed", "Agent skill loading state is unavailable");
    try { return await this.agent.loadedSkills(); }
    catch (error) {
      log.warn("extensions.state_failed", errorFields(error));
      throw new ExtensionError("upstream_failed", "Agent skill loading state is unavailable");
    }
  }

  /** A project skill must not shadow or remove a skill the agent provides from elsewhere, such as a built-in one. */
  private async checkWritable(name: string): Promise<void> {
    checkName(name);
    if ((await this.native()).elsewhere.includes(name)) {
      throw new ExtensionError("extension_protected", "The agent provides a skill with this name outside the workspace skills");
    }
  }

  async list(): Promise<RuntimeSkillPage> {
    const loaded = new Set((await this.native()).managed);
    return this.storage.run(false, async () => {
      let entries: Dirent[];
      try { entries = await readdir(await this.storage.directory([this.layout.skills]), { withFileTypes: true }); }
      catch (error) { if (errno(error) !== "ENOENT") throw error; entries = []; }
      const items: RuntimeSkill[] = [];
      const diagnostics: RuntimeExtensionDiagnostic[] = [];
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith(".")) continue;
        if (entry.isFile()) continue;
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          diagnostics.push({ name: entry.name, reason: "unsupported_entry" });
          continue;
        }
        if (!RuntimeExtensionNameSchema.safeParse(entry.name).success) {
          diagnostics.push({ name: entry.name, reason: "unsupported_name" });
          continue;
        }
        const item: RuntimeSkill = { name: entry.name, description: null, state: "not_loaded", validation_error: null };
        try {
          const text = decode(await this.storage.read([this.layout.skills, entry.name, "SKILL.md"], LIMIT.file_bytes));
          item.description = frontmatter(text, entry.name);
        } catch (error) {
          if (error instanceof ExtensionError && error.code === "extension_invalid") item.validation_error = error.message;
          else if (errno(error) === "ENOENT") item.validation_error = "SKILL.md is missing";
          else if (errno(error) === "EACCES" || errno(error) === "EPERM") {
            diagnostics.push({ name: entry.name, reason: "unreadable" });
            continue;
          } else if (errno(error) === "ELOOP" || errno(error) === "ENOTDIR") {
            diagnostics.push({ name: entry.name, reason: "unsupported_entry" });
            continue;
          } else throw error;
        }
        if (loaded.has(entry.name)) item.state = "loaded";
        items.push(item);
      }
      return { items, diagnostics, next_cursor: null };
    });
  }

  async put(name: string, request: Request): Promise<void> {
    checkName(name);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-tar" ||
        ![null, "identity"].includes(request.headers.get("content-encoding"))) invalid("Content-Type must be application/x-tar with no content encoding");
    await this.checkWritable(name);
    const { files, directories } = unpack(await bodyBytes(request));
    const markdown = files.find((file) => file.path === "SKILL.md");
    if (!markdown) invalid("The archive root must contain SKILL.md");
    frontmatter(decode(markdown.bytes), name);
    await this.storage.run(true, async () => {
      const root = await this.storage.directory([this.layout.skills], true);
      const target = join(root, name);
      let exists = false;
      try {
        const info = await lstat(target);
        if (!info.isDirectory() || info.isSymbolicLink()) invalid("The existing skill must be an ordinary directory");
        exists = true;
      } catch (error) { if (errno(error) !== "ENOENT") throw error; }
      const staging = await this.storage.staging();
      const candidate = join(staging, "skill");
      try {
        await mkdir(candidate, { mode: 0o755 });
        for (const directory of directories) await mkdir(join(candidate, ...directory.split("/")), { recursive: true, mode: 0o755 });
        for (const file of files) {
          const path = join(candidate, ...file.path.split("/"));
          await mkdir(dirname(path), { recursive: true, mode: 0o755 });
          const handle = await open(path, "wx", 0o644);
          try { await handle.writeFile(file.bytes); await handle.sync(); } finally { await handle.close(); }
        }
        atomicRename(candidate, target, exists ? "exchange" : "noreplace");
        log.info("extensions.skill_saved", { count: files.length });
      } finally { await rm(staging, { recursive: true, force: true }); }
    });
  }

  async remove(name: string): Promise<void> {
    await this.checkWritable(name);
    await this.storage.run(true, async () => {
      const target = await this.storage.directory([this.layout.skills, name]);
      const staging = await this.storage.staging();
      try {
        await rename(target, join(staging, "skill"));
        log.info("extensions.skill_deleted", { count: 1 });
      } finally { await rm(staging, { recursive: true, force: true }); }
    });
  }

  async mcpList(): Promise<RuntimeMcpPage> {
    const mcp = this.mcp();
    return translateMcp(() => mcp.list(this.storage));
  }
  async mcpPut(name: string, input: RuntimeMcpUpdate): Promise<void> {
    const mcp = this.mcp();
    await translateMcp(() => mcp.put(this.storage, name, input));
  }
  async mcpRemove(name: string): Promise<void> {
    const mcp = this.mcp();
    await translateMcp(() => mcp.remove(this.storage, name));
  }
  private mcp(): NonNullable<AgentAdapter["projectMcp"]> {
    if (!this.agent.projectMcp) throw new ExtensionError("upstream_failed", "Project MCP management is unavailable");
    return this.agent.projectMcp;
  }
}

/** Adapter rejections become contract errors; file system errors were already translated by the storage transaction. */
async function translateMcp<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof ProjectConfigError) {
      throw new ExtensionError(error.reason === "invalid" ? "extension_invalid" : "not_found", error.message);
    }
    if (error instanceof AdapterError) {
      log.warn("extensions.mcp_unavailable", { code: error.code });
      throw new ExtensionError("upstream_failed", "Agent extension management is unavailable");
    }
    throw error;
  }
}
