// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeExecution, publicTurn } from "./execution";
import { A2uiSurfaceSchema, RuntimeAgentEventSchema, RuntimeHistoryPageSchema, RuntimeTurnSchema } from "@superclaw/contracts";
import uuidCarousel from "../../../shared/contracts/fixtures/a2ui/uuid-carousel.json";
import form from "../../../shared/contracts/fixtures/a2ui/form.json";
import { setLogSink } from "../log";
import { RuntimeStore } from "./store";
import { completed, failed, fakeAdapter, interrupted } from "./testing/fake-adapter";
import { AdapterError } from "../adapter/errors";
import { AdmissionError } from "./admission";
import type { InputTimeIssue } from "./schedule-time";
import type { AdapterEvent, AgentRef, ApprovalRef, EventSink, HistoryCursor, MessageRef, QuestionRef, ThreadHandle, TurnOutcome } from "../adapter/types";

const homes: string[] = [];
const setup = () => {
  const path = mkdtempSync(join(tmpdir(), "runtime-execution-"));
  homes.push(path);
  return new RuntimeStore(path);
};
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

test("tool.finished forwards validated A2UI and logs rejected metadata once without exposing content", async () => {
  const store = setup();
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  try {
    const a2ui = A2uiSurfaceSchema.parse(uuidCarousel);
    const imageAssets = [{ id: "12345678-1234-4234-8234-123456789abc", asset_type: "IMAGE" as const }];
    const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, sink) => {
      await sink({ type: "tool.call.completed", agentRef: "root" as AgentRef, callRef: "valid", tool: "sc_ui_card", status: "ok", output: "Private summary", a2ui, imageAssets });
      await sink({ type: "tool.call.completed", agentRef: "root" as AgentRef, callRef: "invalid", tool: "sc_ui_card", status: "ok", output: "Private fallback", a2uiIssueCount: 3 });
      await sink({ type: "tool.call.completed", agentRef: "root" as AgentRef, callRef: "bad-assets", tool: "sc_ui_card", status: "ok", output: "Summary", a2ui, imageAssetsIssueCount: 1 });
      return completed("done");
    } }), "boot");
    const turn = runtime.submit("Private prompt", undefined, "auto", "a2ui");
    await runtime.waitForIdle();
    const finished = runtime.events.read(turn.id, 0).events.filter((event) => event.type === "tool.finished").map((event) => RuntimeAgentEventSchema.parse(event.data));
    expect(finished[0]).toMatchObject({ output: "Private summary", a2ui, image_assets: imageAssets });
    expect(finished[2]).toMatchObject({ status: "ok", a2ui });
    expect(finished[2]).not.toHaveProperty("image_assets");
    expect(lines.filter((line) => line.includes("tool.image_assets_rejected"))).toHaveLength(1);
    expect(finished[1]).toMatchObject({ output: "Private fallback" });
    expect(finished[1]).not.toHaveProperty("a2ui");
    for (const event of finished) expect(event).not.toHaveProperty("a2uiIssueCount");
    const warnings = lines.filter((line) => line.includes("tool.a2ui_rejected"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("WARNING runtime tool.a2ui_rejected ");
    expect(warnings[0]).toContain(`turn_id=${turn.id} tool_call_id=${store.publicRef(turn.id, "call", "invalid")} tool=sc_ui_card issue_count=3`);
    expect(lines.join("\n")).not.toMatch(/Private|Example card|example.com|surfaceId|components/);
    expect(store.getTurn(turn.id)?.status).toBe("completed");
  } finally { setLogSink(previous); store.close(); }
});

test("tool.finished forwards a Form snapshot and keeps the text fallback", async () => {
  const store = setup();
  try {
    const a2ui = A2uiSurfaceSchema.parse(form);
    const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, sink) => {
      await sink({ type: "tool.call.completed", agentRef: "root" as AgentRef, callRef: "form", tool: "sc_ui_vlog",
        status: "ok", output: "Review the plan", a2ui });
      return completed("done");
    } }), "boot");
    const turn = runtime.submit("Plan", undefined, "auto", "form");
    await runtime.waitForIdle();
    const event = runtime.events.read(turn.id, 0).events.find((candidate) => candidate.type === "tool.finished");
    expect(RuntimeAgentEventSchema.parse(event?.data)).toMatchObject({ output: "Review the plan", a2ui });
  } finally { store.close(); }
});

