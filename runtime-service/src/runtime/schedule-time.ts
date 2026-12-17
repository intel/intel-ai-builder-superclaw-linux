// SPDX-License-Identifier: Apache-2.0
// Schedule timing, with no storage and no clock of its own: what a schedule means and when it fires next.
// Every planned time is a whole minute, as epoch milliseconds in UTC; `TZ` only decides how a cron expression
// and a local `at` are read. Cron is evaluated by croner, daylight-saving changes included.
import { Cron } from "croner";
import { RuntimeScheduleInputSchema, SCHEDULE_MAX_MINUTES, type RuntimeScheduleInput, type RuntimeScheduleSpec } from "@superclaw/contracts";

const MINUTE = 60_000;
/** A planned time found later than this after it is skipped as `timer_delayed`. */
export const LATE_TOLERANCE_MS = 2 * MINUTE;
/**
 * Upper bound on the planned times counted when many in a row were missed; a longer gap is counted as this many.
 * Each cron step is a synchronous croner call of over 100 µs, so the bound keeps a long outage from blocking the event loop.
 */
const MISSED_COUNT_CAP = 100;
/** The next runs of a cron expression compared for its shortest gap. */
const CRON_GAP_SAMPLE = 51;

/** The timing of a schedule is invalid; the message names why, and never echoes the rejected value. */
export type ScheduleTimeReason = "positive_minutes" | "horizon" | "future" | "calendar" | "dst_gap" | "interval" | "frequency" | "never";
export type ScheduleTimeIssue = { reason: ScheduleTimeReason; minimumMinutes: number };

export class ScheduleTimingError extends Error {
  constructor(message: string, readonly reason: ScheduleTimeReason | null = null) { super(message); }
}

export const floorMinute = (ms: number): number => Math.floor(ms / MINUTE) * MINUTE;
const ceilMinute = (ms: number): number => Math.ceil(ms / MINUTE) * MINUTE;

/** An instant as `2026-11-03T01:00:00Z`, with no fraction when it is a whole second. */
export function isoSeconds(ms: number): string { return new Date(ms).toISOString().replace(".000Z", "Z"); }

/** `TZ` must be an IANA zone name; throws with a message for the startup log otherwise. */
export function assertTimeZone(name: string): void {
  // A numeric offset is a valid zone to Intl but not an IANA name: it has no daylight-saving rules to apply.
  if (/^[+-]\d{2}(?::?\d{2})?$/.test(name)) throw new Error("TZ must be an IANA time zone name such as Asia/Shanghai");
  try { new Intl.DateTimeFormat("en-US", { timeZone: name }); }
  catch { throw new Error("TZ must be an IANA time zone name such as Asia/Shanghai"); }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, timeZone: string): Record<"year" | "month" | "day" | "hour" | "minute" | "second", number> {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(timeZone, format);
  }
  const out: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(ms))) if (part.type !== "literal") out[part.type] = Number(part.value);
  return out as ReturnType<typeof parts>;
}

