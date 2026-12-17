// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { AdapterEvent } from "../../types";
import { Execution } from "./execution";
import { locateCitations, observedPaths, producedArtifacts, webSources } from "./references";
import { References } from "./refs";

const done = (tool: string, metadata: Record<string, unknown>, input: Record<string, unknown> = {}) =>
  ({ type: "tool", tool, state: { status: "completed", input, output: "ok", metadata } });
const externalDeclaration = (id = "ABCDEF00-0000-0000-0000-000000000000", name = "clip.mp4", source = "vlog") =>
  ({ source, external_file_id: id, name, media_type: "video/mp4" });
const extracted = ({ source, external_file_id, name, media_type }: ReturnType<typeof externalDeclaration>) =>
  ({ source, externalFileId: external_file_id, name, mediaType: media_type });

const producedPaths = (part: Parameters<typeof producedArtifacts>[0], workspace: string) => producedArtifacts(part, workspace).paths;

test("one declaration array carries both kinds: path entries are workspace files, the first 200 entries are read", () => {
  const first = externalDeclaration();
  const last = externalDeclaration("videos/2026/Clip.MP4", "🎥".repeat(255), "s3_media");
  const { source: _source, ...unsourced } = first;
  const rejected = [null, [first], unsourced, { name: first.name, media_type: first.media_type, source: first.source },
    { ...first, extra: true }, { ...first, source: "workspace" }, { ...first, source: "Vlog" },
    externalDeclaration("has space"), externalDeclaration("x".repeat(1025)), { ...first, media_type: "Video/mp4" },
    { ...first, media_type: "video/mp4;param=1" }, ...[" ", ".", "..", "a/b", "a\\b", "a\u007f", "a\u0000", "🎥".repeat(256)]
      .map((name) => ({ ...first, name }))];
  const lowerCase = externalDeclaration(first.external_file_id.toLowerCase());
  const otherSource = externalDeclaration(first.external_file_id, "clip.mp4", "files");
  // An entry with a string path is a workspace file whatever else it carries, and never an external record.
  const both = { ...externalDeclaration("both-forms"), path: "/workspace/clip.mp4" };
  const read = [...rejected, both, { ...first, path: "" }, first, { ...first, name: "duplicate.mp4" }, lowerCase, otherSource];
  const entries = [...read, ...Array(199 - read.length).fill(null), last];
  const expected = { paths: ["clip.mp4"], external: [first, lowerCase, otherSource, last].map(extracted) };
  expect(producedArtifacts(done("render", { artifacts: entries }), "/workspace")).toEqual({ ...expected, truncated: false });
  expect(producedArtifacts(done("render", { artifacts: [...entries, externalDeclaration("beyond-the-first-200"), { path: "/workspace/late.md" }] }), "/workspace"))
    .toEqual({ ...expected, truncated: true });
  const none = { paths: [], external: [], truncated: false };
  expect(producedArtifacts(done("render", { artifacts: first }), "/workspace")).toEqual(none);
  expect(producedArtifacts(done("render", { external_artifacts: [first] }), "/workspace")).toEqual(none);
  expect(producedArtifacts({ type: "tool", tool: "render", state: { status: "error", metadata: { artifacts: [first, both] } } }, "/workspace")).toEqual(none);
});

test("produced paths are the path entries of metadata.artifacts whatever the tool, inside the workspace only", () => {
  const declared = (...paths: string[]) => ({ artifacts: paths.map((path) => ({ path })) });
  for (const tool of ["bash", "write", "edit", "apply_patch", "task", "files_export"]) {
    expect(producedPaths(done(tool, declared("/workspace/out/a.md", "/workspace/r.docx", "/workspace/r.docx")), "/workspace")).toEqual(["out/a.md", "r.docx"]);
  }
  // The fields the native file tools report about themselves are not read.
  expect(producedPaths(done("write", { filepath: "/workspace/out/a.md" }), "/workspace")).toEqual([]);
  expect(producedPaths(done("edit", { filediff: { file: "/workspace/b.txt" } }), "/workspace")).toEqual([]);
  expect(producedPaths(done("apply_patch", { files: [{ type: "add", filePath: "/workspace/c.ts" }] }), "/workspace")).toEqual([]);
  expect(producedPaths(done("bash", declared("/tmp/x.md", "/workspace", "relative.md", "/workspace/../etc/passwd")), "/workspace")).toEqual([]);
  expect(producedPaths(done("bash", declared(...["report\nprivate.txt", "report\u007fprivate.txt", "back\\slash.txt", "x".repeat(4097), "报告 with spaces.txt"]
    .map((path) => `/workspace/${path}`))), "/workspace")).toEqual(["报告 with spaces.txt"]);
  expect(producedPaths({ type: "tool", tool: "bash", state: { status: "error", metadata: declared("/workspace/a.md") } }, "/workspace")).toEqual([]);
});

