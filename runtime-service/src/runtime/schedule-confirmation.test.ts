// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { RuntimeScheduleOperationResultSchema, type RuntimeScheduleOperation, type RuntimeScheduleOperationResult } from "@superclaw/contracts";
import type { RuntimeScheduleEvent as ScheduleEvent } from "@superclaw/contracts";
import { setLogSink } from "../log";
import { RuntimeExecution } from "./execution";
import { RUNTIME_FORMAT_VERSION } from "./migrations";
import { RuntimeScheduler } from "./scheduler";
import { RuntimeStore } from "./store";
import { scheduleOperations } from "./schedule-operations";
import { scheduleChoice } from "./schedule-confirmation";
import { ScheduleError } from "./schedule-store";
import { completed, fakeAdapter } from "./testing/fake-adapter";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const START = Date.parse("2026-11-03T00:00:00Z");
const event = { kind: "event", duration_minutes: 90 } as const;
const point = { kind: "point" } as const;
const list = { request: { action: "list" } } as const;
type Call = { request: RuntimeScheduleOperation; event?: ScheduleEvent; before?: () => void };
const create = (clock = "15:30", details: ScheduleEvent = event): Call => ({
  request: { action: "create", name: "Client call", prompt: "Remind the user to join the client call.",
    schedule: { kind: "at", at: `2026-11-04T${clock}:00` } }, event: details,
});

function setup() {
  const home = mkdtempSync(join(tmpdir(), "schedule-confirm-"));
  const clock = { now: START };
  let store: RuntimeStore;
  let execution: RuntimeExecution;
  let scheduler: RuntimeScheduler;
  let operations: ReturnType<typeof scheduleOperations>;
  let script: Call[] = [];
  let results: RuntimeScheduleOperationResult[] = [];
  const open = () => {
    store = new RuntimeStore(home, { now: () => clock.now });
    execution = new RuntimeExecution(store, fakeAdapter({
      createThread: async () => `native-${crypto.randomUUID()}`,
      prompt: async (handle, input) => {
        if (input.text.includes("This is an unattended run")) return completed("Background check complete");
        results = [];
        for (const call of script) {
          call.before?.();
          results.push(RuntimeScheduleOperationResultSchema.parse(
            await operations({ thread: handle, delegated: false }, call.request, call.event)));
        }
        return completed("done");
      },
    }), crypto.randomUUID());
    scheduler = new RuntimeScheduler({ store, execution, accepting: async () => true, timeZone: "Asia/Shanghai", now: () => clock.now });
    operations = scheduleOperations({ store, execution, scheduler, timeZone: "Asia/Shanghai", now: () => clock.now });
  };
  open();
  cleanups.push(() => { scheduler.stop(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const ask = async (text: string, calls: Call[], thread?: string) => {
    script = calls;
    const turn = execution.submit(text, thread, "auto", crypto.randomUUID());
    await execution.waitForIdle();
    return { turn, results };
  };
  const seed = (start = "15:00", end = "16:00") => scheduler.create({
    name: `Project ${start}-${end}`, prompt: `Project meeting ${start}-${end}`,
    schedule: { kind: "at", at: `2026-11-04T${start}:00` }, model: "auto",
  }, { source: "api", key: crypto.randomUUID() });
  return { home, clock, ask, seed, tasks: () => scheduler.list(), scheduler: () => scheduler,
    tick: async () => { scheduler.tick(); await Bun.sleep(0); await execution.waitForIdle(); },
    confirmationState: () => store.scheduleConfirmation,
    reopen: () => { scheduler.stop(); store.close(); open(); }, state: () => store.scheduleConfirmation.value };
}
const rejected = (result: RuntimeScheduleOperationResult | undefined, text?: string) => {
  expect(result).toMatchObject({ status: "rejected", code: "invalid_request", ...(text ? { message: expect.stringContaining(text) } : {}) });
};

test("strict confirmation parses only the whole actual user command, never negation, questions or conditions", () => {
  for (const text of ["仍按原时间创建", "keep original time", "调整为16:00开始", "move to 16:00", "取消本次安排"]) {
    expect(scheduleChoice(text)).toBeDefined();
  }
  for (const text of ["好", "不要按原时间创建", "调整为16:00开始？", "可以，但是先别创建", '"仍按原时间创建"', "keep original time if it is free"]) {
    expect(scheduleChoice(text)).toBeUndefined();
  }
});

test("legacy explicit ranges block a conflicting create and every same-turn mutation retry", async () => {
  const h = setup(), original = h.seed();
  const first = await h.ask("Create a 90 minute call at 15:30", [list, create(), create("16:00"),
    { request: { action: "delete", schedule_id: original.id } }, { request: { action: "run", schedule_id: original.id } }]);
  // The answer must arrive as a later user turn, which a question tool answer is not.
  expect(JSON.stringify(first.results[1])).toContain("In your final reply, not with the question tool");
  rejected(first.results[1], "conflict");
  for (const result of first.results.slice(2)) rejected(result, "confirmation");
  expect(h.tasks()).toEqual([original]);
});

test("confirmation applies only the frozen operation and blocks an unrequested end reminder", async () => {
  const h = setup(), original = h.seed();
  const first = await h.ask("Create a 90 minute call", [list, create()]);
  const second = await h.ask("仍按原时间创建", [list, create("18:00", point), create("17:00", point)], first.turn.threadId);
  expect(second.results[1]).toMatchObject({ status: "ok", response: { action: "create", schedule: {
    name: "Client call", schedule: { kind: "at", at: "2026-11-04T07:30:00Z" },
    prompt: expect.stringContaining("17:00"), source: "agent",
  } } });
  rejected(second.results[2], "consumed");
  expect(h.tasks()).toHaveLength(2);
  expect(h.tasks().find((task) => task.id === original.id)).toEqual(original);
});

test("moving the frozen proposal retains duration, canonical prompt and the original meeting", async () => {
  const h = setup(), original = h.seed();
  const first = await h.ask("Create a 90 minute call", [list, create()]);
  const second = await h.ask("调整为16:00开始", [list, create("20:00", point)], first.turn.threadId);
  expect(second.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    schedule: { kind: "at", at: "2026-11-04T08:00:00Z" }, prompt: expect.stringContaining("17:30"),
  } } });
  expect(h.tasks().find((task) => task.id === original.id)).toEqual(original);
});

