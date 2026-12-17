// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  LrmInstanceDataPlaneErrorCodeSchema, RUNTIME_ROUTES, RuntimeHistoryPageSchema, RuntimeInfoSchema, RuntimeProblemSchema, RuntimeTurnSchema, type RuntimeInfo, type RuntimeRouteId,
} from "@superclaw/contracts";
import { version } from "../../package.json";
import { RuntimeExecution } from "./execution";
import { FileError, WorkspaceFiles } from "./files";
import { RuntimeExtensions } from "./extensions";
import { OPENCODE_EXTENSION_LAYOUT } from "../adapter/opencode/driver/layout";
import { projectMcp } from "../adapter/opencode/driver/mcp";
import { skillArchive, skillMarkdown } from "./testing/skill-archive";
import { takeUndeclaredProblems } from "./testing/undeclared-problems";
import { setLogSink } from "../log";
import { runtimeHttp } from "./http";
import { LrmError } from "./lrm-error";
import { RuntimeReload } from "./reload";
import { RuntimeScheduler } from "./scheduler";
import { scheduleOperations } from "./schedule-operations";
import { RuntimeStore } from "./store";
import { completed, failed, fakeAdapter, interrupted } from "./testing/fake-adapter";
import { AdapterError } from "../adapter/errors";
import type { AgentRef, EventSink, HistoryCursor, MessageRef, TurnOutcome } from "../adapter/types";

const homes: string[] = [];
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });
const json = async <T>(response: Promise<Response> | Response): Promise<T> => (await response).json() as Promise<T>;
type TurnJson = { id: string; thread_id: string; status: string };
type ThreadJson = { id: string; workspace_id: string; active_turn_id: string | null };
type ListJson<T> = { items: T[]; next_cursor: string | null };
type ResultJson = { text: string; type: string };
/** Reads SSE chunks until one contains `marker`; the opening comment may arrive alone or with the first event. */
const readUntil = async (reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> }, marker: string): Promise<string> => {
  let text = "";
  while (!text.includes(marker)) {
    const { done, value } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  return text;
};

test("Runtime ingress shares a burst across business routes and isolates readiness", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-rate-limit-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const execution = new RuntimeExecution(store, fakeAdapter({}), "boot");
  let now = 0;
  let ready = false;
  let forwarded = 0;
  const clock = { rateLimitNow: () => now };
  const handle = runtimeHttp({ ...clock, store, execution, token: "test-token", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }),
    startup: { get ready() { return ready; }, snapshot: () => ({ ready, boot_id: "boot", stages: [] }) },
    lrm: { forward: async () => {
      forwarded++;
      if (now > 1_000) throw new LrmError("upstream_rate_limited", 429, "Provider quota exceeded");
      return Response.json({ models: [] });
    } },
  });
  const send = (path: string, init: RequestInit = {}, authorized = true) => handle(new Request(`http://localhost${path}`, {
    ...init, headers: authorized ? { authorization: "Bearer test-token" } : {},
  }));
  const readiness = "/v1/readiness";
  const lrm = "/v1/lrm/local/models";
  const threads = "/v1/workspaces/default/threads";
  const limited = async (response: Response) => {
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(RuntimeProblemSchema.parse(await response.json()).type).toBe("urn:superclaw:rate_limited");
  };
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    const startup = await send(readiness);
    expect(startup.status).toBe(503);
    expect(startup.headers.get("retry-after")).toBeNull();
    expect(await startup.json()).toEqual({ ready: false, boot_id: "boot", stages: [] });
    expect((await send(lrm)).status).toBe(503);
    for (let i = 1; i < 500; i++) expect((await send(readiness)).status).toBe(503);
    await limited(await send(readiness));
    ready = true;
    expect((await send(lrm, {}, false)).status).toBe(401);
    expect((await send("/v1/no-such-route")).status).toBe(404);
    expect((await send(lrm, { method: "POST" })).status).toBe(405);
    for (let i = 0; i < 500; i++) expect((await send(i % 2 ? threads : lrm)).status).toBe(200);
    await limited(await send(lrm));
    expect(forwarded).toBe(250);
    await limited(await send(threads, { method: "POST", body: "{" }));
    expect(store.listThreads(10).items).toEqual([]);
    now = 1_000;
    for (let i = 0; i < 300; i++) expect((await send(threads)).status).toBe(200);
    await limited(await send(threads));
    expect((await send(readiness)).status).toBe(200);
    now += 4;
    const upstream = await send(lrm);
    expect(upstream.status).toBe(429);
    expect(upstream.headers.get("retry-after")).toBeNull();
    expect(upstream.headers.get("cache-control")).toBe("no-store");
    expect(await upstream.json()).toMatchObject({ type: "urn:superclaw:upstream_rate_limited" });
    expect(forwarded).toBe(251);
    now = 2_000;
    expect((await send(threads)).status).toBe(200);
    const transitions = lines.filter((line) => line.includes("rate_limit."))
      .map((line) => line.slice(line.indexOf("rate_limit.")));
    expect(transitions).toEqual([
      "rate_limit.started bucket=readiness",
      "rate_limit.started bucket=business",
      "rate_limit.recovered bucket=business rejected=2 duration_ms=1000",
      "rate_limit.started bucket=business",
      "rate_limit.recovered bucket=readiness rejected=1 duration_ms=1000",
      "rate_limit.recovered bucket=business rejected=1 duration_ms=1000",
    ]);
    expect(lines.filter((line) => line.includes("code=rate_limited") && !line.includes(" DEBUG "))).toEqual([]);
  } finally { setLogSink(previous); store.close(); }
});

