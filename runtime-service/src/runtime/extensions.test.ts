// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { OPENCODE_EXTENSION_LAYOUT } from "../adapter/opencode/driver/layout";
import { projectMcp } from "../adapter/opencode/driver/mcp";
import { RestartingAdapter } from "../adapter/restarting-adapter";
import * as renameModule from "../atomic-rename";
import { setLogSink } from "../log";
import { fakeAdapter } from "./testing/fake-adapter";
import { skillArchive, skillMarkdown } from "./testing/skill-archive";
import { ExtensionStorage } from "./extension-storage";
import { RuntimeExtensions } from "./extensions";
import { WorkspaceFiles } from "./files";
import { RuntimeExecution } from "./execution";
import { RuntimeReload } from "./reload";
import { RuntimeStore } from "./store";

const homes: string[] = [];
afterEach(async () => { for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true }); });
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "runtime-extensions-"));
  homes.push(home);
  const loaded: string[] = [];
  // What the packaged pro profile and the pinned OpenCode provide outside the workspace.
  const elsewhere = ["docx", "pdf", "pptx", "spreadsheet", "customize-opencode"];
  const manager = new RuntimeExtensions(home, fakeAdapter({ loadedSkills: async () => ({ managed: loaded, elsewhere }), projectMcp }), OPENCODE_EXTENSION_LAYOUT);
  const request = (bytes: Uint8Array) => new Request("http://localhost", { method: "PUT", headers: { "content-type": "application/x-tar" }, body: bytes });
  const put = (files: Record<string, string | Uint8Array>) => manager.put("report", request(skillArchive(files)));
  return { home, loaded, manager, put, request, path: join(home, ".opencode", "skills", "report") };
}

test("skill CRUD publishes whole packages, replaces nonempty trees, and reports the Adapter's loaded state", async () => {
  const f = await fixture();
  await f.put({ "SKILL.md": skillMarkdown("report"), "scripts/a.py": "old" });
  expect((await f.manager.list()).items).toMatchObject([{ name: "report", state: "not_loaded", validation_error: null }]);
  f.loaded.push("report");
  expect((await f.manager.list()).items[0]!.state).toBe("loaded");
  await f.put({ "SKILL.md": skillMarkdown("report", "new"), "new.txt": "new" });
  expect(await f.manager.get("report")).toEqual({ name: "report", skill_md: skillMarkdown("report", "new"),
    files: [{ path: "new.txt", size: 3 }, { path: "SKILL.md", size: Buffer.byteLength(skillMarkdown("report", "new")) }].sort((a, b) => a.path.localeCompare(b.path)) });
  expect(await lstat(join(f.path, "scripts")).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
  await f.manager.remove("report");
  expect((await f.manager.list()).items).toEqual([]);
});

test("skill listing isolates unsupported directories and ignores ordinary files", async () => {
  const f = await fixture();
  await mkdir(f.path, { recursive: true });
  await writeFile(join(f.path, "SKILL.md"), skillMarkdown("report"));
  const root = join(f.home, ".opencode", "skills");
  await mkdir(join(root, "My_Notes"));
  await writeFile(join(root, "My_Notes", "SKILL.md"), "host-private-content");
  await writeFile(join(root, "README.md"), "ordinary documentation");
  f.loaded.push("report");
  const view = await f.manager.list();
  expect(view).toMatchObject({
    items: [{ name: "report", state: "loaded", validation_error: null }],
    diagnostics: [{ name: "My_Notes", reason: "unsupported_name" }], next_cursor: null,
  });
  expect(view.items).toHaveLength(1);
  expect(JSON.stringify(view)).not.toContain("host-private-content");
  await expect(f.manager.put("My_Notes", f.request(skillArchive({ "SKILL.md": skillMarkdown("My_Notes") })))).rejects.toMatchObject({ code: "extension_invalid" });
  await expect(f.manager.remove("My_Notes")).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(join(root, "My_Notes", "SKILL.md"), "utf8")).toBe("host-private-content");
});
test.skipIf(process.platform === "win32")("skill listing reports a linked entry without following it", async () => {
  const f = await fixture();
  await mkdir(f.path, { recursive: true });
  await writeFile(join(f.path, "SKILL.md"), skillMarkdown("report"));
  await symlink(f.path, join(f.home, ".opencode", "skills", "linked"));
  expect(await f.manager.list()).toMatchObject({
    items: [{ name: "report" }], diagnostics: [{ name: "linked", reason: "unsupported_entry" }],
  });
});
test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("one unreadable skill does not hide readable skills", async () => {
  const f = await fixture();
  await mkdir(f.path, { recursive: true });
  await writeFile(join(f.path, "SKILL.md"), skillMarkdown("report"));
  const locked = join(f.home, ".opencode", "skills", "locked");
  await mkdir(locked);
  await writeFile(join(locked, "SKILL.md"), skillMarkdown("locked"));
  await chmod(join(locked, "SKILL.md"), 0o000);
  try {
    expect(await f.manager.list()).toMatchObject({
      items: [{ name: "report" }], diagnostics: [{ name: "locked", reason: "unreadable" }],
    });
  } finally { await chmod(join(locked, "SKILL.md"), 0o644); }
});

