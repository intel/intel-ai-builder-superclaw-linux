// SPDX-License-Identifier: Apache-2.0
// What an agent may do with schedules, offered to the Adapter in-process. The Runtime does not know how the agent calls in:
// the Adapter names the thread the call comes from, and this decides what that thread may do.
import {
  RuntimeScheduleCallerSchema, RuntimeScheduleOperationSchema, type RuntimeSchedule, type RuntimeScheduleOperationResponse,
  type RuntimeScheduleOperationResult, type RuntimeScheduleRejectionCode,
} from "@superclaw/contracts";
import type { ScheduleOperations } from "../adapter/types";
import { errorFields, logger } from "../log";
import { deletionPending, type RuntimeExecution } from "./execution";
import type { RuntimeScheduler } from "./scheduler";
import { formatLocal, isInputTimeIssue, sameSchedule, scheduleTimeIssue } from "./schedule-time";
import { ScheduleError } from "./schedule-store";
import { ScheduleConfirmation } from "./schedule-confirmation";
import { parseScheduleEvent } from "../schedule-event-input";
import type { RuntimeStore } from "./store";

const log = logger("runtime");
/** The Runtime cannot rewrite times written in words, so a time change that kept the text asks the agent to check it. */
const STALE_TEXT_NOTICE = "The time changed but name and prompt were kept. If they state the old time, update them with the new time or without times.";

export type ScheduleOperationsDeps = {
  store: RuntimeStore;
  execution: RuntimeExecution;
  scheduler: RuntimeScheduler;
  timeZone: string;
  now?: () => number;
};

class Rejection extends Error {
  constructor(readonly code: RuntimeScheduleRejectionCode, message: string) { super(message); }
}

/** A schedule error is one the agent can act on; its code is one of the refusals the contract lists. */
function rejectionOf(error: unknown): Rejection | null {
  if (error instanceof Rejection) return error;
  if (!(error instanceof ScheduleError)) return null;
  return new Rejection(error.code === "idempotency_mismatch" ? "invalid_request" : error.code, error.message);
}

