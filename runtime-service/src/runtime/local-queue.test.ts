// SPDX-License-Identifier: Apache-2.0
// Local model queue status: `model.queue` events from the LRM queue view (local model queue design, queue events).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeAgentEventSchema, RuntimeTracePageSchema, type LrmLocalQueue } from "@superclaw/contracts";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import type { QueueEvent } from "./local-queue";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter, interrupted } from "./testing/fake-adapter";
import { setLogSink } from "../log";
import type { AgentRef, EventSink, MessageRef, QueueOwner, ThreadHandle, TraceMessage, TurnOutcome } from "../adapter/types";

const homes: string[] = [];
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

type Entry = LrmLocalQueue["waiting"][number];
/** A call of the running turn answers message `m-<session>`; `ticket` names the LRM ticket. */
const entry = (session_id: string, position: number, waited_ms: number, away = false, agent = "build",
  { ticket = `t-${session_id}`, message = `m-${session_id}` } = {}): Entry =>
  ({ ticket_id: ticket, session_id, message_id: message, agent, position, waited_ms, away });

/** An LRM whose every queue read waits for the test to answer it, so each answer is exactly one read. */
function fakeLrm() {
  const pending: { resolve: (view: LrmLocalQueue) => void; reject: (error: Error) => void }[] = [];
  const lrm = {
    reads: 0,
    read: () => { lrm.reads++; return new Promise<LrmLocalQueue>((resolve, reject) => { pending.push({ resolve, reject }); }); },
    async next() { await until(() => pending.length > 0); return pending.shift()!; },
    async answer(...waiting: Entry[]) { (await lrm.next()).resolve({ limit: 1, in_flight: 1, waiting }); await tick(); },
    async fail() { (await lrm.next()).reject(new Error("connection refused")); await tick(); },
  };
  return lrm;
}

const OWNERS: Record<string, QueueOwner> = {
  "ses-root": { handle: "fixture" as ThreadHandle, agentRef: "root" as AgentRef, delegated: false },
  "ses-child": { handle: "fixture" as ThreadHandle, agentRef: "child" as AgentRef, delegated: true },
};

async function running(overrides: Parameters<typeof fakeAdapter>[0] = {}) {
  const path = mkdtempSync(join(tmpdir(), "runtime-queue-"));
  homes.push(path);
  const store = new RuntimeStore(path);
  const lrm = fakeLrm();
  let sink!: EventSink;
  let release!: (outcome: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { release = resolve; });
  const runtime = new RuntimeExecution(store, fakeAdapter({
    prompt: async (_handle, _input, accept) => { sink = accept; return outcome; },
    queueOwners: (calls) => new Map(calls.flatMap((call) => {
      const owner = OWNERS[call.sessionId];
      return owner && call.messageId === `m-${call.sessionId}` ? [[call, owner] as const] : [];
    })),
    ...overrides,
  }), "boot", { localQueue: { read: lrm.read, intervalMs: 1 } });
  const turn = runtime.submit("hi", undefined, "auto", "queue");
  await until(() => sink !== undefined);
  const events = () => runtime.events.read(turn.id, 0).events;
  const queue = () => events().filter((event) => event.type === "model.queue").map((event) => RuntimeAgentEventSchema.parse(event.data) as QueueEvent);
  return { store, lrm, runtime, turn, events, queue, sink: (...args: Parameters<EventSink>) => sink(...args),
    finish: async (result: TurnOutcome = completed("done")) => { release(result); await runtime.waitForIdle(); } };
}

test("a present root entry opens a wait with the root agent's agent_ref, and its absence ends it", async () => {
  const { lrm, queue, sink, events, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 3, 1200));
    expect(queue()).toEqual([{ type: "model.queue", agent_ref: expect.any(String), phase: "started", position: 3, waited_ms: 1200 }]);
    await lrm.answer(entry("ses-root", 3, 2300));
    await lrm.answer();
    expect(queue().slice(1)).toEqual([{ type: "model.queue", agent_ref: queue()[0]!.agent_ref, phase: "ended", position: null, waited_ms: 2300 }]);
    await sink({ type: "assistant.text.delta", agentRef: "root" as AgentRef, messageRef: "m" as never, partRef: "p" as never, text: "hi" });
    const delta = events().find((event) => event.type === "message.delta")!.data as { agent_ref: string };
    expect(delta.agent_ref).toBe(queue()[0]!.agent_ref);
    await finish();
  } finally { store.close(); }
});

test("a new position publishes one updated, an unchanged one none", async () => {
  const { lrm, queue, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 3, 100));
    await lrm.answer(entry("ses-root", 3, 200));
    await lrm.answer(entry("ses-root", 1, 300));
    await lrm.answer(entry("ses-root", 1, 400));
    expect(queue().map((event) => [event.phase, event.position, event.waited_ms])).toEqual([["started", 3, 100], ["updated", 1, 300]]);
    await finish();
  } finally { store.close(); }
});