test("a declaration marked incomplete is truncated; any other value of the mark is ignored", () => {
  const artifacts = [{ path: "/workspace/a.md" }];
  expect(producedArtifacts(done("bash", { artifacts, artifacts_truncated: true }), "/workspace")).toEqual({ paths: ["a.md"], external: [], truncated: true });
  expect(producedArtifacts(done("bash", { artifacts_truncated: true }), "/workspace")).toEqual({ paths: [], external: [], truncated: true });
  for (const mark of [false, "true", 1, null, {}]) {
    expect(producedArtifacts(done("bash", { artifacts, artifacts_truncated: mark }), "/workspace").truncated).toBe(false);
  }
  expect(producedArtifacts({ type: "tool", tool: "bash", state: { status: "error", metadata: { artifacts_truncated: true } } }, "/workspace").truncated).toBe(false);
});

test("web sources are search pages with their titles and fetched URLs, never images or URLs with credentials", () => {
  const credentialUrl = Object.assign(new URL("https://b.example/"), { username: "u", password: "p" });
  expect([...webSources(done("sc_search_web", { sources: ["https://a.example/1", credentialUrl.href, "ftp://c.example/"],
    source_pages: [{ url: "https://a.example/1", title: "A" }], images: [{ url: "https://img.example/1.png" }] }))])
    .toEqual([{ url: "https://a.example/1", title: "A" }]);
  expect([...webSources(done("webfetch", {}, { url: "https://d.example/page" }))]).toEqual([{ url: "https://d.example/page", title: null }]);
  expect([...webSources(done("bash", { sources: ["https://a.example/1"] }))]).toEqual([]);
});

const located = (text: string, artifacts: string[], observed: string[] = [], limit = 64) =>
  locateCitations(text, artifacts, observed, limit).map((item) => [item.text, item.target.kind, item.target.path]);

test("web URLs and numbered markers never become text-range citations", () => {
  const text = "Sunny [1], humid [2].\n\nreference:\n[1] https://www.Example.com/weather/\n[2] https://other.example/x";
  expect(located(text, [])).toEqual([]);
  expect(located("详见https://example.com/page。 https://en.wikipedia.org/wiki/Foo_(bar)", [])).toEqual([]);
});

test("artifact paths, relative paths and unique file names are cited within path boundaries, outside code blocks", () => {
  const artifacts = ["out/report.md", "a/notes.txt", "b/notes.txt"];
  expect(located("Saved /workspace/out/report.md and out/report.md; see report.md, notes.txt, xout/report.md, report.md.bak",
    artifacts)).toEqual([["/workspace/out/report.md", "artifact", "out/report.md"], ["out/report.md", "artifact", "out/report.md"],
    ["report.md", "artifact", "out/report.md"]]);
  expect(located("已保存到report.md。", artifacts)).toEqual([["report.md", "artifact", "out/report.md"]]);
  expect(located("```\n/workspace/out/report.md\n```", artifacts)).toEqual([]);
});

test("full workspace paths in the reply become file citations, as an artifact when the turn produced them", () => {
  expect(located("找到了 `/workspace/photos/IMG 1.jpg` 和 /workspace/docs/a.pdf。另见 **/workspace/out/r.md**", ["out/r.md"]))
    .toEqual([["/workspace/photos/IMG 1.jpg", "file", "photos/IMG 1.jpg"], ["/workspace/docs/a.pdf", "file", "docs/a.pdf"],
      ["/workspace/out/r.md", "artifact", "out/r.md"]]);
  expect(located("/workspace/a/../b, x/workspace/c.txt, /workspace/, `/workspace/d.txt` in ```\n/workspace/e.txt\n```", []))
    .toEqual([["/workspace/d.txt", "file", "d.txt"]]);
});