test("negative, conditional and ambiguous replies do not confirm; a later explicit command still works", async () => {
  const h = setup(); h.seed();
  const first = await h.ask("Create call", [list, create()]);
  for (const text of ["不要按原时间创建", "好，但是先别创建", "调整为16:00开始？", "好的"]) {
    const reply = await h.ask(text, [list, create("16:00")], first.turn.threadId);
    rejected(reply.results[1], "confirmation");
    expect(h.tasks()).toHaveLength(1);
  }
  const final = await h.ask("调整为16:00开始", [list, create()], first.turn.threadId);
  expect(final.results[1]?.status).toBe("ok");
});

test("fresh list is enforced in confirmation turns and point reminders inside a meeting remain valid", async () => {
  const h = setup(); h.seed();
  const first = await h.ask("Create call", [list, create()]);
  const next = await h.ask("调整为16:00开始", [create(), list, create()], first.turn.threadId);
  rejected(next.results[0], "THIS user turn");
  expect(next.results[2]?.status).toBe("ok");
  const water = await h.ask("Remind me to drink at 15:30", [list, create("15:30", point)]);
  expect(water.results[1]?.status).toBe("ok");
});

test("adjacency, disabled events and editing an event itself do not conflict", async () => {
  for (const kind of ["adjacent", "disabled", "self"] as const) {
    const h = setup(), meeting = h.seed();
    if (kind === "disabled") h.scheduler().update(meeting.id, { enabled: false });
    const call: Call = kind === "self" ? { request: { action: "update", schedule_id: meeting.id,
      schedule: { kind: "at", at: "2026-11-04T15:10:00" } }, event: { kind: "event", duration_minutes: 60 } }
      : create(kind === "adjacent" ? "16:00" : "15:30");
    if (kind === "self" && call.request.action === "update") {
      call.request.name = "Project"; call.request.prompt = "Remind the user to join.";
    }
    expect((await h.ask("Schedule event", [list, call])).results[1]?.status).toBe("ok");
  }
});

