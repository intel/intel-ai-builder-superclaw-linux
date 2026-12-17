// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RuntimeInstanceEventSchema, RuntimeProblemSchema, RuntimeScheduleRunPageSchema, RuntimeSchedulePageSchema, RuntimeScheduleSchema,
  RuntimeThreadSchema, type RuntimeInstanceEvent, type RuntimeSchedule,
} from "@superclaw/contracts";
import { AdapterError } from "../adapter/errors";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeScheduler } from "./scheduler";
import type { ScheduleLimits } from "./schedule-store";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter } from "./testing/fake-adapter";
import type { AgentAdapter } from "../adapter/types";

const BOOT = "22222222-2222-4222-8222-222222222222";
const homes: string[] = [];
const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});
const body = { name: "Standup", prompt: "Summarise the news", schedule: { kind: "every", minutes: 60 }, model: "auto" };

function start(options: { home?: string; limits?: Partial<ScheduleLimits>; adapter?: Partial<AgentAdapter>; maxEvents?: number; keepaliveMs?: number } = {}) {
  const home = options.home ?? mkdtempSync(join(tmpdir(), "runtime-schedules-http-"));
  if (!options.home) homes.push(home);
  const store = new RuntimeStore(home, { bootId: BOOT, schedules: options.limits, events: options.maxEvents ? { max: options.maxEvents } : undefined });
  const execution = new RuntimeExecution(store, fakeAdapter({ prompt: async () => completed("done"), ...options.adapter }), BOOT);
  const scheduler = new RuntimeScheduler({ store, execution, accepting: async () => true, timeZone: "UTC" });
  const server = Bun.serve({ port: 0, fetch: runtimeHttp({ store, execution, scheduler, token: "secret", userid: "u", bootId: BOOT,
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), eventKeepaliveMs: options.keepaliveMs ?? 60_000 }) });
  closers.push(async () => { scheduler.stop(); server.stop(true); await execution.waitForIdle(); store.close(); });
  const base = `http://127.0.0.1:${server.port}`;
  const send = (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method, headers: { authorization: "Bearer secret", ...(payload === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  const ws = "/v1/workspaces/default";
  const create = async (payload: unknown = body, key = crypto.randomUUID()): Promise<RuntimeSchedule> =>
    (await send("POST", `${ws}/schedules`, payload, { "idempotency-key": key })).json() as Promise<RuntimeSchedule>;
  return { store, execution, scheduler, server, base, send, ws, create, home };
}

const problem = async (response: Response) => RuntimeProblemSchema.parse(await response.json());

test("the public HTTP schedule API stays unchanged: no event metadata or conflict confirmation protocol", async () => {
  const { send, ws, create } = start();
  const day = new Date(Date.now() + 24 * 60 * 60_000);
  day.setUTCHours(15, 0, 0, 0);
  const startAt = day.getTime();
  const first = await create({ ...body, name: "Meeting 15:00-16:00",
    schedule: { kind: "at", at: new Date(startAt).toISOString() } });
  const second = await create({ ...body, name: "Overlapping event 15:30-16:30",
    schedule: { kind: "at", at: new Date(startAt + 30 * 60_000).toISOString() } });
  for (const task of [first, second]) {
    expect(RuntimeScheduleSchema.safeParse(task).success).toBe(true);
    expect(task).not.toHaveProperty("event");
    expect(task).not.toHaveProperty("confirmation");
  }
  expect(RuntimeSchedulePageSchema.parse(await (await send("GET", `${ws}/schedules`)).json()).items).toHaveLength(2);
  const privateField = await send("POST", `${ws}/schedules`, { ...body, event: { kind: "point" } },
    { "idempotency-key": crypto.randomUUID() });
  expect(privateField.status).toBe(400);
});

test("creating a schedule needs an Idempotency-Key, replays the same request, and refuses a different one", async () => {
  const { send, ws } = start();
  expect((await send("POST", `${ws}/schedules`, body)).status).toBe(400);
  expect((await send("POST", `${ws}/schedules`, body, { "idempotency-key": "  " })).status).toBe(400);
  const first = await send("POST", `${ws}/schedules`, body, { "idempotency-key": "k" });
  expect(first.status).toBe(201);
  const schedule = RuntimeScheduleSchema.parse(await first.json());
  const again = await send("POST", `${ws}/schedules`, body, { "idempotency-key": "k" });
  expect(again.status).toBe(201);
  expect(await again.json()).toEqual(schedule);
  const other = await send("POST", `${ws}/schedules`, { ...body, prompt: "Something else" }, { "idempotency-key": "k" });
  expect(other.status).toBe(409);
  expect((await problem(other)).type).toBe("urn:superclaw:idempotency_mismatch");
  // The key of another route does not collide.
  expect((await send("POST", `${ws}/schedules/${schedule.id}/runs`, undefined, { "idempotency-key": "k" })).status).toBe(202);
  expect(RuntimeSchedulePageSchema.parse(await (await send("GET", `${ws}/schedules`)).json()).items).toHaveLength(1);
});

test("a malformed schedule is 400, an invalid time is 422, and the limit is 409", async () => {
  const { send, ws } = start({ limits: { max: 1 } });
  const post = (payload: unknown) => send("POST", `${ws}/schedules`, payload, { "idempotency-key": crypto.randomUUID() });
  for (const bad of [{ ...body, extra: 1 }, { ...body, name: "n".repeat(65) }, { ...body, prompt: "p".repeat(4001) }, { ...body, prompt: " " },
    { ...body, model: "gpt" }, { name: "n", prompt: "p", schedule: { kind: "every", minutes: 60 } }, { ...body, schedule: { kind: "at" } }]) {
    const response = await post(bad);
    expect(response.status, JSON.stringify(bad).slice(0, 60)).toBe(400);
  }
  for (const schedule of [{ kind: "every", minutes: 4 }, { kind: "every", minutes: 527_041 }, { kind: "cron", expr: "* * * * * *" },
    { kind: "cron", expr: "@daily" }, { kind: "cron", expr: "*/2 * * * *" }, { kind: "at", at: "2001-01-01T00:00:00" }, { kind: "at", at: "2026-02-30T10:00:00Z" }]) {
    const response = await post({ ...body, schedule });
    expect(response.status, JSON.stringify(schedule)).toBe(422);
    expect((await problem(response)).type).toBe("urn:superclaw:schedule_invalid");
  }
  expect((await post(body)).status).toBe(201);
  const full = await post(body);
  expect(full.status).toBe(409);
  expect((await problem(full)).type).toBe("urn:superclaw:schedule_limit_reached");
});

test("reading, renaming, disabling, enabling and running a schedule over HTTP", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { send, ws, create, execution, store } = start({ adapter: { prompt: async () => { await gate; return completed("done"); } } });
  const schedule = await create();
  const path = `${ws}/schedules/${schedule.id}`;
  expect(await (await send("GET", path)).json()).toEqual(schedule);
  expect((await send("GET", `${ws}/schedules/33333333-3333-4333-8333-333333333333`)).status).toBe(404);
  expect((await send("GET", `${ws}/schedules/not-a-uuid`)).status).toBe(404);

  const renamed = RuntimeScheduleSchema.parse(await (await send("PATCH", path, { name: "Morning", prompt: "New prompt" })).json());
  expect(renamed).toMatchObject({ name: "Morning", prompt: "New prompt", enabled: true });
  const thread = RuntimeThreadSchema.parse(await (await send("GET", `${ws}/threads/${schedule.thread_id}`)).json());
  expect(thread).toMatchObject({ title: "Morning", schedule_id: schedule.id });
  expect((await send("PATCH", path, { source: "agent" })).status).toBe(400);
  expect((await send("PATCH", path, { name: "" })).status).toBe(400);
  expect((await send("PATCH", path, { schedule: { kind: "every", minutes: 1 } })).status).toBe(422);
  expect((await send("PATCH", path, {})).status).toBe(200);

  const disabled = await (await send("PATCH", path, { enabled: false })).json() as RuntimeSchedule;
  expect(disabled).toMatchObject({ enabled: false, disabled_reason: "user", next_run_at: null });
  expect((await (await send("PATCH", path, { enabled: false })).json() as RuntimeSchedule).disabled_at).toBe(disabled.disabled_at);

  expect((await send("POST", `${path}/runs`)).status).toBe(400); // run now also needs a key
  const run = await send("POST", `${path}/runs`, undefined, { "idempotency-key": "r1" });
  expect(run.status).toBe(202);
  const busy = await send("POST", `${path}/runs`, undefined, { "idempotency-key": "r2" });
  expect(busy.status).toBe(409);
  expect((await problem(busy)).type).toBe("urn:superclaw:schedule_running");
  release();
  await execution.waitForIdle();
  for (let i = 0; i < 100 && store.schedules.activeRun(schedule.id); i++) await Bun.sleep(5);
  const runs = RuntimeScheduleRunPageSchema.parse(await (await send("GET", `${path}/runs`)).json());
  expect(runs.items).toHaveLength(1);
  expect(runs.items[0]).toMatchObject({ trigger: "manual", status: "completed", silent: false });
  expect((await send("GET", `${ws}/schedules/33333333-3333-4333-8333-333333333333/runs`)).status).toBe(404);
  expect((await send("POST", `${ws}/schedules/33333333-3333-4333-8333-333333333333/runs`, undefined, { "idempotency-key": "x" })).status).toBe(404);
  expect(await (await send("PATCH", path, { enabled: true })).json()).toMatchObject({ enabled: true, disabled_reason: null });
  // The enabled schedule plans from its anchor; the key still finds its run.
  expect((await send("POST", `${path}/runs`, undefined, { "idempotency-key": "r1" })).status).toBe(202);
});

test("a schedule thread is marked in the thread list and deleting either one deletes both", async () => {
  const { send, ws, create } = start();
  const schedule = await create();
  const ordinary = await (await send("POST", `${ws}/threads`, {})).json() as { id: string };
  const list = await (await send("GET", `${ws}/threads`)).json() as { items: { id: string; schedule_id: string | null }[] };
  expect(Object.fromEntries(list.items.map((thread) => [thread.id, thread.schedule_id]))).toEqual({ [schedule.thread_id]: schedule.id, [ordinary.id]: null });

  expect((await send("DELETE", `${ws}/threads/${schedule.thread_id}`)).status).toBe(204);
  expect((await send("GET", `${ws}/schedules/${schedule.id}`)).status).toBe(404);
  expect((await send("DELETE", `${ws}/schedules/${schedule.id}`)).status).toBe(404);

  const second = await create();
  expect((await send("DELETE", `${ws}/schedules/${second.id}`)).status).toBe(204);
  expect((await send("GET", `${ws}/threads/${second.thread_id}`)).status).toBe(404);
  expect((await send("DELETE", `${ws}/schedules/${second.id}`)).status).toBe(404);
});

test("a turn trimmed from a schedule thread's context answers its trace with 410 and its result with 200", async () => {
  const { send, ws, create, execution, store } = start({ limits: { contextTurns: 1 }, adapter: { trimThread: async () => true } });
  const schedule = await create();
  const path = `${ws}/schedules/${schedule.id}`;
  const turnIds: string[] = [];
  for (const key of ["r1", "r2"]) {
    const run = await (await send("POST", `${path}/runs`, undefined, { "idempotency-key": key })).json() as { id: string };
    for (let i = 0; i < 200 && store.schedules.activeRun(schedule.id); i++) await Bun.sleep(5);
    await execution.waitForIdle();
    turnIds.push(store.schedules.getRun(run.id)!.turn_id!);
  }
  const trace = await send("GET", `${ws}/turns/${turnIds[0]}/trace`);
  expect(trace.status).toBe(410);
  expect((await problem(trace)).type).toBe("urn:superclaw:trace_unavailable");
  expect(await (await send("GET", `${ws}/turns/${turnIds[0]}/result`)).json()).toMatchObject({ text: "done" });
  expect((await send("GET", `${ws}/turns/${turnIds[1]}/trace`)).status).toBe(200);
});

test("an unconfirmed deletion answers 503 with Retry-After, reads 404 meanwhile, and a retry completes it", async () => {
  let unconfirmed = true;
  const { send, ws, create, execution, store } = start({ adapter: { createThread: async () => "native" as never,
    deleteThread: async () => {
      if (unconfirmed) throw new AdapterError("deletion_unconfirmed");
      return { deleted: true, executionStopped: "unconfirmed" };
    } } });
  const schedule = await create();
  execution.submit("hi", schedule.thread_id, "auto", "chat");
  await execution.waitForIdle();
  const pending = await send("DELETE", `${ws}/schedules/${schedule.id}`);
  expect(pending.status).toBe(503);
  expect(pending.headers.get("retry-after")).toBe("5");
  expect((await problem(pending)).type).toBe("urn:superclaw:thread_deletion_pending");
  expect((await send("GET", `${ws}/schedules/${schedule.id}`)).status).toBe(404);
  expect((await send("GET", `${ws}/threads/${schedule.thread_id}`)).status).toBe(404);
  const head = store.events.head();
  unconfirmed = false;
  expect((await send("DELETE", `${ws}/schedules/${schedule.id}`)).status).toBe(204);
  expect(store.events.head()).toBe(head);
  expect((await send("DELETE", `${ws}/schedules/${schedule.id}`)).status).toBe(404);
});

/** Reads server-sent events until `count` events (not comments) arrived, or the timeout. */
async function read(response: Response, count: number, timeoutMs = 2000): Promise<{ events: RuntimeInstanceEvent[]; ids: string[]; comments: number; raw: string }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  const deadline = Date.now() + timeoutMs;
  const parse = () => {
    const blocks = raw.split("\n\n").filter((block) => block.trim());
    const events = blocks.filter((block) => block.includes("event:"));
    return { blocks, events };
  };
  // Keep one read pending across timeouts: a read abandoned by the race would still swallow the next chunk.
  let pending = reader.read();
  while (parse().events.length < count && Date.now() < deadline) {
    const chunk = await Promise.race([pending, Bun.sleep(50).then(() => null)]);
    if (chunk === null) continue;
    if (chunk.done) break;
    raw += decoder.decode(chunk.value);
    pending = reader.read();
  }
  await reader.cancel();
  const { blocks, events } = parse();
  return { raw, comments: blocks.filter((block) => block.startsWith(":")).length,
    ids: events.map((block) => /^id: (\d+)$/m.exec(block)![1]!),
    events: events.map((block) => RuntimeInstanceEventSchema.parse(JSON.parse(/^data: (.*)$/m.exec(block)![1]!))) };
}

