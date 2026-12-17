// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AdapterEvent, AgentRef } from "../adapter/types";
import { call, endMemoryRuntimes, endedAt, howSnapshot, memoryRuntime, MINUTE, SENTENCE, until, WS, type MemoryRuntimeOptions } from "./testing/memory-fixture";
import { completed, failed } from "./testing/fake-adapter";
import { publicTurn } from "./public";
import type { RuntimeScheduleCreateRequest } from "@superclaw/contracts";
import type { RuntimeScheduler } from "./scheduler";

afterEach(endMemoryRuntimes);

const writer = () => ({ threadId: randomUUID(), turnId: randomUUID() });
const everyHour: RuntimeScheduleCreateRequest = { name: "Standup", prompt: "Summarise the news", schedule: { kind: "every", minutes: 60 }, model: "auto" };
const root = "root" as AgentRef;

// ---- what a turn is handed ------------------------------------------------------------------------------------------------

test("a turn is handed the thread's snapshot, consecutive turns reuse it, and a note reaches another thread when that one refreshes", async () => {
  const rt = memoryRuntime();
  rt.behave(async (handle) => {
    expect(await call(rt.ops, handle, { action: "add", text: "The user prefers summaries in Chinese." })).toMatchObject({ status: "ok" });
    return completed("done");
  });
  const a1 = await rt.ask();
  expect(a1).toMatchObject({ memory: undefined, how: "first_turn" });
  expect("memory" in a1.prompt!.input).toBe(false);
  rt.behave(undefined);

  // The agent's own write does not make its thread's snapshot stale, so it is not handed a note it has just written itself.
  rt.clock.now = endedAt(rt.store, a1.turn) + 2 * MINUTE;
  expect(await rt.ask(a1.turn.threadId)).toMatchObject({ memory: undefined, how: "reused" });

  const b1 = await rt.ask();
  expect(b1.how).toBe("first_turn");
  expect(b1.memory).toContain("another conversation: The user prefers summaries in Chinese.");

  rt.clock.now = endedAt(rt.store, (await rt.ask(a1.turn.threadId)).turn) + 30 * MINUTE;
  const a3 = await rt.ask(a1.turn.threadId);
  expect(a3.how).toBe("idle");
  expect(a3.memory).toContain("this conversation: The user prefers summaries in Chinese.");
});

test("a turn that waits for admission is handed the snapshot of when it starts, not of when it was accepted", async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const rt = memoryRuntime({ admission: { enter: async () => { await gate; return () => {}; } } });
  rt.execution.submit("hi", undefined, "auto", randomUUID());
  rt.store.memory.add(WS, writer(), "added while the turn waited");
  open();
  await rt.execution.waitForIdle();
  expect(rt.prompts.at(-1)!.input.memory).toContain("added while the turn waited");
});

test("no snapshot is handed when there are no notes or the memory is off; after it is on, a thread that held notes refreshes and one that held none keeps none", async () => {
  const rt = memoryRuntime();
  const first = await rt.ask();
  expect(first.memory).toBeUndefined();
  rt.store.memory.add(WS, writer(), "a note");
  const holder = await rt.ask();
  expect(holder.memory).toContain("a note");
  rt.store.memory.setEnabled(WS, false);
  rt.clock.now = endedAt(rt.store, first.turn) + MINUTE;
  const off = await rt.ask(first.turn.threadId);
  expect(off).toMatchObject({ how: "none" });
  expect("memory" in off.prompt!.input).toBe(false);
  rt.store.memory.setEnabled(WS, true);
  rt.clock.now = endedAt(rt.store, off.turn) + MINUTE;
  const on = await rt.ask(first.turn.threadId);
  expect(on.how).toBe("reused");
  expect(on.memory).toBeUndefined();
  const holderOn = await rt.ask(holder.turn.threadId);
  expect(holderOn.how).toBe("invalidated");
  expect(holderOn.memory).toContain("a note");
});

// ---- when the memory cannot be read -----------------------------------------------------------------------------------------

