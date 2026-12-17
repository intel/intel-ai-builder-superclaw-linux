// SPDX-License-Identifier: Apache-2.0
// Persistent schedules and their runs, with the instance events that describe every change of them. Runs in the
// Runtime store's SQLite connection, so a change of state and its event commit together. Decisions (what to do at a
// planned time, which limits apply) belong to the scheduler; this class only records them.
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type {
  RuntimeSchedule, RuntimeScheduleRun, RuntimeScheduleSkipReason, RuntimeScheduleSpec,
} from "@superclaw/contracts";
import type { InstanceEventLog } from "./event-log";
import { limitValue } from "./limits";
import { logger } from "../log";
import { publicApproval, publicTurn } from "./public";
import { isoSeconds } from "./schedule-time";
import type { Approval, Turn } from "./store";

const log = logger("runtime");

/** A request the schedule rules refuse; `code` is the HTTP error of the same name. */
export class ScheduleError extends Error {
  constructor(readonly code: "not_found" | "invalid_request" | "idempotency_mismatch" | "schedule_invalid" | "schedule_limit_reached" | "schedule_running",
    message: string) { super(message); }
}

export type ScheduleLimits = {
  max: number; completedKept: number; minIntervalMinutes: number; concurrentRuns: number; queueWaitSeconds: number;
  runTimeoutSeconds: number; failureDisableCount: number; runsKept: number; contextTurns: number; turnRetentionHours: number;
};
/** Environment variable that replaces the limit table's shortest schedule gap, for testing with short intervals. */
export const MIN_INTERVAL_ENV = "SUPERCLAW_SCHEDULE_MIN_INTERVAL_MINUTES";
/** The shortest schedule gap: the environment variable when set, otherwise the limit table's value. */
function minIntervalMinutes(): number {
  const raw = process.env[MIN_INTERVAL_ENV]?.trim();
  if (!raw) return limitValue("schedules.min_interval_minutes");
  const minutes = Number(raw);
  // Schedules and cron fire on whole minutes, so a gap below one minute or a fraction cannot be honoured.
  if (!Number.isInteger(minutes) || minutes < 1) throw new Error(`${MIN_INTERVAL_ENV} must be a whole number of minutes, at least 1`);
  return minutes;
}
/** The limit table's values, with the environment override of the shortest gap and any overrides (for tests). */
export function scheduleLimits(overrides: Partial<ScheduleLimits> = {}): ScheduleLimits {
  return {
    max: limitValue("schedules.max"), completedKept: limitValue("schedules.completed_kept"),
    minIntervalMinutes: minIntervalMinutes(), concurrentRuns: limitValue("schedules.concurrent_runs"),
    queueWaitSeconds: limitValue("schedules.queue_wait_seconds"), runTimeoutSeconds: limitValue("schedules.run_timeout_seconds"),
    failureDisableCount: limitValue("schedules.failure_disable_count"), runsKept: limitValue("schedules.runs_kept"),
    contextTurns: limitValue("schedules.context_turns"), turnRetentionHours: limitValue("schedules.turn_retention_hours"), ...overrides,
  };
}

export const SCHEDULE_SCHEMA = `
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,
    thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
    source TEXT NOT NULL, source_thread_id TEXT, name TEXT NOT NULL, prompt TEXT NOT NULL,
    schedule TEXT NOT NULL, anchor_at INTEGER NOT NULL, model TEXT NOT NULL,
    enabled INTEGER NOT NULL, disabled_reason TEXT, disabled_at TEXT, next_run_at TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX schedules_due ON schedules(next_run_at) WHERE enabled = 1 AND next_run_at IS NOT NULL;
  CREATE TABLE schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL, scheduled_for TEXT NOT NULL, status TEXT NOT NULL, skip_reason TEXT,
    missed_count INTEGER NOT NULL DEFAULT 1, turn_id TEXT, error_code TEXT, silent INTEGER NOT NULL DEFAULT 0,
    started_at TEXT, finished_at TEXT
  );
  CREATE INDEX schedule_runs_schedule ON schedule_runs(schedule_id, status);
  CREATE UNIQUE INDEX schedule_runs_turn ON schedule_runs(turn_id) WHERE turn_id IS NOT NULL;
  CREATE TABLE schedule_idempotency (
    route TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES schedule_runs(id) ON DELETE CASCADE,
    PRIMARY KEY (route, key)
  );
`;