test("accepts before native creation, saves handle before prompt, and retries without a new run", async () => {
  const store = setup();
  let release!: (handle: ThreadHandle) => void;
  const pending = new Promise<ThreadHandle>((resolve) => { release = resolve; });
  let prompts = 0;
  const adapter = fakeAdapter({
    createThread: () => pending,
    prompt: async (handle, input) => {
      expect(String(handle)).toBe("opaque");
      expect(store.getThread(turn.threadId)?.handle).toBe("opaque");
      expect(input.text).toBe("hi");
      prompts++;
      return completed("answer");
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  expect(turn.status).toBe("accepted");
  expect(store.getTurn(turn.id)?.status).toBe("accepted");
  expect(runtime.submit("hi", undefined, "auto", "key").id).toBe(turn.id);
  release("opaque" as ThreadHandle);
  await tick();
  expect(prompts).toBe(1);
  expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "answer" });
  store.close();
});

test("Turn keeps the final root model and tokens across restart and exposes null until they are known", async () => {
  const store = setup();
  const model = { providerID: "router", modelID: "auto" };
  const publicModel = { provider_id: "router", model_id: "auto" };
  const tokens = { input: 100, output: 20, reasoning: 5, cacheRead: 300, cacheWrite: 10, complete: true };
  const wire = { input: 100, output: 20, reasoning: 5, cache_read: 300, cache_write: 10, complete: true };
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async () => ({ ...completed("done"), model, tokens }) }), "boot");
  const accepted = runtime.submit("hi", undefined, "auto", "model-key");
  expect(RuntimeTurnSchema.parse(publicTurn(accepted))).toMatchObject({ model: null, tokens: null });
  await runtime.waitForIdle();
  const id = accepted.id;
  expect(RuntimeTurnSchema.parse(publicTurn(store.getTurn(id)!))).toMatchObject({ model: publicModel, tokens: wire });
  store.close();
  const reopened = new RuntimeStore(homes.at(-1)!);
  expect(RuntimeTurnSchema.parse(publicTurn(reopened.getTurn(id)!))).toMatchObject({ model: publicModel, tokens: wire });
  reopened.close();
});

test("a cancelled turn keeps the partial tokens of the calls it made", async () => {
  const store = setup();
  const tokens = { input: 100, output: 20, reasoning: 5, cacheRead: 300, cacheWrite: 10, complete: false };
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, _sink, signal) => {
    started();
    await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    return { ...interrupted(), tokens };
  } }), "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await running;
  await runtime.cancelTurn(turn.id);
  await runtime.waitForIdle();
  expect(RuntimeTurnSchema.parse(publicTurn(store.getTurn(turn.id)!))).toMatchObject({ status: "cancelled",
    tokens: { input: 100, output: 20, reasoning: 5, cache_read: 300, cache_write: 10, complete: false } });
  store.close();
});