test("HTTP auth, status, unified turns, idempotency, pagination, result and deletion", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  let prompts = 0;
  const adapter = fakeAdapter({
    createThread: async () => "opaque",
    history: async () => ({ items: [{ role: "assistant", ref: "message" as MessageRef, createdAt: 1,
      content: [{ type: "text", text: "hello from agent" }], error: null }], nextCursor: null }),
    prompt: async () => { prompts++; return completed("hello from agent"); },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "private-token", userid: "fixed-user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, {
    ...init, headers: { authorization: "Bearer private-token", ...(init.headers ?? {}) },
  });
  try {
    expect((await fetch(base + "/v1/readiness")).status).toBe(401);
    expect((await send("/v1/readiness")).status).toBe(200);
    expect((await fetch(base + "/v1/status")).status).toBe(401);
    expect((await send("/v1/status")).status).toBe(200);
    expect((await send("/v1/info", { headers: { "x-user-id": "other" } })).status).toBe(400);
    expect((await send("/v1/workspaces/default/threads?limit=0")).status).toBe(400);
    expect((await json<ListJson<{ id: string }>>(send("/v1/workspaces"))).items).toEqual([{ id: "default" }]);
    expect((await json<{ id: string }>(send("/v1/workspaces/default"))).id).toBe("default");
    const payload = JSON.stringify({ input: [{ type: "text", text: "hello" }], model: "auto" });
    expect((await send("/v1/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "old" }, body: payload })).status).toBe(404);
    expect((await send("/v1/workspaces/other/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "same" }, body: payload })).status).toBe(404);
    expect(store.listThreads(10).items).toEqual([]);
    const post = (data: string) => send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "same" }, body: data });
    const first = await post(payload);
    expect(first.status).toBe(202);
    const turn = await json<TurnJson>(first);
    for (const suffix of ["", "/result", "/events", "/trace", "/approvals"]) {
      expect((await send(`/v1/workspaces/other/turns/${turn.id}${suffix}`)).status).toBe(404);
    }
    expect((await send(`/v1/workspaces/other/turns/${turn.id}/cancel`, { method: "POST" })).status).toBe(404);
    expect((await send(`/v1/workspaces/other/turns/${turn.id}/approvals/missing`, { method: "POST" })).status).toBe(404);
    expect((await send(`/v1/turns/${turn.id}`)).status).toBe(404);
    expect((await json<TurnJson>(post(payload))).id).toBe(turn.id);
    expect((await post(JSON.stringify({ input: [{ type: "text", text: "changed" }], model: "auto" }))).status).toBe(409);
    for (let i = 0; i < 30 && (await json<TurnJson>(send(`/v1/workspaces/default/turns/${turn.id}`))).status !== "completed"; i++) {
      await Bun.sleep(5);
    }
    expect(prompts).toBe(1);
    expect((await json<ResultJson>(send(`/v1/workspaces/default/turns/${turn.id}/result`))).text).toBe("hello from agent");
    const events = await send(`/v1/workspaces/default/turns/${turn.id}/events`);
    expect(events.headers.get("content-type")).toBe("text/event-stream");
    expect(await events.text()).toContain("event: turn.finished");
    expect((await send(`/v1/workspaces/default/turns/${turn.id}/events`, { headers: { "last-event-id": "stale" } })).status).toBe(410);
    const list = await json<ListJson<ThreadJson>>(send("/v1/workspaces/default/threads?limit=1"));
    expect(list.items[0].id).toBe(turn.thread_id);
    const history = await json<ListJson<{ text: string }>>(send(`/v1/workspaces/default/threads/${turn.thread_id}/history`));
    expect(history.items[0].text).toBe("hello from agent");
    expect((await send(`/v1/workspaces/default/threads/${turn.thread_id}`, { method: "DELETE" })).status).toBe(204);
    expect((await send(`/v1/workspaces/default/turns/${turn.id}`)).status).toBe(404);
    expect((await send(`/v1/workspaces/default/threads/${turn.thread_id}`)).status).toBe(404);
  } finally { server.stop(true); store.close(); }
});

test.each([
  { code: "model_unavailable" as const, publicCode: "model_unavailable" as const, message: "Configure a model to continue" },
  ...LrmInstanceDataPlaneErrorCodeSchema.options.map((code) => ({ code, publicCode: code, message: "LRM developer hint" })),
  ...["upstream_not_found", "upstream_managed_by_deployment", "catalog_provider_reserved", "key_managed_by_deployment",
    "api_key_required", "upstream_probe_failed", "context_window_required", "model_not_selectable", "model_probe_failed"]
    .map((code) => ({ code, publicCode: "internal" as const, message: "Unexpected management-only failure" })),
])("HTTP, terminal SSE and restart classify failure $code as $publicCode", async (error) => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  let store = new RuntimeStore(home);
  const adapter = fakeAdapter({
    createThread: async () => "opaque",
    // Exercise an older or malformed cross-component collaborator as well as valid data-plane failures.
    prompt: async () => failed(error.code as Parameters<typeof failed>[0], error.message),
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const api = runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const send = (path: string, init: RequestInit = {}) => api(new Request(`http://localhost${path}`, {
    ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) },
  }));
  try {
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", { method: "POST", headers: {
      "content-type": "application/json", "idempotency-key": "key",
    }, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) }));
    await runtime.waitForIdle();
    const failed = RuntimeTurnSchema.parse(await json<unknown>(send(`/v1/workspaces/default/turns/${turn.id}`)));
    const publicError = { code: error.publicCode, message: error.message };
    expect(failed).toMatchObject({ status: "failed", error: publicError });
    expect(failed).not.toHaveProperty("errorCode");
    expect(store.getTurn(turn.id)).toMatchObject({ errorCode: error.code });
    const events = await send(`/v1/workspaces/default/turns/${turn.id}/events`);
    const body = await events.text();
    expect(body).toContain(`"error":${JSON.stringify(publicError)}`);
    expect((await json<ResultJson>(send(`/v1/workspaces/default/turns/${turn.id}/result`))).type).toBe("urn:superclaw:result_unavailable");
    expect(body).not.toContain("errorCode");
    // Reopen the real store and read through a fresh HTTP handler, not an in-memory execution result.
    store.close();
    store = new RuntimeStore(home);
    const restarted = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "next-boot"),
      token: "secret", userid: "user", bootId: "next-boot", adapterInitialized: () => true,
      agentReadiness: async () => ({ ready: true, version: null }) });
    const response = await restarted(new Request(`http://localhost/v1/workspaces/default/turns/${turn.id}`, {
      headers: { authorization: "Bearer secret" },
    }));
    expect(RuntimeTurnSchema.parse(await response.json())).toEqual(failed);
  } finally { store.close(); }
});

