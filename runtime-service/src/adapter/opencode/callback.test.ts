// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { RuntimeScheduleOperationSchema, type RuntimeMemoryOperation, type RuntimeMemoryOperationResult,
  type RuntimeScheduleCaller, type RuntimeScheduleOperation, type RuntimeScheduleOperationResult } from "@superclaw/contracts";
import type { ThreadHandle } from "../types";
import type { RuntimeScheduleEvent as ScheduleEvent } from "@superclaw/contracts";
import { setLogSink } from "../../log";
import { AgentCallbackChannel, type AgentCallbackTarget } from "./callback";

const channels: AgentCallbackChannel[] = [];
const restores: (() => void)[] = [];
afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
  for (const restore of restores.splice(0)) restore();
});

const routeOf = (line: string): string | undefined => /route=(\S+)/.exec(line)?.[1];
const reasonOf = (line: string): string | undefined => /reason=(\w+)/.exec(line)?.[1];

/** The log lines of the test that mention one of `events`. */
function logged(...events: string[]): string[] {
  const lines: string[] = [];
  const previous = setLogSink((line) => { if (events.some((event) => line.includes(event))) lines.push(line); });
  restores.push(() => setLogSink(previous));
  return lines;
}

const scheduleAnswer: RuntimeScheduleOperationResult = { status: "ok", response: { action: "list", now: "2026-11-03 09:00", timezone: "Asia/Shanghai", items: [] } };
const memoryAnswer: RuntimeMemoryOperationResult = { status: "ok", response: { action: "add", note_id: "12", undelivered: 0 } };
function open(members: { schedules?: boolean; memory?: boolean } = { schedules: true, memory: true }) {
  const channel = new AgentCallbackChannel();
  channels.push(channel);
  const url = channel.listen();
  const schedules: { caller: RuntimeScheduleCaller; request: RuntimeScheduleOperation; event?: ScheduleEvent }[] = [];
  const notes: { caller: RuntimeScheduleCaller; request: RuntimeMemoryOperation }[] = [];
  const snapshots: string[] = [];
  const target: AgentCallbackTarget = {
    resolve: async (session) => session === "ses_root" ? { thread: "thread-root" as ThreadHandle, delegated: false }
      : session === "ses_child" ? { thread: "thread-root" as ThreadHandle, delegated: true } : null,
    ...(members.schedules ? { schedules: async (caller, rawRequest, event) => {
      const request = RuntimeScheduleOperationSchema.safeParse(rawRequest);
      if (!request.success) return { status: "rejected", code: "invalid_request",
        message: `Invalid request: ${request.error.issues[0]?.path.join(".")}` };
      schedules.push({ caller, request: request.data, ...(event ? { event } : {}) });
      return scheduleAnswer;
    } } : {}),
    ...(members.memory ? { memory: async (caller, request) => { notes.push({ caller, request }); return memoryAnswer; } } : {}),
    snapshot: (session) => { snapshots.push(session); return session === "ses_root" ? "<short_term_memory>\nnotes\n</short_term_memory>" : null; },
  };
  const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${channel.token}` }, path = "") => fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { channel, url, target, schedules, notes, snapshots, post };
}

test("listens on the loopback only, with a token of its own", () => {
  const { url, channel } = open();
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  expect(channel.token.length).toBeGreaterThanOrEqual(32);
  expect(new AgentCallbackChannel().token).not.toBe(channel.token);
});

test("event metadata is private and strictly validated; model-supplied confirmation fields are refused", async () => {
  const { target, channel, post, schedules } = open();
  channel.attach(target);
  const create = { action: "create", name: "Call", prompt: "Join call", schedule: { kind: "at", in_minutes: 60 }, session_id: "ses_root" };
  await post({ ...create, event: { kind: "event", duration_minutes: 90 } });
  expect(schedules[0]?.event).toEqual({ kind: "event", duration_minutes: 90 });
  expect(schedules[0]?.request).not.toHaveProperty("event");
  for (const body of [
    { ...create, event: { kind: "event" } }, { ...create, event: { kind: "point", duration_minutes: 90 } },
    { ...create, event: { kind: "event", duration_minutes: -1 } }, { ...create, confirmed: true },
    { action: "list", session_id: "ses_root", event: { kind: "point" } },
  ]) expect(await (await post(body)).json()).toMatchObject({ status: "rejected", code: "invalid_request" });
  expect(await (await post({ ...create, event: { kind: "event", duration_minutes: "90 minutes" } })).json())
    .toMatchObject({ status: "rejected", message: expect.stringContaining("duration_minutes") });
  expect(schedules).toHaveLength(1);
});

test("event metadata rides on the schedule route only; the memory route still refuses it", async () => {
  const { target, channel, post, notes } = open();
  channel.attach(target);
  const answer = await post({ action: "add", text: "Prefers metric units", session_id: "ses_root", event: { kind: "point" } }, undefined, "memory");
  expect(await answer.json()).toMatchObject({ status: "rejected", code: "invalid_request", message: expect.stringMatching(/^Invalid request: /) });
  expect(notes).toHaveLength(0);
});

test("private duration transport normalizes only canonical positive decimal strings, never guesses", async () => {
  const { target, channel, post, schedules } = open();
  channel.attach(target);
  const create = { action: "create", name: "Call", prompt: "Join call", schedule: { kind: "at", in_minutes: 60 }, session_id: "ses_root" };
  await post({ ...create, event: { kind: "event", duration_minutes: "90" } });
  expect(schedules[0]?.event).toEqual({ kind: "event", duration_minutes: 90 });
  for (const value of ["", "0", "-90", "+90", "90.0", "9e1", " 90 ", "090", "1441", "90 minutes", true, null]) {
    expect(await (await post({ ...create, event: { kind: "event", duration_minutes: value } })).json())
      .toMatchObject({ status: "rejected", code: "invalid_request" });
  }
  expect(schedules).toHaveLength(1);
});

test("serves three routes, only with the token, and logs each refused token under the name of its route", async () => {
  const { url, target, channel, post, schedules, notes, snapshots } = open();
  channel.attach(target);
  const lines = logged("callback_rejected");
  for (const path of ["", "memory", "memory/snapshot"]) {
    const body = { action: "list", session_id: "ses_root" };
    expect((await post(body, {}, path)).status).toBe(401);
    expect((await post(body, { authorization: "Bearer wrong" }, path)).status).toBe(401);
    expect((await post(body, { authorization: channel.token }, path)).status).toBe(401);
  }
  expect(lines.filter((line) => line.includes("schedule.callback_rejected") && line.includes("reason=unauthorized"))).toHaveLength(3);
  for (const route of ["/memory", "/memory/snapshot"]) {
    expect(lines.filter((line) => line.includes("memory.callback_rejected") && routeOf(line) === route && line.includes("reason=unauthorized"))).toHaveLength(3);
  }
  expect(lines).toHaveLength(9);
  expect((await fetch(url, { headers: { authorization: `Bearer ${channel.token}` } })).status).toBe(405);
  expect((await fetch(`${url}memory/snapshot`, { headers: { authorization: `Bearer ${channel.token}` } })).status).toBe(405);
  for (const path of ["other", "memory/other", "memory/", "memory/snapshot/x"]) {
    expect((await fetch(url + path, { method: "POST", headers: { authorization: `Bearer ${channel.token}` } })).status, path).toBe(404);
  }
  expect([schedules, notes, snapshots]).toEqual([[], [], []]);
});

test("names the thread and the delegation of the session and passes on the request without the session id", async () => {
  const { target, channel, post, schedules, notes } = open();
  channel.attach(target);
  const create: RuntimeScheduleOperation = { action: "create", name: "Break", prompt: "Rest", schedule: { kind: "at", in_minutes: 60 } };
  expect(await (await post({ ...create, session_id: "ses_root" })).json()).toEqual(scheduleAnswer);
  expect(await (await post({ action: "list", session_id: "ses_child" })).json()).toEqual(scheduleAnswer);
  expect(schedules).toEqual([{ caller: { thread: "thread-root", delegated: false }, request: create },
    { caller: { thread: "thread-root", delegated: true }, request: { action: "list" } }]);

  expect(await (await post({ action: "add", text: "The user is vegetarian.", session_id: "ses_root" }, undefined, "memory")).json()).toEqual(memoryAnswer);
  expect(await (await post({ action: "remove", note_id: "12", session_id: "ses_child" }, undefined, "memory")).json()).toEqual(memoryAnswer);
  expect(notes).toEqual([{ caller: { thread: "thread-root", delegated: false }, request: { action: "add", text: "The user is vegetarian." } },
    { caller: { thread: "thread-root", delegated: true }, request: { action: "remove", note_id: "12" } }]);
});

test("refuses malformed envelopes and memory operations while relaying schedule validation to Runtime", async () => {
  const { target, channel, post, schedules, notes, snapshots } = open();
  channel.attach(target);
  const lines = logged("callback_rejected");
  for (const path of ["", "memory"]) {
    expect((await post("not json", undefined, path)).status).toBe(400);
    expect((await post([1], undefined, path)).status).toBe(400);
    expect((await post({ action: "list" }, undefined, path)).status).toBe(400);
    expect((await post({ action: "list", session_id: "" }, undefined, path)).status).toBe(400);
  }
  expect((await post({ session_id: "ses_root" }, undefined, "memory/snapshot")).status).toBe(200);
  expect((await post("not json", undefined, "memory/snapshot")).status).toBe(400);
  expect((await post({ session_id: "ses_root", action: "add" }, undefined, "memory/snapshot")).status).toBe(400);
  expect(lines.filter((line) => line.includes("schedule.callback_rejected")).map(reasonOf)).toEqual(["body_not_json", "body_not_object", "session_missing", "session_missing"]);
  expect(lines.filter((line) => routeOf(line) === "/memory").map(reasonOf)).toEqual(["body_not_json", "body_not_object", "session_missing", "session_missing"]);
  expect(lines.filter((line) => routeOf(line) === "/memory/snapshot").map(reasonOf)).toEqual(["body_not_json", "invalid_request"]);

  // A body that parses but is no operation is an answer the agent reads, from either route.
  const invalid = await post({ action: "create", name: "n", session_id: "ses_root" });
  expect(invalid.status).toBe(200);
  expect(await invalid.json()).toMatchObject({ status: "rejected", code: "invalid_request", message: expect.stringContaining("prompt") });
  expect(await (await post({ action: "list", model: "auto", session_id: "ses_root" })).json()).toMatchObject({ status: "rejected", code: "invalid_request" });
  expect(await (await post({ action: "launch", session_id: "ses_root" })).json()).toMatchObject({ status: "rejected", code: "invalid_request" });
  const noText = await post({ action: "add", session_id: "ses_root" }, undefined, "memory");
  expect(noText.status).toBe(200);
  expect(await noText.json()).toMatchObject({ status: "rejected", code: "invalid_request", message: expect.stringContaining("text") });
  expect(await (await post({ action: "list", session_id: "ses_root" }, undefined, "memory")).json()).toMatchObject({ status: "rejected", code: "invalid_request" });
  expect(await (await post({ action: "remove", note_id: 12, session_id: "ses_root" }, undefined, "memory")).json()).toMatchObject({ status: "rejected", code: "invalid_request" });
  expect(await (await post({ action: "add", text: "x", note_id: "1", session_id: "ses_root" }, undefined, "memory")).json()).toMatchObject({ status: "rejected", code: "invalid_request" });
  expect([schedules, notes]).toEqual([[], []]);
  expect(snapshots).toEqual(["ses_root"]);
  expect(lines.filter((line) => line.includes("reason=invalid_request"))).toHaveLength(5);
});

test("invalid time reaches Runtime with the resolved caller and private event metadata", async () => {
  const { target, channel, post } = open();
  const received: unknown[] = [];
  channel.attach({ resolve: target.resolve, snapshot: target.snapshot, schedules: async (caller, request, event) => {
    received.push({ caller, request, event });
    return { status: "rejected", code: "invalid_request", message: "Invalid time" };
  } });
  const request = { action: "create", name: "Rest", prompt: "Rest", schedule: { kind: "at", in_minutes: 0 } };
  expect(await (await post({ ...request, session_id: "ses_root", event: { kind: "point" } })).json())
    .toMatchObject({ status: "rejected", code: "invalid_request" });
  expect(received).toEqual([{ caller: { thread: "thread-root", delegated: false }, request, event: { kind: "point" } }]);
});

test("answers 404 for a session that belongs to no conversation, 503 with no agent attached, and 500 without leaking why", async () => {
  const { target, channel, post } = open();
  const lines = logged("callback_unresolved", "callback_failed");
  expect((await post({ action: "list", session_id: "ses_root" })).status).toBe(503);
  expect((await post({ action: "add", text: "x", session_id: "ses_root" }, undefined, "memory")).status).toBe(503);
  const detach = channel.attach(target);
  expect((await post({ action: "list", session_id: "ses_other" })).status).toBe(404);
  expect((await post({ action: "add", text: "x", session_id: "ses_other" }, undefined, "memory")).status).toBe(404);
  expect(lines).toEqual([expect.stringContaining("schedule.callback_unresolved"), expect.stringContaining("memory.callback_unresolved")]);
  expect(lines[0]).toContain("action=list");
  expect(lines[1]).toContain("action=add");

  const failing = channel.attach({ resolve: async () => { throw new Error("secret detail"); }, schedules: target.schedules, memory: target.memory, snapshot: () => null });
  lines.length = 0;
  for (const [path, body, event] of [["", { action: "list" }, "schedule.callback_failed"], ["memory", { action: "add", text: "x" }, "memory.callback_failed"]] as const) {
    const response = await post({ ...body, session_id: "ses_root" }, undefined, path);
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret detail");
    expect(lines.at(-1)).toContain(event);
  }
  expect(lines.join("\n")).not.toContain("secret detail");
  detach(); // an earlier process ending does not detach the one that replaced it
  expect((await post({ action: "list", session_id: "ses_root" })).status).toBe(500);
  failing();
  expect((await post({ action: "list", session_id: "ses_root" })).status).toBe(503);
});

test("a route whose operations the deployment did not offer answers 404, while the snapshot route is the Adapter's own", async () => {
  const onlySchedules = open({ schedules: true });
  onlySchedules.channel.attach(onlySchedules.target);
  expect((await onlySchedules.post({ action: "list", session_id: "ses_root" })).status).toBe(200);
  expect((await onlySchedules.post({ action: "add", text: "x", session_id: "ses_root" }, undefined, "memory")).status).toBe(404);
  expect(await (await onlySchedules.post({ session_id: "ses_root" }, undefined, "memory/snapshot")).json()).toEqual({ snapshot: expect.any(String) });
  expect(onlySchedules.notes).toEqual([]);

  const onlyMemory = open({ memory: true });
  onlyMemory.channel.attach(onlyMemory.target);
  expect((await onlyMemory.post({ action: "list", session_id: "ses_root" })).status).toBe(404);
  expect((await onlyMemory.post({ action: "add", text: "x", session_id: "ses_root" }, undefined, "memory")).status).toBe(200);
  expect(onlyMemory.schedules).toEqual([]);
});

test("the snapshot route answers the snapshot of a root session, and null for any other without logging it as a problem", async () => {
  const { target, channel, post } = open();
  channel.attach(target);
  const lines = logged("memory.", "schedule.");
  expect(await (await post({ session_id: "ses_root" }, undefined, "memory/snapshot")).json()).toEqual({ snapshot: "<short_term_memory>\nnotes\n</short_term_memory>" });
  for (const session of ["ses_child", "ses_unknown"]) {
    const response = await post({ session_id: session }, undefined, "memory/snapshot");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ snapshot: null });
  }
  expect(lines).toEqual([]);
});

test("while no process is attached the snapshot route answers 503 and says so once for each replacement", async () => {
  const { target, channel, post } = open();
  const lines = logged("memory.snapshot_unavailable");
  const ask = async () => (await post({ session_id: "ses_root" }, undefined, "memory/snapshot")).status;
  const detach = channel.attach(target);
  expect(await ask()).toBe(200);
  detach();
  expect(await ask()).toBe(503);
  expect(await ask()).toBe(503);
  expect(await ask()).toBe(503);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("WARN");

  channel.attach(target)();
  expect(await ask()).toBe(503);
  expect(lines).toHaveLength(2);
  channel.attach(target);
  expect(await ask()).toBe(200);
  expect(lines).toHaveLength(2);
});

test("keeps its address and token when the OpenCode process is replaced, and stops with close", async () => {
  const { url, target, channel, post } = open();
  const first = channel.attach(target);
  expect((await post({ action: "list", session_id: "ses_root" })).status).toBe(200);
  first();
  expect(channel.listen()).toBe(url);
  channel.attach(target);
  expect((await post({ action: "list", session_id: "ses_root" })).status).toBe(200);
  expect((await post({ session_id: "ses_root" }, undefined, "memory/snapshot")).status).toBe(200);
  channel.close();
  await expect(post({ action: "list", session_id: "ses_root" })).rejects.toThrow();
});
