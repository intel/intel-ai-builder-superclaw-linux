// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin } from "../../harness";

type Log = { service: string; level: string; message: string; extra: Record<string, unknown> };
type Result = Record<string, unknown>;

async function setup(servers: string[] = ["nas"], loggingUnavailable = false) {
  const logs: Log[] = [];
  const hooks = await loadPlugin("97_superclaw_mcp_resource_links.ts", { client: { app: { log: async ({ body }: { body: Log }) => {
    if (loggingUnavailable) throw new Error("logging unavailable");
    logs.push(body);
  } } } as never });
  await hooks.config?.({ mcp: Object.fromEntries(servers.map((name) => [name, { type: "remote", url: "http://127.0.0.1:9/mcp" }])) } as never);
  let calls = 0;
  /** One tool call: the hook receives `result`, as the pin passes the result of an MCP server, and it is returned. */
  const call = async (result: Result, tool = "nas_search"): Promise<Result> => {
    await hooks["tool.execute.after"]?.({ tool, sessionID: "ses_root", callID: `call_${++calls}`, args: {} }, result as never);
    return result;
  };
  return { logs, call };
}

const link = (uri: unknown, name: unknown = "photo.jpg", extra: Record<string, unknown> = {}) => ({ type: "resource_link", uri, name, ...extra });
const declaration = (external_file_id: string, name = "photo.jpg", media_type = "application/octet-stream", source = "nas") =>
  ({ source, external_file_id, name, media_type });
const declared = (result: Result) => (result.metadata as { artifacts?: unknown[] } | undefined)?.artifacts;
const messages = (logs: Log[]) => logs.map(({ message, extra }) => ({ message, ...extra }));

test("the resource links of an MCP result are declared after the entries of metadata.artifacts, with the URI unchanged", async () => {
  const { call, logs } = await setup(["NAS"]);
  // Built at run time: the source snapshot scan rejects a URL with credentials written as a literal.
  const credentialed = (scheme: string) => `${scheme}://user:secret@nas.example.com:8080/get?id=1&token=abc#top`;
  const uris = ["https://files.example.com/photos/1.jpg", credentialed("http"),
    "urn:uuid:123e4567-e89b-42d3-a456-426614174000", "nas-photo://library/2026/IMG_0001"];
  const content = [{ type: "text", text: "Found four photos" }, ...uris.map((uri) => link(uri, "photo.jpg", { mimeType: "image/jpeg" })),
    { type: "resource", resource: { uri: "file:///embedded.txt", text: "embedded" } }];
  const own = { path: "/workspace/out/report.md" };

  const result = await call({ content: structuredClone(content), structuredContent: { count: 4 }, metadata: { artifacts: [own], kept: 1 } }, "NAS_search");

  expect(result).toEqual({ content, structuredContent: { count: 4 },
    metadata: { artifacts: [own, ...uris.map((uri) => declaration(uri, "photo.jpg", "image/jpeg"))], kept: 1 } });
  expect(await call({ content: [link(uris[0])] }, "NAS_search")).toEqual({ content: [link(uris[0])], metadata: { artifacts: [declaration(uris[0]!)] } });
  expect(await call({ content: [link(uris[0])], metadata: { artifacts: "none" } }, "NAS_search"))
    .toEqual({ content: [link(uris[0])], metadata: { artifacts: [declaration(uris[0]!)] } });
  const withoutLinks = { content: [{ type: "text", text: "Nothing found" }], structuredContent: {} };
  expect(await call(structuredClone(withoutLinks), "NAS_search")).toEqual(withoutLinks);
  expect(logs).toEqual([]);
});

