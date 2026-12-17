// SPDX-License-Identifier: Apache-2.0
// The Runtime's scheduler: decides what happens at each planned time, queues and starts runs, and offers the schedule
// operations both the HTTP API and an agent's tool use. Timing is in schedule-time.ts and records are in schedule-store.ts.
import type {
  RuntimeSchedule, RuntimeScheduleCreateRequest, RuntimeScheduleRun, RuntimeScheduleSkipReason, RuntimeScheduleUpdateRequest,
} from "@superclaw/contracts";
import { errorFields, logger } from "../log";
import { ReloadAdmissionError } from "./admission";
import { deletionPending, type RuntimeExecution } from "./execution";
import {
  classifyDue, floorMinute, formatLocal, isoSeconds, LATE_TOLERANCE_MS, nextPlanned, parseSchedule, sameSchedule, ScheduleTimingError,
} from "./schedule-time";
import { fingerprint, ScheduleError, type SchedulePatch, type StoredSchedule } from "./schedule-store";
import { RuntimeStoreError, type RuntimeStore } from "./store";

const log = logger("runtime");
const MINUTE = 60_000;
/** The longest delay `setTimeout` takes; a farther planned time is reached by the minute check. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type SchedulerDeps = {
  store: RuntimeStore;
  execution: RuntimeExecution;
  /** The Runtime's judgement of whether it accepts new turns, the same as `accepting_turns` of `GET /v1/status`. */
  accepting: () => Promise<boolean>;
  /** The instance's `TZ`: how cron and a local `at` are read, and what the unattended notice says. */
  timeZone: string;
  now?: () => number;
};

type QueuedRun = { runId: string; scheduleId: string; timer: ReturnType<typeof setTimeout> };

/**
 * What the agent is told at the start of every scheduled run, ahead of the schedule's prompt. In English like the agent's own
 * system prompt, so the model follows its `[SILENT]` rule exactly; the agent answers in the language of the prompt.
 */
export function unattendedInput(schedule: Pick<StoredSchedule, "name" | "prompt">, run: Pick<RuntimeScheduleRun, "trigger" | "scheduled_for">,
  timeZone: string): string {
  const when = formatLocal(Date.parse(run.scheduled_for), timeZone);
  const header = run.trigger === "manual" ? `run now at ${when}` : `scheduled for ${when}`;
  return [`[Scheduled task "${schedule.name}" · ${header} (${timeZone})]`,
    "This is an unattended run: do not ask questions or wait for confirmation. Your final reply is delivered to the user as is. " +
    "If the user does not need to be notified, reply with exactly [SILENT] and nothing else. Reply in the language of the task below.",
    "---", schedule.prompt].join("\n");
}

export class RuntimeScheduler {
  private readonly store: RuntimeStore;
  private readonly execution: RuntimeExecution;
  private readonly now: () => number;
  private queue: QueuedRun[] = [];
  private executing = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private minuteCheck: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private stopped = false;
  private cleaning = false;
  /** Schedules whose trigger failed at the last check, so a repeated failure is not logged as new. */
  private failing = new Set<string>();
  private readonly deletions = new Map<string, Promise<void>>();
  /** Whether deleting expired turns failed at the last minute check, so a repeated failure is not logged as new. */
  private turnsDeleteFailing = false;

  constructor(private readonly deps: SchedulerDeps) {
    this.store = deps.store;
    this.execution = deps.execution;
    this.now = deps.now ?? Date.now;
  }

  private get limits() { return this.store.schedules.limits; }

  // ---- lifecycle ------------------------------------------------------------------------------------------------