test("a later time refusal preserves earlier work and one accurate notice across HTTP, SSE, paged history and restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-schedule-"));
  homes.push(home);
  let store = new RuntimeStore(home, { schedules: { minIntervalMinutes: 7 } });
  const userRef = "schedule-user" as MessageRef;
  const assistantRef = "schedule-assistant" as MessageRef;
  const input = "Create an hourly reminder and another every minute";
  const adapter = fakeAdapter({
    prompt: async (handle, _input, sink) => {
      for (const [ref, role, text] of [[userRef, "user", input], [assistantRef, "assistant", "Everything succeeded"]] as const) {
        await sink({ type: "trace.part", agentRef: "root" as AgentRef, messageRef: ref, partRef: `${role}-text`,
          role, createdAt: 1, position: 0, delegationCallRef: null, content: { type: "text", text } });
      }
      expect((await ops({ thread: handle, delegated: false }, { action: "list" })).status).toBe("ok");
      expect((await ops({ thread: handle, delegated: false }, {
        action: "create", name: "Earlier", prompt: "Rest", schedule: { kind: "every", minutes: 60 },
      })).status).toBe("ok");
      expect((await ops({ thread: handle, delegated: false }, {
        action: "create", name: "Invalid", prompt: "Rest", schedule: { kind: "every", minutes: 1 },
      })).status).toBe("rejected");
      return completed("Everything succeeded");
    },
    history: async (_handle, query) => query?.cursor
      ? { items: [{ ref: userRef, role: "user", createdAt: 1, content: [{ type: "text", text: input }], error: null }], nextCursor: null }
      : { items: [{ ref: assistantRef, role: "assistant", createdAt: 2,
        content: [{ type: "text", text: "Everything succeeded" }], error: null }], nextCursor: "older" as HistoryCursor },
  });
  let runtime = new RuntimeExecution(store, adapter, "boot");
  let scheduler = new RuntimeScheduler({ store, execution: runtime, accepting: async () => true, timeZone: "UTC" });
  const ops = scheduleOperations({ store, execution: runtime, scheduler, timeZone: "UTC" });
  const handler = () => runtimeHttp({ store, execution: runtime, scheduler, token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  let api = handler();
  const send = (path: string, init: RequestInit = {}) => api(new Request(`http://localhost/v1/workspaces/default${path}`, {
    ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) },
  }));
  const history = async (threadId: string) => {
    const items = [];
    let cursor: string | null = null;
    do {
      const response = await send(`/threads/${threadId}/history?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      expect(response.status).toBe(200);
      const page = RuntimeHistoryPageSchema.parse(await response.json());
      items.unshift(...page.items);
      cursor = page.next_cursor;
      expect(items.length).toBeLessThanOrEqual(2);
    } while (cursor);
    return items;
  };
  try {
    const turn = await json<TurnJson>(send("/turns", { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "partial-time" },
      body: JSON.stringify({ input: [{ type: "text", text: input }], model: "auto" }) }));
    await runtime.waitForIdle();
    const failedTurn = RuntimeTurnSchema.parse(await json<unknown>(send(`/turns/${turn.id}`)));
    expect(failedTurn).toMatchObject({ status: "failed", error: { code: "schedule_time_invalid" } });
    expect(failedTurn.error?.message).toContain("at least 7 minutes");
    expect(failedTurn.error?.message).toContain("Earlier completed operations in this turn, if any, remain effective");
    const events = await (await send(`/turns/${turn.id}/events`)).text();
    expect(events).toContain(`"error":${JSON.stringify(failedTurn.error)}`);
    const before = await history(turn.thread_id);
    expect(before).toMatchObject([{ role: "user", text: input }, { role: "assistant", text: failedTurn.error?.message }]);
    const schedules = scheduler.list();
    expect(schedules).toMatchObject([{ name: "Earlier", enabled: true }]);
    scheduler.stop();
    store.close();
    store = new RuntimeStore(home, { schedules: { minIntervalMinutes: 7 } });
    runtime = new RuntimeExecution(store, adapter, "restarted");
    scheduler = new RuntimeScheduler({ store, execution: runtime, accepting: async () => true, timeZone: "UTC" });
    api = handler();
    expect(RuntimeTurnSchema.parse(await json<unknown>(send(`/turns/${turn.id}`)))).toEqual(failedTurn);
    expect(await history(turn.thread_id)).toEqual(before);
    expect(scheduler.list()).toEqual(schedules);
  } finally { scheduler.stop(); store.close(); }
});

test("HTTP reports missing result, accepts explicit thread, and blocks unready submissions", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  let ready = false;
  let resolve!: (value: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((done) => { resolve = done; });
  const adapter = fakeAdapter({
    createThread: async () => "opaque", prompt: async () => pending,
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ready ? { ready: true, version: null } :
    { ready: false, reason: { code: "not_ready", message: "Agent not ready" } } }) });
  const url = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { authorization: "Bearer secret", "content-type": "application/json", ...(init.headers ?? {}) } });
  try {
    const thread = await json<ThreadJson>(send("/v1/workspaces/default/threads", { method: "POST", body: "{}" }));
    expect(thread).toMatchObject({ workspace_id: "default", active_turn_id: null });
    const request = { method: "POST", headers: { "idempotency-key": "key" }, body: JSON.stringify({ thread_id: thread.id, input: [{ type: "text", text: "hello" }], model: "auto" }) };
    expect((await send("/v1/workspaces/default/turns", request)).status).toBe(503);
    ready = true;
    expect((await send("/v1/workspaces/default/turns", { ...request, body: JSON.stringify({ thread_id: "missing", input: [{ type: "text", text: "hello" }], model: "auto" }) })).status).toBe(404);
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", request));
    expect(turn.thread_id).toBe(thread.id);
    expect((await json<ThreadJson>(send(`/v1/workspaces/default/threads/${thread.id}`))).active_turn_id).toBe(turn.id);
    expect((await json<ListJson<ThreadJson>>(send("/v1/workspaces/default/threads"))).items.find((item) => item.id === thread.id)?.active_turn_id).toBe(turn.id);
    const busy = await send("/v1/workspaces/default/turns", { ...request,
      headers: { "idempotency-key": "other" }, body: JSON.stringify({ thread_id: thread.id, input: [{ type: "text", text: "second" }], model: "auto" }) });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ type: "urn:superclaw:thread_busy", status: 409 });
    const parallel = await json<TurnJson>(send("/v1/workspaces/default/turns", { ...request,
      headers: { "idempotency-key": "parallel" }, body: JSON.stringify({ input: [{ type: "text", text: "another thread" }], model: "auto" }) }));
    expect(parallel.thread_id).not.toBe(thread.id);
    ready = false;
    expect((await json<TurnJson>(send("/v1/workspaces/default/turns", request))).id).toBe(turn.id);
    ready = true;
    const result = await send(`/v1/workspaces/default/turns/${turn.id}/result`);
    expect(result.status).toBe(409);
    expect((await json<ResultJson>(result)).type).toBe("urn:superclaw:result_not_ready");
    resolve(completed("done"));
    for (let i = 0; i < 30 && (await json<TurnJson>(send(`/v1/workspaces/default/turns/${turn.id}`))).status !== "completed"; i++) await Bun.sleep(5);
    expect((await json<ThreadJson>(send(`/v1/workspaces/default/threads/${thread.id}`))).active_turn_id).toBeNull();
    for (let i = 0; i < 30 && (await json<TurnJson>(send(`/v1/workspaces/default/turns/${parallel.id}`))).status !== "completed"; i++) await Bun.sleep(5);
    expect((await json<ResultJson>(send(`/v1/workspaces/default/turns/${turn.id}/result`))).text).toBe("done");
  } finally { server.stop(true); store.close(); }
});

test("HTTP cancel remains running until the Adapter settles", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  let resolve!: (value: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((done) => { resolve = done; });
  const adapter = fakeAdapter({
    createThread: async () => "native",
    prompt: async () => pending,
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  try {
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "k" }, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) }));
    for (let i = 0; i < 30 && store.getTurn(turn.id)?.status !== "running"; i++) await Bun.sleep(5);
    const cancellation = await send(`/v1/workspaces/default/turns/${turn.id}/cancel`, { method: "POST" });
    expect(cancellation.status).toBe(202);
    expect((await json<TurnJson>(cancellation)).status).toBe("running");
    resolve(interrupted());
    await Bun.sleep(5);
    expect((await json<TurnJson>(send(`/v1/workspaces/default/turns/${turn.id}/cancel`, { method: "POST" }))).status).toBe("cancelled");
    expect((await json<ResultJson>(send(`/v1/workspaces/default/turns/${turn.id}/result`))).type).toBe("urn:superclaw:result_unavailable");
  } finally { server.stop(true); store.close(); }
});

test("info serves the packaged Runtime version, the pinned agent commit and this boot", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const bootId = crypto.randomUUID();
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), bootId),
    token: "secret", userid: "user", bootId, adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  try {
    const info = await json<RuntimeInfo>(fetch(`http://127.0.0.1:${server.port}/v1/info`, { headers: { authorization: "Bearer secret" } }));
    expect(RuntimeInfoSchema.parse(info)).toEqual(info);
    expect(info).toEqual({ version: `${version}+source.unbuilt`, agent_version: JSON.parse(readFileSync(new URL("../../../agent-assets/opencode-source.json", import.meta.url), "utf8")).commit,
      agent_build: readFileSync(new URL("../../../agent-assets/PIN", import.meta.url), "utf8").trim(),
      pro_version: JSON.parse(readFileSync(new URL("../../../agent-assets/agent-config/pro/package.json", import.meta.url), "utf8")).version,
      contract: "provisional", boot_id: bootId });
  } finally { server.stop(true); store.close(); }
});

test("failed agent probe reports not ready without creating a turn", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const adapter = fakeAdapter();
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => { throw new Error("native probe failed"); } }) });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const headers = { authorization: "Bearer secret", "content-type": "application/json", "idempotency-key": "k" };
    expect(await json<{ services: { lrm: boolean | null; agent: boolean }; startup: string;
      accepting_turns: boolean; reason: string | null }>(fetch(base + "/v1/status", { headers }))).toMatchObject({
      services: { lrm: null, agent: false }, startup: "ready", accepting_turns: false, reason: "agent_unavailable",
    });
    expect((await fetch(base + "/v1/workspaces/default/turns", { method: "POST", headers, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) })).status).toBe(503);
    expect(store.listThreads(20).items).toEqual([]);
  } finally { server.stop(true); store.close(); }
});

test("authenticated status distinguishes initializing, native failure and recovery without leaking details", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const runtime = new RuntimeExecution(store, fakeAdapter(), "boot");
  let initialized = false;
  let probes = 0;
  let reason: "not_ready" | "startup_failed" | "process_exited" = "not_ready";
  let recovered = false;
  let lrmReady = true;
  const api = runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => initialized, lrmReady: () => lrmReady,
    agentReadiness: async () => { probes++; return recovered ? { ready: true, version: null } :
      { ready: false, reason: { code: reason, message: "Secret native diagnostics" } }; } });
  const status = () => json<{ services: { lrm: boolean | null; agent: boolean }; startup: string; reason: string | null }>(
    api(new Request("http://localhost/v1/status", { headers: { authorization: "Bearer secret" } })));
  try {
    expect(await status()).toMatchObject({ services: { lrm: true, agent: false }, startup: "ready", reason: "agent_unavailable" });
    expect(probes).toBe(0);
    initialized = true;
    for (const code of ["not_ready", "startup_failed", "process_exited"] as const) {
      reason = code;
      const response = await status();
      expect(response).toMatchObject({ services: { lrm: true, agent: false }, startup: "ready", reason: "agent_unavailable" });
      expect(JSON.stringify(response)).not.toContain("Secret native diagnostics");
    }
    recovered = true;
    expect(await status()).toMatchObject({ services: { lrm: true, agent: true }, startup: "ready", reason: null });
    runtime.setReloading(true);
    expect(await status()).toMatchObject({ accepting_turns: false, reason: "agent_reloading" });
    lrmReady = false;
    expect(await status()).toMatchObject({ services: { lrm: false }, accepting_turns: false, reason: "lrm_unavailable" });
  } finally { store.close(); }
});