test("files read or listed this turn can be cited by relative path or unique name", () => {
  expect(observedPaths(done("glob", {}), "/workspace")).toEqual([]);
  const listed = { type: "tool", tool: "glob", state: { status: "completed", input: { pattern: "**/*.jpg" },
    output: "/workspace/IMG_1.jpg\n/workspace/trip/IMG_2.jpg\n/workspace/IMG_1.jpg\n/tmp/other.jpg\nrelative.jpg", metadata: { count: 5, truncated: false } } };
  expect(observedPaths(listed, "/workspace")).toEqual(["IMG_1.jpg", "trip/IMG_2.jpg"]);
  expect(observedPaths(done("read", {}, { filePath: "/workspace/notes.md" }), "/workspace")).toEqual(["notes.md"]);
  expect(observedPaths(done("read", {}, { filePath: "trip/IMG_2.jpg" }), "/workspace")).toEqual(["trip/IMG_2.jpg"]);
  expect(observedPaths(done("read", {}, { filePath: "../other.jpg" }), "/workspace")).toEqual([]);
  expect(located("照片 IMG_2.jpg 和 trip/IMG_2.jpg", [], ["IMG_1.jpg", "trip/IMG_2.jpg"]))
    .toEqual([["IMG_2.jpg", "file", "trip/IMG_2.jpg"], ["trip/IMG_2.jpg", "file", "trip/IMG_2.jpg"]]);
});

test("a file name several files share is the file in the directory the text named last before it", () => {
  const files = ["images/a.jpg", "images/watermarked/a.jpg", "images/b.jpg", "my/a.jpg", "my dir/a.jpg"];
  const targets = (text: string, artifacts: string[] = [], observed = files) => located(text, artifacts, observed).filter(([name]) => name === "a.jpg");
  // The layout of a grouped listing: a directory heading, then bare names.
  expect(targets("**/workspace/images/**(2 张)\n- a.jpg\n- b.jpg\n\n**/workspace/images/watermarked/**\n- a.jpg"))
    .toEqual([["a.jpg", "file", "images/a.jpg"], ["a.jpg", "file", "images/watermarked/a.jpg"]]);
  // A relative directory counts when written as a path or in backticks, never as an ordinary word.
  expect(targets("images/ 下有 a.jpg，`images/watermarked` 下也有 a.jpg；`my dir` 里是 a.jpg"))
    .toEqual([["a.jpg", "file", "images/a.jpg"], ["a.jpg", "file", "images/watermarked/a.jpg"], ["a.jpg", "file", "my dir/a.jpg"]]);
  expect(targets("The images: a.jpg")).toEqual([]);
  // Of two nested names that both end at the same place, the longer one was written.
  expect(targets("In `/workspace/my dir/`: a.jpg")).toEqual([["a.jpg", "file", "my dir/a.jpg"]]);
  // Of two nested relative names that both start at the same place, the longer one was written, in any file order.
  for (const nested of [["reports/my dir/a.jpg", "reports/my/a.jpg"], ["reports/my/a.jpg", "reports/my dir/a.jpg"]]) {
    expect(targets("`reports/my dir`\na.jpg", [], nested)).toEqual([["a.jpg", "file", "reports/my dir/a.jpg"]]);
  }
  // No guess: the directory comes after the name, another path was named in between, or the directory only starts alike.
  expect(targets("a.jpg (in /workspace/images/)")).toEqual([]);
  expect(targets("/workspace/images/ and then /workspace/docs/: a.jpg")).toEqual([]);
  expect(targets("/workspace/images/b.jpg and a.jpg")).toEqual([]);
  expect(targets("/workspace/images-old/ a.jpg, /workspace/images.bak/ a.jpg, /workspace/images/other/ a.jpg")).toEqual([]);
  expect(targets("```\n/workspace/images/\na.jpg\n```")).toEqual([]);
  // A file at the workspace root is what the bare name means until a directory is named, and again when the root is.
  expect(targets("a.jpg, in /workspace/images/ a.jpg, in /workspace a.jpg, in /workspace/docs/ a.jpg", [], [...files, "a.jpg"]))
    .toEqual([["a.jpg", "file", "a.jpg"], ["a.jpg", "file", "images/a.jpg"], ["a.jpg", "file", "a.jpg"], ["a.jpg", "file", "a.jpg"]]);
  // Artifacts follow the same rule.
  expect(targets("/workspace/images/watermarked/: a.jpg", ["images/a.jpg", "images/watermarked/a.jpg"], []))
    .toEqual([["a.jpg", "artifact", "images/watermarked/a.jpg"]]);
});

