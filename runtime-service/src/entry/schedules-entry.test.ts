// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeInstanceEventSchema, type RuntimeInstanceEvent, type RuntimeReadiness, type RuntimeSchedule } from "@superclaw/contracts";
import type { ThreadHandle } from "../adapter/types";
import { logger } from "../log";
import { completed, fakeAdapter } from "../runtime/testing/fake-adapter";
import { parseRuntimeInputs, type RuntimeInputs } from "./runtime-input";
import { requestIdleTimeout, startRuntimeEntry } from "./runtime-entry";

const homes: string[] = [];
const log = logger("test");
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function inputs(overrides: NodeJS.ProcessEnv = {}, root = mkdtempSync(join(tmpdir(), "runtime-entry-schedules-"))): RuntimeInputs {
  if (!homes.includes(root)) homes.push(root);
  mkdirSync(join(root, "workspace"), { recursive: true });
  return parseRuntimeInputs({ SUPERCLAW_USERID: "customer-1", SUPERCLAW_CONTAINER_TOKEN: "test-container-token",
    SUPERCLAW_DATA_KEY: "test-data-key", SUPERCLAW_ROUTER_URL: "http://127.0.0.1:9000", SUPERCLAW_HOME: root,
    SUPERCLAW_WORKSPACE: join(root, "workspace"), SUPERCLAW_RUNTIME_HOST: "127.0.0.1", SUPERCLAW_RUNTIME_PORT: "0", TZ: "UTC",
    NODE_ENV: "test", ...overrides });
}

test("a TZ that is not an IANA zone fails the startup and readiness says so, instead of scheduling in UTC", async () => {
  const config = inputs({ TZ: "CST-8" });
  let port = 0;
  const stop = new AbortController();
  const starting = startRuntimeEntry(config, () => fakeAdapter(), { onServiceExit: () => {}, onListening: (listening) => { port = listening; },
    signal: stop.signal, failureHoldMs: 60_000 }).catch((error: unknown) => error);
  const readiness = async () => await (await fetch(`http://127.0.0.1:${port}/v1/readiness`, { headers: { authorization: `Bearer ${config.containerToken}` } })).json() as RuntimeReadiness;
  let report = await readiness();
  for (let i = 0; i < 50 && report.stages[0]?.outcome !== "failed"; i++) { await Bun.sleep(5); report = await readiness(); }
  expect(report.ready).toBe(false);
  expect(report.stages).toEqual([expect.objectContaining({ stage: "agent", outcome: "failed", reason: "startup_failed" })]);
  stop.abort();
  expect(await starting).toMatchObject({ message: expect.stringContaining("IANA") });
});

test("the event stream is never cut by Bun's idle timeout, and deleting a schedule may wait on the agent", () => {
  expect(requestIdleTimeout("GET", "/v1/events")).toBe(0);
  expect(requestIdleTimeout("DELETE", "/v1/workspaces/default/schedules/abc")).toBeGreaterThan(10);
  expect(requestIdleTimeout("GET", "/v1/workspaces/default/schedules")).toBeUndefined();
});

