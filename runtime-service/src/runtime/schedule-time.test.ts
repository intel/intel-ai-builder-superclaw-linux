// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import {
  assertTimeZone, classifyDue, formatLocal, isoSeconds, scheduleTimeIssue, LATE_TOLERANCE_MS, nextPlanned, parseSchedule, sameSchedule, ScheduleTimingError,
} from "./schedule-time";

const at = (text: string): number => Date.parse(text);
const parse = (input: Parameters<typeof parseSchedule>[0], now: string, timeZone = "Asia/Shanghai") =>
  parseSchedule(input, { now: at(now), timeZone, minIntervalMinutes: 5 });
const MINUTE = 60_000;

test("invalid temporal values are distinct from correctable schedule argument shapes", () => {
  const context = { now: at("2026-11-03T00:00:00Z"), timeZone: "Asia/Shanghai", minIntervalMinutes: 5 };
  for (const input of [
    { kind: "at", in_minutes: 0 }, { kind: "at", in_minutes: -9 }, { kind: "at", in_minutes: 1.5 },
    { kind: "at", in_minutes: 527041 }, { kind: "every", minutes: 3 },
    { kind: "at", at: "2001-01-01T00:00:00" }, { kind: "at", at: "2026-02-30T09:00:00" },
    { kind: "cron", expr: "* * * * *" },
  ]) expect(scheduleTimeIssue(input, context), JSON.stringify(input)).not.toBeNull();
  for (const input of [
    null, {}, { kind: "at" }, { kind: "at", in_minutes: "15" }, { kind: "at", in_minutes: 15 },
    { kind: "at", at: "tomorrow" }, { kind: "cron", expr: "@daily" },
    { kind: "cron", expr: "0 9 * * *" },
  ]) expect(scheduleTimeIssue(input, context), JSON.stringify(input)).toBeNull();
});

test("rejection classification retains the actual time constraint without parsing message text", () => {
  const context = { now: at("2026-03-01T00:00:00Z"), timeZone: "America/New_York", minIntervalMinutes: 7 };
  for (const [input, reason] of [
    [{ kind: "at", in_minutes: 0 }, "positive_minutes"],
    [{ kind: "at", in_minutes: 527041 }, "horizon"],
    [{ kind: "every", minutes: 3 }, "interval"],
    [{ kind: "every", minutes: 527041 }, "horizon"],
    [{ kind: "at", at: "2020-01-01T10:00:00" }, "future"],
    [{ kind: "at", at: "2026-02-30T10:00:00" }, "calendar"],
    [{ kind: "at", at: "2026-03-08T02:30:00" }, "dst_gap"],
    [{ kind: "cron", expr: "* * * * *" }, "frequency"],
    [{ kind: "cron", expr: "0 9 31 2 *" }, "never"],
  ] as const) {
    expect(scheduleTimeIssue(input, context)).toEqual({ reason, minimumMinutes: 7 });
  }
});

test("TZ must be an IANA zone name", () => {
  for (const name of ["Asia/Shanghai", "UTC", "America/New_York"]) expect(() => assertTimeZone(name)).not.toThrow();
  for (const name of ["CST-8", "+08:00", "Mars/Base", ""]) expect(() => assertTimeZone(name)).toThrow("IANA");
});

test("a relative at rounds up to the next whole minute and a local at drops its seconds", () => {
  expect(parse({ kind: "at", in_minutes: 60 }, "2026-11-03T01:00:20Z")).toEqual({ kind: "at", at: "2026-11-03T02:01:00Z" });
  expect(parse({ kind: "at", in_minutes: 60 }, "2026-11-03T01:00:00Z")).toEqual({ kind: "at", at: "2026-11-03T02:00:00Z" });
  expect(parse({ kind: "at", at: "2026-11-03T09:00:30" }, "2026-11-03T00:00:00Z")).toEqual({ kind: "at", at: "2026-11-03T01:00:00Z" });
  expect(parse({ kind: "at", at: "2026-11-03T09:00:00+09:00" }, "2026-11-02T00:00:00Z")).toEqual({ kind: "at", at: "2026-11-03T00:00:00Z" });
  expect(parse({ kind: "at", at: "2026-11-03T09:00:00Z" }, "2026-11-03T00:00:00Z", "America/New_York")).toEqual({ kind: "at", at: "2026-11-03T09:00:00Z" });
});

