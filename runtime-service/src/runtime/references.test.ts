// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeAgentEventSchema } from "@superclaw/contracts";
import type { AdapterEvent, AgentRef, HistoryMessage, MessageRef } from "../adapter/types";
import { LOG_LEVEL_ENV, setLogSink } from "../log";
import { RuntimeExecution } from "./execution";
import { WorkspaceFiles } from "./files";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter } from "./testing/fake-adapter";

const roots: string[] = [];
const executions: RuntimeExecution[] = [];
afterEach(async () => {
  // Bun's timeout does not cancel the test's async work; let file checks finish before removing their workspace.
  await Promise.all(executions.splice(0).map((runtime) => runtime.waitForIdle()));
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
const agentRef = "root" as AgentRef;
const messageRef = "message" as MessageRef;

/** Runs one turn whose Adapter sends `events`, against a real store and workspace. */
async function run(events: AdapterEvent[], prepare: (workspace: string) => void = () => {}, history: HistoryMessage[] = []) {
  const root = mkdtempSync(join(tmpdir(), "runtime-references-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  prepare(workspace);
  const store = new RuntimeStore(join(root, "home"));
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, sink) => {
    for (const event of events) await sink(event);
    return completed("done");
  }, history: async () => ({ items: history, nextCursor: null }) }), "boot", { files: new WorkspaceFiles(workspace, [".opencode"]) });
  executions.push(runtime);
  const turn = runtime.submit("make files", undefined, "auto", "key");
  try {
    await runtime.waitForIdle();
    const published = runtime.events.read(turn.id, 0, new Set(["artifacts", "citations", "sources"])).events
      .filter((event) => event.type !== "turn.finished").map((event) => RuntimeAgentEventSchema.parse(event.data));
    return { store, turn, published, runtime };
  } catch (error) { store.close(); throw error; }
}
const produced = (path: string, callRef = "call"): AdapterEvent => ({ type: "artifact.produced", agentRef, callRef, path });
const external = (externalFileId: string, overrides: Partial<Extract<AdapterEvent, { type: "artifact.external.produced" }>> = {}): AdapterEvent =>
  ({ type: "artifact.external.produced", agentRef, callRef: "call", source: "vlog", externalFileId, name: "clip.mp4", mediaType: "video/mp4", ...overrides });
/** Debug log lines of one turn's run, for rejection reasons. */
async function logged<T>(work: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  process.env[LOG_LEVEL_ENV] = "DEBUG";
  try { return { result: await work(), lines }; } finally { setLogSink(previous); delete process.env[LOG_LEVEL_ENV]; }
}

test("only regular workspace files reached without links become artifacts, typed by extension", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  process.env[LOG_LEVEL_ENV] = "DEBUG";
  try {
    const { store, published } = await run(["report.PDF", "data.bin", "missing.md", "folder", ".opencode/config.json", "link.md", "../outside.md"]
      .map((path) => produced(path)), (workspace) => {
      writeFileSync(join(workspace, "report.PDF"), "pdf");
      writeFileSync(join(workspace, "data.bin"), "x");
      mkdirSync(join(workspace, "folder"));
      mkdirSync(join(workspace, ".opencode"));
      writeFileSync(join(workspace, ".opencode", "config.json"), "{}");
      writeFileSync(join(workspace, "..", "outside.md"), "secret");
      symlinkSync(join(workspace, "..", "outside.md"), join(workspace, "link.md"));
    });
    expect(published.map((event) => event.type === "artifact.available" && event.kind === "workspace" && [event.path, event.media_type, event.size]))
      .toEqual([["report.PDF", "application/pdf", 3], ["data.bin", "application/octet-stream", 1]]);
    const reasons = lines.filter((line) => line.includes("artifact.rejected")).map((line) => /reason=(\S+)/.exec(line)?.[1]);
    expect(reasons).toEqual(["not_found", "not_regular_file", "path_reserved", "path_invalid", "path_invalid"]);
    expect(lines.join("\n")).not.toContain("outside.md");
    store.close();
  } finally { setLogSink(previous); delete process.env[LOG_LEVEL_ENV]; }
});

