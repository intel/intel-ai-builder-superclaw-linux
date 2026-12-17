// SPDX-License-Identifier: Apache-2.0
/**
 * Scheduled tasks of the Runtime: the schedule and run objects, the schedules routes' bodies, and the
 * in-process schedule operations the Runtime offers an Adapter on an agent's behalf. Owner: Runtime.
 * Consumers: the customer backend (HTTP), and each Adapter (operations).
 *
 * Times in schedule and run objects are UTC (`Z`). Only the operation responses add the instance's local time.
 */
import { z } from "zod";
import { DEFAULT_LIMIT_TABLE, type LimitId } from "./instance-budgets.js";
import { LrmAliasSchema } from "./lrm-instance.js";
import { RuntimeTurnErrorCodeSchema } from "./runtime-api.js";

function limit(id: LimitId): number {
  const row = DEFAULT_LIMIT_TABLE.limits.find((entry) => entry.id === id);
  if (!row) throw new Error(`The limit table has no ${id}`);
  return row.value;
}

/** Longest `in_minutes`, and longest `every` interval and `at` horizon: 366 days. */
export const SCHEDULE_MAX_MINUTES = 527_040;
export const SCHEDULE_CRON_MAX_CHARS = 256;

const scheduleId = z.string().uuid();
const instant = z.iso.datetime();
const notBlank = /\S/;

/**
 * A schedule as stored and returned. A one-time schedule is always an absolute UTC time, whatever form it was
 * created in; a cron expression is five fields and is read in the instance's `TZ`.
 */
export const RuntimeScheduleSpecSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("at"), at: instant }).strict(),
  z.object({ kind: z.literal("every"), minutes: z.number().int() }).strict(),
  z.object({ kind: z.literal("cron"), expr: z.string().min(1).max(SCHEDULE_CRON_MAX_CHARS) }).strict(),
]);
export type RuntimeScheduleSpec = z.infer<typeof RuntimeScheduleSpecSchema>;

/** `at` with a date and time, with or without a UTC offset; without one it is read in the instance's `TZ`. */
const LOCAL_OR_OFFSET_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/;

/**
 * A schedule in a request. `at` is a date and time, or `in_minutes` from the moment of the request (the Runtime
 * rounds it up to the next whole minute and stores an absolute time). `every` is whole minutes, anchored at
 * the creation or the last change of the schedule. Business ranges (interval, horizon) are 422 `schedule_invalid`.
 */
export const RuntimeScheduleInputSchema = z.union([
  z.object({ kind: z.literal("at"), at: z.string().regex(LOCAL_OR_OFFSET_DATETIME) }).strict(),
  z.object({ kind: z.literal("at"), in_minutes: z.number().int().min(1).max(SCHEDULE_MAX_MINUTES) }).strict(),
  z.object({ kind: z.literal("every"), minutes: z.number().int() }).strict(),
  z.object({ kind: z.literal("cron"), expr: z.string().min(1).max(SCHEDULE_CRON_MAX_CHARS) }).strict(),
]);
export type RuntimeScheduleInput = z.infer<typeof RuntimeScheduleInputSchema>;

export const RUNTIME_SCHEDULE_SKIP_REASONS = [
  "previous_run_active", "runtime_not_running", "timer_delayed", "instance_busy", "thread_busy", "not_accepting_turns",
] as const;
/**
 * Why a run was skipped: `previous_run_active` the schedule's last run had not ended; `runtime_not_running` the
 * Runtime was not running at the planned time, or the run was still queued at a restart; `timer_delayed` the
 * time was found more than 2 minutes late; `instance_busy` no execution slot within `schedules.queue_wait_seconds`;
 * `thread_busy` another turn was active in the schedule thread; `not_accepting_turns` `accepting_turns` was false.
 */
export const RuntimeScheduleSkipReasonSchema = z.enum(RUNTIME_SCHEDULE_SKIP_REASONS);
export type RuntimeScheduleSkipReason = z.infer<typeof RuntimeScheduleSkipReasonSchema>;

/**
 * One run of a schedule. `completed`, `failed` and `cancelled` mean what they do for the run's turn, and
 * `error_code` is that turn's `error.code`. `queued` and `skipped` are specific to runs: a skipped run has no
 * turn, and `missed_count` is how many planned times it stands for (1 unless several in a row were missed), counted
 * up to 100: 100 means at least that many.
 * `silent` is true only for a `completed` run whose reply, trimmed, is exactly `[SILENT]`: nobody need be notified.
 */
