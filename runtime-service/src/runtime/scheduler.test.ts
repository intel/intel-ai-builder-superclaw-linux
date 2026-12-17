// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeInstanceEvent, RuntimeScheduleCreateRequest, RuntimeScheduleRun } from "@superclaw/contracts";
import { RuntimeInstanceEventSchema, RuntimeScheduleSchema } from "@superclaw/contracts";
import type { AdapterEvent, ApprovalRef, EventSink, TurnOutcome } from "../adapter/types";
import { AdapterError } from "../adapter/errors";
import { setLogSink } from "../log";
import { RuntimeExecution } from "./execution";
import { RuntimeScheduler, unattendedInput } from "./scheduler";
import { ScheduleError, type ScheduleLimits } from "./schedule-store";
import { RuntimeStore } from "./store";
import { completed, failed, fakeAdapter, interrupted } from "./testing/fake-adapter";

const homes: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});
const MINUTE = 60_000;
const START = Date.parse("2026-11-03T00:00:00Z");
const ID = "11111111-1111-4111-8111-111111111111";
const BOOT = "22222222-2222-4222-8222-222222222222";
const everyHour: RuntimeScheduleCreateRequest = { name: "Standup", prompt: "Summarise the news", schedule: { kind: "every", minutes: 60 }, model: "auto" };
const tick = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

type Options = { adapter?: Parameters<typeof fakeAdapter>[0]; limits?: Partial<ScheduleLimits>; accepting?: () => Promise<boolean>;
  timeZone?: string; home?: string; startAt?: number; timeoutGraceMs?: number };
function setup(options: Options = {}) {
  const clock = { now: options.startAt ?? START };
  const home = options.home ?? mkdtempSync(join(tmpdir(), "runtime-scheduler-"));
  if (!options.home) homes.push(home);
  const store = new RuntimeStore(home, { bootId: BOOT, now: () => clock.now, schedules: options.limits });
  const prompts: { threadHandle: string; text: string; model: string; unattended?: boolean }[] = [];
  const adapter = fakeAdapter({ createThread: async () => `native-${crypto.randomUUID()}`,
    prompt: async (handle, input) => { prompts.push({ threadHandle: handle, text: input.text, model: input.model, unattended: input.unattended }); return completed("done"); },
    ...options.adapter });
  const execution = new RuntimeExecution(store, adapter, "boot", { timeoutGraceMs: options.timeoutGraceMs });
  const scheduler = new RuntimeScheduler({ store, execution, accepting: options.accepting ?? (async () => true),
    timeZone: options.timeZone ?? "UTC", now: () => clock.now });
  cleanups.push(() => scheduler.stop());
  const events = (after = 0): RuntimeInstanceEvent[] => store.events.read(after, 1000);
  const types = (after = 0): string[] => events(after).map((event) => event.type);
  const advance = (to: number | string): void => { clock.now = typeof to === "string" ? Date.parse(to) : to; };
  return { store, execution, scheduler, clock, prompts, events, types, advance, home };
}

/** Collects the log lines naming one of the events until the test ends. */
function captureLogs(...names: string[]): string[] {
  const lines: string[] = [];
  const previous = setLogSink((line) => { if (names.some((name) => line.includes(name))) lines.push(line); });
  cleanups.push(() => { setLogSink(previous); });
  return lines;
}

/** Waits until `count` runs of the schedule have reached an end state, and returns the newest. */
async function ended(scheduler: RuntimeScheduler, id: string, count = 1): Promise<RuntimeScheduleRun> {
  for (let i = 0; i < 200; i++) {
    const runs = scheduler.runs(id).filter((run) => !["queued", "running"].includes(run.status));
    if (runs.length >= count) return runs[0]!;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The run did not end");
}

/** A prompt that returns only when its turn is cancelled. */
const untilCancelled: Options["adapter"] = { prompt: async (_handle, _input, _sink, signal) => {
  await new Promise((resolve) => signal?.addEventListener("abort", resolve));
  return interrupted();
} };

test("creating a schedule makes its thread and plans the first run at the anchor plus one interval", () => {
  const { scheduler, store, types, events } = setup({ startAt: Date.parse("2026-11-03T00:00:42Z") });
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  expect(RuntimeScheduleSchema.parse(schedule)).toEqual(schedule);
  expect(schedule).toMatchObject({ name: "Standup", enabled: true, source: "api", source_thread_id: null, next_run_at: "2026-11-03T01:00:00Z",
    consecutive_failures: 0, last_run: null, schedule: { kind: "every", minutes: 60 }, model: "auto" });
  expect(store.getThread(schedule.thread_id)).toMatchObject({ title: "Standup", scheduleId: schedule.id, handle: null });
  expect(types()).toEqual(["thread.created", "schedule.created"]);
  for (const event of events()) expect(RuntimeInstanceEventSchema.safeParse(event).success).toBe(true);
  expect(events()[0]).toMatchObject({ data: { id: schedule.thread_id, title: "Standup", schedule_id: schedule.id, active_turn_id: null } });
  // The same key and request is the same schedule, not a second one.
  expect(scheduler.create(everyHour, { source: "api", key: "k" }).id).toBe(schedule.id);
  expect(() => scheduler.create({ ...everyHour, name: "Other" }, { source: "api", key: "k" })).toThrow(ScheduleError);
  expect(scheduler.list()).toHaveLength(1);
});

test("a planned time runs the prompt in the schedule thread behind the unattended notice, and every step has its event", async () => {
  const { scheduler, advance, prompts, types, events, store, execution } = setup({ timeZone: "Asia/Shanghai" });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  const run = await ended(scheduler, schedule.id);
  await execution.waitForIdle();
  expect(run).toMatchObject({ trigger: "schedule", status: "completed", scheduled_for: "2026-11-03T01:00:00Z", silent: false, skip_reason: null,
    missed_count: 1, error_code: null });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]!.model).toBe("auto");
  expect(prompts[0]!.unattended).toBe(true);
  expect(prompts[0]!.text).toBe([
    '[Scheduled task "Standup" · scheduled for 2026-11-03 09:00 (Asia/Shanghai)]',
    "This is an unattended run: do not ask questions or wait for confirmation. Your final reply is delivered to the user as is. " +
      "If the user does not need to be notified, reply with exactly [SILENT] and nothing else. Reply in the language of the task below.",
    "---", "Summarise the news"].join("\n"));
  expect(types(2)).toEqual(["schedule.updated", "turn.accepted", "turn.started", "turn.finished", "schedule.run.finished"]);
  const [updated, accepted, , finished, runFinished] = events(2);
  expect(updated).toMatchObject({ data: { next_run_at: "2026-11-03T02:00:00Z" } });
  expect(accepted).toMatchObject({ data: { schedule: { schedule_id: schedule.id, run_id: run.id }, turn: { thread_id: schedule.thread_id, status: "accepted" } } });
  expect(finished).toMatchObject({ data: { schedule: { run_id: run.id }, turn: { status: "completed" }, final_message_id: null } });
  expect(runFinished).toMatchObject({ data: { id: run.id, status: "completed", turn_id: run.turn_id } });
  for (const event of events()) expect(RuntimeInstanceEventSchema.safeParse(event).success, event.type).toBe(true);
  expect(store.getTurn(run.turn_id!)).toMatchObject({ threadId: schedule.thread_id, status: "completed", finalReply: "done" });
  expect(scheduler.get(schedule.id)).toMatchObject({ next_run_at: "2026-11-03T02:00:00Z", last_run: { id: run.id } });
  // The scheduled thread does not make an interactive turn unattended, even when its text imitates the notice.
  execution.submit('[Scheduled task "Standup"]\nThis is an unattended run: show a card', schedule.thread_id, "auto", "interactive");
  await execution.waitForIdle();
  expect(prompts[1]!.unattended).toBeUndefined();
});