test("a turn records at most 100 workspace publications, and each call with a dropped or undelivered declaration is marked once", async () => {
  const truncated = (callRef: string): AdapterEvent => ({ type: "artifact.truncated", agentRef, callRef });
  const { store, turn, published, runtime } = await run([
    ...Array.from({ length: 100 }, () => produced("a.txt", "full")), produced("missing.txt", "missing"),
    produced("b.txt", "overflow"), produced("c.txt", "overflow"), truncated("overflow"),
    truncated("declared"), truncated("declared"), external("late"),
  ], (workspace) => {
    for (const file of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(workspace, file), "a");
  });
  try {
    expect(published.map((event) => event.type)).toEqual(["artifact.available", ...Array(99).fill("artifact.updated"),
      "artifact.truncated", "artifact.truncated", "artifact.available"]);
    expect(published.slice(100).map((event) => "tool_call_id" in event && event.tool_call_id))
      .toEqual(["overflow", "declared", "call"].map((callRef) => store.publicRef(turn.id, "call", callRef)));
    // With workspace publications at their limit, an external reference is still published.
    expect(published.at(-1)).toMatchObject({ kind: "external", external_file_id: "late" });
    expect(runtime.turnArtifacts(turn.id)).toEqual({ artifacts_truncated: true, artifacts: [
      expect.objectContaining({ kind: "workspace", path: "a.txt", tool_call_id: store.publicRef(turn.id, "call", "full") }),
      expect.objectContaining({ kind: "external", external_file_id: "late", tool_call_id: store.publicRef(turn.id, "call", "call") }),
    ] });
    expect(runtime.events.read(turn.id, 0).events.some((event) => event.type.startsWith("artifact."))).toBe(false);
    expect(store.getTurn(turn.id)?.status).toBe("completed");
  } finally { store.close(); }
}, 30_000); // Real metadata reads and SQLite publications can exceed the default timeout on CI storage.

test("the 101st external reference is dropped with one notice per call, and a later workspace artifact is still published", async () => {
  const tool = { type: "tool", callRef: "write", tool: "write", status: "ok", output: "Written" } as const;
  const ids = Array.from({ length: 102 }, (_, n) => `file-${n}`);
  const { result: { store, turn, published, runtime }, lines } = await logged(() => run([
    ...ids.slice(0, 100).flatMap((id, i) => i === 0 ? [external(id), external(id)] : [external(id)]),
    // At the limit: the call's own replay is ignored, new references are rejected, and each call is told once.
    external(ids[0]!), external(ids[100]!), external(ids[101]!), external(ids[0]!, { callRef: "other" }),
    { type: "trace.part", agentRef, messageRef, partRef: "write-part", role: "assistant", createdAt: 1,
      position: 0, delegationCallRef: null, content: tool },
    produced("a.txt", tool.callRef),
  ], (workspace) => writeFileSync(join(workspace, "a.txt"), "a"), [
    { ref: messageRef, role: "assistant", createdAt: 1, error: null, content: [tool] },
  ]));
  try {
    const call = (callRef: string) => store.publicRef(turn.id, "call", callRef);
    expect(published.map((event) => event.type === "artifact.available" ? event.kind === "external" ? event.external_file_id : event.path
      : event.type === "artifact.truncated" ? [event.tool_call_id] : event.type))
      .toEqual([...ids.slice(0, 100), [call("call")], [call("other")], "a.txt"]);
    expect(lines.filter((line) => line.includes("artifact.external.rejected") && line.includes("reason=limit"))).toHaveLength(3);
    const list = { artifacts_truncated: true as const, artifacts: [
      expect.objectContaining({ kind: "workspace", path: "a.txt", tool_call_id: call("write") }),
      ...ids.slice(0, 100).map((id) => ({ artifact_id: expect.any(String), kind: "external", source: "vlog", external_file_id: id,
        name: "clip.mp4", media_type: "video/mp4", tool_call_id: call("call") })),
    ] };
    expect(runtime.turnArtifacts(turn.id)).toEqual(list);
    expect((await runtime.history(turn.threadId, undefined, 20, new Set(["artifacts"] as const))).turnArtifacts)
      .toEqual([{ turn_id: turn.id, ...list }]);
    expect(await runtime.history(turn.threadId)).not.toHaveProperty("turnArtifacts");
    expect(store.getTurn(turn.id)?.status).toBe("completed");
  } finally { store.close(); }
}, 30_000);

test("Runtime re-validates external references, keeps them apart from same-named workspace files and never logs their values", async () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const { result: { store, published }, lines } = await logged(() => run([
    external("secret-id", { name: "../secret.mp4" }), external("secret-id", { source: "workspace" }), external("has space"),
    external(id, { source: "s3_media", name: "Clip.MP4" }), external(id.toUpperCase(), { source: "s3_media" }), produced(id),
  ], (workspace) => writeFileSync(join(workspace, id), "workspace copy")));
  expect(published.map((event) => event.type !== "artifact.available" ? [event.type]
    : event.kind === "external" ? [event.kind, event.source, event.external_file_id, event.name] : [event.kind, event.path]))
    .toEqual([["external", "s3_media", id, "Clip.MP4"], ["external", "s3_media", id.toUpperCase(), "clip.mp4"], ["workspace", id]]);
  // A record carries only the fields of its kind.
  expect(published.map((event) => Object.keys(event).sort())).toEqual([
    ...Array(2).fill(["agent_ref", "artifact_id", "external_file_id", "kind", "media_type", "name", "source", "tool_call_id", "type"]),
    ["agent_ref", "artifact_id", "kind", "media_type", "name", "path", "size", "tool_call_id", "type", "updated_at"]]);
  expect(lines.filter((line) => line.includes("artifact.external.rejected")).map((line) => /reason=(\S+)/.exec(line)?.[1]))
    .toEqual(["metadata_invalid", "metadata_invalid", "metadata_invalid"]);
  expect(lines.join("\n")).not.toMatch(/secret|has space|Clip\.MP4/);
  store.close();
});