test("citations do not overlap and stop at the limit", () => {
  expect(locateCitations("/workspace/a.md a.md a.md", ["a.md"], [], 2)).toHaveLength(2);
});

test.each(["报告/workspace/out/report.md已生成", "/workspace/out/report.md:12", "/workspace/out/report.md,then continue"])(
  "known file paths win over an inferred longer path: %s", (text) => {
    expect(located(text, ["out/report.md"]))
      .toEqual([["/workspace/out/report.md", "artifact", "out/report.md"]]);
    expect(located(text, [], ["out/report.md"]))
      .toEqual([["/workspace/out/report.md", "file", "out/report.md"]]);
  });

test("extensionless names require backticks or an explicit path, including files in the workspace root", () => {
  for (const path of ["out/data", "data"]) {
    expect(located("I updated the data and the data is ok.", [path])).toEqual([]);
    expect(located("Read `data`.", [path])).toEqual([["data", "artifact", path]]);
    expect(located(`Read /workspace/${path}.`, [path])).toEqual([[`/workspace/${path}`, "artifact", path]]);
  }
  expect(located("data and out/data", [], ["out/data"])).toEqual([["out/data", "file", "out/data"]]);
  expect(located("`/workspace/out/report.md中文版`", ["out/report.md"]))
    .toEqual([["/workspace/out/report.md中文版", "file", "out/report.md中文版"]]);
});

test("only structured source pages supply source candidates, with exact URLs and titles", () => {
  const url = "https://example.com/Case_(x)?q=Keep#section";
  const credentialUrl = Object.assign(new URL("https://example.com"), { username: "u", password: "p" });
  expect([...webSources(done("sc_search_web", { sources: ["https://unlisted.example"], source_pages: [
    { url, title: "First" }, { url, title: "Second" }, { url: "javascript:alert(1)" }, { url: credentialUrl.href },
    { url: "https://example.com/case_(x)?q=Keep#section", title: null },
  ] }))]).toEqual([{ url, title: "First" }, { url, title: "Second" }, { url: "https://example.com/case_(x)?q=Keep#section", title: null }]);
  expect([...webSources(done("sc_search_web", { sources: [url] }))]).toEqual([]);
});

test("source schemes are normalized without changing the URL path or title", () => {
  expect([...webSources(done("sc_search_web", { sources: ["HTTPS://Example.com/Case"],
    source_pages: [{ url: "HTTPS://Example.com/Case", title: "Case" }] }))])
    .toEqual([{ url: "https://Example.com/Case", title: "Case" }]);
  expect([...webSources(done("webfetch", {}, { url: "HTTP://Example.com/Case" }))])
    .toEqual([{ url: "http://Example.com/Case", title: null }]);
});

test("an execution emits produced artifacts after their tool completes and citations after a root text completes", async () => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  await execution.ingest({ info: { id: "msg_input", sessionID: "ses_root", role: "user", time: { created: 1 } }, parts: [] });
  await execution.ingest({ info: { id: "msg_final", sessionID: "ses_root", role: "assistant", parentID: "msg_input", time: { created: 2 } }, parts: [
    { id: "prt_tool", sessionID: "ses_root", messageID: "msg_final", type: "tool", callID: "call_w", tool: "bash",
      state: { status: "completed", input: {}, output: "ok", metadata: { artifacts: [{ path: "/workspace/out/report.md" }] } } },
    { id: "prt_text", sessionID: "ses_root", messageID: "msg_final", type: "text", text: "Saved out/report.md", time: { end: 3 } },
  ] });
  await execution.delivered(new AbortController().signal);
  const types = events.map((event) => event.type);
  expect(types.indexOf("artifact.produced")).toBeGreaterThan(types.indexOf("tool.call.completed"));
  expect(events.find((event) => event.type === "artifact.produced")).toMatchObject({ path: "out/report.md" });
  expect(types.indexOf("assistant.text.citations")).toBe(types.indexOf("assistant.text.completed") + 1);
  expect(events.find((event) => event.type === "assistant.text.citations")).toMatchObject({
    citations: [{ start: 6, end: 19, text: "out/report.md", target: { kind: "artifact", path: "out/report.md" } }] });
  execution.close();
});