/** The zone's offset from UTC at an instant, in milliseconds. */
function offsetAt(ms: number, timeZone: string): number {
  const p = parts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

const two = (value: number): string => String(value).padStart(2, "0");
/** `2026-11-03 09:00`: the minute as a person in the zone reads it. */
export function formatLocal(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}

/**
 * The instant a wall-clock time has in the zone. A time that does not exist (skipped by a daylight-saving change)
 * is null; one that happens twice (the clock set back) is the earlier.
 */
function localToInstant(wall: number, timeZone: string): number | null {
  const offsets = new Set([offsetAt(wall - 24 * 3_600_000, timeZone), offsetAt(wall + 24 * 3_600_000, timeZone)]);
  const valid = [...offsets].map((offset) => wall - offset).filter((instant) => offsetAt(instant, timeZone) === wall - instant);
  return valid.length === 0 ? null : Math.min(...valid);
}

const AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

/** The minute an `at` string names; seconds are dropped. A string without an offset is read in the zone. */
function parseAt(text: string, timeZone: string): number {
  const match = AT_PATTERN.exec(text);
  if (!match) throw new ScheduleTimingError("at is not a date and time");
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const date = new Date(wall);
  if (month < 1 || month > 12 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new ScheduleTimingError("at is not a valid date and time", "calendar");
  }
  const zone = match[7];
  if (zone === "Z") return wall;
  if (zone) {
    const sign = zone.startsWith("-") ? -1 : 1;
    return wall - sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * MINUTE;
  }
  const instant = localToInstant(wall, timeZone);
  if (instant === null) throw new ScheduleTimingError("at is a local time that does not exist in the time zone (skipped by a daylight-saving change)", "dst_gap");
  return instant;
}

const FIELD_NAMES = [/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/i, /^(?:sun|mon|tue|wed|thu|fri|sat)$/i];
/** Five fields of numbers, `*`, ranges, lists and steps, and month and weekday names; nothing croner adds on top. */
function checkCronSyntax(expr: string): void {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new ScheduleTimingError("cron must have exactly five fields: minute hour day-of-month month day-of-week");
  for (const [index, field] of fields.entries()) {
    for (const token of field.split(/[,/\-]/)) {
      const named = (index === 3 && FIELD_NAMES[0]!.test(token)) || (index === 4 && FIELD_NAMES[1]!.test(token));
      if (!(token === "*" || /^\d+$/.test(token) || named)) throw new ScheduleTimingError("cron supports only numbers, *, ranges, lists, steps and month and weekday names");
    }
  }
}

const crons = new Map<string, Cron>();
/** Day-of-month and day-of-week both given match when either does, as in Linux cron. */
function cron(expr: string, timeZone: string): Cron {
  const key = `${timeZone}\u0000${expr}`;
  let value = crons.get(key);
  if (!value) {
    try { value = new Cron(expr.trim(), { timezone: timeZone, legacyMode: true }); }
    catch { throw new ScheduleTimingError("cron expression is not valid"); }
    if (crons.size > 256) crons.clear();
    crons.set(key, value);
  }
  return value;
}

export type TimingContext = { now: number; timeZone: string; minIntervalMinutes: number };

/** A request's schedule as stored, or a `ScheduleTimingError` saying why it cannot be. */
export function parseSchedule(input: RuntimeScheduleInput, context: TimingContext): RuntimeScheduleSpec {
  const { now, timeZone, minIntervalMinutes } = context;
  if (input.kind === "at") {
    const at = "in_minutes" in input ? ceilMinute(now + input.in_minutes * MINUTE) : parseAt(input.at, timeZone);
    if (at <= now) throw new ScheduleTimingError("at must be later than now", "future");
    if (at > ceilMinute(now) + SCHEDULE_MAX_MINUTES * MINUTE) throw new ScheduleTimingError("at must be within 366 days", "horizon");
    return { kind: "at", at: isoSeconds(at) };
  }
  if (input.kind === "every") {
    if (input.minutes < minIntervalMinutes) throw new ScheduleTimingError(`every must be at least ${minIntervalMinutes} minutes`, "interval");
    if (input.minutes > SCHEDULE_MAX_MINUTES) throw new ScheduleTimingError("every must be at most 366 days", "horizon");
    return { kind: "every", minutes: input.minutes };
  }
  checkCronSyntax(input.expr);
  const expr = input.expr.trim().split(/\s+/).join(" ");
  const runs = cron(expr, timeZone).nextRuns(CRON_GAP_SAMPLE, new Date(now));
  if (runs.length === 0) throw new ScheduleTimingError("cron expression never fires", "never");
  for (let i = 1; i < runs.length; i++) {
    if (runs[i]!.getTime() - runs[i - 1]!.getTime() < minIntervalMinutes * MINUTE) {
      throw new ScheduleTimingError(`cron must not fire more often than every ${minIntervalMinutes} minutes`, "frequency");
    }
  }
  return { kind: "cron", expr };
}

/**
 * Reasons that may reflect the value the user asked for (a zero or negative delay, too short an interval or frequency, too
 * far ahead), so the agent must not substitute another. The others usually mean the agent calculated an absolute time or
 * cron expression wrongly, and it may correct them in the same turn.
 */
const INPUT_TIME_REASONS = ["positive_minutes", "interval", "frequency", "horizon"] as const satisfies readonly ScheduleTimeReason[];
export type InputTimeIssue = { reason: (typeof INPUT_TIME_REASONS)[number]; minimumMinutes: number };
export const isInputTimeIssue = (issue: ScheduleTimeIssue): issue is InputTimeIssue =>
  (INPUT_TIME_REASONS as readonly ScheduleTimeReason[]).includes(issue.reason);

/** Only rejected temporal values require a new user time; malformed tool arguments may be repaired. */
export function scheduleTimeIssue(input: unknown, context: TimingContext): ScheduleTimeIssue | null {
  if (input !== null && typeof input === "object" && "kind" in input) {
    const delay = input.kind === "at" && "in_minutes" in input ? input.in_minutes
      : input.kind === "every" && "minutes" in input ? input.minutes : undefined;
    if (typeof delay === "number" && (!Number.isInteger(delay) || delay < 1 || delay > SCHEDULE_MAX_MINUTES)) {
      return { reason: delay > SCHEDULE_MAX_MINUTES ? "horizon" : "positive_minutes", minimumMinutes: context.minIntervalMinutes };
    }
  }
  const parsed = RuntimeScheduleInputSchema.safeParse(input);
  if (!parsed.success) return null;
  try { parseSchedule(parsed.data, context); }
  catch (error) {
    if (error instanceof ScheduleTimingError) return error.reason ? { reason: error.reason, minimumMinutes: context.minIntervalMinutes } : null;
    throw error;
  }
  return null;
}

export function sameSchedule(a: RuntimeScheduleSpec, b: RuntimeScheduleSpec): boolean {
  return a.kind === b.kind && (a.kind === "at" ? a.at === (b as typeof a).at : a.kind === "every" ? a.minutes === (b as typeof a).minutes
    : a.expr === (b as typeof a).expr);
}

/**
 * The first planned time after `after`, or null for a one-time schedule already past. An `every` schedule keeps its
 * planned times at the anchor plus whole intervals, whatever happens between, so a restart or an enable never shifts them.
 */
export function nextPlanned(spec: RuntimeScheduleSpec, anchor: number, after: number, timeZone: string): number | null {
  if (spec.kind === "at") {
    const at = Date.parse(spec.at);
    return at > after ? at : null;
  }
  if (spec.kind === "every") {
    const step = spec.minutes * MINUTE;
    return anchor + Math.max(1, Math.floor((after - anchor) / step) + 1) * step;
  }
  const next = cron(spec.expr, timeZone).nextRun(new Date(after));
  return next === null ? null : next.getTime();
}

export type DueOutcome = {
  /** Planned times found too late to run: the first of them, and how many. Null when none. */
  late: { first: number; count: number } | null;
  /** A planned time reached within the tolerance, which runs; null when none. */
  onTime: number | null;
  /** The first planned time after `now`, null for a one-time schedule. */
  next: number | null;
};

/**
 * What a schedule whose planned time `due` has passed does at `now`. Planned times more than `tolerance` ago are late and
 * count as one skipped run, counted up to `MISSED_COUNT_CAP`; the latest planned time within the tolerance runs, and
 * earlier ones within it are late too.
 */
export function classifyDue(spec: RuntimeScheduleSpec, anchor: number, due: number, now: number, tolerance: number, timeZone: string): DueOutcome {
  if (spec.kind === "at") {
    return due > now ? { late: null, onTime: null, next: due }
      : now - due > tolerance ? { late: { first: due, count: 1 }, onTime: null, next: null } : { late: null, onTime: due, next: null };
  }
  const next = nextPlanned(spec, anchor, now, timeZone);
  // The latest planned time within the tolerance runs; the tolerance spans at most a few planned times.
  let onTime: number | null = null;
  if (tolerance >= 0) {
    const from = now - tolerance;
    for (let t = due >= from ? due : nextPlanned(spec, anchor, from - 1, timeZone); t !== null && t <= now; t = nextPlanned(spec, anchor, t, timeZone)) onTime = t;
  }
  // Every planned time from `due` up to the one that runs, or up to now, is late.
  const end = onTime ?? now + 1;
  let count = 0;
  if (spec.kind === "every") count = Math.min(MISSED_COUNT_CAP, Math.ceil((end - due) / (spec.minutes * MINUTE)));
  else {
    let t: number | null = due;
    while (t !== null && t < end) { count++; if (count === MISSED_COUNT_CAP) break; t = nextPlanned(spec, anchor, t, timeZone); }
  }
  return { late: count > 0 ? { first: due, count } : null, onTime, next };
}