test("an edit preserves the existing ID and full duration after strict confirmation", async () => {
  const h = setup(), original = h.seed();
  const call = h.seed("16:30", "17:15");
  const edit: Call = { request: { action: "update", schedule_id: call.id,
    name: "Client", prompt: "Join call", schedule: { kind: "at", at: "2026-11-04T15:30:00" } },
    event: { kind: "event", duration_minutes: 45 } };
  const first = await h.ask("Move call to 15:30", [list, edit]);
  rejected(first.results[1], "conflict");
  const final = await h.ask("调整为16:00开始", [list, edit], first.turn.threadId);
  expect(final.results[1]).toMatchObject({ status: "ok", response: { action: "update",
    schedule: { id: call.id, schedule: { kind: "at", at: "2026-11-04T08:00:00Z" }, prompt: expect.stringContaining("16:45") } } });
  expect(h.tasks()).toHaveLength(2);
  expect(h.tasks().find((task) => task.id === original.id)).toEqual(original);
});

test("pending proposals persist across restart without changing the existing database schema", async () => {
  const h = setup(); h.seed();
  const first = await h.ask("Create call", [list, create()]);
  h.reopen();
  const result = await h.ask("调整为16:00开始", [list, create()], first.turn.threadId);
  expect(result.results[1]?.status).toBe("ok");
  const db = new Database(join(h.home, "runtime", "runtime.db"), { readonly: true });
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: RUNTIME_FORMAT_VERSION });
  db.close();
});

test("changed schedules, expired proposals and replayed confirmations cannot authorize writes", async () => {
  for (const kind of ["changed", "expired", "replay"] as const) {
    const h = setup(); h.seed();
    const first = await h.ask("Create call", [list, create()]);
    if (kind === "changed") h.seed("18:00", "19:00");
    if (kind === "expired") h.clock.now += 16 * 60_000;
    if (kind === "replay") await h.ask("调整为16:00开始", [list, create()], first.turn.threadId);
    const count = h.tasks().length;
    const reply = await h.ask("仍按原时间创建", [list, create()], first.turn.threadId);
    rejected(reply.results[1]);
    expect(h.tasks()).toHaveLength(count);
  }
});

test("strict cancellation deletes no task, and invalid metadata or contradictory clocks are explicit errors", async () => {
  const h = setup(); h.seed();
  const first = await h.ask("Create call", [list, create()]);
  const cancelled = await h.ask("取消本次安排", [list, create()], first.turn.threadId);
  rejected(cancelled.results[1], "cancelled");
  expect(h.tasks()).toHaveLength(1);
  const bad = create("18:00");
  if (bad.request.action === "create") bad.request.prompt = "Starts 18:00 and ends 18:30";
  rejected((await h.ask("Create call", [list, bad])).results[1], "duration requires");
  const missing = { request: create("18:00").request };
  rejected((await h.ask("Create call", [list, missing])).results[1], "add the `event` argument");
});

test("corrupt private state is surfaced, not silently discarded or used to clear the existing database", () => {
  const h = setup(); h.seed();
  writeFileSync(join(h.home, "runtime", "schedule-confirmation.json"), "{broken");
  expect(() => new RuntimeStore(h.home)).toThrow();
  expect(h.tasks()).toHaveLength(1);
});