export function scheduleOperations(deps: ScheduleOperationsDeps): ScheduleOperations {
  const { store, execution, scheduler, timeZone } = deps;
  const now = deps.now ?? Date.now;
  const clock = () => ({ now: formatLocal(now(), timeZone), timezone: timeZone });
  const nextRunLocal = (schedule: RuntimeSchedule) => ({ next_run_local: schedule.next_run_at === null ? null : formatLocal(Date.parse(schedule.next_run_at), timeZone) });
  const confirmation = new ScheduleConfirmation(store.scheduleConfirmation, timeZone, now, store.schedules.limits.minIntervalMinutes);

  return async (rawCaller, rawRequest, event) => {
    const reject = (code: RuntimeScheduleRejectionCode, message: string, fields: Record<string, string | undefined> = {}): RuntimeScheduleOperationResult => {
      log.warn("schedule.operation_rejected", { code, ...fields });
      return { status: "rejected", code, message };
    };
    // The caller and request come from the Adapter, which forwards what an agent sent: check both before using them.
    const caller = RuntimeScheduleCallerSchema.safeParse(rawCaller);
    const writing = rawRequest !== null && typeof rawRequest === "object" && "action" in rawRequest &&
      (rawRequest.action === "create" || rawRequest.action === "update");
    const rawSchedule = writing && "schedule" in rawRequest ? rawRequest.schedule : undefined;
    const rejectTime = () => {
      if (!caller.success || caller.data.delegated || !writing) return;
      const issue = scheduleTimeIssue(rawSchedule,
        { now: now(), timeZone, minIntervalMinutes: store.schedules.limits.minIntervalMinutes });
      if (!issue || !isInputTimeIssue(issue)) return;
      const threadId = store.threadIdByHandle(caller.data.thread);
      const active = threadId === null ? null : execution.runningTurn(threadId);
      if (active && !store.schedules.runOfTurn(active.turn.id)) execution.rejectScheduleTime(active.turn.id, issue);
    };
    const parsed = RuntimeScheduleOperationSchema.safeParse(rawRequest);
    const details = parseScheduleEvent(event, "runtime");
    if (!details.success) {
      const issue = details.error.issues[0];
      return reject("invalid_request", `Invalid private event metadata: ${issue?.path.map(String).join(".") || "value"}: ${issue?.message ?? "invalid"}. Event duration_minutes must be a whole number from 1 to 1440; do not use point as a fallback.`);
    }
    if (!caller.success || !parsed.success) {
      rejectTime();
      const issue = parsed.success ? caller.error!.issues[0] : parsed.error.issues[0];
      return reject("invalid_request", `Invalid schedule request: ${issue?.path.map(String).join(".") || "value"}: ${issue?.message ?? "invalid"}`);
    }
    const asked = parsed.data;
    let request = asked;
    if (details.data && request.action !== "create" && request.action !== "update") {
      return reject("invalid_request", "Private event metadata is only valid for create/update.");
    }
    const fields = { action: request.action };
    if (caller.data.delegated) {
      return reject("schedule_caller_delegated", "Schedules can be managed only by the main agent, not from a delegated session.", fields);
    }
    const threadId = store.threadIdByHandle(caller.data.thread);
    if (threadId === null) return reject("not_found", "The conversation this call comes from is not known to the Runtime.", fields);
    // An agent acts for a user only while that user's turn is running.
    const running = execution.runningTurn(threadId);
    if (!running) return reject("schedule_caller_inactive", "No turn is running in this conversation, so schedules cannot be managed from it.", fields);
    const current = store.schedules.runOfTurn(running.turn.id);
    const logged = { ...fields, thread_id: threadId, turn_id: running.turn.id, ...(current ? { schedule_id: current.scheduleId } : {}) };
    if (running.scheduleTimeInvalid && request.action !== "list" && request.action !== "get") {
      return reject("schedule_action_forbidden", "The requested time was rejected. Provide a valid time in a new user message.", logged);
    }

    try {
      let duration: number | null | undefined;
      let confirmed = false;
      if (!current) {
        const tasks = scheduler.list();
        confirmation.prune(tasks, (id) => store.getThread(id) !== null, (id) => store.getThread(id)?.activeTurnId ?? null,
          (thread, proposalTurn) => store.hasScheduleCancellationAfter(thread, proposalTurn));
        const prepared = confirmation.prepare(request, details.data, running.turn, tasks);
        request = prepared.request;
        duration = prepared.duration;
        confirmed = prepared.confirmed === true;
      }
      let response: RuntimeScheduleOperationResponse;
      if (current) {
        // An unattended run may only look at, or end, its own schedule: otherwise schedules could create schedules without end.
        const own = current.scheduleId;
        if (request.action === "list") response = { action: "list", ...clock(), items: [scheduler.get(own)] };
        else if (request.action === "get" && request.schedule_id === own) {
          const schedule = scheduler.get(own);
          response = { action: "get", ...clock(), schedule, ...nextRunLocal(schedule) };
        } else if (request.action === "delete" && request.schedule_id === own) {
          scheduler.endFromRun(own);
          response = { action: "delete", ...clock(), schedule_id: own, outcome: "ended" };
        } else {
          return reject("schedule_action_forbidden", request.action === "get" || request.action === "delete"
            ? "A scheduled run can only use this on its own schedule."
            : "A scheduled run cannot create, change or run schedules; it can only read or end its own.", logged);
        }
      } else if (request.action === "create") {
        const schedule = scheduler.create({ name: request.name, prompt: request.prompt, schedule: request.schedule, model: running.model },
          { source: "agent", sourceThreadId: threadId });
        confirmation.written(schedule, duration, running.turn, scheduler.list());
        response = { action: "create", ...clock(), schedule, ...nextRunLocal(schedule) };
      } else if (request.action === "list") {
        response = { action: "list", ...clock(), items: scheduler.list() };
        confirmation.listed(running.turn, response.items);
      } else if (request.action === "get") {
        const schedule = scheduler.get(request.schedule_id);
        response = { action: "get", ...clock(), schedule, ...nextRunLocal(schedule) };
      } else if (request.action === "update") {
        const { action: _action, schedule_id, ...patch } = request;
        const before = scheduler.get(schedule_id);
        const schedule = scheduler.update(schedule_id, patch);
        confirmation.written(schedule, duration, running.turn, scheduler.list());
        // After a confirmed write no further change is allowed in this turn, so the text cannot be corrected now.
        const stale = asked.action === "update" && asked.name === undefined && asked.prompt === undefined && !confirmed
          && !sameSchedule(before.schedule, schedule.schedule);
        response = { action: "update", ...clock(), schedule, ...nextRunLocal(schedule), ...(stale ? { notice: STALE_TEXT_NOTICE } : {}) };
      } else {
        // Deleting or running the schedule of the thread the agent is replying in would remove, or block, that very thread.
        if (store.schedules.getStored(request.schedule_id)?.threadId === threadId) {
          return reject("schedule_action_forbidden", request.action === "delete"
            ? "This conversation belongs to the schedule: deleting it would delete the conversation. Ask the user to do it from another conversation, or to delete it in the application."
            : "This conversation belongs to the schedule, which is busy with it: a run now would be skipped. Ask the user to do it from another conversation.", logged);
        }
        if (request.action === "delete") {
          try { await scheduler.delete(request.schedule_id); }
          catch (error) {
            // The schedule is already gone to every reader; only the agent's own record of it is still being removed.
            if (!deletionPending(error)) throw error;
            log.warn("schedule.operation_deletion_pending", { ...logged, ...errorFields(error) });
          }
          response = { action: "delete", ...clock(), schedule_id: request.schedule_id, outcome: "deleted" };
        } else {
          response = { action: "run", ...clock(), run: scheduler.run(request.schedule_id, crypto.randomUUID()) };
        }
      }
      if (request.action === "list" || request.action === "get") log.debug("schedule.operation_done", logged);
      else log.info("schedule.operation_done", logged);
      return { status: "ok", response };
    } catch (error) {
      const rejection = rejectionOf(error);
      if (!rejection) throw error;
      if (rejection.code === "schedule_invalid") rejectTime();
      return reject(rejection.code, rejection.message, logged);
    }
  };
}