test("HTTP result remains readable after Runtime restart without a new prompt", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const first = new RuntimeStore(home);
  const turn = first.register("hello", undefined, "auto", "turns.create", "k", "boot-1").turn;
  expect(first.finish(turn.id, "completed", "durable answer", null, null)).toBe(true);
  first.close();
  const restored = new RuntimeStore(home);
  let prompts = 0;
  const adapter = fakeAdapter({ prompt: async () => { prompts++; return completed("unexpected"); } });
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store: restored, execution: new RuntimeExecution(restored, adapter, "boot-2"),
    token: "secret", userid: "user", bootId: "boot-2", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const headers = { authorization: "Bearer secret", "content-type": "application/json", "idempotency-key": "k" };
    const retry = await fetch(base + "/v1/workspaces/default/turns", { method: "POST", headers, body: JSON.stringify({ input: [{ type: "text", text: "hello" }], model: "auto" }) });
    expect(retry.status).toBe(202);
    expect((await json<TurnJson>(retry)).id).toBe(turn.id);
    expect((await json<ResultJson>(fetch(base + `/v1/workspaces/default/turns/${turn.id}/result`, { headers }))).text).toBe("durable answer");
    expect((await fetch(base + `/v1/workspaces/default/turns/${turn.id}/events`, { headers })).status).toBe(410);
    expect(prompts).toBe(0);
  } finally { server.stop(true); restored.close(); }
});

test("the turn result returns the turn's artifact list only on request, the same list as history", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const thread = store.createThread();
  store.saveHandle(thread.id, "native-handle");
  const turn = store.register("make files", thread.id, "auto", "turns.create", "k", "boot").turn;
  store.startTurn(turn.id);
  const messageRef = "reply" as MessageRef;
  store.recordTrace(turn.id, { type: "trace.part", agentRef: "root" as AgentRef, messageRef, partRef: "reply-part", role: "assistant",
    createdAt: 1, position: 0, delegationCallRef: null, content: { type: "text", text: "done" } });
  const { artifact } = store.references.recordArtifact(turn.id, thread.id, "write",
    { path: "out/report.md", name: "report.md", mediaType: "text/markdown", size: 3, updatedAt: "2026-01-01T00:00:00.000Z" });
  const external = store.references.recordExternalArtifact(turn.id, thread.id, "render",
    { source: "vlog", external_file_id: "clip-1", name: "clip.mp4", media_type: "video/mp4" })!;
  store.references.recordArtifactTruncation(turn.id, "render");
  store.finish(turn.id, "completed", "done", null, null);
  const empty = store.register("no files", thread.id, "auto", "turns.create", "k2", "boot").turn;
  store.startTurn(empty.id);
  store.finish(empty.id, "completed", "nothing", null, null);
  const adapter = fakeAdapter({ history: async () => ({ items: [{ role: "assistant", ref: messageRef, createdAt: 1,
    content: [{ type: "text", text: "done" }], error: null }], nextCursor: null }) });
  const handle = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const send = (path: string) => handle(new Request(`http://localhost/v1/workspaces/default/${path}`, { headers: { authorization: "Bearer secret" } }));
  try {
    const result = { turn_id: turn.id, thread_id: thread.id, text: "done" };
    expect(await json<unknown>(send(`turns/${turn.id}/result`))).toEqual(result);
    const call = (callRef: string) => store.publicRef(turn.id, "call", callRef);
    const list = { artifacts: [{ ...artifact, tool_call_id: call("write") }, { ...external, tool_call_id: call("render") }], artifacts_truncated: true as const };
    expect(await json<unknown>(send(`turns/${turn.id}/result?include=artifacts`))).toEqual({ ...result, ...list });
    const history = RuntimeHistoryPageSchema.parse(await json(send(`threads/${thread.id}/history?include=artifacts`)));
    expect(history.items).toEqual([expect.not.objectContaining({ artifacts: expect.anything() })]);
    expect(history.turn_artifacts).toEqual([{ turn_id: turn.id, ...list }]);
    // A turn that published nothing has an empty list and no flag.
    expect(await json<unknown>(send(`turns/${empty.id}/result?include=artifacts`))).toEqual({ turn_id: empty.id, thread_id: thread.id, text: "nothing", artifacts: [] });
    for (const query of ["include=citations", "include=artifacts,artifacts", "include=artifacts,", "include=", "include=artifacts&include=artifacts", "other=1"]) {
      const rejected = await send(`turns/${turn.id}/result?${query}`);
      expect([query, rejected.status, (await json<ResultJson>(rejected)).type]).toEqual([query, 400, "urn:superclaw:invalid_request"]);
    }
  } finally { store.close(); }
});

test("the result and turn_artifacts mark the workspace records the turn's root reply cites", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  for (const name of ["a.md", "b.md", "c.md"]) writeFileSync(join(workspace, name), name);
  const store = new RuntimeStore(join(home, "home"));
  const agentRef = "root" as AgentRef, messageRef = "reply" as MessageRef;
  const replies = [
    // Turn one cites a.md as a workspace file, which Runtime turns into an artifact citation, and c.md as an artifact.
    { text: "See a.md and c.md", produced: ["a.md", "b.md", "c.md"], citations: [
      { start: 4, end: 8, text: "a.md", target: { kind: "file" as const, path: "a.md" } },
      { start: 13, end: 17, text: "c.md", target: { kind: "artifact" as const, path: "c.md" } }] },
    // Turn two cites b.md, an artifact of turn one only, so it stays a file citation and marks nothing.
    { text: "Also b.md", produced: [], citations: [{ start: 5, end: 9, text: "b.md", target: { kind: "file" as const, path: "b.md" } }] },
  ];
  let prompts = 0;
  const adapter = fakeAdapter({ createThread: async () => "native", prompt: async (_handle, _input, sink) => {
    const reply = replies[prompts++]!; // One reply per submitted turn.
    for (const path of reply.produced) await sink({ type: "artifact.produced", agentRef, callRef: "write", path });
    await sink({ type: "artifact.external.produced", agentRef, callRef: "render", source: "vlog", externalFileId: `clip-${prompts}`,
      name: "clip.mp4", mediaType: "video/mp4" });
    await sink({ type: "assistant.text.completed", agentRef, messageRef, partRef: `part-${prompts}`, text: reply.text });
    await sink({ type: "assistant.text.citations", agentRef, messageRef, partRef: `part-${prompts}`, citations: reply.citations });
    return completed(reply.text);
  }, history: async () => ({ items: [], nextCursor: null }) });
  const runtime = new RuntimeExecution(store, adapter, "boot", { files: new WorkspaceFiles(workspace, [".opencode"]) });
  const api = runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const send = (path: string) => api(new Request(`http://localhost/v1/workspaces/default/${path}`, { headers: { authorization: "Bearer secret" } }));
  try {
    const first = runtime.submit("files", undefined, "auto", "k1");
    await runtime.waitForIdle();
    const second = runtime.submit("more", first.threadId, "auto", "k2");
    await runtime.waitForIdle();
    type Listed = { artifacts: { kind: string; name: string; cited?: true }[] };
    const marks = (listed: Listed) => listed.artifacts.map((item) => [item.kind, item.name, item.cited ?? null]);
    expect(marks(await json<Listed>(send(`turns/${first.id}/result?include=artifacts`)))).toEqual([
      ["workspace", "a.md", true], ["workspace", "b.md", null], ["workspace", "c.md", true], ["external", "clip.mp4", null]]);
    expect(marks(await json<Listed>(send(`turns/${second.id}/result?include=artifacts`)))).toEqual([["external", "clip.mp4", null]]);
    // The trace page carries the same list on request, and nothing otherwise.
    type Traced = Listed & { artifacts_truncated?: true };
    const traced = await json<Traced>(send(`turns/${first.id}/trace?include=artifacts`));
    expect(marks(traced)).toEqual(marks(await json<Listed>(send(`turns/${first.id}/result?include=artifacts`))));
    expect("artifacts" in await json<Traced>(send(`turns/${first.id}/trace`))).toBe(false);
    // History builds its turn_artifacts from the same list; events carry no mark.
    expect(runtime.turnArtifacts(first.id).artifacts.filter((item) => "cited" in item)).toHaveLength(2);
    expect(runtime.events.read(first.id, 0, new Set(["artifacts"])).events.some((event) => "cited" in event.data)).toBe(false);
  } finally { await runtime.waitForIdle(); store.close(); }
});

