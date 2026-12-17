// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMIT_TABLE } from "./instance-budgets.js";
import {
  RuntimeScheduleCreateRequestSchema, RuntimeScheduleInputSchema, RuntimeScheduleOperationResultSchema,
  RuntimeScheduleOperationSchema, RuntimeScheduleRunSchema, RuntimeScheduleSchema, RuntimeScheduleUpdateRequestSchema,
  RuntimeScheduleEventSchema,
} from "./runtime-schedule.js";
import { RuntimeInstanceEventSchema } from "./runtime-events.js";
import { RUNTIME_ROUTES } from "./runtime-routes.js";

const id = "11111111-1111-4111-8111-111111111111";
const time = "2026-11-03T01:00:00Z";
const run = { id, schedule_id: id, trigger: "schedule", scheduled_for: time, status: "skipped", skip_reason: "thread_busy",
  missed_count: 1, turn_id: null, error_code: null, silent: false, started_at: null, finished_at: time };
const schedule = { id, name: "Standup", prompt: "Remind me", schedule: { kind: "at", at: time }, model: "auto", enabled: true,
  disabled_reason: null, next_run_at: time, disabled_at: null, thread_id: id, source: "api", source_thread_id: null,
  consecutive_failures: 0, last_run: run, created_at: time, updated_at: time };
const limit = (name: string) => DEFAULT_LIMIT_TABLE.limits.find((entry) => entry.id === name)?.value;

describe("schedule request schemas", () => {
  it("accept the four ways of writing a schedule and refuse mixing them", () => {
    for (const spec of [{ kind: "at", at: "2026-11-03T09:00:00" }, { kind: "at", at: "2026-11-03T09:00+08:00" }, { kind: "at", in_minutes: 60 },
      { kind: "every", minutes: 60 }, { kind: "cron", expr: "0 9 * * *" }]) {
      expect(RuntimeScheduleInputSchema.safeParse(spec).success, JSON.stringify(spec)).toBe(true);
    }
    for (const spec of [{ kind: "at" }, { kind: "at", at: "2026-11-03T09:00:00", in_minutes: 60 }, { kind: "at", at: "tomorrow" },
      { kind: "at", in_minutes: 0 }, { kind: "at", in_minutes: 527_041 }, { kind: "at", in_minutes: 1.5 },
      { kind: "every", minutes: "60" }, { kind: "cron" }, { kind: "weekly" }]) {
      expect(RuntimeScheduleInputSchema.safeParse(spec).success, JSON.stringify(spec)).toBe(false);
    }
  });

  it("bound the name and prompt by the limit table and refuse blank text", () => {
    const create = { name: "n", prompt: "p", schedule: { kind: "every", minutes: 60 }, model: "auto" };
    expect(RuntimeScheduleCreateRequestSchema.safeParse(create).success).toBe(true);
    expect(RuntimeScheduleCreateRequestSchema.safeParse({ ...create, name: "n".repeat(limit("schedules.name_chars")! + 1) }).success).toBe(false);
    expect(RuntimeScheduleCreateRequestSchema.safeParse({ ...create, prompt: "p".repeat(limit("schedules.prompt_chars")! + 1) }).success).toBe(false);
    expect(RuntimeScheduleCreateRequestSchema.safeParse({ ...create, name: "  " }).success).toBe(false);
    expect(RuntimeScheduleCreateRequestSchema.safeParse({ name: "n", prompt: "p", schedule: create.schedule }).success).toBe(false);
    expect(RuntimeScheduleUpdateRequestSchema.safeParse({}).success).toBe(true);
    expect(RuntimeScheduleUpdateRequestSchema.safeParse({ enabled: false, name: "x" }).success).toBe(true);
    expect(RuntimeScheduleUpdateRequestSchema.safeParse({ source: "agent" }).success).toBe(false);
  });
});

describe("schedule objects", () => {
  it("keep a skipped run without a turn and a schedule with its last run", () => {
    expect(RuntimeScheduleRunSchema.parse(run)).toEqual(run);
    expect(RuntimeScheduleRunSchema.safeParse({ ...run, skip_reason: "busy" }).success).toBe(false);
    expect(RuntimeScheduleRunSchema.safeParse({ ...run, error_code: "timeout" }).success).toBe(true);
    expect(RuntimeScheduleSchema.parse(schedule)).toEqual(schedule);
    expect(RuntimeScheduleSchema.safeParse({ ...schedule, schedule: { kind: "at", at: "2026-11-03T09:00:00" } }).success).toBe(false);
  });
});

