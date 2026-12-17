// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { EventReplayUnavailable, RuntimeEvents } from "./events";
import { publicTurn } from "./execution";
import type { Turn } from "./store";

const turn = (id: string): Turn => ({ id, threadId: "thread", input: "hi", attachments: [], status: "completed", finalReply: "ok", error: null, errorCode: null, model: null, tokens: null,
  createdAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z" });

test("bounded event replay expires old cursors and evicts completed turns", () => {
  const events = new RuntimeEvents();
  events.begin("busy");
  const refs = { agent_ref: crypto.randomUUID(), message_id: crypto.randomUUID(), part_id: crypto.randomUUID() };
  for (let i = 0; i < 257; i++) events.publish("busy", { type: "message.delta", text: String(i), ...refs });
  expect(() => events.read("busy", 0)).toThrow(EventReplayUnavailable);
  expect(events.read("busy", 1).events[0]?.id).toBe(2);
  for (let i = 0; i < 101; i++) events.finish(turn(String(i)), publicTurn(turn(String(i))));
  expect(events.has("0")).toBe(false);
  expect(events.has("1")).toBe(true);
  expect(events.has("busy")).toBe(true);
  expect(() => events.read("0", 1)).toThrow(EventReplayUnavailable);
});

test("reasoning events have their own replay window and never evict other events", () => {
  const events = new RuntimeEvents();
  events.begin("busy");
  const refs = { agent_ref: crypto.randomUUID(), message_id: crypto.randomUUID(), part_id: crypto.randomUUID() };
  events.publish("busy", { type: "message.delta", text: "first", ...refs });
  // 299 root reasoning deltas and one sub-agent reasoning completion all count in the reasoning window.
  for (let i = 0; i < 299; i++) events.publish("busy", { type: "reasoning.delta", kind: "unclassified", text: String(i), ...refs });
  events.publish("busy", { type: "subagent.reasoning.completed", kind: "unclassified", text: "child", ...refs });
  events.publish("busy", { type: "message.completed", text: "first", ...refs });
  // Without reasoning: both other events replay from 0, and ids skip the reasoning ones.
  expect(events.read("busy", 0).events.map((event) => [event.id, event.type])).toEqual([[1, "message.delta"], [302, "message.completed"]]);
  // With reasoning: 44 reasoning events were evicted, so a resume before the newest eviction is gone.
  expect(() => events.read("busy", 0, new Set(["reasoning"]))).toThrow(EventReplayUnavailable);
  expect(() => events.read("busy", 44, new Set(["reasoning"]))).toThrow(EventReplayUnavailable);
  const resumed = events.read("busy", 45, new Set(["reasoning"])).events;
  expect(resumed).toHaveLength(257);
  expect(resumed[0]).toMatchObject({ id: 46, type: "reasoning.delta" });
  expect(resumed.at(-2)).toMatchObject({ id: 301, type: "subagent.reasoning.completed" });
  expect(resumed.at(-1)).toMatchObject({ id: 302, type: "message.completed" });
  expect(resumed.every((event, index) => index === 0 || event.id > resumed[index - 1]!.id)).toBe(true);
});

test("artifact and citation events have their own window and reach only subscribers that include them", () => {
  const events = new RuntimeEvents();
  events.begin("turn");
  const refs = { agent_ref: crypto.randomUUID(), message_id: crypto.randomUUID(), part_id: crypto.randomUUID() };
  events.publish("turn", { type: "message.delta", text: "a", ...refs });
  for (let i = 0; i < 300; i++) {
    events.publish("turn", { type: "citation.added", ...refs, citation_id: crypto.randomUUID(), start: 0, end: 1, text: "a",
      target: { kind: "file", path: "a.txt" } });
  }
  events.publish("turn", { type: "artifact.available", agent_ref: refs.agent_ref, tool_call_id: crypto.randomUUID(), artifact_id: crypto.randomUUID(),
    kind: "workspace", path: "a.md", name: "a.md", media_type: "text/markdown", size: 1, updated_at: "2026-01-01T00:00:00.000Z" });
  events.publish("turn", { type: "artifact.available", agent_ref: refs.agent_ref, tool_call_id: crypto.randomUUID(), artifact_id: crypto.randomUUID(),
    kind: "external", source: "vlog", external_file_id: "clip-1", name: "demo.mp4", media_type: "video/mp4" });
  events.publish("turn", { type: "message.delta", text: "b", ...refs });
  expect(events.read("turn", 0).events.map((event) => event.type)).toEqual(["message.delta", "message.delta"]);
  expect(() => events.read("turn", 0, new Set(["citations"]))).toThrow(EventReplayUnavailable);
  // Citation overflow cannot expire an artifact-only subscription, which receives both kinds of artifact.
  expect(events.read("turn", 0, new Set(["artifacts"])).events.map((event) => "kind" in event.data ? event.data.kind : event.type))
    .toEqual(["message.delta", "workspace", "external", "message.delta"]);
  expect(events.read("turn", 45, new Set(["citations"])).events).toHaveLength(257);
  events.publish("turn", { type: "tool.progress", agent_ref: refs.agent_ref, tool_call_id: crypto.randomUUID(), tool: "write", elapsed_ms: 5000 });
  events.publish("turn", { type: "reasoning.delta", kind: "unclassified", text: "think", ...refs });
  const combined = events.read("turn", 46, new Set(["reasoning", "activity", "artifacts", "citations"])).events;
  expect(combined).toHaveLength(260);
  expect(new Set(combined.map((event) => event.id)).size).toBe(combined.length);
  expect(combined.slice(-4).map((event) => event.type)).toEqual(["artifact.available", "message.delta", "tool.progress", "reasoning.delta"]);
});

test.each(["artifacts", "citations", "sources"] as const)("overflowing %s expires only that optional group", (group) => {
  const events = new RuntimeEvents();
  const refs = { agent_ref: crypto.randomUUID(), message_id: crypto.randomUUID(), part_id: crypto.randomUUID() };
  const samples = {
    artifacts: { type: "artifact.available" as const, agent_ref: refs.agent_ref, tool_call_id: crypto.randomUUID(), artifact_id: crypto.randomUUID(),
      kind: "workspace" as const, path: "a.txt", name: "a.txt", media_type: "text/plain", size: 1, updated_at: "2026-01-01T00:00:00.000Z" },
    citations: { type: "citation.added" as const, ...refs, citation_id: crypto.randomUUID(), start: 0, end: 1, text: "a",
      target: { kind: "file" as const, path: "a.txt" } },
    sources: { type: "sources.updated" as const, agent_ref: refs.agent_ref, message_id: refs.message_id,
      sources: [{ url: "https://example.com", title: null }] },
  };
  events.publish("turn", { type: "message.delta", ...refs, text: "a" });
  for (const sample of Object.values(samples)) events.publish("turn", sample);
  for (let i = 0; i < 256; i++) events.publish("turn", samples[group]);
  const others = (["artifacts", "citations", "sources"] as const).filter((value) => value !== group);
  expect(events.read("turn", 0, new Set(others)).events).toHaveLength(3);
  try { events.read("turn", 0, new Set([group, ...others])); throw new Error("Expected expiration"); }
  catch (error) { expect(error).toBeInstanceOf(EventReplayUnavailable); expect((error as EventReplayUnavailable).expiredGroups).toEqual([group]); }
});

test("activity events have their own replay window, apart from the default and reasoning windows", () => {
  const events = new RuntimeEvents();
  events.begin("busy");
  const refs = { agent_ref: crypto.randomUUID(), message_id: crypto.randomUUID(), part_id: crypto.randomUUID() };
  events.publish("busy", { type: "message.delta", text: "first", ...refs });
  events.publish("busy", { type: "reasoning.delta", kind: "unclassified", text: "think", ...refs });
  for (let i = 0; i < 300; i++) events.publish("busy", { type: "subagent.text.delta", text: String(i), ...refs });
  events.publish("busy", { type: "message.completed", text: "first", ...refs });
  const ids = (include: ("reasoning" | "activity")[], cursor = 0) => events.read("busy", cursor, new Set(include)).events.map((event) => event.id);
  // 300 activity events evicted none of the default or reasoning events.
  expect(ids([])).toEqual([1, 303]);
  expect(ids(["reasoning"])).toEqual([1, 2, 303]);
  // 44 activity events were evicted (ids 3 to 46): an activity resume before the newest eviction is gone, also with reasoning.
  expect(() => events.read("busy", 0, new Set(["activity"]))).toThrow(EventReplayUnavailable);
  expect(() => events.read("busy", 45, new Set(["reasoning", "activity"]))).toThrow(EventReplayUnavailable);
  const resumed = ids(["reasoning", "activity"], 46);
  expect(resumed).toHaveLength(257);
  expect(resumed[0]).toBe(47);
  expect(resumed.at(-1)).toBe(303);
  expect(resumed.every((id, index) => index === 0 || id > resumed[index - 1]!)).toBe(true);
});

test("a tool call's heartbeat replaces its previous one, so long tools never push other activity events out", () => {
  const events = new RuntimeEvents();
  events.begin("busy");
  const agent_ref = crypto.randomUUID(), [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  const refs = { agent_ref, message_id: crypto.randomUUID(), part_id: crypto.randomUUID() };
  events.publish("busy", { type: "subagent.text.delta", text: "kept", ...refs });
  // Two calls beating 600 times each: far more than the 256-event detail window.
  for (let beat = 1; beat <= 600; beat++) {
    for (const tool_call_id of [first, second]) events.publish("busy", { type: "tool.progress", agent_ref, tool_call_id, tool: "bash", elapsed_ms: beat * 5000 });
  }
  const replayed = events.read("busy", 0, new Set(["activity"])).events.map((event) => event.data);
  expect(replayed).toEqual([
    { type: "subagent.text.delta", text: "kept", ...refs },
    { type: "tool.progress", agent_ref, tool_call_id: first, tool: "bash", elapsed_ms: 3_000_000 },
    { type: "tool.progress", agent_ref, tool_call_id: second, tool: "bash", elapsed_ms: 3_000_000 },
  ]);
});

test("a model.queue updated replaces the previous updated of the same agent in the replay window", () => {
  const events = new RuntimeEvents();
  events.begin("queued");
  const [root, child] = [crypto.randomUUID(), crypto.randomUUID()];
  for (const agent_ref of [root, child]) events.publish("queued", { type: "model.queue", agent_ref, phase: "started", position: 5, waited_ms: 0 });
  for (let position = 4; position >= 2; position--) {
    for (const agent_ref of [root, child]) events.publish("queued", { type: "model.queue", agent_ref, phase: "updated", position, waited_ms: 1000 * (5 - position) });
  }
  events.publish("queued", { type: "model.queue", agent_ref: root, phase: "ended", position: null, waited_ms: 3000 });
  expect(events.read("queued", 0).events.map((event) => event.data)).toEqual([
    { type: "model.queue", agent_ref: root, phase: "started", position: 5, waited_ms: 0 },
    { type: "model.queue", agent_ref: child, phase: "started", position: 5, waited_ms: 0 },
    { type: "model.queue", agent_ref: root, phase: "updated", position: 2, waited_ms: 3000 },
    { type: "model.queue", agent_ref: child, phase: "updated", position: 2, waited_ms: 3000 },
    { type: "model.queue", agent_ref: root, phase: "ended", position: null, waited_ms: 3000 },
  ]);
});
