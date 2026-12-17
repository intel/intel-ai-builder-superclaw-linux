// SPDX-License-Identifier: Apache-2.0
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RuntimeScheduleOperationSchema, type RuntimeSchedule, type RuntimeScheduleOperation } from "@superclaw/contracts";
import type { RuntimeScheduleEvent as ScheduleEvent } from "@superclaw/contracts";
import { logger, type LogFields } from "../log";
import { formatLocal, isoSeconds, parseSchedule, ScheduleTimingError } from "./schedule-time";
import { fingerprint, ScheduleError } from "./schedule-store";
import type { Turn } from "./store";

type Write = Extract<RuntimeScheduleOperation, { action: "create" | "update" }>;
const PendingSchema = z.object({
  turn: z.string(), expires: z.number(), snapshot: z.string(), request: RuntimeScheduleOperationSchema,
  duration: z.number().int().positive(),
});
const StateSchema = z.object({
  version: z.literal(1),
  events: z.record(z.string(), z.object({ fingerprint: z.string(), duration: z.number().int().positive().nullable() })),
  pending: z.record(z.string(), PendingSchema),
  consumed: z.record(z.string(), z.object({ turn: z.string(), expires: z.number() })),
}).strict();
type State = z.infer<typeof StateSchema>;
const TTL = 15 * 60_000;
const log = logger("runtime");

