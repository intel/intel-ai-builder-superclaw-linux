// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RuntimeScheduleOperationSchema, RuntimeScheduleOperationResultSchema, type RuntimeScheduleOperation, type RuntimeScheduleOperationResult,
} from "@superclaw/contracts";
import type { ThreadHandle } from "../adapter/types";
import { RuntimeExecution, publicTurn } from "./execution";
import { RuntimeScheduler } from "./scheduler";
import { scheduleOperations } from "./schedule-operations";
import { RuntimeStore } from "./store";
import { completed, fakeAdapter } from "./testing/fake-adapter";

const homes: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});
const BOOT = "22222222-2222-4222-8222-222222222222";
const START = Date.parse("2026-11-03T00:00:00Z");
const clock = { now: START };
const every = { kind: "every", minutes: 60 } as const;

/** Runtime with an agent that, in each turn it runs, makes the calls `script` names. */
function setup() {
  clock.now = START;
  const home = mkdtempSync(join(tmpdir(), "runtime-schedule-ops-"));
  homes.push(home);
  const store = new RuntimeStore(home, { bootId: BOOT, now: () => clock.now });
  const log: { input: string; results: RuntimeScheduleOperationResult[] }[] = [];
  let script: ((handle: ThreadHandle, input: string) => Promise<{ calls: unknown[]; delegated?: boolean }>) | undefined;
  const execution = new RuntimeExecution(store, fakeAdapter({ createThread: async () => `native-${crypto.randomUUID()}`,
    prompt: async (handle, input) => {
      const planned = await script?.(handle, input.text) ?? { calls: [] };
      const results: RuntimeScheduleOperationResult[] = [];
      for (const request of planned.calls) {
        const parsed = RuntimeScheduleOperationSchema.safeParse(request);
        results.push(await ops({ thread: handle, delegated: planned.delegated ?? false }, request,
          parsed.success && parsed.data.action === "create" && parsed.data.schedule.kind === "at" ? { kind: "point" } : undefined));
      }
      log.push({ input: input.text, results });
      return completed("done");
    } }), BOOT);
  const scheduler = new RuntimeScheduler({ store, execution, accepting: async () => true, timeZone: "Asia/Shanghai", now: () => clock.now });
  const ops = scheduleOperations({ store, execution, scheduler, timeZone: "Asia/Shanghai", now: () => clock.now });
  cleanups.push(() => { scheduler.stop(); store.close(); });
  /** The agent's calls made inside an ordinary turn, which the user started in `thread`. */
  const ask = async (calls: unknown[], thread?: string, model: "auto" | "cloud-model" = "auto", delegated = false) => {
    script = async () => ({ calls, delegated });
    const turn = execution.submit("please", thread, model, crypto.randomUUID());
    await execution.waitForIdle();
    const results = log.at(-1)!.results;
    for (const result of results) RuntimeScheduleOperationResultSchema.parse(result);
    return { turn, results };
  };
  return { store, execution, scheduler, ops, ask, log, setScript: (next: typeof script) => { script = next; } };
}
const ok = (result: RuntimeScheduleOperationResult | undefined) => {
  if (result?.status !== "ok") throw new Error(`Expected ok, got ${JSON.stringify(result)}`);
  return result.response;
};

test("an agent in an ordinary turn lists, creates, reads, changes and runs schedules, and every answer carries the local time", async () => {
  const { ask, store, scheduler } = setup();
  const { turn, results: [empty, created] } = await ask([{ action: "list" }, { action: "create", name: "Break", prompt: "Remind me to rest", schedule: { kind: "at", in_minutes: 60 } }],
    undefined, "cloud-model");
  expect(ok(empty)).toEqual({ action: "list", now: "2026-11-03 08:00", timezone: "Asia/Shanghai", items: [] });
  const createdResponse = ok(created);
  if (createdResponse.action !== "create") throw new Error("create");
  expect(createdResponse).toMatchObject({ now: "2026-11-03 08:00", timezone: "Asia/Shanghai", next_run_local: "2026-11-03 09:00",
    schedule: { name: "Break", model: "cloud-model", source: "agent", source_thread_id: turn.threadId, next_run_at: "2026-11-03T01:00:00Z",
      schedule: { kind: "at", at: "2026-11-03T01:00:00Z" } } });
  const id = createdResponse.schedule.id;
  expect(store.getThread(createdResponse.schedule.thread_id)).toMatchObject({ title: "Break", scheduleId: id });

  const { results } = await ask([{ action: "list" }, { action: "get", schedule_id: id },
    { action: "update", schedule_id: id, name: "Rest", schedule: { kind: "every", minutes: 30 } },
    { action: "update", schedule_id: id, enabled: false }, { action: "run", schedule_id: id }], turn.threadId);
  expect(ok(results[0])).toMatchObject({ action: "list", items: [{ id }] });
  expect(ok(results[1])).toMatchObject({ action: "get", next_run_local: "2026-11-03 09:00" });
  expect(ok(results[2])).toMatchObject({ action: "update", schedule: { name: "Rest", schedule: { kind: "every", minutes: 30 } }, next_run_local: "2026-11-03 08:30" });
  expect(ok(results[3])).toMatchObject({ action: "update", schedule: { enabled: false, disabled_reason: "user" }, next_run_local: null });
  expect(ok(results[4])).toMatchObject({ action: "run", run: { trigger: "manual", status: "queued", schedule_id: id } });
  // What the agent changed is what the customer sees; the model it cannot change.
  expect(scheduler.get(id)).toMatchObject({ name: "Rest", model: "cloud-model", enabled: false });
});

