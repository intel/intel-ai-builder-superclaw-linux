// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeExecution } from "./execution";
import { completed, fakeAdapter } from "./testing/fake-adapter";
import { UPLOAD_BYTES, WorkspaceFiles } from "./files";
import { runtimeHttp } from "./http";
import { OPENCODE_EXTENSION_LAYOUT } from "../adapter/opencode/driver/layout";
import { RuntimeStore } from "./store";
import { RuntimeFilePermissionProblemSchema } from "@superclaw/contracts";

const homes: string[] = [];
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });

test("Files HTTP reserves extension paths in every operation and both move directions", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(join(workspace, ".opencode", "skills"), { recursive: true });
  writeFileSync(join(workspace, ".opencode", "opencode.json"), '{"mcp":{}}');
  writeFileSync(join(workspace, "ordinary.txt"), "keep");
  const store = new RuntimeStore(home);
  const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"),
    token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true,
    agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace, OPENCODE_EXTENSION_LAYOUT.reservedWorkspaceEntries) });
  const cases: [string, string, unknown?][] = [
    ["GET", "?path=.opencode"], ["GET", "?path=.opencode/skills"],
    ["GET", "/content?path=.opencode/opencode.json"], ["PUT", "/content?path=.opencode/opencode.json", "bad"],
    ["POST", "/upload?path=.opencode/new.txt", "bad"], ["GET", "/download?path=.opencode/opencode.json"],
    ["GET", "/metadata?path=.opencode"], ["GET", "/archive?path=.opencode"],
    ["POST", "/directories", { path: ".opencode/new" }], ["DELETE", "?path=.opencode"],
    ["POST", "/move", { from: ".opencode", to: "exposed" }],
    ["POST", "/move", { from: "ordinary.txt", to: ".opencode/new.txt" }],
  ];
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    writeFileSync(join(workspace, name), "host config");
    cases.push(
      ["GET", `?path=${name}`], ["GET", `/content?path=${name}`], ["PUT", `/content?path=${name}`, "bad"],
      ["POST", `/upload?path=${name}`, "bad"], ["GET", `/download?path=${name}`],
      ["GET", `/metadata?path=${name}`], ["GET", `/archive?path=${name}`], ["DELETE", `?path=${name}`],
      ["POST", "/directories", { path: name }],
      ["POST", "/move", { from: name, to: "exposed" }],
      ["POST", "/move", { from: "ordinary.txt", to: name }],
    );
  }
  try {
    for (const [method, suffix, body] of cases) {
      const response = await handler(new Request(`http://localhost/v1/workspaces/default/files${suffix}`, {
        method, headers: { authorization: "Bearer secret", "content-type": typeof body === "object" ? "application/json" : "application/octet-stream" },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }));
      expect({ method, suffix, status: response.status }).toEqual({ method, suffix, status: 403 });
      expect(await response.json()).toMatchObject({ type: "urn:superclaw:path_reserved" });
    }
    for (const path of [".opencode/opencode.json", "opencode.json", "opencode.jsonc"]) {
      const attachment = await handler(new Request("http://localhost/v1/workspaces/default/turns", {
        method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json", "idempotency-key": `reserved-attachment-${path}` },
        body: JSON.stringify({ model: "auto", input: [{ type: "text", text: "read attachment" }], attachments: [{ path }] }),
      }));
      expect(attachment.status).toBe(403);
      expect(await attachment.json()).toMatchObject({ type: "urn:superclaw:path_reserved" });
    }
    expect(readFileSync(join(workspace, "ordinary.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(workspace, ".opencode", "opencode.json"), "utf8")).toBe('{"mcp":{}}');
    for (const name of ["opencode.json", "opencode.jsonc"]) expect(readFileSync(join(workspace, name), "utf8")).toBe("host config");
  } finally { store.close(); }
});

test("Files listings and workspace archives omit extensions without hiding ordinary dotfiles", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  mkdirSync(join(home, ".opencode"));
  writeFileSync(join(home, ".opencode", "opencode.json"), "private-header-value");
  writeFileSync(join(home, ".ordinary"), "visible");
  writeFileSync(join(home, "opencode.json"), "root-private-json");
  writeFileSync(join(home, "opencode.jsonc"), "root-private-jsonc");
  mkdirSync(join(home, "nested"));
  writeFileSync(join(home, "nested", "opencode.json"), "ordinary nested document");
  const files = new WorkspaceFiles(home, OPENCODE_EXTENSION_LAYOUT.reservedWorkspaceEntries);
  expect((await files.list("")).items).toEqual([{ name: ".ordinary", type: "file" }, { name: "nested", type: "directory" }]);
  expect((await files.list("nested")).items).toEqual([{ name: "opencode.json", type: "file" }]);
  const archive = Buffer.from(await (await files.archive("")).arrayBuffer()).toString();
  expect(archive).toContain(".ordinary");
  expect(archive).not.toContain(".opencode");
  expect(archive).not.toContain("private-header-value");
  expect(archive).not.toContain("root-private-");
  expect(archive).toContain("nested/opencode.json");
});