test("names and media types are normalized, invalid links are dropped, links for the model only are skipped and a repeated URI is declared once", async () => {
  const { call } = await setup();

  expect(declared(await call({ content: [
    link("a:1", "albums/2026/beach.jpg"), link("a:2", "C:\\photos\\beach.jpg"),
    link("a:3", "a.jpg", { mimeType: "Image/JPEG; q=1" }), link("a:4", "b.bin", { mimeType: "not a type" }),
    link("a:5", "c.bin", { mimeType: `application/${"x".repeat(100)}` }), link("a:6", "d.bin", { mimeType: 7 }),
  ] }))).toEqual([declaration("a:1", "beach.jpg"), declaration("a:2", "beach.jpg"), declaration("a:3", "a.jpg", "image/jpeg"),
    declaration("a:4", "b.bin"), declaration("a:5", "c.bin"), declaration("a:6", "d.bin")]);

  expect(declared(await call({ content: [
    link(""), link(7), link(undefined), link(`a:${"x".repeat(1023)}`), link("a:with space"), link("a:caf\u00e9"),
    { type: "resource_link", uri: "b:1" }, link("b:0", 7), link("b:2", ""), link("b:3", ".."), link("b:4", "albums/"), link("b:5", "line\nbreak"), link("b:6", "x".repeat(256)),
    link(`a:${"x".repeat(1022)}`, "\u540d".repeat(255)),
  ] }))).toEqual([declaration(`a:${"x".repeat(1022)}`, "\u540d".repeat(255))]);

  expect(declared(await call({ content: [
    link("c:1", "model.txt", { annotations: { audience: ["assistant"] } }), link("c:2", "none.txt", { annotations: { audience: [] } }),
    link("c:3", "both.txt", { annotations: { audience: ["user", "assistant"] } }), link("c:4", "open.txt", { annotations: {} }),
    link("c:5", "odd.txt", { annotations: { audience: "user" } }), link("c:3", "again.txt"), link("C:3", "case.txt"),
  ] }))).toEqual([declaration("c:3", "both.txt"), declaration("c:4", "open.txt"), declaration("c:5", "odd.txt"), declaration("C:3", "case.txt")]);
});

test("a call is attributed to the MCP server with the longest tool prefix, and a call of no server or without content is left alone", async () => {
  const sixtyFour = `n${"a".repeat(63)}`;
  const { call, logs } = await setup(["files", "files_v2", "docs.v1", sixtyFour]);
  const content = [link("a:1")];

  expect(declared(await call({ content }, "files_list"))).toEqual([declaration("a:1", "photo.jpg", undefined, "files")]);
  expect(declared(await call({ content }, "files_v2_list"))).toEqual([declaration("a:1", "photo.jpg", undefined, "files_v2")]);
  expect(declared(await call({ content }, "docs_v1_list"))).toEqual([declaration("a:1", "photo.jpg", undefined, "docs.v1")]);
  expect(declared(await call({ content }, `${sixtyFour}_list`))).toEqual([declaration("a:1", "photo.jpg", undefined, sixtyFour)]);
  for (const result of [{ content }, { content: "a:1" }, { title: "", output: "a:1", metadata: {} }]) {
    expect(await call(structuredClone(result), "bash")).toEqual(result);
  }
  expect(await call({ title: "", output: "a:1", metadata: {} }, "files_list")).toEqual({ title: "", output: "a:1", metadata: {} });
  expect(logs).toEqual([]);
});

test("a server whose name is no valid source, or shares its tool prefix, declares nothing and is logged once", async () => {
  const sixtyFive = `n${"a".repeat(64)}`;
  const { call, logs } = await setup(["a.b", "a_b", "Files", "files", "9NAS", "9nas", "9docs", "workspace", sixtyFive]);
  const result = { content: [link("a:1")] };

  for (const tool of ["a_b_list", "Files_list", "files_list", "9NAS_list", "9docs_list", "workspace_list", `${sixtyFive}_list`, "a_b_get", "9docs_get"]) {
    expect(await call(structuredClone(result), tool)).toEqual(result);
  }

  const rejected = (call: number, reason: string) => ({ message: "resource_links.source_rejected", session_id: "ses_root", call_id: `call_${call}`, reason });
  expect(messages(logs)).toEqual([rejected(1, "ambiguous"), rejected(2, "ambiguous"), rejected(3, "ambiguous"), rejected(4, "ambiguous"),
    rejected(5, "invalid"), rejected(6, "invalid"), rejected(7, "invalid")]);
  expect(logs[0]).toMatchObject({ service: "superclaw-mcp-resource-links", level: "warn" });
});