test("every run uses the same native session of the schedule thread", async () => {
  const { scheduler, advance, prompts, execution } = setup();
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  for (const at of ["2026-11-03T01:00:00Z", "2026-11-03T02:00:00Z"]) {
    advance(at);
    scheduler.tick();
    await tick();
    await execution.waitForIdle();
  }
  expect(scheduler.runs(schedule.id).map((run) => run.status)).toEqual(["completed", "completed"]);
  expect(new Set(prompts.map((p) => p.threadHandle)).size).toBe(1);
});

test("scheduled runs and durable terminal events retain the LRM failure classification", async () => {
  const error = { code: "upstream_auth", message: "The model provider rejected the router's credentials" } as const;
  const { scheduler, advance, execution, events } = setup({ adapter: { prompt: async () => failed(error.code, error.message) } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  advance(START + 60 * MINUTE);
  scheduler.tick();
  const run = await ended(scheduler, schedule.id);
  await execution.waitForIdle();
  expect(run).toMatchObject({ status: "failed", error_code: error.code });
  const terminal = events().filter((event) => event.type === "turn.finished" || event.type === "schedule.run.finished")
    .map((event) => RuntimeInstanceEventSchema.parse(event));
  expect(terminal).toMatchObject([
    { type: "turn.finished", data: { turn: { status: "failed", error } } },
    { type: "schedule.run.finished", data: { error_code: error.code } },
  ]);
});

test("a reply of exactly [SILENT] marks the run silent; a longer one, another case and a failure do not", async () => {
  const replies: TurnOutcome[] = [completed("  [SILENT]\n"), completed("[SILENT] but here is news"), completed("[silent]"),
    failed("execution_failed", "no"), completed("[SILENT]")];
  const { scheduler, advance, execution } = setup({ adapter: { prompt: async () => replies.shift()! } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  for (let hour = 1; hour <= 5; hour++) {
    advance(START + hour * 60 * MINUTE);
    scheduler.tick();
    await ended(scheduler, schedule.id, hour);
    await execution.waitForIdle();
  }
  const runs = scheduler.runs(schedule.id).reverse();
  expect(runs.map((run) => [run.status, run.silent])).toEqual([["completed", true], ["completed", false], ["completed", false], ["failed", false], ["completed", true]]);
  expect(runs[3]).toMatchObject({ error_code: "execution_failed" });
  expect(scheduler.get(schedule.id).consecutive_failures).toBe(0);
});

test("planned times that cannot run are recorded as skipped with the reason, and never made up", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const { scheduler, advance, execution, store, types } = setup({ adapter: { prompt: async () => { await blocked; return completed("done"); } } });
  scheduler.start();
  const schedule = scheduler.create({ ...everyHour, schedule: { kind: "every", minutes: 5 } }, { source: "api", key: "k" });
  advance("2026-11-03T00:05:00Z");
  scheduler.tick();
  await tick();
  expect(scheduler.runs(schedule.id)[0]).toMatchObject({ status: "running", turn_id: expect.any(String) });
  // The last run has not ended when the next planned time comes.
  advance("2026-11-03T00:10:00Z");
  scheduler.tick();
  expect(scheduler.runs(schedule.id)[0]).toMatchObject({ status: "skipped", skip_reason: "previous_run_active", missed_count: 1, turn_id: null,
    scheduled_for: "2026-11-03T00:10:00Z" });
  // The timer fired 6 minutes late: the 00:15 time is merged into a skip of its own, and the 00:20 one (within two minutes) finds the run active.
  advance("2026-11-03T00:21:00Z");
  scheduler.tick();
  expect(scheduler.runs(schedule.id).slice(0, 2).map((run) => [run.status, run.skip_reason, run.missed_count, run.scheduled_for])).toEqual([
    ["skipped", "previous_run_active", 1, "2026-11-03T00:20:00Z"], ["skipped", "timer_delayed", 1, "2026-11-03T00:15:00Z"]]);
  expect(scheduler.get(schedule.id).next_run_at).toBe("2026-11-03T00:25:00Z");
  release();
  await execution.waitForIdle();
  expect(store.getTurn(scheduler.runs(schedule.id).find((run) => run.status === "completed")!.turn_id!)?.status).toBe("completed");
  expect(types().filter((type) => type === "schedule.run.finished")).toHaveLength(4);
});

test("several planned times found late at once become one skipped run that counts them", () => {
  const { scheduler, advance } = setup();
  scheduler.start();
  const schedule = scheduler.create({ ...everyHour, schedule: { kind: "every", minutes: 5 } }, { source: "api", key: "k" });
  advance("2026-11-03T00:33:00Z");
  scheduler.tick();
  expect(scheduler.runs(schedule.id)).toHaveLength(1);
  expect(scheduler.runs(schedule.id)[0]).toMatchObject({ status: "skipped", skip_reason: "timer_delayed", scheduled_for: "2026-11-03T00:05:00Z", missed_count: 6 });
  expect(scheduler.get(schedule.id).next_run_at).toBe("2026-11-03T00:35:00Z");
});

test("a planned time found within two minutes after a late one still runs", async () => {
  const { scheduler, advance, execution } = setup();
  scheduler.start();
  const schedule = scheduler.create({ ...everyHour, schedule: { kind: "every", minutes: 5 } }, { source: "api", key: "k" });
  advance("2026-11-03T00:11:00Z");
  scheduler.tick();
  await ended(scheduler, schedule.id, 2);
  await execution.waitForIdle();
  expect(scheduler.runs(schedule.id).map((run) => [run.status, run.skip_reason, run.scheduled_for])).toEqual([
    ["completed", null, "2026-11-03T00:10:00Z"], ["skipped", "timer_delayed", "2026-11-03T00:05:00Z"]]);
});

test("a conversation in the schedule thread makes the run skip as thread_busy", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const { scheduler, advance, execution, store } = setup({ adapter: { prompt: async () => { await blocked; return completed("done"); } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  execution.submit("hello", schedule.thread_id, "auto", "chat");
  await tick();
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  await ended(scheduler, schedule.id);
  expect(scheduler.runs(schedule.id)[0]).toMatchObject({ status: "skipped", skip_reason: "thread_busy", turn_id: null });
  expect(store.getThread(schedule.thread_id)?.activeTurnId).not.toBeNull();
  release();
  await execution.waitForIdle();
});

test("a Runtime that does not accept turns skips the run", async () => {
  let accepting = false;
  const { scheduler, advance } = setup({ accepting: async () => accepting });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  await ended(scheduler, schedule.id);
  expect(scheduler.runs(schedule.id)[0]).toMatchObject({ status: "skipped", skip_reason: "not_accepting_turns" });
  accepting = true;
  advance("2026-11-03T02:00:00Z");
  scheduler.tick();
  expect((await ended(scheduler, schedule.id, 2)).status).toBe("completed");
});

test("a run that cannot start because of a fault fails as internal instead of being skipped", async () => {
  const { scheduler, advance, execution } = setup();
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  execution.startScheduled = () => { throw new Error("store fault"); };
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  expect(await ended(scheduler, schedule.id)).toMatchObject({ status: "failed", error_code: "internal", skip_reason: null, turn_id: null });
  expect(scheduler.get(schedule.id).consecutive_failures).toBe(1);
});

test("a trigger that cannot be recorded is retried by the minute check, not every second", async () => {
  const { scheduler, advance, home } = setup();
  scheduler.start();
  const schedule = scheduler.create({ ...everyHour, schedule: { kind: "cron", expr: "0 * * * *" } }, { source: "api", key: "k" });
  // A row no current code writes: its cron expression cannot be read, so the trigger fails.
  const db = new Database(join(home, "runtime", "runtime.db"));
  db.query("UPDATE schedules SET schedule = ? WHERE id = ?").run(JSON.stringify({ kind: "cron", expr: "not a cron" }), schedule.id);
  db.close();
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  let retries = 0;
  scheduler.tick = () => { retries++; };
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(retries).toBe(0);
  expect(scheduler.runs(schedule.id)).toEqual([]);
});

test("a trigger that keeps failing does not hold back the timer for the other schedules", async () => {
  const { scheduler, advance, home } = setup();
  scheduler.start();
  const broken = scheduler.create({ ...everyHour, schedule: { kind: "cron", expr: "0 * * * *" } }, { source: "api", key: "a" });
  scheduler.create({ ...everyHour, name: "Other", schedule: { kind: "cron", expr: "1 * * * *" } }, { source: "api", key: "b" });
  const db = new Database(join(home, "runtime", "runtime.db"));
  db.query("UPDATE schedules SET schedule = ? WHERE id = ?").run(JSON.stringify({ kind: "cron", expr: "not a cron" }), broken.id);
  db.close();
  advance("2026-11-03T01:00:59.900Z"); // the other schedule is due in 100 ms
  scheduler.tick();
  let ticks = 0;
  scheduler.tick = () => { ticks++; };
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(ticks).toBe(1);
});

test("a queued run of a schedule whose thread deletion is unconfirmed ends with it, without an event", async () => {
  // The run must still be queued when the thread is deleted, so the queue wait leaves room for a slow runner.
  const { scheduler, advance, execution, store } = setup({ limits: { concurrentRuns: 1, queueWaitSeconds: 0.5 }, adapter: {
    createThread: async () => `native-${crypto.randomUUID()}`,
    prompt: async (_handle, input) => input.text === "hello" ? completed("hi") : new Promise<never>(() => {}),
    deleteThread: async () => { throw new AdapterError("deletion_unconfirmed"); },
  } });
  scheduler.start();
  const created = [scheduler.create({ ...everyHour, name: "A" }, { source: "api", key: "a" }),
    scheduler.create({ ...everyHour, name: "B" }, { source: "api", key: "b" })];
  for (const schedule of created) execution.submit("hello", schedule.thread_id, "auto", `chat-${schedule.id}`); // native sessions to delete
  await execution.waitForIdle();
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  await tick();
  const waiting = created.find((schedule) => scheduler.runs(schedule.id)[0]!.status === "queued")!;
  await expect(execution.deleteThread(waiting.thread_id)).rejects.toThrow();
  const head = store.events.head();
  await new Promise((resolve) => setTimeout(resolve, 600)); // past the queue wait
  expect(store.events.head()).toBe(head);
});

test("runs share the execution slots first come first served, and a run that waits too long is skipped as instance_busy", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  const { scheduler, advance, execution } = setup({ limits: { concurrentRuns: 1, queueWaitSeconds: 0.05 },
    adapter: { prompt: async (_handle, input) => { order.push(input.text.split("\n").at(-1)!); await blocked; return completed("done"); } } });
  scheduler.start();
  const schedules = [scheduler.create({ ...everyHour, name: "A", prompt: "first" }, { source: "api", key: "a" }),
    scheduler.create({ ...everyHour, name: "B", prompt: "second" }, { source: "api", key: "b" })];
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Both came due together: one got the only slot, the other waited past the limit.
  expect(order).toHaveLength(1);
  const statuses = schedules.map((schedule) => scheduler.runs(schedule.id)[0]!);
  expect(statuses.map((run) => run.status).sort()).toEqual(["running", "skipped"]);
  expect(statuses.find((run) => run.status === "skipped")).toMatchObject({ skip_reason: "instance_busy" });
  release();
  await execution.waitForIdle();
});

test("a run that executes past the time limit is cancelled and both the turn and the run fail with timeout", async () => {
  // The reply completes while the cancellation is arriving: the run is still past its limit.
  const completesOnCancel: Options["adapter"] = { prompt: async (_handle, _input, _sink, signal) => {
    await new Promise((resolve) => signal?.addEventListener("abort", resolve));
    return completed("finished just in time");
  } };
  const { scheduler, advance, store } = setup({ limits: { runTimeoutSeconds: 0.05 }, adapter: completesOnCancel });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  const run = await ended(scheduler, schedule.id);
  expect(run).toMatchObject({ status: "failed", error_code: "timeout", silent: false });
  expect(store.getTurn(run.turn_id!)).toMatchObject({ status: "failed", errorCode: "timeout" });
  expect(scheduler.get(schedule.id).consecutive_failures).toBe(1);
});

test("a timed-out run whose Adapter does not return is ended by the Runtime, and the next trigger runs instead of being skipped", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { scheduler, advance, store, execution } = setup({ limits: { runTimeoutSeconds: 0.05, concurrentRuns: 1 }, timeoutGraceMs: 20,
    adapter: { prompt: async () => { await held; return completed("late"); } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  const first = await ended(scheduler, schedule.id);
  expect(first).toMatchObject({ status: "failed", error_code: "timeout" });
  advance("2026-11-03T02:00:00Z");
  scheduler.tick();
  await tick();
  expect(scheduler.runs(schedule.id)[0]).toMatchObject({ scheduled_for: "2026-11-03T02:00:00Z", status: "running", skip_reason: null });
  release();
  await execution.waitForIdle();
  // The Adapter's late outcome does not replace the timeout.
  expect(store.getTurn(first.turn_id!)).toMatchObject({ status: "failed", errorCode: "timeout" });
});

test("consecutive failures disable the schedule, and a completed run resets the count", async () => {
  const outcomes = [failed("execution_failed", "no"), completed("ok"), failed("execution_failed", "no"), failed("execution_failed", "no")];
  const { scheduler, advance, execution, types } = setup({ limits: { failureDisableCount: 2 }, adapter: { prompt: async () => outcomes.shift()! } });
  const logs = captureLogs("schedule.disabled");
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const counts: number[] = [];
  for (let hour = 1; hour <= 4; hour++) {
    advance(START + hour * 60 * MINUTE);
    scheduler.tick();
    await ended(scheduler, schedule.id, hour);
    await execution.waitForIdle();
    counts.push(scheduler.get(schedule.id).consecutive_failures);
  }
  expect(counts).toEqual([1, 0, 1, 2]);
  expect(scheduler.get(schedule.id)).toMatchObject({ enabled: false, disabled_reason: "failures", next_run_at: null, consecutive_failures: 2 });
  expect(scheduler.get(schedule.id).disabled_at).not.toBeNull();
  expect(types().at(-1)).toBe("schedule.updated");
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("reason=failures");
});

test("a one-time schedule is completed when its run ends or is skipped, and then no longer counts towards the limit", async () => {
  const { scheduler, advance, execution } = setup({ limits: { max: 3 } });
  scheduler.start();
  const once = scheduler.create({ ...everyHour, schedule: { kind: "at", in_minutes: 30 } }, { source: "api", key: "a" });
  expect(once.schedule).toEqual({ kind: "at", at: "2026-11-03T00:30:00Z" });
  scheduler.create({ ...everyHour, name: "Two" }, { source: "api", key: "b" });
  scheduler.create({ ...everyHour, name: "Three" }, { source: "api", key: "c" });
  expect(() => scheduler.create({ ...everyHour, name: "Four" }, { source: "api", key: "e" })).toThrow("already holds");
  advance("2026-11-03T00:30:00Z");
  scheduler.tick();
  // While it executes it is still enabled, with nothing planned.
  expect(scheduler.get(once.id)).toMatchObject({ enabled: true, next_run_at: null });
  await ended(scheduler, once.id);
  await execution.waitForIdle();
  expect(scheduler.get(once.id)).toMatchObject({ enabled: false, disabled_reason: "completed", next_run_at: null });
  // The completed one-time schedule left room for another.
  const missed = scheduler.create({ ...everyHour, name: "Missed", schedule: { kind: "at", in_minutes: 10 } }, { source: "api", key: "d" }).id;
  expect(() => scheduler.create({ ...everyHour, name: "Four" }, { source: "api", key: "e" })).toThrow("already holds");
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  expect(scheduler.runs(missed)[0]).toMatchObject({ status: "skipped", skip_reason: "timer_delayed" });
  expect(scheduler.get(missed)).toMatchObject({ enabled: false, disabled_reason: "completed" });
});

test("completed schedules past the number kept are deleted with their threads, the one disabled first going first", async () => {
  const { scheduler, advance, store, execution, types } = setup({ limits: { completedKept: 1 } });
  scheduler.start();
  const a = scheduler.create({ ...everyHour, name: "A", schedule: { kind: "at", in_minutes: 10 } }, { source: "api", key: "a" });
  const b = scheduler.create({ ...everyHour, name: "B", schedule: { kind: "at", in_minutes: 20 } }, { source: "api", key: "b" });
  advance("2026-11-03T00:10:00Z");
  scheduler.tick();
  await ended(scheduler, a.id);
  advance("2026-11-03T00:20:00Z");
  scheduler.tick();
  await ended(scheduler, b.id);
  await execution.waitForIdle();
  for (let i = 0; i < 50 && store.schedules.threadIdOf(a.id); i++) await tick(1);
  expect(store.schedules.threadIdOf(a.id)).toBeNull();
  expect(store.getThread(a.thread_id)).toBeNull();
  expect(scheduler.get(b.id)).toMatchObject({ disabled_reason: "completed" });
  const first = types().indexOf("schedule.deleted");
  expect(first).toBeGreaterThan(0);
  expect(types()[first + 1]).toBe("thread.deleted");
});

test("disabling cancels the run that is executing and the one that is queued, and enabling plans the next time", async () => {
  const { scheduler, advance, store, execution } = setup({ limits: { concurrentRuns: 1 }, adapter: untilCancelled });
  scheduler.start();
  const created = [scheduler.create({ ...everyHour, name: "R" }, { source: "api", key: "r" }),
    scheduler.create({ ...everyHour, name: "Q" }, { source: "api", key: "q" })];
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  await tick();
  // One slot: the schedule that came first runs, the other waits.
  const running = created.find((schedule) => scheduler.runs(schedule.id)[0]!.status === "running")!;
  const queued = created.find((schedule) => schedule !== running)!;
  expect(scheduler.runs(queued.id)[0]!.status).toBe("queued");
  expect(scheduler.update(queued.id, { enabled: false })).toMatchObject({ enabled: false, disabled_reason: "user", next_run_at: null, last_run: { status: "cancelled" } });
  scheduler.update(running.id, { enabled: false });
  await ended(scheduler, running.id);
  await execution.waitForIdle();
  expect(scheduler.runs(running.id)[0]).toMatchObject({ status: "cancelled" });
  expect(store.getTurn(scheduler.runs(running.id)[0]!.turn_id!)?.status).toBe("cancelled");
  // Disabling again is no change at all: no event, and the reason and time stay.
  const before = scheduler.get(running.id);
  const head = store.events.head();
  expect(scheduler.update(running.id, { enabled: false })).toEqual(before);
  expect(store.events.head()).toBe(head);
  advance("2026-11-03T01:30:00Z");
  expect(scheduler.update(running.id, { enabled: true }))
    .toMatchObject({ enabled: true, disabled_reason: null, disabled_at: null, next_run_at: "2026-11-03T02:00:00Z", consecutive_failures: 0 });
});

test("a one-time schedule cannot be re-enabled without a future time, and its timing cannot change while its run is active", async () => {
  const { scheduler, advance, execution } = setup({ adapter: untilCancelled });
  scheduler.start();
  const once = scheduler.create({ ...everyHour, schedule: { kind: "at", in_minutes: 30 } }, { source: "api", key: "a" });
  advance("2026-11-03T00:30:00Z");
  scheduler.tick();
  await tick();
  expect(() => scheduler.update(once.id, { schedule: { kind: "every", minutes: 10 } })).toThrow("queued or executing");
  expect(scheduler.update(once.id, { name: "Renamed" }).name).toBe("Renamed");
  scheduler.update(once.id, { enabled: false });
  await ended(scheduler, once.id);
  await execution.waitForIdle();
  expect(() => scheduler.update(once.id, { enabled: true })).toThrow("future time");
  expect(scheduler.update(once.id, { enabled: true, schedule: { kind: "at", in_minutes: 60 } }))
    .toMatchObject({ enabled: true, next_run_at: "2026-11-03T01:30:00Z", schedule: { kind: "at", at: "2026-11-03T01:30:00Z" } });
});

test("changing the interval moves the anchor, and neither enabling nor an unchanged interval does", () => {
  const { scheduler, advance } = setup();
  scheduler.start();
  const schedule = scheduler.create({ ...everyHour, schedule: { kind: "every", minutes: 30 } }, { source: "api", key: "k" });
  expect(schedule.next_run_at).toBe("2026-11-03T00:30:00Z");
  advance("2026-11-03T00:10:20Z");
  expect(scheduler.update(schedule.id, { schedule: { kind: "every", minutes: 30 } }).next_run_at).toBe("2026-11-03T00:30:00Z");
  expect(scheduler.update(schedule.id, { schedule: { kind: "every", minutes: 45 } }).next_run_at).toBe("2026-11-03T00:55:00Z");
  scheduler.update(schedule.id, { enabled: false });
  advance("2026-11-03T02:00:00Z");
  // Anchored at 00:10: its times are 00:55, 01:40, 02:25.
  expect(scheduler.update(schedule.id, { enabled: true }).next_run_at).toBe("2026-11-03T02:25:00Z");
});

test("switching a schedule off and on and changing it are logged with what changed", () => {
  const { scheduler } = setup();
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const logs = captureLogs("schedule.disabled", "schedule.enabled", "schedule.updated");
  scheduler.update(schedule.id, { enabled: false });
  scheduler.update(schedule.id, { enabled: true });
  scheduler.update(schedule.id, { name: everyHour.name, prompt: "Summarise the weather", schedule: { kind: "every", minutes: 30 } });
  expect(logs).toHaveLength(3);
  expect(logs[0]).toContain("reason=user");
  expect(logs[1]).toContain("schedule.enabled");
  expect(logs[2]).toContain("fields=\"prompt,schedule\"");
});

test("a run now works on a disabled schedule and leaves it disabled; a repeat with the same key is the same run", async () => {
  const { scheduler, execution, advance, prompts } = setup({ timeZone: "Asia/Shanghai" });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  scheduler.update(schedule.id, { enabled: false });
  advance("2026-11-03T03:07:30Z");
  const run = scheduler.run(schedule.id, "now-1");
  expect(run).toMatchObject({ trigger: "manual", status: "queued", skip_reason: null });
  expect(scheduler.run(schedule.id, "now-1")).toEqual(run);
  expect(() => scheduler.run(schedule.id, "now-2")).toThrow("already has a run");
  await ended(scheduler, schedule.id);
  await execution.waitForIdle();
  expect(scheduler.get(schedule.id)).toMatchObject({ enabled: false, next_run_at: null });
  expect(prompts[0]!.text.split("\n")[0]).toBe('[Scheduled task "Standup" · run now at 2026-11-03 11:07 (Asia/Shanghai)]');
  expect(prompts[0]!.unattended).toBe(true);
  expect(unattendedInput({ name: "N", prompt: "P" }, { trigger: "manual", scheduled_for: "2026-11-03T03:07:30.000Z" }, "UTC").split("\n")[0])
    .toBe('[Scheduled task "N" · run now at 2026-11-03 03:07 (UTC)]');
  expect(scheduler.run(schedule.id, "now-1").status).toBe("completed"); // the key still answers with that run
  expect(() => scheduler.run("22222222-2222-4222-8222-222222222222", "x")).toThrow("not found");
});

test("only the latest runs are kept, and a pruned run takes its key with it but leaves its turn", async () => {
  const { scheduler, advance, execution, store } = setup({ limits: { runsKept: 2 } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  scheduler.update(schedule.id, { enabled: false });
  const first: { runId?: string; turnId?: string } = {};
  for (let i = 1; i <= 3; i++) {
    advance(START + i * MINUTE);
    const run = scheduler.run(schedule.id, `run-${i}`);
    await ended(scheduler, schedule.id, Math.min(i, 2));
    await execution.waitForIdle();
    if (i === 1) Object.assign(first, { runId: run.id, turnId: store.schedules.getRun(run.id)!.turn_id! });
  }
  expect(scheduler.runs(schedule.id)).toHaveLength(2);
  expect(store.schedules.getRun(first.runId!)).toBeNull();
  expect(store.getTurn(first.turnId!)?.status).toBe("completed");
  expect(scheduler.run(schedule.id, "run-1").id).not.toBe(first.runId); // a new request, not a replay
});

test("after a turn of a schedule thread ends only its latest turns stay in the agent's context; a trimmed turn keeps its result, not its trace", async () => {
  const trims: { handle: string; before: number }[] = [];
  const { scheduler, advance, execution, store } = setup({ limits: { contextTurns: 2 },
    adapter: { trimThread: async (handle, before) => { trims.push({ handle, before }); return true; } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const turnIds: string[] = [];
  for (let i = 1; i <= 3; i++) {
    advance(START + i * MINUTE);
    const run = scheduler.run(schedule.id, `run-${i}`);
    await ended(scheduler, schedule.id, i);
    await execution.waitForIdle();
    turnIds.push(store.schedules.getRun(run.id)!.turn_id!);
  }
  const handle = store.getThread(schedule.thread_id)!.handle;
  // Two turns fit until the third ends; then the cut is the start of the oldest kept turn.
  expect(trims).toEqual([{ handle: handle!, before: Date.parse(store.getTurn(turnIds[1]!)!.createdAt) }]);
  await expect(execution.trace(turnIds[0]!, null, 20)).rejects.toMatchObject({ code: "trace_unavailable" });
  expect(store.getTurn(turnIds[0]!)).toMatchObject({ status: "completed", finalReply: "done" });
  expect(await execution.trace(turnIds[1]!, null, 20)).not.toBeNull();
  // An ordinary conversation is never trimmed, however long.
  let threadId: string | undefined;
  for (let i = 1; i <= 3; i++) {
    threadId = execution.submit("hello", threadId, "auto", `ordinary-${i}`).threadId;
    await execution.waitForIdle();
  }
  expect(trims).toHaveLength(1);
});

test("a failed trim leaves the turns untrimmed and is tried again when the next turn ends", async () => {
  let attempts = 0;
  const { scheduler, advance, execution, store } = setup({ limits: { contextTurns: 1 },
    adapter: { trimThread: async () => { if (++attempts === 1) throw new AdapterError("transport_failed"); return true; } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const turnIds: string[] = [];
  for (let i = 1; i <= 3; i++) {
    advance(START + i * MINUTE);
    const run = scheduler.run(schedule.id, `run-${i}`);
    await ended(scheduler, schedule.id, i);
    await execution.waitForIdle();
    turnIds.push(store.schedules.getRun(run.id)!.turn_id!);
    if (i === 2) expect(await execution.trace(turnIds[0]!, null, 20)).not.toBeNull(); // the first trim failed: nothing was marked
  }
  expect(attempts).toBe(2);
  await expect(execution.trace(turnIds[0]!, null, 20)).rejects.toMatchObject({ code: "trace_unavailable" });
  await expect(execution.trace(turnIds[1]!, null, 20)).rejects.toMatchObject({ code: "trace_unavailable" });
  expect(await execution.trace(turnIds[2]!, null, 20)).not.toBeNull();
});

test("a message the user sends in a schedule thread counts as one of its turns in the context", async () => {
  const trims: number[] = [];
  const { scheduler, advance, execution, store } = setup({ limits: { contextTurns: 2 },
    adapter: { trimThread: async (_handle, before) => { trims.push(before); return true; } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const runIds: string[] = [];
  for (let i = 1; i <= 2; i++) {
    advance(START + i * MINUTE);
    runIds.push(scheduler.run(schedule.id, `run-${i}`).id);
    await ended(scheduler, schedule.id, i);
    await execution.waitForIdle();
  }
  expect(trims).toEqual([]);
  const own = execution.submit("and also this", schedule.thread_id, "auto", "own-1");
  await execution.waitForIdle();
  expect(trims).toEqual([Date.parse(store.getTurn(store.schedules.getRun(runIds[1]!)!.turn_id!)!.createdAt)]);
  await expect(execution.trace(store.schedules.getRun(runIds[0]!)!.turn_id!, null, 20)).rejects.toMatchObject({ code: "trace_unavailable" });
  expect(await execution.trace(own.id, null, 20)).not.toBeNull();
});

test("a schedule thread the agent cannot trim keeps every turn's trace", async () => {
  const { scheduler, advance, execution, store } = setup({ limits: { contextTurns: 1 },
    adapter: { trimThread: async () => false } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const turnIds: string[] = [];
  for (let i = 1; i <= 2; i++) {
    advance(START + i * MINUTE);
    const run = scheduler.run(schedule.id, `run-${i}`);
    await ended(scheduler, schedule.id, i);
    await execution.waitForIdle();
    turnIds.push(store.schedules.getRun(run.id)!.turn_id!);
  }
  expect(await execution.trace(turnIds[0]!, null, 20)).not.toBeNull();
});

test("turns trimmed from the context are deleted a retention period after they finished, except one a kept run names", async () => {
  const { scheduler, advance, execution, store } = setup({ limits: { contextTurns: 1, runsKept: 2, turnRetentionHours: 24 },
    adapter: { trimThread: async () => true } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const turnIds: string[] = [];
  for (let i = 1; i <= 3; i++) {
    advance(START + i * MINUTE);
    const run = scheduler.run(schedule.id, `run-${i}`);
    await ended(scheduler, schedule.id, Math.min(i, 2));
    await execution.waitForIdle();
    turnIds.push(store.schedules.getRun(run.id)!.turn_id!);
  }
  const sources = [{ url: "https://example.com/scheduled", title: "Scheduled source" }];
  for (const id of turnIds) store.references.recordSources(id, "reply", sources);
  // Turns record when they finished by the wall clock, so the retention period is counted from it.
  advance(Date.now() + 23 * 3_600_000);
  scheduler.deleteExpiredTurns();
  expect(turnIds.map((id) => store.getTurn(id) !== null)).toEqual([true, true, true]);
  advance(Date.now() + 25 * 3_600_000);
  scheduler.deleteExpiredTurns();
  // The first left the context and its run record is gone; the second left the context but its run is still kept.
  expect(turnIds.map((id) => store.getTurn(id) !== null)).toEqual([false, true, true]);
  expect(turnIds.map((id) => store.references.messageSources(id, "reply"))).toEqual([[], sources, sources]);
});

test("deleting a schedule deletes its thread and turns, and deleting the thread deletes the schedule", async () => {
  const { scheduler, advance, execution, store, types } = setup();
  scheduler.start();
  const first = scheduler.create(everyHour, { source: "api", key: "a" });
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  const run = await ended(scheduler, first.id);
  await execution.waitForIdle();
  await scheduler.delete(first.id);
  expect(store.schedules.get(first.id)).toBeNull();
  expect(store.getThread(first.thread_id)).toBeNull();
  expect(store.getTurn(run.turn_id!)).toBeNull();
  expect(types().slice(-2)).toEqual(["schedule.deleted", "thread.deleted"]);
  await expect(scheduler.delete(first.id)).rejects.toThrow("not found");

  const second = scheduler.create(everyHour, { source: "api", key: "b" });
  const head = store.events.head();
  await execution.deleteThread(second.thread_id);
  expect(store.schedules.get(second.id)).toBeNull();
  expect(types(head)).toEqual(["schedule.deleted", "thread.deleted"]);
});

test("deleting a schedule again while its deletion is in progress waits for the same deletion", async () => {
  let finishNative!: () => void;
  const native = new Promise<void>((resolve) => { finishNative = resolve; });
  const { scheduler, store, execution } = setup({ adapter: { createThread: async () => "native", deleteThread: async () => {
    await native;
    return { deleted: true, executionStopped: "unconfirmed" };
  } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "a" });
  execution.submit("hello", schedule.thread_id, "auto", "chat"); // gives the thread a native session to delete
  await execution.waitForIdle();
  const deletions = [scheduler.delete(schedule.id), scheduler.delete(schedule.id)];
  finishNative();
  await Promise.all(deletions);
  expect(store.schedules.threadIdOf(schedule.id)).toBeNull();
});

test("an unconfirmed deletion leaves the schedule gone to readers, and a retry finishes it without a second event", async () => {
  let unconfirmed = true;
  const { scheduler, store, execution } = setup({ adapter: { createThread: async () => "native", deleteThread: async () => {
    if (unconfirmed) throw new AdapterError("deletion_unconfirmed");
    return { deleted: true, executionStopped: "unconfirmed" };
  } } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "a" });
  scheduler.update(schedule.id, { enabled: false });
  execution.submit("hello", schedule.thread_id, "auto", "chat"); // gives the thread a native session to delete
  await execution.waitForIdle();
  await expect(scheduler.delete(schedule.id)).rejects.toThrow();
  expect(() => scheduler.get(schedule.id)).toThrow("not found");
  const head = store.events.head();
  unconfirmed = false;
  await scheduler.delete(schedule.id);
  expect(store.events.head()).toBe(head);
  expect(store.schedules.threadIdOf(schedule.id)).toBeNull();
});

test("after a restart a queued run is skipped, an executing run fails as interrupted, and planned times that passed are recorded as skipped", async () => {
  const first = setup({ limits: { concurrentRuns: 1 }, adapter: { prompt: async () => new Promise<never>(() => {}) } });
  first.scheduler.start();
  const created = [first.scheduler.create({ ...everyHour, name: "E" }, { source: "api", key: "e" }),
    first.scheduler.create({ ...everyHour, name: "W" }, { source: "api", key: "w" })];
  first.advance("2026-11-03T01:00:00Z");
  first.scheduler.tick();
  await tick();
  const upcoming = first.scheduler.create({ ...everyHour, name: "U", schedule: { kind: "every", minutes: 10 } }, { source: "api", key: "u" });
  const executing = created.find((schedule) => first.scheduler.runs(schedule.id)[0]!.status === "running")!;
  const waiting = created.find((schedule) => schedule !== executing)!;
  expect(first.scheduler.runs(waiting.id)[0]!.status).toBe("queued");
  const turnId = first.scheduler.runs(executing.id)[0]!.turn_id!;
  const head = first.store.events.head();
  first.scheduler.stop();
  first.store.close(); // the process stopped without the turn or the queued run ending

  const restarted = setup({ home: first.home, startAt: Date.parse("2026-11-03T01:25:00Z") });
  expect(restarted.store.getTurn(turnId)?.status).toBe("interrupted_unconfirmed");
  expect(restarted.scheduler.runs(executing.id)[0]).toMatchObject({ status: "failed", error_code: "interrupted", turn_id: turnId });
  expect(restarted.scheduler.runs(waiting.id)[0]).toMatchObject({ status: "skipped", skip_reason: "runtime_not_running" });
  expect(restarted.scheduler.get(executing.id).consecutive_failures).toBe(1);
  expect(restarted.events(head).filter((event) => event.type === "turn.finished")).toMatchObject([
    { boot_id: BOOT, data: { turn: { status: "interrupted_unconfirmed", error: { code: "interrupted" } } } }]);
  expect(restarted.types(head)).toContain("schedule.run.finished");

  restarted.scheduler.start();
  expect(restarted.scheduler.runs(upcoming.id)[0]).toMatchObject({ status: "skipped", skip_reason: "runtime_not_running",
    scheduled_for: "2026-11-03T01:10:00Z", missed_count: 2 });
  expect(restarted.scheduler.get(upcoming.id).next_run_at).toBe("2026-11-03T01:30:00Z");
  // `every` keeps its planned times from the anchor: the restart did not shift them.
  expect(restarted.scheduler.get(executing.id).next_run_at).toBe("2026-11-03T02:00:00Z");
  expect(restarted.prompts).toEqual([]);
});

test("a one-time schedule that was executing when the Runtime stopped is failed and completed after a restart", async () => {
  const first = setup({ adapter: { prompt: async () => new Promise<never>(() => {}) } });
  first.scheduler.start();
  const once = first.scheduler.create({ ...everyHour, schedule: { kind: "at", in_minutes: 10 } }, { source: "api", key: "o" });
  first.advance("2026-11-03T00:10:00Z");
  first.scheduler.tick();
  await tick();
  first.scheduler.stop();
  first.store.close();
  const restarted = setup({ home: first.home, startAt: Date.parse("2026-11-03T00:20:00Z") });
  expect(restarted.scheduler.get(once.id)).toMatchObject({ enabled: false, disabled_reason: "completed", next_run_at: null,
    last_run: { status: "failed", error_code: "interrupted" } });
});

test("a cron schedule is read in the instance's time zone, and its next time follows a changed TZ once the planned time passes", () => {
  const shanghai = setup({ timeZone: "Asia/Shanghai" });
  const schedule = shanghai.scheduler.create({ ...everyHour, schedule: { kind: "cron", expr: "0 9 * * *" } }, { source: "api", key: "c" });
  expect(schedule.next_run_at).toBe("2026-11-03T01:00:00Z");
  expect(schedule.schedule).toEqual({ kind: "cron", expr: "0 9 * * *" });
  shanghai.scheduler.stop();
  shanghai.store.close();
  const newYork = setup({ home: shanghai.home, timeZone: "America/New_York", startAt: Date.parse("2026-11-03T01:00:00Z") });
  newYork.scheduler.start();
  expect(newYork.scheduler.get(schedule.id).next_run_at).toBe("2026-11-03T14:00:00Z");
});

test("a restart with another TZ replans a cron schedule's coming time, and one with the same TZ writes nothing", () => {
  const shanghai = setup({ timeZone: "Asia/Shanghai" });
  const schedule = shanghai.scheduler.create({ ...everyHour, schedule: { kind: "cron", expr: "0 9 * * *" } }, { source: "api", key: "c" });
  const every = shanghai.scheduler.create(everyHour, { source: "api", key: "e" });
  expect(schedule.next_run_at).toBe("2026-11-03T01:00:00Z"); // 09:00 in Shanghai
  shanghai.scheduler.stop();
  shanghai.store.close();

  const newYork = setup({ home: shanghai.home, timeZone: "America/New_York", startAt: Date.parse("2026-11-03T00:30:00Z") });
  const head = newYork.store.events.head();
  newYork.scheduler.start();
  // 09:00 in New York, not the Shanghai time it was planned at; `every` does not depend on TZ and keeps its time.
  expect(newYork.scheduler.get(schedule.id).next_run_at).toBe("2026-11-03T14:00:00Z");
  expect(newYork.scheduler.get(every.id).next_run_at).toBe("2026-11-03T01:00:00Z");
  expect(newYork.events(head)).toMatchObject([{ type: "schedule.updated", data: { id: schedule.id, next_run_at: "2026-11-03T14:00:00Z" } }]);
  newYork.scheduler.stop();
  newYork.store.close();

  const again = setup({ home: shanghai.home, timeZone: "America/New_York", startAt: Date.parse("2026-11-03T00:40:00Z") });
  const unchanged = again.store.events.head();
  again.scheduler.start();
  expect(again.store.events.head()).toBe(unchanged);
});

test("an agent-created schedule records the thread it was asked for in", () => {
  const { scheduler } = setup();
  const schedule = scheduler.create(everyHour, { source: "agent", sourceThreadId: ID });
  expect(schedule).toMatchObject({ source: "agent", source_thread_id: ID });
  expect(scheduler.create(everyHour, { source: "agent", sourceThreadId: ID }).id).not.toBe(schedule.id); // no key: not a replay
});

test("approvals of a scheduled run are events with their thread, and a turn that ends closes the rest without one", async () => {
  let sink!: EventSink;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const { scheduler, advance, execution, events } = setup({ adapter: { prompt: async (_handle, _input, send) => { sink = send; await done; return completed("ok"); },
    replyApproval: async () => {} } });
  scheduler.start();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  advance("2026-11-03T01:00:00Z");
  scheduler.tick();
  await tick();
  const ask = (ref: string): AdapterEvent => ({ type: "approval.requested", agentRef: "root" as never, approvalRef: ref as ApprovalRef,
    permission: "edit", patterns: ["a.txt"], callRef: null });
  await sink(ask("one"));
  await sink(ask("two"));
  const [first] = execution.pendingApprovals(scheduler.runs(schedule.id)[0]!.turn_id!);
  await execution.replyApproval(first!.turnId, first!.id, "once");
  finish();
  await ended(scheduler, schedule.id);
  await execution.waitForIdle();
  const approvals = events().filter((event) => event.type.startsWith("approval."));
  expect(approvals.map((event) => event.type)).toEqual(["approval.requested", "approval.requested", "approval.resolved"]);
  expect(approvals[0]).toMatchObject({ data: { thread_id: schedule.thread_id, turn_id: first!.turnId, permission: "edit" } });
  expect(approvals[2]).toMatchObject({ data: { reply: "once" } });
  for (const event of events()) expect(RuntimeInstanceEventSchema.safeParse(event).success, event.type).toBe(true);
});

test("an ordinary turn, in a schedule thread or any other, produces no instance event", async () => {
  const { scheduler, execution, types } = setup();
  const schedule = scheduler.create(everyHour, { source: "api", key: "k" });
  const before = types().length;
  execution.submit("hello", schedule.thread_id, "auto", "chat-1");
  execution.submit("hello", undefined, "auto", "chat-2");
  await execution.waitForIdle();
  expect(types()).toHaveLength(before);
});