test.each([
  { name: "ascii space.csv", fallback: "ascii space.csv" },
  { name: "销售 数据.csv", fallback: "__ __.csv" },
  { name: "résumé.csv", fallback: "r_sum_.csv" },
  { name: "📊.csv", fallback: "__.csv" },
  { name: "symbols'()%.csv", fallback: "symbols'()%.csv" },
  ...(process.platform === "win32" ? [] : [
    { name: "quote\"'()*%.csv", fallback: "quote_'()*%.csv" },
    { name: "line\r\n\t\u007f.csv", fallback: "line____.csv" },
  ]),
])("HTTP downloads preserve bytes and encode the filename $name", async ({ name, fallback }) => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(join(workspace, "中文目录"), { recursive: true });
  const bytes = new Uint8Array([0, 1, 2, 255, 13, 10]);
  const path = `中文目录/${name}`;
  writeFileSync(join(workspace, "中文目录", name), bytes);
  const store = new RuntimeStore(home);
  const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"),
    token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true,
    agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace) });
  try {
    const raw = await handler(new Request(`http://localhost/v1/workspaces/default/files/content?path=${encodeURIComponent(path)}`,
      { headers: { authorization: "Bearer secret" } }));
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toBe("application/octet-stream");
    expect(raw.headers.has("content-disposition")).toBe(false);
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(bytes);

    const response = await handler(new Request(`http://localhost/v1/workspaces/default/files/download?path=${encodeURIComponent(path)}`,
      { headers: { authorization: "Bearer secret" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    const disposition = response.headers.get("content-disposition")!;
    expect(disposition.startsWith(`attachment; filename="${fallback}"; filename*=UTF-8''`)).toBe(true);
    expect(disposition).toMatch(/^[\x20-\x7e]+$/);
    const encoded = disposition.split("filename*=UTF-8''")[1]!;
    expect(encoded).not.toMatch(/['()*]/);
    expect(decodeURIComponent(encoded)).toBe(name);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  } finally { store.close(); }
});

test.each(["ascii space", "销售 数据", "📊", ...(process.platform === "win32" ? [] : ["quote\"'\r\n"])])(
  "HTTP archives encode the download filename and preserve tar entries for %s", async (name) => {
    const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
    homes.push(home);
    const workspace = join(home, "workspace");
    mkdirSync(join(workspace, name), { recursive: true });
    writeFileSync(join(workspace, name, "输入.csv"), "Product,Units\nAlpha,10\n");
    const store = new RuntimeStore(home);
    const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"),
      token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true,
      agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace) });
    try {
      const response = await handler(new Request(`http://localhost/v1/workspaces/default/files/archive?path=${encodeURIComponent(name)}`,
        { headers: { authorization: "Bearer secret" } }));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/x-tar");
      const disposition = response.headers.get("content-disposition")!;
      expect(disposition).toMatch(/^[\x20-\x7e]+$/);
      expect(disposition.startsWith(`attachment; filename="${(name + ".tar").replace(/[^\x20-\x7e]|["\\]/g, "_")}";`)).toBe(true);
      expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1]!)).toBe(name + ".tar");
      const archive = Buffer.from(await response.arrayBuffer());
      expect(archive.subarray(0, 100).toString().split("\0")[0]).toBe(name + "/");
      expect(archive.subarray(512, 612).toString().split("\0")[0]).toBe(name + "/输入.csv");
      const content = "Product,Units\nAlpha,10\n";
      expect(archive.subarray(1024, 1024 + Buffer.byteLength(content)).toString()).toBe(content);
      expect(archive.length % 512).toBe(0);
      expect(archive.subarray(-1024).every((byte) => byte === 0)).toBe(true);
    } finally { store.close(); }
  },
);