test("non-time changes to past events preserve the original schedule and do not require a future trigger", async () => {
  const h = setup(), original = h.seed();
  h.clock.now = Date.parse("2026-11-05T00:00:00Z");
  const reply = await h.ask("Rename and pause the old reminder", [list,
    { request: { action: "update", schedule_id: original.id, name: "Archived", enabled: false } }]);
  expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    name: "Archived", enabled: false, schedule: original.schedule,
  } } });
});

test("a move into another known event needs a new, later confirmation", async () => {
  const h = setup(); h.seed(); h.seed("18:00", "19:00");
  const first = await h.ask("Create call", [list, create()]);
  const moved = await h.ask("调整为18:00开始", [list, create(), create()], first.turn.threadId);
  rejected(moved.results[1], "conflict");
  rejected(moved.results[2], "confirmation");
  expect(h.tasks()).toHaveLength(2);
  const confirmed = await h.ask("仍按原时间创建", [list, create()], first.turn.threadId);
  expect(confirmed.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    schedule: { kind: "at", at: "2026-11-04T10:00:00Z" }, prompt: expect.stringContaining("19:30"),
  } } });
});

test("a failed confirmed write is consumed durably and cannot be replayed after restart", async () => {
  const h = setup(); h.seed();
  const first = await h.ask("Create call", [list, create()]);
  const failure = spyOn(h.scheduler(), "create").mockImplementation(() => { throw new ScheduleError("schedule_invalid", "test write failure"); });
  try {
    expect((await h.ask("仍按原时间创建", [list, create()], first.turn.threadId)).results[1])
      .toMatchObject({ status: "rejected", message: "test write failure" });
  } finally { failure.mockRestore(); }
  h.reopen();
  rejected((await h.ask("仍按原时间创建", [list, create()], first.turn.threadId)).results[1], "no active");
  expect(h.tasks()).toHaveLength(1);
});

test("public API changes invalidate cached metadata; unknown legacy ranges are not guessed", async () => {
  const h = setup();
  const created = await h.ask("Create event", [list, create()]);
  expect(created.results[1]?.status).toBe("ok");
  const first = h.tasks()[0]!;
  h.scheduler().update(first.id, { name: "Unknown duration", prompt: "Join the meeting" });
  expect((await h.ask("Create second event", [list, create()])).results[1]?.status).toBe("ok");
  expect(h.tasks()).toHaveLength(2);
});

test("an event renamed through the public API keeps the duration its event window line states", async () => {
  const h = setup();
  expect((await h.ask("Create event", [list, create()])).results[1]?.status).toBe("ok");
  h.scheduler().update(h.tasks()[0]!.id, { name: "Renamed call" });
  rejected((await h.ask("Create overlapping event", [list, create("16:30")])).results[1], "conflict");
  expect(h.tasks()).toHaveLength(1);
});

test("an event window line written in another time zone still states the event's duration", async () => {
  const h = setup();
  h.scheduler().create({ name: "Call", schedule: { kind: "at", at: "2026-11-04T15:30:00" }, model: "auto",
    prompt: "Event window (UTC): 2026-11-04 07:30-2026-11-04 09:00; duration 90 minutes.\nJoin the call" },
  { source: "api", key: crypto.randomUUID() });
  rejected((await h.ask("Create overlapping event", [list, create("16:30")])).results[1], "conflict");
});

test("an event window line whose start is not the trigger is not trusted", async () => {
  const h = setup();
  expect((await h.ask("Create event", [list, create()])).results[1]?.status).toBe("ok");
  const moved = h.scheduler().update(h.tasks()[0]!.id, { schedule: { kind: "at", at: "2026-11-04T18:00:00" } });
  expect(moved.prompt).toContain("2026-11-04 15:30-2026-11-04 17:00");
  expect((await h.ask("Create event during the stale window", [list, create("19:00")])).results[1]?.status).toBe("ok");
});