test("a paused skill upload does not block extension reads, MCP writes or an idle reload", async () => {
  const f = await fixture();
  await mkdir(f.path, { recursive: true });
  const previous = skillMarkdown("report", "previous");
  await writeFile(join(f.path, "SKILL.md"), previous);
  let receiving!: () => void, mcpEntered!: () => void, controller!: ReadableStreamDefaultController<Uint8Array>;
  const readingBody = new Promise<void>((resolve) => { receiving = resolve; });
  const writingMcp = new Promise<void>((resolve) => { mcpEntered = resolve; });
  let generations = 0;
  const agent = new RestartingAdapter(() => {
    generations++;
    return fakeAdapter({ loadedSkills: async () => ({ managed: [], elsewhere: [] }), projectMcp: {
      ...projectMcp,
      put: async (storage, name, input) => { mcpEntered(); await projectMcp.put(storage, name, input); },
    } });
  });
  const store = new RuntimeStore(join(f.home, "state"));
  const bootId = crypto.randomUUID();
  const reload = new RuntimeReload(new RuntimeExecution(store, agent, bootId), agent, bootId);
  const manager = new RuntimeExtensions(f.home, agent, OPENCODE_EXTENSION_LAYOUT);
  const archive = skillArchive({ "SKILL.md": skillMarkdown("report", "replacement") });
  const source = new ReadableStream<Uint8Array>({
    start(value) { controller = value; controller.enqueue(archive.subarray(0, 512)); },
    pull() { receiving(); },
  });
  let upload: Promise<void> | undefined, independent: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await agent.start({ userid: "user", home: join(f.home, "state"), workspace: f.home });
    upload = manager.put("report", new Request("http://localhost", {
      method: "PUT", headers: { "content-type": "application/x-tar" }, body: source,
    }));
    await readingBody;
    const writing = manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" });
    await writingMcp;
    const reading = manager.get("report");
    reload.request({});
    independent = (async () => {
      const [skill] = await Promise.all([reading, writing]);
      while (["waiting", "reloading"].includes(reload.status()?.state ?? "")) await Bun.sleep(5);
      return { skill_md: skill.skill_md, state: reload.status()?.state };
    })();
    const result = await Promise.race([independent, new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 2000);
    })]);
    expect(result).toEqual({ skill_md: previous, state: "succeeded" });
    expect(generations).toBe(2);
  } finally {
    clearTimeout(timer);
    controller.error(new Error("Fixture upload disconnected"));
    try {
      if (upload) await expect(upload).rejects.toThrow("Fixture upload disconnected");
      await independent;
      await reload.close();
    } finally { await agent.stop(); store.close(); }
  }
  expect(await readFile(join(f.path, "SKILL.md"), "utf8")).toBe(previous);
});