  /**
   * Call when the Runtime is ready. Planned times that passed while it was not running, including while it started, are
   * recorded as skipped and never made up; then the timer and the minute check begin.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const now = this.now();
    const replanned = this.replanCron(now);
    // After a restart no planned time is "on time": each one that passed is counted as missed.
    this.fireDue(now, -1, "runtime_not_running");
    this.minuteCheck = setInterval(() => { this.tick(); this.deleteExpiredTurns(); }, MINUTE);
    this.rearm();
    void this.cleanupCompleted();
    this.deleteExpiredTurns();
    log.info("scheduler.started", { schedules: this.store.schedules.list().length, replanned });
  }

  /**
   * A cron schedule's next planned time is read in the current `TZ`, which may have changed since it was planned. With an
   * unchanged `TZ` the time is the same and nothing is written. Planned times already passed are missed as they were planned.
   */
  private replanCron(now: number): number {
    let replanned = 0;
    for (const schedule of this.store.schedules.planned()) {
      if (schedule.spec.kind !== "cron" || Date.parse(schedule.nextRunAt!) <= now) continue; // `planned` has a time
      try {
        const next = nextPlanned(schedule.spec, schedule.anchorAt, now, this.deps.timeZone);
        const nextRunAt = next === null ? null : isoSeconds(next);
        if (nextRunAt === schedule.nextRunAt) continue;
        this.store.schedules.change(schedule.id, { nextRunAt });
        replanned++;
      } catch (error) {
        // The schedule keeps the time it had; its trigger reports the same fault when it comes.
        log.error("schedule.replan_failed", { schedule_id: schedule.id, ...errorFields(error) });
      }
    }
    return replanned;
  }

  /** No new run starts after this. Runs already executing end through the execution, which the entry waits for. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.minuteCheck);
    for (const item of this.queue) clearTimeout(item.timer);
    this.queue = [];
  }

  // ---- planned times --------------------------------------------------------------------------------------------

  /** Handles every planned time that has come. Runs from the timer, from the minute check and in tests. */
  tick(): void {
    if (this.stopped) return;
    const now = this.now();
    const fired = this.fireDue(now, LATE_TOLERANCE_MS, "timer_delayed");
    this.rearm();
    if (fired) void this.cleanupCompleted();
  }

  /** Fires every schedule whose planned time has come; returns how many there were. */
  private fireDue(now: number, tolerance: number, lateReason: "timer_delayed" | "runtime_not_running"): number {
    const due = this.store.schedules.due(now);
    const failing = new Set<string>();
    for (const schedule of due) if (!this.fire(schedule, now, tolerance, lateReason)) failing.add(schedule.id);
    this.failing = failing;
    return due.length;
  }

  /** Returns false if the trigger could not be recorded; the schedule then stays due and is retried by the minute check. */
  private fire(schedule: StoredSchedule, now: number, tolerance: number, lateReason: "timer_delayed" | "runtime_not_running"): boolean {
    try {
      const due = Date.parse(schedule.nextRunAt!); // `due` only returns schedules with a planned time
      const outcome = classifyDue(schedule.spec, schedule.anchorAt, due, now, tolerance, this.deps.timeZone);
      const queued = this.store.schedules.recordTrigger(schedule.id, {
        nextRunAt: outcome.next === null ? null : isoSeconds(outcome.next),
        ...(outcome.late ? { late: { scheduledFor: isoSeconds(outcome.late.first), missed: outcome.late.count, reason: lateReason } } : {}),
        ...(outcome.onTime === null ? {} : { onTime: { scheduledFor: isoSeconds(outcome.onTime),
          skip: this.store.schedules.activeRun(schedule.id) ? "previous_run_active" as const : null } }),
      });
      log.info("schedule.triggered", { schedule_id: schedule.id, run_id: queued?.id, queued: queued !== null,
        late_count: outcome.late?.count, late_reason: outcome.late ? lateReason : undefined });
      if (queued) this.enqueue(queued);
      return true;
    } catch (error) {
      // Logged when the failure starts; while the same schedule keeps failing at each minute check, only at DEBUG.
      const fields = { schedule_id: schedule.id, ...errorFields(error) };
      if (this.failing.has(schedule.id)) log.debug("schedule.trigger_failed", fields);
      else log.error("schedule.trigger_failed", fields);
      return false;
    }
  }

  /**
   * Turns of schedule threads that left the agent's context are deleted `schedules.turn_retention_hours` after they finished,
   * as long as events, which are kept as long, can name them; a turn a kept run record names stays. Runs from the minute check.
   */
  deleteExpiredTurns(): void {
    if (this.stopped) return;
    try {
      const cutoff = new Date(this.now() - this.limits.turnRetentionHours * 3_600_000).toISOString();
      const deleted = this.store.deleteExpiredTurns(cutoff);
      this.turnsDeleteFailing = false;
      if (deleted > 0) log.info("schedule.turns_deleted", { count: deleted });
    } catch (error) {
      // Logged when the failure starts; while it repeats at each minute check, only at DEBUG.
      if (this.turnsDeleteFailing) log.debug("schedule.turns_delete_failed", errorFields(error));
      else log.error("schedule.turns_delete_failed", errorFields(error));
      this.turnsDeleteFailing = true;
    }
  }