test("only successful tools emit external artifacts after workspace artifacts without adding citations", async () => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const from = { sessionID: "root", messageID: "reply" };
  const declaration = externalDeclaration();
  const legacyId = "00000000-0000-0000-0000-000000000001";
  const outputOnlyId = "00000000-0000-0000-0000-000000000002";
  const failed = done("render", { artifacts: [declaration] });
  const successful = done("render", { artifacts: [declaration, { path: "/workspace/out/report.md", external_file_id: legacyId }] });
  try {
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      ...["pending", "running", "error"].map((status) =>
        ({ ...from, id: status, callID: status, ...failed, state: { ...failed.state, status, error: "failed" } })),
      { ...from, id: "output-only", callID: "output-only", ...done("render", {}),
        state: { status: "completed", input: {}, output: JSON.stringify(externalDeclaration(outputOnlyId)) } },
      { ...from, id: "render", callID: "render", ...successful },
      { ...from, id: "render-again", callID: "render-again", ...done("render", { artifacts: [declaration] }) },
      { ...from, id: "text", type: "text", text: `Saved report.md and ${declaration.name} (${declaration.external_file_id})`, time: { end: 2 } },
    ] });
    await execution.part({ ...from, id: "render", callID: "render", ...successful });
    await execution.delivered(new AbortController().signal);
    const resources = events.filter((event) => event.type === "tool.call.completed" || event.type === "artifact.produced" ||
      event.type === "artifact.external.produced");
    expect(resources.map(({ type }) => type)).toEqual([
      "tool.call.completed", "tool.call.completed", "tool.call.completed", "artifact.produced", "artifact.external.produced",
      "tool.call.completed", "artifact.external.produced",
    ]);
    expect(resources[3]).toMatchObject({ path: "out/report.md" });
    expect(resources.filter((event) => event.type === "artifact.external.produced")).toEqual(["render", "render-again"].map((callID) => ({
      type: "artifact.external.produced", agentRef: refs.agent("root"), callRef: refs.call("root", `reply:${callID}`),
      ...extracted(declaration),
    })));
    expect(events.filter((event) => event.type === "assistant.text.citations").flatMap((event) => event.citations)).toEqual([
      { start: 6, end: 15, text: "report.md", target: { kind: "artifact", path: "out/report.md" } },
    ]);
  } finally { execution.close(); }
});

test("a call that declares more than 200 entries, or marks its declaration incomplete, gets one truncation event after its artifacts; exactly 200 gets none", async () => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const from = { sessionID: "root", messageID: "reply" };
  const declared = Array.from({ length: 200 }, (_, n) => externalDeclaration(`file-${n}`));
  try {
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      { ...from, id: "exact", callID: "exact", ...done("render", { artifacts: declared }) },
    ] });
    await execution.delivered(new AbortController().signal);
    await execution.part({ ...from, id: "over", callID: "over", ...done("render", { artifacts: [...declared, { path: "/workspace/appended.md" }] }) });
    await execution.delivered(new AbortController().signal);
    expect(events.filter((event) => event.type === "artifact.produced")).toEqual([]);
    expect(events.filter((event) => event.type === "artifact.external.produced")).toHaveLength(400);
    expect(events.at(-1)?.type).toBe("artifact.truncated");
    // A tool that declares fewer files than changed marks its own declaration.
    const marked = { ...from, id: "marked", callID: "marked", ...done("bash", { artifacts: [{ path: "/workspace/first.md" }], artifacts_truncated: true }) };
    await execution.part(marked);
    await execution.part(marked);
    await execution.delivered(new AbortController().signal);
    expect(events.filter((event) => event.type.startsWith("artifact.")).slice(-2).map((event) => event.type)).toEqual(["artifact.produced", "artifact.truncated"]);
    expect(events.filter((event) => event.type === "artifact.truncated"))
      .toEqual(["over", "marked"].map((call) => ({ type: "artifact.truncated", agentRef: refs.agent("root"), callRef: refs.call("root", `reply:${call}`) })));
  } finally { execution.close(); }
});

