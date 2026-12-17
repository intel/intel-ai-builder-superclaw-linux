// SPDX-License-Identifier: Apache-2.0
/**
 * The instance event stream, `GET /v1/events`: state changes of the instance, persisted and resumable across
 * restarts. Owner: Runtime. Consumer: the customer backend, which subscribes first, then reads state, then applies
 * the events it received.
 *
 * Only state changes are events. Streamed text, tool calls and sub-agents stay on the per-turn stream.
 * This version emits the events that concern schedules: their own, their schedule threads, and the turns
 * and approvals of scheduled runs, plus `agent.reload.updated`. Other events, such as those of ordinary turns and
 * `status.changed`, will be added later as new types, so a client ignores a type it does not know. `schedule` of a
 * turn event says whether the turn is a scheduled run; a client must not assume every turn event is one.
 */
import { z } from "zod";
import {
  ApprovalReplySchema, RuntimeAgentReloadSchema, RuntimeApprovalSchema, RuntimeEventRefSchema, RuntimeThreadSchema,
  RuntimeTurnSchema,
} from "./runtime-api.js";
import { RuntimeScheduleRunSchema, RuntimeScheduleSchema } from "./runtime-schedule.js";

/** The scheduled run a turn belongs to; null in the event of a turn that is not one. */
export const RuntimeEventScheduleSchema = z.object({ schedule_id: z.string().uuid(), run_id: z.string().uuid() }).strict().nullable();
export type RuntimeEventSchedule = z.infer<typeof RuntimeEventScheduleSchema>;

const turnEvent = { turn: RuntimeTurnSchema, schedule: RuntimeEventScheduleSchema };
/** An approval, with the thread of its turn. A turn that ends closes its open approvals without an event of their own. */
const approvalEvent = { ...RuntimeApprovalSchema.shape, thread_id: z.string().uuid() };

const envelope = {
  /** Strictly increasing, and kept across restarts: it is the `id` of the SSE event and the `Last-Event-ID` to resume from. */
  seq: z.number().int().positive(),
  /** The boot that produced the event. An event about state held only in memory is valid only within its boot. */
  boot_id: z.string().uuid(),
  /** Null for an event about the instance itself. */
  workspace_id: z.string().min(1).nullable(),
  occurred_at: z.iso.datetime(),
};

/**
 * Each event as JSON in an SSE `data` field; `type` also names the SSE event.
 *
 * - `thread.created` / `thread.deleted`: a schedule thread is created, or marked as being deleted (from then on reads are 404).
 * - `turn.accepted` / `turn.started` / `turn.finished`: a scheduled run's turn is registered, starts executing, or ends.
 *   `final_message_id` is only here; the reply itself is read from `GET .../turns/{turn_id}/result`.
 * - `approval.requested` / `approval.resolved` / `approval.expired`: an approval of a scheduled run's turn; `reply` is what answered it.
 * - `schedule.created` / `schedule.updated`: the complete schedule after a change of any stored field, including
 *   ones the schedule itself makes (`next_run_at`, `consecutive_failures`, automatic disabling).
 * - `schedule.deleted`: the schedule is marked as being deleted, its thread follows with `thread.deleted`.
 * - `schedule.run.finished`: a run reached an end state, including a skipped one.
 * - `agent.reload.updated`: the agent reload operation of `GET /v1/agent/reload` was created, changed state or was
 *   upgraded from `when_idle` to `immediate`. It is instance state held in memory: valid only within its `boot_id`,
 *   with `workspace_id` null; after subscribing again, read `GET /v1/agent/reload` instead of replaying it.
 */
export const RuntimeInstanceEventSchema = z.discriminatedUnion("type", [
  z.object({ ...envelope, type: z.literal("thread.created"), data: RuntimeThreadSchema }).strict(),
  z.object({ ...envelope, type: z.literal("thread.deleted"), data: z.object({ thread_id: z.string().uuid() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("turn.accepted"), data: z.object(turnEvent).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("turn.started"), data: z.object(turnEvent).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("turn.finished"),
    data: z.object({ ...turnEvent, final_message_id: RuntimeEventRefSchema.nullable() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("approval.requested"), data: z.object(approvalEvent).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("approval.resolved"),
    data: z.object({ ...approvalEvent, reply: ApprovalReplySchema }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("approval.expired"), data: z.object(approvalEvent).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("schedule.created"), data: RuntimeScheduleSchema }).strict(),
  z.object({ ...envelope, type: z.literal("schedule.updated"), data: RuntimeScheduleSchema }).strict(),
  z.object({ ...envelope, type: z.literal("schedule.deleted"), data: z.object({ schedule_id: z.string().uuid() }).strict() }).strict(),
  z.object({ ...envelope, type: z.literal("schedule.run.finished"), data: RuntimeScheduleRunSchema }).strict(),
  z.object({ ...envelope, type: z.literal("agent.reload.updated"), data: RuntimeAgentReloadSchema }).strict(),
]);
export type RuntimeInstanceEvent = z.infer<typeof RuntimeInstanceEventSchema>;
export type RuntimeInstanceEventType = RuntimeInstanceEvent["type"];

/** Seconds between the keep-alive comment lines on `GET /v1/events`. The Runtime sets no idle timeout on it. */
export const RUNTIME_EVENTS_KEEPALIVE_SECONDS = 15;