test("an agent cannot name a model: a request that carries one is refused", async () => {
  const { ask } = setup();
  const { results } = await ask([{ action: "create", name: "n", prompt: "p", schedule: { kind: "at", in_minutes: 60 }, model: "auto" } as unknown as RuntimeScheduleOperation]);
  expect(results[0]).toMatchObject({ status: "rejected", code: "invalid_request" });
});

test("business errors reach the agent as refusals it can act on", async () => {
  const { ask } = setup();
  const requests: RuntimeScheduleOperation[] = [
    { action: "create", name: "n", prompt: "p", schedule: { kind: "every", minutes: 1 } },
    { action: "create", name: "n", prompt: "p", schedule: { kind: "at", at: "2001-01-01T00:00:00" } },
    { action: "get", schedule_id: "33333333-3333-4333-8333-333333333333" },
    { action: "update", schedule_id: "33333333-3333-4333-8333-333333333333", enabled: false },
  ];
  const results = [];
  for (const request of requests) results.push((await ask([request])).results[0]);
  expect(results.map((result) => result?.status === "rejected" ? result.code : "ok")).toEqual(["schedule_invalid", "schedule_invalid", "not_found", "not_found"]);
});

test("rejected time blocks all later mutations, keeps reads, and permits a new valid user turn", async () => {
  const { ask, scheduler, store } = setup();
  const existing = scheduler.create({ name: "Existing", prompt: "Rest", schedule: every, model: "auto" }, { source: "api", key: "existing" });
  for (const action of ["create", "update"] as const) {
    for (const schedule of [
      { kind: "at", in_minutes: 0 }, { kind: "at", in_minutes: -7 }, { kind: "every", minutes: 1 },
    ]) {
      const { turn, results } = await ask([
        { action, name: "Invalid", prompt: "Rest", ...(action === "update" ? { schedule_id: existing.id } : {}), schedule },
        { action: "list" }, { action: "get", schedule_id: existing.id },
        { action: "create", name: "Fallback", prompt: "Rest", schedule: { kind: "at", in_minutes: 1 } },
        { action: "update", schedule_id: existing.id, schedule: every },
        { action: "delete", schedule_id: existing.id }, { action: "run", schedule_id: existing.id },
      ]);
      expect(results[0]?.status).toBe("rejected");
      expect(results.slice(1, 3).every((result) => result.status === "ok")).toBe(true);
      expect(results.slice(3)).toEqual(Array(4).fill(expect.objectContaining({ status: "rejected", code: "schedule_action_forbidden" })));
      expect(scheduler.list()).toEqual([existing]);
      expect(scheduler.runs(existing.id)).toEqual([]);
      expect(publicTurn(store.getTurn(turn.id)!)).toMatchObject({ status: "failed", error: { code: "schedule_time_invalid" } });
      const next = await ask([{ action: "list" }, { action: "create", name: "Confirmed", prompt: "Rest",
        schedule: { kind: "at", in_minutes: 37 } }], turn.threadId);
      expect(next.results[1]?.status).toBe("ok");
      const created = scheduler.list().find((item) => item.source_thread_id === turn.threadId)!;
      await scheduler.delete(created.id);
    }
  }
});