test("SSE replays adapter-neutral events after reconnect and fences late events after cancellation", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  let emit!: EventSink;
  let finish!: (result: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { finish = resolve; });
  const adapter = fakeAdapter({
    createThread: async () => "native",
    prompt: async (_handle, _input, sink) => { emit = sink; return pending; },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  try {
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "stream" }, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) }));
    for (let i = 0; i < 40 && !emit; i++) await Bun.sleep(5);
    expect(emit).toBeDefined();
    // The turn has emitted nothing yet; the response must not wait for its first event.
    const quiet = await send(`/v1/workspaces/default/turns/${turn.id}/events`);
    expect(quiet.status).toBe(200);
    const quietReader = quiet.body!.getReader();
    expect(new TextDecoder().decode((await quietReader.read()).value)).toBe(": subscribed\n\n");
    await quietReader.cancel();
    const delta = (text: string) => ({ type: "assistant.text.delta" as const, text, agentRef: "root" as AgentRef,
      messageRef: "message" as MessageRef, partRef: "part" });
    await emit(delta("one"));
    await emit(delta("two"));
    const abort = new AbortController();
    const live = await send(`/v1/workspaces/default/turns/${turn.id}/events`, { signal: abort.signal });
    const reader = live.body!.getReader();
    const first = await readUntil(reader, "\nevent: ");
    expect(first).toContain("id: 1\nevent: message.delta");
    abort.abort();
    await reader.cancel().catch(() => {});
    const resumed = await send(`/v1/workspaces/default/turns/${turn.id}/events`, { headers: { "last-event-id": "1" } });
    const resumedReader = resumed.body!.getReader();
    expect(await readUntil(resumedReader, "\nevent: ")).toContain("id: 2\nevent: message.delta");
    const cancellation = await json<TurnJson>(send(`/v1/workspaces/default/turns/${turn.id}/cancel`, { method: "POST" }));
    expect(cancellation.status).toBe("running");
    finish(interrupted());
    const terminal = new TextDecoder().decode((await resumedReader.read()).value);
    expect(terminal).toContain("event: turn.finished");
    await emit(delta("too late"));
    expect((await send(`/v1/workspaces/default/turns/${turn.id}/events`, { headers: { "last-event-id": "3" } })).status).toBe(200);
    expect((await send(`/v1/workspaces/default/turns/${turn.id}/events`, { headers: { "last-event-id": "4" } })).status).toBe(410);
    expect((await send(`/v1/workspaces/default/threads/${turn.thread_id}`, { method: "DELETE" })).status).toBe(204);
    expect((await send(`/v1/workspaces/default/turns/${turn.id}/events`)).status).toBe(404);
  } finally { server.stop(true); store.close(); }
});

test("MCP HTTP listing defaults to remote, accepts explicit remote and rejects unsupported filters", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-mcp-"));
  homes.push(home);
  const store = new RuntimeStore(join(home, "state"));
  const adapter = fakeAdapter({ projectMcp });
  const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"),
    token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true,
    agentReadiness: async () => ({ ready: true, version: null }), extensions: new RuntimeExtensions(home, adapter, OPENCODE_EXTENSION_LAYOUT) });
  const request = (query: string) => handler(new Request(`http://localhost/v1/workspaces/default/extensions/mcp${query}`, {
    headers: { authorization: "Bearer secret" },
  }));
  try {
    for (const query of ["", "?type=remote"]) {
      const response = await request(query);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ type: "remote", items: [], diagnostics: [], next_cursor: null });
    }
    for (const query of ["?type=all", "?type=local", "?type=", "?type=remote&type=remote"]) {
      const response = await request(query);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ type: "urn:superclaw:invalid_request" });
    }
  } finally { store.close(); }
});

test("reasoning events reach only include=reasoning subscriptions, resume in id order, and leave the default stream unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const refs = { agentRef: "root" as AgentRef, messageRef: "message" as MessageRef };
  const adapter = fakeAdapter({
    createThread: async () => "native",
    prompt: async (_handle, _input, sink) => {
      await sink({ type: "assistant.reasoning.delta", ...refs, partRef: "thinking", text: "think " });
      await sink({ type: "assistant.reasoning.delta", ...refs, partRef: "thinking", text: "hard" });
      await sink({ type: "assistant.reasoning.completed", ...refs, partRef: "thinking", text: "think hard" });
      await sink({ type: "assistant.text.delta", ...refs, partRef: "answer", text: "ok" });
      await sink({ type: "assistant.text.completed", ...refs, partRef: "answer", text: "ok" });
      return completed("ok");
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  /** `[id, event]` of each SSE frame. */
  const frames = async (response: Response): Promise<[number, string][]> => (await response.text()).split("\n\n")
    .filter((frame) => frame.startsWith("id: "))
    .map((frame) => [Number(frame.match(/^id: (\d+)/)![1]), frame.match(/\nevent: (\S+)/)![1]!]);
  try {
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "reasoning" }, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) }));
    await runtime.waitForIdle();
    const events = `/v1/workspaces/default/turns/${turn.id}/events`;
    expect(await frames(await send(events))).toEqual([[4, "message.delta"], [5, "message.completed"], [6, "turn.finished"]]);
    const all = await send(`${events}?include=reasoning`);
    expect(await frames(all)).toEqual([[1, "reasoning.delta"], [2, "reasoning.delta"], [3, "reasoning.completed"],
      [4, "message.delta"], [5, "message.completed"], [6, "turn.finished"]]);
    expect(await frames(await send(`${events}?include=reasoning`, { headers: { "last-event-id": "2" } })))
      .toEqual([[3, "reasoning.completed"], [4, "message.delta"], [5, "message.completed"], [6, "turn.finished"]]);
    expect(await frames(await send(events, { headers: { "last-event-id": "2" } })))
      .toEqual([[4, "message.delta"], [5, "message.completed"], [6, "turn.finished"]]);
    const result = await json<ResultJson>(send(`/v1/workspaces/default/turns/${turn.id}/result`));
    expect(result.text).toBe("ok");
    for (const query of ["include=other", "include=reasoning&include=reasoning", "include=reasoning,reasoning", "include=reasoning,other",
      "include=reasoning,", "include=", "include=reasoning&extra=1", "extra=1"]) {
      const rejected = await send(`${events}?${query}`);
      expect(rejected.status).toBe(400);
      expect((await rejected.json() as { title: string }).title).toBe("invalid_request");
    }
  } finally { server.stop(true); store.close(); }
});

