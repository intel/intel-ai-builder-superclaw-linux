// SPDX-License-Identifier: Apache-2.0
// Scheduled tasks through the pinned OpenCode and the real `pro` profile, with a scripted model: the shipped `sc_schedule`
// tool, the Adapter's callback channel and session resolution, and the Runtime's scheduler, wired as the entry wires them.
// What the scripted model cannot show is a model choosing these calls from natural language.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeHistoryPageSchema, RuntimeScheduleOperationSchema, type RuntimeScheduleCaller } from "@superclaw/contracts";
import { RuntimeExecution, publicTurn } from "../../runtime/execution";
import { RuntimeScheduler } from "../../runtime/scheduler";
import { scheduleOperations } from "../../runtime/schedule-operations";
import { RuntimeStore } from "../../runtime/store";
import type { ScheduleOperations } from "../types";
import { OpenCodeAdapter } from "./adapter";
import { AgentCallbackChannel } from "./callback";
import { record, type NativeObject } from "./protocol/values";
import { hasToolResult, lastUser, scriptedModel, type ModelReply, type ModelRequest } from "./testing/model-server";

const binary = process.env.SUPERCLAW_OPENCODE_BIN;
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const BOOT = "22222222-2222-4222-8222-222222222222";
const START = Date.parse("2026-11-03T00:00:00Z");
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const toolResults = (body: NativeObject): number =>
  Array.isArray(body.messages) ? body.messages.filter((item: unknown) => record(item).role === "tool").length : 0;