test("external delivery saturation preserves the workspace queue and mandatory delivery", async () => {
  const events: AdapterEvent[] = [];
  const gate = Promise.withResolvers<void>();
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, async (event) => { await gate.promise; events.push(event); }, (value) => value, "/workspace");
  const from = { sessionID: "root", messageID: "reply" };
  const first = externalDeclaration();
  const second = externalDeclaration("00000000-0000-0000-0000-000000000001");
  try {
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      ...Array.from({ length: 5 }, (_, call) => ({ ...from, id: `render-${call}`, callID: `render-${call}`, ...done("render", {
        artifacts: Array.from({ length: 64 }, (_, n) => externalDeclaration(`file-${call}-${n}`)),
      }) })),
      { ...from, id: "export", callID: "export", ...done("export", {
        artifacts: [first, ...Array.from({ length: 199 }, (_, n) => ({ path: `/workspace/${n}.txt` }))],
      }) },
      { ...from, id: "text", type: "text", text: "Done", time: { end: 2 } },
    ] });
    gate.resolve();
    await execution.delivered(new AbortController().signal);
    expect(events.filter((event) => event.type === "artifact.produced")).toHaveLength(199);
    const external = events.flatMap((event) => event.type === "artifact.external.produced" ? [event.externalFileId] : []);
    expect(external).toEqual(Array.from({ length: 256 }, (_, n) => `file-${Math.floor(n / 64)}-${n % 64}`));
    expect(events.at(-1)).toMatchObject({ type: "assistant.text.completed", text: "Done" });
    await execution.part({ ...from, id: "later", callID: "later", ...done("render", { artifacts: [second] }) });
    await execution.delivered(new AbortController().signal);
    expect(events.at(-1)).toMatchObject({ type: "artifact.external.produced", externalFileId: second.external_file_id });
    expect(execution.sinkError).toBeNull();
  } finally { gate.resolve(); execution.close(); }
});

test.each([[0, 0], [255, 0], [256, 0], [257, 0], [4200, 0], [64, 4070]])("a blocked sink preserves the reply with %i artifact candidates and %i mandatory events", async (count, mandatory) => {
  const events: AdapterEvent[] = [];
  const gate = Promise.withResolvers<void>();
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, async (event) => { await gate.promise; events.push(event); }, (value) => value, "/workspace");
  const calls = Math.max(1, Math.ceil(count / 200));
  try {
    for (let n = 0; n < mandatory; n++) await execution.event({ type: "permission.asked", properties: { id: `permission-${n}`, sessionID: "root", permission: "bash" } });
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      // One call declares at most 200 files, so the candidates are spread over calls.
      ...Array.from({ length: calls }, (_, call) => ({ id: `call-${call}`, sessionID: "root", messageID: "reply", callID: `call-${call}`, ...done("bash", {
        artifacts: Array.from({ length: Math.min(200, count - call * 200) }, (_, n) => ({ path: `/workspace/${call}-${n}.txt` })),
      }) })),
      { id: "text", sessionID: "root", messageID: "reply", type: "text", text: "Done", time: { end: 2 } },
    ] });
    gate.resolve();
    await execution.delivered(new AbortController().signal);
    expect(execution.sinkError).toBeNull();
    expect(events.filter((event) => !["artifact.produced", "assistant.text.citations"].includes(event.type)).map((event) => event.type))
      .toEqual([...Array(mandatory).fill("approval.requested"), "usage.correlations", "usage.correlations",
        ...Array.from({ length: calls }, () => ["trace.part", "tool.call.started", "tool.call.completed"]).flat(), "trace.part",
        "assistant.text.delta", "assistant.text.completed"]);
    expect(events.filter((event) => event.type === "artifact.produced")).toHaveLength(Math.min(count, 256));
  } finally { gate.resolve(); execution.close(); }
});