  /** One timer, for the earliest planned time; the minute check covers a clock that jumps and a blocked event loop. */
  private rearm(): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    // A schedule whose trigger failed stays due: its retry is left to the minute check rather than spun on, and the timer
    // goes to the next of the others. One of them already due is not yet handled, and is handled shortly.
    const next = this.store.schedules.nextDue(this.failing);
    if (next === null) return;
    const now = this.now();
    const delay = next <= now ? 1000 : Math.min(next - now, MAX_TIMER_MS);
    this.timer = setTimeout(() => this.tick(), delay);
  }

  // ---- the queue ------------------------------------------------------------------------------------------------

  /** Runs wait for one of `schedules.concurrent_runs` slots, first come first served, for at most `schedules.queue_wait_seconds`. */
  private enqueue(run: RuntimeScheduleRun): void {
    if (this.stopped) return;
    const item: QueuedRun = { runId: run.id, scheduleId: run.schedule_id,
      timer: setTimeout(() => this.expire(run.id), this.limits.queueWaitSeconds * 1000) };
    this.queue.push(item);
    this.pump();
  }

  private expire(runId: string): void {
    const index = this.queue.findIndex((item) => item.runId === runId);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.skip(runId, "instance_busy");
  }

  private removeQueued(scheduleId: string): void {
    this.queue = this.queue.filter((item) => {
      if (item.scheduleId !== scheduleId) return true;
      clearTimeout(item.timer);
      return false;
    });
  }

  private pump(): void {
    while (!this.stopped && this.executing < this.limits.concurrentRuns && this.queue.length > 0) {
      const item = this.queue.shift()!; // length checked above
      clearTimeout(item.timer);
      this.executing++;
      void this.dispatch(item).catch((error: unknown) => {
        // Not a reason to skip: the run could not start because of a fault, so it fails as `internal`.
        log.error("schedule.run_dispatch_failed", { run_id: item.runId, schedule_id: item.scheduleId, ...errorFields(error) });
        this.store.schedules.failQueued(item.runId);
        this.rearm();
      }).finally(() => {
        this.executing--;
        void this.cleanupCompleted();
        this.pump();
      });
    }
  }

  private skip(runId: string, reason: RuntimeScheduleSkipReason): void {
    this.store.schedules.skipQueued(runId, reason);
    log.info("schedule.run_skipped", { run_id: runId, skip_reason: reason });
    this.rearm();
  }

  /** Starts one queued run if the schedule thread is free and the Runtime accepts turns, and waits until its turn has ended. */
  private async dispatch(item: QueuedRun): Promise<void> {
    const queued = this.store.schedules.getRun(item.runId);
    const schedule = queued?.status === "queued" ? this.store.schedules.getStored(item.scheduleId) : null;
    if (!queued || !schedule) return; // cancelled, or deleted with its schedule
    if (this.store.getThread(schedule.threadId)?.activeTurnId) return this.skip(queued.id, "thread_busy");
    let accepting = false;
    try { accepting = await this.deps.accepting(); } catch (error) { log.warn("schedule.admission_unknown", errorFields(error)); }
    if (this.stopped) return; // stays queued; the next boot records it as skipped
    // The run may have been cancelled, or its schedule deleted, while the Runtime was asked.
    const run = this.store.schedules.getRun(queued.id);
    if (run?.status !== "queued" || !this.store.schedules.getStored(schedule.id)) return;
    if (!accepting) return this.skip(run.id, "not_accepting_turns");
    let started: ReturnType<RuntimeExecution["startScheduled"]>;
    try {
      started = this.execution.startScheduled({ text: unattendedInput(schedule, run, this.deps.timeZone), threadId: schedule.threadId,
        model: schedule.model, runId: run.id, timeoutMs: this.limits.runTimeoutSeconds * 1000 });
    } catch (error) {
      if (error instanceof RuntimeStoreError && error.code === "thread_busy") return this.skip(run.id, "thread_busy");
      if (error instanceof RuntimeStoreError && (error.code === "thread_deleting" || error.code === "not_found")) return;
      if (error instanceof ReloadAdmissionError) return this.skip(run.id, "not_accepting_turns");
      throw error;
    }
    await started.ended;
    const finished = this.store.schedules.getRun(run.id);
    if (finished) log.info("schedule.run_finished", { schedule_id: schedule.id, run_id: run.id, turn_id: started.turn.id,
      status: finished.status, error_code: finished.error_code, silent: finished.silent });
    this.rearm();
  }

  // ---- operations (HTTP and agent) ------------------------------------------------------------------------------

  list(): RuntimeSchedule[] { return this.store.schedules.list(); }

  get(id: string): RuntimeSchedule {
    const schedule = this.store.schedules.get(id);
    if (!schedule) throw new ScheduleError("not_found", "Schedule not found");
    return schedule;
  }

  runs(id: string): RuntimeScheduleRun[] {
    const runs = this.store.schedules.runs(id);
    if (!runs) throw new ScheduleError("not_found", "Schedule not found");
    return runs;
  }

  private parse(input: RuntimeScheduleCreateRequest["schedule"], now: number) {
    try { return parseSchedule(input, { now, timeZone: this.deps.timeZone, minIntervalMinutes: this.limits.minIntervalMinutes }); }
    catch (error) {
      if (error instanceof ScheduleTimingError) throw new ScheduleError("schedule_invalid", error.message);
      throw error;
    }
  }

  /**
   * Creates a schedule and its thread. With a key, a repeat of the same request returns the first result and another request
   * is refused; the agent passes none. An agent's schedule records the thread it was asked for in and uses that turn's model.
   */
  create(request: RuntimeScheduleCreateRequest,
    origin: { source: "api"; key: string } | { source: "agent"; sourceThreadId: string }): RuntimeSchedule {
    const print = fingerprint("schedules.create", "default", request.name, request.prompt, request.schedule, request.model);
    if (origin.source === "api") {
      const replay = this.store.schedules.replayCreate(origin.key, print);
      if (replay) return replay;
    }
    const now = this.now();
    const spec = this.parse(request.schedule, now);
    if (this.store.schedules.countCounted() >= this.limits.max) {
      throw new ScheduleError("schedule_limit_reached", `The instance already holds ${this.limits.max} schedules`);
    }
    const anchorAt = floorMinute(now);
    const next = nextPlanned(spec, anchorAt, now, this.deps.timeZone);
    const schedule = this.store.schedules.create({ name: request.name, prompt: request.prompt, spec, anchorAt, model: request.model,
      source: origin.source, sourceThreadId: origin.source === "agent" ? origin.sourceThreadId : null, nextRunAt: next === null ? null : isoSeconds(next),
      ...(origin.source === "api" ? { idempotency: { key: origin.key, fingerprint: print } } : {}) });
    log.info("schedule.created", { schedule_id: schedule.id, source: origin.source, kind: spec.kind });
    this.rearm();
    return schedule;
  }

  /**
   * Changes a schedule in one step. Disabling cancels its queued and executing runs; enabling clears the failure count and plans
   * the next run. A field already holding the requested value changes nothing.
   */
  update(id: string, patch: RuntimeScheduleUpdateRequest): RuntimeSchedule {
    const before = this.store.schedules.getStored(id);
    if (!before) throw new ScheduleError("not_found", "Schedule not found");
    const now = this.now();
    const change: SchedulePatch = {};
    if (patch.name !== undefined) change.name = patch.name;
    if (patch.prompt !== undefined) change.prompt = patch.prompt;
    if (patch.model !== undefined) change.model = patch.model;
    let spec = before.spec;
    let anchorAt = before.anchorAt;
    if (patch.schedule !== undefined) {
      const parsed = this.parse(patch.schedule, now);
      if (!sameSchedule(parsed, before.spec)) {
        if (before.spec.kind === "at" && this.store.schedules.activeRun(id)?.trigger === "schedule") {
          throw new ScheduleError("schedule_running", "The scheduled run of this one-time schedule is queued or executing");
        }
        spec = parsed;
        anchorAt = floorMinute(now);
        Object.assign(change, { spec, anchorAt });
      }
    }
    const planned = (): string | null => {
      const next = nextPlanned(spec, anchorAt, now, this.deps.timeZone);
      return next === null ? null : isoSeconds(next);
    };
    let disabling = false;
    if (patch.enabled === false && before.enabled) {
      disabling = true;
      Object.assign(change, { enabled: false, disabledReason: "user", disabledAt: new Date(now).toISOString(), nextRunAt: null });
    } else if (patch.enabled === true && !before.enabled) {
      if (before.disabledReason === "completed" && this.store.schedules.countCounted() >= this.limits.max) {
        throw new ScheduleError("schedule_limit_reached", `The instance already holds ${this.limits.max} schedules`);
      }
      const nextRunAt = planned();
      if (nextRunAt === null) throw new ScheduleError("schedule_invalid", "A one-time schedule must be changed to a future time to be enabled again");
      Object.assign(change, { enabled: true, disabledReason: null, disabledAt: null, consecutiveFailures: 0, nextRunAt });
    } else if (before.enabled && change.spec !== undefined) {
      change.nextRunAt = planned();
    }
    const schedule = this.store.schedules.update(id, change, { cancelQueued: disabling });
    if (disabling) this.cancelRunning(id);
    // Switching on or off is logged by the store; this names what else the request changed.
    const fields = [change.name !== undefined && change.name !== before.name && "name", change.prompt !== undefined && change.prompt !== before.prompt && "prompt",
      change.model !== undefined && change.model !== before.model && "model", change.spec !== undefined && "schedule"].filter((field) => field !== false);
    if (fields.length > 0) log.info("schedule.updated", { schedule_id: id, fields: fields.join(",") });
    this.rearm();
    return schedule;
  }

  /** The queued run is cancelled by the store; the executing one is asked to stop, and its turn ends the run. */
  private cancelRunning(scheduleId: string): void {
    this.removeQueued(scheduleId);
    const turnId = this.store.schedules.activeRun(scheduleId)?.turn_id;
    if (turnId) {
      this.execution.cancelTurn(turnId).catch((error: unknown) => log.error("schedule.run_cancel_failed", { schedule_id: scheduleId, ...errorFields(error) }));
    }
  }

  /** Deletes the schedule and its thread, which also stops its runs. A retry continues an unfinished deletion. */
  /** A second request to delete a schedule while its deletion is in progress waits for the same one. */
  delete(id: string): Promise<void> {
    const pending = this.deletions.get(id);
    if (pending) return pending;
    const threadId = this.store.schedules.threadIdOf(id);
    if (threadId === null) return Promise.reject(new ScheduleError("not_found", "Schedule not found"));
    this.removeQueued(id);
    const deletion = (async () => {
      try { await this.execution.deleteThread(threadId); }
      finally { this.rearm(); }
      log.info("schedule.deleted", { schedule_id: id });
    })().finally(() => this.deletions.delete(id));
    this.deletions.set(id, deletion);
    return deletion;
  }

  /** The agent ended the schedule from within its own run: disabled as `completed`, the run carries on. */
  endFromRun(id: string): RuntimeSchedule {
    const schedule = this.store.schedules.endFromRun(id);
    this.rearm();
    void this.cleanupCompleted();
    return schedule;
  }

  /** Runs the schedule once now. A repeat with the same key returns the first run. */
  run(id: string, key: string): RuntimeScheduleRun {
    const print = fingerprint("schedules.run", "default", id);
    const replay = this.store.schedules.replayRun(key, print);
    if (replay) return replay;
    const run = this.store.schedules.enqueueManual(id, new Date(this.now()).toISOString(), { key, fingerprint: print });
    log.info("schedule.run_requested", { schedule_id: id, run_id: run.id });
    this.enqueue(run);
    return run;
  }

  /** Deletes the completed schedules past the number kept, those disabled longest ago first. */
  private async cleanupCompleted(): Promise<void> {
    if (this.cleaning || this.stopped) return;
    this.cleaning = true;
    try {
      for (const id of this.store.schedules.completedVictims()) {
        try { await this.delete(id); }
        catch (error) {
          if (deletionPending(error)) log.warn("schedule.cleanup_pending", { schedule_id: id, ...errorFields(error) });
          else log.error("schedule.cleanup_failed", { schedule_id: id, ...errorFields(error) });
        }
      }
    } finally { this.cleaning = false; }
  }
}