test("changing an event to a point reminder drops its event window line instead of refusing it", async () => {
  const h = setup();
  expect((await h.ask("Create event", [list, create()])).results[1]?.status).toBe("ok");
  const task = h.tasks()[0]!;
  const reply = await h.ask("Make it a plain reminder", [list,
    { request: { action: "update", schedule_id: task.id }, event: point }]);
  expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    id: task.id, prompt: "Remind the user to join the client call.",
  } } });
  expect((await h.ask("Create event in the same slot", [list, create("16:00")])).results[1]?.status).toBe("ok");
});

test("a time change that keeps name and prompt carries a notice, except after a confirmation consumed the turn", async () => {
  const h = setup(); h.seed();
  expect((await h.ask("Create event", [list, create("18:00")])).results[1]?.status).toBe("ok");
  const id = h.tasks().find((task) => task.source === "agent")!.id;
  const update = (clock: string, prompt?: string): Call => ({ request: { action: "update", schedule_id: id,
    schedule: { kind: "at", at: `2026-11-04T${clock}:00` }, ...(prompt ? { prompt } : {}) } });
  const notice = (result: RuntimeScheduleOperationResult | undefined) =>
    result?.status === "ok" && result.response.action === "update" ? result.response.notice : "not an update";
  const moved = await h.ask("Move it to 19:00", [list, update("19:00"), update("20:00", "Join the call"), update("20:00")]);
  expect(notice(moved.results[1])).toContain("name and prompt were kept");
  expect(notice(moved.results[2])).toBeUndefined();
  expect(notice(moved.results[3])).toBeUndefined();
  const first = await h.ask("Move it to 15:30", [list, update("15:30")]);
  rejected(first.results[1], "conflict");
  const confirmed = await h.ask("调整为16:00开始", [list, update("15:30")], first.turn.threadId);
  expect(confirmed.results[1]?.status).toBe("ok");
  expect(notice(confirmed.results[1])).toBeUndefined();
});

test("new text for a known event keeps its window line, without checking its clocks or rechecking the time", async () => {
  const h = setup(); h.seed();
  const first = await h.ask("Create call", [list, create()]);
  expect((await h.ask("仍按原时间创建", [list, create()], first.turn.threadId)).results[1]?.status).toBe("ok");
  const id = h.tasks().find((task) => task.source === "agent")!.id;
  const text = (prompt: string): Call => ({ request: { action: "update", schedule_id: id, name: "客户电话", prompt } });
  const renamed = await h.ask("Rename the call", [list, text("提醒用户下午3点半和客户通话")]);
  expect(renamed.results[1]).toMatchObject({ status: "ok", response: { schedule: { name: "客户电话",
    prompt: "Event window (Asia/Shanghai): 2026-11-04 15:30-2026-11-04 17:00; duration 90 minutes.\n提醒用户下午3点半和客户通话" } } });
  expect(h.state().events[id]?.duration).toBe(90);
  const deadline = "Prepare the documents before 14:30, then join the call.";
  expect((await h.ask("Add a deadline", [list, text(deadline)])).results[1]).toMatchObject({ status: "ok", response: { schedule: {
    prompt: `Event window (Asia/Shanghai): 2026-11-04 15:30-2026-11-04 17:00; duration 90 minutes.\n${deadline}` } } });
  h.clock.now = Date.parse("2026-11-05T00:00:00Z");
  expect((await h.ask("Rename the past call", [list, text("已结束的客户电话")])).results[1]?.status).toBe("ok");
});