async function setup(respond: (request: ModelRequest) => ModelReply, limits: { contextTurns?: number } = {}, delegatedFixture = false) {
  if (!binary) throw new Error("SUPERCLAW_OPENCODE_BIN must name the agent-assets/PIN executable");
  const root = await mkdtemp(join(tmpdir(), "sc-schedule-real-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), source = join(root, "pro"), dependencies = join(root, "dependencies"), home = join(root, "home");
  await mkdir(workspace);
  await cp(join(repo, "agent-assets/agent-config/pro"), source, { recursive: true });
  await cp(join(repo, "agent-assets/opencode-deps"), dependencies, { recursive: true });
  await symlink(join(repo, "node_modules"), join(dependencies, "node_modules"), "dir");
  const model = scriptedModel(respond);
  cleanups.push(() => model.stop());
  const clock = { now: START };
  const store = new RuntimeStore(home, { bootId: BOOT, now: () => clock.now, schedules: limits });
  cleanups.push(() => store.close());
  const channel = new AgentCallbackChannel();
  const adapter = new OpenCodeAdapter({
    command: [binary], profile: { source, dependencies }, callbackChannel: channel,
    modelConfig: { revision: "schedule-regression", source: "trusted",
      models: ["local-model", "cloud-model", "auto"].map((id) => ({ id, context: 65536, output: 8192 })) },
    router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "synthetic-test-key", identityHeaders: () => ({}) },
    nativeConfig: { agent: { title: { disable: true }, summary: { disable: true },
      ...(delegatedFixture ? {
        "superclaw-default": { permission: { task: { "*": "deny", "fixture-worker": "allow" } } },
        "fixture-worker": { mode: "subagent", prompt: "Run the scripted fixture.", permission: { "*": "deny" } },
      } : {}) } },
  });
  const execution = new RuntimeExecution(store, adapter, BOOT);
  const scheduler = new RuntimeScheduler({ store, execution, accepting: async () => true, timeZone: "Asia/Shanghai", now: () => clock.now });
  const calls: { caller: RuntimeScheduleCaller; request: unknown }[] = [];
  const operations = scheduleOperations({ store, execution, scheduler, timeZone: "Asia/Shanghai", now: () => clock.now });
  const schedules: ScheduleOperations = async (caller, request, event) => { calls.push({ caller, request }); return operations(caller, request, event); };
  cleanups.push(async () => { scheduler.stop(); channel.close(); await adapter.stop(); await execution.waitForIdle(); });
  expect((await adapter.start({ userid: "schedule-test", home, workspace, schedules })).ready).toBe(true);
  return { adapter, execution, scheduler, store, model, clock, calls };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const end = performance.now() + 30_000;
  while (performance.now() < end) { if (check()) return; await Bun.sleep(25); }
  throw new Error(`${what} timed out`);
}

describe.skipIf(!binary)("scheduled tasks through the pinned OpenCode and the shipped pro profile (opt-in, scripted model)", () => {
  beforeAll(async () => {
    if (!binary) throw new Error("missing pinned binary");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    expect((await new Response(probe.stdout).text()).trim()).toBe((await readFile(join(repo, "agent-assets/PIN"), "utf8")).trim());
    expect(await probe.exited).toBe(0);
  });

  test("invalid time cancels the real pin before a fallback write and a later valid turn recovers", async () => {
    let confirmedCalls = 0;
    const { execution, scheduler, store, calls } = await setup((request) => {
      if (lastUser(request.body).includes("confirmed 37 minutes")) {
        return confirmedCalls++ === 0 ? { tool: "sc_schedule", arguments: { action: "list" } }
          : confirmedCalls === 2 ? { tool: "sc_schedule", arguments: { action: "create", name: "Confirmed", prompt: "Rest",
            event: { kind: "point" }, schedule: { kind: "at", in_minutes: 37 } } } : { text: "Created." };
      }
      const count = toolResults(request.body);
      return count === 0 ? { tool: "sc_schedule", arguments: { action: "list" } }
        : { tool: "sc_schedule", arguments: { action: "create", name: "Invalid", prompt: "Rest", event: { kind: "point" },
          schedule: { kind: "at", in_minutes: count === 1 ? 0 : 1 } } };
    });
    const rejected = execution.submit("remind me in 0 minutes", undefined, "auto", "invalid-time");
    await execution.waitForIdle();
    expect(publicTurn(store.getTurn(rejected.id)!)).toMatchObject({ status: "failed", error: { code: "schedule_time_invalid" } });
    expect(calls.some((call) => JSON.stringify(call.request).includes('"in_minutes":0'))).toBe(true);
    expect(scheduler.list()).toEqual([]);
    const history = await execution.history(rejected.threadId);
    expect(RuntimeHistoryPageSchema.safeParse({ items: history.items, next_cursor: history.nextCursor }).success).toBe(true);
    expect(history.items.some((item) => item.role === "assistant" && item.text.includes("positive whole number"))).toBe(true);
    expect(history.items.some((item) => item.role === "assistant" && item.text === publicTurn(store.getTurn(rejected.id)!).error?.message)).toBe(true);
    const accepted = execution.submit("confirmed 37 minutes", rejected.threadId, "auto", "confirmed-time");
    await execution.waitForIdle();
    expect(store.getTurn(accepted.id)?.status).toBe("completed");
    expect(scheduler.list()).toMatchObject([{ name: "Confirmed", schedule: { kind: "at", at: "2026-11-03T00:37:00Z" } }]);
    expect(scheduler.list()).toHaveLength(1);
  }, 60_000);

  test("event duration is normalized through the shipped tool, while nonnumeric text is rejected", async () => {
    const { execution, scheduler, store, model } = await setup((request) => {
      const count = toolResults(request.body);
      if (count === 0) return { tool: "sc_schedule", arguments: { action: "list" } };
      if (count <= 2) return { tool: "sc_schedule", arguments: {
        action: "create", name: "Review", prompt: "Join the review.",
        schedule: { kind: "at", at: "2026-11-04T11:20:00" },
        event: { kind: "event", duration_minutes: count === 1 ? "35 minutes" : "35" },
      } };
      return { text: "Done." };
    });
    const turn = execution.submit("Create a review event", undefined, "auto", "event-duration");
    await execution.waitForIdle();
    expect(store.getTurn(turn.id)?.status).toBe("completed");
    expect(JSON.stringify(model.requests.map((request) => request.body))).toContain("Invalid private event metadata: duration_minutes");
    expect(scheduler.list()).toHaveLength(1);
    expect(scheduler.list()[0]).toMatchObject({
      schedule: { kind: "at", at: "2026-11-04T03:20:00Z" },
      prompt: expect.stringContaining("2026-11-04 11:20-2026-11-04 11:55; duration 35 minutes."),
    });
  });

  test("the agent lists, creates a schedule from a conversation, and the run it triggers is unattended and cannot create more", async () => {
    const { execution, scheduler, store, model, clock, calls } = await setup((request) => {
      const text = lastUser(request.body);
      if (text.includes("This is an unattended run")) {
        return toolResults(request.body) === 0
          ? { tool: "sc_schedule", arguments: { action: "create", name: "Loop", prompt: "again", schedule: { kind: "at", in_minutes: 10 } } }
          : { text: "[SILENT]" };
      }
      switch (toolResults(request.body)) {
        case 0: return { tool: "sc_schedule", arguments: { action: "list" } };
        case 1: return { tool: "sc_schedule", arguments: { action: "create", name: "Rest", prompt: "Tell the user to take a break.", event: { kind: "point" }, schedule: { kind: "at", in_minutes: 60 } } };
        default: return { text: "Done: I will remind you at 09:00." };
      }
    });
    scheduler.start();
    const turn = execution.submit("remind me in an hour to take a break", undefined, "auto", "ask");
    await execution.waitForIdle();
    expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "Done: I will remind you at 09:00." });

    // The tool is offered to the main agent, and its calls reached the Runtime as the main agent's, naming this conversation.
    expect(JSON.stringify(model.requests[0]!.body.tools)).toContain("sc_schedule");
    expect(calls.map((call) => [RuntimeScheduleOperationSchema.parse(call.request).action, call.caller.delegated])).toEqual([["list", false], ["create", false]]);
    const handle = store.getThread(turn.threadId)!.handle;
    expect(calls.every((call) => call.caller.thread === handle)).toBe(true);
    const [schedule] = scheduler.list();
    expect(schedule).toMatchObject({ name: "Rest", source: "agent", source_thread_id: turn.threadId, model: "auto", enabled: true,
      schedule: { kind: "at", at: "2026-11-03T01:00:00Z" }, next_run_at: "2026-11-03T01:00:00Z" });
    // The agent was given the local time and the planned time in the instance's zone to repeat to the user.
    const outputs = JSON.stringify(model.requests.at(-1)!.body.messages);
    expect(outputs).toContain("next_run_local");
    expect(outputs).toContain("2026-11-03 09:00");
    expect(outputs).toContain("Asia/Shanghai");

    // At the planned time the prompt runs in the schedule thread, behind the notice.
    clock.now = Date.parse("2026-11-03T01:00:00Z");
    scheduler.tick();
    await until(() => scheduler.runs(schedule!.id).some((run) => run.status === "completed"), "the scheduled run");
    await execution.waitForIdle();
    const run = scheduler.runs(schedule!.id)[0]!;
    expect(run).toMatchObject({ trigger: "schedule", status: "completed", silent: true });
    expect(store.getTurn(run.turn_id!)?.input).toContain('[Scheduled task "Rest" · scheduled for 2026-11-03 09:00 (Asia/Shanghai)]');
    // Inside the run the agent tried to create another schedule: refused as the Runtime's rule, so nothing was made.
    expect(calls.at(-1)).toMatchObject({ request: { action: "create" }, caller: { delegated: false } });
    expect(scheduler.list()).toHaveLength(1);
    const refusal = JSON.stringify(model.requests.at(-1)!.body.messages);
    expect(refusal).toContain("schedule_action_forbidden");
    // The run ended the one-time schedule and the events reported all of it.
    expect(scheduler.get(schedule!.id)).toMatchObject({ enabled: false, disabled_reason: "completed" });
    expect(store.events.read(0).map((event) => event.type)).toEqual(expect.arrayContaining(
      ["schedule.created", "turn.accepted", "turn.finished", "schedule.run.finished", "schedule.updated"]));
  }, 90_000);

  test("after a schedule thread is trimmed the agent keeps working, and the model no longer sees the removed turns", async () => {
    const { execution, scheduler, store, model, clock } = await setup(() => ({ text: "noted" }), { contextTurns: 2 });
    scheduler.start();
    const schedule = scheduler.create({ name: "Window", prompt: "Note the time.", schedule: { kind: "every", minutes: 60 }, model: "auto" },
      { source: "api", key: "window" });
    const turnIds: string[] = [];
    for (let i = 1; i <= 4; i++) {
      clock.now = START + i * 60_000;
      const run = scheduler.run(schedule.id, `run-${i}`);
      await until(() => !store.schedules.activeRun(schedule.id), `run ${i}`);
      await execution.waitForIdle();
      expect(store.schedules.getRun(run.id)).toMatchObject({ status: "completed" });
      turnIds.push(store.schedules.getRun(run.id)!.turn_id!);
    }
    // The fourth run's request holds the two turns kept before it and none older.
    const last = JSON.stringify(model.requests.at(-1)!.body.messages);
    expect(last).not.toContain("run now at 2026-11-03 08:01");
    expect(last).toContain("run now at 2026-11-03 08:03");
    expect(last).toContain("run now at 2026-11-03 08:04");
    const history = await execution.history(schedule.thread_id, undefined, 100);
    expect(history.items.filter((item) => item.role === "user")).toHaveLength(2);
    await expect(execution.trace(turnIds[0]!, null, 20)).rejects.toMatchObject({ code: "trace_unavailable" });
    expect(store.getTurn(turnIds[0]!)).toMatchObject({ status: "completed", finalReply: "noted" });
  }, 120_000);

  test("an explicitly configured restricted subagent cannot reach the schedule tool", async () => {
    const { execution, store, calls, model } = await setup((request) => {
      if (request.headers.get("superclaw-agent") === "fixture-worker") {
        return toolResults(request.body) === 0 ? { tool: "sc_schedule", arguments: { action: "list" } } : { text: "child-done" };
      }
      return hasToolResult(request.body) ? { text: "root-done" }
        : { tool: "task", arguments: { subagent_type: "fixture-worker", description: "Try the tool", prompt: "List the schedules" } };
    }, {}, true);
    const turn = execution.submit("delegate", undefined, "auto", "delegate");
    await execution.waitForIdle();
    expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "root-done" });
    // The restricted fixture exposes no schedule tool: the call never reaches the Adapter's channel.
    expect(calls).toEqual([]);
    const child = model.requests.filter((request) => request.headers.get("superclaw-agent") === "fixture-worker");
    expect(child.length).toBeGreaterThan(0);
    expect(JSON.stringify(child[0]!.body.tools ?? [])).not.toContain("sc_schedule");
  }, 90_000);
});