// Schema changes and turn writes use durable SQLite; slow CI storage can exceed Bun's default timeout.
test("a memory that cannot be read ends the turn as memory_unavailable before the Adapter is given it, and a retry works once it can", async () => {
  const rt = memoryRuntime();
  const db = rt.raw();
  db.exec("ALTER TABLE memory_settings RENAME TO gone");
  const result = await rt.ask();
  expect(result.prompt).toBeNull();
  expect(result.turn).toMatchObject({ status: "failed", errorCode: "memory_unavailable" });
  const error = publicTurn(result.turn).error!;
  expect(error.code).toBe("memory_unavailable");
  expect(error.message).toBe("Short-term memory could not be read, so the turn did not reach the agent. Submit it again; if it keeps failing, switch short-term memory off to continue without it.");
  const failure = rt.lines.find((line) => line.includes("memory.snapshot_failed"))!;
  expect(failure).toContain("ERROR");
  for (const field of [`thread_id=${result.turn.threadId}`, `turn_id=${result.turn.id}`, "workspace_id=default", "stage=read_settings", "duration_ms=", "error_type="]) {
    expect(failure).toContain(field);
  }
  expect(rt.lines.some((line) => line.includes("turn.finished") && line.includes("error_code=memory_unavailable"))).toBe(true);
  // Neither the log nor the turn carries what the database said.
  expect(rt.lines.join("\n")).not.toContain("no such table");
  expect(result.turn.error).not.toContain("no such table");

  db.exec("ALTER TABLE gone RENAME TO memory_settings");
  const retry = await rt.ask(result.turn.threadId);
  expect(retry.turn.status).toBe("completed");
  expect(retry.how).toBe("first_turn");
}, 15_000);

test("a snapshot that cannot be rendered is a defect of the Runtime, not an unavailable memory", async () => {
  const rt = memoryRuntime({ timeZone: undefined });
  rt.store.memory.add(WS, writer(), "a note");
  const result = await rt.ask();
  expect(result.prompt).toBeNull();
  expect(result.turn.status).toBe("failed");
  expect(result.turn.errorCode).not.toBe("memory_unavailable");
  expect(rt.lines.some((line) => line.includes("memory.snapshot_failed"))).toBe(false);
});

// ---- unattended runs ------------------------------------------------------------------------------------------------------

/** A prompt that returns only when its turn is cancelled, with a completed reply, as when a reply arrives with the cancellation. */
const untilCancelled: MemoryRuntimeOptions["behave"] = async (_handle, _input, _sink, signal) => {
  await new Promise((resolve) => signal?.addEventListener("abort", resolve));
  return completed("finished just in time");
};
const tick = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
/** The newest run of the schedule that has reached an end state. */
const ended = (scheduler: RuntimeScheduler, scheduleId: string) =>
  until(() => scheduler.runs(scheduleId).find((entry) => !["queued", "running"].includes(entry.status)));

const endings: [string, MemoryRuntimeOptions, ((rt: ReturnType<typeof memoryRuntime>, scheduleId: string) => Promise<void>) | undefined][] = [
  ["completes", {}, undefined],
  ["fails", { behave: async () => failed("execution_failed", "no") }, undefined],
  ["runs past its time limit", { limits: { runTimeoutSeconds: 0.05 }, behave: untilCancelled }, undefined],
  ["is cancelled", { behave: untilCancelled }, async (rt, scheduleId) => { await tick(); rt.scheduler.update(scheduleId, { enabled: false }); }],
];
for (const [name, options, interfere] of endings) {
  test(`an unattended run that ${name} is handed the notes read-only, and the next ordinary turn in its thread is not`, async () => {
    const rt = memoryRuntime(options);
    rt.store.memory.add(WS, writer(), "The user prefers summaries in Chinese.");
    const schedule = rt.scheduler.create(everyHour, { source: "api", key: "k" });
    rt.lines.length = 0;
    rt.scheduler.run(schedule.id, randomUUID());
    await interfere?.(rt, schedule.id);
    await ended(rt.scheduler, schedule.id);
    await rt.execution.waitForIdle();
    expect(howSnapshot(rt.lines)).toBe("unattended");
    // The sentence ends the same line as the fixed wording above the notes.
    expect(rt.prompts.at(-1)!.input.memory).toContain(`no longer useful. ${SENTENCE}\n[`);
    expect(rt.prompts.at(-1)!.input.memory).toContain("another conversation: The user prefers summaries in Chinese.");

    // The user's own turn in the schedule thread is attended: the snapshot is made again, without the sentence.
    rt.behave(undefined);
    const attended = await rt.ask(schedule.thread_id);
    expect(attended.how).toBe("unattended_ended");
    expect(attended.memory).toContain("The user prefers summaries in Chinese.");
    expect(attended.memory).not.toContain(SENTENCE);
  });
}