test("moving a frozen proposal takes the agent's restated text, bound to the new range; keeping it does not", async () => {
  const h = setup(); h.seed();
  const original = create();
  if (original.request.action === "create") original.request.prompt = "提醒用户下午3点半和客户通话";
  const restated = (prompt: string): Call => ({ ...original, request: { ...original.request, prompt } as RuntimeScheduleOperation });
  const first = await h.ask("Create call", [list, original]);
  rejected(first.results[1], "conflict");
  const moved = await h.ask("调整为16:00开始", [list, restated("Call 18:00-19:30"), restated("提醒用户下午4点和客户通话")],
    first.turn.threadId);
  rejected(moved.results[1], "duration requires 16:00-17:30");
  expect(moved.results[2]).toMatchObject({ status: "ok", response: { schedule: {
    prompt: "Event window (Asia/Shanghai): 2026-11-04 16:00-2026-11-04 17:30; duration 90 minutes.\n提醒用户下午4点和客户通话",
  } } });
  const second = await h.ask("Create another call", [list, original]);
  rejected(second.results[1], "conflict");
  const kept = await h.ask("仍按原时间创建", [list, restated("提醒用户下午5点和客户通话")], second.turn.threadId);
  expect(kept.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    prompt: "Event window (Asia/Shanghai): 2026-11-04 15:30-2026-11-04 17:00; duration 90 minutes.\n提醒用户下午3点半和客户通话",
  } } });
});

test("restated text that already states the new range is saved as it is when the move shifts by the whole duration", async () => {
  for (const [clock, prompt] of [["17:00", "Call 17:00-18:30"], ["14:00", "Call 14:00-15:30"]] as const) {
    const h = setup(); h.seed("16:00", "17:00");
    const first = await h.ask("Create call", [list, create()]);
    rejected(first.results[1], "conflict");
    const restated: Call = { ...create(), request: { ...create().request, prompt } as RuntimeScheduleOperation };
    const moved = await h.ask(`调整为${clock}开始`, [list, restated], first.turn.threadId);
    expect(moved.results[1]).toMatchObject({ status: "ok", response: { schedule: { prompt: expect.stringMatching(new RegExp(`\\n${prompt}$`)) } } });
  }
});

test("moving a midnight-spanning event also corrects the explicit end date in its frozen prompt", async () => {
  const h = setup(); h.seed("23:00", "23:59");
  const call = create("23:45");
  if (call.request.action === "create") call.request.prompt = "Client call 2026-11-04 23:45 to 2026-11-05 01:15.";
  const first = await h.ask("Create overnight call", [list, call]);
  rejected(first.results[1], "conflict");
  const reply = await h.ask("调整为21:00开始", [list, call], first.turn.threadId);
  expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    schedule: { kind: "at", at: "2026-11-04T13:00:00Z" },
    prompt: expect.stringContaining("2026-11-04 21:00 to 2026-11-04 22:30"),
  } } });
});

test("natural-language clock wording is accepted and the event range still comes from the structured schedule", async () => {
  for (const [name, prompt] of [["下午3点会议", "提醒用户下午3:00至4:00开会"], ["15点会议", "下午三点开会，Starts 3:00"]]) {
    const h = setup();
    const call: Call = { request: { action: "create", name, prompt, schedule: { kind: "at", at: "2026-11-04T15:00:00" } },
      event: { kind: "event", duration_minutes: 60 } };
    const reply = await h.ask("设置今天下午3点到4点的会议日程", [list, call]);
    expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: { name,
      schedule: { kind: "at", at: "2026-11-04T07:00:00Z" },
      prompt: `Event window (Asia/Shanghai): 2026-11-04 15:00-2026-11-04 16:00; duration 60 minutes.\n${prompt}`,
    } } });
  }
});

test("a real user cancellation without any model tool call releases the proposal, including after restart", async () => {
  for (const restart of [false, true]) {
    const h = setup(); h.seed();
    const first = await h.ask("Create call", [list, create()]);
    await h.ask("不要取消本次安排", [], first.turn.threadId);
    rejected((await h.ask("Another request", [list, create("18:00")], first.turn.threadId)).results[1], "confirmation");
    await h.ask("取消本次安排", [], first.turn.threadId);
    if (restart) h.reopen();
    expect((await h.ask("Create a new call at 18:00", [list, create("18:00")], first.turn.threadId)).results[1]?.status).toBe("ok");
    expect(h.tasks()).toHaveLength(2);
  }
});