/** Private, additive sidecar: existing Runtime v7 databases and public schedule objects are unchanged. */
export class ScheduleConfirmationState {
  private readonly path: string;
  value: State;
  constructor(home: string) {
    this.path = join(home, "runtime", "schedule-confirmation.json");
    this.value = existsSync(this.path) ? StateSchema.parse(JSON.parse(readFileSync(this.path, "utf8")))
      : { version: 1, events: {}, pending: {}, consumed: {} };
  }
  save(next: State): void {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(file, JSON.stringify(StateSchema.parse(next)));
        fsyncSync(file);
      } finally { closeSync(file); }
      renameSync(temporary, this.path);
      if (process.platform !== "win32") {
        const directory = openSync(join(this.path, ".."), "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
      this.value = next;
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }
}

const signature = (task: RuntimeSchedule): string => fingerprint(task.name, task.prompt, task.schedule);
const snapshot = (tasks: RuntimeSchedule[]): string => fingerprint(tasks.filter((task) => task.schedule.kind === "at").map((task) =>
  [task.id, signature(task), task.enabled]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
const refuse = (message: string): never => { throw new ScheduleError("invalid_request", message); };
const clocks = (text: string): string[] => text.match(/(?<!\d)(?:[01]\d|2[0-3]):[0-5]\d(?!\d)/g) ?? [];
const WINDOW_LINE = /^Event window \([^\n]+\):[^\n]*\n/;
const WINDOW = /^Event window \(([^)\n]+)\): (\d{4}-\d{2}-\d{2} \d{2}:\d{2})-(\d{4}-\d{2}-\d{2} \d{2}:\d{2}); duration (\d{1,4}) minutes\.\n/;

/** The duration the Runtime's own event window line states, if its start is the trigger and its range agrees with it. */
function windowDuration(prompt: string, start: number): number | undefined {
  const match = WINDOW.exec(prompt);
  if (!match) return undefined;
  const [, zone, from, to, minutes] = match as unknown as [string, string, string, string, string];
  const duration = Number(minutes);
  if (duration < 1 || duration > 1440) return undefined;
  // The line names the zone it was written in, so a later change of TZ does not invalidate it.
  try {
    return formatLocal(start, zone) === from && formatLocal(start + duration * 60_000, zone) === to ? duration : undefined;
  } catch (error) {
    if (error instanceof RangeError) return undefined; // not a time zone: edited through the public API
    throw error;
  }
}

type Choice = { kind: "keep" | "cancel" } | { kind: "move"; clock: string };
export function scheduleChoice(input: string): Choice | undefined {
  const text = input.normalize("NFKC").trim().replace(/[。.!！]$/, "").trim();
  if (/^(仍按原时间创建|按原时间创建|允许重叠|confirm original time|keep original time)$/i.test(text)) return { kind: "keep" };
  if (/^(取消本次安排|取消待确认提醒|cancel pending reminder)$/i.test(text)) return { kind: "cancel" };
  const moved = /^(?:(?:调整为|改为|改到)([01]?\d|2[0-3]):([0-5]\d)(?:开始)?|move to ([01]?\d|2[0-3]):([0-5]\d))$/i.exec(text);
  return moved ? { kind: "move", clock: `${(moved[1] ?? moved[3]).padStart(2, "0")}:${moved[2] ?? moved[4]}` } : undefined;
}

export class ScheduleConfirmation {
  private readonly reads = new Map<string, { turn: string; snapshot: string }>();
  constructor(private readonly state: ScheduleConfirmationState, private readonly zone: string,
    private readonly now: () => number, private readonly minIntervalMinutes: number) {}

  listed(turn: Turn, tasks: RuntimeSchedule[]): void {
    this.reads.set(turn.threadId, { turn: turn.id, snapshot: snapshot(tasks) });
  }

  prune(tasks: RuntimeSchedule[], threadExists: (id: string) => boolean, activeTurn: (id: string) => string | null,
    cancelled: (thread: string, proposalTurn: string) => boolean): void {
    const next = structuredClone(this.state.value);
    const removed: { event: string; fields: LogFields }[] = [];
    const ids = new Set(tasks.map((task) => task.id));
    for (const id of Object.keys(next.events)) if (!ids.has(id)) delete next.events[id];
    for (const [id, pending] of Object.entries(next.pending)) {
      const reason = !threadExists(id) ? "thread_deleted" : cancelled(id, pending.turn) ? "cancelled"
        : pending.expires <= this.now() && activeTurn(id) !== pending.turn ? "expired" : undefined;
      if (reason) {
        delete next.pending[id];
        removed.push({ event: reason === "cancelled" ? "schedule.proposal_cancelled" : "schedule.proposal_expired",
          fields: { thread_id: id, turn_id: pending.turn, reason } });
      }
    }
    for (const [id, consumed] of Object.entries(next.consumed)) {
      if (!threadExists(id) || (consumed.expires <= this.now() && activeTurn(id) !== consumed.turn)) delete next.consumed[id];
    }
    for (const [id, read] of this.reads) if (activeTurn(id) !== read.turn) this.reads.delete(id);
    if (JSON.stringify(next) !== JSON.stringify(this.state.value)) this.state.save(next);
    for (const record of removed) log.info(record.event, record.fields);
  }

  private duration(task: RuntimeSchedule): number | null | undefined {
    const cached = this.state.value.events[task.id];
    if (cached?.fingerprint === signature(task)) return cached.duration;
    return this.explicitDuration(task);
  }

  private explicitDuration(task: Pick<RuntimeSchedule, "name" | "prompt" | "schedule">): number | undefined {
    if (task.schedule.kind !== "at") return undefined;
    const window = windowDuration(task.prompt, Date.parse(task.schedule.at));
    if (window !== undefined) return window;
    // Legacy compatibility accepts only an explicit, consistent HH:MM-HH:MM range whose start matches the trigger.
    const ranges = [...`${task.name}\n${task.prompt}`.matchAll(/(?<!\d)((?:[01]\d|2[0-3]):[0-5]\d)\s*[-–—至]\s*((?:[01]\d|2[0-3]):[0-5]\d)(?!\d)/g)];
    if (!ranges.length || ranges.some((range) => range[1] !== ranges[0]![1] || range[2] !== ranges[0]![2])) return undefined;
    const [range] = ranges;
    if (!range || range[1] !== formatLocal(Date.parse(task.schedule.at), this.zone).slice(11)) return undefined;
    const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
    const duration = minutes(range[2]!) - minutes(range[1]!);
    return duration > 0 ? duration : undefined;
  }

  private spec(request: Write, before?: RuntimeSchedule) {
    if (request.schedule === undefined && before) return before.schedule;
    const input = request.schedule ?? before?.schedule;
    if (!input) return refuse("A schedule is required.");
    try { return parseSchedule(input, { now: this.now(), timeZone: this.zone, minIntervalMinutes: this.minIntervalMinutes }); }
    catch (error) {
      if (error instanceof ScheduleTimingError) throw new ScheduleError("schedule_invalid", error.message);
      throw error;
    }
  }

  private bind(request: Write, start: number, duration: number, before?: RuntimeSchedule, checkClocks = true): Write {
    const startClock = formatLocal(start, this.zone).slice(11);
    const end = formatLocal(start + duration * 60_000, this.zone);
    const endClock = end.slice(11);
    const name = request.name ?? before?.name;
    const body = (request.prompt ?? before?.prompt)?.replace(WINDOW_LINE, "");
    if (!name || !body) return refuse("An event needs a name and a self-contained prompt.");
    if (checkClocks && clocks(`${name}\n${body}`).some((clock) => clock !== startClock && clock !== endClock)) {
      return refuse(`Event duration requires ${startClock}-${endClock}. Correct contradictory clock times in name/prompt, or omit clock times; Runtime adds the canonical range.`);
    }
    const prompt = `Event window (${this.zone}): ${formatLocal(start, this.zone)}-${end}; duration ${duration} minutes.\n${body}`;
    const parsed = RuntimeScheduleOperationSchema.safeParse({ ...request, name, prompt, schedule: { kind: "at", at: isoSeconds(start) } });
    if (!parsed.success) return refuse("The canonical event name/prompt exceeds the schedule limits. Shorten it and retry.");
    const result = parsed.data;
    if (result.action !== "create" && result.action !== "update") throw new Error("Invalid event operation");
    return result;
  }

  private overlaps(tasks: RuntimeSchedule[], start: number, duration: number, exclude?: string): RuntimeSchedule[] {
    const end = start + duration * 60_000;
    return tasks.filter((task) => {
      if (!task.enabled || task.id === exclude || task.schedule.kind !== "at") return false;
      const length = this.duration(task);
      const other = Date.parse(task.schedule.at);
      return typeof length === "number" && start < other + length * 60_000 && other < end;
    });
  }

  private pending(turn: Turn, request: Write, duration: number, tasks: RuntimeSchedule[], conflicts: RuntimeSchedule[]): never {
    const next = structuredClone(this.state.value);
    next.pending[turn.threadId] = { turn: turn.id, expires: this.now() + TTL, snapshot: snapshot(tasks), request, duration };
    this.state.save(next);
    log.info("schedule.conflict_pending", { thread_id: turn.threadId, turn_id: turn.id,
      schedule_id: request.action === "update" ? request.schedule_id : undefined, conflict_count: conflicts.length });
    const description = conflicts.map((task) => {
      const start = Date.parse(task.schedule.kind === "at" ? task.schedule.at : "");
      return `${task.name}: ${formatLocal(start, this.zone)}-${formatLocal(start + this.duration(task)! * 60_000, this.zone)}`;
    }).join("; ");
    return refuse(`Schedule conflict / 日程冲突: ${description}. NOTHING was created or changed. In your final reply, not with the question tool, ask the user to reply exactly “仍按原时间创建” (allow this overlap), “调整为HH:MM开始” (move on the same date, retaining duration), or “取消本次安排”. Wait for a later user turn. Do not retry writes in this turn. English: “keep original time”, “move to HH:MM”, “cancel pending reminder”.`);
  }

  prepare(request: RuntimeScheduleOperation, event: ScheduleEvent | undefined, turn: Turn, tasks: RuntimeSchedule[]):
    { request: RuntimeScheduleOperation; duration?: number | null; confirmed?: boolean } {
    if (request.action === "list" || request.action === "get") return { request };
    if (this.state.value.consumed[turn.threadId]?.turn === turn.id) {
      return refuse("The confirmed operation has already been consumed. No additional mutations are authorized in this turn; read the saved task and report it.");
    }
    const choice = scheduleChoice(turn.input);
    const pending = this.state.value.pending[turn.threadId];
    if (pending) {
      if (pending.turn === turn.id || !choice) return refuse("A conflict is awaiting explicit user confirmation. Nothing has changed. Ask for “仍按原时间创建”, “调整为HH:MM开始”, or “取消本次安排”; ambiguous, negative or conditional text does not authorize a write.");
      if (choice.kind === "cancel") {
        const next = structuredClone(this.state.value);
        delete next.pending[turn.threadId];
        next.consumed[turn.threadId] = { turn: turn.id, expires: this.now() + TTL };
        this.state.save(next);
        log.info("schedule.proposal_cancelled", { thread_id: turn.threadId, turn_id: turn.id });
        return refuse("The pending proposal was cancelled. No schedule was created, moved or deleted.");
      }
      if (pending.snapshot !== snapshot(tasks)) {
        const next = structuredClone(this.state.value);
        delete next.pending[turn.threadId];
        this.state.save(next);
        log.info("schedule.confirmation_stale", { thread_id: turn.threadId, turn_id: turn.id });
        return refuse("Schedules changed since the proposal. This confirmation is stale; ask the user to make a fresh request.");
      }
      const frozen = pending.request;
      if ((frozen.action !== "create" && frozen.action !== "update") || request.action !== frozen.action
        || (frozen.action === "update" && (request.action !== "update" || request.schedule_id !== frozen.schedule_id))) {
        return refuse("Only the pending create/update operation on its original target can be confirmed.");
      }
      this.requireRead(turn, tasks);
      let chosen = frozen;
      if (choice.kind === "move") {
        const original = frozen.schedule;
        if (original?.kind !== "at" || !("at" in original)) throw new Error("A pending event must have an absolute one-time start");
        const oldStart = Date.parse(original.at);
        const newSpec = this.spec({ ...frozen, schedule: { kind: "at", at: `${formatLocal(oldStart, this.zone).slice(0, 10)}T${choice.clock}:00` } });
        if (newSpec.kind !== "at") throw new Error("A moved event must be one-time");
        const newStart = Date.parse(newSpec.at);
        const previous = [formatLocal(oldStart, this.zone), formatLocal(oldStart + pending.duration * 60_000, this.zone)];
        const replacement = [formatLocal(newStart, this.zone), formatLocal(newStart + pending.duration * 60_000, this.zone)];
        const replace = (text: string) => text.replace(/(?<!\d)(?:(\d{4}-\d{2}-\d{2})([ T]))?((?:[01]\d|2[0-3]):[0-5]\d)(?!\d)/g, (match, date, separator, clock) => {
          const index = previous.findIndex((value) => value.slice(11) === clock && (!date || date === value.slice(0, 10)));
          if (index < 0) return match;
          const next = replacement[index]!;
          return date ? `${next.slice(0, 10)}${separator}${next.slice(11)}` : next.slice(11);
        });
        // Moving lets the agent restate the text for the new time, since the Runtime cannot rewrite times written in words.
        // Time, duration and target still come only from the frozen proposal. Only text carried over from it, omitted or
        // resubmitted unchanged, has its old clocks moved; restated text already states the new time and is bound as it is.
        const resubmitted = request.action === "create" || request.action === "update" ? request : frozen;
        const carried = (text: string | undefined, original: string | undefined) =>
          text === undefined || text === original || text === original?.replace(WINDOW_LINE, "") ? original && replace(original) : text;
        const name = carried(resubmitted.name, frozen.name), body = carried(resubmitted.prompt, frozen.prompt);
        if (!name || !body) return refuse("The pending event is incomplete; cancel it and make a fresh request.");
        chosen = this.bind({ ...frozen, name, prompt: body }, newStart, pending.duration);
        const conflicts = this.overlaps(tasks, newStart, pending.duration, chosen.action === "update" ? chosen.schedule_id : undefined);
        if (conflicts.length) return this.pending(turn, chosen, pending.duration, tasks, conflicts);
      }
      // Persist consumption before the non-idempotent write: an interrupted operation fails closed, never repeats.
      const next = structuredClone(this.state.value);
      delete next.pending[turn.threadId];
      next.consumed[turn.threadId] = { turn: turn.id, expires: this.now() + TTL };
      this.state.save(next);
      log.info("schedule.confirmation_consumed", { thread_id: turn.threadId, turn_id: turn.id, choice: choice.kind,
        schedule_id: chosen.action === "update" ? chosen.schedule_id : undefined });
      return { request: chosen, duration: pending.duration, confirmed: true };
    }
    if (choice && choice.kind !== "move") return refuse("There is no active pending proposal. This confirmation cannot create, change or delete a task; ask for a fresh request.");
    if (request.action !== "create" && request.action !== "update") return { request };
    const before = request.action === "update" ? tasks.find((task) => task.id === request.schedule_id) : undefined;
    if (request.action === "update" && !before) throw new ScheduleError("not_found", "Schedule not found");
    const spec = this.spec(request, before);
    this.requireRead(turn, tasks);
    const enabling = request.action === "update" && request.enabled === true && before?.enabled === false;
    if (request.action === "update" && request.schedule === undefined && event === undefined && !enabling) {
      const duration = before ? this.duration(before) : undefined;
      // New text for a known event keeps its window line. The time is unchanged, so the text's clocks are not checked (it
      // may name other times, such as a preparation deadline), and neither the schedule (a past event could not be
      // resubmitted) nor overlaps an earlier confirmation allowed are checked again.
      if (typeof duration === "number" && spec.kind === "at" && (request.name !== undefined || request.prompt !== undefined)) {
        const bound = this.bind(request, Date.parse(spec.at), duration, before, false);
        if (bound.action !== "update") throw new Error("A bound update stays an update");
        const { schedule: _schedule, ...text } = bound;
        return { request: text, duration };
      }
      return { request, duration };
    }
    if (spec.kind !== "at") {
      if (event?.kind === "event") return refuse("Event interval checking supports one-time events only, not recurring schedules.");
      return { request };
    }
    const duration = event?.kind === "event" ? event.duration_minutes : event?.kind === "point" ? null : before ? this.duration(before) : undefined;
    if (before && event === undefined && duration === undefined) return { request };
    if (duration === undefined) return refuse("Declare private event metadata: add the `event` argument to this create call, event={\"kind\":\"point\"} for a point reminder, or event={\"kind\":\"event\",\"duration_minutes\":N} for an event. Do not invent occupancy for point reminders.");
    if (duration === null) {
      // A point has no window: an event's window line is dropped, and only ranges the text itself states contradict it.
      const prompt = request.prompt ?? before?.prompt ?? "";
      const body = prompt.replace(WINDOW_LINE, "");
      const explicit = this.explicitDuration({ name: request.name ?? before?.name ?? "", prompt: body, schedule: spec });
      if (explicit !== undefined) return refuse("A point reminder contradicts its explicit event range. Use event:{kind:\"event\",duration_minutes:N} with a JSON number, not a string; do not downgrade an event to point after validation errors.");
      return { request: body === prompt || !body.trim() ? request : { ...request, prompt: body }, duration };
    }
    const start = Date.parse(spec.at);
    const normalized = this.bind(request, start, duration, before);
    const conflicts = this.overlaps(tasks, start, duration, before?.id);
    if (conflicts.length) return this.pending(turn, normalized, duration, tasks, conflicts);
    return { request: normalized, duration };
  }

  private requireRead(turn: Turn, tasks: RuntimeSchedule[]): void {
    const read = this.reads.get(turn.threadId);
    if (read?.turn !== turn.id || read.snapshot !== snapshot(tasks)) {
      return refuse("Call action=list again in THIS user turn before creating/updating. A previous turn's list, or a stale snapshot, cannot authorize this write.");
    }
  }

  written(task: RuntimeSchedule, duration: number | null | undefined, turn: Turn, tasks: RuntimeSchedule[]): void {
    const next = structuredClone(this.state.value);
    if (duration === undefined) delete next.events[task.id];
    else next.events[task.id] = { fingerprint: signature(task), duration };
    this.state.save(next);
    this.listed(turn, tasks);
  }
}
