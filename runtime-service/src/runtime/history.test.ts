// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { A2uiSurfaceSchema, RuntimeHistoryPageSchema } from "@superclaw/contracts";
import card from "../../../shared/contracts/fixtures/a2ui/card.json";
import uuidCarousel from "../../../shared/contracts/fixtures/a2ui/uuid-carousel.json";
import type { AgentAdapter, AgentRef, HistoryCursor, HistoryMessage, MessageRef } from "../adapter/types";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeStore } from "./store";
import { fakeAdapter } from "./testing/fake-adapter";

const resources: { store: RuntimeStore; home: string }[] = [];
afterEach(() => {
  for (const { store, home } of resources.splice(0)) {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

const setup = (history: AgentAdapter["history"]) => {
  const home = mkdtempSync(join(tmpdir(), "runtime-history-"));
  const store = new RuntimeStore(home);
  resources.push({ store, home });
  const adapter = fakeAdapter({ history });
  const handler = (current: RuntimeStore) => runtimeHttp({ store: current,
    execution: new RuntimeExecution(current, adapter, "boot"), token: "token", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const thread = store.createThread();
  store.saveHandle(thread.id, "native-handle");
  const path = `/v1/workspaces/default/threads/${thread.id}/history`;
  const send = (url = path, api = handler(store)) => api(new Request(`http://localhost${url}`, {
    headers: { authorization: "Bearer token" },
  }));
  return { home, store, handler, thread, path, send };
};

test.each(["none", "display", "assets"])("history preserves the tool summary with optional display metadata (%s)", async (mode) => {
  const withUi = mode !== "none";
  const a2ui = A2uiSurfaceSchema.parse(mode === "assets" ? uuidCarousel : card);
  const imageAssets = [{ id: "12345678-1234-4234-8234-123456789abc", asset_type: "IMAGE" as const, original_filename: "photo.jpg" }];
  const { home, store, handler, send } = setup(async () => ({ items: [{ ref: "ui" as MessageRef, role: "assistant", createdAt: 1,
    content: [{ type: "tool", callRef: "ui-call", tool: "sc_ui_card", status: "ok", output: "Readable summary", ...(withUi ? { a2ui } : {}),
      ...(mode === "assets" ? { imageAssets } : {}) }], error: null }], nextCursor: null }));
  const page = RuntimeHistoryPageSchema.parse(await (await send()).json());
  expect(page.items[0]).toMatchObject({ role: "tool", output: "Readable summary", ...(withUi ? { a2ui } : {}) });
  if (!withUi) expect(page.items[0]).not.toHaveProperty("a2ui");
  if (mode === "assets") expect(page.items[0]).toHaveProperty("image_assets", imageAssets);
  else expect(page.items[0]).not.toHaveProperty("image_assets");
  store.close();
  const reopened = new RuntimeStore(home);
  resources[0]!.store = reopened;
  expect(RuntimeHistoryPageSchema.parse(await (await send(undefined, handler(reopened))).json())).toEqual(page);
});

test("history items are durably identified and cursor pagination survives restart, including mid-message", async () => {
  const calls: { handle: unknown; options: unknown }[] = [];
  const timestamp = Date.now() + 1000;
  const { home, store, handler, thread, path, send } = setup(async (handle, options) => {
    calls.push({ handle, options });
    return options?.cursor ? { items: [{ ref: "user" as MessageRef, role: "user" as const,
      createdAt: timestamp - 1, content: [{ type: "text" as const, text: "prompt" },
        { type: "attachments" as const, paths: ["reports/q3.pdf"] }], error: null }], nextCursor: null }
      : { items: [{ ref: "assistant" as MessageRef, role: "assistant" as const, createdAt: timestamp,
        content: [{ type: "text" as const, text: "before" },
          { type: "tool" as const, tool: "bash", callRef: "call", status: "ok" as const, output: "full output" },
          { type: "text" as const, text: "after" }], error: null,
        model: { providerID: "router", modelID: "auto" } }], nextCursor: "native-older" as HistoryCursor };
  });
  const turn = store.register("prompt", thread.id, "auto", "turns.create", "key", "boot").turn;
  store.startTurn(turn.id);
  store.recordTrace(turn.id, { type: "trace.part", agentRef: "root" as AgentRef,
    messageRef: "user" as MessageRef, partRef: "user-part", role: "user", createdAt: timestamp - 1,
    position: 0, delegationCallRef: null, content: { type: "text", text: "prompt" } });
  store.recordTrace(turn.id, { type: "trace.part", agentRef: "root" as AgentRef,
    messageRef: "assistant" as MessageRef, partRef: "assistant-part", role: "assistant", createdAt: timestamp,
    position: 0, delegationCallRef: null, content: { type: "text", text: "before" } });
  const read = async (url: string, api?: ReturnType<typeof handler>) => {
    const response = await send(url, api);
    expect(response.status).toBe(200);
    return RuntimeHistoryPageSchema.parse(await response.json());
  };
  const first = await read(`${path}?limit=2`);
  expect(first.items.map((item) => item.role)).toEqual(["tool", "assistant"]);
  expect(first.items.every((item) => item.turn_id === turn.id)).toBe(true);
  expect(first.items[0]).toMatchObject({ tool_call_id: first.items[0]!.id, output: "full output" });
  expect(JSON.stringify(first)).not.toContain("native-");
  const next = await read(`${path}?limit=1&cursor=${first.next_cursor}`);
  expect(next.items.map((item) => item.role)).toEqual(["assistant"]);
  expect(next.items[0]?.message_id).toBe(first.items[1]?.message_id);
  expect(next.items[0]?.id).not.toBe(first.items[1]?.id);
  store.close();
  const reopened = new RuntimeStore(home);
  resources[0]!.store = reopened;
  const older = await read(`${path}?limit=1&cursor=${next.next_cursor}`, handler(reopened));
  expect(older.items[0]).toMatchObject({ role: "user", text: "prompt", turn_id: turn.id,
    attachments: [{ path: "reports/q3.pdf" }], id: reopened.rootMessageId(turn.id) });
  expect(older.next_cursor).toBeNull();
  expect((await read(`${path}?limit=2`, handler(reopened))).items).toEqual(first.items);
  expect(calls.every(({ options }) => (options as { limit: number }).limit === 1)).toBe(true);
});

test("history returns a turn's input once after compaction replays it or adds a continuation prompt", async () => {
  const user = (ref: string, text: string, createdAt: number): HistoryMessage => ({ ref: ref as MessageRef, role: "user", createdAt, error: null,
    content: [{ type: "text", text }] });
  // Native pages run newest first; a cursor is the index of the next older message.
  const messages: HistoryMessage[] = [
    user("again", "read the logs", 6),
    { ref: "reply" as MessageRef, role: "assistant", createdAt: 5, error: null, content: [{ type: "text", text: "done" }] },
    user("continue", "Continue if you have next steps.", 4),
    user("replay", "read the logs", 3),
    user("input", "read the logs", 1),
  ];
  const { store, thread, path, send } = setup(async (_handle, options) => {
    const at = options?.cursor ? Number(options.cursor) : 0;
    return { items: messages.slice(at, at + 1), nextCursor: at + 1 < messages.length ? String(at + 1) as HistoryCursor : null };
  });
  const record = (turnId: string, messageRef: string) => store.recordTrace(turnId, { type: "trace.part", agentRef: "root" as AgentRef,
    messageRef: messageRef as MessageRef, partRef: `${messageRef}-part`, role: "user", createdAt: 1, position: 0, delegationCallRef: null,
    content: { type: "text", text: "read the logs" } });
  const first = store.register("read the logs", thread.id, "auto", "turns.create", "first", "boot").turn;
  store.startTurn(first.id);
  for (const ref of ["input", "replay", "continue"]) record(first.id, ref);
  store.finish(first.id, "completed", "done", null, null);
  const second = store.register("read the logs", thread.id, "auto", "turns.create", "second", "boot").turn;
  store.startTurn(second.id);
  record(second.id, "again");
  const page = RuntimeHistoryPageSchema.parse(await (await send(path)).json());
  expect(page.items.map((item) => [item.role, item.turn_id, item.created_at])).toEqual([
    ["user", first.id, new Date(1).toISOString()], ["assistant", null, new Date(5).toISOString()], ["user", second.id, new Date(6).toISOString()],
  ]);
  expect(page.items[0]?.message_id).toBe(store.rootMessageId(first.id));
  expect(page.items[2]?.message_id).toBe(store.rootMessageId(second.id));
});

test("history rejects other-thread and unknown anchors without forwarding native cursors", async () => {
  let calls = 0;
  const { store, path, send } = setup(async (_handle, options) => {
    calls++;
    return { items: [{ ref: "message" as MessageRef, role: "assistant", createdAt: 1,
      content: [{ type: "text", text: "answer" }], error: null }],
    nextCursor: options?.cursor ? null : "older" as HistoryCursor };
  });
  const page = RuntimeHistoryPageSchema.parse(await (await send(`${path}?limit=1`)).json());
  const other = store.createThread();
  store.saveHandle(other.id, "other-handle");
  const crossed = await send(`/v1/workspaces/default/threads/${other.id}/history?cursor=${page.next_cursor}`);
  expect(crossed.status).toBe(410);
  expect(await crossed.json()).toMatchObject({ type: "urn:superclaw:history_cursor_unavailable" });
  expect((await send(`${path}?cursor=${crypto.randomUUID()}`)).status).toBe(410);
  for (const query of ["cursor=", "cursor=a&cursor=b", "limit=0", "limit=101", "limit=2&limit=3", "other=x"]) {
    expect((await send(`${path}?${query}`)).status).toBe(400);
  }
  expect(calls).toBe(1);
});

test("a mid-message cursor on the newest message stays anchored after newer messages arrive", async () => {
  const assistant = { ref: "assistant" as MessageRef, role: "assistant" as const, createdAt: 2, error: null,
    content: [{ type: "text" as const, text: "before" },
      { type: "tool" as const, tool: "bash", callRef: "call", status: "ok" as const, output: "out" },
      { type: "text" as const, text: "after" }] };
  const newer = { ref: "newer" as MessageRef, role: "user" as const, createdAt: 3, error: null,
    content: [{ type: "text" as const, text: "next prompt" }] };
  let messages: HistoryMessage[] = [assistant];
  // Native pages run newest first; a cursor is the index of the next older message.
  const { path, send } = setup(async (_handle, options) => {
    const at = options?.cursor ? Number(options.cursor) : 0;
    return { items: messages.slice(at, at + 1), nextCursor: at + 1 < messages.length ? String(at + 1) as HistoryCursor : null };
  });
  const read = async (url: string) => RuntimeHistoryPageSchema.parse(await (await send(url)).json());
  const first = await read(`${path}?limit=1`);
  expect(first.items.map((item) => item.role === "tool" ? "tool" : item.text)).toEqual(["after"]);
  messages = [newer, assistant];
  const second = await read(`${path}?limit=2&cursor=${first.next_cursor}`);
  expect(second.items.map((item) => item.role === "tool" ? "tool" : item.text)).toEqual(["before", "tool"]);
  expect(second.next_cursor).toBeNull();
  messages = [newer];
  expect((await send(`${path}?limit=1&cursor=${first.next_cursor}`)).status).toBe(410);
});

test("history reports the assistant model in snake_case", async () => {
  const { path, send } = setup(async () => ({ items: [{ ref: "m" as MessageRef, role: "assistant", createdAt: 1,
    content: [{ type: "text", text: "a" }], error: null, model: { providerID: "router", modelID: "auto" } }], nextCursor: null }));
  const page = RuntimeHistoryPageSchema.parse(await (await send(path)).json());
  expect(page.items[0]).toMatchObject({ model: { provider_id: "router", model_id: "auto" } });
});

test("history read failures remain safe upstream errors", async () => {
  const { send } = setup(async () => { throw new Error("native-secret"); });
  const response = await send();
  expect(response.status).toBe(502);
  expect(JSON.stringify(await response.json())).not.toContain("native-secret");
});

test("history joins citation offsets across text parts and restores references after restart", async () => {
  const lead = "📄 Generated: ", file = "out/report.md", url = "https://example.com/page";
  const messageRef = "reply" as MessageRef;
  const { home, store, thread, path, send, handler } = setup(async () => ({ items: [{ ref: messageRef,
    role: "assistant", createdAt: 1, error: null, content: [
      { type: "tool", callRef: "write", tool: "write", status: "ok", output: "Written" },
      { type: "text", partRef: "lead", text: lead },
      { type: "text", partRef: "file", text: file },
      { type: "text", partRef: "url", text: ` ${url}` },
    ] }], nextCursor: null }));
  const turn = store.register("write", thread.id, "auto", "turns.create", "key", "boot").turn;
  store.startTurn(turn.id);
  store.recordTrace(turn.id, { type: "trace.part", agentRef: "root" as AgentRef, messageRef, partRef: "lead",
    role: "assistant", createdAt: 1, position: 1, delegationCallRef: null, content: { type: "text", text: lead } });
  const { artifact } = store.references.recordArtifact(turn.id, thread.id, "write",
    { path: file, name: "report.md", mediaType: "text/markdown", size: 10, updatedAt: "2026-01-01T00:00:00.000Z" });
  expect(store.references.recordArtifactTruncation(turn.id, "write")).toBe(true);
  store.references.recordCitations(turn.id, store.publicRef(turn.id, "part", "file"), [
    { start: 0, end: file.length, text: file, target: { kind: "artifact", artifactId: artifact.artifact_id } },
  ]);
  store.references.recordSources(turn.id, store.publicRef(turn.id, "message", messageRef), [{ url, title: "Page" }]);
  store.finish(turn.id, "completed", lead + file + " " + url, null, null);
  const query = `${path}?include=artifacts,citations,sources`;
  const before = RuntimeHistoryPageSchema.parse(await (await send(query)).json());
  // The page carries the turn's artifact list; no item does.
  expect(before.items[0]).toMatchObject({ role: "tool" });
  expect(before.items[1]).toMatchObject({ role: "assistant", text: lead + file + " " + url, citations: [
    { start: lead.length, end: lead.length + file.length, text: file },
  ], sources: [{ url, title: "Page" }] });
  expect(before.items.some((item) => "artifacts" in item || "artifacts_truncated" in item)).toBe(false);
  // The reply cites the artifact, so its record is marked.
  expect(before.turn_artifacts).toEqual([
    { turn_id: turn.id, artifacts: [{ ...artifact, tool_call_id: before.items[0]!.id, cited: true }], artifacts_truncated: true }]);
  store.close();
  const reopened = new RuntimeStore(home);
  resources[0]!.store = reopened; // This test's only setup registered its store at index 0.
  expect(RuntimeHistoryPageSchema.parse(await (await send(query, handler(reopened))).json())).toEqual(before);
  const plain = RuntimeHistoryPageSchema.parse(await (await send(path, handler(reopened))).json());
  expect(plain.items.some((item) => "citations" in item || "sources" in item)).toBe(false);
  expect(plain).not.toHaveProperty("turn_artifacts");
});

test("the page lists the artifacts of each turn on it, in order of first appearance, on every page the turn spans", async () => {
  const say = (value: string) => ({ type: "text" as const, text: value });
  const call = (callRef: string) => ({ type: "tool" as const, tool: "bash", callRef, status: "ok" as const, output: "out" });
  const native = (ref: string, role: "user" | "assistant", ...content: HistoryMessage["content"]): HistoryMessage =>
    ({ ref: ref as MessageRef, role, createdAt: 1, error: null, content });
  let messages: HistoryMessage[] = [];
  // Native pages run newest first; a cursor is the index of the next older message.
  const { store, thread, path, send } = setup(async (_handle, options) => {
    const at = options?.cursor ? Number(options.cursor) : 0;
    return { items: messages.slice(at, at + 1), nextCursor: at + 1 < messages.length ? String(at + 1) as HistoryCursor : null };
  });
  const trace = (turnId: string, added: HistoryMessage[]) => {
    for (const item of added) item.content.forEach((part, position) => {
      if (part.type !== "attachments") store.recordTrace(turnId, { type: "trace.part", agentRef: "root" as AgentRef, messageRef: item.ref,
        partRef: `${item.ref}-${position}`, role: item.role, createdAt: item.createdAt, position, delegationCallRef: null, content: part });
    });
    messages = [...added.toReversed(), ...messages];
  };
  const begin = (key: string, ...added: HistoryMessage[]) => {
    const turn = store.register(key, thread.id, "auto", "turns.create", key, "boot").turn;
    store.startTurn(turn.id);
    trace(turn.id, added);
    return turn;
  };
  const file = (turnId: string, callRef: string, name: string) => store.references.recordArtifact(turnId, thread.id, callRef,
    { path: name, name, mediaType: "text/plain", size: 1, updatedAt: "2026-01-01T00:00:00.000Z" });
  const reference = (turnId: string, callRef: string, id: string) => store.references.recordExternalArtifact(turnId, thread.id, callRef,
    { source: "vlog", external_file_id: id, name: "clip.mp4", media_type: "video/mp4" });

  // A reply after tool calls, with a subagent's artifacts.
  const replied = begin("replied", native("q1", "user", say("q1")), native("a1", "assistant", call("c1")),
    native("a2", "assistant", say("first"), call("c2"), say("last")));
  reference(replied.id, "nested-child-call", "clip-1");
  file(replied.id, "child-call", "b.txt");
  file(replied.id, "c1", "a.txt");
  file(replied.id, "c2", "b.txt");
  store.finish(replied.id, "completed", "last", null, null);
  // No reply.
  const tools = begin("tools", native("q2", "user", say("q2")), native("a3", "assistant", say("thinking"), call("c3")),
    native("a4", "assistant", call("c4")));
  file(tools.id, "c3", "c.txt");
  store.references.recordArtifactTruncation(tools.id, "c3");
  store.finish(tools.id, "failed", null, "failed", "execution_failed");
  // No agent message.
  const silent = begin("silent", native("q3", "user", say("q3")));
  reference(silent.id, "lost-call", "clip-2");
  store.finish(silent.id, "failed", null, "failed", "execution_failed");
  // An invalid schedule time hides the reply text and shows a clarification, so a file its reply cites is not marked.
  const invalid = begin("invalid", native("q4", "user", say("q4")), native("a5", "assistant", say("Scheduled.")));
  const hidden = file(invalid.id, "c9", "f.txt").artifact.artifact_id;
  store.references.recordCitations(invalid.id, store.publicRef(invalid.id, "part", "a5-0"),
    [{ start: 0, end: 5, text: "Sched", target: { kind: "artifact", artifactId: hidden } }]);
  store.finish(invalid.id, "failed", null, "Which time?", "schedule_time_invalid");
  // A running turn.
  const running = begin("running", native("q5", "user", say("q5")), native("a6", "assistant", call("c5")));
  file(running.id, "c5", "d.txt");

  const read = async (query: string) => RuntimeHistoryPageSchema.parse(await (await send(`${path}?include=artifacts&${query}`)).json());
  const labels = (items: Awaited<ReturnType<typeof read>>["items"]) => items.map((item) => item.role === "tool" ? item.tool_call_id : item.text);
  const lists = (page: Awaited<ReturnType<typeof read>>) => page.turn_artifacts?.map((entry) => [entry.turn_id,
    entry.artifacts.map((artifact) => [artifact.kind === "workspace" ? artifact.path : artifact.external_file_id, artifact.tool_call_id,
      ...("cited" in artifact ? ["cited"] : [])]),
    ...(entry.artifacts_truncated ? ["truncated"] : [])]);
  const id = (turnId: string, callRef: string) => store.publicRef(turnId, "call", callRef);
  const all = {
    [replied.id]: [replied.id, [["b.txt", id(replied.id, "child-call")], ["a.txt", id(replied.id, "c1")], ["clip-1", id(replied.id, "nested-child-call")]]],
    [tools.id]: [tools.id, [["c.txt", id(tools.id, "c3")]], "truncated"],
    [silent.id]: [silent.id, [["clip-2", id(silent.id, "lost-call")]]],
    [invalid.id]: [invalid.id, [["f.txt", id(invalid.id, "c9")]]],
    [running.id]: [running.id, [["d.txt", id(running.id, "c5")]]],
  };
  const full = await read("limit=100");
  expect(labels(full.items)).toEqual(["q1", id(replied.id, "c1"), "first", id(replied.id, "c2"), "last",
    "q2", "thinking", id(tools.id, "c3"), id(tools.id, "c4"), "q3", "q4", "Which time?", "q5", id(running.id, "c5")]);
  expect(full.items.some((item) => "artifacts" in item || "artifacts_truncated" in item)).toBe(false);
  expect(lists(full)).toEqual(Object.values(all));
  // Each page lists exactly the turns of its items, also a turn split by a cursor into the middle of a message.
  for (const limit of [1, 2, 3]) {
    const paged: typeof full.items = [];
    for (let cursor: string | null | undefined; cursor !== null;) {
      const page = await read(`limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
      const turns = [...new Set(page.items.map((item) => item.turn_id))];
      expect(lists(page)).toEqual(turns.map((turnId) => all[turnId!]!)); // Every item of these turns has a turn ID.
      paged.unshift(...page.items);
      cursor = page.next_cursor;
    }
    expect(paged).toEqual(full.items);
  }
  // The running turn's entry grows with each publication.
  file(running.id, "c6", "e.txt");
  expect(lists(await read("limit=1"))).toEqual([[running.id, [["d.txt", id(running.id, "c5")], ["e.txt", id(running.id, "c6")]]]]);
});

test("a page without items has an empty turn_artifacts, and items without a turn contribute none", async () => {
  const { store, thread, path, send } = setup(async () => ({ items: [{ ref: "native-only" as MessageRef, role: "user", createdAt: 1, error: null,
    content: [{ type: "text", text: "before Runtime" }] }], nextCursor: null }));
  const read = async (url: string) => RuntimeHistoryPageSchema.parse(await (await send(url)).json());
  const page = await read(`${path}?include=artifacts`);
  expect(page.items).toMatchObject([{ turn_id: null, text: "before Runtime" }]);
  expect(page.turn_artifacts).toEqual([]);
  const fresh = store.createThread();
  expect((await read(`/v1/workspaces/default/threads/${fresh.id}/history?include=artifacts`))).toEqual({ items: [], next_cursor: null, turn_artifacts: [] });
  expect(await read(`/v1/workspaces/default/threads/${thread.id}/history`)).not.toHaveProperty("turn_artifacts");
});