test("resuming a known paused event checks overlaps and confirms only that same update", async () => {
  const h = setup(), original = h.seed(), paused = h.seed("15:30", "17:00");
  h.scheduler().update(paused.id, { enabled: false });
  const resume: Call = { request: { action: "update", schedule_id: paused.id, enabled: true } };
  const first = await h.ask("Resume the paused client meeting", [list, resume]);
  rejected(first.results[1], "conflict");
  expect(h.tasks().find((task) => task.id === paused.id)?.enabled).toBe(false);
  const confirmed = await h.ask("调整为16:00开始", [list, resume], first.turn.threadId);
  expect(confirmed.results[1]).toMatchObject({ status: "ok", response: { action: "update", schedule: {
    id: paused.id, enabled: true, schedule: { kind: "at", at: "2026-11-04T08:00:00Z" },
    prompt: expect.stringContaining("17:30"),
  } } });
  expect(h.tasks().find((task) => task.id === original.id)).toEqual(original);
});

test("resuming points, unknown ranges and recurring reminders preserves existing behavior", async () => {
  const h = setup(); h.seed();
  const pointResult = await h.ask("Create point", [list, create("15:30", point)]);
  expect(pointResult.results[1]?.status).toBe("ok");
  const knownPoint = h.tasks().find((task) => task.source === "agent")!;
  const unknown = h.scheduler().create({ name: "Reminder", prompt: "Check updates",
    schedule: { kind: "at", at: "2026-11-04T15:30:00" }, model: "auto" }, { source: "api", key: crypto.randomUUID() });
  const recurring = h.scheduler().create({ name: "Daily", prompt: "Check updates",
    schedule: { kind: "cron", expr: "0 9 * * *" }, model: "auto" }, { source: "api", key: crypto.randomUUID() });
  for (const task of [knownPoint, unknown, recurring]) {
    h.scheduler().update(task.id, { enabled: false });
    const result = await h.ask("Resume reminder", [list, { request: { action: "update", schedule_id: task.id, enabled: true } }]);
    expect(result.results[1]).toMatchObject({ status: "ok", response: { schedule: { id: task.id, enabled: true } } });
  }
});

test("a pending event whose start just passed can still move to a future time before expiry", async () => {
  const h = setup(); h.seed();
  h.clock.now = Date.parse("2026-11-04T07:25:00Z");
  const first = await h.ask("Create call", [list, create()]);
  rejected(first.results[1], "conflict");
  h.clock.now += 10 * 60_000;
  const past = await h.ask("调整为15:20开始", [list, create()], first.turn.threadId);
  expect(past.results[1]).toMatchObject({ status: "rejected", code: "schedule_invalid" });
  expect(h.tasks()).toHaveLength(1);
  const reply = await h.ask("调整为16:00开始", [list, create()], first.turn.threadId);
  expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    schedule: { kind: "at", at: "2026-11-04T08:00:00Z" }, prompt: expect.stringContaining("17:30"),
  } } });
});

test("a known event range cannot be downgraded to point after metadata validation errors", async () => {
  const h = setup(); h.seed();
  const wrong = create("15:30", point);
  if (wrong.request.action === "create") wrong.request.name = "Client 15:30-17:00";
  rejected((await h.ask("Create meeting", [list, wrong])).results[1], "point reminder contradicts");
  expect(h.tasks()).toHaveLength(1);
  const corrected: Call = { ...wrong, event };
  rejected((await h.ask("Create meeting", [list, corrected])).results[1], "conflict");
  expect(h.tasks()).toHaveLength(1);
});