test("the event stream starts after the newest event, pushes new ones with their sequence, and sends keep-alive lines", async () => {
  const { send, create, store } = start({ keepaliveMs: 30 });
  await create(); // before the subscription: not delivered
  const stream = await send("GET", "/v1/events");
  expect(stream.status).toBe(200); // headers arrive with nothing to send yet, not after the first keep-alive
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  expect(stream.headers.get("cache-control")).toBe("no-cache");
  const reading = read(stream, 2);
  const second = await create({ ...body, name: "Second" });
  const { events, ids, raw } = await reading;
  expect(events.map((event) => event.type)).toEqual(["thread.created", "schedule.created"]);
  expect(ids).toEqual(["3", "4"]);
  expect(events[1]).toMatchObject({ seq: 4, boot_id: BOOT, workspace_id: "default", data: { id: second.id } });
  expect(raw).toContain("event: schedule.created");
  expect(store.events.head()).toBe(4);
  const idle = await send("GET", "/v1/events");
  expect((await read(idle, 1, 300)).comments).toBeGreaterThan(1); // the greeting, then keep-alive lines
});

test("the event stream resumes after Last-Event-ID, including after a restart, and answers 410 outside the window", async () => {
  const first = start({ maxEvents: 6 });
  const a = await first.create();
  const b = await first.create({ ...body, name: "B" });
  const resumed = await read(await first.send("GET", "/v1/events", undefined, { "last-event-id": "2" }), 2);
  expect(resumed.events.map((event) => [event.seq, event.type])).toEqual([[3, "thread.created"], [4, "schedule.created"]]);
  expect(resumed.events[1]).toMatchObject({ data: { id: b.id } });
  expect(a.id).not.toBe(b.id);

  const gone = await first.send("GET", "/v1/events", undefined, { "last-event-id": "999" });
  expect(gone.status).toBe(410);
  expect((await problem(gone)).type).toBe("urn:superclaw:replay_unavailable");
  for (const id of ["stale", "-1", "1.5", "", "99999999999999999999"]) {
    expect((await first.send("GET", "/v1/events", undefined, { "last-event-id": id })).status, id).toBe(410);
  }
  expect((await fetch(first.base + "/v1/events")).status).toBe(401);

  // More events than the log keeps: the oldest are gone, and a cursor before them cannot be resumed.
  await first.create({ ...body, name: "C" });
  await first.create({ ...body, name: "D" });
  expect((await first.send("GET", "/v1/events", undefined, { "last-event-id": "1" })).status).toBe(410);
  expect((await first.send("GET", "/v1/events", undefined, { "last-event-id": "2" })).status).toBe(200);
  const head = first.store.events.head();
  for (const close of closers.splice(0).reverse()) await close();

  // The sequence continues across a restart, so the cursor from before it is still good.
  const second = start({ home: first.home });
  const c = await second.create({ ...body, name: "E" });
  const after = await read(await second.send("GET", "/v1/events", undefined, { "last-event-id": String(head) }), 2);
  expect(after.events.map((event) => event.seq)).toEqual([head + 1, head + 2]);
  expect(after.events[1]).toMatchObject({ data: { id: c.id } });
});

test("the event stream reports a run's whole life to a subscriber", async () => {
  const { send, create, ws } = start();
  const schedule = await create();
  const stream = await send("GET", "/v1/events");
  const reading = read(stream, 4);
  expect((await send("POST", `${ws}/schedules/${schedule.id}/runs`, undefined, { "idempotency-key": "now" })).status).toBe(202);
  const { events } = await reading;
  // A run now changes nothing in the schedule itself, so there is no schedule.updated.
  expect(events.map((event) => event.type)).toEqual(["turn.accepted", "turn.started", "turn.finished", "schedule.run.finished"]);
  const finished = events[2]!;
  expect(finished).toMatchObject({ data: { schedule: { schedule_id: schedule.id }, turn: { status: "completed" } } });
  const turnId = (finished.data as { turn: { id: string } }).turn.id;
  expect(await (await send("GET", `${ws}/turns/${turnId}/result`)).json()).toMatchObject({ text: "done" });
});