type Model = RuntimeSchedule["model"];
export type StoredSchedule = {
  id: string; threadId: string; source: "api" | "agent"; sourceThreadId: string | null; name: string; prompt: string;
  spec: RuntimeScheduleSpec; anchorAt: number; model: Model; enabled: boolean;
  disabledReason: "user" | "failures" | "completed" | null; disabledAt: string | null; nextRunAt: string | null;
  consecutiveFailures: number; createdAt: string; updatedAt: string;
};
/** The fields of a schedule that can change after it is created. */
export type SchedulePatch = Partial<Pick<StoredSchedule, "name" | "prompt" | "spec" | "anchorAt" | "model" | "enabled" | "disabledReason"
  | "disabledAt" | "nextRunAt" | "consecutiveFailures">>;

type ScheduleRow = {
  id: string; thread_id: string; source: "api" | "agent"; source_thread_id: string | null; name: string; prompt: string;
  schedule: string; anchor_at: number; model: Model; enabled: number; disabled_reason: StoredSchedule["disabledReason"];
  disabled_at: string | null; next_run_at: string | null; consecutive_failures: number; created_at: string; updated_at: string;
};
type RunRow = {
  id: string; schedule_id: string; trigger: RuntimeScheduleRun["trigger"]; scheduled_for: string; status: RuntimeScheduleRun["status"];
  skip_reason: RuntimeScheduleSkipReason | null; missed_count: number; turn_id: string | null;
  error_code: RuntimeScheduleRun["error_code"]; silent: number; started_at: string | null; finished_at: string | null;
};

const storedFrom = (r: ScheduleRow): StoredSchedule => ({ id: r.id, threadId: r.thread_id, source: r.source, sourceThreadId: r.source_thread_id,
  name: r.name, prompt: r.prompt, spec: JSON.parse(r.schedule) as RuntimeScheduleSpec, anchorAt: r.anchor_at, model: r.model,
  enabled: r.enabled !== 0, disabledReason: r.disabled_reason, disabledAt: r.disabled_at, nextRunAt: r.next_run_at,
  consecutiveFailures: r.consecutive_failures, createdAt: r.created_at, updatedAt: r.updated_at });
const runFrom = (r: RunRow): RuntimeScheduleRun => ({ id: r.id, schedule_id: r.schedule_id, trigger: r.trigger, scheduled_for: r.scheduled_for,
  status: r.status, skip_reason: r.skip_reason, missed_count: r.missed_count, turn_id: r.turn_id, error_code: r.error_code,
  silent: r.silent !== 0, started_at: r.started_at, finished_at: r.finished_at });

const COLUMNS = { name: "name", prompt: "prompt", model: "model", enabled: "enabled", disabledReason: "disabled_reason",
  disabledAt: "disabled_at", nextRunAt: "next_run_at", consecutiveFailures: "consecutive_failures", anchorAt: "anchor_at", spec: "schedule" } as const;

/** The reply that marks a run silent: nobody need be told. Compared after trimming; anything else is delivered. */
const SILENT_REPLY = "[SILENT]";

/** What the schedule's own bookkeeping did, or will do, with the outcome of one run. */
type RunOutcome = { status: "completed" | "failed" | "cancelled"; errorCode: RuntimeScheduleRun["error_code"]; silent: boolean;
  finishedAt: string; turn?: { turn: Turn; finalMessageId: string | null } };