test.each([
  ["missing frontmatter", "Body"], ["invalid YAML", "---\nname: [\n---\nBody"],
  ["mismatched name", skillMarkdown("other")], ["missing description", "---\nname: report\n---\nBody"],
])("invalid skill %s preserves the previous package", async (_label, markdown) => {
  const f = await fixture();
  await f.put({ "SKILL.md": skillMarkdown("report") });
  await expect(f.put({ "SKILL.md": markdown })).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(join(f.path, "SKILL.md"), "utf8")).toBe(skillMarkdown("report"));
});

test.each(["../outside", "/absolute", "C:/absolute", "a\\escape", "a/../escape"])("skill tar rejects unsafe path %s", async (path) => {
  const f = await fixture();
  await expect(f.put({ "SKILL.md": skillMarkdown("report"), [path]: "bad" })).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await lstat(f.path).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
});
test.each(["1", "2", "3", "4", "6", "x", "L"])("skill tar rejects links, special files and extensions of type %s", async (type) => {
  const f = await fixture();
  await expect(f.manager.put("report", f.request(skillArchive({ "SKILL.md": skillMarkdown("report") }, type))))
    .rejects.toMatchObject({ code: "extension_invalid" });
});
test("nested SKILL.md cannot bypass built-in protection, and file/directory conflicts are invalid packages", async () => {
  const f = await fixture();
  const cases: Record<string, string>[] = [
    { "SKILL.md": skillMarkdown("report"), "nested/SKILL.md": skillMarkdown("pdf") },
    { "SKILL.md": skillMarkdown("report"), "file": "not a directory", "file/child": "bad" },
  ];
  for (const files of cases) await expect(f.put(files)).rejects.toMatchObject({ code: "extension_invalid" });
});
test("skill packages preserve explicit empty directories and reject file/empty-directory conflicts", async () => {
  const f = await fixture();
  const directory = skillArchive({ "empty/": "" }, "5").subarray(0, -1024);
  await f.manager.put("report", f.request(Buffer.concat([directory, skillArchive({ "SKILL.md": skillMarkdown("report") })])));
  expect((await lstat(join(f.path, "empty"))).isDirectory()).toBe(true);
  const conflict = skillArchive({ "file/child/": "" }, "5").subarray(0, -1024);
  await expect(f.manager.put("report", f.request(Buffer.concat([conflict, skillArchive({ "SKILL.md": skillMarkdown("report"), file: "bad" })]))))
    .rejects.toMatchObject({ code: "extension_invalid" });
});
test.each(["docx", "customize-opencode"])("%s, which the agent provides outside the workspace skills, is protected for both writes", async (name) => {
  const f = await fixture();
  await expect(f.manager.put(name, f.request(skillArchive({ "SKILL.md": skillMarkdown(name) })))).rejects.toMatchObject({ code: "extension_protected" });
  await expect(f.manager.remove(name)).rejects.toMatchObject({ code: "extension_protected" });
  expect(await lstat(join(f.home, ".opencode", "skills", name)).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
});
const skillPackageBoundaries = [
  {
    boundary: "file count",
    packageFiles(markdown: string, excess: number) {
      const files: Record<string, string> = { "SKILL.md": markdown };
      for (let index = 0; index < 199 + excess; index++) files[`file-${index}`] = "";
      return files;
    },
  },
  {
    boundary: "single-file bytes",
    packageFiles(markdown: string, excess: number) {
      return { "SKILL.md": markdown, large: Buffer.alloc(10_000_000 + excess) };
    },
  },
  {
    boundary: "total file bytes",
    packageFiles(markdown: string, excess: number) {
      const files: Record<string, string | Uint8Array> = { "SKILL.md": markdown };
      const chunk = Buffer.alloc(9_000_000);
      for (let index = 0; index < 5; index++) files[`large-${index}`] = chunk;
      files.last = Buffer.alloc(5_000_000 - Buffer.byteLength(markdown) + excess);
      return files;
    },
  },
];

test.each(skillPackageBoundaries)("skill upload accepts the $boundary limit and preserves the package on overflow", async ({ packageFiles }) => {
  const f = await fixture();
  const markdown = skillMarkdown("report");
  const maximum = packageFiles(markdown, 0);
  const files = Object.entries(maximum).map(([path, value]) => ({ path, size: Buffer.byteLength(value) }));
  await f.put(maximum);
  const saved = await f.manager.get("report");
  expect(saved).toMatchObject({ skill_md: markdown, files: files.sort((a, b) => a.path.localeCompare(b.path)) });
  await expect(f.put(packageFiles(skillMarkdown("report", "Next"), 1))).rejects.toMatchObject({ code: "payload_too_large" });
  expect(await f.manager.get("report")).toEqual(saved);
});
test("concurrent replacement, publication failure and abandoned staging never lose a valid package", async () => {
  const f = await fixture();
  await f.put({ "SKILL.md": skillMarkdown("report"), "old.txt": "old" });
  const rename = spyOn(renameModule, "atomicRename").mockImplementation(() => { throw Object.assign(new Error("injected"), { code: "EIO" }); });
  try { await expect(f.put({ "SKILL.md": skillMarkdown("report", "failed") })).rejects.toMatchObject({ code: "EIO" }); }
  finally { rename.mockRestore(); }
  expect(await readFile(join(f.path, "old.txt"), "utf8")).toBe("old");
  const previous = new ExtensionStorage(f.home, OPENCODE_EXTENSION_LAYOUT.root);
  const stale = await previous.run(true, () => previous.staging());
  await writeFile(join(stale, "SKILL.md"), "partial");
  await Promise.all([f.put({ "SKILL.md": skillMarkdown("report", "a"), "a.txt": "a" }),
    f.put({ "SKILL.md": skillMarkdown("report", "b"), "b.txt": "b" })]);
  expect((await readdir(f.path)).sort()).toEqual(["SKILL.md", "b.txt"]);
  expect(await readdir(join(f.home, ".opencode", ".superclaw-staging"))).toEqual([]);
});
test("stored invalid skill frontmatter is diagnosed and a failed native query is not reported as not_loaded", async () => {
  const f = await fixture();
  await mkdir(f.path, { recursive: true });
  await writeFile(join(f.path, "SKILL.md"), "invalid");
  expect((await f.manager.list()).items[0]).toMatchObject({ description: null, validation_error: expect.any(String) });
  const broken = new RuntimeExtensions(f.home, fakeAdapter({ loadedSkills: async () => { throw new Error("offline"); } }), OPENCODE_EXTENSION_LAYOUT);
  await expect(broken.list()).rejects.toMatchObject({ code: "upstream_failed" });
  // Protection cannot be decided without the native answer, so writes fail too and leave the stored skill as it was.
  await expect(broken.put("report", f.request(skillArchive({ "SKILL.md": skillMarkdown("report") })))).rejects.toMatchObject({ code: "upstream_failed" });
  await expect(broken.remove("report")).rejects.toMatchObject({ code: "upstream_failed" });
  expect(await readFile(join(f.path, "SKILL.md"), "utf8")).toBe("invalid");
});
test("an Adapter that cannot serve MCP management is reported as upstream_failed", async () => {
  const f = await fixture();
  const idle = new RuntimeExtensions(f.home, new RestartingAdapter(() => fakeAdapter({ projectMcp })), OPENCODE_EXTENSION_LAYOUT);
  await expect(idle.mcpList()).rejects.toMatchObject({ code: "upstream_failed" });
});

test("unknown staging entries do not block Skill or MCP writes and are left intact", async () => {
  const f = await fixture();
  const staging = join(f.home, ".opencode", ".superclaw-staging");
  await mkdir(join(staging, "unrelated"), { recursive: true });
  await writeFile(join(staging, "unrelated", "notes"), "keep directory");
  await writeFile(join(staging, "operation-file"), "keep file");
  await mkdir(join(staging, "operation-notes"));
  await writeFile(join(staging, "operation-notes", "notes"), "keep operation directory");
  await f.put({ "SKILL.md": skillMarkdown("report") });
  await f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" });
  await f.manager.mcpRemove("remote");
  await f.manager.remove("report");
  expect((await readdir(staging)).sort()).toEqual(["operation-file", "operation-notes", "unrelated"]);
  expect(await readFile(join(staging, "unrelated", "notes"), "utf8")).toBe("keep directory");
  expect(await readFile(join(staging, "operation-file"), "utf8")).toBe("keep file");
  expect(await readFile(join(staging, "operation-notes", "notes"), "utf8")).toBe("keep operation directory");
});
test("MCP writes recover marked stages after restart but preserve lookalike directories", async () => {
  const f = await fixture();
  const previous = new ExtensionStorage(f.home, OPENCODE_EXTENSION_LAYOUT.root);
  const stale = await previous.run(true, () => previous.staging());
  await writeFile(join(stale, "config"), "partial");
  const staging = join(f.home, ".opencode", ".superclaw-staging");
  const unmarked = join(staging, "operation-notes");
  const invalid = join(staging, "operation-invalid");
  const copied = join(staging, "operation-copy");
  await mkdir(unmarked);
  await mkdir(invalid);
  await mkdir(copied);
  await writeFile(join(unmarked, "notes"), "keep notes");
  await writeFile(join(invalid, ".superclaw-owner"), "invalid marker");
  const copiedMarker = await readFile(join(stale, ".superclaw-owner")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return Buffer.from("no marker produced");
  });
  await writeFile(join(copied, ".superclaw-owner"), copiedMarker);
  await f.manager.mcpPut("new", { type: "remote", url: "https://example.test/mcp" });
  const entries = await readdir(staging);
  expect(entries).not.toContain(basename(stale));
  expect(entries.sort()).toEqual(["operation-copy", "operation-invalid", "operation-notes"]);
  expect(await readFile(join(unmarked, "notes"), "utf8")).toBe("keep notes");
  expect(await readFile(join(invalid, ".superclaw-owner"), "utf8")).toBe("invalid marker");
  expect(await readFile(join(copied, ".superclaw-owner"))).toEqual(copiedMarker);
  expect((await f.manager.mcpList()).items.map((item) => item.name)).toEqual(["new"]);
});
test.skipIf(process.platform === "win32")("a linked staging marker does not authorize recovery", async () => {
  const f = await fixture();
  const previous = new ExtensionStorage(f.home, OPENCODE_EXTENSION_LAYOUT.root);
  const stage = await previous.run(true, () => previous.staging());
  const marker = join(stage, ".superclaw-owner");
  const external = join(f.home, "marker");
  const original = await readFile(marker);
  await writeFile(external, original);
  await rm(marker);
  await symlink(external, marker);
  await f.manager.mcpPut("new", { type: "remote", url: "https://example.test/mcp" });
  expect((await lstat(marker)).isSymbolicLink()).toBe(true);
  expect(await readFile(external)).toEqual(original);
});
test("native skill queries do not hold the workspace transaction lock while configuration writes wait", async () => {
  const f = await fixture();
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const querying = new Promise<void>((resolve) => { entered = resolve; });
  const manager = new RuntimeExtensions(f.home, fakeAdapter({
    loadedSkills: async () => { entered(); await pending; return { managed: [], elsewhere: [] }; }, projectMcp,
  }), OPENCODE_EXTENSION_LAYOUT);
  const listing = manager.list();
  await querying;
  const writing = manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" });
  try {
    expect(await Promise.race([writing.then(() => "written"), Bun.sleep(1000).then(() => "blocked")])).toBe("written");
  } finally { release(); await Promise.all([listing, writing]); }
});