test("an expired reasoning window refuses include=reasoning, while the default stream still delivers the running turn to the end", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  let emit!: EventSink;
  let finish!: (result: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { finish = resolve; });
  const adapter = fakeAdapter({
    createThread: async () => "native",
    prompt: async (_handle, _input, sink) => { emit = sink; return pending; },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  const refs = { agentRef: "root" as AgentRef, messageRef: "message" as MessageRef };
  try {
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "expired-reasoning" }, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) }));
    for (let i = 0; i < 40 && !emit; i++) await Bun.sleep(5);
    expect(emit).toBeDefined();
    // 300 reasoning deltas overflow the 256-event reasoning window; the one text delta stays in the other window.
    await emit({ type: "assistant.text.delta", ...refs, partRef: "answer", text: "first" });
    for (let i = 0; i < 300; i++) await emit({ type: "assistant.reasoning.delta", ...refs, partRef: "thinking", text: "x" });
    const events = `/v1/workspaces/default/turns/${turn.id}/events`;
    for (const init of [{}, { headers: { "last-event-id": "1" } }]) {
      const refused = await send(`${events}?include=reasoning,activity,artifacts,citations,sources`, init);
      expect(refused.status).toBe(410);
      expect(await refused.json()).toMatchObject({ title: "replay_unavailable", expired_groups: ["reasoning"] });
    }
    // The recovery: the same cursor without include keeps the turn's other events, live, through turn.finished.
    const fallback = await send(`${events}?include=activity,artifacts,citations,sources`, { headers: { "last-event-id": "0" } });
    expect(fallback.status).toBe(200);
    const reader = fallback.body!.getReader();
    expect(await readUntil(reader, "message.delta")).toContain("id: 1\nevent: message.delta");
    await emit({ type: "assistant.text.completed", ...refs, partRef: "answer", text: "first" });
    finish(completed("first"));
    const rest = await readUntil(reader, "event: turn.finished");
    expect([...rest.matchAll(/\nevent: (\S+)/g)].map((match) => match[1])).toEqual(["message.completed", "turn.finished"]);
    expect(rest).not.toContain("reasoning");
  } finally { server.stop(true); store.close(); }
});

test("activity events reach only include=activity subscriptions, combine with reasoning in id order, and leave other streams unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const root = "root" as AgentRef, child = "child" as AgentRef, message = "message" as MessageRef;
  const adapter = fakeAdapter({
    createThread: async () => "native",
    prompt: async (_handle, _input, sink) => {
      await sink({ type: "assistant.reasoning.completed", agentRef: root, messageRef: message, partRef: "thinking", text: "plan" });
      await sink({ type: "tool.call.preparing", agentRef: root, callRef: "task", tool: "task" });
      await sink({ type: "tool.call.started", agentRef: root, callRef: "task", tool: "task" });
      await sink({ type: "subagent.started", agentRef: child, parentRef: root });
      await sink({ type: "trace.delegation", agentRef: root, messageRef: message, callRef: "task", childRef: child, parentDelegationCallRef: null });
      await sink({ type: "subagent.text.delta", agentRef: child, messageRef: "child" as MessageRef, partRef: "child-text", text: "found" });
      await sink({ type: "subagent.text.completed", agentRef: child, messageRef: "child" as MessageRef, partRef: "child-text", text: "found" });
      await sink({ type: "tool.call.completed", agentRef: root, callRef: "task", tool: "task", status: "ok", output: "found" });
      await sink({ type: "assistant.text.completed", agentRef: root, messageRef: message, partRef: "answer", text: "ok" });
      return completed("ok");
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot");
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution: runtime, token: "secret", userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) }) });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer secret", ...(init.headers ?? {}) } });
  const frames = async (response: Response): Promise<[number, string][]> => (await response.text()).split("\n\n")
    .filter((frame) => frame.startsWith("id: "))
    .map((frame) => [Number(frame.match(/^id: (\d+)/)![1]), frame.match(/\nevent: (\S+)/)![1]!]);
  try {
    const turn = await json<TurnJson>(send("/v1/workspaces/default/turns", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "activity" }, body: JSON.stringify({ input: [{ type: "text", text: "hi" }], model: "auto" }) }));
    await runtime.waitForIdle();
    const events = `/v1/workspaces/default/turns/${turn.id}/events`;
    const all: [number, string][] = [[1, "reasoning.completed"], [2, "tool.preparing"], [3, "tool.started"], [4, "subagent.started"], [5, "subagent.delegated"],
      [6, "subagent.text.delta"], [7, "subagent.text.completed"], [8, "tool.finished"], [9, "message.completed"], [10, "turn.finished"]];
    const activity = new Set(["tool.preparing", "subagent.delegated", "subagent.text.delta"]);
    for (const include of ["reasoning,activity", "activity,reasoning"]) expect(await frames(await send(`${events}?include=${include}`))).toEqual(all);
    expect(await frames(await send(`${events}?include=activity`))).toEqual(all.filter(([, type]) => type !== "reasoning.completed"));
    expect(await frames(await send(`${events}?include=reasoning`))).toEqual(all.filter(([, type]) => !activity.has(type)));
    expect(await frames(await send(events))).toEqual(all.filter(([, type]) => !activity.has(type) && type !== "reasoning.completed"));
    expect(await frames(await send(`${events}?include=activity`, { headers: { "last-event-id": "5" } })))
      .toEqual(all.filter(([id, type]) => id > 5 && type !== "reasoning.completed"));
    for (const query of ["include=activity,details", "include=reasoning,activity,reasoning", "include=activity&include=reasoning", "include=activity,", "include="]) {
      const rejected = await send(`${events}?${query}`);
      expect(rejected.status).toBe(400);
      expect((await rejected.json() as { title: string }).title).toBe("invalid_request");
    }
  } finally { server.stop(true); store.close(); }
});

