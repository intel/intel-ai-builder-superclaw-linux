// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RUNTIME_FORMAT_VERSION } from "./migrations";
import { RuntimeStore } from "./store";
import { setLogSink } from "../log";
import { completed, fakeAdapter } from "./testing/fake-adapter";
import type { AdapterEvent, EventSink, TurnOutcome } from "../adapter/types";

type ApprovalRequest = Extract<AdapterEvent, { type: "approval.requested" }>;
const asked = (ref: string, summary: string, agentRef = "root"): ApprovalRequest => ({
  type: "approval.requested", approvalRef: ref as ApprovalRequest["approvalRef"], agentRef: agentRef as ApprovalRequest["agentRef"],
  permission: summary, patterns: [], callRef: null,
});

const homes: string[] = [];
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });
const setup = () => {
  const path = mkdtempSync(join(tmpdir(), "runtime-approvals-"));
  homes.push(path);
  return { path, store: new RuntimeStore(path) };
};
const tick = async () => { for (let i = 0; i < 10; i++) await Bun.sleep(2); };
const waitForApproval = async (runtime: RuntimeExecution, turnId: string) => {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const approval = runtime.pendingApprovals(turnId)[0];
    if (approval) return approval.id;
    await Bun.sleep(2);
  }
  throw new Error("approval did not become pending");
};

