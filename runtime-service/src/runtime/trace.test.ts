// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { A2uiSurfaceSchema, RuntimeTracePageSchema, type RuntimeTraceItem } from "@superclaw/contracts";
import { AdapterError } from "../adapter/errors";
import card from "../../../shared/contracts/fixtures/a2ui/card.json";
import uuidCarousel from "../../../shared/contracts/fixtures/a2ui/uuid-carousel.json";
import type { AdapterEvent, AgentAdapter, AgentRef, MessageRef, ThreadHandle, TraceMessage } from "../adapter/types";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter } from "./testing/fake-adapter";

const home = mkdtempSync(join(tmpdir(), "runtime-trace-"));
const stores: RuntimeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); rmSync(home, { recursive: true, force: true }); });
const agent = (value: string) => value as AgentRef;
const message = (value: string) => value as MessageRef;
const event = (value: AdapterEvent) => value;
const nativeCall = { model: null, tokens: null, finishReason: null, callError: null, reasoningEffort: null, firstOutputMs: null };
const toolFacts = { outputTruncated: null, errorKind: null };

test.each(["none", "display", "assets"])("tool trace recovers optional display metadata after replay loss and restart (%s)", async (mode) => {
  const withUi = mode !== "none";
  const store = new RuntimeStore(home);
  stores.push(store);
  const a2ui = A2uiSurfaceSchema.parse(mode === "assets" ? uuidCarousel : card);
  const imageAssets = [{ id: "12345678-1234-4234-8234-123456789abc", asset_type: "IMAGE" as const, original_filename: "photo.jpg" }];
  const content = { type: "tool" as const, callRef: "ui-call", tool: "sc_ui_card", status: "ok" as const, output: "Readable summary", ...(withUi ? { a2ui } : {}),
    ...(mode === "assets" ? { imageAssets } : {}) };
  const adapter = fakeAdapter({ traceMessage: async () => ({ role: "assistant", createdAt: 2000, ...nativeCall,
    parts: [{ ref: "ui-part", content: { ...content, input: null, ...toolFacts }, startedAt: 2000, finishedAt: 2001 }] }),
    prompt: async (_handle, _input, sink) => {
      await sink({ type: "trace.part", agentRef: agent("root"), messageRef: message("ui-message"), partRef: "ui-part",
        role: "assistant", createdAt: 2000, position: 0, delegationCallRef: null, content });
      return completed("done");
    } });
  const execution = new RuntimeExecution(store, adapter, "boot");
  const turn = execution.submit("input", undefined, "auto", "ui");
  await execution.waitForIdle();
  store.close();
  stores.splice(stores.indexOf(store), 1);
  const restored = new RuntimeStore(home);
  stores.push(restored);
  const runtime = new RuntimeExecution(restored, adapter, "restart");
  const api = runtimeHttp({ store: restored, execution: runtime, token: "token", userid: "user", bootId: "restart",
    adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const response = await api(new Request(`http://localhost/v1/workspaces/default/turns/${turn.id}/trace`, { headers: { authorization: "Bearer token" } }));
  expect(response.status).toBe(200);
  const page = RuntimeTracePageSchema.parse(await response.json());
  const tool = page.items.find((item) => item.role === "tool");
  expect(tool).toMatchObject({ output: "Readable summary", ...(withUi ? { a2ui } : {}) });
  if (!withUi) expect(tool).not.toHaveProperty("a2ui");
  if (mode === "assets") expect(tool).toHaveProperty("image_assets", imageAssets);
  else expect(tool).not.toHaveProperty("image_assets");
});

test("the trace gives each model call's finish reason and, on request, the turn and every approval with its decision", async () => {
  const store = new RuntimeStore(home);
  stores.push(store);
  const root = agent("root");
  const content = { type: "tool" as const, callRef: "call", tool: "bash", status: "ok" as const, output: "done" };
  const adapter = fakeAdapter({
    traceMessage: async () => ({ role: "assistant", createdAt: 2000, ...nativeCall, finishReason: "tool-calls",
      parts: [{ ref: "part", content: { ...content, input: null, ...toolFacts }, startedAt: 2000, finishedAt: 2001 }] }),
    replyApproval: async () => {},
    prompt: async (_handle, _input, sink) => {
      await sink({ type: "trace.part", agentRef: root, messageRef: message("m"), partRef: "part", role: "assistant", createdAt: 2000,
        position: 0, delegationCallRef: null, content });
      await sink({ type: "approval.requested", approvalRef: "native-1" as never, agentRef: root, permission: "bash", patterns: ["ls"], callRef: "call" });
      await sink({ type: "approval.requested", approvalRef: "native-2" as never, agentRef: root, permission: "edit", patterns: [], callRef: null });
      while (execution.pendingApprovals(turn.id).length < 2) await Bun.sleep(2);
      await execution.replyApproval(turn.id, execution.pendingApprovals(turn.id)[0]!.id, "once");
      return completed("done");
    } });
  const execution = new RuntimeExecution(store, adapter, "boot");
  const turn = execution.submit("input", undefined, "auto", "audit");
  await execution.waitForIdle();
  const api = runtimeHttp({ store, execution, token: "token", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const read = async (query: string) => RuntimeTracePageSchema.parse(await (await api(new Request(
    `http://localhost/v1/workspaces/default/turns/${turn.id}/trace${query}`, { headers: { authorization: "Bearer token" } }))).json());
  const plain = await read("");
  expect(plain.items.find((item) => item.role === "tool")).toMatchObject({ finish_reason: "tool-calls" });
  expect(plain.items.find((item) => item.role === "user")).not.toHaveProperty("finish_reason");
  expect(plain).not.toHaveProperty("turn");
  expect(plain).not.toHaveProperty("approvals");
  const audited = await read("?include=turn,approvals");
  expect(audited.turn).toMatchObject({ id: turn.id, status: "completed", error: null });
  expect(audited.approvals?.map((item) => [item.permission, item.status, item.decision])).toEqual([["bash", "answered", "once"], ["edit", "closed", null]]);
  expect(audited.approvals?.[0]?.tool_call_id).toBe(audited.items.find((item) => item.role === "tool")?.tool_call_id as string);
  expect(JSON.stringify(audited)).not.toContain("native-");
});

test("turn and child trace survive replay loss and restart; repeated child is scoped to its call", async () => {
  const store = new RuntimeStore(home);
  stores.push(store);
  let call = 0;
  const nativeMessages = new Map<string, Omit<TraceMessage, "parts"> & { parts: TraceMessage["parts"][number][] }>();
  const adapter = fakeAdapter({ createThread: async () => "root" as ThreadHandle,
    traceMessage: async (_handle, _agent, ref) => {
      const found = nativeMessages.get(ref);
      if (!found) throw new Error("Native message missing");
      return found;
    },
    prompt: async (_handle, _input, sink) => {
      const emit = async (item: AdapterEvent) => {
        if (item.type === "trace.part") {
          const current = nativeMessages.get(item.messageRef) ?? { role: item.role, createdAt: item.createdAt, ...nativeCall, parts: [] };
          const index = current.parts.findIndex((part) => part.ref === item.partRef);
          const content = item.content.type === "tool" ? { ...item.content, input: { command: "echo hello" }, ...toolFacts } : item.content;
          const part = { ref: item.partRef, content,
            startedAt: item.content.type === "tool" ? item.createdAt + 1 : null,
            finishedAt: item.content.type === "tool" && item.content.status === "ok" ? item.createdAt + 5 : null };
          if (index >= 0) current.parts[index] = part;
          else current.parts.push(part);
          nativeMessages.set(item.messageRef, current);
        }
        await sink(item);
      };
      const current = ++call;
      const now = Date.now() + 1000;
      const rootMessage = message(`root-message-${current}`);
      const task = `call-${current}`;
      await emit(event({ type: "trace.part", agentRef: agent("root"), messageRef: rootMessage,
        partRef: `root-text-${current}`, role: "assistant", createdAt: now, position: 0,
        delegationCallRef: null, content: { type: "text", text: `before ${current}` } }));
      await emit(event({ type: "trace.part", agentRef: agent("root"), messageRef: rootMessage,
        partRef: `root-task-${current}`, role: "assistant", createdAt: now, position: 1,
        delegationCallRef: null, content: { type: "tool", tool: "task", callRef: task, status: "running", output: "" } }));
      await emit(event({ type: "trace.delegation", agentRef: agent("root"), messageRef: rootMessage,
        callRef: task, childRef: agent("reused-child"), parentDelegationCallRef: null }));
      for (let i = 0; i < 3; i++) await emit(event({ type: "trace.part", agentRef: agent("reused-child"),
        messageRef: message(`child-message-${current}-${i}`), partRef: `child-part-${current}-${i}`,
        role: "assistant", createdAt: now + i + 1, position: 0, delegationCallRef: task,
        content: { type: "text", text: `child ${current}:${i}` } }));
      await emit(event({ type: "trace.part", agentRef: agent("root"), messageRef: rootMessage,
        partRef: `root-task-${current}`, role: "assistant", createdAt: now, position: 1,
        delegationCallRef: null, content: { type: "tool", tool: "task", callRef: task, status: "ok", output: `summary ${current}` } }));
      return completed(`done ${current}`);
    } });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const first = runtime.submit("input one", undefined, "auto", "key-one");
  await runtime.waitForIdle();
  const second = runtime.submit("input two", first.threadId, "auto", "key-two");
  await runtime.waitForIdle();
  store.close();
  stores.splice(stores.indexOf(store), 1);
  const restoredStore = new RuntimeStore(home);
  stores.push(restoredStore);
  const reopened = new RuntimeExecution(restoredStore, adapter, "next-boot");
  const api = runtimeHttp({ store: restoredStore, execution: reopened, token: "token", userid: "user", bootId: "next-boot",
    adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const send = (path: string, token = "token") => api(new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } }));
  const path = `/v1/workspaces/default/turns/${first.id}/trace`;
  expect((await send(path, "wrong")).status).toBe(401);
  expect((await send(`/v1/workspaces/default/turns/${first.id}/events`)).status).toBe(410);
  const firstPage = RuntimeTracePageSchema.parse(await (await send(`${path}?limit=2`)).json());
  expect(firstPage.items.map((item) => item.role)).toEqual(["user", "assistant"]);
  expect(firstPage.items[0]).toMatchObject({ role: "user", created_at: first.createdAt, started_at: null, finished_at: null });
  expect(firstPage.items[1]).toMatchObject({ role: "assistant", started_at: null, finished_at: null });
  expect(firstPage.next_cursor).not.toBeNull();
  const secondPage = RuntimeTracePageSchema.parse(await (await send(`${path}?limit=2&cursor=${firstPage.next_cursor}`)).json());
  const delegation = secondPage.items[0]!;
  expect(delegation).toMatchObject({ role: "delegation", status: "ok", summary: "summary 1", child_status: "unknown" });
  if (delegation.role !== "delegation") throw new Error("Missing delegation");
  expect(delegation.input).toEqual({ command: "echo hello" });
  expect(typeof delegation.created_at).toBe("string");
  if (delegation.started_at === null || delegation.finished_at === null) throw new Error("Missing tool timing");
  expect(Date.parse(delegation.finished_at) - Date.parse(delegation.started_at)).toBe(4);
  const another = RuntimeTracePageSchema.parse(await (await send(`/v1/workspaces/default/turns/${second.id}/trace`)).json());
  expect(another.items.find((item) => item.role === "delegation")).toMatchObject({ child_ref: delegation.child_ref });
  const childPath = `${path}?delegation_id=${delegation.delegation_id}`;
  const children: string[] = [];
  let cursor: string | null = null;
  let childCursor: string | null = null;
  do {
    const response = RuntimeTracePageSchema.parse(await (await send(`${childPath}&limit=2${cursor ? `&cursor=${cursor}` : ""}`)).json());
    children.push(...response.items.map((item) => item.role === "assistant" ? item.text : "unexpected"));
    cursor = response.next_cursor;
    childCursor ??= cursor;
  } while (cursor);
  expect(children).toEqual(["child 1:0", "child 1:1", "child 1:2"]);
  const checkDb = new Database(join(home, "runtime", "runtime.db"));
  expect(checkDb.query("PRAGMA table_info(trace_parts)").all()
    .map((column) => (column as { name: string }).name)).not.toContain("content");
  checkDb.close();
  const missing = nativeMessages.get("child-message-1-0")!;
  nativeMessages.delete("child-message-1-0");
  expect((await send(childPath)).status).toBe(502);
  nativeMessages.set("child-message-1-0", missing);
  expect((await send(`/v1/workspaces/default/turns/${second.id}/trace?delegation_id=${delegation.delegation_id}`)).status).toBe(404);
  expect((await send(`${childPath}&cursor=${firstPage.next_cursor}`)).status).toBe(410);
  expect(childCursor).not.toBeNull();
  expect((await send(`${path}?cursor=${childCursor}`)).status).toBe(410);
  expect((await send(`${path}?cursor=${crypto.randomUUID()}`)).status).toBe(410);
  for (const query of ["cursor=", "delegation_id=", "delegation_id=native-child", "delegation_id=123&delegation_id=456",
    "limit=0", "limit=101", "limit=2&limit=3", "other=x"]) {
    expect((await send(`${path}?${query}`)).status).toBe(400);
  }
  expect(JSON.stringify(await (await send(path)).json())).not.toMatch(/root-message|reused-child|child-message/);
  await reopened.deleteThread(first.threadId);
  expect((await send(path)).status).toBe(404);
}, 15_000);

test("tool items carry their call's metadata, whether their output was cut, and how they failed", async () => {
  const store = new RuntimeStore(home);
  stores.push(store);
  const root = agent("root");
  const tool = (callRef: string, status: "ok" | "error") => ({ type: "tool" as const, callRef, tool: "bash", status, output: "out" });
  const facts: Record<string, typeof toolFacts | { outputTruncated: boolean | null; errorKind: "interrupted" | "failed" | null }> = {
    denied: { outputTruncated: null, errorKind: "failed" }, expired: { outputTruncated: null, errorKind: "failed" },
    aborted: { outputTruncated: null, errorKind: "interrupted" }, broken: { outputTruncated: null, errorKind: "failed" },
    fine: { outputTruncated: true, errorKind: null } };
  const calls = Object.keys(facts);
  const adapter = fakeAdapter({
    traceMessage: async (_handle, _agent, ref) => ref === "tools"
      ? { role: "assistant", createdAt: 1000, ...nativeCall, finishReason: "tool-calls", reasoningEffort: "high", firstOutputMs: 300,
          callError: { code: "upstream_rate_limited", message: "Too many requests" },
          parts: calls.map((call, index) => ({ ref: call, content: { ...tool(call, call === "fine" ? "ok" : "error"), input: null, ...facts[call]! },
            startedAt: 1000 + index, finishedAt: 1100 })) }
      : { role: "assistant", createdAt: 2000, ...nativeCall, finishReason: "stop", parts: [{ ref: "reply", content: { type: "text", text: "done" },
          startedAt: 2100, finishedAt: 2200 }] },
    replyApproval: async () => {},
    prompt: async (_handle, _input, sink) => {
      for (const [position, call] of calls.entries()) await sink({ type: "trace.part", agentRef: root, messageRef: message("tools"), partRef: call,
        role: "assistant", createdAt: 1000, position, delegationCallRef: null, content: tool(call, call === "fine" ? "ok" : "error") });
      await sink({ type: "trace.part", agentRef: root, messageRef: message("final"), partRef: "reply", role: "assistant", createdAt: 2000,
        position: 0, delegationCallRef: null, content: { type: "text", text: "done" } });
      for (const call of ["denied", "expired", "broken"]) {
        await sink({ type: "approval.requested", approvalRef: `native-${call}` as never, agentRef: root, permission: "bash", patterns: [], callRef: call });
      }
      while (execution.pendingApprovals(turn.id).length < 3) await Bun.sleep(2);
      const [denied, expired, broken] = store.turnApprovals(turn.id); // in the order requested
      await execution.replyApproval(turn.id, denied!.id, "deny");
      store.resolveApproval(turn.id, expired!.id, "expired", "deny");
      await execution.replyApproval(turn.id, broken!.id, "once");
      return completed("done");
    } });
  const execution = new RuntimeExecution(store, adapter, "boot");
  const turn = execution.submit("input", undefined, "auto", "tools");
  await execution.waitForIdle();
  const page = RuntimeTracePageSchema.parse({ items: (await execution.trace(turn.id, null, 20))?.items, next_cursor: null });
  const items = page.items.filter((item) => item.role === "tool");
  expect(items.map((item) => [item.error_kind, item.output_truncated])).toEqual([
    ["denied", null], ["denied", null], ["interrupted", null], ["failed", null], [null, true]]);
  for (const item of items) expect(item).toMatchObject({ reasoning_effort: "high", first_output_ms: 300,
    call_error: { code: "upstream_rate_limited", message: "Too many requests" } });
  expect(page.items.find((item) => item.role === "assistant")).toMatchObject({ call_error: null, reasoning_effort: null, first_output_ms: null });
});

/**
 * One turn per call on the same thread, each delegating to the same child: the root's task call, the child's input
 * (its start message, unless `input` is false) and a child reply. `during` runs while the turn is running.
 */
function delegatingThread(options: { childOutcome?: AgentAdapter["childOutcome"]; taskStatus?: "running" | "ok" | "error"; input?: boolean;
  during?: (execution: RuntimeExecution, turnId: string) => Promise<void> } = {}) {
  const store = new RuntimeStore(home);
  stores.push(store);
  const natives = new Map<string, Omit<TraceMessage, "parts"> & { parts: TraceMessage["parts"][number][] }>();
  let count = 0;
  const adapter = fakeAdapter({ createThread: async () => "root" as ThreadHandle,
    traceMessage: async (_handle, _agent, ref) => {
      const found = natives.get(ref);
      if (!found) throw new Error("Native message missing");
      return found;
    },
    ...(options.childOutcome ? { childOutcome: options.childOutcome } : {}),
    prompt: async (_handle, _input, sink) => {
      const n = ++count;
      const emit = async (item: Extract<AdapterEvent, { type: "trace.part" }>) => {
        const content = item.content.type === "tool" ? { ...item.content, input: null, ...toolFacts } : item.content;
        natives.set(item.messageRef, { role: item.role, createdAt: item.createdAt, ...nativeCall,
          parts: [{ ref: item.partRef, content, startedAt: item.createdAt, finishedAt: null }] });
        await sink(item);
      };
      const now = 10_000 * n;
      await emit({ type: "trace.part", agentRef: agent("root"), messageRef: message(`root-${n}`), partRef: `task-${n}`, role: "assistant",
        createdAt: now, position: 0, delegationCallRef: null,
        content: { type: "tool", tool: "task", callRef: `call-${n}`, status: options.taskStatus ?? "ok", output: `summary ${n}` } });
      await sink({ type: "trace.delegation", agentRef: agent("root"), messageRef: message(`root-${n}`), callRef: `call-${n}`,
        childRef: agent("child"), parentDelegationCallRef: null });
      if (options.input !== false) await emit({ type: "trace.part", agentRef: agent("child"), messageRef: message(`child-in-${n}`),
        partRef: `child-in-part-${n}`, role: "user", createdAt: now + 1, position: 0, delegationCallRef: `call-${n}`,
        content: { type: "text", text: `do ${n}` } });
      await emit({ type: "trace.part", agentRef: agent("child"), messageRef: message(`child-out-${n}`), partRef: `child-out-part-${n}`,
        role: "assistant", createdAt: now + 2, position: 0, delegationCallRef: `call-${n}`, content: { type: "text", text: `did ${n}` } });
      await options.during?.(execution, turnIds[n - 1]!);
      return completed(`done ${n}`);
    } });
  const execution = new RuntimeExecution(store, adapter, "boot");
  const turnIds: string[] = [];
  const run = async (threadId?: string) => {
    const turn = execution.submit("input", threadId, "auto", `key-${turnIds.length}`);
    turnIds.push(turn.id);
    await execution.waitForIdle();
    return turn;
  };
  const delegation = async (turnId: string) => {
    const item = RuntimeTracePageSchema.parse({ items: (await execution.trace(turnId, null, 20))?.items, next_cursor: null }).items.find((value) => value.role === "delegation");
    if (item?.role !== "delegation") throw new Error("Missing delegation");
    return item;
  };
  return { store, adapter, execution, run, delegation };
}

const childTokens = { input: 10, output: 5, reasoning: 1, cacheRead: 100, cacheWrite: 0, complete: true };

test("each delegation reads the child only from its own start message up to the next delegation's", async () => {
  const reads: [string, string, string[], number][] = [];
  const { run, delegation, execution } = delegatingThread({ childOutcome: async (_handle, child, start, others, max) => {
    reads.push([child, start, [...others], max]);
    return start === "child-in-1" ? { outcome: "completed", error: null, tokens: childTokens }
      : { outcome: "failed", error: { code: "upstream_rate_limited", message: "Too many requests" }, tokens: null };
  } });
  const first = await run();
  const second = await run(first.threadId);
  const one = await delegation(first.id);
  const two = await delegation(second.id);
  expect(one).toMatchObject({ child_status: "completed", child_error: null,
    child_tokens: { input: 10, output: 5, reasoning: 1, cache_read: 100, cache_write: 0, complete: true } });
  expect(two).toMatchObject({ child_status: "failed", child_tokens: null,
    child_error: { code: "upstream_rate_limited", message: "Too many requests" } });
  expect(two.child_ref).toBe(one.child_ref);
  expect(reads).toEqual([["child", "child-in-1", ["child-in-2"], 1000], ["child", "child-in-2", ["child-in-1"], 1000]]);
  const scoped = await execution.trace(second.id, two.delegation_id, 20);
  expect(scoped?.items[0]).toMatchObject({ role: "user", text: "do 2" });
});

test.each([
  ["completed", "error", "completed"], ["failed", "ok", "failed"], ["cancelled", "ok", "cancelled"],
  ["unfinished", "ok", "unknown"], ["unfinished", "error", "unknown"],
] as const)("a child outcome %s with a %s call reads as %s after the turn", async (outcome, taskStatus, expected) => {
  const error = outcome === "failed" ? { code: "upstream_timeout" as const, message: "Timed out" }
    : outcome === "cancelled" ? { code: "execution_interrupted" as const, message: "Interrupted" } : null;
  const { run, delegation } = delegatingThread({ taskStatus, childOutcome: async () => ({ outcome, error, tokens: null }) });
  const item = await delegation((await run()).id);
  expect(item).toMatchObject({ status: taskStatus, child_status: expected, error_kind: taskStatus === "error" ? "failed" : null,
    child_error: error && { code: outcome === "failed" ? "upstream_timeout" : "interrupted", message: error.message } });
});

test("an unfinished child is running only while its turn and call run, and unknown once a restart ended the turn", async () => {
  let running: RuntimeTraceItem | undefined;
  let turnId = "";
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { run, adapter } = delegatingThread({ taskStatus: "running",
    childOutcome: async () => ({ outcome: "unfinished", error: null, tokens: null }),
    during: async (execution, id) => {
      turnId = id;
      running = (await execution.trace(id, null, 20))?.items.find((item) => item.role === "delegation");
      await held;
    } });
  const done = run();
  while (!running) await Bun.sleep(2);
  expect(running).toMatchObject({ child_status: "running" });
  // A second store on the same data root is what the next boot sees: the running turn is interrupted_unconfirmed.
  const restarted = new RuntimeStore(home);
  stores.push(restarted);
  expect(restarted.getTurn(turnId)?.status).toBe("interrupted_unconfirmed");
  const page = await new RuntimeExecution(restarted, adapter, "next-boot").trace(turnId, null, 20);
  expect(page?.items.find((item) => item.role === "delegation")).toMatchObject({ status: "running", child_status: "unknown" });
  release();
  await done;
});

test("a delegation without a start message is running while its call runs, without reading the child", async () => {
  let childReads = 0;
  let running: RuntimeTraceItem | undefined;
  const { run } = delegatingThread({ taskStatus: "running", input: false,
    childOutcome: async () => { childReads++; return { outcome: "completed", error: null, tokens: null }; },
    during: async (execution, turnId) => { running = (await execution.trace(turnId, null, 20))?.items.find((item) => item.role === "delegation"); } });
  await run();
  expect(running).toMatchObject({ child_status: "running", child_error: null, child_tokens: null });
  expect(childReads).toBe(0);
});

test("a child the agent no longer has reads as unknown and the page is returned; other child read failures fail the page", async () => {
  let failure = new AdapterError("not_found");
  const { run, store, execution, adapter } = delegatingThread({ childOutcome: async () => { throw failure; } });
  const turn = await run();
  const api = runtimeHttp({ store, execution, token: "token", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const read = () => api(new Request(`http://localhost/v1/workspaces/default/turns/${turn.id}/trace`, { headers: { authorization: "Bearer token" } }));
  const response = await read();
  expect(response.status).toBe(200);
  expect(RuntimeTracePageSchema.parse(await response.json()).items.find((item) => item.role === "delegation"))
    .toMatchObject({ child_status: "unknown", child_error: null, child_tokens: null });
  failure = new AdapterError("transport_failed");
  expect((await read()).status).toBe(502);
});

test("an unfinished native tool has no invented end time or duration", async () => {
  const store = new RuntimeStore(home);
  stores.push(store);
  const adapter = fakeAdapter({ createThread: async () => "root" as ThreadHandle,
    traceMessage: async () => ({ role: "assistant", createdAt: 2000, ...nativeCall, parts: [
      { ref: "part", content: { type: "tool", callRef: "call", tool: "bash", status: "running", output: "", input: null, ...toolFacts },
        startedAt: 2100, finishedAt: null },
    ] }),
    prompt: async (_handle, _input, sink) => {
      await sink(event({ type: "trace.part", agentRef: agent("root"), messageRef: message("message"), partRef: "part",
        role: "assistant", createdAt: 2000, position: 0, delegationCallRef: null,
        content: { type: "tool", callRef: "call", tool: "bash", status: "running", output: "" } }));
      return completed("done");
    } });
  const execution = new RuntimeExecution(store, adapter, "boot");
  const turn = execution.submit("input", undefined, "auto", "key");
  await execution.waitForIdle();
  const page = await execution.trace(turn.id, null, 20);
  expect(page?.items.find((item) => item.role === "tool")).toMatchObject({ role: "tool", status: "running", created_at: "1970-01-01T00:00:02.000Z",
    started_at: "1970-01-01T00:00:02.100Z", finished_at: null, input: null });
});

test("Runtime volumes without trace tables fail closed instead of silently losing prior trace semantics", () => {
  const old = mkdtempSync(join(tmpdir(), "runtime-trace-old-"));
  try {
    mkdirSync(join(old, "runtime"));
    const db = new Database(join(old, "runtime", "runtime.db"));
    db.exec("PRAGMA user_version = 3");
    db.close();
    expect(() => new RuntimeStore(old)).toThrow("Runtime database unsupported_format");
  } finally { rmSync(old, { recursive: true, force: true }); }
});