test("artifact citation hints are bounded while full workspace paths remain available", async () => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  try {
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      { id: "patch", sessionID: "root", messageID: "reply", callID: "patch", ...done("bash", {
        artifacts: Array.from({ length: 101 }, (_, n) => ({ path: `/workspace/${n}.txt` })),
      }) },
      { id: "text", sessionID: "root", messageID: "reply", type: "text", text: "0.txt 100.txt /workspace/100.txt", time: { end: 2 } },
    ] });
    await execution.delivered(new AbortController().signal);
    expect(events.find((event) => event.type === "assistant.text.citations")).toMatchObject({ citations: [
      { text: "0.txt", target: { kind: "artifact", path: "0.txt" } },
      { text: "/workspace/100.txt", target: { kind: "file", path: "100.txt" } },
    ] });
  } finally { execution.close(); }
});

test("a reply text cites up to 100 files, as many as a turn can publish, and drops the rest", async () => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  try {
    const paths = Array.from({ length: 101 }, (_, n) => `/workspace/${n + 1}.txt`);
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      { id: "text", sessionID: "root", messageID: "reply", type: "text", text: paths.join(" "), time: { end: 2 } },
    ] });
    await execution.delivered(new AbortController().signal);
    const cited = events.flatMap((event) => event.type === "assistant.text.citations" ? event.citations.map((citation) => citation.text) : []);
    expect(cited).toEqual(paths.slice(0, 100));
  } finally { execution.close(); }
});

test("supplementary delivery drops excess bytes and recovers after the sink drains", async () => {
  const events: AdapterEvent[] = [];
  const gate = Promise.withResolvers<void>();
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, async (event) => { await gate.promise; events.push(event); }, (value) => value, "/workspace");
  const from = { sessionID: "root", messageID: "reply" };
  try {
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      { ...from, id: "patch", callID: "patch", ...done("bash", {
        artifacts: Array.from({ length: 128 }, (_, n) => ({ path: `/workspace/${n}/${"文".repeat(4000)}.txt` })),
      }) },
      { ...from, id: "text", type: "text", text: "Done", time: { end: 2 } },
    ] });
    gate.resolve();
    await execution.delivered(new AbortController().signal);
    const artifacts = events.filter((event) => event.type === "artifact.produced");
    expect(artifacts.length).toBeGreaterThan(0);
    expect(artifacts.length).toBeLessThan(128);
    expect(artifacts.reduce((bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)), 0)).toBeLessThanOrEqual(1024 * 1024);
    await execution.part({ ...from, id: "write", callID: "write", ...done("write", { artifacts: [{ path: "/workspace/later.txt" }] }) });
    await execution.delivered(new AbortController().signal);
    expect(events.at(-1)).toMatchObject({ type: "artifact.produced", path: "later.txt" });
    expect(events.some((event) => event.type === "assistant.text.completed" && event.text === "Done")).toBe(true);
    expect(execution.sinkError).toBeNull();
  } finally { gate.resolve(); execution.close(); }
});

test.each(["artifact.produced", "artifact.external.produced", "assistant.text.citations", "assistant.sources"])("a sink rejection of %s does not interrupt mandatory delivery", async (rejected) => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("root", "input", refs, (event) => {
    events.push(event);
    if (event.type === rejected) throw new Error("sink rejected supplementary data");
  }, (value) => value, "/workspace");
  const from = { sessionID: "root", messageID: "reply" };
  try {
    await execution.ingest({ info: { id: "reply", sessionID: "root", role: "assistant", parentID: "input", time: { created: 1 } }, parts: [
      { ...from, id: "write", callID: "write", ...done("write", { artifacts: [{ path: "/workspace/report.md" }, externalDeclaration()] }) },
      { ...from, id: "search", callID: "search", ...done("webfetch", {}, { url: "https://example.com" }) },
      { ...from, id: "text", type: "text", text: "Saved report.md", time: { end: 2 } },
      { ...from, id: "final", type: "text", text: "Done", time: { end: 3 } },
    ] });
    await execution.delivered(new AbortController().signal);
    expect(events.some((event) => event.type === rejected)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "assistant.text.completed", text: "Done" });
    expect(execution.sinkError).toBeNull();
  } finally { execution.close(); }
});