// Root can write mode 0444; the deployed workload is non-root.
test.skipIf(process.getuid?.() === 0)("HTTP upload to a read-only workspace file returns 403 without changing it", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  const target = join(workspace, "readonly.txt");
  writeFileSync(target, "previous");
  chmodSync(target, 0o444);
  const store = new RuntimeStore(home);
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store,
    execution: new RuntimeExecution(store, fakeAdapter(), "boot"), token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace) }) });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/workspaces/default/files/content?path=readonly.txt`, {
      method: "PUT", headers: { authorization: "Bearer secret" }, body: "replacement",
    });
    expect(response.status).toBe(403);
    const problem = RuntimeFilePermissionProblemSchema.parse(await response.json());
    expect(problem.type).toBe("urn:superclaw:permission_denied");
    expect(problem.detail).not.toContain(home);
    expect(readFileSync(target, "utf8")).toBe("previous");
  } finally { server.stop(true); store.close(); }
});

test("HTTP file operations stay in the workspace, stream bytes, and reject traversal and links", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(join(workspace, "input"), { recursive: true });
  mkdirSync(join(workspace, "output"));
  writeFileSync(join(home, "secret"), "outside");
  symlinkSync(home, join(workspace, "escape"));
  const store = new RuntimeStore(home);
  const adapter = fakeAdapter();
  const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"),
    token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace) });
  const server = Bun.serve({ port: 0, fetch: handler });
  const base = `http://127.0.0.1:${server.port}/v1/workspaces/default/files`;
  const request = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  try {
    expect((await request("/upload?path=input%2Fupload.bin", { method: "POST",
      headers: { "content-type": "application/octet-stream" }, body: new Uint8Array([0, 255, 1]) })).status).toBe(204);
    expect(readFileSync(join(workspace, "input", "upload.bin"))).toEqual(Buffer.from([0, 255, 1]));
    expect((await handler(new Request(base + "/upload?path=input%2Fupload.bin", { method: "POST", body: "new",
      headers: { authorization: "Bearer secret", "content-length": String(UPLOAD_BYTES + 1) } }))).status).toBe(413);
    expect(readFileSync(join(workspace, "input", "upload.bin"))).toEqual(Buffer.from([0, 255, 1]));
    expect((await request("/download?path=input%2Fupload.bin")).headers.get("content-disposition"))
      .toContain('attachment; filename="upload.bin"');
    expect((await request("/preview?path=input%2Fupload.bin")).status).toBe(404);
    expect((await request("/content?path=input%2Fhello.txt", { method: "PUT", body: "hello" })).status).toBe(204);
    expect(await request("/content?path=input%2Fhello.txt").then((r) => r.text())).toBe("hello");
    const oversized = await handler(new Request(base + "/content?path=input%2Fhello.txt", { method: "PUT", body: "new",
      headers: { authorization: "Bearer secret", "content-length": String(UPLOAD_BYTES + 1) } }));
    expect(oversized.status).toBe(413);
    expect((await oversized.json() as { type: string }).type).toBe("urn:superclaw:payload_too_large");
    expect(readFileSync(join(workspace, "input", "hello.txt"), "utf8")).toBe("hello");
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const streamed = await handler(new Request(base + "/content?path=input%2Fhello.txt", { method: "PUT",
      headers: { authorization: "Bearer secret" }, duplex: "half",
      body: new ReadableStream<Uint8Array>({ pull(controller) {
        controller.enqueue(chunk);
        if (++sent === 101) controller.close();
      } }),
    }));
    expect(streamed.status).toBe(413);
    expect((await streamed.json() as { type: string }).type).toBe("urn:superclaw:payload_too_large");
    expect(readFileSync(join(workspace, "input", "hello.txt"), "utf8")).toBe("hello");
    const incomplete = await handler(new Request(base + "/content?path=input%2Fhello.txt", { method: "PUT", body: "short",
      headers: { authorization: "Bearer secret", "content-length": "10" } }));
    expect(incomplete.status).toBe(400);
    expect((await incomplete.json() as { type: string }).type).toBe("urn:superclaw:invalid_request");
    expect(readFileSync(join(workspace, "input", "hello.txt"), "utf8")).toBe("hello");
    const completeChunked = await request("/content?path=input%2Fhello.txt", { method: "PUT", duplex: "half",
      body: new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode("complete")); controller.close();
      } }),
    });
    expect(completeChunked.status).toBe(204);
    expect(readFileSync(join(workspace, "input", "hello.txt"), "utf8")).toBe("complete");
    const list = await request("?path=").then((r) => r.json()) as { items: { name: string; type: string }[] };
    expect(list.items).toEqual([{ name: "input", type: "directory" }, { name: "output", type: "directory" }]);
    const first = await request("?path=&limit=1").then((r) => r.json()) as { items: { name: string }[]; next_cursor: string | null };
    expect(first.items[0]?.name).toBe("input");
    expect(first.next_cursor).toBe("input");
    const second = await request(`?path=&limit=1&cursor=${first.next_cursor}`).then((r) => r.json()) as { items: { name: string }[]; next_cursor: string | null };
    expect(second.items[0]?.name).toBe("output");
    expect(second.next_cursor).toBeNull();
    expect((await request("/content?path=escape%2Fsecret")).status).toBe(400);
    expect((await request("/content?path=..%2Fsecret")).status).toBe(400);
    expect((await request("/content?path=escape%2Fnew", { method: "PUT", body: "no" })).status).toBe(400);
    expect((await request("/content?path=missing%2Ffile", { method: "PUT", body: "no" })).status).toBe(404);
    expect((await request("/upload?path=missing%2Ffile", { method: "POST", body: "no" })).status).toBe(404);
    expect((await request("/download?path=escape%2Fsecret")).status).toBe(400);
    for (const path of ["/content?path=input%2Fhello.txt%2Fchild", "/metadata?path=input%2Fhello.txt%2Fchild"]) {
      expect((await request(path)).status).toBe(409);
    }
  } finally { server.stop(true); store.close(); }
});