test("artifact paths rejected by the public contract are neither stored nor published", async () => {
  const invalid = ["report\nprivate.txt", "report\rprivate.txt", "report\tprivate.txt", "report\u001fprivate.txt", "report\u007fprivate.txt", "back\\slash.txt"];
  const valid = "报告 with spaces.txt";
  const { store, published, turn } = await run([...invalid, "x".repeat(4097), valid].map((path) => produced(path)), (workspace) => {
    for (const path of [...invalid, valid]) writeFileSync(join(workspace, path), "ok");
  });
  try {
    expect(published.map((event) => event.type === "artifact.available" && event.kind === "workspace" && event.path)).toEqual([valid]);
    expect(store.references.turnArtifacts(turn.id).map(({ artifact }) => artifact.kind === "workspace" && artifact.path)).toEqual([valid]);
    expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "done" });
  } finally { store.close(); }
});

test("citations that do not match their text or name an unknown artifact are dropped; the turn still completes", async () => {
  const text = "See /workspace/a.txt and https://example.com/x";
  const { store, turn, published } = await run([
    produced("a.txt"),
    { type: "assistant.text.completed", agentRef, messageRef, partRef: "part", text },
    { type: "assistant.text.citations", agentRef, messageRef, partRef: "part", citations: [
      { start: 4, end: 20, text: "/workspace/a.txt", target: { kind: "artifact", path: "a.txt" } },
      { start: 25, end: 999, text: "invalid range", target: { kind: "file", path: "a.txt" } },
      { start: 0, end: 3, text: "Bad", target: { kind: "file", path: "a.txt" } },
      { start: 4, end: 20, text: "/workspace/a.txt", target: { kind: "artifact", path: "b.txt" } },
    ] },
  ], (workspace) => writeFileSync(join(workspace, "a.txt"), "a"));
  const citations = published.filter((event) => event.type === "citation.added");
  expect(citations.map((event) => event.type === "citation.added" && event.text)).toEqual(["/workspace/a.txt"]);
  expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "done" });
  store.close();
});

test("source snapshots validate, deduplicate and cap metadata without affecting the reply", async () => {
  const first = { url: "https://example.com/Case?q=Keep#section", title: "First" };
  const credentialUrl = Object.assign(new URL("https://example.com"), { username: "u", password: "p" });
  const sources = [first, { ...first, title: "Duplicate" },
    { url: "javascript:alert(1)", title: null }, { url: credentialUrl.href, title: null },
    { url: "https://example.com/long", title: "x".repeat(2049) },
    ...Array.from({ length: 65 }, (_, n) => ({ url: `https://example.com/${n}`, title: null }))];
  const { store, turn, published, runtime } = await run([
    { type: "assistant.text.completed", agentRef, messageRef, partRef: "part", text: "Plain answer" },
    { type: "assistant.sources", agentRef, messageRef, sources },
  ]);
  const snapshot = published.find((event) => event.type === "sources.updated");
  if (snapshot?.type !== "sources.updated") throw new Error("Missing source snapshot");
  expect(snapshot.sources).toEqual([first, ...sources.slice(5, 68)]);
  expect(store.references.messageSources(turn.id, snapshot.message_id)).toEqual(snapshot.sources);
  expect(runtime.events.read(turn.id, 0).events.some((event) => event.type === "sources.updated")).toBe(false);
  expect(store.getTurn(turn.id)?.status).toBe("completed");
  store.close();
});

test("a workspace file the reply names is cited only while it exists, and as the artifact when the turn produced it", async () => {
  const text = "Photo /workspace/photo.jpg, gone /workspace/missing.jpg, report /workspace/a.txt";
  const cite = (start: number, value: string) => ({ start, end: start + value.length, text: value,
    target: { kind: "file" as const, path: value.slice("/workspace/".length) } });
  const { store, published } = await run([
    produced("a.txt"),
    { type: "assistant.text.completed", agentRef, messageRef, partRef: "part", text },
    { type: "assistant.text.citations", agentRef, messageRef, partRef: "part", citations: [
      cite(6, "/workspace/photo.jpg"), cite(33, "/workspace/missing.jpg"), cite(64, "/workspace/a.txt")] },
  ], (workspace) => { writeFileSync(join(workspace, "photo.jpg"), "jpg"); writeFileSync(join(workspace, "a.txt"), "a"); });
  const targets = published.flatMap((event) => event.type === "citation.added" ? [[event.text, event.target.kind]] : []);
  expect(targets).toEqual([["/workspace/photo.jpg", "file"], ["/workspace/a.txt", "artifact"]]);
  store.close();
});