export function fingerprint(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export class ScheduleStore {
  constructor(private readonly db: Database, private readonly events: InstanceEventLog, private readonly now: () => number,
    readonly limits: ScheduleLimits, private readonly loadTurn: (id: string) => Turn | null) {}

  private tx<T>(work: () => T): T { return this.db.transaction(work)(); }
  private nowIso(): string { return new Date(this.now()).toISOString(); }

  // ---- reads ----------------------------------------------------------------------------------------------------

  /** A schedule whose thread is being deleted is already gone to every reader. */
  getStored(id: string): StoredSchedule | null {
    const row = this.db.query("SELECT s.* FROM schedules s JOIN threads h ON h.id = s.thread_id WHERE s.id = ? AND h.deleting = 0").get(id) as ScheduleRow | null;
    return row ? storedFrom(row) : null;
  }

  private publicSchedule(stored: StoredSchedule): RuntimeSchedule {
    return { id: stored.id, name: stored.name, prompt: stored.prompt, schedule: stored.spec, model: stored.model,
      enabled: stored.enabled, disabled_reason: stored.disabledReason, next_run_at: stored.nextRunAt, disabled_at: stored.disabledAt,
      thread_id: stored.threadId, source: stored.source, source_thread_id: stored.sourceThreadId,
      consecutive_failures: stored.consecutiveFailures, last_run: this.lastRun(stored.id), created_at: stored.createdAt, updated_at: stored.updatedAt };
  }

  get(id: string): RuntimeSchedule | null {
    const stored = this.getStored(id);
    return stored ? this.publicSchedule(stored) : null;
  }

  /** Newest first. */
  list(): RuntimeSchedule[] {
    const rows = this.db.query(`SELECT s.* FROM schedules s JOIN threads h ON h.id = s.thread_id WHERE h.deleting = 0
      ORDER BY s.created_at DESC, s.id DESC`).all() as ScheduleRow[];
    return rows.map((row) => this.publicSchedule(storedFrom(row)));
  }

  /** The schedule thread of a schedule even while it is being deleted, so that a repeated DELETE continues. */
  threadIdOf(id: string): string | null {
    return (this.db.query("SELECT thread_id FROM schedules WHERE id = ?").get(id) as { thread_id: string } | null)?.thread_id ?? null;
  }

  scheduleIdOfThread(threadId: string): string | null {
    return (this.db.query("SELECT id FROM schedules WHERE thread_id = ?").get(threadId) as { id: string } | null)?.id ?? null;
  }

  /** Schedules that count towards `schedules.max`: every one but those disabled as `completed`. */
  countCounted(): number {
    return (this.db.query(`SELECT COUNT(*) AS n FROM schedules s JOIN threads h ON h.id = s.thread_id
      WHERE h.deleting = 0 AND NOT (s.enabled = 0 AND s.disabled_reason = 'completed')`).get() as { n: number }).n;
  }

  /** Latest first, at most `schedules.runs_kept`. Null when the schedule is absent. */
  runs(scheduleId: string): RuntimeScheduleRun[] | null {
    if (!this.getStored(scheduleId)) return null;
    return (this.db.query("SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY rowid DESC LIMIT ?")
      .all(scheduleId, this.limits.runsKept) as RunRow[]).map(runFrom);
  }

  private lastRun(scheduleId: string): RuntimeScheduleRun | null {
    const row = this.db.query("SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY rowid DESC LIMIT 1").get(scheduleId) as RunRow | null;
    return row ? runFrom(row) : null;
  }

  getRun(runId: string): RuntimeScheduleRun | null {
    const row = this.db.query("SELECT * FROM schedule_runs WHERE id = ?").get(runId) as RunRow | null;
    return row ? runFrom(row) : null;
  }

  /** The run that is queued or executing, if any: a schedule has at most one. */
  activeRun(scheduleId: string): RuntimeScheduleRun | null {
    const row = this.db.query("SELECT * FROM schedule_runs WHERE schedule_id = ? AND status IN ('queued', 'running') LIMIT 1").get(scheduleId) as RunRow | null;
    return row ? runFrom(row) : null;
  }

  runOfTurn(turnId: string): { scheduleId: string; runId: string } | null {
    const row = this.db.query("SELECT id, schedule_id FROM schedule_runs WHERE turn_id = ?").get(turnId) as { id: string; schedule_id: string } | null;
    return row ? { scheduleId: row.schedule_id, runId: row.id } : null;
  }

  /** Enabled schedules whose planned time has come. */
  due(now: number): StoredSchedule[] {
    return (this.db.query(`SELECT s.* FROM schedules s JOIN threads h ON h.id = s.thread_id
      WHERE h.deleting = 0 AND s.enabled = 1 AND s.next_run_at IS NOT NULL AND s.next_run_at <= ? ORDER BY s.next_run_at, s.id`)
      .all(isoSeconds(Math.floor(now / 1000) * 1000)) as ScheduleRow[]).map(storedFrom);
  }

  /** Enabled schedules with a planned time. */
  planned(): StoredSchedule[] {
    return (this.db.query(`SELECT s.* FROM schedules s JOIN threads h ON h.id = s.thread_id
      WHERE h.deleting = 0 AND s.enabled = 1 AND s.next_run_at IS NOT NULL ORDER BY s.next_run_at, s.id`).all() as ScheduleRow[]).map(storedFrom);
  }

  /** The earliest planned time of an enabled schedule, in epoch milliseconds. */
  nextDue(excluding: ReadonlySet<string>): number | null {
    const ids = [...excluding];
    const row = this.db.query(`SELECT MIN(s.next_run_at) AS at FROM schedules s JOIN threads h ON h.id = s.thread_id
      WHERE h.deleting = 0 AND s.enabled = 1 AND s.next_run_at IS NOT NULL AND s.id NOT IN (${ids.map(() => "?").join(", ")})`)
      .get(...ids) as { at: string | null };
    return row.at === null ? null : Date.parse(row.at);
  }

  /** The completed schedules past `schedules.completed_kept` to delete: those disabled longest ago, not running. */
  completedVictims(): string[] {
    const rows = this.db.query(`SELECT s.id, NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.schedule_id = s.id AND r.status IN ('queued', 'running')) AS idle
      FROM schedules s JOIN threads h ON h.id = s.thread_id
      WHERE h.deleting = 0 AND s.enabled = 0 AND s.disabled_reason = 'completed' ORDER BY s.disabled_at, s.id`).all() as { id: string; idle: number }[];
    const excess = rows.length - this.limits.completedKept;
    return excess > 0 ? rows.filter((row) => row.idle !== 0).slice(0, excess).map((row) => row.id) : [];
  }

  // ---- idempotency ----------------------------------------------------------------------------------------------

  private replayed(route: string, key: string, print: string): { scheduleId: string; runId: string | null } | null {
    const row = this.db.query("SELECT fingerprint, schedule_id, run_id FROM schedule_idempotency WHERE route = ? AND key = ?")
      .get(route, key) as { fingerprint: string; schedule_id: string; run_id: string | null } | null;
    if (!row) return null;
    if (row.fingerprint !== print) throw new ScheduleError("idempotency_mismatch", "Key used for a different request");
    return { scheduleId: row.schedule_id, runId: row.run_id };
  }

  /** The schedule an earlier create with this key made; null for a first use of the key. */
  replayCreate(key: string, print: string): RuntimeSchedule | null {
    const found = this.replayed("schedules.create", key, print);
    if (!found) return null;
    const schedule = this.get(found.scheduleId);
    if (!schedule) throw new ScheduleError("not_found", "Schedule is being deleted");
    return schedule;
  }

  replayRun(key: string, print: string): RuntimeScheduleRun | null {
    const found = this.replayed("schedules.run", key, print);
    if (!found?.runId) return null;
    const run = this.getRun(found.runId);
    if (!run || !this.getStored(found.scheduleId)) throw new ScheduleError("not_found", "Schedule is being deleted");
    return run;
  }

  // ---- schedule writes ------------------------------------------------------------------------------------------

  /** Creates the schedule thread, the schedule and their events together. */
  create(a: { name: string; prompt: string; spec: RuntimeScheduleSpec; anchorAt: number; model: Model; source: "api" | "agent";
    sourceThreadId: string | null; nextRunAt: string | null; idempotency?: { key: string; fingerprint: string } }): RuntimeSchedule {
    return this.tx(() => {
      const id = randomUUID();
      const threadId = randomUUID();
      const now = this.nowIso();
      this.db.query("INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(threadId, a.name, now, now);
      this.db.query(`INSERT INTO schedules (id, workspace_id, thread_id, source, source_thread_id, name, prompt, schedule, anchor_at, model,
        enabled, next_run_at, consecutive_failures, created_at, updated_at) VALUES (?, 'default', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, ?, ?)`)
        .run(id, threadId, a.source, a.sourceThreadId, a.name, a.prompt, JSON.stringify(a.spec), a.anchorAt, a.model, a.nextRunAt, now, now);
      if (a.idempotency) {
        this.db.query("INSERT INTO schedule_idempotency (route, key, fingerprint, schedule_id, run_id) VALUES ('schedules.create', ?, ?, ?, NULL)")
          .run(a.idempotency.key, a.idempotency.fingerprint, id);
      }
      const schedule = this.get(id)!; // inserted above, and its thread is not being deleted
      this.events.append({ type: "thread.created", data: { id: threadId, workspace_id: "default", title: a.name, created_at: now, updated_at: now,
        active_turn_id: null, schedule_id: id } });
      this.events.append({ type: "schedule.created", data: schedule });
      return schedule;
    });
  }

  /**
   * Writes the fields of `patch` that differ and, if any did, one `schedule.updated` event. A new name is also the schedule
   * thread's title. Call inside a transaction when other changes must commit with it.
   */
  change(id: string, patch: SchedulePatch): RuntimeSchedule | null {
    return this.tx(() => {
      const before = this.getStored(id);
      if (!before) return null;
      const sets: string[] = [];
      const values: (string | number | null)[] = [];
      for (const [key, column] of Object.entries(COLUMNS) as [keyof typeof COLUMNS, string][]) {
        const next = patch[key];
        if (next === undefined) continue;
        const same = JSON.stringify(next) === JSON.stringify(before[key]);
        if (same) continue;
        sets.push(`${column} = ?`);
        values.push(key === "spec" ? JSON.stringify(next) : typeof next === "boolean" ? Number(next) : next as string | number | null);
      }
      if (sets.length === 0) return this.publicSchedule(before);
      this.db.query(`UPDATE schedules SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...values, this.nowIso(), id);
      if (patch.name !== undefined && patch.name !== before.name) {
        // The title stays what the customer sees; updated_at is kept so the thread list does not move.
        this.db.query("UPDATE threads SET title = ? WHERE id = ?").run(patch.name, before.threadId);
      }
      const after = this.publicSchedule(this.getStored(id)!);
      this.events.append({ type: "schedule.updated", data: after });
      // Every switch on or off passes here: by the user, after repeated failures, or when a one-time schedule is done.
      // It is logged inside the transaction; a fault that rolls it back is logged by the caller as well.
      if (before.enabled && !after.enabled) log.info("schedule.disabled", { schedule_id: id, reason: after.disabled_reason });
      else if (!before.enabled && after.enabled) log.info("schedule.enabled", { schedule_id: id });
      return after;
    });
  }

  /** Applies a patch and, with `cancelQueued`, cancels the schedule's queued run in the same transaction. */
  update(id: string, patch: SchedulePatch, options: { cancelQueued?: boolean } = {}): RuntimeSchedule {
    return this.tx(() => {
      const schedule = this.change(id, patch);
      if (!schedule) throw new ScheduleError("not_found", "Schedule not found");
      if (options.cancelQueued) {
        for (const row of this.db.query("SELECT * FROM schedule_runs WHERE schedule_id = ? AND status = 'queued' ORDER BY rowid").all(id) as RunRow[]) {
          this.db.query("UPDATE schedule_runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(this.nowIso(), row.id);
          this.events.append({ type: "schedule.run.finished", data: this.getRun(row.id)! });
        }
        this.trimRuns(id);
      }
      return this.get(id)!;
    });
  }

  // ---- runs -----------------------------------------------------------------------------------------------------

  private insertRun(a: { scheduleId: string; trigger: RuntimeScheduleRun["trigger"]; scheduledFor: string;
    status: "queued" | "skipped"; skipReason?: RuntimeScheduleSkipReason; missedCount?: number }): RuntimeScheduleRun {
    const id = randomUUID();
    const finishedAt = a.status === "skipped" ? this.nowIso() : null;
    this.db.query(`INSERT INTO schedule_runs (id, schedule_id, trigger, scheduled_for, status, skip_reason, missed_count, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, a.scheduleId, a.trigger, a.scheduledFor, a.status, a.skipReason ?? null, a.missedCount ?? 1, finishedAt);
    const run = this.getRun(id)!;
    if (a.status === "skipped") this.events.append({ type: "schedule.run.finished", data: run });
    return run;
  }

  /** Keeps the newest `schedules.runs_kept` runs; a run still queued or executing is never removed. */
  private trimRuns(scheduleId: string): void {
    this.db.query(`DELETE FROM schedule_runs WHERE schedule_id = ? AND status NOT IN ('queued', 'running') AND rowid NOT IN
      (SELECT rowid FROM schedule_runs WHERE schedule_id = ? ORDER BY rowid DESC LIMIT ?)`).run(scheduleId, scheduleId, this.limits.runsKept);
  }

  /** A one-time schedule is complete once its scheduled run ended or was skipped, and nothing else planned it again. */
  private completesOneTime(schedule: StoredSchedule, run: Pick<RuntimeScheduleRun, "trigger">): boolean {
    return schedule.spec.kind === "at" && run.trigger === "schedule" && schedule.enabled && schedule.nextRunAt === null;
  }

  private completed(): SchedulePatch { return { enabled: false, disabledReason: "completed", disabledAt: this.nowIso() }; }

  /**
   * The planned time came: records the run that stands for the planned times found late, and the one that runs or is
   * skipped because the last still is, and moves `next_run_at` on, in one step. The returned run, if any, is queued.
   */
  recordTrigger(id: string, a: { nextRunAt: string | null; late?: { scheduledFor: string; missed: number; reason: "timer_delayed" | "runtime_not_running" };
    onTime?: { scheduledFor: string; skip: "previous_run_active" | null } }): RuntimeScheduleRun | null {
    return this.tx(() => {
      const schedule = this.getStored(id);
      if (!schedule) return null;
      let queued: RuntimeScheduleRun | null = null;
      if (a.late) this.insertRun({ scheduleId: id, trigger: "schedule", scheduledFor: a.late.scheduledFor, status: "skipped",
        skipReason: a.late.reason, missedCount: a.late.missed });
      if (a.onTime) {
        const planned = { scheduleId: id, trigger: "schedule", scheduledFor: a.onTime.scheduledFor } as const;
        if (a.onTime.skip === null) queued = this.insertRun({ ...planned, status: "queued" });
        else this.insertRun({ ...planned, status: "skipped", skipReason: a.onTime.skip });
      }
      this.change(id, { nextRunAt: a.nextRunAt, ...(schedule.spec.kind === "at" && queued === null && schedule.enabled ? this.completed() : {}) });
      this.trimRuns(id);
      return queued;
    });
  }

  /** A run to start now, outside the plan. A schedule with a run queued or executing refuses it. */
  enqueueManual(id: string, scheduledFor: string, idempotency: { key: string; fingerprint: string }): RuntimeScheduleRun {
    return this.tx(() => {
      if (!this.getStored(id)) throw new ScheduleError("not_found", "Schedule not found");
      if (this.activeRun(id)) throw new ScheduleError("schedule_running", "The schedule already has a run queued or executing");
      const run = this.insertRun({ scheduleId: id, trigger: "manual", scheduledFor, status: "queued" });
      this.db.query("INSERT INTO schedule_idempotency (route, key, fingerprint, schedule_id, run_id) VALUES ('schedules.run', ?, ?, ?, ?)")
        .run(idempotency.key, idempotency.fingerprint, id, run.id);
      return run;
    });
  }

  /**
   * The queued run, if it is still queued and its schedule is not being deleted: a run of a deleted schedule goes with it,
   * with no event of its own.
   */
  private liveQueued(runId: string): { run: RuntimeScheduleRun; schedule: StoredSchedule } | null {
    const run = this.getRun(runId);
    const schedule = run?.status === "queued" ? this.getStored(run.schedule_id) : null;
    return run && schedule ? { run, schedule } : null;
  }

  /** A queued run that will not start: no slot, the thread is busy, or the Runtime is not accepting turns. */
  skipQueued(runId: string, reason: RuntimeScheduleSkipReason): void {
    this.tx(() => {
      const live = this.liveQueued(runId);
      if (!live) return;
      const { run, schedule } = live;
      this.db.query("UPDATE schedule_runs SET status = 'skipped', skip_reason = ?, finished_at = ? WHERE id = ?").run(reason, this.nowIso(), runId);
      this.events.append({ type: "schedule.run.finished", data: this.getRun(runId)! });
      if (this.completesOneTime(schedule, run)) this.change(schedule.id, this.completed());
      this.trimRuns(run.schedule_id);
    });
  }

  /** A queued run that could not be started because of an unexpected error: it fails as `internal`, with no turn. */
  failQueued(runId: string): void {
    this.tx(() => {
      const live = this.liveQueued(runId);
      if (live) this.finishRun(live.run, { status: "failed", errorCode: "internal", silent: false, finishedAt: this.nowIso() });
    });
  }

  /** Writes the end of a run, with its turn's event, and the schedule's own bookkeeping that follows from it. */
  private finishRun(run: RuntimeScheduleRun, out: RunOutcome): void {
    if (out.turn) {
      this.events.append({ type: "turn.finished", data: { turn: publicTurn(out.turn.turn), schedule: { schedule_id: run.schedule_id, run_id: run.id },
        final_message_id: out.turn.finalMessageId } });
    }
    this.db.query("UPDATE schedule_runs SET status = ?, error_code = ?, silent = ?, finished_at = ? WHERE id = ?")
      .run(out.status, out.errorCode, Number(out.silent), out.finishedAt, run.id);
    this.events.append({ type: "schedule.run.finished", data: this.getRun(run.id)! });
    const schedule = this.getStored(run.schedule_id);
    if (!schedule) return;
    const failures = out.status === "failed" ? schedule.consecutiveFailures + 1 : out.status === "completed" ? 0 : schedule.consecutiveFailures;
    const patch: SchedulePatch = { consecutiveFailures: failures };
    if (this.completesOneTime(schedule, run)) Object.assign(patch, this.completed());
    else if (schedule.enabled && out.status === "failed" && failures >= this.limits.failureDisableCount) {
      Object.assign(patch, { enabled: false, disabledReason: "failures", disabledAt: this.nowIso(), nextRunAt: null });
    }
    this.change(schedule.id, patch);
    this.trimRuns(schedule.id);
  }

  /** The agent ended the schedule from within its own run: disabled as `completed`, so the run still completes. */
  endFromRun(id: string): RuntimeSchedule {
    return this.tx(() => {
      const schedule = this.getStored(id);
      if (!schedule) throw new ScheduleError("not_found", "Schedule not found");
      return (schedule.enabled ? this.change(id, { ...this.completed(), nextRunAt: null }) : null) ?? this.publicSchedule(schedule);
    });
  }

  // ---- hooks of the Runtime store: each runs inside the transaction of the change it follows ------------------------

  /** A turn was registered for a queued run: the run starts executing, and the event says so. */
  turnAccepted(turn: Turn, runId: string): void {
    const result = this.db.query("UPDATE schedule_runs SET status = 'running', turn_id = ?, started_at = ? WHERE id = ? AND status = 'queued'")
      .run(turn.id, this.nowIso(), runId);
    if (result.changes !== 1) throw new ScheduleError("not_found", "The run is no longer queued");
    this.events.append({ type: "turn.accepted", data: { turn: publicTurn(turn), schedule: { schedule_id: this.runScheduleId(runId), run_id: runId } } });
  }

  private runScheduleId(runId: string): string {
    return (this.db.query("SELECT schedule_id FROM schedule_runs WHERE id = ?").get(runId) as { schedule_id: string }).schedule_id;
  }

  turnStarted(turn: Turn): void {
    const link = this.runOfTurn(turn.id);
    if (link) this.events.append({ type: "turn.started", data: { turn: publicTurn(turn), schedule: { schedule_id: link.scheduleId, run_id: link.runId } } });
  }

  turnFinished(turn: Turn, finalMessageId: string | null): void {
    const link = this.runOfTurn(turn.id);
    const run = link && this.getRun(link.runId);
    if (!run || (turn.status !== "completed" && turn.status !== "failed" && turn.status !== "cancelled")) return;
    this.finishRun(run, { status: turn.status, silent: turn.status === "completed" && turn.finalReply?.trim() === SILENT_REPLY,
      errorCode: turn.status === "failed" ? publicTurn(turn).error?.code ?? "internal" : null,
      finishedAt: turn.finishedAt ?? this.nowIso(), turn: { turn, finalMessageId } });
  }

  approval(kind: "requested" | "resolved" | "expired", approval: Approval, threadId: string): void {
    if (!this.runOfTurn(approval.turnId)) return;
    const data = { ...publicApproval(approval), thread_id: threadId };
    if (kind === "resolved") this.events.append({ type: "approval.resolved", data: { ...data, reply: approval.decision ?? "deny" } });
    else this.events.append({ type: kind === "requested" ? "approval.requested" : "approval.expired", data });
  }

  /** The thread is marked as being deleted: a schedule thread takes its schedule with it. */
  threadDeleting(threadId: string): void {
    const scheduleId = this.scheduleIdOfThread(threadId);
    if (scheduleId === null) return;
    this.events.append({ type: "schedule.deleted", data: { schedule_id: scheduleId } });
    this.events.append({ type: "thread.deleted", data: { thread_id: threadId } });
  }

  /**
   * At startup, runs the previous boot left unfinished cannot be resumed: a queued one is skipped, an executing one failed as
   * interrupted (its turn is already recorded as interrupted).
   */
  recoverRuns(): number {
    return this.tx(() => {
      const rows = this.db.query(`SELECT r.* FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id JOIN threads h ON h.id = s.thread_id
        WHERE r.status IN ('queued', 'running') AND h.deleting = 0 ORDER BY r.rowid`).all() as RunRow[];
      for (const row of rows) {
        const run = runFrom(row);
        if (run.status === "queued") { this.skipQueued(run.id, "runtime_not_running"); continue; }
        const turn = run.turn_id === null ? null : this.loadTurn(run.turn_id);
        this.finishRun(run, { status: "failed", errorCode: "interrupted", silent: false, finishedAt: this.nowIso(),
          ...(turn ? { turn: { turn, finalMessageId: null } } : {}) });
      }
      return rows.length;
    });
  }
}