test("MCP CRUD preserves comments, other settings and omitted headers, masks reads and clears explicit headers", async () => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  await writeFile(join(f.home, ".opencode", "opencode.json"), '{\n  // retain this comment\n  "theme": "dark",\n  "mcp": {},\n}\n');
  const lines: string[] = [], restore = setLogSink((line) => { lines.push(line); });
  try {
    await f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "header-secret-965" }, oauth: false });
    await f.manager.mcpPut("other", { type: "remote", url: "https://other.test/mcp" });
    await f.manager.mcpPut("remote", { type: "remote", url: "https://updated.test/mcp" });
    const view = await f.manager.mcpList();
    expect(view.items.find((item) => item.name === "remote")).toMatchObject({ headers: { Authorization: null } });
    expect(JSON.stringify(view)).not.toContain("header-secret-965");
    const saved = await readFile(join(f.home, ".opencode", "opencode.json"), "utf8");
    expect(saved).toContain("// retain this comment");
    expect(saved).toContain('"theme": "dark"');
    expect(saved).toContain("header-secret-965");
    expect(await (await new WorkspaceFiles(f.home, OPENCODE_EXTENSION_LAYOUT.reservedWorkspaceEntries).archive("")).text()).not.toContain("header-secret-965");
    await f.manager.mcpPut("remote", { type: "remote", url: "https://updated.test/mcp", headers: {} });
    expect(await readFile(join(f.home, ".opencode", "opencode.json"), "utf8")).not.toContain("header-secret-965");
    await f.manager.mcpRemove("remote");
    expect((await f.manager.mcpList()).items.map((item) => item.name)).toEqual(["other"]);
    expect(lines.join("\n")).not.toContain("header-secret-965");
  } finally { setLogSink(restore); }
});
test("remote MCP listing excludes and protects host-managed local entries", async () => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  const file = join(f.home, ".opencode", "opencode.json");
  const local = { type: "local", command: ["node", "/opt/company/mcp.js"], enabled: false,
    environment: { LOCAL_SECRET: "host-managed-secret" } };
  await writeFile(file, JSON.stringify({ mcp: { "host-local": local } }));
  expect(await f.manager.mcpList()).toEqual({ type: "remote", items: [], diagnostics: [], next_cursor: null });
  await f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "remote-secret" } });
  const before = await readFile(file, "utf8");
  const view = await f.manager.mcpList();
  expect(view).toEqual({ type: "remote", items: [{
    name: "remote", type: "remote", url: "https://example.test/mcp", headers: { Authorization: null },
  }], diagnostics: [], next_cursor: null });
  expect(JSON.stringify(view)).not.toContain("host-local");
  expect(JSON.stringify(view)).not.toContain("host-managed-secret");
  expect(JSON.stringify(view)).not.toContain("remote-secret");
  expect(await readFile(file, "utf8")).toBe(before);
  await expect(f.manager.mcpPut("host-local", { type: "remote", url: "https://other.test/mcp" })).rejects.toMatchObject({ code: "extension_invalid" });
  await expect(f.manager.mcpRemove("host-local")).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(file, "utf8")).toBe(before);
  await f.manager.mcpRemove("remote");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcp: { "host-local": local } });
});
test("MCP listing returns supported items and safe diagnostics without changing unsupported data", async () => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  const file = join(f.home, ".opencode", "opencode.json");
  const entries = {
    supported: { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "header-private" } },
    "name with spaces": { type: "remote", url: "https://example.test/mcp" },
    oauth: { type: "remote", url: "https://example.test/mcp", oauth: { clientSecret: "oauth-private" } },
    extended: { type: "remote", url: "https://example.test/mcp", custom: "custom-private" },
    local: { type: "local", command: ["host-command", "local-private"] },
    unknown: { type: "unknown", custom: true },
  };
  await writeFile(file, JSON.stringify({ mcp: entries }));
  const original = await readFile(file, "utf8");
  const view = await f.manager.mcpList();
  expect(view).toEqual({ type: "remote", items: [{
    name: "supported", type: "remote", url: "https://example.test/mcp", headers: { Authorization: null },
  }], diagnostics: [
    { name: "extended", reason: "unsupported_configuration" },
    { name: "name with spaces", reason: "unsupported_name" },
    { name: "oauth", reason: "unsupported_configuration" },
    { name: "unknown", reason: "unsupported_entry" },
  ], next_cursor: null });
  for (const secret of ["header-private", "oauth-private", "custom-private", "local-private"]) expect(JSON.stringify(view)).not.toContain(secret);
  expect(await readFile(file, "utf8")).toBe(original);
  for (const name of ["name with spaces", "oauth", "extended", "local", "unknown"]) {
    await expect(f.manager.mcpPut(name, { type: "remote", url: "https://other.test/mcp" })).rejects.toMatchObject({ code: "extension_invalid" });
  }
  for (const name of ["name with spaces", "local", "unknown"]) {
    await expect(f.manager.mcpRemove(name)).rejects.toMatchObject({ code: "extension_invalid" });
  }
  expect(await readFile(file, "utf8")).toBe(original);
  const added = { type: "remote" as const, url: "https://other.test/mcp" };
  await f.manager.mcpPut("added", added);
  expect((await f.manager.mcpList()).items.map((item) => item.name)).toEqual(["added", "supported"]);
  expect((await f.manager.mcpList()).diagnostics).toEqual(view.diagnostics);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcp: { ...entries, added } });
  await f.manager.mcpRemove("oauth");
  await f.manager.mcpRemove("extended");
  const { oauth: _oauth, extended: _extended, ...remaining } = entries;
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcp: { ...remaining, added } });
  expect((await f.manager.mcpList()).diagnostics.map((entry) => entry.name)).toEqual(["name with spaces", "unknown"]);
});
test.each([
  { type: "remote", url: 42 }, { type: "remote", url: "https://example.test/mcp", oauth: { clientSecret: "unsupported" } },
  { type: "unknown" }, null,
])("remote MCP listing reports one unsupported entry without blocking valid entries: %j", async (entry) => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  await writeFile(join(f.home, ".opencode", "opencode.json"), JSON.stringify({ mcp: {
    "host-local": { type: "local", command: ["node", "/opt/company/mcp.js"] }, broken: entry,
    supported: { type: "remote", url: "https://example.test/mcp" },
  } }));
  expect(await f.manager.mcpList()).toMatchObject({
    items: [{ name: "supported" }],
    diagnostics: [{ name: "broken", reason: entry?.type === "remote" ? "unsupported_configuration" : "unsupported_entry" }],
  });
});
test("MCP rejects corrupted and JSONC project files without changing either file", async () => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  const file = join(f.home, ".opencode", "opencode.json");
  await writeFile(file, "{broken");
  const input = { type: "remote" as const, url: "https://example.test/mcp" };
  await expect(f.manager.mcpList()).rejects.toMatchObject({ code: "extension_invalid" });
  await expect(f.manager.mcpPut("remote", input)).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(file, "utf8")).toBe("{broken");
  await writeFile(file, "{}");
  await writeFile(join(f.home, ".opencode", "opencode.jsonc"), "{}");
  await expect(f.manager.mcpList()).rejects.toMatchObject({ code: "extension_invalid" });
  await expect(f.manager.mcpPut("remote", input)).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(file, "utf8")).toBe("{}");
});
test.each(['{"mcp":[]}', '{"mcp":"x"}', '{"mcp":null}', "[]", "42", '"x"'])("MCP rejects a project file shaped %s without changing it", async (text) => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  const file = join(f.home, ".opencode", "opencode.json");
  await writeFile(file, text);
  await expect(f.manager.mcpList()).rejects.toMatchObject({ code: "extension_invalid" });
  await expect(f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" })).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(file, "utf8")).toBe(text);
});
test("MCP reads a project file of exactly 1000000 bytes, refuses a larger one, and refuses a write past the limit", async () => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  const file = join(f.home, ".opencode", "opencode.json");
  const sized = (bytes: number) => `{"theme":"${"a".repeat(bytes - 12)}"}`;
  await writeFile(file, sized(1_000_000));
  expect(await f.manager.mcpList()).toMatchObject({ items: [], diagnostics: [] });
  await expect(f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" }))
    .rejects.toMatchObject({ code: "extension_invalid", message: expect.stringContaining("exceeds 1000000 bytes") });
  expect(await readFile(file, "utf8")).toBe(sized(1_000_000));
  await writeFile(file, sized(1_000_001));
  await expect(f.manager.mcpList()).rejects.toMatchObject({ code: "extension_invalid", message: expect.stringContaining("size limit") });
  await expect(f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" })).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(file, "utf8")).toBe(sized(1_000_001));
});
test.each(["opencode.json", "opencode.jsonc"])("MCP rejects workspace root %s without modifying either config", async (name) => {
  const f = await fixture();
  const rootConfig = join(f.home, name);
  const original = '{"mcp":{"existing":{"type":"remote","url":"https://example.test/mcp"}}}';
  const project = join(f.home, ".opencode");
  const projectConfig = join(project, "opencode.json");
  const input = { type: "remote" as const, url: "https://example.test/other" };
  await writeFile(rootConfig, original);
  await expect(f.manager.mcpList()).rejects.toMatchObject({ code: "extension_invalid", message: expect.stringContaining(name) });
  await expect(f.manager.mcpPut("new", input)).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readdir(f.home)).not.toContain(".opencode");
  await mkdir(project);
  await writeFile(projectConfig, original);
  await expect(f.manager.mcpRemove("existing")).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(rootConfig, "utf8")).toBe(original);
  expect(await readFile(projectConfig, "utf8")).toBe(original);
  await rm(rootConfig);
  expect((await f.manager.mcpList()).items.map((item) => item.name)).toEqual(["existing"]);
});