test("upload does not release Bun HTTP body readers after EOF", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(workspace);
  let read = false;
  const source = {
    getReader: () => ({
      read: async () => read ? { done: true as const, value: undefined } :
        (read = true, { done: false as const, value: new TextEncoder().encode("hello") }),
      releaseLock: () => { throw new TypeError("native reader cannot be released"); },
    }),
  } as unknown as ReadableStream<Uint8Array>;
  await new WorkspaceFiles(workspace).upload("upload.txt", source);
  expect(readFileSync(join(workspace, "upload.txt"), "utf8")).toBe("hello");
  expect(statSync(join(workspace, "upload.txt")).mode & 0o777).toBe(0o600);
});

test.each([0o755, 0o640])("upload preserves existing permission bits %o", async (mode) => {
  const workspace = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(workspace);
  const target = join(workspace, "existing");
  writeFileSync(target, "previous");
  chmodSync(target, mode);
  await new WorkspaceFiles(workspace).upload("existing", new Response("replacement").body);
  expect(readFileSync(target, "utf8")).toBe("replacement");
  expect(statSync(target).mode & 0o777).toBe(mode);
});

// Root can write mode 0444; the deployed workload is non-root.
test.skipIf(process.getuid?.() === 0)("upload refuses a non-writable target without modifying it", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(workspace);
  const target = join(workspace, "readonly");
  writeFileSync(target, "previous");
  chmodSync(target, 0o444);
  await expect(new WorkspaceFiles(workspace).upload("readonly", new Response("replacement").body))
    .rejects.toMatchObject({ code: "EACCES" });
  expect(readFileSync(target, "utf8")).toBe("previous");
  expect(statSync(target).mode & 0o777).toBe(0o444);
  expect(readdirSync(workspace)).toEqual(["readonly"]);
});