test("an at must be later than now and within 366 days, and a real calendar time", () => {
  const now = "2026-11-03T01:00:00Z";
  expect(() => parse({ kind: "at", at: "2026-11-03T09:00:00" }, now)).toThrow(ScheduleTimingError); // 01:00Z is now: not later
  expect(() => parse({ kind: "at", at: "2026-11-03T08:59:00" }, now)).toThrow("later than now");
  expect(parse({ kind: "at", in_minutes: 527_040 }, now)).toEqual({ kind: "at", at: "2027-11-04T01:00:00Z" });
  expect(() => parse({ kind: "at", at: "2027-11-05T09:00:00" }, now)).toThrow("366 days");
  expect(() => parse({ kind: "at", at: "2026-02-30T09:00:00" }, now)).toThrow("valid date");
  expect(() => parse({ kind: "at", at: "2026-13-01T09:00:00" }, now)).toThrow("valid date");
});

test("a local at skipped by daylight saving is refused and one that happens twice is the earlier", () => {
  const now = "2026-01-01T00:00:00Z";
  expect(() => parse({ kind: "at", at: "2026-03-08T02:30:00" }, now, "America/New_York")).toThrow("does not exist");
  expect(parse({ kind: "at", at: "2026-03-08T03:30:00" }, now, "America/New_York")).toEqual({ kind: "at", at: "2026-03-08T07:30:00Z" });
  // 01:30 on 1 November 2026 is both EDT (05:30Z) and EST (06:30Z).
  expect(parse({ kind: "at", at: "2026-11-01T01:30:00" }, now, "America/New_York")).toEqual({ kind: "at", at: "2026-11-01T05:30:00Z" });
});

test("every is bounded between the minimum interval and 366 days", () => {
  const now = "2026-11-03T01:00:00Z";
  expect(parse({ kind: "every", minutes: 5 }, now)).toEqual({ kind: "every", minutes: 5 });
  expect(() => parse({ kind: "every", minutes: 4 }, now)).toThrow("at least 5");
  expect(() => parse({ kind: "every", minutes: 527_041 }, now)).toThrow("366 days");
});

test("cron takes five plain fields and fires at most every five minutes", () => {
  const now = "2026-11-03T01:00:00Z";
  expect(parse({ kind: "cron", expr: " 0  9 * *  MON-FRI " }, now)).toEqual({ kind: "cron", expr: "0 9 * * MON-FRI" });
  for (const expr of ["* * * * * *", "0 0 9 * * *", "@daily", "0 0 L * *", "0 0 15W * *", "0 0 * * 5#2", "0 0 ? * *", "nonsense", "0 9 * *"]) {
    expect(() => parse({ kind: "cron", expr }, now), expr).toThrow(ScheduleTimingError);
  }
  expect(() => parse({ kind: "cron", expr: "*/4 * * * *" }, now)).toThrow("every 5 minutes");
  expect(() => parse({ kind: "cron", expr: "0-4 9 * * *" }, now)).toThrow("every 5 minutes");
  expect(() => parse({ kind: "cron", expr: "0 0 30 2 *" }, now)).toThrow("never fires");
});

test("a cron's day-of-month and day-of-week match when either does, in the instance's time zone", () => {
  const spec = { kind: "cron", expr: "0 9 15 * 5" } as const;
  const shanghai = (after: string) => isoSeconds(nextPlanned(spec, 0, at(after), "Asia/Shanghai")!);
  // 2026-11-03 is a Tuesday: the next Friday is the 6th, then the 13th, then the 15th (a Sunday).
  expect(shanghai("2026-11-03T00:00:00Z")).toBe("2026-11-06T01:00:00Z");
  expect(shanghai("2026-11-06T01:00:00Z")).toBe("2026-11-13T01:00:00Z");
  expect(shanghai("2026-11-13T01:00:00Z")).toBe("2026-11-15T01:00:00Z");
  expect(isoSeconds(nextPlanned({ kind: "cron", expr: "0 9 * * *" }, 0, at("2026-11-03T00:00:00Z"), "America/New_York")!)).toBe("2026-11-03T14:00:00Z");
});