test("a retry keeps the wait open, and the ticket of an earlier turn's call of the same session is not reported", async () => {
  const { lrm, queue, finish, store } = await running();
  const earlier = (position: number, waited: number, away: boolean) =>
    entry("ses-root", position, waited, away, "build", { ticket: "t-earlier", message: "m-earlier" });
  try {
    // A call of the previous turn left a ticket ahead of the live call.
    await lrm.answer(earlier(1, 9000, false));
    expect(queue()).toEqual([]);
    await lrm.answer(earlier(1, 9100, false), entry("ses-root", 2, 100));
    // The live call is refused with 503 and is away until its retry comes back in its place.
    await lrm.answer(earlier(1, 9200, true), entry("ses-root", 2, 200, true));
    await lrm.answer(earlier(1, 9300, true), entry("ses-root", 2, 1300));
    expect(queue().map((event) => [event.phase, event.position])).toEqual([["started", 2]]);
    await lrm.answer(earlier(1, 9400, true));
    expect(queue().map((event) => [event.phase, event.waited_ms])).toEqual([["started", 100], ["ended", 1300]]);
    await finish();
  } finally { store.close(); }
});

test("another ticket of the agent ends the wait and starts a new one, whatever its waited_ms", async () => {
  const { lrm, queue, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 2, 100));
    // The next call, or a call after LRM restarted, may already have waited longer than the last seen value.
    await lrm.answer(entry("ses-root", 1, 5000, false, "build", { ticket: "t-next" }));
    await lrm.answer(entry("ses-root", 1, 5100, false, "build", { ticket: "t-next" }));
    expect(queue().map((event) => [event.phase, event.position, event.waited_ms])).toEqual([["started", 2, 100], ["ended", null, 100], ["started", 1, 5000]]);
    await finish();
  } finally { store.close(); }
});

test("a child's entry is reported under its subagent.started agent_ref, and not before that event", async () => {
  const { lrm, queue, sink, events, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-child", 1, 100, false, "general"));
    expect(queue()).toEqual([]);
    await sink({ type: "subagent.started", agentRef: "child" as AgentRef, parentRef: "root" as AgentRef });
    // The read in flight was sent before the child's event and decides nothing for it; the next one opens the wait.
    await lrm.answer(entry("ses-child", 1, 200, false, "general"));
    await lrm.answer(entry("ses-child", 1, 300, false, "general"));
    const started = events().find((event) => event.type === "subagent.started")!.data as { agent_ref: string };
    expect(queue()).toEqual([{ type: "model.queue", agent_ref: started.agent_ref, phase: "started", position: 1, waited_ms: expect.any(Number) }]);
    await finish();
  } finally { store.close(); }
});

test("title requests and sessions without a running owner are not reported and do not end an open wait", async () => {
  const { lrm, queue, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 1, 100, false, "title"), entry("ses-other", 2, 100));
    expect(queue()).toEqual([]);
    await lrm.answer(entry("ses-root", 2, 200));
    await lrm.answer(entry("ses-root", 1, 300, false, "title"), entry("ses-root", 2, 300));
    expect(queue().map((event) => event.phase)).toEqual(["started"]);
    await finish();
  } finally { store.close(); }
});

test("a read sent before the agent's last other event neither opens, updates nor ends its wait", async () => {
  const { lrm, queue, sink, finish, store } = await running();
  try {
    let read = await lrm.next();
    await sink({ type: "assistant.text.delta", agentRef: "root" as AgentRef, messageRef: "m" as never, partRef: "p" as never, text: "a" });
    read.resolve({ limit: 1, in_flight: 1, waiting: [entry("ses-root", 1, 100)] });
    await tick();
    expect(queue()).toEqual([]);
    await lrm.answer(entry("ses-root", 2, 200));
    read = await lrm.next();
    await sink({ type: "assistant.text.delta", agentRef: "root" as AgentRef, messageRef: "m" as never, partRef: "p" as never, text: "b" });
    read.resolve({ limit: 1, in_flight: 1, waiting: [] });
    await tick();
    expect(queue().map((event) => event.phase)).toEqual(["started"]);
    await lrm.answer();
    expect(queue().map((event) => event.phase)).toEqual(["started", "ended"]);
    await finish();
  } finally { store.close(); }
});

test("a turn that ends with an open wait publishes ended before turn.finished, and a later read changes nothing", async () => {
  const { lrm, events, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 1, 100));
    const read = await lrm.next();
    await finish();
    read.resolve({ limit: 1, in_flight: 1, waiting: [entry("ses-root", 1, 5000)] });
    await tick();
    expect(events().slice(-2).map((event) => [event.type, (event.data as { phase?: string }).phase])).toEqual([["model.queue", "ended"], ["turn.finished", undefined]]);
  } finally { store.close(); }
});

test("a cancelled turn ends its open wait before turn.finished", async () => {
  const { lrm, runtime, turn, events, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 1, 100));
    const cancelling = runtime.cancelTurn(turn.id);
    await finish(interrupted());
    await cancelling;
    expect(store.getTurn(turn.id)?.status).toBe("cancelled");
    expect(events().slice(-2).map((event) => event.type)).toEqual(["model.queue", "turn.finished"]);
  } finally { store.close(); }
});