describe("schedule operations", () => {
  it("validate private event metadata separately without extending HTTP requests or responses", () => {
    expect(RuntimeScheduleEventSchema.parse({ kind: "event", duration_minutes: 45 })).toEqual({ kind: "event", duration_minutes: 45 });
    expect(RuntimeScheduleEventSchema.parse({ kind: "point" })).toEqual({ kind: "point" });
    for (const event of [{ kind: "point", duration_minutes: 45 }, { kind: "event" },
      { kind: "event", duration_minutes: "45" }, { kind: "event", duration_minutes: 1441 }]) {
      expect(RuntimeScheduleEventSchema.safeParse(event).success).toBe(false);
    }
    const event = { kind: "event", duration_minutes: 45 };
    expect(RuntimeScheduleCreateRequestSchema.safeParse({ name: "n", prompt: "p", schedule: { kind: "at", at: time }, model: "auto", event }).success).toBe(false);
    expect(RuntimeScheduleUpdateRequestSchema.safeParse({ event }).success).toBe(false);
    expect(RuntimeScheduleSchema.safeParse({ ...schedule, event }).success).toBe(false);
  });

  it("are tagged by action and answer with the instance's local time", () => {
    expect(RuntimeScheduleOperationSchema.safeParse({ action: "list" }).success).toBe(true);
    expect(RuntimeScheduleOperationSchema.safeParse({ action: "create", name: "n", prompt: "p", schedule: { kind: "at", in_minutes: 5 } }).success).toBe(true);
    expect(RuntimeScheduleOperationSchema.safeParse({ action: "update", schedule_id: id, enabled: false }).success).toBe(true);
    // An agent never chooses or changes the model.
    expect(RuntimeScheduleOperationSchema.safeParse({ action: "update", schedule_id: id, model: "auto" }).success).toBe(false);
    expect(RuntimeScheduleOperationSchema.safeParse({ action: "create", name: "n", prompt: "p", schedule: { kind: "at", in_minutes: 5 }, model: "auto" }).success).toBe(false);
    expect(RuntimeScheduleOperationSchema.safeParse({ action: "get" }).success).toBe(false);
    const ok = { status: "ok", response: { action: "get", now: "2026-11-03 09:00", timezone: "Asia/Shanghai", schedule, next_run_local: "2026-11-03 09:00" } };
    expect(RuntimeScheduleOperationResultSchema.parse(ok)).toEqual(ok);
    const rejected = { status: "rejected", code: "schedule_caller_delegated", message: "Use the main agent" };
    expect(RuntimeScheduleOperationResultSchema.parse(rejected)).toEqual(rejected);
    expect(RuntimeScheduleOperationResultSchema.safeParse({ ...rejected, code: "internal" }).success).toBe(false);
  });
});

describe("instance events", () => {
  const envelope = { seq: 7, boot_id: id, workspace_id: "default", occurred_at: time };
  it("carry the complete object of each type and reject an unknown type", () => {
    for (const event of [
      { type: "schedule.created", data: schedule }, { type: "schedule.updated", data: schedule },
      { type: "schedule.deleted", data: { schedule_id: id } }, { type: "schedule.run.finished", data: run },
      { type: "thread.deleted", data: { thread_id: id } },
    ]) expect(RuntimeInstanceEventSchema.parse({ ...envelope, ...event })).toEqual({ ...envelope, ...event });
    expect(RuntimeInstanceEventSchema.safeParse({ ...envelope, type: "status.changed", data: {} }).success).toBe(false);
    expect(RuntimeInstanceEventSchema.safeParse({ ...envelope, seq: 0, type: "schedule.deleted", data: { schedule_id: id } }).success).toBe(false);
  });

  it("mark whether a turn event belongs to a scheduled run", () => {
    const turn = { id, thread_id: id, status: "running", created_at: time, finished_at: null, error: null, model: null, tokens: null, attachments: [] };
    for (const scheduled of [{ schedule_id: id, run_id: id }, null]) {
      const event = { ...envelope, type: "turn.accepted", data: { turn, schedule: scheduled } };
      expect(RuntimeInstanceEventSchema.parse(event)).toEqual(event);
    }
    expect(RuntimeInstanceEventSchema.safeParse({ ...envelope, type: "turn.finished", data: { turn, schedule: null } }).success).toBe(false);
  });
});

describe("schedule routes", () => {
  it("require an Idempotency-Key to create and to run now, and Last-Event-ID is read by the event stream", () => {
    expect(RUNTIME_ROUTES["schedules.create"].headers).toEqual(["Idempotency-Key"]);
    expect(RUNTIME_ROUTES["schedules.run"].headers).toEqual(["Idempotency-Key"]);
    expect(RUNTIME_ROUTES["schedules.update"].headers).toEqual([]);
    expect(RUNTIME_ROUTES["events.stream"]).toMatchObject({ method: "GET", path: "/v1/events", response: "sse", headers: ["Last-Event-ID"] });
  });
});
