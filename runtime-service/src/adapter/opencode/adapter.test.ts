// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import { RuntimeScheduleOperationSchema } from "@superclaw/contracts";
import { mkdtemp, mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getEventListeners } from "node:events";
import type { AdapterContext, AdapterEvent, ApprovalRef, HistoryMessage, MemoryOperations, ModelConfiguration, ScheduleOperations } from "../types";
import { OpenCodeAdapter, type OpenCodeOptions } from "./adapter";
import { setLogSink } from "../../log";
import { AgentCallbackChannel } from "./callback";
import { mockPro } from "./testing/mock-pro";

const fixture = fileURLToPath(new URL("./testing/native-server.ts", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
interface FixtureState { callback?: { url?: string; token?: string; rootPromptHead?: string }; sessions: { id: string; parentID?: string }[]; prompts: number; promptModels?: unknown[]; promptVariants?: unknown[]; aborts: string[]; deleted: string[]; replies: string[]; pid: number; preparations?: number; abortPending?: number; deletesHeld?: number }
async function setup(options: Partial<OpenCodeOptions> = {}, extra: Partial<AdapterContext> = {}) {
  const root = await mkdtemp(join(tmpdir(), "sc-adapter-test-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const context: AdapterContext = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace"), ...extra };
  await mkdir(context.workspace);
  const settings: OpenCodeOptions = { command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig: config, ...options };
  const adapter = new OpenCodeAdapter(settings);
  cleanups.push(() => adapter.stop());
  await adapter.start(context);
  const state = async (): Promise<FixtureState> => JSON.parse(await readFile(join(context.home, "fake-native.json"), "utf8")) as FixtureState;
  return { adapter, context, settings, state };
}
async function until(check: () => Promise<boolean>): Promise<void> {
  const end = performance.now() + 2000;
  while (performance.now() < end) { if (await check()) return; await Bun.sleep(5); }
  throw new Error("fixture condition timed out");
}
// The native HTTP fixture ignores provider configuration; a router keeps the Adapter from short-circuiting
// prompts as provider_unset (the real no-provider path is covered below).
const fixtureRouter = { providerID: "router", baseURL: "http://127.0.0.1:1/v1", dataKey: "fixture-data-key", identityHeaders: (userid: string) => ({ "x-test-user": userid }) };
const config: ModelConfiguration = { revision: "one", source: "phase1-simplified", models: [{ id: "auto", context: 65536, output: 8192 }] };
type ReasoningEvent = Extract<AdapterEvent, { type: "assistant.reasoning.delta" | "assistant.reasoning.completed" | "subagent.reasoning.completed" }>;
const isReasoning = (event: AdapterEvent): event is ReasoningEvent =>
  event.type === "assistant.reasoning.delta" || event.type === "assistant.reasoning.completed" || event.type === "subagent.reasoning.completed";

describe("OpenCode Adapter component boundary (native HTTP fixture)", () => {
  test.each(["dev", "both", "dev-wal", "dev-shm"] as const)(
    "starts and serves new conversations with historical database state (%s), leaving old files untouched", async (variant) => {
      const root = await mkdtemp(join(tmpdir(), "sc-adapter-legacy-db-"));
      cleanups.push(() => rm(root, { force: true, recursive: true }));
      const context: AdapterContext = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
      const data = join(context.home, "opencode", "data", "opencode");
      await mkdir(data, { recursive: true });
      await mkdir(context.workspace);
      const suffix = variant === "dev-wal" ? "-wal" : variant === "dev-shm" ? "-shm" : "";
      const legacy = join(data, `opencode-dev.db${suffix}`);
      const stable = join(data, "opencode.db");
      await writeFile(legacy, "old conversations");
      if (variant === "both") await writeFile(stable, "new conversations");
      const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, router: fixtureRouter, modelConfig: config });
      cleanups.push(() => adapter.stop());
      expect(await adapter.start(context)).toMatchObject({ ready: true });
      const handle = await adapter.createThread();
      expect(await adapter.prompt(handle, { model: "auto", text: "new conversation" }, () => undefined))
        .toMatchObject({ status: "completed", reply: "reply: new conversation" });
      expect((await adapter.history(handle)).items.at(-1)?.content).toEqual([{ type: "text", text: "reply: new conversation", partRef: expect.any(String) }]);
      expect(await readFile(legacy, "utf8")).toBe("old conversations");
      if (variant === "both") expect(await readFile(stable, "utf8")).toBe("new conversations");
    },
  );
  test("fixture snapshot replacement preserves an open reader and publishes complete state to new readers", async () => {
    const { adapter, context, state } = await setup();
    const path = join(context.home, "fake-native.json");
    const previous = await readFile(path, "utf8");
    const reader = await open(path, "r");
    try {
      await adapter.createThread();
      expect(await reader.readFile("utf8")).toBe(previous);
      expect((await state()).sessions).toHaveLength(1);
      expect((await state()).prompts).toBe(0);
    } finally {
      await reader.close();
    }
  });
  test("empty startup/readiness makes no session or inference; stop is repeatable", async () => {
    const { adapter, state } = await setup();
    expect(await adapter.readiness()).toEqual({ ready: true, version: "fixture" });
    expect(await adapter.readiness()).toEqual({ ready: true, version: "fixture" });
    expect((await state()).prompts).toBe(0);
    expect((await state()).sessions).toEqual([]);
    await adapter.stop(); await adapter.stop();
    expect((await adapter.readiness()).ready).toBe(false);
  });
  test("text/tool/compaction/nested ownership, root-only reply/history and ordered event flush", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread({ title: "test" });
    const events: AdapterEvent[] = [];
    const input = "tool nested child summary";
    const outcome = await adapter.prompt(handle, { model: "auto", text: input }, async (event) => { await Promise.resolve(); events.push(event); });
    expect(outcome.status).toBe("completed");
    expect(outcome.reply).toBe(`reply: ${input}`);
    expect(outcome.model).toEqual({ providerID: "router", modelID: "auto" });
    expect(outcome.usage.complete).toBe(false);
    expect(outcome.usage.correlations.filter((item) => item.scope === "conversation")).toHaveLength(3);
    expect(events.filter((event) => event.type === "assistant.text.completed")).toHaveLength(1);
    expect(events.filter((event) => event.type === "tool.call.started" && event.tool === "bash")).toHaveLength(1);
    expect(events.filter((event) => event.type === "tool.call.completed" && event.tool === "bash")).toHaveLength(1);
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(2);
    const child = events.find((event) => event.type === "subagent.text.completed");
    const answer = events.find((event) => event.type === "assistant.text.completed");
    expect(child?.agentRef).not.toBe(answer?.agentRef);
    expect(events.filter((event) => event.type === "assistant.text.delta").map((event) => event.text).join("")).toBe(outcome.reply);
    expect(JSON.stringify(events)).not.toContain("SUMMARY_NOT_ANSWER");
    expect(JSON.stringify(events)).not.toContain('"sessionID"');
    const page = await adapter.history(handle);
    expect(JSON.stringify(page)).not.toContain("child result");
    expect(JSON.stringify(page)).not.toContain("SUMMARY_NOT_ANSWER");
    expect(page.items.map((item) => item.role)).toEqual(["user", "assistant", "assistant", "assistant"]);
    expect(page.items.map((item) => item.model)).toEqual([null, { providerID: "router", modelID: "auto" },
      { providerID: "router", modelID: "auto" }, { providerID: "router", modelID: "auto" }]);
    expect(page.nextCursor).toBe(null);
  });
  test("turn tokens count only this turn, never report missing usage as zero, and stay partial off success", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    const one = { input: 100, output: 20, reasoning: 5, cacheRead: 300, cacheWrite: 10 };
    expect((await adapter.prompt(handle, { model: "auto", text: "first" }, () => undefined)).tokens).toEqual({ ...one, complete: true });
    expect((await adapter.prompt(handle, { model: "auto", text: "second" }, () => undefined)).tokens).toEqual({ ...one, complete: true });
    expect((await adapter.prompt(handle, { model: "auto", text: "no-usage" }, () => undefined)).tokens).toBeNull();
    expect((await adapter.prompt(handle, { model: "auto", text: "tool partial-usage" }, () => undefined)).tokens).toEqual({ ...one, complete: false });
    expect((await adapter.prompt(handle, { model: "auto", text: "tool bad-usage" }, () => undefined)).tokens).toEqual({ ...one, complete: false });
    const failed = await adapter.prompt(handle, { model: "auto", text: "native-error" }, () => undefined);
    expect(failed.status).toBe("failed");
    expect(failed.tokens).toEqual({ ...one, complete: false });
  });
  test("attachments reach the agent as one synthetic file-reference part and return as history attachments", async () => {
    const { adapter, context } = await setup();
    const workspace = await realpath(context.workspace);
    const handle = await adapter.createThread();
    expect((await adapter.prompt(handle, { model: "auto", text: "summarize", attachments: ["reports/q3.pdf", "notes.md"] }, () => undefined)).status).toBe("completed");
    expect((await adapter.prompt(handle, { model: "auto", text: "plain", attachments: [] }, () => undefined)).status).toBe("completed");
    expect((await adapter.prompt(handle, { model: "auto", text: "", attachments: ["notes.md"] }, () => undefined)).status).toBe("completed");
    const native = JSON.parse(await readFile(join(context.home, "fake-native.json"), "utf8")) as
      { messages: Record<string, { info: { role: string }; parts: Record<string, unknown>[] }[]> };
    const sent = Object.values(native.messages).flat().filter((item) => item.info.role === "user")
      .map((item) => item.parts.map((part) => ({ text: part.text, synthetic: part.synthetic, metadata: part.metadata })));
    expect(sent).toEqual([
      [{ text: "summarize", synthetic: undefined, metadata: undefined }, {
        text: `[Attached files]\nThe user attached these workspace files to this message:\n- ${workspace}/reports/q3.pdf\n- ${workspace}/notes.md\nRead each one with the reader that matches its extension.`,
        synthetic: true, metadata: { superclaw_attachments: ["reports/q3.pdf", "notes.md"] },
      }],
      [{ text: "plain", synthetic: undefined, metadata: undefined }],
      [{ text: "", synthetic: undefined, metadata: undefined }, {
        text: `[Attached files]\nThe user attached these workspace files to this message:\n- ${workspace}/notes.md\nRead each one with the reader that matches its extension.`,
        synthetic: true, metadata: { superclaw_attachments: ["notes.md"] },
      }],
    ]);
    const users = (await adapter.history(handle)).items.filter((item) => item.role === "user").map((item) => item.content);
    expect(users).toEqual([
      [{ type: "text", text: "summarize", partRef: expect.any(String) }, { type: "attachments", paths: ["reports/q3.pdf", "notes.md"] }],
      [{ type: "text", text: "plain", partRef: expect.any(String) }],
      [{ type: "attachments", paths: ["notes.md"] }],
    ]);
    await expect(adapter.prompt(handle, { model: "auto", text: " " }, () => undefined)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(adapter.prompt(handle, { model: "auto", text: "bad", attachments: ["/etc/passwd"] }, () => undefined)).rejects.toMatchObject({ code: "invalid_input" });
  });
  test("Runtime's unattended mode reaches native text metadata, while the next interactive input has no marker", async () => {
    const { adapter, context } = await setup();
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "scheduled", unattended: true }, () => undefined);
    await adapter.prompt(handle, { model: "auto", text: "interactive" }, () => undefined);
    const native = JSON.parse(await readFile(join(context.home, "fake-native.json"), "utf8")) as
      { messages: Record<string, { info: { role: string }; parts: Record<string, unknown>[] }[]> };
    const sent = Object.values(native.messages).flat().filter((item) => item.info.role === "user")
      .map((item) => item.parts[0]);
    expect(sent).toMatchObject([{ text: "scheduled", metadata: { superclaw_unattended: true } }, { text: "interactive" }]);
    expect(sent[1]).not.toHaveProperty("metadata");
  });
  test("durable handles and backwards history pagination survive process replacement", async () => {
    const { adapter, context, settings } = await setup();
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "one" }, () => undefined);
    await adapter.prompt(handle, { model: "auto", text: "two" }, () => undefined);
    const expected = await adapter.history(handle);
    const items: HistoryMessage[] = [];
    let page = await adapter.history(handle, { limit: 1 });
    while (true) {
      items.unshift(...page.items);
      if (!page.nextCursor) break;
      page = await adapter.history(handle, { limit: 1, cursor: page.nextCursor });
    }
    expect(items).toEqual([...expected.items]);
    const other = await adapter.createThread();
    const cursor = (await adapter.history(handle, { limit: 1 })).nextCursor;
    if (!cursor) throw new Error("expected cursor");
    await expect(adapter.history(other, { cursor })).rejects.toMatchObject({ code: "invalid_handle" });
    await adapter.stop();
    const replacement = new OpenCodeAdapter(settings);
    cleanups.push(() => replacement.stop());
    await replacement.start(context);
    expect(await replacement.history(handle)).toEqual(expected);
    expect((await replacement.prompt(handle, { model: "auto", text: "three" }, () => undefined)).status).toBe("completed");
  });
  test("nested approval can be answered immediately, deny maps to reject, no Runtime timer", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    let ref: ApprovalRef | undefined;
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "auto", text: "nested child permission" }, async (event) => {
      events.push(event);
      if (event.type === "approval.requested") { ref = event.approvalRef; await adapter.replyApproval(ref, "deny"); }
    });
    expect(outcome.status).toBe("completed");
    expect((await state()).replies).toEqual(["reject"]);
    expect(events.filter((event) => event.type === "approval.resolved")).toHaveLength(1);
    expect(events.find((event) => event.type === "approval.requested")?.agentRef).not.toBe(events.find((event) => event.type === "assistant.text.completed")?.agentRef);
    if (!ref) throw new Error("missing approval");
    await expect(adapter.replyApproval(ref, "once")).rejects.toMatchObject({ code: "approval_closed" });
  });
  test("same-session overlap is rejected; another session still runs; cancellation never claims full stop", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    const running = adapter.prompt(handle, { model: "auto", text: "wait nested child" }, () => undefined);
    await until(async () => (await state()).sessions.length === 3);
    await expect(adapter.prompt(handle, { model: "auto", text: "overlap" }, () => undefined)).rejects.toMatchObject({ code: "busy" });
    const other = await adapter.createThread();
    expect((await adapter.prompt(other, { model: "auto", text: "independent" }, () => undefined)).status).toBe("completed");
    expect(await adapter.cancel(handle)).toEqual({ requested: true, stopped: false, reason: "native_ack_only" });
    const outcome = await running;
    expect(outcome.status).toBe("interrupted");
    expect(outcome.usage.correlations.length).toBeGreaterThan(0);
    expect(outcome.usage.complete).toBe(false);
    expect(new Set((await state()).aborts).size).toBe(3);
  });
  test("running deletion aborts descendants, suppresses late events and preserves workspace", async () => {
    const { adapter, context, state } = await setup();
    await writeFile(join(context.workspace, "keep.txt"), "keep");
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const running = adapter.prompt(handle, { model: "auto", text: "wait nested child" }, (event) => { events.push(event); });
    await until(async () => (await state()).sessions.length === 3);
    const result = await adapter.deleteThread(handle);
    const count = events.length;
    expect(result).toEqual({ deleted: true, executionStopped: "unconfirmed" });
    expect((await running).status).toBe("interrupted");
    expect((await state()).sessions).toEqual([]);
    expect(new Set((await state()).deleted).size).toBe(3);
    await expect(adapter.history(handle)).rejects.toMatchObject({ code: "not_found" });
    expect((await adapter.prompt(handle, { model: "auto", text: "do not recreate" }, () => undefined)).status).toBe("failed");
    expect(await adapter.deleteThread(handle)).toEqual(result);
    expect(events.length).toBe(count);
    expect(await readFile(join(context.workspace, "keep.txt"), "utf8")).toBe("keep");
  });
  test("execution signal causes native abort; already-aborted signal sends no prompt", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    expect((await adapter.prompt(handle, { model: "auto", text: "never sent" }, () => undefined, AbortSignal.abort())).status).toBe("interrupted");
    expect((await state()).prompts).toBe(0);
    const signal = new AbortController();
    const pending = adapter.prompt(handle, { model: "auto", text: "wait" }, () => undefined, signal.signal);
    await until(async () => (await state()).prompts === 1);
    signal.abort();
    expect((await pending).status).toBe("interrupted");
    expect((await state()).aborts).toHaveLength(1);
  });
  test("cancellation while native preparation is pending never sends a later prompt", async () => {
    const { adapter, context, state } = await setup({ environment: { FAKE_HOLD_PREPARATION: "1" } });
    const handle = await adapter.createThread();
    const signal = new AbortController();
    const pending = adapter.prompt(handle, { model: "auto", text: "must not run" }, () => undefined, signal.signal);
    await until(async () => (await state()).preparations === 1);
    signal.abort();
    await until(async () => (await state()).aborts.length > 0);
    await writeFile(join(context.home, "release-preparation"), "go");
    expect((await pending).status).toBe("interrupted");
    expect((await state()).prompts).toBe(0);
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(0);
  });
  test("a delayed abort cannot outlive its execution and hit the next input", async () => {
    const { adapter, context, state } = await setup({ environment: { FAKE_DELAY_ABORT: "1" } });
    const handle = await adapter.createThread();
    const signal = new AbortController();
    const pending = adapter.prompt(handle, { model: "auto", text: "wait" }, () => undefined, signal.signal);
    await until(async () => (await state()).prompts === 1);
    signal.abort();
    await until(async () => (await state()).abortPending === 1);
    await expect(adapter.prompt(handle, { model: "auto", text: "too early" }, () => undefined)).rejects.toMatchObject({ code: "busy" });
    await writeFile(join(context.home, "release-abort"), "go");
    expect((await pending).status).toBe("interrupted");
    const aborts = (await state()).aborts.length;
    expect((await adapter.prompt(handle, { model: "auto", text: "next input" }, () => undefined)).status).toBe("completed");
    expect((await state()).aborts.length).toBe(aborts);
  });
  test("without a router, prompts fail as provider_unset without a native request, and the thread stays usable", async () => {
    const { adapter, state } = await setup({ router: undefined, modelConfig: undefined });
    const handle = await adapter.createThread();
    for (const text of ["first", "follow-up"]) {
      expect(await adapter.prompt(handle, { model: "auto", text }, () => undefined)).toMatchObject({ status: "failed", error: { code: "provider_unset" }, reply: "" });
    }
    expect((await state()).prompts).toBe(0);
    expect(await adapter.deleteThread(handle)).toMatchObject({ deleted: true });
  });
  test("an invalid result leaves unknown native occupancy quarantined without retry or cancellation", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    expect(await adapter.prompt(handle, { model: "auto", text: "lost-response" }, () => undefined)).toMatchObject({ status: "interrupted", error: { code: "protocol_error" } });
    await expect(adapter.prompt(handle, { model: "auto", text: "must not join" }, () => undefined)).rejects.toMatchObject({ code: "native_state_unknown" });
    await expect(adapter.deleteThread(handle)).rejects.toMatchObject({ code: "deletion_unconfirmed" });
    expect((await state()).prompts).toBe(1);
    expect((await state()).aborts).toHaveLength(0);
    expect((await adapter.prompt(await adapter.createThread(), { model: "auto", text: "other root" }, () => undefined)).status).toBe("completed");
  });
  test("an async sink can delete its running conversation without waiting on itself", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    let deleted = false;
    const outcome = await adapter.prompt(handle, { model: "auto", text: "tool wait" }, async (event) => {
      if (event.type === "tool.call.started") { await adapter.deleteThread(handle); deleted = true; }
    });
    expect(deleted).toBe(true);
    expect(outcome.status).toBe("interrupted");
    expect((await state()).sessions).toHaveLength(0);
  });
  test("a slow accepting sink preserves transient event order and finishes before the outcome", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    let release!: () => void;
    let began!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const accepting = new Promise<void>((resolve) => { began = resolve; });
    const events: AdapterEvent[] = [];
    let finished = false;
    const pending = adapter.prompt(handle, { model: "auto", text: "tool summary" }, async (event) => {
      began(); await gate; events.push(event);
    }).then((outcome) => { finished = true; return outcome; });
    await accepting;
    expect(finished).toBe(false);
    release();
    expect((await pending).status).toBe("completed");
    expect(events.flatMap((event) => event.type === "context.compaction" ? [event.phase] : [])).toEqual(["started", "completed"]);
    expect(events.filter((event) => event.type === "assistant.text.completed")).toHaveLength(1);
  });
  test("a failing event consumer does not cancel native work or pretend events were delivered", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "complete" }, () => { throw new Error("disconnected consumer"); });
    expect(outcome).toMatchObject({ status: "interrupted", error: { code: "event_delivery_failed" } });
    expect((await state()).aborts).toEqual([]);
    expect((await adapter.history(handle)).items).toHaveLength(2);
  });
  test("native errors, wrong correlation and truncated final output are not successes", async () => {
    const { adapter } = await setup();
    for (const input of ["http-error", "native-error", "wrong-parent", "length"]) {
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: input }, () => undefined);
      expect(outcome.status).toBe("failed");
      if (outcome.status !== "completed") expect(outcome.error.message).not.toContain("secret");
    }
  });
  test("length has a dedicated failure code, including empty replies and completed tool effects", async () => {
    const { adapter } = await setup();
    for (const input of ["length", "length-empty", "tool length"]) {
      const events: AdapterEvent[] = [];
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: input }, (event) => { events.push(event); });
      expect(outcome.status).toBe("failed");
      if (outcome.status === "completed") throw new Error("Truncated reply must not complete");
      expect(outcome.error.code).toBe("generation_budget_exceeded");
      expect(outcome.tokens?.complete).toBe(false);
      expect(outcome.reply).toBe(input === "length-empty" ? "" : `reply: ${input}`);
      if (input === "tool length") {
        expect(events.some((event) => event.type === "tool.call.completed" && event.output === "tool output")).toBe(true);
      }
    }
  });
  test("native errors and invalid correlation take precedence over length; other incomplete replies remain generic", async () => {
    const { adapter } = await setup();
    for (const [input, code] of [
      ["length-context-error", "context_exceeded"], ["length-native-error", "execution_failed"],
      ["length-wrong-parent", "incomplete_reply"], ["unknown-finish", "incomplete_reply"], ["empty-stop", "incomplete_reply"],
    ] as const) {
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: input }, () => undefined);
      expect(outcome.status).toBe("failed");
      if (outcome.status === "completed") throw new Error("Incomplete reply must not complete");
      expect(outcome.error.code).toBe(code);
      expect(outcome.error.message).not.toContain("secret");
    }
  });
  test("a failed compaction ends the turn with context_exceeded and leaves the thread usable", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const failed = await adapter.prompt(handle, { model: "auto", text: "failed-summary" }, (event) => { events.push(event); });
    expect(failed.status).toBe("failed");
    if (failed.status === "completed") throw new Error("A failed compaction must not complete");
    expect(failed.error.code).toBe("context_exceeded");
    expect(failed.error.message).not.toContain("secret");
    expect(events.flatMap((event) => event.type === "context.compaction" ? [event.phase] : [])).toEqual(["started"]);
    const next = await adapter.prompt(handle, { model: "auto", text: "after failure" }, () => undefined);
    expect(next.status).toBe("completed");
  });
  test("a failed summary with an unclaimed parent remains incomplete and quarantines the thread", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    const failed = await adapter.prompt(handle, { model: "auto", text: "failed-summary-wrong-parent" }, () => undefined);
    expect(failed).toMatchObject({ status: "failed", error: { code: "incomplete_reply" } });
    await expect(adapter.prompt(handle, { model: "auto", text: "after failure" }, () => undefined))
      .rejects.toMatchObject({ code: "native_state_unknown" });
  });
  test("old descendant activity and uncorrelated session errors do not become the next input's events", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "nested child" }, () => undefined);
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "auto", text: "old-task-noise" }, (event) => { events.push(event); });
    expect(outcome.status).toBe("completed");
    expect(outcome.usage.correlations.filter((item) => item.scope === "conversation")).toHaveLength(1);
    expect(events.some((event) => event.type === "subagent.started" || event.type === "subagent.text.completed" || event.type === "approval.requested")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("OLD_TASK_NOT_CURRENT");
  });
  test("known router key is redacted even across single-character deltas and in tool input", async () => {
    const { adapter } = await setup({ modelConfig: config, router: { providerID: "router", baseURL: "http://127.0.0.1:1/v1", dataKey: "fake-data-key", identityHeaders: (userid) => ({ "x-test-user": userid }) } });
    const events: AdapterEvent[] = [];
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "echo-key tool" }, (event) => { events.push(event); });
    expect(outcome.reply).toBe("before [REDACTED] after");
    expect(events.filter((event) => event.type === "assistant.text.delta").map((event) => event.text).join("")).toBe(outcome.reply);
    expect(events.find((event) => event.type === "tool.call.started")).toMatchObject({ input: { command: "echo [REDACTED]" } });
    expect(JSON.stringify(events)).not.toContain("fake-data-key");
    const toolPart = events.find((event) => event.type === "trace.part" && event.content.type === "tool");
    if (toolPart?.type !== "trace.part") throw new Error("missing tool trace part");
    const traced = await adapter.traceMessage(handle, toolPart.agentRef, toolPart.messageRef);
    expect(traced.parts.find((part) => part.content.type === "tool")?.content).toMatchObject({ input: { command: "echo [REDACTED]" } });
    expect(traced.finishReason).toEqual(expect.any(String));
  });
  test("a traced call carries its requested effort, first output time and error; its tools whether they were cut and how they failed", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    await adapter.prompt(handle, { model: "auto", text: "tool facts" }, (event) => { events.push(event); });
    const toolPart = events.find((event) => event.type === "trace.part" && event.content.type === "tool");
    if (toolPart?.type !== "trace.part") throw new Error("missing tool trace part");
    const traced = await adapter.traceMessage(handle, toolPart.agentRef, toolPart.messageRef);
    expect(traced).toMatchObject({ reasoningEffort: "high", firstOutputMs: 250, callError: null });
    expect(traced.parts.flatMap((part) => part.content.type === "tool" ? [[part.content.tool, part.content.errorKind, part.content.outputTruncated]] : []))
      .toEqual([["bash", null, null], ["bash", "interrupted", null], ["read", "invalid_input", null], ["bash", "failed", null], ["grep", null, true], ["grep", null, false]]);
    const traceOf = async (text: string) => {
      const seen: AdapterEvent[] = [];
      await adapter.prompt(handle, { model: "auto", text }, (event) => { seen.push(event); });
      const found = seen.find((event) => event.type === "trace.part" && event.content.type === "tool");
      if (found?.type !== "trace.part") throw new Error("missing tool trace part");
      return adapter.traceMessage(handle, found.agentRef, found.messageRef);
    };
    expect(await traceOf("tool facts inherit")).toMatchObject({ reasoningEffort: null, firstOutputMs: 250 });
    // Only a tool part: no model output to time.
    expect(await traceOf("tool")).toMatchObject({ reasoningEffort: null, firstOutputMs: null });
    const failing: AdapterEvent[] = [];
    await adapter.prompt(handle, { model: "auto", text: "native-error" }, (event) => { failing.push(event); });
    const reply = failing.find((event) => event.type === "trace.part" && event.role === "assistant");
    if (reply?.type !== "trace.part") throw new Error("missing reply trace part");
    const failed = await adapter.traceMessage(handle, reply.agentRef, reply.messageRef);
    expect(failed).toMatchObject({ reasoningEffort: null, callError: { code: "execution_failed" } });
    expect(JSON.stringify(failed)).not.toContain("secret-native-error");
  });
  test.each([[undefined], ["1"]])("a child's outcome is read over one delegation's span, bounded by the next start and the read cap (page %s)", async (page) => {
    const { adapter } = await setup(page ? { environment: { FAKE_MESSAGE_PAGE: page } } : {});
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    await adapter.prompt(handle, { model: "auto", text: "child" }, (event) => { events.push(event); });
    await adapter.prompt(handle, { model: "auto", text: "resume child fails" }, (event) => { events.push(event); });
    const starts = [...new Map(events.flatMap((event) => event.type === "trace.part" && event.role === "user" && event.delegationCallRef
      ? [[event.messageRef, event] as const] : [])).values()];
    expect(starts).toHaveLength(2);
    const [first, second] = starts as [typeof starts[number], typeof starts[number]];
    expect(second.agentRef).toBe(first.agentRef);
    const usage = { input: 100, output: 20, reasoning: 5, cacheRead: 300, cacheWrite: 10, complete: true };
    expect(await adapter.childOutcome(handle, first.agentRef, first.messageRef, [second.messageRef], 1000))
      .toEqual({ outcome: "completed", error: null, tokens: usage });
    const failed = await adapter.childOutcome(handle, first.agentRef, second.messageRef, [first.messageRef], 1000);
    expect(failed).toMatchObject({ outcome: "failed", error: { code: "execution_failed" }, tokens: usage });
    expect(JSON.stringify(failed)).not.toContain("secret-child-error");
    // Without the bound, the first span would end on the second delegation's failed answer.
    expect(await adapter.childOutcome(handle, first.agentRef, first.messageRef, [], 1000)).toMatchObject({ outcome: "failed" });
    // The start lies beyond the newest message the cap allows.
    expect(await adapter.childOutcome(handle, first.agentRef, first.messageRef, [second.messageRef], 3))
      .toEqual({ outcome: "unfinished", error: null, tokens: null });
    const other = await adapter.createThread();
    await expect(adapter.childOutcome(other, first.agentRef, first.messageRef, [], 1000)).rejects.toMatchObject({ code: "invalid_handle" });
  });
  test("a child read stops with a protocol error when the native list repeats its cursor", async () => {
    const { adapter, context } = await setup({ environment: { FAKE_MESSAGE_PAGE: "1" } });
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    await adapter.prompt(handle, { model: "auto", text: "child" }, (event) => { events.push(event); });
    // The resumed delegation puts the first start beyond the first two one-message pages.
    await adapter.prompt(handle, { model: "auto", text: "resume child fails" }, () => {});
    const start = events.find((event) => event.type === "trace.part" && event.role === "user" && event.delegationCallRef);
    if (start?.type !== "trace.part") throw new Error("missing delegation start");
    await writeFile(join(context.home, "repeat-cursor"), "go");
    await expect(adapter.childOutcome(handle, start.agentRef, start.messageRef, [], 1000)).rejects.toMatchObject({ code: "protocol_error" });
  });
  test("reasoning parts become reasoning events apart from the reply; a sub-agent's only on completion, a summary's never", async () => {
    const { adapter } = await setup({ router: { ...fixtureRouter, dataKey: "fake-data-key" } });
    const events: AdapterEvent[] = [];
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "reasoning child summary echo-key" }, (event) => { events.push(event); });
    expect(outcome.status).toBe("completed");
    expect(outcome.reply).toBe("before [REDACTED] after");
    const reasoning = events.filter(isReasoning);
    const completed = reasoning.filter((event) => event.type === "assistant.reasoning.completed");
    // The empty part emits nothing; the summary's reasoning never appears.
    expect(completed.map((event) => event.text)).toEqual(["ROOT_REASONING_TEXT", "saw [REDACTED] here"]);
    for (const done of completed) {
      const deltas = reasoning.filter((event) => event.type === "assistant.reasoning.delta" && event.partRef === done.partRef);
      expect(deltas.map((event) => event.text).join("")).toBe(done.text);
      expect(reasoning.findLastIndex((event) => event.partRef === done.partRef)).toBe(reasoning.indexOf(done));
    }
    const text = events.find((event) => event.type === "assistant.text.completed");
    if (text?.type !== "assistant.text.completed") throw new Error("missing root text");
    expect(completed[0]).toMatchObject({ messageRef: text.messageRef, agentRef: text.agentRef });
    expect(completed[0]?.partRef).not.toBe(text.partRef);
    // The sub-agent's part: one completion under the child's agentRef, no delta.
    const child = events.find((event) => event.type === "subagent.text.completed");
    const childReasoning = reasoning.filter((event) => event.type === "subagent.reasoning.completed");
    expect(childReasoning.map((event) => [event.agentRef, event.text])).toEqual([[child?.agentRef ?? "missing child", "CHILD_REASONING"]]);
    expect(child?.agentRef).not.toBe(text.agentRef);
    expect(reasoning.filter((event) => event.agentRef === child?.agentRef && event.type !== "subagent.reasoning.completed")).toEqual([]);
    expect(JSON.stringify(events.filter((event) => !isReasoning(event)))).not.toMatch(/REASONING|fake-data-key/);
    expect(JSON.stringify(events)).not.toMatch(/SUMMARY_REASONING|fake-data-key/);
    expect(JSON.stringify(await adapter.history(handle))).not.toContain("REASONING");
  });
  test("a reasoning part whose text stops extending the streamed text ends its events, not the turn", async () => {
    const { adapter } = await setup();
    const events: AdapterEvent[] = [];
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "reasoning rewrite" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "reply: reasoning rewrite" });
    const reasoning = events.filter(isReasoning);
    // The rewritten part sends no completion and no rewritten text; the next part is unaffected.
    expect(JSON.stringify(reasoning)).not.toContain("REWRITTEN");
    expect(reasoning.filter((event) => event.type === "assistant.reasoning.completed").map((event) => event.text)).toEqual(["ROOT_REASONING_TEXT"]);
  });
  test("a reasoning part open at cancellation completes at most once and stays out of the partial reply", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const running = adapter.prompt(handle, { model: "auto", text: "wait reasoning" }, (event) => { events.push(event); });
    // Streaming redaction holds back a short open part's tail, so wait for the fixture to have written it.
    await until(async () => JSON.stringify(await state()).includes("PARTIAL_THOUGHT"));
    await adapter.cancel(handle);
    const outcome = await running;
    await until(async () => (await state()).aborts.length > 0);
    expect(outcome.status).toBe("interrupted");
    expect(outcome.reply).not.toContain("THOUGHT");
    const reasoning = events.filter(isReasoning);
    const completed = reasoning.filter((event) => event.type === "assistant.reasoning.completed");
    // The fixture closes the part during cleanup, as the pin does, before the aborted reply.
    expect(completed.map((event) => event.text)).toEqual(["PARTIAL_THOUGHT"]);
    expect(reasoning.at(-1)).toBe(completed[0]);
  });

  test("LRM failure messages use the known-secret redaction in outcomes and history", async () => {
    const { adapter } = await setup({ modelConfig: config, router: { providerID: "router", baseURL: "http://127.0.0.1:1/v1",
      dataKey: "fake-data-key", identityHeaders: () => ({}) } });
    const handle = await adapter.createThread();
    const error = { code: "upstream_auth", message: "Rejected [REDACTED]" } as const;
    expect(await adapter.prompt(handle, { model: "auto", text: "lrm-error-key" }, () => undefined))
      .toMatchObject({ status: "failed", error });
    expect((await adapter.history(handle)).items.find((item) => item.role === "assistant")?.error).toEqual(error);
  });
  test("changed windows explicitly remain unapplied without disposing an active execution", async () => {
    const { adapter, state } = await setup({ modelConfig: config, router: { providerID: "router", baseURL: "http://127.0.0.1:1/v1", dataKey: "fake-data-key", identityHeaders: (userid) => ({ "x-test-user": userid }) } });
    const handle = await adapter.createThread();
    const pending = adapter.prompt(handle, { model: "auto", text: "wait" }, () => undefined);
    await until(async () => (await state()).prompts === 1);
    expect(await adapter.applyModelConfig({ revision: "two", source: "trusted", models: [{ id: "auto", context: 32768, output: 4096 }] })).toMatchObject({ status: "not_applied", reason: "non_disruptive_reload_unavailable" });
    expect((await state()).aborts).toEqual([]);
    expect((await adapter.readiness()).ready).toBe(true);
    await adapter.cancel(handle); await pending;
  });
  test("each input sends its own model and reports it back, switching within one conversation", async () => {
    const both = { ...config, models: [{ id: "local-model", context: 65536, output: 8192 }, { id: "auto", context: 65536, output: 8192 }] };
    const { adapter, state } = await setup({ modelConfig: both });
    const handle = await adapter.createThread();
    expect((await adapter.prompt(handle, { model: "local-model", text: "one" }, () => undefined)).model)
      .toEqual({ providerID: "router", modelID: "local-model" });
    expect((await adapter.prompt(handle, { model: "auto", text: "two" }, () => undefined)).model)
      .toEqual({ providerID: "router", modelID: "auto" });
    expect((await state()).promptModels).toEqual([{ providerID: "router", modelID: "local-model" }, { providerID: "router", modelID: "auto" }]);
  });
  test("an input's reasoning effort is sent as the native variant; without one no variant is sent", async () => {
    const { adapter, state } = await setup();
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "one", reasoningEffort: "high" }, () => undefined);
    await adapter.prompt(handle, { model: "auto", text: "two" }, () => undefined);
    await adapter.prompt(handle, { model: "auto", text: "three", reasoningEffort: "model_default" }, () => undefined);
    expect((await state()).promptVariants).toEqual(["high", null, "model_default"]);
  });
  test("a model outside the configured models fails without posting a prompt or falling back", async () => {
    const partial = { ...config,
      models: [{ id: "local-model", context: 65536, output: 8192 }] };
    const { adapter, state } = await setup({ modelConfig: partial });
    const handle = await adapter.createThread();
    for (const model of ["auto", "cloud-model"]) {
      await expect(adapter.prompt(handle, { model, text: "hi" }, () => undefined)).rejects.toMatchObject({ code: "model_unavailable" });
    }
    expect((await state()).prompts).toBe(0);
    expect((await adapter.prompt(handle, { model: "local-model", text: "hi" }, () => undefined)).status).toBe("completed");
  });
  test("without a model configuration every input is model_unavailable", async () => {
    const { adapter, state } = await setup({ modelConfig: undefined });
    await expect(adapter.prompt(await adapter.createThread(), { model: "auto", text: "hi" }, () => undefined))
      .rejects.toMatchObject({ code: "model_unavailable" });
    expect((await state()).prompts).toBe(0);
  });
  test("native event disconnect is fatal, without stream reconnect or prompt retry", async () => {
    const { adapter, state } = await setup();
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "wait disconnect" }, () => undefined);
    expect(outcome).toMatchObject({ status: "interrupted", error: { code: "event_stream_lost" } });
    expect((await adapter.failure).code).toBe("event_stream_lost");
    expect((await adapter.readiness()).ready).toBe(false);
    expect((await state()).prompts).toBe(1);
  });
  test("an unknown native event is ignored without becoming a public plugin event or losing execution", async () => {
    const { adapter } = await setup();
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "extra-native-event" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "reply: extra-native-event" });
    expect(events.filter((event) => event.type === "assistant.text.completed")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("fixture.plugin.notice");
    expect(JSON.stringify(events)).not.toContain("NOT_A_PUBLIC_EVENT");
    expect((await adapter.readiness()).ready).toBe(true);
  });
  test("a live process with failing native health never becomes ready", async () => {
    await expect(setup({ startupMs: 250, environment: { FAKE_NO_HEALTH: "1" } })).rejects.toMatchObject({ code: "startup_timeout" });
  });
  test("stop during startup cannot leave a late unannounced native child", async () => {
    const root = await mkdtemp(join(tmpdir(), "sc-adapter-start-race-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
    await mkdir(context.workspace);
    const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 10000, environment: { FAKE_HOLD_ANNOUNCEMENT: "1" } });
    cleanups.push(() => adapter.stop());
    const starting = adapter.start(context).catch((error: unknown) => error);
    let pid = 0;
    await until(async () => {
      try { pid = (JSON.parse(await readFile(join(context.home, "fake-native.json"), "utf8")) as FixtureState).pid; return pid > 0; }
      catch { return false; }
    });
    await adapter.stop();
    expect(await starting).toMatchObject({ code: "execution_interrupted" });
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await adapter.readiness()).ready).toBe(false);
  });
  test("stop before startup filesystem preparation finishes prevents any spawn", async () => {
    const root = await mkdtemp(join(tmpdir(), "sc-adapter-start-race-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
    await mkdir(context.workspace);
    const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture] });
    cleanups.push(() => adapter.stop());
    const starting = adapter.start(context).catch((error: unknown) => error);
    await adapter.stop();
    expect(await starting).toMatchObject({ code: "execution_interrupted" });
    await expect(readFile(join(context.home, "fake-native.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  test("schedule callbacks: the process is given the channel, and a session is resolved to its root thread and told from a subagent's", async () => {
    const channel = new AgentCallbackChannel();
    cleanups.push(async () => channel.close());
    const calls: { thread: string; delegated: boolean; action: string }[] = [];
    const schedules: ScheduleOperations = async (caller, request) => {
      calls.push({ thread: caller.thread, delegated: caller.delegated, action: RuntimeScheduleOperationSchema.parse(request).action });
      return { status: "ok", response: { action: "list", now: "2026-11-03 09:00", timezone: "UTC", items: [] } };
    };
    const { adapter, state } = await setup({ callbackChannel: channel }, { schedules });
    const url = channel.listen();
    expect((await state()).callback).toEqual({ url, token: channel.token });
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "tool nested child summary" }, () => undefined);
    const sessions = (await state()).sessions;
    const root = sessions.find((session) => !session.parentID)!;
    const deepest = sessions.find((session) => sessions.some((other) => other.id === session.parentID && other.parentID))!;
    const post = (session: string) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${channel.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "list", session_id: session }) });
    expect((await post(root.id)).status).toBe(200);
    expect((await post(deepest.id)).status).toBe(200); // a subagent of a subagent still resolves to the same root
    expect((await post("ses_unknown")).status).toBe(404);
    expect(calls).toEqual([{ thread: handle, delegated: false, action: "list" }, { thread: handle, delegated: true, action: "list" }]);
    await adapter.stop();
    expect((await post(root.id)).status).toBe(503);
  });
  test("the callback token the agent can read from its environment is redacted from its output", async () => {
    const channel = new AgentCallbackChannel();
    cleanups.push(async () => channel.close());
    const schedules: ScheduleOperations = async () => { throw new Error("not called"); };
    const { adapter } = await setup({ callbackChannel: channel }, { schedules });
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "echo-callback-token" }, () => undefined);
    expect(outcome.reply).toBe("before [REDACTED] after");
  });
  test("without schedule operations in the start context the process is given no callback", async () => {
    const channel = new AgentCallbackChannel();
    cleanups.push(async () => channel.close());
    const { state } = await setup({ callbackChannel: channel });
    expect((await state()).callback).toEqual({});
  });

  describe("short-term memory callbacks", () => {
    const memory: MemoryOperations = async () => ({ status: "rejected", code: "not_found", message: "not called" });
    const MAIN_PROMPT_HEAD = "<!-- SPDX-License-Identifier: Apache-2.0 -->"; // the first line of the mock profile's main prompt
    const snapshot = "<short_term_memory>\nThe user is vegetarian.\n</short_term_memory>";
    function channelAndProfile() {
      const channel = new AgentCallbackChannel();
      cleanups.push(async () => channel.close());
      const profile = mkdtemp(join(tmpdir(), "sc-memory-profile-")).then(async (root) => { cleanups.push(() => rm(root, { force: true, recursive: true })); return mockPro(root); });
      return { channel, profile };
    }
    const snapshotOf = async (url: string, token: string, session: string): Promise<string | null> => {
      const response = await fetch(`${url}memory/snapshot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ session_id: session }) });
      expect(response.status).toBe(200);
      return ((await response.json()) as { snapshot: string | null }).snapshot;
    };
    const logs = (): string[] => {
      const lines: string[] = [];
      const previous = setLogSink((line) => { if (line.includes("memory.")) lines.push(line); });
      cleanups.push(async () => { setLogSink(previous); });
      return lines;
    };

    test("the process is given the channel and the first line of the main agent's prompt, also when only memory operations are offered", async () => {
      const { channel, profile } = channelAndProfile();
      const lines = logs();
      const { state } = await setup({ callbackChannel: channel, profile: await profile }, { memory });
      expect((await state()).callback).toEqual({ url: channel.listen(), token: channel.token, rootPromptHead: MAIN_PROMPT_HEAD });
      expect(lines).toEqual([]);
    });

    test("without a profile there is no line to give, which is warned about, and the callback is still given; without memory operations nothing is asked of the profile", async () => {
      const { channel } = channelAndProfile();
      const lines = logs();
      const { state } = await setup({ callbackChannel: channel }, { memory });
      expect((await state()).callback).toEqual({ url: channel.listen(), token: channel.token });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("WARN");
      expect(lines[0]).toContain("memory.root_prompt_unresolved");
      expect(lines[0]).toContain("reason=no_profile");

      lines.length = 0;
      const other = channelAndProfile();
      const schedules: ScheduleOperations = async () => { throw new Error("not called"); };
      const { state: scheduleOnly } = await setup({ callbackChannel: other.channel }, { schedules });
      expect((await scheduleOnly()).callback).toEqual({ url: other.channel.listen(), token: other.channel.token });
      expect(lines).toEqual([]);
    });

    test("the snapshot is that of the turn running in a root session: no other session gets it, and nothing is kept after the turn", async () => {
      const { channel, profile } = channelAndProfile();
      const { adapter, state } = await setup({ callbackChannel: channel, profile: await profile }, { memory });
      const url = channel.listen();
      const handle = await adapter.createThread();
      expect(await snapshotOf(url, channel.token, "ses_unknown")).toBeNull();

      const running = adapter.prompt(handle, { model: "auto", text: "child nested wait", memory: snapshot }, () => undefined);
      await until(async () => (await state()).sessions.length >= 3);
      const sessions = (await state()).sessions;
      const root = sessions.find((session) => !session.parentID)!;
      const child = sessions.find((session) => session.parentID === root.id)!;
      const deepest = sessions.find((session) => session.parentID === child.id)!;
      expect(await snapshotOf(url, channel.token, root.id)).toBe(snapshot);
      for (const other of [child.id, deepest.id, "ses_unknown"]) expect(await snapshotOf(url, channel.token, other)).toBeNull();
      await adapter.cancel(handle);
      await running;
      expect(await snapshotOf(url, channel.token, root.id)).toBeNull();

      // A turn with no notes has none, and one after it is not given the earlier turn's.
      const bare = adapter.prompt(handle, { model: "auto", text: "wait" }, () => undefined);
      await until(async () => (await state()).prompts === 2);
      expect(await snapshotOf(url, channel.token, root.id)).toBeNull();
      await adapter.cancel(handle);
      await bare;
    });

    test("a turn that fails leaves no snapshot behind, and a snapshot never reaches the native process, the history or the reply", async () => {
      const { channel, profile } = channelAndProfile();
      const { adapter, state } = await setup({ callbackChannel: channel, profile: await profile }, { memory });
      const url = channel.listen();
      const failing = await adapter.createThread();
      const failed = await adapter.prompt(failing, { model: "auto", text: "http-error", memory: snapshot }, () => undefined);
      expect(failed.status).toBe("failed");
      const handle = await adapter.createThread();
      const outcome = await adapter.prompt(handle, { model: "auto", text: "hello", memory: snapshot }, () => undefined);
      expect(outcome.status).toBe("completed");
      expect(outcome.reply).toBe("reply: hello");
      const sessions = (await state()).sessions;
      expect(sessions).toHaveLength(2);
      for (const session of sessions) expect(await snapshotOf(url, channel.token, session.id)).toBeNull();
      expect(JSON.stringify(await state())).not.toContain("vegetarian");
      expect(JSON.stringify((await adapter.history(handle)).items)).not.toContain("vegetarian");
    });

    test("a completed turn whose snapshot the plugin never asked for is reported once for the process, and a turn given none is not", async () => {
      const { channel, profile } = channelAndProfile();
      const lines = logs();
      const { adapter } = await setup({ callbackChannel: channel, profile: await profile }, { memory });
      const handle = await adapter.createThread();
      // The fixture process runs no plugin, so nothing ever asks: the notes reached no model call of either turn.
      for (const text of ["first", "second"]) {
        expect((await adapter.prompt(handle, { model: "auto", text, memory: snapshot }, () => undefined)).status).toBe("completed");
      }
      expect(lines.filter((line) => line.includes("memory.snapshot_unused"))).toHaveLength(1);
      expect(lines[0]).toContain("WARN");

      lines.length = 0;
      const bare = channelAndProfile();
      const other = await setup({ callbackChannel: bare.channel, profile: await bare.profile }, { memory });
      expect((await other.adapter.prompt(await other.adapter.createThread(), { model: "auto", text: "third" }, () => undefined)).status).toBe("completed");
      expect(lines).toEqual([]);
    });

    test("a turn the plugin did ask about is not reported", async () => {
      const { channel, profile } = channelAndProfile();
      const lines = logs();
      const { adapter, context, state } = await setup({ callbackChannel: channel, profile: await profile,
        environment: { FAKE_HOLD_PREPARATION: "1" } }, { memory });
      const handle = await adapter.createThread();
      const running = adapter.prompt(handle, { model: "auto", text: "held", memory: snapshot }, () => undefined);
      await until(async () => ((await state()).preparations ?? 0) === 1);
      expect(await snapshotOf(channel.listen(), channel.token, (await state()).sessions[0]!.id)).toBe(snapshot);
      await writeFile(join(context.home, "release-preparation"), "go");
      expect((await running).status).toBe("completed");
      expect(lines).toEqual([]);
    });

    test("a replacement process finds the same address and token, and serves the snapshot of its own turn; between the two the snapshot is unavailable, said once", async () => {
      const { channel, profile } = channelAndProfile();
      const lines = logs();
      const resolved = await profile;
      const first = await setup({ callbackChannel: channel, profile: resolved }, { memory });
      const { url, token } = (await first.state()).callback!;
      await first.adapter.stop();
      const ask = async () => (await fetch(`${url}memory/snapshot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ session_id: "ses_any" }) })).status;
      expect(await ask()).toBe(503);
      expect(await ask()).toBe(503);
      expect(lines.filter((line) => line.includes("memory.snapshot_unavailable"))).toHaveLength(1);

      const second = await setup({ callbackChannel: channel, profile: resolved }, { memory });
      expect((await second.state()).callback).toEqual({ url, token, rootPromptHead: MAIN_PROMPT_HEAD });
      const handle = await second.adapter.createThread();
      const running = second.adapter.prompt(handle, { model: "auto", text: "wait", memory: snapshot }, () => undefined);
      await until(async () => (await second.state()).prompts === 1);
      expect(await snapshotOf(url!, token!, (await second.state()).sessions[0]!.id)).toBe(snapshot);
      await second.adapter.cancel(handle);
      await running;
    });
  });

  test("trimming a thread deletes the root messages before the cut, keeps the later turns whole, and refuses while a turn runs", async () => {
    const { adapter } = await setup();
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "first" }, () => undefined);
    await adapter.prompt(handle, { model: "auto", text: "second summary" }, () => undefined); // with a compaction pair
    await Bun.sleep(2);
    const cut = Date.now();
    await adapter.prompt(handle, { model: "auto", text: "third" }, () => undefined);
    expect(await adapter.trimThread(handle, cut)).toBe(true);
    const texts = (await adapter.history(handle)).items.flatMap((item) => item.content.flatMap((part) => part.type === "text" ? [part.text] : []));
    expect(texts).toEqual(["third", "reply: third"]);
    expect(await adapter.trimThread(handle, cut)).toBe(true); // nothing left to cut

    const running = adapter.prompt(handle, { model: "auto", text: "wait" }, () => undefined);
    await until(async () => (await adapter.history(handle)).items.some((item) => item.content.some((part) => part.type === "text" && part.text === "wait")));
    await expect(adapter.trimThread(handle, Date.now())).rejects.toMatchObject({ code: "busy" });
    await adapter.cancel(handle);
    await running;
  });

  const textsOf = async (adapter: OpenCodeAdapter, handle: Awaited<ReturnType<OpenCodeAdapter["createThread"]>>): Promise<string[]> =>
    (await adapter.history(handle)).items.flatMap((item) => item.content.flatMap((part) => part.type === "text" ? [part.text] : []));

  test("a trim that fails midway has deleted the oldest messages first, so the rest is unbroken", async () => {
    const { adapter } = await setup({ environment: { FAKE_FAIL_MESSAGE_DELETE_AFTER: "2" } });
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "one" }, () => undefined);
    await adapter.prompt(handle, { model: "auto", text: "two" }, () => undefined);
    await Bun.sleep(2);
    const cut = Date.now();
    await adapter.prompt(handle, { model: "auto", text: "three" }, () => undefined);
    await expect(adapter.trimThread(handle, cut)).rejects.toThrow();
    expect(await textsOf(adapter, handle)).toEqual(["two", "reply: two", "three", "reply: three"]);
  });

  test("a prompt for a thread that is being trimmed starts once the trim has ended", async () => {
    const { adapter, context, state } = await setup({ environment: { FAKE_HOLD_MESSAGE_DELETE: "1" } });
    const handle = await adapter.createThread();
    await adapter.prompt(handle, { model: "auto", text: "one" }, () => undefined);
    await Bun.sleep(2);
    const cut = Date.now();
    await adapter.prompt(handle, { model: "auto", text: "two" }, () => undefined);
    const trim = adapter.trimThread(handle, cut);
    await until(async () => ((await state()).deletesHeld ?? 0) > 0);
    await expect(adapter.trimThread(handle, cut)).rejects.toMatchObject({ code: "busy" });
    const prompts = (await state()).prompts;
    const next = adapter.prompt(handle, { model: "auto", text: "three" }, () => undefined);
    await Bun.sleep(50);
    expect((await state()).prompts).toBe(prompts);
    await writeFile(join(context.home, "release-message-delete"), "go");
    expect(await trim).toBe(true);
    expect((await next).status).toBe("completed");
    expect(await textsOf(adapter, handle)).toEqual(["two", "reply: two", "three", "reply: three"]);
  });
});