test("failed and oversized uploads leave the previous file intact and remove temporary data", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(workspace);
  writeFileSync(join(workspace, "document.txt"), "previous");
  const files = new WorkspaceFiles(workspace);
  const interrupted = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode("partial"));
      controller.error(new Error("client disconnected"));
    },
  });
  await expect(files.upload("document.txt", interrupted)).rejects.toThrow("client disconnected");
  expect(readFileSync(join(workspace, "document.txt"), "utf8")).toBe("previous");

  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(chunk); if (++sent === 101) controller.close(); },
  });
  await expect(files.upload("document.txt", oversized)).rejects.toMatchObject({ code: "payload_too_large" });
  expect(readFileSync(join(workspace, "document.txt"), "utf8")).toBe("previous");
  expect(readdirSync(workspace)).toEqual(["document.txt"]);

  sent = 0;
  await files.upload("limit.bin", new ReadableStream<Uint8Array>({ pull(controller) {
    controller.enqueue(chunk);
    if (++sent === 100) controller.close();
  } }));
  expect(statSync(join(workspace, "limit.bin")).size).toBe(UPLOAD_BYTES);

  await files.upload("document.txt", new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode("replacement")); controller.close();
  } }));
  expect(readFileSync(join(workspace, "document.txt"), "utf8")).toBe("replacement");
});

test("moving a file does not replace an existing destination", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(workspace);
  writeFileSync(join(workspace, "source"), "source data");
  writeFileSync(join(workspace, "destination"), "destination data");
  await expect(new WorkspaceFiles(workspace).move("source", "destination")).rejects.toMatchObject({ code: "already_exists" });
  expect(readFileSync(join(workspace, "source"), "utf8")).toBe("source data");
  expect(readFileSync(join(workspace, "destination"), "utf8")).toBe("destination data");
});