test("MCP rejects ambiguous keys and invalid UTF-8 without changing bytes, and safely preserves special keys", async () => {
  const f = await fixture();
  await mkdir(join(f.home, ".opencode"));
  const file = join(f.home, ".opencode", "opencode.json");
  for (const bytes of [Buffer.from('{"mcp":{},"mcp":{}}'), Buffer.concat([Buffer.from('{"theme":"'), Buffer.from([255]), Buffer.from('"}')])]) {
    await writeFile(file, bytes);
    await expect(f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" })).rejects.toMatchObject({ code: "extension_invalid" });
    expect(await readFile(file)).toEqual(bytes);
  }
  await writeFile(file, '{"__proto__":{"custom":true},"mcp":{}}');
  await f.manager.mcpPut("constructor", { type: "remote", url: "https://example.test/mcp" });
  expect((await f.manager.mcpList()).items.map((item) => item.name)).toEqual(["constructor"]);
  expect(JSON.parse(await readFile(file, "utf8"))).toHaveProperty("__proto__.custom", true);
});
test("concurrent MCP entries are not lost and replacing a linked configuration cannot expose or change its target", async () => {
  const f = await fixture();
  await Promise.all(["a", "b"].map((name) => f.manager.mcpPut(name, { type: "remote", url: `https://${name}.test/mcp` })));
  expect((await f.manager.mcpList()).items.map((item) => item.name)).toEqual(["a", "b"]);
  await rm(join(f.home, ".opencode", "opencode.json"));
  await writeFile(join(f.home, "outside"), "{}");
  await symlink(join(f.home, "outside"), join(f.home, ".opencode", "opencode.json"));
  await expect(f.manager.mcpPut("c", { type: "remote", url: "https://c.test/mcp" })).rejects.toMatchObject({ code: "extension_invalid" });
  expect(await readFile(join(f.home, "outside"), "utf8")).toBe("{}");
});
test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("read-only extensions keep reads and reject every write without changes", async () => {
  const f = await fixture();
  await f.put({ "SKILL.md": skillMarkdown("report") });
  await f.manager.mcpPut("remote", { type: "remote", url: "https://example.test/mcp" });
  const root = join(f.home, ".opencode");
  await chmod(root, 0o555);
  try {
    expect((await f.manager.get("report")).skill_md).toBe(skillMarkdown("report"));
    expect((await f.manager.mcpList()).items).toHaveLength(1);
    for (const write of [
      () => f.put({ "SKILL.md": skillMarkdown("report", "new") }), () => f.manager.remove("report"),
      () => f.manager.mcpPut("remote", { type: "remote", url: "https://new.test/mcp" }), () => f.manager.mcpRemove("remote"),
    ]) await expect(write()).rejects.toMatchObject({ code: "read_only" });
    expect(await readFile(join(f.path, "SKILL.md"), "utf8")).toBe(skillMarkdown("report"));
  } finally { await chmod(root, 0o755); }
});