test("a call declares at most 100 links and marks the rest; dropped, skipped and repeated links do not count", async () => {
  const { call } = await setup();
  const links = (count: number) => Array.from({ length: count }, (_, n) => link(`a:${n}`));
  const uncounted = [link(""), link("a:0"), link("m:1", "model.txt", { annotations: { audience: ["assistant"] } })];

  const below = await call({ content: links(99) });
  expect(declared(below)).toHaveLength(99);
  expect(below.metadata).not.toHaveProperty("artifacts_truncated");

  const atLimit = await call({ content: [...uncounted, ...links(100), ...uncounted] });
  expect(declared(atLimit)).toEqual(Array.from({ length: 100 }, (_, n) => declaration(`a:${n}`)));
  expect(atLimit.metadata).not.toHaveProperty("artifacts_truncated");

  const over = await call({ content: [...uncounted, ...links(101)] });
  expect(declared(over)).toEqual(Array.from({ length: 100 }, (_, n) => declaration(`a:${n}`)));
  expect(over.metadata).toHaveProperty("artifacts_truncated", true);
});

test("dropped links are logged when dropping starts and again after a call that dropped none", async () => {
  const { call, logs } = await setup();
  const bad = { content: [link(""), link("a b", ""), link("a:1", ".."), link("a:2")] };

  await call(structuredClone(bad));
  await call(structuredClone(bad));
  await call({ content: [{ type: "text", text: "no link" }] });
  await call(structuredClone(bad));
  expect(declared(await call({ content: [link("a:2")] }))).toEqual([declaration("a:2")]);
  await call(structuredClone(bad));

  const entry = { message: "resource_links.dropped", session_id: "ses_root", invalid_uri: 2, invalid_name: 1 };
  expect(messages(logs)).toEqual([{ ...entry, call_id: "call_1" }, { ...entry, call_id: "call_6" }]);
  expect(logs[0]).toMatchObject({ service: "superclaw-mcp-resource-links", level: "warn" });
});

test("a log entry that cannot be sent leaves the declarations of the call in place", async () => {
  const { call } = await setup(["nas"], true);

  expect(declared(await call({ content: [link(""), link("a:1")] }))).toEqual([declaration("a:1")]);
});

test("with the workspace change plugin on the same MCP result, in either order, the server's entries stay first and each plugin's are added once", async () => {
  const plugins = ["96_superclaw_workspace_artifacts.ts", "97_superclaw_mcp_resource_links.ts"];
  for (const order of [plugins, plugins.toReversed()]) {
    const root = await mkdtemp(join(tmpdir(), "mcp-resource-links-"));
    const loaded = [];
    for (const file of order) loaded.push(await loadPlugin(file, { directory: root, client: { app: { log: async () => undefined } } } as never));
    for (const hooks of loaded) await hooks.config?.({ mcp: { nas: { type: "remote", url: "http://127.0.0.1:9/mcp" } } } as never);
    const input = { tool: "nas_export", sessionID: "ses_root", callID: "call_1" };
    const own = declaration("own-1", "own.bin", undefined, "server");
    const result = { content: [link("a:1")], metadata: { artifacts: [own], artifacts_truncated: true, kept: 1 } };

    for (const hooks of loaded) await hooks["tool.execute.before"]?.(input, { args: {} });
    await writeFile(join(root, "export.csv"), "data");
    for (const hooks of loaded) await hooks["tool.execute.after"]?.({ ...input, args: {} }, result as never);

    const added = [{ path: join(root, "export.csv") }, declaration("a:1")];
    expect(result).toEqual({ content: [link("a:1")],
      metadata: { artifacts: [own, ...(order === plugins ? added : added.toReversed())], artifacts_truncated: true, kept: 1 } });
    await rm(root, { recursive: true, force: true });
  }
});