test("preparation failure persists as a failed turn", async () => {
  const store = setup();
  const adapter = fakeAdapter({
    createThread: async () => { throw new Error("native configuration missing"); },
    prompt: async () => { throw new Error("unexpected prompt"); },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  expect(store.getTurn(turn.id)).toMatchObject({ status: "failed", error: new AdapterError("execution_failed").message, errorCode: "execution_failed" });
  store.close();
});

test("adapter failure persists its code and safe message", async () => {
  const store = setup();
  const adapter = fakeAdapter({
    createThread: async () => "opaque",
    prompt: async () => failed("model_unavailable", "Configure a model to continue"),
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  expect(store.getTurn(turn.id)).toMatchObject({ status: "failed", error: "Configure a model to continue", errorCode: "model_unavailable" });
  store.close();
});

test("execution needs only an admission gate and preserves synchronization-specific failures", async () => {
  const store = setup();
  let creates = 0;
  const runtime = new RuntimeExecution(store, fakeAdapter({
    createThread: async () => { creates++; return "unexpected"; },
  }), "boot", { admission: { enter: async () => { throw new AdmissionError(); } } });
  const turn = runtime.submit("hi", undefined, "auto", "gate");
  await runtime.waitForIdle();
  expect(creates).toBe(0);
  expect(store.getTurn(turn.id)).toMatchObject({
    status: "failed", errorCode: "model_settings_unavailable", error: new AdmissionError().message,
  });
  store.close();
});

test("deleting during native preparation cleans up the session and fences late work", async () => {
  const store = setup();
  let release!: (handle: string) => void;
  const pending = new Promise<string>((resolve) => { release = resolve; });
  const deleted: string[] = [];
  const adapter = fakeAdapter({
    createThread: () => pending,
    prompt: async () => { throw new Error("should not prompt"); },
    deleteThread: async (handle) => { deleted.push(handle); return { deleted: true, executionStopped: "unconfirmed" }; },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  const deletion = runtime.deleteThread(turn.threadId);
  release("native");
  await deletion;
  expect(deleted).toEqual(["native"]);
  expect(store.getTurn(turn.id)).toBeNull();
  store.close();
});

test("deleting a running turn aborts the adapter and discards a late reply", async () => {
  const store = setup();
  let finish!: (value: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { finish = resolve; });
  let cancelled = false;
  const adapter = fakeAdapter({
    createThread: async () => "opaque",
    prompt: async (_handle, _input, _sink, signal) => {
      signal!.addEventListener("abort", () => { cancelled = true; });
      return pending;
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  expect(store.getTurn(turn.id)?.status).toBe("running");
  await runtime.deleteThread(turn.threadId);
  expect(cancelled).toBe(true);
  finish(completed("late"));
  await tick();
  expect(store.getTurn(turn.id)).toBeNull();
  store.close();
});

test("unconfirmed deletion stays pending for a later retry", async () => {
  const store = setup();
  const thread = store.createThread();
  store.saveHandle(thread.id, "opaque");
  let confirmed = false;
  let deleted = false;
  const adapter = fakeAdapter({
    deleteThread: async () => {
      if (!confirmed) throw new AdapterError("deletion_unconfirmed");
      deleted = true;
      return { deleted: true, executionStopped: "unconfirmed" };
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  await expect(runtime.deleteThread(thread.id)).rejects.toMatchObject({ code: "deletion_unconfirmed" });
  expect(deleted).toBe(false);
  expect(store.deletingThreads()).toEqual([{ id: thread.id, handle: "opaque" }]);
  confirmed = true;
  await runtime.completePendingDeletions();
  expect(deleted).toBe(true);
  expect(store.getThread(thread.id)).toBeNull();
  store.close();
});

test("startup recovery keeps native deletion failures pending instead of blocking other threads", async () => {
  const store = setup();
  const thread = store.createThread();
  store.saveHandle(thread.id, "opaque");
  const other = store.createThread();
  store.saveHandle(other.id, "other-handle");
  let attempts = 0;
  const adapter = fakeAdapter({ deleteThread: async (handle) => {
    if (handle === "other-handle") return { deleted: true, executionStopped: "unconfirmed" };
    if (++attempts === 1) throw new AdapterError("protocol_error");
    if (attempts === 2) throw new AdapterError("transport_failed");
    return { deleted: true, executionStopped: "unconfirmed" };
  } });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  await expect(runtime.deleteThread(thread.id)).rejects.toMatchObject({ code: "deletion_unconfirmed" });
  store.markDeleting(other.id);
  await runtime.completePendingDeletions();
  expect(store.deletingThreads()).toEqual([{ id: thread.id, handle: "opaque" }]);
  expect(store.getThread(other.id)).toBeNull();
  await runtime.completePendingDeletions();
  expect(store.deletingThreads()).toEqual([]);
  store.close();
});

test("deletion during native creation retains the handle across an unconfirmed delete and restart", async () => {
  const store = setup();
  let release!: (handle: string) => void;
  const pending = new Promise<string>((resolve) => { release = resolve; });
  let confirmed = false;
  const adapter = fakeAdapter({ createThread: () => pending,
    prompt: async () => { throw new Error("must not prompt deleted thread"); },
    deleteThread: async () => {
      if (!confirmed) throw new AdapterError("deletion_unconfirmed");
      return { deleted: true, executionStopped: "unconfirmed" };
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  const deletion = runtime.deleteThread(turn.threadId);
  release("native-handle");
  await expect(deletion).rejects.toMatchObject({ code: "deletion_unconfirmed" });
  expect(store.deletingThreads()).toEqual([{ id: turn.threadId, handle: "native-handle" }]);
  await runtime.waitForIdle();
  const home = homes[homes.length - 1]!;
  store.close();
  const restored = new RuntimeStore(home);
  confirmed = true;
  await new RuntimeExecution(restored, adapter, "next-boot").completePendingDeletions();
  expect(restored.deletingThreads()).toEqual([]);
  expect(restored.getTurn(turn.id)).toBeNull();
  restored.close();
});

test("cancel during preparation prevents prompt and persists cancelled", async () => {
  const store = setup();
  let release!: (handle: ThreadHandle) => void;
  const pending = new Promise<ThreadHandle>((resolve) => { release = resolve; });
  let prompts = 0;
  const adapter = fakeAdapter({
    createThread: () => pending,
    prompt: async () => { prompts++; return completed("unexpected"); },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  expect((await runtime.cancelTurn(turn.id)).status).toBe("cancelled");
  release("opaque" as ThreadHandle);
  await tick();
  expect(prompts).toBe(0);
  expect(store.getTurn(turn.id)?.status).toBe("cancelled");
  store.close();
});

test("a native interruption without user cancellation remains a failed turn", async () => {
  const store = setup();
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async () => interrupted("transport_failed") }), "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await runtime.waitForIdle();
  expect(store.getTurn(turn.id)).toMatchObject({ status: "failed", errorCode: "transport_failed" });
  store.close();
});

test("prompt preparation errors retain the Adapter's safe code and message", async () => {
  const store = setup();
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async () => { throw new AdapterError("not_ready"); } }), "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await runtime.waitForIdle();
  expect(store.getTurn(turn.id)).toMatchObject({ status: "failed", errorCode: "not_ready", error: new AdapterError("not_ready").message });
  store.close();
});

test("native references of tools and approvals never escape the public stream", async () => {
  const store = setup();
  let sink!: EventSink;
  let release!: (outcome: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { release = resolve; });
  const adapter = fakeAdapter({ prompt: async (_handle, _input, accept) => { sink = accept; return outcome; } });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  await sink({ type: "tool.call.started", agentRef: "native-agent" as AgentRef, callRef: "native-call", tool: "shell" });
  await sink({ type: "tool.call.completed", agentRef: "native-agent" as AgentRef, callRef: "native-call", tool: "shell", status: "ok", output: "safe tool output" });
  await sink({ type: "approval.resolved", agentRef: "native-agent" as AgentRef, approvalRef: "native-approval" as ApprovalRef, decision: "once" });
  const events = runtime.events.read(turn.id, 0).events;
  expect(events.map((event) => event.type)).toEqual(["tool.started", "tool.finished"]);
  expect(JSON.stringify(events)).not.toMatch(/native-(agent|call|approval)/);
  expect(events[1]?.data).toMatchObject({ output: "safe tool output" });
  expect((events[0]?.data as { tool_call_id: string }).tool_call_id).toBe((events[1]?.data as { tool_call_id: string }).tool_call_id);
  release(completed("done"));
  await runtime.waitForIdle();
  store.close();
});

test("activity events map preparation, child text and delegation onto the IDs of the default events", async () => {
  const store = setup();
  let sink!: EventSink;
  let release!: (outcome: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { release = resolve; });
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, accept) => { sink = accept; return pending; } }), "boot");
  const turn = runtime.submit("hi", undefined, "auto", "activity");
  await tick();
  const root = "native-root" as AgentRef, child = "native-child" as AgentRef, message = "native-message" as MessageRef;
  const delegation = { type: "trace.delegation" as const, agentRef: root, messageRef: message, callRef: "task-call", childRef: child, parentDelegationCallRef: null };
  try {
    await sink({ type: "tool.call.preparing", agentRef: root, callRef: "task-call", tool: "task" });
    await sink({ type: "tool.call.started", agentRef: root, callRef: "task-call", tool: "task" });
    await sink({ type: "subagent.started", agentRef: child, parentRef: root });
    await sink(delegation);
    await sink(delegation); // The Adapter repeats delegations on every task part update.
    await sink({ type: "subagent.text.delta", agentRef: child, messageRef: "child-message" as MessageRef, partRef: "child-part", text: "child " });
    await sink({ type: "subagent.text.delta", agentRef: child, messageRef: "child-message" as MessageRef, partRef: "child-part", text: "work" });
    await sink({ type: "subagent.text.completed", agentRef: child, messageRef: "child-message" as MessageRef, partRef: "child-part", text: "child work" });
    // A later task call reusing the same child is a new delegation.
    await sink({ ...delegation, callRef: "task-call-2" });
    const all = runtime.events.read(turn.id, 0, new Set(["activity"])).events;
    expect(all.map((event) => event.type)).toEqual(["tool.preparing", "tool.started", "subagent.started", "subagent.delegated",
      "subagent.text.delta", "subagent.text.delta", "subagent.text.completed", "subagent.delegated"]);
    const data = all.map((event) => RuntimeAgentEventSchema.parse(event.data) as Record<string, unknown>);
    expect(data[0]).toEqual({ type: "tool.preparing", agent_ref: data[1]?.agent_ref, tool_call_id: data[1]?.tool_call_id, tool: "task" });
    expect(data[3]).toEqual({ type: "subagent.delegated", agent_ref: data[2]?.agent_ref, parent_agent_ref: data[1]?.agent_ref, tool_call_id: data[1]?.tool_call_id });
    expect(`${data[4]?.text}${data[5]?.text}`).toBe(String(data[6]?.text));
    expect(data[4]).toMatchObject({ agent_ref: data[2]?.agent_ref, message_id: data[6]?.message_id, part_id: data[6]?.part_id });
    expect(data[7]).toMatchObject({ agent_ref: data[2]?.agent_ref, tool_call_id: store.publicRef(turn.id, "call", "task-call-2") });
    // Without the category the same turn shows only the default events, with the same ids.
    expect(runtime.events.read(turn.id, 0).events).toEqual(all.filter((event) => ["tool.started", "subagent.started", "subagent.text.completed"].includes(event.type)));
    expect(JSON.stringify(all)).not.toContain("native-");
  } finally {
    release(completed("done"));
    await runtime.waitForIdle();
    store.close();
  }
});

test("a running tool call gets a tool.progress every 5 seconds until it finishes or the turn ends", async () => {
  const store = setup();
  let sink!: EventSink;
  let release!: (outcome: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { release = resolve; });
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, accept) => { sink = accept; return pending; } }), "boot");
  const turn = runtime.submit("hi", undefined, "auto", "heartbeat");
  await tick();
  const root = "native-root" as AgentRef;
  type Beat = { id: number; tool_call_id: string; elapsed_ms: number };
  // Replayable heartbeats: the latest one per call.
  const progress = (): Beat[] => runtime.events.read(turn.id, 0, new Set(["activity"])).events.filter((event) => event.type === "tool.progress")
    .map((event) => ({ id: event.id, ...(event.data as { tool_call_id: string; elapsed_ms: number }) }));
  // Every heartbeat as published, as a live subscriber sees it.
  const published = new Map<number, Beat>();
  jest.useFakeTimers();
  const unsubscribe = runtime.events.subscribe(turn.id, () => { for (const beat of progress()) published.set(beat.id, beat); });
  const live = () => [...published.values()];
  try {
    await sink({ type: "tool.call.started", agentRef: root, callRef: "slow", tool: "sc_search_web" });
    jest.advanceTimersByTime(3_000);
    await sink({ type: "tool.call.started", agentRef: root, callRef: "parallel", tool: "bash" });
    jest.advanceTimersByTime(9_000);
    await sink({ type: "tool.call.completed", agentRef: root, callRef: "slow", tool: "sc_search_web", status: "ok", output: "done" });
    jest.advanceTimersByTime(10_000);
    const slow = store.publicRef(turn.id, "call", "slow"), parallel = store.publicRef(turn.id, "call", "parallel");
    expect(live().filter((beat) => beat.tool_call_id === slow).map((beat) => beat.elapsed_ms)).toEqual([5_000, 10_000]);
    // Started 3 s later, it counts from its own start: 19 s later it has had beats at 8, 13 and 18 s of turn time.
    expect(live().filter((beat) => beat.tool_call_id === parallel).map((beat) => beat.elapsed_ms)).toEqual([5_000, 10_000, 15_000]);
    // Replay keeps only the latest heartbeat of each call, however long it runs.
    expect(progress().map((beat) => [beat.tool_call_id, beat.elapsed_ms])).toEqual([[slow, 10_000], [parallel, 15_000]]);
    expect(RuntimeAgentEventSchema.parse(runtime.events.read(turn.id, 0, new Set(["activity"])).events.find((event) => event.type === "tool.progress")?.data))
      .toMatchObject({ type: "tool.progress", tool: "sc_search_web", tool_call_id: slow });
    // The default stream has no heartbeat.
    expect(runtime.events.read(turn.id, 0).events.map((event) => event.type)).not.toContain("tool.progress");
    // The turn ends with "parallel" still running: no heartbeat after turn.finished.
    release(completed("done"));
    await runtime.waitForIdle();
    const count = published.size;
    jest.advanceTimersByTime(20_000);
    expect(published.size).toBe(count);
    expect(runtime.events.read(turn.id, 0, new Set(["activity"])).events.at(-1)?.type).toBe("turn.finished");
    // Once its stream leaves the cache, a stopped heartbeat cannot bring the turn's stream back.
    runtime.events.forget([turn.id]);
    jest.advanceTimersByTime(30_000);
    expect(runtime.events.has(turn.id)).toBe(false);
  } finally {
    unsubscribe();
    jest.useRealTimers();
    release(completed("done"));
    await runtime.waitForIdle();
    store.close();
  }
});

test("public event mapping preserves text, tool, lineage and compaction without native references", async () => {
  const store = setup();
  let sink!: EventSink;
  let release!: (outcome: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { release = resolve; });
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, accept) => {
    sink = accept;
    return pending;
  } }), "boot");
  const turn = runtime.submit("hi", undefined, "auto", "events");
  await tick();
  const root = "native-root" as AgentRef;
  const child = "native-child" as AgentRef;
  const message = "native-message" as MessageRef;
  const inputs: AdapterEvent[] = [
    { type: "assistant.text.delta", agentRef: root, messageRef: message, partRef: "native-part", text: "hel" },
    { type: "assistant.text.delta", agentRef: root, messageRef: message, partRef: "native-part", text: "lo" },
    { type: "assistant.text.completed", agentRef: root, messageRef: message, partRef: "native-part", text: "hello" },
    { type: "subagent.started", agentRef: child, parentRef: root },
    { type: "subagent.text.completed", agentRef: child, messageRef: "child-message" as MessageRef, partRef: "child-part", text: "child work" },
    { type: "subagent.started", agentRef: "native-grandchild" as AgentRef, parentRef: child },
    { type: "tool.call.started", agentRef: root, callRef: "native-call", tool: "shell" },
    { type: "tool.call.started", agentRef: child, callRef: "child-call", tool: "read" },
    { type: "tool.call.completed", agentRef: child, callRef: "child-call", tool: "read", status: "error", output: "safe error" },
    { type: "tool.call.completed", agentRef: root, callRef: "native-call", tool: "shell", status: "ok", output: "safe output" },
    { type: "context.compaction", agentRef: root, phase: "started", delegated: false },
    { type: "context.compaction", agentRef: root, phase: "completed", delegated: false },
    { type: "context.usage", agentRef: root, usedTokens: 1234, usableTokens: 2000 },
    { type: "approval.resolved", agentRef: root, approvalRef: "native-approval" as ApprovalRef, decision: "deny" },
    { type: "question.resolved", agentRef: root, questionRef: "native-question" as QuestionRef, resolution: "rejected" },
    { type: "usage.correlations", agentRef: root, usage: { complete: false, correlations: [{ scope: "request", id: "native-usage" }] } },
  ];
  try {
    for (const input of inputs) await sink(input);
    // A completed text part, tool or compaction is never a completed turn.
    expect(store.getTurn(turn.id)?.status).toBe("running");
    const events = runtime.events.read(turn.id, 0).events;
    expect(events.map((event) => event.type)).toEqual([
      "message.delta", "message.delta", "message.completed", "subagent.started", "subagent.text.completed", "subagent.started",
      "tool.started", "tool.started", "tool.finished", "tool.finished", "context.compaction", "context.compaction", "context.usage",
    ]);
    const data = events.map((event) => event.data as Record<string, unknown>);
    expect(data[0]).toMatchObject({ text: "hel", agent_ref: expect.any(String), message_id: expect.any(String), part_id: expect.any(String) });
    expect(data[1]).toEqual({ ...data[0], text: "lo" });
    expect(data[2]).toEqual({ ...data[0], type: "message.completed", text: "hello" });
    expect(data[3]).toMatchObject({ parent_agent_ref: data[0]?.agent_ref });
    expect(data[4]).toMatchObject({ agent_ref: data[3]?.agent_ref, text: "child work" });
    expect(data[4]?.message_id).not.toBe(data[0]?.message_id);
    expect(data[4]?.part_id).not.toBe(data[0]?.part_id);
    expect(data[5]).toMatchObject({ parent_agent_ref: data[3]?.agent_ref });
    expect(data[6]?.tool_call_id).not.toBe(data[7]?.tool_call_id);
    expect(data[8]).toMatchObject({ tool_call_id: data[7]?.tool_call_id, agent_ref: data[3]?.agent_ref, status: "error", output: "safe error" });
    expect(data[9]).toMatchObject({ tool_call_id: data[6]?.tool_call_id, agent_ref: data[0]?.agent_ref, status: "ok", output: "safe output" });
    expect(data[10]).toEqual({ type: "context.compaction", agent_ref: data[0]?.agent_ref, phase: "started" });
    expect(data[11]).toEqual({ type: "context.compaction", agent_ref: data[0]?.agent_ref, phase: "completed" });
    expect(data[12]).toEqual({ type: "context.usage", agent_ref: data[0]?.agent_ref, used_tokens: 1234, usable_tokens: 2000 });
    expect(JSON.stringify(events)).not.toContain("native-");
  } finally {
    release(completed("root answer only"));
    await runtime.waitForIdle();
  }
  expect(store.getTurn(turn.id)?.finalReply).toBe("root answer only");
  const before = runtime.events.read(turn.id, 0).events;
  await sink(inputs[0]!);
  expect(runtime.events.read(turn.id, 0).events).toEqual(before);
  expect(before.at(-1)?.type).toBe("turn.finished");
  store.close();
});

test("history pages expose tool results but never publish native cursors or message IDs", async () => {
  const store = setup();
  const thread = store.createThread();
  store.saveHandle(thread.id, "opaque");
  const received: (HistoryCursor | undefined)[] = [];
  const adapter = fakeAdapter({ history: async (handle, options) => {
    expect(String(handle)).toBe("opaque");
    received.push(options?.cursor);
    return { items: [{ ref: "native-message" as MessageRef, role: "assistant", createdAt: 1,
      content: [{ type: "text", text: "hello" }, { type: "tool", callRef: "native-call", tool: "shell", status: "ok", output: "secret" }],
      error: null }], nextCursor: options?.cursor ? null : "native-cursor" as HistoryCursor };
  } });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const first = await runtime.history(thread.id, undefined, 2);
  expect(first.items).toMatchObject([{ role: "assistant", text: "hello", model: null },
    { role: "tool", tool: "shell", status: "ok", output: "secret" }]);
  expect(JSON.stringify(first)).not.toContain("native-");
  const second = await runtime.history(thread.id, first.nextCursor!);
  expect(second.nextCursor).toBeNull();
  expect(received.map(String)).toEqual(["undefined", "native-cursor"]);
  const other = store.createThread();
  store.saveHandle(other.id, "other-native-handle");
  await expect(runtime.history(other.id, first.nextCursor!)).rejects.toThrow("History cursor is unavailable");
  store.close();
});

test("turn.finished names the last root assistant message even when its text differs from the reply", async () => {
  const store = setup();
  const root = "native-agent" as AgentRef;
  const adapter = fakeAdapter({ prompt: async (_handle, _input, accept) => {
    for (const [messageRef, text] of [["m1", "thinking"], ["m2", "answer "]] as const) {
      await accept({ type: "assistant.text.completed", agentRef: root, messageRef: messageRef as MessageRef, partRef: `${messageRef}-p`, text });
    }
    return completed("answer");
  } });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await runtime.waitForIdle();
  const events = runtime.events.read(turn.id, 0).events;
  const last = events.filter((event) => event.type === "message.completed").at(-1)?.data as { message_id: string };
  expect(events.at(-1)?.data).toMatchObject({ type: "turn.finished", final_message_id: last.message_id });
  store.close();
});

test("public turn errors expose only closed public codes", () => {
  const store = setup();
  const turn = store.register("hi", undefined, "auto", "turns.create", "key", "boot").turn;
  store.startTurn(turn.id);
  store.finish(turn.id, "failed", null, "The agent service returned an invalid response.", "protocol_error");
  expect(RuntimeTurnSchema.parse(publicTurn(store.getTurn(turn.id)!)).error).toEqual(
    { code: "internal", message: "The agent service returned an invalid response." });
  store.close();
});

test("rejected schedule time cancels native work without releasing the thread and overrides late outcomes", async () => {
  for (const throws of [false, true]) {
    const store = setup();
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let signal: AbortSignal | undefined;
    const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, _sink, abort) => {
      signal = abort; started(); await waiting;
      if (throws) throw new Error("Native cancellation failed");
      return completed("Created a fallback");
    } }), "boot");
    const turn = runtime.submit("0 minutes", undefined, "auto", "invalid");
    await ready;
    runtime.rejectScheduleTime(turn.id, { reason: "positive_minutes", minimumMinutes: 5 });
    expect(signal?.aborted).toBe(true);
    expect(store.getThread(turn.threadId)?.activeTurnId).toBe(turn.id);
    expect(() => runtime.submit("15 minutes", turn.threadId, "auto", "early")).toThrow();
    release();
    await runtime.waitForIdle();
    const ended = RuntimeTurnSchema.parse(publicTurn(store.getTurn(turn.id)!));
    expect(ended).toMatchObject({ status: "failed", error: { code: "schedule_time_invalid" } });
    expect(ended.error?.message).toContain("positive whole number");
    expect(ended.error?.message).toContain("Earlier completed operations");
    expect(runtime.events.read(turn.id, 0).events.at(-1)?.data).toMatchObject({ turn: ended });
    expect(store.getThread(turn.threadId)?.activeTurnId).toBeNull();
    store.close();
  }
});

