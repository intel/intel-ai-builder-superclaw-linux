// SPDX-License-Identifier: Apache-2.0
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ProjectExtensionFiles } from "../adapter/types";
import { errno } from "../errno";
import { logger } from "../log";

const log = logger("runtime");
const STAGING = ".superclaw-staging";
const STAGE_OWNER = ".superclaw-owner";
const stageOwner = (name: string): Buffer => Buffer.from(`superclaw-extension-stage-v1:${name}\n`);
export class ExtensionError extends Error {
  constructor(readonly code: "extension_invalid" | "extension_protected" | "read_only" | "permission_denied" | "not_found" | "payload_too_large" | "upstream_failed",
    message: string) { super(message); }
}
export function invalid(message: string): never { throw new ExtensionError("extension_invalid", message); }

/** One workspace's extension root, `rootName` from the agent's extension layout; every operation runs in one queue. */
export class ExtensionStorage implements ProjectExtensionFiles {
  readonly root: string;
  private queue: Promise<void> = Promise.resolve();
  constructor(readonly workspace: string, private readonly rootName: string) { this.root = join(workspace, rootName); }

  async run<T>(write: boolean, work: () => Promise<T>, preflight?: () => Promise<void>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      if (preflight) await preflight();
      if (write) await this.writable();
      return await work();
    } catch (error) {
      const code = errno(error);
      if (code === "ELOOP") invalid("Extension paths must not contain symbolic links");
      if (write && ["EROFS", "EACCES", "EPERM"].includes(code ?? "")) throw new ExtensionError("read_only", "Project extensions are not writable");
      if (!write && ["EACCES", "EPERM"].includes(code ?? "")) throw new ExtensionError("permission_denied", "Project extensions are not readable");
      if (code === "ENOENT") throw new ExtensionError("not_found", "Extension not found");
      throw error;
    } finally { release(); }
  }

  async directory(parts: readonly string[], create = false): Promise<string> {
    let path = this.workspace;
    for (const part of [this.rootName, ...parts]) {
      if (!part || part === "." || part === ".." || /[/\\\0]/.test(part)) invalid("Invalid extension path");
      path = join(path, part);
      if (create) {
        try { await mkdir(path, { mode: 0o755 }); } catch (error) { if (errno(error) !== "EEXIST") throw error; }
      }
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) invalid("Extension directories must not be links or special files");
    }
    return path;
  }

  async read(parts: readonly string[], maximum: number): Promise<Buffer> {
    const directory = await this.directory(parts.slice(0, -1));
    const name = parts.at(-1)!;
    if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) invalid("Invalid extension path");
    const handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maximum) invalid("Extension file is not regular or exceeds its size limit");
      const buffer = Buffer.alloc(Math.min(maximum + 1, info.size + 1));
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > info.size || size > maximum) invalid("Extension file changed during reading or exceeds its size limit");
      return buffer.subarray(0, size);
    } finally { await handle.close(); }
  }

  private async writable(): Promise<void> {
    await this.directory([], true);
    const path = join(this.root, `.write-check-${crypto.randomUUID()}`);
    const handle = await open(path, "wx", 0o600);
    try { await handle.close(); } finally { await rm(path); }
  }

  async staging(): Promise<string> {
    const root = await this.directory([STAGING], true);
    // The queue excludes active Runtime operations. The marker distinguishes leftovers from user files.
    let recovered = 0;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^operation-[a-zA-Z0-9]+$/.test(entry.name)) continue;
      if (!await this.ownsStage(entry.name)) continue;
      await rm(join(root, entry.name), { recursive: true, force: true });
      recovered++;
    }
    if (recovered) log.info("extensions.staging_recovered", { count: recovered });
    const stage = await mkdtemp(join(root, "operation-"));
    try {
      const marker = await open(join(stage, STAGE_OWNER), "wx", 0o600);
      try { await marker.writeFile(stageOwner(basename(stage))); await marker.sync(); } finally { await marker.close(); }
      return stage;
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  }

  private async ownsStage(name: string): Promise<boolean> {
    const expected = stageOwner(name);
    try {
      return (await this.read([STAGING, name, STAGE_OWNER], expected.length)).equals(expected);
    } catch (error) {
      if (error instanceof ExtensionError && error.code === "extension_invalid") return false;
      if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(errno(error) ?? "")) return false;
      throw error;
    }
  }

  async replaceFile(name: string, bytes: string): Promise<void> {
    const staging = await this.staging();
    try {
      const path = join(staging, "config");
      const handle = await open(path, "wx", 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      await rename(path, join(this.root, name));
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
}