test("review regression: recurring execution cannot invalidate a conflict proposal or same-turn list", async () => {
  const h = setup(); h.seed();
  const interval = h.scheduler().create({ name: "Poll", prompt: "Check updates",
    schedule: { kind: "every", minutes: 5 }, model: "auto" }, { source: "api", key: crypto.randomUUID() });
  const first = await h.ask("Create call", [list, create()]);
  rejected(first.results[1], "conflict");
  const previous = h.tasks().find((task) => task.id === interval.id)?.next_run_at;
  h.clock.now += 6 * 60_000;
  await h.tick();
  expect(h.tasks().find((task) => task.id === interval.id)?.next_run_at).not.toBe(previous);
  const reply = await h.ask("仍按原时间创建", [list, create()], first.turn.threadId);
  expect(reply.results[1]?.status).toBe("ok");
  const next = await h.ask("Create another point", [list, { ...create("18:00", point),
    before: () => { h.clock.now += 6 * 60_000; h.scheduler().tick(); } }]);
  expect(next.results[1]?.status).toBe("ok");
});

test("review regression: ordinary terse move commands update a reminder when no conflict is pending", async () => {
  for (const input of ["改为16:00", "改到16:00", "move to 16:00"]) {
    const h = setup();
    const first = await h.ask("Remind me at 15:30", [list, create("15:30", point)]);
    const task = h.tasks()[0]!;
    const reply = await h.ask(input, [list, { request: { action: "update", schedule_id: task.id,
      schedule: { kind: "at", at: "2026-11-04T16:00:00" } } }], first.turn.threadId);
    expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: {
      id: task.id, schedule: { kind: "at", at: "2026-11-04T08:00:00Z" },
    } } });
    expect(h.tasks()).toHaveLength(1);
  }
});

test("review regression: legacy or API reminders with unknown duration can be rescheduled without inventing occupancy", async () => {
  const h = setup(); h.seed();
  const old = h.scheduler().create({ name: "Reminder", prompt: "Check updates",
    schedule: { kind: "at", at: "2026-11-04T18:00:00" }, model: "auto" }, { source: "api", key: crypto.randomUUID() });
  const reply = await h.ask("Change reminder time", [list, { request: { action: "update", schedule_id: old.id,
    schedule: { kind: "at", at: "2026-11-04T15:30:00" } } }]);
  expect(reply.results[1]).toMatchObject({ status: "ok", response: { schedule: {
    id: old.id, prompt: old.prompt, schedule: { kind: "at", at: "2026-11-04T07:30:00Z" },
  } } });
  expect(h.state().events[old.id]).toBeUndefined();
});

test("review regression: state transition logs correlate decisions without logging user content", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    const h = setup(); h.seed();
    const first = await h.ask("Create secret meeting", [list, create()]);
    await h.ask("仍按原时间创建", [list, create()], first.turn.threadId);
    const second = await h.ask("Create another secret meeting", [list, create()]);
    await h.ask("取消本次安排", [list, create()], second.turn.threadId);
    const third = await h.ask("Create another meeting", [list, create()]);
    h.seed("20:00", "21:00");
    await h.ask("仍按原时间创建", [list, create()], third.turn.threadId);
    for (const event of ["schedule.conflict_pending", "schedule.confirmation_consumed",
      "schedule.proposal_cancelled", "schedule.confirmation_stale"]) {
      expect(lines.some((line) => line.includes(event) && line.includes("thread_id=") && line.includes("turn_id="))).toBe(true);
    }
    const transitions = lines.filter((line) => /schedule\.(conflict_pending|confirmation_|proposal_)/.test(line)).join("\n");
    expect(transitions).not.toContain("secret meeting");
    expect(transitions).not.toContain("Project");
    expect(transitions).not.toContain("Client call");
  } finally { setLogSink(previous); }
});

test("review regression: a failed file sync does not publish confirmation state or discard existing tasks", () => {
  const h = setup(); h.seed();
  const state = h.confirmationState();
  const before = structuredClone(state.value);
  const failed = spyOn(fs, "fsyncSync").mockImplementation(() => { throw new Error("test fsync failure"); });
  try {
    expect(() => state.save({ ...before, consumed: { test: { turn: "turn", expires: START } } })).toThrow("test fsync failure");
    expect(state.value).toEqual(before);
    expect(fs.readdirSync(join(h.home, "runtime")).some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(h.tasks()).toHaveLength(1);
  } finally { failed.mockRestore(); }
});