test("rejected-time history uses only existing message fields, paginates once and survives restart", async () => {
  for (const input of ["0 minutes", "0分钟后提醒我喝水"]) {
    const store = setup();
    const userRef = "native-user" as MessageRef, assistantRef = "native-assistant" as MessageRef;
    const adapter = fakeAdapter({
      prompt: async (_handle, _input, sink) => {
        for (const [ref, role, text] of [[userRef, "user", input], [assistantRef, "assistant", "Created a fallback"]] as const) {
          await sink({ type: "trace.part", agentRef: "root" as AgentRef, messageRef: ref, partRef: `${role}-text`,
            role, createdAt: 1, position: 0, delegationCallRef: null, content: { type: "text", text } });
        }
        runtime.rejectScheduleTime(turn.id, { reason: "positive_minutes", minimumMinutes: 5 });
        return completed("Created a fallback");
      },
      history: async (_handle, query) => query?.cursor
        ? { items: [{ ref: userRef, role: "user", createdAt: 1, content: [{ type: "text", text: input }], error: null }], nextCursor: null }
        : { items: [{ ref: assistantRef, role: "assistant", model: null, createdAt: 2,
          content: [{ type: "text", text: "Created a fallback" }, { type: "tool", callRef: "call", tool: "sc_schedule", status: "error", output: "Invalid time" }], error: null }],
          nextCursor: "older" as HistoryCursor },
    });
    const runtime = new RuntimeExecution(store, adapter, "boot");
    const turn = runtime.submit(input, undefined, "auto", "invalid-history");
    await runtime.waitForIdle();
    const full = await runtime.history(turn.threadId);
    expect(RuntimeHistoryPageSchema.safeParse({ items: full.items, next_cursor: full.nextCursor }).success).toBe(true);
    expect(full.items.filter((item) => item.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(full)).not.toContain("Created a fallback");
    expect(full.items.map((item) => item.role)).toEqual(["user", "assistant", "tool"]);
    expect(full.items[1]).toMatchObject({ text: store.getTurn(turn.id)?.error });
    const paged = [];
    let cursor: string | undefined;
    do {
      const page = await runtime.history(turn.threadId, cursor, 1);
      paged.unshift(...page.items);
      cursor = page.nextCursor ?? undefined;
      expect(paged.length).toBeLessThanOrEqual(full.items.length);
    } while (cursor);
    expect(paged).toEqual(full.items);
    const home = homes.at(-1)!;
    store.close();
    const reopened = new RuntimeStore(home);
    expect(await new RuntimeExecution(reopened, adapter, "restarted").history(turn.threadId)).toEqual(full);
    reopened.close();
  }
});

const scheduleTimeRejectionCases: { issue: InputTimeIssue; en: string; zh: string }[] = [
  { issue: { reason: "positive_minutes", minimumMinutes: 5 }, en: "positive whole number", zh: "大于 0 的整数" },
  { issue: { reason: "interval", minimumMinutes: 7 }, en: "at least 7 minutes", zh: "至少为 7 分钟" },
  { issue: { reason: "frequency", minimumMinutes: 9 }, en: "every 9 minutes", zh: "至少为 9 分钟" },
  { issue: { reason: "horizon", minimumMinutes: 5 }, en: "within 366 days", zh: "366 天以内" },
];
for (const { issue, en, zh } of scheduleTimeRejectionCases) {
  test.each([
    ["Chinese", "明天9点提醒我"],
    ["English", "Remind me tomorrow at 9"],
  ] as const)(`time rejection explains the constraint and prior effects in terminal events and restored history (${issue.reason}, %s)`, async (language, input) => {
    const store = setup();
    const ref = "user-input" as MessageRef;
    const adapter = fakeAdapter({
      prompt: async (_handle, _input, sink) => {
        await sink({ type: "trace.part", agentRef: "root" as AgentRef, messageRef: ref, partRef: "user-text",
          role: "user", createdAt: 1, position: 0, delegationCallRef: null, content: { type: "text", text: input } });
        runtime.rejectScheduleTime(turn.id, issue);
        runtime.rejectScheduleTime(turn.id, { reason: "positive_minutes", minimumMinutes: 5 });
        return completed("Untrusted alternate result");
      },
      history: async () => ({ items: [{ ref, role: "user", createdAt: 1, error: null,
        content: [{ type: "text", text: input }] }], nextCursor: null }),
    });
    const runtime = new RuntimeExecution(store, adapter, "reason-feedback");
    const turn = runtime.submit(input, undefined, "auto", "reason");
    await runtime.waitForIdle();
    const outcome = publicTurn(store.getTurn(turn.id)!);
    const chinese = language === "Chinese";
    expect(outcome).toMatchObject({ status: "failed", error: { code: "schedule_time_invalid" } });
    expect(outcome.error?.message).toContain(chinese ? zh : en);
    expect(outcome.error?.message).toContain(chinese ? "本次提交" : "submitted reminder");
    expect(outcome.error?.message).toContain(chinese ? "此前已完成的操作" : "Earlier completed operations");
    if (issue.reason !== "positive_minutes") expect(outcome.error?.message).not.toContain(chinese ? "大于 0" : "positive whole");
    expect(runtime.events.read(turn.id, 0).events.at(-1)?.data).toMatchObject({ turn: outcome });
    const history = await runtime.history(turn.threadId);
    expect(history.items.filter((item) => item.role === "assistant")).toMatchObject([{ text: outcome.error?.message }]);
    store.close();
    const reopened = new RuntimeStore(homes.at(-1)!);
    expect(await new RuntimeExecution(reopened, adapter, "after-restart").history(turn.threadId)).toEqual(history);
    reopened.close();
  });
}