test("two concurrent moves to the same destination keep the losing source intact", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(workspace);
  const files = new WorkspaceFiles(workspace);
  for (let attempt = 0; attempt < 10; attempt++) {
    writeFileSync(join(workspace, "first"), "first");
    writeFileSync(join(workspace, "second"), "second");
    const results = await Promise.allSettled([files.move("first", "result"), files.move("second", "result")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected").map((result) => result.reason.code)).toEqual(["already_exists"]);
    const winner = readFileSync(join(workspace, "result"), "utf8");
    expect(winner === "first" || winner === "second").toBe(true);
    expect(readFileSync(join(workspace, winner === "first" ? "second" : "first"), "utf8"))
      .toBe(winner === "first" ? "second" : "first");
    unlinkSync(join(workspace, "result"));
    unlinkSync(join(workspace, winner === "first" ? "second" : "first"));
  }
  mkdirSync(join(workspace, "folder"));
  await files.move("folder", "moved-folder");
  expect((await files.metadata("moved-folder")).type).toBe("directory");
});

test("extended file API manages directories and streams a tar without following links", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "input.txt"), "hello");
  symlinkSync(home, join(workspace, "escape"));
  const store = new RuntimeStore(home);
  const adapter = fakeAdapter();
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"),
    token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace) }) });
  const base = `http://127.0.0.1:${server.port}/v1/workspaces/default/files`;
  const request = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  const post = (value: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  try {
    expect((await request("/directories", post({ path: "output" }))).status).toBe(201);
    expect((await request("/directories", post({ path: "output" }))).status).toBe(409);
    expect((await request("/move", post({ from: "input.txt", to: "output/answer.txt" }))).status).toBe(204);
    expect((await request("/metadata?path=output%2Fanswer.txt").then((r) => r.json()) as { size: number }).size).toBe(5);
    expect(await request("/content?path=output%2Fanswer.txt").then((r) => r.text())).toBe("hello");
    writeFileSync(join(workspace, "binary"), new Uint8Array([0, 1, 2]));
    expect(Buffer.from(await (await request("/content?path=binary")).arrayBuffer())).toEqual(Buffer.from([0, 1, 2]));
    writeFileSync(join(workspace, "large"), "中".repeat(22000));
    expect(await request("/content?path=large").then((r) => r.text())).toBe("中".repeat(22000));
    expect((await request("/move", post({ from: "output", to: "output/nested" }))).status).toBe(400);
    expect((await request("/move", post({ from: "output/answer.txt", to: "escape/stolen" }))).status).toBe(400);
    writeFileSync(join(workspace, "output", "existing.txt"), "existing");
    expect((await request("/move", post({ from: "output/answer.txt", to: "output/existing.txt" }))).status).toBe(409);
    expect(await request("/content?path=output%2Fexisting.txt").then((r) => r.text())).toBe("existing");
    symlinkSync(home, join(workspace, "output", "link"));
    expect((await request("/archive?path=output")).status).toBe(200);
    const archive = Buffer.from(await (await request("/archive?path=output")).arrayBuffer());
    expect(archive.subarray(0, 100).toString()).toContain("output/");
    expect(archive.subarray(512, 612).toString()).toContain("output/answer.txt");
    expect(archive.subarray(1024, 1029).toString()).toBe("hello");
    expect(archive.length % 512).toBe(0);
    expect(archive.subarray(-1024).every((value) => value === 0)).toBe(true);
    expect(archive.toString()).not.toContain("link");
    expect((await request("?path=output%2Fexisting.txt", { method: "DELETE" })).status).toBe(204);
    expect((await request("?path=output%2Flink", { method: "DELETE" })).status).toBe(400);
    writeFileSync(join(home, "outside.txt"), "outside");
    mkdirSync(join(workspace, "output", "nested"));
    writeFileSync(join(workspace, "output", "nested", "deep.txt"), "deep");
    symlinkSync(join(home, "outside.txt"), join(workspace, "output", "nested", "file-link"));
    expect((await request("?path=output", { method: "DELETE" })).status).toBe(204);
    expect(readdirSync(workspace)).not.toContain("output");
    expect(readFileSync(join(home, "outside.txt"), "utf8")).toBe("outside");
    expect(readdirSync(home)).toContain("workspace");
    expect((await request("?path=", { method: "DELETE" })).status).toBe(400);
    expect((await request("/metadata?path=escape")).status).toBe(400);
  } finally { server.stop(true); store.close(); }
});