export const RuntimeScheduleRunSchema = z.object({
  id: z.string().uuid(),
  schedule_id: scheduleId,
  trigger: z.enum(["schedule", "manual"]),
  scheduled_for: instant,
  status: z.enum(["queued", "running", "completed", "failed", "cancelled", "skipped"]),
  skip_reason: RuntimeScheduleSkipReasonSchema.nullable(),
  missed_count: z.number().int().min(1),
  turn_id: z.string().uuid().nullable(),
  error_code: RuntimeTurnErrorCodeSchema.nullable(),
  silent: z.boolean(),
  started_at: instant.nullable(),
  finished_at: instant.nullable(),
}).strict();
export type RuntimeScheduleRun = z.infer<typeof RuntimeScheduleRunSchema>;

/**
 * A schedule. `disabled_reason`: `user` was disabled by the customer or the agent; `failures` after consecutive
 * failed runs; `completed` a one-time schedule ran, or the agent ended the schedule from within its own run.
 * `next_run_at` and `disabled_at` are null when not applicable. `source_thread_id` is the thread the user asked
 * for an agent-created schedule in, which the runs never write to; null for an API-created schedule.
 * `thread_id` is the schedule's own thread: every run is a turn in it, and deleting either deletes both.
 */
export const RuntimeScheduleSchema = z.object({
  id: scheduleId,
  name: z.string().min(1),
  prompt: z.string().min(1),
  schedule: RuntimeScheduleSpecSchema,
  model: LrmAliasSchema,
  enabled: z.boolean(),
  disabled_reason: z.enum(["user", "failures", "completed"]).nullable(),
  next_run_at: instant.nullable(),
  disabled_at: instant.nullable(),
  thread_id: z.string().uuid(),
  source: z.enum(["api", "agent"]),
  source_thread_id: z.string().uuid().nullable(),
  consecutive_failures: z.number().int().nonnegative(),
  last_run: RuntimeScheduleRunSchema.nullable(),
  created_at: instant,
  updated_at: instant,
}).strict();
export type RuntimeSchedule = z.infer<typeof RuntimeScheduleSchema>;

const name = z.string().max(limit("schedules.name_chars")).regex(notBlank, "must not be blank");
const prompt = z.string().max(limit("schedules.prompt_chars")).regex(notBlank, "must not be blank");

/** `POST /v1/workspaces/{workspace_id}/schedules`. `model` is required: the Runtime API has no default model. */
export const RuntimeScheduleCreateRequestSchema = z.object({
  name, prompt, schedule: RuntimeScheduleInputSchema,
  model: LrmAliasSchema.meta({ description: "The LRM model alias each run uses; see `model` of `POST .../turns`." }),
}).strict();
export type RuntimeScheduleCreateRequest = z.infer<typeof RuntimeScheduleCreateRequestSchema>;

/**
 * `PATCH /v1/workspaces/{workspace_id}/schedules/{schedule_id}`. Every field present takes effect in one step; one
 * already holding that value changes nothing. `enabled: false` cancels the queued and executing runs; `true`
 * clears the failure count and plans the next run, and for a one-time schedule needs a future `schedule`.
 */
export const RuntimeScheduleUpdateRequestSchema = z.object({
  name: name.optional(), prompt: prompt.optional(), schedule: RuntimeScheduleInputSchema.optional(),
  model: LrmAliasSchema.optional(), enabled: z.boolean().optional(),
}).strict();
export type RuntimeScheduleUpdateRequest = z.infer<typeof RuntimeScheduleUpdateRequestSchema>;

/** All schedules of the workspace, newest first, on one page. */
export const RuntimeSchedulePageSchema = z.object({ items: z.array(RuntimeScheduleSchema), next_cursor: z.null() }).strict();
export type RuntimeSchedulePage = z.infer<typeof RuntimeSchedulePageSchema>;

/** The latest runs of one schedule (`schedules.runs_kept`), newest first, on one page. */
export const RuntimeScheduleRunPageSchema = z.object({ items: z.array(RuntimeScheduleRunSchema), next_cursor: z.null() }).strict();
export type RuntimeScheduleRunPage = z.infer<typeof RuntimeScheduleRunPageSchema>;

