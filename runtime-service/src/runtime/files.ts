// SPDX-License-Identifier: Apache-2.0
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";

import { DEFAULT_LIMIT_TABLE } from "@superclaw/contracts";
import { atomicRename } from "../atomic-rename";

function downloadDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const uploadLimit = DEFAULT_LIMIT_TABLE.limits.find((entry) => entry.id === "files.upload_bytes");
if (!uploadLimit) throw new Error("The limit table has no files.upload_bytes");
export const UPLOAD_BYTES = uploadLimit.value;

export class FileError extends Error {
  constructor(readonly code: "path_invalid" | "path_reserved" | "invalid_request" | "not_found" | "not_directory" | "is_directory" | "already_exists" | "not_empty" | "payload_too_large", message: string) { super(message); }
}

function pathSegments(path: string): string[] {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.split("/").some((s) => !s || s === "." || s === "..")) {
    throw new FileError("path_invalid", "Invalid workspace-relative path");
  }
  return path.split("/");
}

function tarHeader(name: string, size: number, modified: number, directory: boolean): Uint8Array {
  const header = new Uint8Array(512);
  const write = (value: string, offset: number, length: number) => {
    const bytes = Buffer.from(value);
    if (bytes.length > length) throw new FileError("path_invalid", "Archive entry name is too long");
    header.set(bytes, offset);
  };
  const octal = (value: number, offset: number, length: number) => {
    const text = Math.floor(value).toString(8).padStart(length - 1, "0") + "\0";
    write(text, offset, length);
  };
  const bytes = Buffer.from(name);
  if (bytes.length <= 100) write(name, 0, 100);
  else {
    const slash = name.lastIndexOf("/");
    const prefix = name.slice(0, slash);
    const suffix = name.slice(slash + 1);
    if (slash < 0 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(suffix) > 100) throw new FileError("path_invalid", "Archive entry name is too long");
    write(suffix, 0, 100);
    write(prefix, 345, 155);
  }
  octal(directory ? 0o755 : 0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(modified / 1000, 136, 12);
  header.fill(32, 148, 156);
  header[156] = directory ? 53 : 48;
  write("ustar\0", 257, 6);
  write("00", 263, 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  octal(checksum, 148, 8);
  return header;
}

export class WorkspaceFiles {
  private readonly reserved: ReadonlySet<string>;
  /** `reserved` are the agent's workspace-root configuration entries, hidden from listings and archives and refused by every route. */
  constructor(private readonly root: string, reserved: readonly string[] = []) { this.reserved = new Set(reserved); }

  private segments(path: string): string[] {
    const parts = pathSegments(path);
    // pathSegments rejects the empty path, so there is always a first segment.
    if (this.reserved.has(parts[0]!)) throw new FileError("path_reserved", "This path is reserved for project extensions or agent configuration");
    return parts;
  }

  private translate(error: unknown): never {
    if (error instanceof FileError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new FileError("not_found", "Workspace path not found");
    if (code === "ENOTDIR") throw new FileError("not_directory", "Parent is not a directory");
    if (code === "EISDIR") throw new FileError("is_directory", "Not a regular file");
    if (code === "EEXIST") throw new FileError("already_exists", "Destination already exists");
    if (code === "ENOTEMPTY") throw new FileError("not_empty", "Directory is not empty");
    if (code === "ELOOP") throw new FileError("path_invalid", "Symbolic links are not accessible");
    throw error;
  }

  private async parent(path: string): Promise<string> {
    const parts = this.segments(path);
    const parent = await this.resolve(parts.slice(0, -1).join("/"));
    try {
      if (!(await lstat(parent)).isDirectory()) throw new FileError("not_directory", "Parent is not a directory");
    } catch (error) { this.translate(error); }
    return parent;
  }

  private async resolve(path: string): Promise<string> {
    const root = await realpath(this.root);
    const parts = path === "" ? [] : this.segments(path);
    let target = root;
    for (const part of parts) {
      target = join(target, part);
      try {
        const entry = await lstat(target);
        // Reject links (including in parents) rather than relying on realpath alone;
        // a replaced link must never lead into another user's directory.
        if (entry.isSymbolicLink()) throw new FileError("path_invalid", "Symbolic links are not accessible");
      } catch (error) {
        if (error instanceof FileError) throw error;
        // A file used as a parent directory; reported as translate() does, not as an internal error.
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") throw new FileError("not_directory", "Parent is not a directory");
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const inside = relative(root, target);
    if (inside === ".." || inside.startsWith(`..${sep}`)) throw new FileError("path_invalid", "Path escapes workspace");
    return target;
  }

  async list(path: string, limit = 20, cursor?: string): Promise<{ items: { name: string; type: "file" | "directory" }[]; next_cursor: string | null }> {
    const target = await this.resolve(path);
    try {
      if (!(await lstat(target)).isDirectory()) throw new FileError("not_directory", "Not a directory");
      const entries = await readdir(target, { withFileTypes: true });
      const items = entries.filter((entry) => !(path === "" && this.reserved.has(entry.name)) &&
        !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory()))
        .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" as const : "file" as const }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
        .filter((entry) => cursor === undefined || entry.name > cursor);
      const page = items.slice(0, limit);
      return { items: page, next_cursor: items.length > limit ? page[page.length - 1]!.name : null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileError("not_found", "Directory not found");
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") throw new FileError("not_directory", "Not a directory");
      throw error;
    }
  }

  async metadata(path: string): Promise<{ path: string; type: "file" | "directory"; size: number; modified_at: string }> {
    if (path !== "") this.segments(path);
    const target = await this.resolve(path);
    try {
      const info = await lstat(target);
      if (!info.isFile() && !info.isDirectory()) throw new FileError("path_invalid", "Unsupported workspace entry");
      return { path, type: info.isDirectory() ? "directory" : "file", size: info.size, modified_at: info.mtime.toISOString() };
    } catch (error) { this.translate(error); }
  }

  /** A turn attachment at submission: a regular file inside the workspace, reached without symbolic links. */
  async attachment(path: string): Promise<{ size: number }> {
    const target = await this.resolve(path);
    let file;
    // O_NONBLOCK: opening a FIFO for reading must not wait for a writer.
    try { file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { this.translate(error); }
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new FileError("is_directory", "Not a regular file");
      return { size: info.size };
    } finally { await file.close(); }
  }

  async createDirectory(path: string): Promise<void> {
    await this.parent(path);
    const target = await this.resolve(path);
    try { await mkdir(target); } catch (error) { this.translate(error); }
  }

  async remove(path: string): Promise<void> {
    await this.parent(path);
    const target = await this.resolve(path);
    try {
      const info = await lstat(target);
      if (!info.isFile() && !info.isDirectory()) throw new FileError("path_invalid", "Unsupported workspace entry");
      // A directory is deleted with its contents. Recursive rm never follows links:
      // a link inside the tree is removed as a link and its target is left untouched.
      // The deletion is not atomic; a failure partway leaves the remaining entries in place.
      if (info.isDirectory()) await rm(target, { recursive: true });
      else await unlink(target);
    } catch (error) { this.translate(error); }
  }

  async move(from: string, to: string): Promise<void> {
    this.segments(from);
    this.segments(to);
    await this.parent(from);
    await this.parent(to);
    const source = await this.resolve(from);
    const destination = await this.resolve(to);
    if (source === destination || destination.startsWith(source + sep)) throw new FileError("path_invalid", "Invalid move destination");
    try {
      const info = await lstat(source);
      if (!info.isFile() && !info.isDirectory()) throw new FileError("path_invalid", "Unsupported workspace entry");
      atomicRename(source, destination, "noreplace");
    } catch (error) { this.translate(error); }
  }

  async archive(path: string): Promise<Response> {
    const target = await this.resolve(path);
    try {
      if (!(await lstat(target)).isDirectory()) throw new FileError("not_directory", "Not a directory");
    } catch (error) { this.translate(error); }
    const self = this;
    async function* entries(directory: string, name: string, relativePath: string): AsyncGenerator<Uint8Array> {
      const info = await lstat(directory);
      yield tarHeader(name + "/", 0, info.mtimeMs, true);
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (relativePath === "" && self.reserved.has(entry.name)) continue;
        if (!entry.isFile() && !entry.isDirectory()) continue;
        const child = name + "/" + entry.name;
        const childPath = relativePath ? relativePath + "/" + entry.name : entry.name;
        const location = await self.resolve(childPath);
        const current = await lstat(location);
        if (current.isDirectory()) { yield* entries(location, child, childPath); continue; }
        if (!current.isFile()) continue;
        const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const fileInfo = await file.stat();
          if (!fileInfo.isFile()) throw new FileError("path_invalid", "Unsupported workspace entry");
          yield tarHeader(child, fileInfo.size, fileInfo.mtimeMs, false);
          let remaining = fileInfo.size;
          if (remaining) {
            for await (const chunk of file.createReadStream({ start: 0, end: fileInfo.size - 1, autoClose: false })) {
              const bytes = chunk as Uint8Array;
              yield bytes.subarray(0, remaining);
              remaining -= Math.min(remaining, bytes.byteLength);
            }
          }
          if (remaining) throw new Error("File changed during archive download");
          const padding = (512 - (fileInfo.size % 512)) % 512;
          if (padding) yield new Uint8Array(padding);
        } finally { await file.close(); }
      }
    }
    const name = path ? this.segments(path).at(-1)! : "workspace";
    const iterator = (async function* () { yield* entries(target, name, path); yield new Uint8Array(1024); })();
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await iterator.next();
          if (done) controller.close(); else controller.enqueue(value);
        } catch (error) { controller.error(error); }
      },
      async cancel() { await iterator.return?.(); },
    }), { headers: { "content-type": "application/x-tar", "content-disposition": downloadDisposition(name + ".tar") } });
  }

  async content(path: string): Promise<Response> { return this.readFile(path, false); }

  async download(path: string): Promise<Response> { return this.readFile(path, true); }

  private async readFile(path: string, attachment: boolean): Promise<Response> {
    const target = await this.resolve(path);
    let file;
    try { file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileError("not_found", "File not found");
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new FileError("path_invalid", "Symbolic links are not accessible");
      throw error;
    }
    if (!(await file.stat()).isFile()) {
      await file.close();
      throw new FileError("is_directory", "Not a regular file");
    }
    const stream = file.createReadStream();
    const iterator = stream[Symbol.asyncIterator]();
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) { controller.error(error); }
      },
      async cancel() { await iterator.return?.(); },
    }), { headers: { "content-type": "application/octet-stream",
      ...(attachment ? { "content-disposition": downloadDisposition(basename(target)) } : {}) } });
  }

  async upload(path: string, source: ReadableStream<Uint8Array> | null,
    options?: { expectedBytes?: number; signal?: AbortSignal }): Promise<void> {
    if (!source) throw new FileError("path_invalid", "Upload body is required");
    this.segments(path);
    const target = await this.resolve(path);
    const parent = await this.resolve(this.segments(path).slice(0, -1).join("/"));
    const temporary = join(parent, `.superclaw-upload-${crypto.randomUUID()}`);
    let temporaryExists = false;
    try {
      if (!(await lstat(parent)).isDirectory()) throw new FileError("not_directory", "Parent is not a directory");
      let mode = 0o600;
      try {
        const info = await lstat(target);
        if (info.isDirectory()) throw new FileError("is_directory", "Not a regular file");
        if (!info.isFile()) throw new FileError("path_invalid", "Unsupported workspace entry");
        // Check actual write permission without truncating. O_NONBLOCK prevents a
        // concurrently substituted FIFO from stalling the request.
        const existing = await open(target, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const current = await existing.stat();
          if (!current.isFile()) throw new FileError("path_invalid", "Unsupported workspace entry");
          mode = current.mode & 0o777;
        } finally { await existing.close(); }
      } catch (error) {
        if (error instanceof FileError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // Write beside the target so a failed upload never truncates the previous file.
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      temporaryExists = true;
      let received = 0;
      try {
        const reader = source.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > UPLOAD_BYTES) throw new FileError("payload_too_large", `Upload exceeds ${UPLOAD_BYTES} bytes`);
          let written = 0;
          while (written < value.byteLength) {
            const result = await file.write(value, written, value.byteLength - written);
            if (result.bytesWritten === 0) throw new Error("Workspace write made no progress");
            written += result.bytesWritten;
          }
        }
        // Apply ordinary permission bits only after writing, before publication.
        await file.chmod(mode);
      } finally { await file.close(); }
      // Bun may report a disconnected request body as done rather than throwing.
      if (options?.signal?.aborted || (options?.expectedBytes !== undefined && received !== options.expectedBytes)) {
        throw new FileError("invalid_request", "Upload body is incomplete");
      }
      await rename(temporary, target);
      temporaryExists = false;
    } catch (error) {
      if (error instanceof FileError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FileError("not_found", "Parent directory not found");
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") throw new FileError("not_directory", "Parent is not a directory");
      if ((error as NodeJS.ErrnoException).code === "EISDIR") throw new FileError("is_directory", "Not a regular file");
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new FileError("path_invalid", "Symbolic links are not accessible");
      throw error;
    } finally {
      if (temporaryExists) await unlink(temporary);
    }
  }
}