test("every keeps its planned times at the anchor plus whole intervals", () => {
  const anchor = at("2026-11-03T01:00:00Z");
  const spec = { kind: "every", minutes: 60 } as const;
  const next = (after: string) => isoSeconds(nextPlanned(spec, anchor, at(after), "UTC")!);
  expect(next("2026-11-03T01:00:00Z")).toBe("2026-11-03T02:00:00Z");
  expect(next("2026-11-03T01:59:59Z")).toBe("2026-11-03T02:00:00Z");
  expect(next("2026-11-03T02:00:00Z")).toBe("2026-11-03T03:00:00Z");
  expect(next("2026-11-09T05:30:00Z")).toBe("2026-11-09T06:00:00Z");
  expect(next("2026-11-02T00:00:00Z")).toBe("2026-11-03T02:00:00Z"); // the clock was set back
});

test("a one-time schedule has one planned time and none once it is past", () => {
  const spec = { kind: "at", at: "2026-11-03T01:00:00Z" } as const;
  expect(nextPlanned(spec, 0, at("2026-11-03T00:59:00Z"), "UTC")).toBe(at("2026-11-03T01:00:00Z"));
  expect(nextPlanned(spec, 0, at("2026-11-03T01:00:00Z"), "UTC")).toBeNull();
  expect(sameSchedule(spec, { kind: "at", at: "2026-11-03T01:00:00Z" })).toBe(true);
  expect(sameSchedule(spec, { kind: "every", minutes: 60 })).toBe(false);
});

test("planned times found late are merged into one skip and one within two minutes still runs", () => {
  const spec = { kind: "every", minutes: 5 } as const;
  const anchor = at("2026-11-03T00:00:00Z");
  const due = at("2026-11-03T01:00:00Z");
  const run = (now: string, tolerance = LATE_TOLERANCE_MS) => classifyDue(spec, anchor, due, at(now), tolerance, "UTC");
  expect(run("2026-11-03T01:01:00Z")).toEqual({ late: null, onTime: due, next: due + 5 * MINUTE });
  expect(run("2026-11-03T01:03:00Z")).toEqual({ late: { first: due, count: 1 }, onTime: null, next: due + 5 * MINUTE });
  expect(run("2026-11-03T01:11:00Z")).toEqual({ late: { first: due, count: 2 }, onTime: due + 10 * MINUTE, next: due + 15 * MINUTE });
  // After a restart nothing is within tolerance: every missed time is counted.
  expect(run("2026-11-03T01:10:00Z", -1)).toEqual({ late: { first: due, count: 3 }, onTime: null, next: due + 15 * MINUTE });
  const cron = classifyDue({ kind: "cron", expr: "*/10 * * * *" }, anchor, due, at("2026-11-03T01:35:00Z"), -1, "UTC");
  expect(cron).toEqual({ late: { first: due, count: 4 }, onTime: null, next: at("2026-11-03T01:40:00Z") });
  const once = { kind: "at", at: isoSeconds(due) } as const;
  expect(classifyDue(once, 0, due, due + 10 * MINUTE, LATE_TOLERANCE_MS, "UTC")).toEqual({ late: { first: due, count: 1 }, onTime: null, next: null });
  expect(classifyDue(once, 0, due, due + MINUTE, LATE_TOLERANCE_MS, "UTC")).toEqual({ late: null, onTime: due, next: null });
});

test("a long run of missed planned times is counted only up to the cap, and the one within two minutes still runs", () => {
  const anchor = at("2026-10-01T00:00:00Z");
  const due = at("2026-10-04T00:00:00Z");
  const now = at("2026-11-03T01:01:00Z");
  const cron = classifyDue({ kind: "cron", expr: "*/5 * * * *" }, anchor, due, now, LATE_TOLERANCE_MS, "Asia/Shanghai");
  expect(cron).toEqual({ late: { first: due, count: 100 }, onTime: at("2026-11-03T01:00:00Z"), next: at("2026-11-03T01:05:00Z") });
  const every = classifyDue({ kind: "every", minutes: 5 }, anchor, due, now, -1, "UTC");
  expect(every).toEqual({ late: { first: due, count: 100 }, onTime: null, next: at("2026-11-03T01:05:00Z") });
});

test("local time is written as the minute the zone's clock shows", () => {
  expect(formatLocal(at("2026-11-03T01:00:00Z"), "Asia/Shanghai")).toBe("2026-11-03 09:00");
  expect(formatLocal(at("2026-11-03T05:00:00Z"), "America/New_York")).toBe("2026-11-03 00:00");
  expect(formatLocal(at("2026-11-02T16:00:00Z"), "Asia/Shanghai")).toBe("2026-11-03 00:00");
});