/**
 * Who asks, as the Adapter resolved it: the Runtime thread's handle, and whether the call comes from a delegated
 * session (such as a subagent) of that thread's root. Nothing about the agent's own session model.
 */
export const RuntimeScheduleCallerSchema = z.object({ thread: z.string().min(1), delegated: z.boolean() }).strict();
export type RuntimeScheduleCaller = z.infer<typeof RuntimeScheduleCallerSchema>;

const idOnly = { schedule_id: scheduleId };
/** Runtime-owned Adapter seam metadata; never a public HTTP request or response field. */
export const RuntimeScheduleEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("point") }).strict(),
  z.object({ kind: z.literal("event"), duration_minutes: z.number().int().min(1).max(1440) }).strict(),
]);
export type RuntimeScheduleEvent = z.infer<typeof RuntimeScheduleEventSchema>;

/**
 * What an agent may do with schedules. In an ordinary turn: all of it; `delete` and `run` not on the schedule
 * of the thread the agent is replying in. In a scheduled run: `list` shows only the current schedule, `get` reads
 * it, and `delete` ends it (disabled as `completed`, so the run still completes and is delivered); the rest is refused.
 * `create` takes the model of the turn the agent is in. `update` never changes the model.
 */
export const RuntimeScheduleOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name, prompt, schedule: RuntimeScheduleInputSchema }).strict(),
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("get"), ...idOnly }).strict(),
  z.object({ action: z.literal("update"), ...idOnly, name: name.optional(), prompt: prompt.optional(),
    schedule: RuntimeScheduleInputSchema.optional(), enabled: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("delete"), ...idOnly }).strict(),
  z.object({ action: z.literal("run"), ...idOnly }).strict(),
]);
export type RuntimeScheduleOperation = z.infer<typeof RuntimeScheduleOperationSchema>;

/** Local time as `YYYY-MM-DD HH:mm`, in `timezone`. */
const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
/** An agent does not reliably know the time or zone, so every response carries both. */
const clock = { now: localTime, timezone: z.string().min(1) };
const nextRunLocal = { next_run_local: localTime.nullable() };

/**
 * `next_run_local` is the local time of the next planned run, which an agent repeats to the user. `notice` on `update`
 * is advice for the agent about the saved schedule, such as name and prompt kept unchanged across a time change.
 */
export const RuntimeScheduleOperationResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), ...clock, schedule: RuntimeScheduleSchema, ...nextRunLocal }).strict(),
  z.object({ action: z.literal("list"), ...clock, items: z.array(RuntimeScheduleSchema) }).strict(),
  z.object({ action: z.literal("get"), ...clock, schedule: RuntimeScheduleSchema, ...nextRunLocal }).strict(),
  z.object({ action: z.literal("update"), ...clock, schedule: RuntimeScheduleSchema, ...nextRunLocal,
    notice: z.string().min(1).optional() }).strict(),
  z.object({ action: z.literal("delete"), ...clock, ...idOnly, outcome: z.enum(["deleted", "ended"]) }).strict(),
  z.object({ action: z.literal("run"), ...clock, run: RuntimeScheduleRunSchema }).strict(),
]);
export type RuntimeScheduleOperationResponse = z.infer<typeof RuntimeScheduleOperationResponseSchema>;

/**
 * Why an operation was refused, for the Adapter; none of these three is an HTTP error. `schedule_caller_inactive`:
 * no turn is running in the caller's thread. `schedule_caller_delegated`: the call came from a delegated session.
 * `schedule_action_forbidden`: not allowed in a scheduled run, or `delete`/`run` on the schedule of the caller's own thread.
 * The others are the HTTP errors of the same name.
 */
export const RuntimeScheduleRejectionCodeSchema = z.enum([
  "schedule_caller_inactive", "schedule_caller_delegated", "schedule_action_forbidden",
  "not_found", "invalid_request", "schedule_invalid", "schedule_limit_reached", "schedule_running",
]);
export type RuntimeScheduleRejectionCode = z.infer<typeof RuntimeScheduleRejectionCodeSchema>;

export const RuntimeScheduleOperationResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), response: RuntimeScheduleOperationResponseSchema }).strict(),
  z.object({ status: z.literal("rejected"), code: RuntimeScheduleRejectionCodeSchema, message: z.string().min(1) }).strict(),
]);
export type RuntimeScheduleOperationResult = z.infer<typeof RuntimeScheduleOperationResultSchema>;