test("a schedule, its runs and its events survive a restart, and the event cursor from before it still resumes", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-entry-schedules-"));
  const config = inputs({}, root);
  const prompts: string[] = [];
  let handle = 0;
  const agent = () => fakeAdapter({ createThread: async () => `native-${++handle}`, prompt: async (_handle, input) => { prompts.push(input.text); return completed("[SILENT]"); } });
  const phase = (name: string): void => log.info("schedule_restart.phase_started", { phase: name });
  phase("start_first_runtime");
  const first = await startRuntimeEntry(config, agent, { onServiceExit: () => {} });
  const headers = { authorization: `Bearer ${config.containerToken}`, "content-type": "application/json" };
  const call = (port: number, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let created: RuntimeSchedule;
  let boot: string;
  let seq: number;
  try {
    phase("create_and_run_schedule");
    const response = await call(first.port, "POST", "/v1/workspaces/default/schedules",
      { name: "Check", prompt: "Look for changes", schedule: { kind: "every", minutes: 5 }, model: "auto" }, { "idempotency-key": "k" });
    expect(response.status).toBe(201);
    created = await response.json() as RuntimeSchedule;
    const run = await call(first.port, "POST", `/v1/workspaces/default/schedules/${created.id}/runs`, undefined, { "idempotency-key": "r" });
    expect(run.status).toBe(202);
    let runs: { items: { status: string; silent: boolean }[] } = { items: [] };
    for (let i = 0; i < 100 && runs.items[0]?.status !== "completed"; i++) {
      await Bun.sleep(10);
      runs = await (await call(first.port, "GET", `/v1/workspaces/default/schedules/${created.id}/runs`)).json() as typeof runs;
    }
    expect(runs.items[0]).toMatchObject({ status: "completed", silent: true });
    expect(prompts[0]).toContain("This is an unattended run");
    boot = (await (await call(first.port, "GET", "/v1/status")).json() as { boot_id: string }).boot_id;
    phase("read_events_before_restart");
    const stream = await call(first.port, "GET", "/v1/events", undefined, { "last-event-id": "0" });
    const reader = stream.body!.getReader();
    let text = "";
    for (let i = 0; i < 50 && !text.includes("schedule.run.finished"); i++) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const events = [...text.matchAll(/^data: (.*)$/gm)].map((match) => RuntimeInstanceEventSchema.parse(JSON.parse(match[1]!)) as RuntimeInstanceEvent);
    expect(events.map((event) => event.type)).toEqual(["thread.created", "schedule.created", "turn.accepted", "turn.started", "turn.finished", "schedule.run.finished"]);
    expect(events.every((event) => event.boot_id === boot)).toBe(true);
    seq = events.at(-1)!.seq;
  } finally {
    phase("stop_first_runtime");
    await first.stop();
  }
  phase("start_second_runtime");
  const second = await startRuntimeEntry(config, agent, { onServiceExit: () => {} });
  try {
    phase("verify_restored_schedule");
    const status = await (await call(second.port, "GET", "/v1/status")).json() as { boot_id: string };
    expect(status.boot_id).not.toBe(boot);
    expect(await (await call(second.port, "GET", `/v1/workspaces/default/schedules/${created.id}`)).json()).toMatchObject({ id: created.id, enabled: true, last_run: { status: "completed", silent: true } });
    // The cursor from before the restart still resumes, and the new boot's events carry the new boot id.
    phase("resume_events_after_restart");
    const resumed = await call(second.port, "GET", "/v1/events", undefined, { "last-event-id": String(seq) });
    expect(resumed.status).toBe(200);
    await resumed.body?.cancel();
    expect((await call(second.port, "GET", "/v1/events", undefined, { "last-event-id": String(seq + 100) })).status).toBe(410);
    expect(handle).toBe(1); // the schedule thread's native session was made once
  } finally {
    phase("stop_second_runtime");
    await second.stop();
  }
}, 10_000);

test("the agent is given what it needs to manage schedules and write short-term memory, and the Runtime does not hand it a token or a port", async () => {
  const config = inputs();
  let context: Record<string, unknown> = {};
  const entry = await startRuntimeEntry(config, () => fakeAdapter({ start: async (given) => { context = { ...given }; return { ready: true, version: null }; } }), { onServiceExit: () => {} });
  try {
    expect(Object.keys(context).sort()).toEqual(["home", "memory", "schedules", "userid", "workspace"]);
    const schedules = context.schedules as (caller: { thread: string; delegated: boolean }, request: { action: string }) => Promise<unknown>;
    expect(await schedules({ thread: "native-unknown" as ThreadHandle, delegated: false }, { action: "list" })).toMatchObject({ status: "rejected", code: "not_found" });
    const memory = context.memory as (caller: { thread: string; delegated: boolean }, request: { action: string; text: string }) => Promise<unknown>;
    expect(await memory({ thread: "native-unknown" as ThreadHandle, delegated: false }, { action: "add", text: "x" })).toMatchObject({ status: "rejected", code: "not_found" });
  } finally { await entry.stop(); }
});