test("delay formatting, cron syntax, calculated times and non-time arguments can be corrected in the same turn", async () => {
  const { ask, store, scheduler } = setup();
  for (const [invalid, corrected] of [
    [{ kind: "at", in_minutes: "15" }, { kind: "at", in_minutes: 15 }],
    [{ kind: "at", at: "2001-01-01T00:00:00Z" }, { kind: "at", in_minutes: 15 }],
    [{ kind: "at", at: "2026-02-30T09:00:00" }, { kind: "at", at: "2026-12-01T09:00:00" }],
    [{ kind: "at" }, { kind: "at", in_minutes: 15 }],
    [{ kind: "cron", expr: "@daily" }, { kind: "cron", expr: "0 0 * * *" }],
  ]) {
    const { turn, results } = await ask([{ action: "list" },
      { action: "create", name: "Formatting", prompt: "Rest", schedule: invalid },
      { action: "create", name: "Formatting", prompt: "Rest", schedule: corrected },
    ]);
    expect(results[1]?.status).toBe("rejected");
    expect(results[2]?.status).toBe("ok");
    expect(store.getTurn(turn.id)?.status).toBe("completed");
    const created = scheduler.list().find((item) => item.source_thread_id === turn.threadId)!;
    await scheduler.delete(created.id);
  }
  const { turn, results } = await ask([{ action: "list" },
    { action: "create", name: "", prompt: "Rest", schedule: every },
    { action: "create", name: "Rest", prompt: "Rest", schedule: every }]);
  expect(results[1]?.status).toBe("rejected");
  expect(results[2]?.status).toBe("ok");
  expect(store.getTurn(turn.id)?.status).toBe("completed");
}, 30_000);

test("rejected time does not roll back earlier valid work or lock a root turn for a delegated caller", async () => {
  const { ask, store, scheduler, ops, setScript, execution } = setup();
  const { turn } = await ask([{ action: "list" },
    { action: "create", name: "Earlier", prompt: "Rest", schedule: every },
    { action: "create", name: "Invalid", prompt: "Rest", schedule: { kind: "at", in_minutes: 0 } }]);
  expect(publicTurn(store.getTurn(turn.id)!)).toMatchObject({ status: "failed", error: { code: "schedule_time_invalid" } });
  expect(scheduler.list()).toMatchObject([{ name: "Earlier" }]);
  expect(publicTurn(store.getTurn(turn.id)!).error?.message).toContain("Earlier completed operations in this turn, if any, remain effective");
  expect(publicTurn(store.getTurn(turn.id)!).error?.message).toContain("check the reminder list before creating again");
  setScript(async (handle) => {
    await ops({ thread: handle, delegated: true }, { action: "create", name: "Child", prompt: "Rest", schedule: { kind: "at", in_minutes: 0 } });
    expect(execution.runningTurn(store.threadIdByHandle(handle)!)?.scheduleTimeInvalid).toBe(false);
    return { calls: [{ action: "list" }] };
  });

  const root = execution.submit("ordinary request", undefined, "auto", "delegated-invalid");
  await execution.waitForIdle();
  expect(store.getTurn(root.id)?.status).toBe("completed");
});

test("actual interval frequency and horizon refusals keep their constraints in user feedback", async () => {
  const { ask, store } = setup();
  for (const [schedule, expected] of [
    [{ kind: "every", minutes: 1 }, "at least 5 minutes"],
    [{ kind: "cron", expr: "* * * * *" }, "every 5 minutes"],
    [{ kind: "at", in_minutes: 527041 }, "within 366 days"],
  ] as const) {
    const { turn } = await ask([{ action: "list" }, { action: "create", name: "Constrained", prompt: "Rest", schedule }]);
    const message = publicTurn(store.getTurn(turn.id)!).error?.message;
    expect(message).toContain(expected);
    expect(message).not.toContain("positive whole number");
  }
});

test("the schedule of the thread the agent is replying in cannot be deleted or run from it", async () => {
  const { ask, scheduler, store } = setup();
  const schedule = scheduler.create({ name: "Mine", prompt: "p", schedule: every, model: "auto" }, { source: "api", key: "k" });
  const other = scheduler.create({ name: "Other", prompt: "p", schedule: every, model: "auto" }, { source: "api", key: "o" });
  const { results } = await ask([{ action: "list" }, { action: "delete", schedule_id: schedule.id }, { action: "run", schedule_id: schedule.id },
    { action: "update", schedule_id: schedule.id, name: "Renamed" }, { action: "delete", schedule_id: other.id }], schedule.thread_id);
  expect(results.map((result) => result.status === "rejected" ? result.code : "ok")).toEqual(["ok", "schedule_action_forbidden", "schedule_action_forbidden", "ok", "ok"]);
  expect(results[1]).toMatchObject({ message: expect.stringContaining("another conversation") });
  expect(scheduler.get(schedule.id).name).toBe("Renamed");
  expect(store.schedules.threadIdOf(other.id)).toBeNull();
});