test("an unattended run is made a snapshot every time, however soon after the last turn, and a memory that cannot be read fails the run", async () => {
  const rt = memoryRuntime();
  rt.store.memory.add(WS, writer(), "a note");
  const schedule = rt.scheduler.create(everyHour, { source: "api", key: "k" });
  for (const round of [1, 2]) {
    rt.lines.length = 0;
    rt.scheduler.run(schedule.id, randomUUID());
    await until(() => rt.scheduler.runs(schedule.id).filter((run) => run.status === "completed").length === round ? true : undefined);
    await rt.execution.waitForIdle();
    expect(howSnapshot(rt.lines)).toBe("unattended");
    expect(rt.prompts.at(-1)!.input.memory).toContain(SENTENCE);
  }

  rt.raw().exec("ALTER TABLE memory_settings RENAME TO gone");
  const before = rt.prompts.length;
  const started = rt.scheduler.run(schedule.id, randomUUID());
  const run = await until(() => rt.scheduler.runs(schedule.id).find((entry) => entry.id === started.id && entry.status === "failed"));
  await rt.execution.waitForIdle();
  expect(run).toMatchObject({ status: "failed", error_code: "memory_unavailable" });
  expect(rt.prompts).toHaveLength(before);
});

test("an unattended run that a restart interrupts also leaves the thread's next turn a snapshot without the sentence", async () => {
  const rt = memoryRuntime({ behave: () => new Promise(() => {}) });
  rt.store.memory.add(WS, writer(), "a note");
  const schedule = rt.scheduler.create(everyHour, { source: "api", key: "k" });
  const run = rt.scheduler.run(schedule.id, randomUUID());
  await until(() => rt.prompts.at(-1));
  expect(rt.prompts.at(-1)!.input.memory).toContain(SENTENCE);
  const turnId = rt.scheduler.runs(schedule.id).find((entry) => entry.id === run.id)!.turn_id!;
  rt.store.close();

  const reopened = rt.open();
  expect(reopened.getTurn(turnId)).toMatchObject({ status: "interrupted_unconfirmed" });
  rt.clock.now = Date.parse(reopened.getTurn(turnId)!.finishedAt!) + MINUTE;
  rt.behave(undefined);
  const { execution } = rt.wire(reopened);
  execution.submit("hi", schedule.thread_id, "auto", randomUUID());
  await execution.waitForIdle();
  const memory = rt.prompts.at(-1)!.input.memory!;
  expect(memory).toContain("a note");
  expect(memory).not.toContain(SENTENCE);
});

// ---- compaction ---------------------------------------------------------------------------------------------------------------

const compaction = (phase: "started" | "completed", delegated: boolean): AdapterEvent => ({ type: "context.compaction", agentRef: root, phase, delegated });
const compactionCases: [string, AdapterEvent[], string][] = [
  ["of the root session", [compaction("started", false), compaction("completed", false)], "compaction"],
  ["of a delegated session", [compaction("started", true), compaction("completed", true)], "reused"],
  ["of the root session that only began", [compaction("started", false)], "reused"],
];
for (const [name, events, expected] of compactionCases) {
  test(`a compaction ${name} makes the thread's next snapshot ${expected === "reused" ? "no fresher" : "refresh"}`, async () => {
    const rt = memoryRuntime({ behave: async (_handle, _input, sink) => { for (const event of events) await sink(event); return completed("done"); } });
    const first = await rt.ask();
    rt.behave(undefined);
    rt.store.memory.add(WS, writer(), "written since");
    rt.clock.now = endedAt(rt.store, first.turn) + MINUTE;
    const next = await rt.ask(first.turn.threadId);
    expect(next.how).toBe(expected);
    if (expected === "reused") expect(next.memory).toBeUndefined();
    else expect(next.memory).toContain("written since");
  });
}