test("every registry route is dispatched, and its success response matches the registry schema", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const workspace = join(home, "workspace");
  mkdirSync(join(workspace, "dir"), { recursive: true });
  writeFileSync(join(workspace, "a.txt"), "hello");
  const store = new RuntimeStore(join(home, "home"));
  const forwarded: string[] = [];
  const adapter = fakeAdapter({ reload: async () => {}, loadedSkills: async () => ({ managed: [], elsewhere: [] }), projectMcp });
  const bootId = crypto.randomUUID();
  const execution = new RuntimeExecution(store, adapter, bootId);
  const reload = new RuntimeReload(execution, adapter, bootId);
  const scheduler = new RuntimeScheduler({ store, execution, accepting: async () => true, timeZone: "UTC" });
  const api = runtimeHttp({ store, execution, reload, scheduler, token: "secret", userid: "user",
    bootId, adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }),
    files: new WorkspaceFiles(workspace, OPENCODE_EXTENSION_LAYOUT.reservedWorkspaceEntries), extensions: new RuntimeExtensions(workspace, adapter, OPENCODE_EXTENSION_LAYOUT),
    lrm: { forward: async (req) => { forwarded.push(`${req.method} ${new URL(req.url).pathname}`); return new Response(null, { status: 204 }); } } });
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => api(new Request(`http://localhost${path}`, {
    method, headers: { authorization: "Bearer secret", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body) }) }));
  try {
    const ws = "/v1/workspaces/default";
    const submitted = await json<TurnJson>(send("POST", `${ws}/turns`, { input: [{ type: "text", text: "hi" }], model: "auto" }, { "idempotency-key": "k" }));
    for (let i = 0; i < 30 && store.getTurn(submitted.id)?.status !== "completed"; i++) await Bun.sleep(5);
    const thread = submitted.thread_id;
    const turn = `${ws}/turns/${submitted.id}`;
    const missing = "77777777-7777-4777-8777-777777777777";
    const scheduleBody = { name: "Standup", prompt: "p", schedule: { kind: "every", minutes: 60 }, model: "auto" };
    const created = await json<{ id: string }>(send("POST", `${ws}/schedules`, scheduleBody, { "idempotency-key": "schedule" }));
    const schedule = `${ws}/schedules/${created.id}`;
    store.memory.add("default", { threadId: thread, turnId: submitted.id }, "a note"); // the first note has ID 1
    // Ordered so that each request can succeed; approvals.reply and questions.reply have nothing pending to answer.
    const requests: [RuntimeRouteId, string, string, unknown?, Record<string, string>?][] = [
      ["readiness.get", "GET", "/v1/readiness"], ["status.get", "GET", "/v1/status"], ["info.get", "GET", "/v1/info"],
      ["workspaces.list", "GET", "/v1/workspaces"], ["workspaces.get", "GET", ws],
      ["threads.list", "GET", `${ws}/threads?limit=5`], ["threads.create", "POST", `${ws}/threads`, { title: "t" }],
      ["threads.get", "GET", `${ws}/threads/${thread}`], ["threads.history", "GET", `${ws}/threads/${thread}/history`],
      ["threads.update", "PATCH", `${ws}/threads/${thread}`, { title: "Renamed" }],
       ["turns.create", "POST", `${ws}/turns`, { input: [{ type: "text", text: "hi" }], model: "auto" }, { "idempotency-key": "k" }],
      ["turns.get", "GET", turn], ["turns.result", "GET", `${turn}/result`], ["turns.cancel", "POST", `${turn}/cancel`],
      ["turns.events", "GET", `${turn}/events`], ["turns.trace", "GET", `${turn}/trace`],
      ["approvals.list", "GET", `${turn}/approvals`], ["approvals.reply", "POST", `${turn}/approvals/${missing}`, { reply: "once" }],
      ["questions.list", "GET", `${turn}/questions`], ["questions.reply", "POST", `${turn}/questions/${missing}`, { reply: "reject" }],
      ["files.list", "GET", `${ws}/files?path=`], ["files.metadata", "GET", `${ws}/files/metadata?path=a.txt`],
      ["files.content.get", "GET", `${ws}/files/content?path=a.txt`],
      ["files.download", "GET", `${ws}/files/download?path=a.txt`],
      ["files.content.put", "PUT", `${ws}/files/content?path=b.txt`, "bytes", { "content-type": "application/octet-stream" }],
      ["files.upload", "POST", `${ws}/files/upload?path=b.txt`, "bytes", { "content-type": "application/octet-stream" }],
      ["files.archive", "GET", `${ws}/files/archive?path=dir`], ["files.directories.create", "POST", `${ws}/files/directories`, { path: "new" }],
      ["files.move", "POST", `${ws}/files/move`, { from: "b.txt", to: "c.txt" }], ["files.delete", "DELETE", `${ws}/files?path=c.txt`],
      ["extensions.skills.put", "PUT", `${ws}/extensions/skills/report`, skillArchive({ "SKILL.md": skillMarkdown("report") }), { "content-type": "application/x-tar" }],
      ["extensions.skills.get", "GET", `${ws}/extensions/skills/report`], ["extensions.skills.list", "GET", `${ws}/extensions/skills`],
      ["extensions.skills.delete", "DELETE", `${ws}/extensions/skills/report`],
      ["extensions.mcp.put", "PUT", `${ws}/extensions/mcp/remote`, { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "synthetic-secret" }, oauth: false }],
      ["extensions.mcp.list", "GET", `${ws}/extensions/mcp`], ["extensions.mcp.delete", "DELETE", `${ws}/extensions/mcp/remote`],
      ["threads.delete", "DELETE", `${ws}/threads/${thread}`],
      ["agent.reload.get", "GET", "/v1/agent/reload"], ["agent.reload.request", "POST", "/v1/agent/reload", {}],
      ["events.stream", "GET", "/v1/events"],
      ["schedules.create", "POST", `${ws}/schedules`, scheduleBody, { "idempotency-key": "schedule" }], ["schedules.list", "GET", `${ws}/schedules`],
      ["schedules.get", "GET", schedule], ["schedules.update", "PATCH", schedule, { name: "Renamed" }],
      ["schedules.run", "POST", `${schedule}/runs`, undefined, { "idempotency-key": "run" }], ["schedules.runs", "GET", `${schedule}/runs`],
      ["schedules.delete", "DELETE", schedule],
      ["memory.list", "GET", `${ws}/memory`], ["memory.settings.get", "GET", `${ws}/memory/settings`],
      ["memory.settings.update", "PATCH", `${ws}/memory/settings`, { enabled: false }],
      ["memory.delete", "DELETE", `${ws}/memory/1`], ["memory.clear", "DELETE", `${ws}/memory`],
      ...Object.entries(RUNTIME_ROUTES).filter(([, route]) => "forward" in route).map(([id, route]):
        [RuntimeRouteId, string, string, unknown?] => [id as RuntimeRouteId, route.method,
        route.path.replace("{provider_id}", "cloud").replace("{upstream_id}", "local"),
        route.method === "PUT" || route.method === "PATCH" ? {} : undefined]),
    ];
    expect(requests.map(([id]): string => id).sort()).toEqual(Object.keys(RUNTIME_ROUTES).sort());
    for (const [id, method, path, body, headers] of requests) {
      const route = RUNTIME_ROUTES[id];
      const response = await send(method, path, body, headers);
      if (id === "approvals.reply") {
        expect(RuntimeProblemSchema.parse(await response.json())).toMatchObject({ status: 404, detail: "Approval not found" });
        continue;
      }
      if (id === "questions.reply") {
        expect(RuntimeProblemSchema.parse(await response.json())).toMatchObject({ status: 404, detail: "Question not found" });
        continue;
      }
      // LRM routes reach the fake facade; lrm.test.ts checks them against the LRM.
      const expected: readonly number[] = "forward" in route ? [204] : route.status;
      expect([id, expected.includes(response.status)]).toEqual([id, true]);
      if (typeof route.response === "object" && route.response !== null && !("forward" in route)) {
        const value: unknown = await response.json();
        expect([id, route.response.safeParse(value).success]).toEqual([id, true]);
      }
      if (route.response === "bytes" || route.response === "tar") await response.arrayBuffer();
      if (id === "events.stream") await response.body?.cancel(); // an open stream, unlike the finished turn's
    }
    expect(forwarded).toHaveLength(13);
  } finally { scheduler.stop(); await reload.close(); await execution.waitForIdle(); store.close(); }
});

test("a known path with another method is 405 with Allow; query and body follow the registry schemas", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"), token: "secret", userid: "user",
    bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const send = (method: string, path: string, body?: string) => api(new Request(`http://localhost${path}`, {
    method, headers: { authorization: "Bearer secret", "content-type": "application/json" }, ...(body === undefined ? {} : { body }) }));
  try {
    const rejected = await send("PUT", "/v1/workspaces/default/threads");
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get("allow")).toBe("GET, POST");
    expect(RuntimeProblemSchema.parse(await rejected.json()).type).toBe("urn:superclaw:method_not_allowed");
    expect((await send("GET", "/v1/workspaces/default/threads?limit=1&limit=2")).status).toBe(400);
    expect((await send("GET", "/v1/workspaces/default/threads?unknown=1")).status).toBe(400);
    expect((await send("GET", "/v1/status?x=1")).status).toBe(400);
    expect((await send("POST", "/v1/workspaces/default/threads", JSON.stringify({ title: "  " }))).status).toBe(400);
    expect((await send("POST", "/v1/workspaces/default/threads", JSON.stringify({ extra: 1 }))).status).toBe(400);
    expect((await send("GET", "/v1/workspaces/default/threads/not-a-uuid")).status).toBe(404);
    expect(store.listThreads(10).items).toEqual([]);
    expect((await send("POST", "/v1/workspaces/default/threads")).status).toBe(201);
    expect((await send("POST", "/v1/workspaces/default/turns")).status).toBe(400);
  } finally { store.close(); }
});

test("a Problem the route does not declare is still returned, and is reported", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  // An upload-size error is valid for file writes but not metadata; a stray use must still be reported.
  const files = { metadata: async () => { throw new FileError("payload_too_large", "Unexpected upload-size error"); } } as unknown as WorkspaceFiles;
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"), token: "secret", userid: "user",
    bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), files });
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    const response = await api(new Request("http://localhost/v1/workspaces/default/files/metadata?path=a.txt",
      { headers: { authorization: "Bearer secret" } }));
    expect(response.status).toBe(413);
    expect(takeUndeclaredProblems()).toEqual([
      { route: "/v1/workspaces/{workspace_id}/files/metadata", method: "GET", code: "payload_too_large" }]);
    expect(lines.some((line) => line.includes(" ERROR runtime request.undeclared_problem ") && line.includes("code=payload_too_large"))).toBe(true);
  } finally { setLogSink(previous); store.close(); }
});