test("a call from a delegated session is refused, whatever it asks", async () => {
  const { ask, scheduler } = setup();
  const { results } = await ask([{ action: "list" }, { action: "create", name: "n", prompt: "p", schedule: { kind: "at", in_minutes: 5 } }], undefined, "auto", true);
  expect(results.map((result) => result.status === "rejected" ? result.code : "ok")).toEqual(["schedule_caller_delegated", "schedule_caller_delegated"]);
  expect(scheduler.list()).toEqual([]);
});

test("a call from a conversation with no running turn is inactive, a malformed one invalid, and an unknown conversation not found", async () => {
  const { ops, execution, store, setScript } = setup();
  let handle = "";
  setScript(async (current) => { handle = current; return { calls: [] }; });
  execution.submit("hi", undefined, "auto", "k");
  await execution.waitForIdle();
  expect(store.threadIdByHandle(handle)).not.toBeNull();
  expect(await ops({ thread: handle, delegated: false }, { action: "list" })).toMatchObject({ status: "rejected", code: "schedule_caller_inactive" });
  expect(await ops({ thread: handle, delegated: false }, { action: "nonsense" } as never)).toMatchObject({ status: "rejected", code: "invalid_request" });
  expect(await ops({ thread: "native-unknown", delegated: false }, { action: "list" })).toMatchObject({ status: "rejected", code: "not_found" });
});

test("in a scheduled run the agent sees and can end only its own schedule, and ending it still lets the run be delivered", async () => {
  const { setScript, scheduler, store, execution, log } = setup();
  const own = scheduler.create({ name: "Three reminders", prompt: "Remind me, then delete yourself after the third", schedule: every, model: "auto" }, { source: "api", key: "a" });
  const other = scheduler.create({ name: "Other", prompt: "p", schedule: every, model: "auto" }, { source: "api", key: "b" });
  const head = store.events.head();
  let run: { turn: string | null } = { turn: null };
  setScript(async (_handle, input) => {
    run = { turn: input };
    return { calls: [{ action: "list" }, { action: "get", schedule_id: own.id }, { action: "get", schedule_id: other.id },
      { action: "create", name: "Loop", prompt: "again", schedule: { kind: "at", in_minutes: 10 } },
      { action: "update", schedule_id: own.id, enabled: false }, { action: "run", schedule_id: own.id },
      { action: "delete", schedule_id: other.id }, { action: "delete", schedule_id: own.id }] };
  });
  scheduler.start();
  clock.now = Date.parse("2026-11-03T01:00:00Z");
  scheduler.tick();
  for (let i = 0; i < 200 && scheduler.runs(own.id).every((r) => r.status !== "completed"); i++) await Bun.sleep(5);
  await execution.waitForIdle();
  const results = log.find((entry) => entry.input.includes("Three reminders"))!.results;
  expect(run.turn).toContain("unattended run");
  expect(results.map((result) => result.status === "rejected" ? result.code : ok(result).action)).toEqual([
    "list", "get", "schedule_action_forbidden", "schedule_action_forbidden", "schedule_action_forbidden", "schedule_action_forbidden",
    "schedule_action_forbidden", "delete"]);
  expect(ok(results[0])).toMatchObject({ items: [{ id: own.id }] });
  expect(ok(results[7])).toMatchObject({ action: "delete", schedule_id: own.id, outcome: "ended" });
  // Ended, not deleted: the schedule is disabled as completed, its thread and the run's turn remain, and the run completes.
  expect(scheduler.get(own.id)).toMatchObject({ enabled: false, disabled_reason: "completed", next_run_at: null });
  expect(scheduler.runs(own.id)[0]).toMatchObject({ status: "completed", silent: false });
  expect(scheduler.list().filter((schedule) => schedule.name === "Loop")).toEqual([]);
  const types = store.events.read(head).map((event) => event.type);
  expect(types).toContain("schedule.updated");
  expect(types.at(-1)).toBe("schedule.run.finished");
});