test("failing reads publish nothing and log the failure once and the recovery once", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  const { lrm, queue, finish, store } = await running();
  try {
    await lrm.answer(entry("ses-root", 1, 100));
    for (let i = 0; i < 3; i++) await lrm.fail();
    await lrm.answer(entry("ses-root", 1, 4000));
    expect(queue().map((event) => event.phase)).toEqual(["started"]);
    expect(lines.filter((line) => line.includes("lrm.local_queue_poll_failed"))).toHaveLength(1);
    const recovered = lines.filter((line) => line.includes("lrm.local_queue_poll_recovered"));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain("failures=3");
    expect(lines.join("\n")).not.toContain("connection refused");
    await finish();
  } finally { setLogSink(previous); store.close(); }
});

test("the queue is read only while a turn runs", async () => {
  const path = mkdtempSync(join(tmpdir(), "runtime-queue-"));
  homes.push(path);
  const store = new RuntimeStore(path);
  const lrm = fakeLrm();
  let release!: (outcome: TurnOutcome) => void;
  const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: () => new Promise((resolve) => { release = resolve; }) }), "boot",
    { localQueue: { read: lrm.read, intervalMs: 1 } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lrm.reads).toBe(0);
    runtime.submit("hi", undefined, "auto", "idle");
    await lrm.answer();
    await lrm.answer();
    release(completed("done"));
    await runtime.waitForIdle();
    (await lrm.next()).resolve({ limit: 1, in_flight: 0, waiting: [] });
    const reads = lrm.reads;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lrm.reads).toBe(reads);
  } finally { store.close(); }
});

// Queue waits in the trace.

const taskPart = { type: "tool" as const, tool: "task", callRef: "task-1", status: "ok" as const, output: "child summary" };
const rootMessage: TraceMessage = { role: "assistant", createdAt: 1000, model: null, tokens: null, finishReason: null,
  callError: null, reasoningEffort: null, firstOutputMs: null,
  parts: [{ ref: "p-task", content: { ...taskPart, input: null, outputTruncated: null, errorKind: null }, startedAt: 1000, finishedAt: 1001 }] };

test("the trace lists each stored wait on every page that includes queue, with the child's child_ref", async () => {
  const { lrm, store, runtime, turn, queue, sink, finish } = await running({ traceMessage: async () => rootMessage });
  try {
    await lrm.answer(entry("ses-root", 2, 300));
    await lrm.answer();
    await sink({ type: "trace.part", agentRef: "root" as AgentRef, messageRef: "m-root" as MessageRef, partRef: "p-task", role: "assistant",
      createdAt: 1000, position: 0, delegationCallRef: null, content: taskPart });
    await sink({ type: "subagent.started", agentRef: "child" as AgentRef, parentRef: "root" as AgentRef });
    await sink({ type: "trace.delegation", agentRef: "root" as AgentRef, messageRef: "m-root" as MessageRef, callRef: "task-1",
      childRef: "child" as AgentRef, parentDelegationCallRef: null });
    await lrm.answer(entry("ses-child", 1, 50));
    await lrm.answer(entry("ses-child", 1, 150));
    await finish();
    const api = runtimeHttp({ store, execution: runtime, token: "token", userid: "user", bootId: "boot",
      adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
    const read = async (query: string) => RuntimeTracePageSchema.parse(await (await api(new Request(
      `http://localhost/v1/workspaces/default/turns/${turn.id}/trace${query}`, { headers: { authorization: "Bearer token" } }))).json());
    const plain = await read("");
    expect(plain).not.toHaveProperty("queue_waits");
    const root = await read("?include=queue");
    const delegation = root.items.find((item) => item.role === "delegation");
    if (delegation?.role !== "delegation") throw new Error("the trace has no delegation");
    const [rootStarted, rootEnded, childStarted, childEnded] = queue();
    expect(root.queue_waits).toEqual([
      { agent_ref: rootStarted!.agent_ref, child_ref: null, started_at: expect.any(String), ended_at: expect.any(String),
        first_position: rootStarted!.position!, waited_ms: rootEnded!.waited_ms },
      { agent_ref: childStarted!.agent_ref, child_ref: delegation.child_ref, started_at: expect.any(String), ended_at: expect.any(String),
        first_position: childStarted!.position!, waited_ms: childEnded!.waited_ms },
    ]);
    expect((await read(`?delegation_id=${delegation.delegation_id}&include=queue`)).queue_waits).toEqual(root.queue_waits);
  } finally { store.close(); }
});

test("a turn stores its first 64 waits; later waits are published, not stored, and logged once", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  const { lrm, store, turn, queue, finish } = await running();
  try {
    for (let i = 0; i < 66; i++) {
      await lrm.answer(entry("ses-root", 1, 100));
      await lrm.answer();
    }
    await finish();
    expect(queue().filter((event) => event.phase === "started")).toHaveLength(66);
    expect(store.queueWaits.forTurn(turn.id)).toHaveLength(64);
    expect(lines.filter((line) => line.includes("turn.queue_waits_truncated"))).toHaveLength(1);
  } finally { setLogSink(previous); store.close(); }
});