test("turn attachments are checked at submission, rejected without records, and replayed without rechecking", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-files-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(join(workspace, "reports"), { recursive: true });
  writeFileSync(join(workspace, "reports", "q3.pdf"), "%PDF");
  writeFileSync(join(workspace, "notes.md"), "notes");
  writeFileSync(join(home, "secret"), "outside");
  symlinkSync(home, join(workspace, "escape"));
  symlinkSync(join(workspace, "notes.md"), join(workspace, "notes-link.md"));
  execFileSync("mkfifo", [join(workspace, "pipe")]);
  const large = join(workspace, "large.bin");
  writeFileSync(large, "");
  truncateSync(large, 104_857_601);
  const store = new RuntimeStore(home);
  const prompts: unknown[] = [];
  const adapter = fakeAdapter({ prompt: async (_handle, input) => { prompts.push(input); return completed("read"); } });
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"),
    token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), files: new WorkspaceFiles(workspace) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const submit = (attachments: unknown, key: string = crypto.randomUUID(), text = "read these") => fetch(base + "/v1/workspaces/default/turns", { method: "POST",
    headers: { authorization: "Bearer secret", "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ input: [{ type: "text", text }], model: "auto", attachments }) });
  const problem = async (response: Response) => ({ status: response.status, type: ((await response.json()) as { type: string }).type });
  type TurnBody = { id: string; thread_id: string; status: string; attachments: { path: string }[] };
  try {
    const accepted = await submit([{ path: "reports/q3.pdf" }, { path: "notes.md" }], "ok");
    expect(accepted.status).toBe(202);
    const turn = await accepted.json() as TurnBody;
    expect(turn.attachments).toEqual([{ path: "reports/q3.pdf" }, { path: "notes.md" }]);
    const read = await fetch(base + `/v1/workspaces/default/turns/${turn.id}`, { headers: { authorization: "Bearer secret" } }).then((r) => r.json()) as TurnBody;
    expect(read.attachments).toEqual(turn.attachments);
    for (let i = 0; i < 40 && !prompts.length; i++) await Bun.sleep(5);
    expect(prompts).toEqual([{ text: "read these", model: "auto", attachments: ["reports/q3.pdf", "notes.md"] }]);

    expect(await problem(await submit([{ path: "missing.md" }]))).toEqual({ status: 422, type: "urn:superclaw:attachment_not_found" });
    for (const path of ["escape/secret", "notes-link.md", "reports", "pipe", "reports/q3.pdf/child"]) {
      expect(await problem(await submit([{ path: "notes.md" }, { path }]))).toEqual({ status: 422, type: "urn:superclaw:attachment_invalid" });
    }
    expect(await problem(await submit([{ path: "large.bin" }]))).toEqual({ status: 413, type: "urn:superclaw:attachment_too_large" });
    const tooMany = Array.from({ length: 11 }, (_, i) => ({ path: `f${i}.md` }));
    for (const value of [[{ path: "../secret" }], [{ path: "/notes.md" }], [{ path: "line\nbreak.md" }], [{ path: "notes.md" }, { path: "notes.md" }], tooMany,
      [{ path: "notes.md", size: 5 }], "notes.md", null]) {
      expect(await problem(await submit(value))).toEqual({ status: 400, type: "urn:superclaw:invalid_request" });
    }
    const threads = await fetch(base + "/v1/workspaces/default/threads", { headers: { authorization: "Bearer secret" } })
      .then((r) => r.json()) as { items: unknown[] };
    expect(threads.items).toHaveLength(1);

    // Attachments alone are a complete message; blank text without them is not.
    expect(await problem(await submit(undefined, crypto.randomUUID(), ""))).toEqual({ status: 400, type: "urn:superclaw:invalid_request" });
    expect(await problem(await submit([], crypto.randomUUID(), "  "))).toEqual({ status: 400, type: "urn:superclaw:invalid_request" });
    const attachmentOnly = await submit([{ path: "reports/q3.pdf" }], "attachment-only", "");
    expect(attachmentOnly.status).toBe(202);
    for (let i = 0; i < 40 && prompts.length < 2; i++) await Bun.sleep(5);
    expect(prompts[1]).toEqual({ text: "", model: "auto", attachments: ["reports/q3.pdf"] });

    // The byte limit applies to each file, including when the message has no caption.
    for (const bytes of [104_857_599, 104_857_600]) {
      truncateSync(large, bytes);
      expect((await submit([{ path: "large.bin" }], crypto.randomUUID(), "")).status).toBe(202);
    }
    truncateSync(large, 104_857_601);
    expect(await problem(await submit([{ path: "large.bin" }], crypto.randomUUID(), "")))
      .toEqual({ status: 413, type: "urn:superclaw:attachment_too_large" });

    for (const key of ["", " ", "k".repeat(257)]) {
      expect(await problem(await submit([], key))).toEqual({ status: 400, type: "urn:superclaw:invalid_request" });
    }
    for (const length of [1, 255, 256]) {
      expect((await submit([], "k".repeat(length))).status).toBe(202);
    }
    expect((await problem(await submit([{ path: "notes.md" }, { path: "reports/q3.pdf" }], "ok"))).type)
      .toBe("urn:superclaw:idempotency_mismatch");

    unlinkSync(join(workspace, "notes.md"));
    const replay = await submit([{ path: "reports/q3.pdf" }, { path: "notes.md" }], "ok");
    expect(replay.status).toBe(202);
    expect(((await replay.json()) as TurnBody).id).toBe(turn.id);
    expect((await problem(await submit([{ path: "reports/q3.pdf" }], "ok"))).type).toBe("urn:superclaw:idempotency_mismatch");
  } finally { server.stop(true); store.close(); }
});
