// SPDX-License-Identifier: Apache-2.0
// The `pro` tool file itself, calling the Adapter's callback channel: the environment variable names and the request
// shape are the agreement between the two, and this is the one test that fails if either side changes it.
import { afterEach, expect, test } from "bun:test";
import { tool, type ToolContext } from "@opencode-ai/plugin";
import { RuntimeScheduleOperationSchema, RuntimeScheduleOperationResultSchema, type RuntimeScheduleCaller, type RuntimeScheduleOperation } from "@superclaw/contracts";
import schedule from "../../../../agent-assets/agent-config/pro/tools/sc_schedule";
import type { ThreadHandle } from "../types";
import type { RuntimeScheduleEvent as ScheduleEvent } from "@superclaw/contracts";
import { CALLBACK_TOKEN_ENV, CALLBACK_URL_ENV, AgentCallbackChannel } from "./callback";

const context = (sessionID: string): ToolContext => ({ sessionID } as ToolContext);
const channels: AgentCallbackChannel[] = [];
const saved = { url: process.env[CALLBACK_URL_ENV], token: process.env[CALLBACK_TOKEN_ENV] };
afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
  for (const [name, value] of [[CALLBACK_URL_ENV, saved.url], [CALLBACK_TOKEN_ENV, saved.token]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

/** A channel whose Runtime side answers like the real one, and the environment the Adapter would give the tool. */
function connect(answer: (request: RuntimeScheduleOperation) => unknown = () => ({ status: "ok", response: { action: "list", now: "2026-11-03 09:00", timezone: "UTC", items: [] } })) {
  const channel = new AgentCallbackChannel();
  channels.push(channel);
  const calls: { caller: RuntimeScheduleCaller; request: RuntimeScheduleOperation; event?: ScheduleEvent }[] = [];
  channel.attach({
    resolve: async (session) => ({ thread: `thread-of-${session}` as ThreadHandle, delegated: session.startsWith("child") }),
    snapshot: () => null,
    schedules: async (caller, rawRequest, event) => {
      const request = RuntimeScheduleOperationSchema.safeParse(rawRequest);
      if (!request.success) return { status: "rejected", code: "invalid_request", message: "Invalid request" };
      calls.push({ caller, request: request.data, event });
      return RuntimeScheduleOperationResultSchema.parse(answer(request.data));
    },
  });
  process.env[CALLBACK_URL_ENV] = channel.listen();
  process.env[CALLBACK_TOKEN_ENV] = channel.token;
  return { channel, calls };
}

test("the tool's arguments describe every action, and each call reaches the Runtime as the contract's request with the caller named", async () => {
  const { calls } = connect();
  const shape = tool.schema.object(schedule.args);
  const inputs: RuntimeScheduleOperation[] = [
    { action: "list" },
    { action: "create", name: "Break", prompt: "Remind me to rest", schedule: { kind: "at", in_minutes: 60 } },
    { action: "create", name: "Daily", prompt: "Summarise", schedule: { kind: "cron", expr: "0 9 * * 1-5" } },
    { action: "create", name: "Poll", prompt: "Check", schedule: { kind: "every", minutes: 30 } },
    { action: "create", name: "Once", prompt: "Do", schedule: { kind: "at", at: "2026-11-03T09:00:00" } },
    { action: "get", schedule_id: "11111111-1111-4111-8111-111111111111" },
    { action: "update", schedule_id: "11111111-1111-4111-8111-111111111111", name: "New", enabled: false },
    { action: "delete", schedule_id: "11111111-1111-4111-8111-111111111111" },
    { action: "run", schedule_id: "11111111-1111-4111-8111-111111111111" },
  ];
  for (const input of inputs) {
    const output = await schedule.execute(shape.parse(input), context("ses_main"));
    expect(JSON.parse(typeof output === "string" ? output : output.output)).toMatchObject({ action: "list" });
  }
  expect(calls.map((call) => call.request)).toEqual(inputs);
  expect(new Set(calls.map((call) => JSON.stringify(call.caller)))).toEqual(new Set([JSON.stringify({ thread: "thread-of-ses_main", delegated: false })]));
  await schedule.execute({ action: "list" }, context("child_1"));
  expect(calls.at(-1)!.caller).toEqual({ thread: "thread-of-child_1", delegated: true });
});

test("a refusal of the Runtime becomes an error the agent reads, with its code", async () => {
  connect(() => ({ status: "rejected", code: "schedule_invalid", message: "every must be at least 5 minutes" }));
  await expect(schedule.execute({ action: "create", name: "n", prompt: "p", schedule: { kind: "every", minutes: 1 } }, context("ses_main")))
    .rejects.toThrow("schedule_invalid: every must be at least 5 minutes");
});

test("a channel that cannot answer, or is not given to the process, is an error and not a silent success", async () => {
  const { channel } = connect();
  channel.close();
  await expect(schedule.execute({ action: "list" }, context("ses_main"))).rejects.toThrow("could not be reached");
  process.env[CALLBACK_TOKEN_ENV] = "wrong-token";
  const { channel: live } = connect();
  process.env[CALLBACK_TOKEN_ENV] = "wrong-token";
  expect(live.token).not.toBe("wrong-token");
  await expect(schedule.execute({ action: "list" }, context("ses_main"))).rejects.toThrow("unauthorized");
  delete process.env[CALLBACK_URL_ENV];
  await expect(schedule.execute({ action: "list" }, context("ses_main"))).rejects.toThrow("not available");
});

test("the description carries the rules an agent must follow, whichever agent it is", () => {
  const text = schedule.description;
  for (const rule of ["action=list first", "in_minutes", "next_run_local", "self-contained", "[SILENT]", "cannot choose the model"]) expect(text).toContain(rule);
  // A scheduled run sees the short-term memory notes, so it is not said to start with no memory.
  expect(text).toContain("cannot see this conversation, only the short-term memory notes");
  expect(text).not.toContain("no memory of this conversation");
});

test("event conflict guidance checks known ranges and waits before writing, without prohibiting authorized overlaps", () => {
  expect(schedule.description).toMatch(/THIS turn.*including confirmations/i);
  expect(schedule.description).toMatch(/submit create\/update.*freezes conflicts WITHOUT writing/i);
  expect(schedule.description).toMatch(/exact replies in a later user turn/i);
  expect(schedule.description).toMatch(/retry the pending action, restating name\/prompt for the new time if it moves/i);
});

test("private event metadata travels through the tool without entering the public request", async () => {
  const { calls } = connect();
  await schedule.execute({ ...{ action: "create", name: "Call", prompt: "Join call", schedule: { kind: "at", in_minutes: 60 } },
    event: { kind: "event", duration_minutes: 45 } }, context("ses_main"));
  expect(calls[0]?.event).toEqual({ kind: "event", duration_minutes: 45 });
  expect(calls[0]?.request).not.toHaveProperty("event");
});

test("HH:MM:SS clock times in name and prompt reach the Runtime as HH:MM, leaving the schedule unchanged", async () => {
  const { calls } = connect();
  await schedule.execute({ action: "create", name: "会议 15:00:00–16:00:00",
    prompt: "提醒用户 15:00:00-16:00:00 开会，下午3点准时", schedule: { kind: "at", at: "2026-11-25T15:00:00" },
    event: { kind: "event", duration_minutes: 60 } }, context("ses_main"));
  expect(calls[0]?.request).toEqual({ action: "create", name: "会议 15:00–16:00",
    prompt: "提醒用户 15:00-16:00 开会，下午3点准时", schedule: { kind: "at", at: "2026-11-25T15:00:00" } });
});

test("a notice of the Runtime on an update reaches the agent in the tool's output", async () => {
  const schedule_ = { id: "11111111-1111-4111-8111-111111111111", name: "n", prompt: "p", schedule: { kind: "at", at: "2026-11-03T16:00:00Z" },
    model: "auto", enabled: true, disabled_reason: null, disabled_at: null, next_run_at: "2026-11-03T16:00:00Z", consecutive_failures: 0,
    last_run: null, source: "agent", source_thread_id: null, thread_id: "22222222-2222-4222-8222-222222222222",
    created_at: "2026-11-03T09:00:00Z", updated_at: "2026-11-03T09:00:00Z" };
  connect(() => ({ status: "ok", response: { action: "update", now: "2026-11-03 09:00", timezone: "UTC", schedule: schedule_,
    next_run_local: "2026-11-03 16:00", notice: "name and prompt were kept" } }));
  const output = await schedule.execute({ action: "update", schedule_id: schedule_.id, schedule: { kind: "at", at: "2026-11-03T16:00:00" } },
    context("ses_main"));
  expect(JSON.parse(typeof output === "string" ? output : output.output)).toMatchObject({ notice: "name and prompt were kept" });
});

test("the tool metadata schema agrees with Runtime point/event validation", () => {
  for (const metadata of [{ kind: "point" }, { kind: "event", duration_minutes: 45 }]) {
    expect(schedule.args.event.safeParse(metadata).success).toBe(true);
  }
  for (const metadata of [{ kind: "event" }, { kind: "point", duration_minutes: 45 },
    { kind: "event", duration_minutes: 0 }, { kind: "event", duration_minutes: 1441 },
    { kind: "event", duration_minutes: 1.5 }, { kind: "event", duration_minutes: 45, at: "2026-11-03T09:00:00" }]) {
    expect(schedule.args.event.safeParse(metadata).success).toBe(false);
  }
});

test("event guidance preserves duration without inventing occupancy for point reminders", () => {
  expect(schedule.description).toMatch(/preserve full event duration on edits/i);
  expect(schedule.description).toMatch(/when changing the time, also pass name\/prompt with the new time or without times/i);
  expect(schedule.description).toMatch(/point for reminders without an explicit duration; never invent occupancy/i);
});