test("a root reply carries child search sources without markers; child and compaction text emit no references", async () => {
  const events: AdapterEvent[] = [];
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const execution = new Execution("ses_root", "msg_input", refs, (event) => { events.push(event); }, (value) => value, "/workspace");
  const url = "https://example.com/page";
  try {
    await execution.register("ses_child", "ses_root", "task", false, refs.message("ses_root", "msg_task"));
    await execution.event({ type: "message.updated", properties: { info: { id: "msg_child_input", sessionID: "ses_child", role: "user", time: { created: 1 } } } });
    await execution.ingest({ info: { id: "msg_child", sessionID: "ses_child", role: "assistant", parentID: "msg_child_input", time: { created: 2 } }, parts: [
      { id: "prt_search", sessionID: "ses_child", messageID: "msg_child", callID: "search", ...done("sc_search_web",
        { sources: [url], source_pages: [{ url, title: "Page" }] }) },
      { id: "prt_child", sessionID: "ses_child", messageID: "msg_child", type: "text", text: url, time: { end: 3 } },
    ] });
    await execution.ingest({ info: { id: "msg_summary", sessionID: "ses_root", role: "assistant", parentID: "msg_input", summary: true, time: { created: 4 } }, parts: [
      { id: "prt_summary", sessionID: "ses_root", messageID: "msg_summary", type: "text", text: url, time: { end: 5 } },
    ] });
    await execution.ingest({ info: { id: "msg_final", sessionID: "ses_root", role: "assistant", parentID: "msg_input", time: { created: 6 } }, parts: [
      { id: "prt_final", sessionID: "ses_root", messageID: "msg_final", type: "text", text: "Plain answer without source markers.", time: { end: 7 } },
    ] });
    await execution.delivered(new AbortController().signal);
    expect(events.filter((event) => event.type === "assistant.text.citations")).toEqual([]);
    expect(events.filter((event) => event.type === "assistant.sources")).toEqual([
      { type: "assistant.sources", agentRef: refs.agent("ses_root"), messageRef: refs.message("ses_root", "msg_final"),
        sources: [{ url, title: "Page" }] },
    ]);
    expect(events.some((event) => event.type === "subagent.text.completed" && event.text === url)).toBe(true);
  } finally { execution.close(); }
});

test("source snapshots retain exact first URLs, cap titles and count, and never leak to the next turn", async () => {
  const refs = new References({ userid: "user", home: "/fixtures/user-home", workspace: "/workspace" });
  const events: AdapterEvent[] = [];
  for (const [input, search] of [["first", true], ["second", false]] as const) {
    const execution = new Execution("root", input, refs, (event) => { events.push(event); }, (value) => value, "/workspace");
    const info = { id: `reply-${input}`, sessionID: "root", role: "assistant", parentID: input, time: { created: 1 } };
    try {
      await execution.ingest({ info, parts: search ? [
        { id: "search", sessionID: "root", messageID: info.id, callID: "search", ...done("sc_search_web", {
          source_pages: [{ url: "https://example.com/A", title: "x".repeat(2049) }, { url: "https://example.com/A", title: "Duplicate" },
            { url: "https://example.com/a", title: null }],
          images: [{ url: "https://image.example.com/image.jpg", title: "Image" }],
        }) },
        { id: "search-more", sessionID: "root", messageID: info.id, callID: "search-more", ...done("sc_search_web", {
          source_pages: [{ url: "HTTPS://example.com/A", title: "Another duplicate" },
            ...Array.from({ length: 65 }, (_, n) => ({ url: `https://example.com/${n}`, title: null }))],
        }) },
      ] : [] });
      for (const id of ["text-one", "text-two"]) await execution.part({ id, sessionID: "root", messageID: info.id,
        type: "text", text: "No source markers", time: { end: 2 } });
      await execution.delivered(new AbortController().signal);
    } finally { execution.close(); }
  }
  const snapshots = events.filter((event) => event.type === "assistant.sources");
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.sources).toEqual([{ url: "https://example.com/A", title: "x".repeat(2048) },
    { url: "https://example.com/a", title: null }, ...Array.from({ length: 62 }, (_, n) => ({ url: `https://example.com/${n}`, title: null }))]);
  expect(snapshots[0]?.messageRef).toBe(refs.message("root", "reply-first"));
});