test("approval is scoped to the root turn, persisted, and native reply is sent once", async () => {
  const { store } = setup();
  let request!: EventSink;
  let complete!: (result: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { complete = resolve; });
  const replies: string[] = [];
  const adapter = fakeAdapter({
    createThread: async () => "opaque-session",
    prompt: async (_handle, _input, sink) => { request = sink; return outcome; },
    replyApproval: async (ref, reply) => { replies.push(`${ref}:${reply}`); },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hello", undefined, "auto", "key");
  await tick();
  await request(asked("native-secret", "Run shell command?", "nested-agent"));
  const [approval] = runtime.pendingApprovals(turn.id);
  expect(approval).toMatchObject({ turnId: turn.id, summary: "Run shell command?: (no scope)", status: "pending" });
  expect(approval).toMatchObject({ permission: "Run shell command?", patterns: [], toolCallId: null });
  expect(approval?.agentRef).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.stringify(approval)).not.toContain("native-secret");
  expect(JSON.stringify(runtime.events.read(turn.id, 0).events)).not.toContain("native-secret");
  expect((await runtime.replyApproval(turn.id, approval!.id, "once")).decision).toBe("once");
  expect(runtime.pendingApprovals(turn.id)).toEqual([]);
  expect(replies).toEqual(["native-secret:once"]);
  expect(runtime.events.read(turn.id, 0).events.map((event) => event.type)).toEqual(["approval.requested", "approval.resolved"]);
  await expect(runtime.replyApproval(turn.id, approval!.id, "always")).rejects.toMatchObject({ code: "approval_closed" });
  complete(completed("done"));
  await runtime.waitForIdle();
  store.close();
});

test("approval exposes structured permission and the same durable tool call ID as events", async () => {
  const { store } = setup();
  let request!: EventSink;
  let complete!: (result: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { complete = resolve; });
  const adapter = fakeAdapter({ prompt: async (_handle, _input, sink) => { request = sink; return outcome; } });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hello", undefined, "auto", "key");
  await tick();
  await request({ ...asked("native-approval", "bash"), patterns: ["echo hello"], callRef: "native-call" });
  const pending = runtime.pendingApprovals(turn.id)[0]!;
  expect(pending).toMatchObject({ permission: "bash", patterns: ["echo hello"], toolCallId: expect.any(String) });
  expect(pending.toolCallId).toEqual(store.publicRef(turn.id, "call", "native-call"));
  expect(runtime.events.read(turn.id, 0).events[0]?.data).toMatchObject({ type: "approval.requested",
    tool_call_id: pending.toolCallId, permission: "bash", patterns: ["echo hello"] });
  complete(completed("done"));
  await runtime.waitForIdle();
  store.close();
});

test("every finished tool call leaves an audit record with argument names, and each approval outcome is logged with the call ID, never argument values", async () => {
  const { store } = setup();
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  try {
    let request!: EventSink;
    const { promise: outcome, resolve: complete } = Promise.withResolvers<TurnOutcome>();
    const runtime = new RuntimeExecution(store, fakeAdapter({ prompt: async (_handle, _input, sink) => { request = sink; return outcome; } }), "boot");
    const turn = runtime.submit("Private prompt", undefined, "auto", "audit");
    await tick();
    const root = "root" as ApprovalRequest["agentRef"];
    await request({ type: "tool.call.started", agentRef: root, callRef: "gated", tool: "bash",
      input: { command: "rm -rf private-path", description: "Private description" } });
    await request({ ...asked("native-approval", "bash"), patterns: ["rm -rf private-path"], callRef: "gated" });
    await runtime.replyApproval(turn.id, await waitForApproval(runtime, turn.id), "once");
    await request({ type: "tool.call.completed", agentRef: root, callRef: "gated", tool: "bash", status: "ok", output: "Private output" });
    await request({ type: "tool.call.started", agentRef: root, callRef: "plain", tool: "read",
      input: { filePath: "/workspace/private.txt", "Private key name": 1 } });
    await request({ type: "tool.call.completed", agentRef: root, callRef: "plain", tool: "read", status: "error", output: "Private error" });
    complete(completed("done"));
    await runtime.waitForIdle();
    const audit = lines.filter((line) => line.includes(" tool.call_finished "));
    expect(audit).toHaveLength(2);
    expect(audit[0]).toContain("INFO runtime tool.call_finished ");
    expect(audit[0]).toContain(`turn_id=${turn.id} thread_id=${turn.threadId} tool_call_id=${store.publicRef(turn.id, "call", "gated")}`);
    expect(audit[0]).toContain(`tool=bash status=ok arg_names="command,description"`);
    expect(audit[1]).toContain(`tool_call_id=${store.publicRef(turn.id, "call", "plain")}`);
    expect(audit[1]).toContain("tool=read status=error arg_names=filePath arg_names_dropped=1");
    const resolved = lines.filter((line) => line.includes(" approval.resolved "));
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toContain(`turn_id=${turn.id} approval_id=`);
    expect(resolved[0]).toContain(`tool_call_id=${store.publicRef(turn.id, "call", "gated")} decision=once`);
    expect(lines.join("\n")).not.toMatch(/[Pp]rivate/);
  } finally { setLogSink(previous); store.close(); }
});

test("timeout denies through Adapter, never accepts a late reply, and failed delivery retries", async () => {
  const { store } = setup();
  let request!: EventSink;
  let complete!: (result: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { complete = resolve; });
  let clock = 1000;
  let calls = 0;
  const adapter = fakeAdapter({
    createThread: async () => "opaque",
    prompt: async (_handle, _input, sink) => { request = sink; return outcome; },
    replyApproval: async (_ref, decision, denial) => {
      // The agent learns that nobody answered, not that the user said no.
      expect([decision, denial]).toEqual(["deny", { by: "timeout", waitedMs: 1000 }]);
      if (++calls === 1) throw new Error("offline");
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot", { approvalTimeoutMs: 1000, now: () => clock });
  const turn = runtime.submit("hello", undefined, "auto", "key");
  await tick();
  await request(asked("native", "Allow?"));
  const id = await waitForApproval(runtime, turn.id);
  clock = 2000;
  await expect(runtime.replyApproval(turn.id, id, "once")).rejects.toMatchObject({ code: "approval_closed" });
  await Bun.sleep(40);
  expect(store.getApproval(turn.id, id)?.status).toBe("pending");
  // Timer retries after a transient native failure, without claiming an early denial.
  await Bun.sleep(1050);
  expect(store.getApproval(turn.id, id)).toMatchObject({ status: "expired", decision: "deny" });
  expect(runtime.pendingApprovals(turn.id)).toEqual([]);
  expect(calls).toBe(2);
  complete(completed("done"));
  await runtime.waitForIdle();
  store.close();
});

test("approval polling shares one retry timer and does not bypass its delay", async () => {
  const { store } = setup();
  let request!: EventSink;
  const { promise: outcome, resolve: complete } = Promise.withResolvers<TurnOutcome>();
  const first = Promise.withResolvers<void>();
  let clock = 1000;
  const decisions: string[] = [];
  const adapter = fakeAdapter({
    prompt: async (_handle, _input, sink) => { request = sink; return outcome; },
    replyApproval: async (_ref, decision) => {
      decisions.push(decision);
      if (decisions.length === 1) await first.promise;
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot", { approvalTimeoutMs: 10_000, now: () => clock });
  const turn = runtime.submit("hello", undefined, "auto", "key");
  await tick();
  const handler = runtimeHttp({ store, execution: runtime, token: "secret", userid: "fixed", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }),
    // Keep admission time unchanged when fake timers reset performance.now().
    rateLimitNow: () => 0 });
  const list = () => handler(new Request(`http://localhost/v1/workspaces/default/turns/${turn.id}/approvals`, {
    headers: { authorization: "Bearer secret" },
  }));
  jest.useFakeTimers();
  try {
    const timers = jest.getTimerCount();
    await request(asked("native", "Allow?"));
    const id = runtime.pendingApprovals(turn.id)[0]!.id;
    clock += 10_000;
    for (let i = 0; i < 4; i++) {
      const response = await list();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ items: [], next_cursor: null });
    }
    expect(decisions).toEqual(["deny"]);
    expect(jest.getTimerCount()).toBe(timers + 1);
    first.reject(new Error("offline"));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getApproval(turn.id, id)?.status).toBe("pending");
    expect((await list()).status).toBe(200);
    jest.advanceTimersByTime(999);
    expect(decisions).toEqual(["deny"]);
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    expect(decisions).toEqual(["deny", "deny"]);
    expect(store.getApproval(turn.id, id)?.status).toBe("expired");
    expect(runtime.events.read(turn.id, 0).events.filter((event) => event.type === "approval.expired")).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(timers);
  } finally {
    first.resolve();
    complete(completed("done"));
    await runtime.waitForIdle();
    jest.useRealTimers();
    store.close();
  }
});

test("turn completion, deletion and restart close approvals; old native refs cannot be answered", async () => {
  const { path, store } = setup();
  const turn = store.register("hello", undefined, "auto", "turns.create", "key", "boot").turn;
  store.startTurn(turn.id);
  const approval = store.addApproval(turn.id, "Allow?", "child", new Date(Date.now() + 120_000).toISOString(),
    "Allow?", [], null)!;
  store.close();
  const restored = new RuntimeStore(path);
  expect(restored.getTurn(turn.id)?.status).toBe("interrupted_unconfirmed");
  expect(restored.getApproval(turn.id, approval.id)?.status).toBe("closed");
  const adapter = fakeAdapter({
    replyApproval: async () => { throw new Error("must not call native"); },
  });
  const runtime = new RuntimeExecution(restored, adapter, "boot-2");
  expect(runtime.pendingApprovals(turn.id)).toEqual([]);
  await expect(runtime.replyApproval(turn.id, approval.id, "once")).rejects.toMatchObject({ code: "approval_closed" });
  await runtime.deleteThread(turn.threadId);
  expect(restored.getApproval(turn.id, approval.id)).toBeNull();
  restored.close();
});

test("concurrent replies do not double-send and native errors keep approval open", async () => {
  const { store } = setup();
  let request!: EventSink;
  let complete!: (result: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { complete = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const denials: unknown[] = [];
  const adapter = fakeAdapter({
    createThread: async () => "native", prompt: async (_handle, _input, sink) => { request = sink; return outcome; },
    replyApproval: async (_ref, _decision, denial) => { denials.push(denial); calls++; await gate; if (calls === 1) throw new Error("native failure"); },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  await request(asked("opaque", "Allow?"));
  const id = await waitForApproval(runtime, turn.id);
  const first = runtime.replyApproval(turn.id, id, "once");
  await expect(runtime.replyApproval(turn.id, id, "always")).rejects.toMatchObject({ code: "approval_busy" });
  release();
  await expect(first).rejects.toMatchObject({ code: "upstream_failed" });
  expect(store.getApproval(turn.id, id)?.status).toBe("pending");
  await runtime.replyApproval(turn.id, id, "deny");
  expect(calls).toBe(2);
  expect(denials).toEqual([undefined, { by: "user" }]);
  complete(completed("done"));
  await runtime.waitForIdle();
  store.close();
});

test("finishing or deleting a turn removes outstanding approval timers and records", async () => {
  const { store } = setup();
  let request!: EventSink;
  let complete!: (result: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { complete = resolve; });
  let replies = 0;
  const adapter = fakeAdapter({
    createThread: async () => "native", prompt: async (_handle, _input, sink) => { request = sink; return outcome; },
    replyApproval: async () => { replies++; },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot", { approvalTimeoutMs: 30_000 });
  const turn = runtime.submit("hi", undefined, "auto", "key");
  await tick();
  await request(asked("native", "Allow?"));
  const id = await waitForApproval(runtime, turn.id);
  complete(completed("done"));
  await runtime.waitForIdle();
  expect(store.getApproval(turn.id, id)?.status).toBe("closed");
  await Bun.sleep(40);
  expect(replies).toBe(0);
  await runtime.deleteThread(turn.threadId);
  expect(store.getApproval(turn.id, id)).toBeNull();
  store.close();
}, 10_000);

test("new Runtime database uses the current schema with approvals, attachments, model, tokens, trace, trimmed turns, schedules, the event log, short-term memory, artifacts, citations and sources", () => {
  const { path, store } = setup();
  store.close();
  const db = new Database(join(path, "runtime", "runtime.db"));
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: RUNTIME_FORMAT_VERSION });
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'approvals'").get()).toEqual({ name: "approvals" });
  const columns = (db.query("PRAGMA table_info(turns)").all() as { name: string }[]).map((column) => column.name);
  expect(columns).toContain("error_code");
  expect(columns).toContain("attachments");
  expect(columns).toContain("model");
  expect(columns).toContain("tokens");
  expect(columns).toContain("trimmed");
  for (const table of ["schedules", "schedule_runs", "schedule_idempotency", "runtime_events", "memory_notes", "memory_settings", "artifacts", "artifact_events", "citations"]) {
    expect(db.query("SELECT name FROM sqlite_master WHERE name = ?").get(table)).toEqual({ name: table });
  }
  const threadColumns = (db.query("PRAGMA table_info(threads)").all() as { name: string }[]).map((column) => column.name);
  for (const column of ["memory_snapshot", "memory_snapshot_at", "memory_snapshot_stale"]) expect(threadColumns).toContain(column);
  db.close();
});

test("HTTP approvals validate auth and decision, scope by turn and hide native references", async () => {
  const { store } = setup();
  let request!: EventSink;
  let complete!: (result: TurnOutcome) => void;
  const outcome = new Promise<TurnOutcome>((resolve) => { complete = resolve; });
  const decisions: string[] = [];
  const adapter = fakeAdapter({
    createThread: async () => "native", prompt: async (_handle, _input, sink) => { request = sink; return outcome; },
    replyApproval: async (_ref, reply) => { decisions.push(reply); },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime,
    token: "secret", userid: "fixed", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init,
    headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  try {
    const turn = await (await send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "k" },
      body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) })).json() as { id: string };
    await tick();
    await request(asked("native-secret", "Allow?"));
    const path = `/v1/workspaces/default/turns/${turn.id}/approvals`;
    expect((await fetch(base + path)).status).toBe(401);
    const list = await (await send(path)).json() as { items: { id: string; agent_ref: string | null }[] };
    expect(list.items).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("native-secret");
    const reply = (id: string, body: object) => send(`${path}/${id}`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const id = list.items[0]!.id;
    expect((await reply(id, { reply: "invalid" })).status).toBe(400);
    expect((await reply("unknown", { reply: "once" })).status).toBe(404);
    expect((await reply(id, { reply: "always" })).status).toBe(200);
    expect((await reply(id, { reply: "deny" })).status).toBe(409);
    expect((await send(path)).status).toBe(200);
    expect((await (await send(path)).json() as { items: object[] }).items).toEqual([]);
    expect(decisions).toEqual(["always"]);
    complete(completed("done"));
    await runtime.waitForIdle();
  } finally { server.stop(true); store.close(); }
});