test("thread list uses updated_at descending with an opaque tie-broken cursor", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-threads-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const first = store.createThread();
  await Bun.sleep(5);
  const second = store.createThread();
  await Bun.sleep(5);
  const turn = store.register("hi", first.id, "auto", "turns.create", "key", "boot").turn;
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, fakeAdapter(), "boot"), token: "token",
    userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => fakeAdapter().readiness() });
  const send = (query = "") => api(new Request(`http://localhost/v1/workspaces/default/threads${query}`,
    { headers: { authorization: "Bearer token" } }));
  try {
    const newest = await json<ListJson<ThreadJson & { updated_at: string }>>(send("?limit=1"));
    expect(newest.items[0]?.id).toBe(first.id);
    expect(newest.items[0]?.updated_at).toBe(turn.createdAt);
    expect(newest.next_cursor).not.toBe(first.id);
    const older = await json<ListJson<ThreadJson>>(send(`?limit=1&cursor=${newest.next_cursor}`));
    expect(older.items[0]?.id).toBe(second.id);
    expect(older.next_cursor).toBeNull();
    expect((await send("?cursor=not-a-cursor")).status).toBe(400);
  } finally { store.close(); }
});

test("unconfirmed thread deletion returns a retryable problem and a repeat DELETE completes", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-delete-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const thread = store.createThread();
  store.saveHandle(thread.id, "native-handle");
  let attempts = 0;
  const adapter = fakeAdapter({ deleteThread: async () => {
    if (++attempts === 1) throw new AdapterError("deletion_unconfirmed");
    return { deleted: true, executionStopped: "unconfirmed" };
  } });
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "token",
    userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const remove = () => api(new Request(`http://localhost/v1/workspaces/default/threads/${thread.id}`,
    { method: "DELETE", headers: { authorization: "Bearer token" } }));
  try {
    const pending = await remove();
    expect(pending.status).toBe(503);
    expect(pending.headers.get("retry-after")).toBe("5");
    expect(await pending.json()).toMatchObject({ type: "urn:superclaw:thread_deletion_pending" });
    expect(store.deletingThreads()).toHaveLength(1);
    expect((await remove()).status).toBe(204);
    expect(attempts).toBe(2);
  } finally { store.close(); }
});

test("a malformed native deletion response remains retryable until native cleanup is confirmed", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-delete-protocol-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const thread = store.createThread();
  store.saveHandle(thread.id, "native-handle");
  let attempts = 0;
  const adapter = fakeAdapter({ deleteThread: async () => {
    // The native service may have already deleted some descendants before returning a bad response.
    if (++attempts === 1) throw new AdapterError("protocol_error");
    return { deleted: true, executionStopped: "unconfirmed" };
  } });
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "token",
    userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const remove = () => api(new Request(`http://localhost/v1/workspaces/default/threads/${thread.id}`,
    { method: "DELETE", headers: { authorization: "Bearer token" } }));
  try {
    const pending = await remove();
    expect(pending.status).toBe(503);
    expect(pending.headers.get("retry-after")).toBe("5");
    expect(await pending.json()).toMatchObject({ type: "urn:superclaw:thread_deletion_pending" });
    expect(store.deletingThreads()).toEqual([{ id: thread.id, handle: "native-handle" }]);
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);
    expect(attempts).toBe(2);
  } finally { store.close(); }
});

test("turn input is one typed text item", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-turn-parts-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const adapter = fakeAdapter();
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "token",
    userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const send = (input: unknown) => api(new Request("http://localhost/v1/workspaces/default/turns", { method: "POST",
    headers: { authorization: "Bearer token", "content-type": "application/json", "idempotency-key": "key" },
    body: JSON.stringify({ input, model: "auto" }) }));
  try {
    expect((await send({ text: "abc" })).status).toBe(400);
    expect((await send([{ type: "text", text: "ab" }, { type: "text", text: "c" }])).status).toBe(400);
    const accepted = await send([{ type: "text", text: "abc" }]);
    expect(accepted.status).toBe(202);
    const first = await accepted.json() as { id: string };
    expect(store.getTurn(first.id)?.input).toBe("abc");
  } finally { store.close(); }
});

test("every turn names its model; the chosen alias reaches the agent and can change within a thread", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-model-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const models: string[] = [];
  const adapter = fakeAdapter({ prompt: async (_handle, input) => { models.push(input.model); return completed("ok"); } });
  const execution = new RuntimeExecution(store, adapter, "boot");
  const api = runtimeHttp({ store, execution, token: "token",
    userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  const send = (body: Record<string, unknown>, key: string) => api(new Request("http://localhost/v1/workspaces/default/turns", { method: "POST",
    headers: { authorization: "Bearer token", "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body) }));
  const input = [{ type: "text", text: "hi" }];
  try {
    for (const body of [{ input }, { input, model: "gpt-4o" }]) {
      const rejected = await send(body, "rejected");
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ type: "urn:superclaw:invalid_request" });
    }
    expect(store.listThreads(10).items).toEqual([]);
    const first = await (await send({ input, model: "local-model" }, "one")).json() as { id: string; thread_id: string };
    await execution.waitForIdle();
    expect((await send({ input, model: "cloud-model", thread_id: first.thread_id }, "two")).status).toBe(202);
    await execution.waitForIdle();
    expect(models).toEqual(["local-model", "cloud-model"]);
    // The same key with another model is a different request, not a replay.
    expect(await (await send({ input, model: "auto" }, "one")).json()).toMatchObject({ type: "urn:superclaw:idempotency_mismatch" });
  } finally { store.close(); }
});

test("a non-retryable native deletion failure is not reported as pending", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-delete-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const thread = store.createThread();
  store.saveHandle(thread.id, "native-handle");
  const adapter = fakeAdapter({ deleteThread: async () => { throw new AdapterError("invalid_handle"); } });
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "token",
    userid: "user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
  try {
    const response = await api(new Request(`http://localhost/v1/workspaces/default/threads/${thread.id}`,
      { method: "DELETE", headers: { authorization: "Bearer token" } }));
    expect(response.status).toBe(500);
    expect(response.headers.get("retry-after")).toBeNull();
  } finally { store.close(); }
});

test("a thread shows the agent-generated title once it exists; a caller-set title wins and a failed read leaves null", async () => {
  const home = mkdtempSync(join(tmpdir(), "runtime-http-"));
  homes.push(home);
  const store = new RuntimeStore(home);
  const titles: Record<string, string | null> = { generated: null, mine: "Agent title", broken: "x" };
  const adapter = fakeAdapter({ threadTitle: async (handle) => {
    if (handle === "broken") throw new AdapterError("not_ready");
    return titles[handle] ?? null;
  } });
  const api = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot"), token: "secret", userid: "user",
    bootId: "boot", adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }) });
  const get = (path: string) => api(new Request(`http://localhost/v1/workspaces/default${path}`, { headers: { authorization: "Bearer secret" } }));
  try {
    const generated = store.createThread();
    const mine = store.createThread("Mine");
    const broken = store.createThread();
    store.saveHandle(generated.id, "generated");
    store.saveHandle(mine.id, "mine");
    store.saveHandle(broken.id, "broken");
    const before = store.getThread(generated.id)!.updatedAt;

    expect((await json<{ title: string | null }>(get(`/threads/${generated.id}`))).title).toBeNull();
    titles.generated = "Fix login bug";
    expect((await json<{ title: string | null }>(get(`/threads/${generated.id}`))).title).toBe("Fix login bug");
    expect(store.getThread(generated.id)).toMatchObject({ title: "Fix login bug", updatedAt: before });

    const list = await json<ListJson<{ id: string; title: string | null }>>(get("/threads"));
    expect(Object.fromEntries(list.items.map((item) => [item.id, item.title])))
      .toEqual({ [generated.id]: "Fix login bug", [mine.id]: "Mine", [broken.id]: null });
  } finally { store.close(); }
});
