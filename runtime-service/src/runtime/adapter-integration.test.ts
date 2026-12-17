// SPDX-License-Identifier: Apache-2.0
// Runs the real Adapter against its native HTTP fixture, not an OpenCode pin.
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeAgentEventSchema, RuntimeHistoryPageSchema, RuntimeTracePageSchema, RuntimeTurnFinishedEventSchema, RuntimeTurnSchema, type RuntimeAgentEvent } from "@superclaw/contracts";
import { OpenCodeAdapter } from "../adapter/opencode/adapter";
import { AdapterError } from "../adapter/errors";
import type { AgentAdapter, ModelConfiguration } from "../adapter/types";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeStore } from "./store";
import { WorkspaceFiles } from "./files";

// The native HTTP fixture ignores provider configuration; a router keeps prompts from short-circuiting as provider_unset.
const fixtureRouter = { providerID: "router", baseURL: "http://127.0.0.1:1/v1", dataKey: "fixture-data-key", identityHeaders: (userid: string) => ({ "x-test-user": userid }) };
const modelConfig: ModelConfiguration = { revision: "fixture", source: "phase1-simplified", models: [{ id: "auto", context: 65536, output: 8192 }] };

function serve(store: RuntimeStore, execution: RuntimeExecution, adapter: AgentAdapter) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: runtimeHttp({ store, execution,
    token: "test-token", userid: "test-user", bootId: "boot", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() }) });
  return { server, send: (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    headers: { authorization: "Bearer test-token" },
  }) };
}

test("Runtime submits, streams, persists and deletes through the real Adapter seam", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-adapter-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig });
  let store: RuntimeStore | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await mkdir(context.workspace);
    expect((await adapter.start(context)).ready).toBe(true);
    store = new RuntimeStore(context.home);
    const runtime = new RuntimeExecution(store, adapter, "boot");
    const client = serve(store, runtime, adapter);
    server = client.server;
    const input = "tool nested child summary";
    const turn = runtime.submit(input, undefined, "auto", "key");
    expect(turn.status).toBe("accepted");
    await runtime.waitForIdle();
    expect(store.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: `reply: ${input}` });
    expect(runtime.submit(input, undefined, "auto", "key").id).toBe(turn.id);
    const history = await runtime.history(turn.threadId);
    expect(history.items.length).toBeGreaterThan(0);
    expect(history.items.find((item) => item.role === "tool" && item.tool === "bash"))
      .toMatchObject({ role: "tool", tool: "bash", status: "ok", output: "tool output", turn_id: turn.id });
    expect(JSON.stringify(history)).not.toContain("oc1.");
    const restored = new RuntimeExecution(store, adapter, "next-boot");
    expect((await restored.history(turn.threadId)).items).toEqual(history.items);
    const rootTrace = RuntimeTracePageSchema.parse(await (await client.send(`/v1/workspaces/default/turns/${turn.id}/trace`)).json());
    expect(rootTrace.items.find((item) => item.role === "user")).toMatchObject({ created_at: turn.createdAt, started_at: null, finished_at: null });
    const perCall = { model: { provider_id: "router", model_id: "auto" },
      tokens: { input: 100, output: 20, reasoning: 5, cache_read: 300, cache_write: 10 } };
    expect(rootTrace.items.find((item) => item.role === "tool" && item.tool === "bash"))
      .toMatchObject({ started_at: null, finished_at: null, input: { command: "echo hello" }, ...perCall });
    expect(rootTrace.items.find((item) => item.role === "user")).not.toHaveProperty("tokens");
    const delegation = rootTrace.items.find((item) => item.role === "delegation");
    expect(delegation).toMatchObject({ role: "delegation", status: "ok", summary: "task result", child_status: "completed",
      // The nested child's own two calls: its task call and its answer, without its own delegation's.
      child_error: null, child_tokens: { input: 200, output: 40, reasoning: 10, cache_read: 600, cache_write: 20, complete: true } });
    if (!delegation || delegation.role !== "delegation") throw new Error("Missing task delegation");
    expect(delegation.input).toEqual({ prompt: "child input", subagent_type: "explore", options: { depth: 2, flags: ["a", "b"] } });
    expect(typeof delegation.created_at).toBe("string");
    if (delegation.started_at === null || delegation.finished_at === null) throw new Error("Missing native task timing");
    expect(typeof delegation.started_at).toBe("string");
    expect(typeof delegation.finished_at).toBe("string");
    expect(Date.parse(delegation.finished_at)).toBeGreaterThanOrEqual(Date.parse(delegation.started_at));
    const childTrace = RuntimeTracePageSchema.parse(await (await client.send(
      `/v1/workspaces/default/turns/${turn.id}/trace?delegation_id=${delegation.delegation_id}`)).json());
    expect(childTrace.items).toContainEqual(expect.objectContaining({ role: "user", text: "child input" }));
    expect(childTrace.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "child result, not root answer" }));
    expect(childTrace.items.find((item) => item.role === "user")).toMatchObject({ started_at: null, finished_at: null });
    const childText = childTrace.items.find((item) => item.role === "assistant");
    expect(childText).toMatchObject(perCall);
    expect(childTrace.items.find((item) => item.role === "user")).not.toHaveProperty("model");
    expect(typeof childText?.started_at).toBe("string");
    expect(typeof childText?.finished_at).toBe("string");
    const nested = childTrace.items.find((item) => item.role === "delegation");
    expect(nested?.role).toBe("delegation");
    if (nested?.role === "delegation") {
      const grandchild = RuntimeTracePageSchema.parse(await (await client.send(
        `/v1/workspaces/default/turns/${turn.id}/trace?delegation_id=${nested.delegation_id}`)).json());
      expect(grandchild.items.some((item) => item.role === "assistant")).toBe(true);
    }
    const historyResponse = await client.send(`/v1/workspaces/default/threads/${turn.threadId}/history`);
    expect(historyResponse.status).toBe(200);
    expect(RuntimeHistoryPageSchema.parse(await historyResponse.json()).items).toEqual(history.items);
    expect(history.items.some((item) => item.role === "user" &&
      rootTrace.items.some((trace) => trace.role === "user" && trace.message_id === item.message_id))).toBe(true);
    const publicTurn = RuntimeTurnSchema.parse(await (await client.send(`/v1/workspaces/default/turns/${turn.id}`)).json());
    expect(publicTurn.model).toEqual({ provider_id: "router", model_id: "auto" });
    // Root: child-task owner, tool step, compaction summary, final; child: nested-task owner, answer; nested: answer.
    expect(publicTurn.tokens).toEqual({ input: 700, output: 140, reasoning: 35, cache_read: 2100, cache_write: 70, complete: true });
    const events = runtime.events.read(turn.id, 0).events;
    expect(events.some((event) => event.type === "tool.started")).toBe(true);
    expect(events.some((event) => event.type === "subagent.started")).toBe(true);
    expect(JSON.stringify(events)).not.toContain("oc1.");
    const response = await client.send(`/v1/workspaces/default/turns/${turn.id}/events`);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const wire = await response.text();
    const publicEvents: RuntimeAgentEvent[] = [];
    let finalMessageId: string | null = null;
    expect(wire.startsWith(": subscribed\n\n")).toBe(true);
    for (const frame of wire.trim().split("\n\n")) {
      if (frame.startsWith(":")) continue; // SSE comment
      const lines = frame.split("\n");
      const type = lines.find((line) => line.startsWith("event: "))?.slice(7);
      const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
      if (!type || !data) throw new Error("SSE frame is missing its type or data");
      if (type === "turn.finished") {
        const terminal = RuntimeTurnFinishedEventSchema.parse(JSON.parse(data));
        expect(terminal.turn).toEqual(publicTurn);
        expect(terminal.final_message_id).toMatch(/^[0-9a-f-]{36}$/);
        finalMessageId = terminal.final_message_id;
      } else {
        const parsed = RuntimeAgentEventSchema.parse(JSON.parse(data));
        expect(type).toBe(parsed.type);
        publicEvents.push(parsed);
      }
    }
    expect(publicEvents.some((event) => event.type === "message.completed")).toBe(true);
    expect(publicEvents.some((event) => event.type === "subagent.text.completed" && event.text === "child result, not root answer")).toBe(true);
    expect(publicEvents.find((event) => event.type === "tool.finished" && event.tool === "bash")).toMatchObject({ output: "tool output", status: "ok" });
    expect(publicEvents.filter((event) => event.type === "context.compaction").map((event) => event.phase)).toEqual(["started", "completed"]);
    const rootEvent = publicEvents.find((event) => event.type === "message.completed");
    expect(rootEvent).toBeDefined();
    if (rootEvent?.type !== "message.completed") throw new Error("Missing completed root message");
    expect(finalMessageId).toBe(publicEvents.filter((event) => event.type === "message.completed").at(-1)?.message_id ?? null);
    expect(rootTrace.items.some((item) => item.role === "assistant" && item.message_id === rootEvent.message_id)).toBe(true);
    expect(history.items.some((item) => item.role === "assistant" && item.message_id === rootEvent.message_id)).toBe(true);
    const startedTool = publicEvents.find((event) => event.type === "tool.started" && event.tool === "bash");
    expect(startedTool).toMatchObject({ input: { command: "echo hello" } });
    if (startedTool?.type !== "tool.started") throw new Error("Missing started tool");
    expect(rootTrace.items.some((item) => item.role === "tool" && item.tool_call_id === startedTool.tool_call_id)).toBe(true);
    expect(history.items.some((item) => item.role === "tool" && item.tool_call_id === startedTool.tool_call_id)).toBe(true);
    expect(publicEvents.some((event) => event.type === "subagent.started" && event.parent_agent_ref === rootEvent?.agent_ref)).toBe(true);
    expect(publicEvents.some((event) => event.type === "subagent.finished")).toBe(false);
    expect(wire).not.toMatch(/oc1\.|SUMMARY_NOT_ANSWER/);
    const thinking = runtime.submit("reasoning nested child summary", undefined, "auto", "reasoning-key");
    await runtime.waitForIdle();
    expect(store.getTurn(thinking.id)).toMatchObject({ status: "completed", finalReply: "reply: reasoning nested child summary" });
    const parse = (raw: string) => raw.trim().split("\n\n").filter((frame) => !frame.startsWith(":")).map((frame) => {
      const data = frame.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
      return JSON.parse(data) as { type: string; kind?: string; text?: string; agent_ref?: string; parent_agent_ref?: string;
        message_id?: string; part_id?: string; final_message_id?: string };
    });
    const isReasoning = (type: string) => type.startsWith("reasoning.") || type === "subagent.reasoning.completed";
    const plain = parse(await (await client.send(`/v1/workspaces/default/turns/${thinking.id}/events`)).text());
    const withReasoning = parse(await (await client.send(`/v1/workspaces/default/turns/${thinking.id}/events?include=reasoning`)).text());
    expect(plain.some((event) => isReasoning(event.type))).toBe(false);
    expect(withReasoning.filter((event) => !isReasoning(event.type))).toEqual(plain);
    for (const event of withReasoning) if (event.type !== "turn.finished") RuntimeAgentEventSchema.parse(event);
    expect(withReasoning.filter((event) => isReasoning(event.type)).every((event) => event.kind === "unclassified")).toBe(true);
    const deltas = withReasoning.filter((event) => event.type === "reasoning.delta");
    const done = withReasoning.filter((event) => event.type === "reasoning.completed");
    expect(done.map((event) => event.text)).toEqual(["ROOT_REASONING_TEXT"]);
    expect(deltas.map((event) => event.text).join("")).toBe("ROOT_REASONING_TEXT");
    // The nested child (the deepest sub-agent) reasons; its completion names its own agent, never the root's.
    const childDone = withReasoning.filter((event) => event.type === "subagent.reasoning.completed");
    const childTexts = withReasoning.filter((event) => event.type === "subagent.text.completed");
    expect(childDone.map((event) => event.text)).toEqual(["CHILD_REASONING"]);
    expect(childTexts.map((event) => event.agent_ref)).toContain(childDone[0]?.agent_ref);
    expect(childDone[0]?.agent_ref).not.toBe(done[0]?.agent_ref);
    const answerDone = withReasoning.filter((event) => event.type === "message.completed").at(-1);
    expect(done[0]?.message_id).toBe(answerDone?.message_id);
    expect(done[0]?.part_id).not.toBe(answerDone?.part_id);
    expect(withReasoning.at(-1)?.final_message_id).toBe(answerDone?.message_id);
    const elsewhere = JSON.stringify([plain.filter((event) => event.type !== "turn.finished"), withReasoning.at(-1),
      await (await client.send(`/v1/workspaces/default/turns/${thinking.id}/result`)).json(),
      await (await client.send(`/v1/workspaces/default/threads/${thinking.threadId}/history`)).json(),
      await (await client.send(`/v1/workspaces/default/turns/${thinking.id}/trace`)).json()]);
    expect(elsewhere).not.toContain("REASONING");
    await runtime.deleteThread(thinking.threadId);
    const approvalTurn = runtime.submit("nested child permission", undefined, "auto", "approval-key");
    let approval = runtime.pendingApprovals(approvalTurn.id)[0];
    for (let attempt = 0; !approval && attempt < 100; attempt++) {
      await Bun.sleep(5);
      approval = runtime.pendingApprovals(approvalTurn.id)[0];
    }
    expect(approval).toBeDefined();
    expect(approval).toMatchObject({ permission: expect.any(String), patterns: expect.any(Array) });
    expect(JSON.stringify(approval)).not.toContain("oc1.");
    expect((await runtime.replyApproval(approvalTurn.id, approval!.id, "deny")).status).toBe("answered");
    await runtime.waitForIdle();
    expect(store.getTurn(approvalTurn.id)?.status).toBe("completed");
    const approvalEvents = runtime.events.read(approvalTurn.id, 0).events;
    expect(approvalEvents.filter((event) => event.type === "approval.requested")).toHaveLength(1);
    expect(approvalEvents.filter((event) => event.type === "approval.resolved")).toHaveLength(1);
    for (const event of approvalEvents) if (event.type !== "turn.finished") expect(RuntimeAgentEventSchema.safeParse(event.data).success).toBe(true);
    expect(JSON.stringify(approvalEvents)).not.toContain("oc1.");
    const cancelTurn = runtime.submit("wait nested child", undefined, "auto", "cancel-key");
    for (let attempt = 0; store.getTurn(cancelTurn.id)?.status === "accepted" && attempt < 100; attempt++) await Bun.sleep(5);
    expect(store.getTurn(cancelTurn.id)?.status).toBe("running");
    await runtime.cancelTurn(cancelTurn.id);
    await runtime.waitForIdle();
    expect(store.getTurn(cancelTurn.id)?.status).toBe("cancelled");
    await runtime.deleteThread(cancelTurn.threadId);
    await runtime.deleteThread(approvalTurn.threadId);
    await runtime.deleteThread(turn.threadId);
    expect(store.getTurn(turn.id)).toBeNull();
    expect(store.deletingThreads()).toEqual([]);
  } finally {
    server?.stop(true);
    await adapter.stop();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000); // Several real native turns, SQLite writes and HTTP/history reads share this test's budget.

test("Runtime HTTP pages more than 50 persisted messages through the real Adapter history options", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-adapter-history-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig });
  let store: RuntimeStore | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await mkdir(context.workspace);
    expect((await adapter.start(context)).ready).toBe(true);
    store = new RuntimeStore(context.home);
    const runtime = new RuntimeExecution(store, adapter, "boot");
    let threadId: string | undefined;
    let previousAgent: string | undefined;
    const expected: string[] = [];
    for (let index = 1; index <= 26; index++) {
      const input = `history ${index}`;
      const turn = runtime.submit(input, threadId, "auto", `page-${index}`);
      threadId = turn.threadId;
      await runtime.waitForIdle();
      expect(store.getTurn(turn.id)?.status).toBe("completed");
      const first = runtime.events.read(turn.id, 0).events.find((event) => event.type === "message.delta");
      if (!first) throw new Error("Fixture turn did not emit text");
      const event = RuntimeAgentEventSchema.parse(first.data);
      if (event.type !== "message.delta") throw new Error("Unexpected public text event");
      expect(event.agent_ref).not.toBe(previousAgent);
      previousAgent = event.agent_ref;
      expected.push(input, `reply: ${input}`);
    }
    const client = serve(store, runtime, adapter);
    server = client.server;
    const path = `/v1/workspaces/default/threads/${threadId}/history`;
    const pages = [];
    let cursor: string | null = null;
    do {
      const response = await client.send(cursor ? `${path}?cursor=${cursor}` : path);
      expect(response.status).toBe(200);
      const current = RuntimeHistoryPageSchema.parse(await response.json());
      pages.push(current);
      cursor = current.next_cursor;
    } while (cursor);
    expect(pages.map((current) => current.items.length)).toEqual([20, 20, 12]);
    const all = pages.reverse().flatMap((current) => current.items);
    expect(all.map((item) => "text" in item ? item.text : null)).toEqual(expected);
    expect(all.every((item) => item.turn_id !== null)).toBe(true);
    expect(new Set(all.map((item) => item.id)).size).toBe(all.length);
    expect(JSON.stringify(all)).not.toMatch(/oc1\.|ses_|msg_|native-/);
  } finally {
    server?.stop(true);
    await adapter.stop();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("Runtime persists recognized native model errors, but does not guess from a generic 500", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-adapter-errors-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig });
  let store: RuntimeStore | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await mkdir(context.workspace);
    await adapter.start(context);
    store = new RuntimeStore(context.home);
    const runtime = new RuntimeExecution(store, adapter, "boot");
    const client = serve(store, runtime, adapter);
    server = client.server;
    expect(await (await client.send("/v1/status")).json()).toEqual({
      services: { lrm: null, agent: true }, boot_id: "boot", startup: "ready", accepting_turns: true,
      reason: null, agent_reload: null, model_settings: null,
    });
    const missing = runtime.submit("provider-no-providers", undefined, "auto", "missing");
    const unknown = runtime.submit("http-error", undefined, "auto", "unknown");
    const routerMissing = runtime.submit("router-424", undefined, "auto", "router-missing");
    const routerRejected = runtime.submit("router-400", undefined, "auto", "router-rejected");
    const routerTimeout = runtime.submit("router-504", undefined, "auto", "router-timeout");
    const budget = runtime.submit("length", undefined, "auto", "budget");
    await runtime.waitForIdle();
    expect(store.getTurn(missing.id)).toMatchObject({ status: "failed", errorCode: "model_unavailable",
      error: new AdapterError("model_unavailable").message });
    // The router's 424 for an unconfigured model is recognised from the structured status only.
    expect(store.getTurn(routerMissing.id)).toMatchObject({ status: "failed", errorCode: "model_unavailable",
      error: new AdapterError("model_unavailable").message });
    expect(store.getTurn(routerRejected.id)).toMatchObject({ status: "failed", errorCode: "execution_failed" });
    expect(JSON.stringify([store.getTurn(routerMissing.id), store.getTurn(routerRejected.id)])).not.toMatch(/secret/);
    expect(store.getTurn(unknown.id)).toMatchObject({ status: "failed", errorCode: "execution_failed",
      error: new AdapterError("execution_failed").message });
    expect(store.getTurn(budget.id)).toMatchObject({ status: "failed", errorCode: "generation_budget_exceeded",
      error: new AdapterError("generation_budget_exceeded").message });
    for (const [turn, code] of [[missing, "model_unavailable"], [routerTimeout, "model_unavailable"],
      [unknown, "execution_failed"], [budget, "generation_budget_exceeded"]] as const) {
      const publicTurn = RuntimeTurnSchema.parse(await (await client.send(`/v1/workspaces/default/turns/${turn.id}`)).json());
      expect(publicTurn).toMatchObject({ status: "failed", error: { code, message: new AdapterError(code).message } });
      expect(publicTurn).not.toHaveProperty("errorCode");
      const wire = await (await client.send(`/v1/workspaces/default/turns/${turn.id}/events`)).text();
      const terminal = wire.trim().split("\n\n").find((frame) => frame.includes("\nevent: turn.finished\n"));
      const data = terminal?.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
      if (!data) throw new Error("Failed turn did not emit a terminal SSE frame");
      expect(RuntimeTurnFinishedEventSchema.parse(JSON.parse(data))).toMatchObject({ type: "turn.finished", turn: publicTurn });
      expect(wire).not.toMatch(/errorCode|error_code|secret-native-error|oc1\./);
    }
    server.stop(true);
    server = undefined;
    store.close();
    store = new RuntimeStore(context.home);
    expect(store.getTurn(missing.id)?.errorCode).toBe("model_unavailable");
    expect(store.getTurn(routerTimeout.id)?.errorCode).toBe("model_unavailable");
    expect(store.getTurn(unknown.id)?.errorCode).toBe("execution_failed");
    expect(store.getTurn(budget.id)?.errorCode).toBe("generation_budget_exceeded");
  } finally {
    server?.stop(true);
    await adapter.stop();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("turn and child trace and delegated artifacts survive both Runtime and Adapter restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-trace-restart-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const createAdapter = () => new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig });
  let adapter = createAdapter();
  let store: RuntimeStore | undefined;
  try {
    await mkdir(context.workspace);
    await adapter.start(context);
    store = new RuntimeStore(context.home);
    const execution = new RuntimeExecution(store, adapter, "boot-one", { files: new WorkspaceFiles(context.workspace) });
    const turn = execution.submit("tool nested child artifact summary /workspace/out/report.md https://example.com/page", undefined, "auto", "key");
    await execution.waitForIdle();
    expect(store.getTurn(turn.id)?.status).toBe("completed");
    const beforeRestart = await execution.trace(turn.id, null, 100);
    const beforeDelegation = beforeRestart?.items.find((item) => item.role === "delegation");
    if (beforeDelegation?.role !== "delegation") throw new Error("Missing delegation before restart");
    const beforeChild = await execution.trace(turn.id, beforeDelegation.delegation_id, 100);
    if (!beforeRestart || !beforeChild) throw new Error("Missing trace before restart");
    const history = await execution.history(turn.threadId, undefined, 100, new Set(["artifacts", "citations", "sources"]));
    // The delegated calls publish one workspace file and one external reference.
    const published = execution.events.read(turn.id, 0, new Set(["artifacts"])).events
      .flatMap((event) => event.data.type === "artifact.available" ? [event.data] : []);
    expect(published.map((event) => event.kind)).toEqual(["workspace", "external"]);
    const [artifact, external] = published;
    if (artifact?.kind !== "workspace" || external?.kind !== "external") throw new Error("Missing child artifacts");
    const { agent_ref: _agent, type: _type, ...reference } = external;
    expect(reference).toEqual({ artifact_id: expect.any(String), kind: "external", tool_call_id: expect.any(String), source: "vlog",
      external_file_id: "123e4567-e89b-42d3-a456-426614174000", name: "demo.mp4", media_type: "video/mp4" });
    expect(execution.events.read(turn.id, 0).events.some((event) => event.type.startsWith("artifact."))).toBe(false);
    // History carries the turn's list, sub-agent calls included, in the page's turn_artifacts; their call IDs are those of the events.
    const reply = history.items.findLast((item) => item.role === "assistant");
    expect(history.items.some((item) => "artifacts" in item)).toBe(false);
    expect(history.turnArtifacts?.map((entry) => entry.turn_id)).toEqual([turn.id]);
    expect(history.turnArtifacts?.[0]?.artifacts).toEqual([
      expect.objectContaining({ artifact_id: artifact.artifact_id, kind: "workspace", path: "out/report.md", tool_call_id: artifact.tool_call_id }),
      reference]);
    expect(history.items.some((item) => item.role === "tool" && [artifact.tool_call_id, external.tool_call_id].includes(item.tool_call_id!))).toBe(false);
    expect(reply?.role === "assistant" && reply.citations?.map((citation) => citation.target)).toEqual([
      { kind: "artifact", artifact_id: artifact.artifact_id, path: "out/report.md" },
    ]);
    expect(reply?.role === "assistant" && reply.sources).toEqual([{ url: "https://example.com/page", title: "Example page" }]);
    await adapter.stop();
    store.close();
    store = undefined;
    adapter = createAdapter();
    await adapter.start(context);
    store = new RuntimeStore(context.home);
    const handler = runtimeHttp({ store, execution: new RuntimeExecution(store, adapter, "boot-two"), token: "token", userid: "test-user",
      bootId: "boot-two", adapterInitialized: () => true, agentReadiness: () => adapter.readiness() });
    const send = (path: string) => handler(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer token" } }));
    const restored = RuntimeHistoryPageSchema.parse(await (await send(
      `/v1/workspaces/default/threads/${turn.threadId}/history?include=artifacts,citations,sources&limit=100`)).json());
    expect(restored.items).toEqual(history.items);
    expect(restored.turn_artifacts).toEqual(history.turnArtifacts);
    const trace = RuntimeTracePageSchema.parse(await (await send(`/v1/workspaces/default/turns/${turn.id}/trace`)).json());
    expect(trace.items).toEqual(beforeRestart.items);
    const delegation = trace.items.find((item) => item.role === "delegation");
    expect(delegation?.role).toBe("delegation");
    if (delegation?.role === "delegation") {
      const child = RuntimeTracePageSchema.parse(await (await send(
        `/v1/workspaces/default/turns/${turn.id}/trace?delegation_id=${delegation.delegation_id}`)).json());
      expect(child.items).toEqual(beforeChild.items);
      expect(child.items).toContainEqual(expect.objectContaining({ role: "assistant", text: "child result, not root answer" }));
    }
  } finally {
    await adapter.stop();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("A thread whose native outcome is unknown reports native_state_unknown, not busy, and keeps its deletion intent", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-adapter-unknown-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig });
  let store: RuntimeStore | undefined;
  try {
    await mkdir(context.workspace);
    await adapter.start(context);
    store = new RuntimeStore(context.home);
    const runtime = new RuntimeExecution(store, adapter, "boot");
    // A generic native 500 cannot prove the runner is idle, so the Adapter quarantines the root.
    const first = runtime.submit("http-error", undefined, "auto", "first");
    await runtime.waitForIdle();
    expect(store.getTurn(first.id)).toMatchObject({ status: "failed", errorCode: "execution_failed" });
    const second = runtime.submit("follow-up", first.threadId, "auto", "second");
    await runtime.waitForIdle();
    expect(store.getTurn(second.id)).toMatchObject({ status: "failed", errorCode: "native_state_unknown",
      error: new AdapterError("native_state_unknown").message });
    await expect(runtime.deleteThread(first.threadId)).rejects.toMatchObject({ code: "deletion_unconfirmed" });
    expect(store.deletingThreads().some((thread) => thread.id === first.threadId)).toBe(true);
    // Other threads are unaffected.
    const other = runtime.submit("plain", undefined, "auto", "other");
    await runtime.waitForIdle();
    expect(store.getTurn(other.id)?.status).toBe("completed");
  } finally {
    await adapter.stop();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("Without a router the turn fails as provider_unset and the thread can still be deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-adapter-noprovider-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000 });
  let store: RuntimeStore | undefined;
  try {
    await mkdir(context.workspace);
    await adapter.start(context);
    store = new RuntimeStore(context.home);
    const runtime = new RuntimeExecution(store, adapter, "boot");
    const first = runtime.submit("hi", undefined, "auto", "first");
    await runtime.waitForIdle();
    expect(store.getTurn(first.id)).toMatchObject({ status: "failed", errorCode: "provider_unset",
      error: new AdapterError("provider_unset").message });
    const second = runtime.submit("again", first.threadId, "auto", "second");
    await runtime.waitForIdle();
    expect(store.getTurn(second.id)).toMatchObject({ status: "failed", errorCode: "provider_unset" });
    await runtime.deleteThread(first.threadId);
    expect(store.getTurn(first.id)).toBeNull();
    expect(store.deletingThreads()).toEqual([]);
  } finally {
    await adapter.stop();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test("Runtime publishes the turn's artifacts and citations only to include subscribers and history reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-references-"));
  const context = { userid: "test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  const fixture = fileURLToPath(new URL("../adapter/opencode/testing/native-server.ts", import.meta.url));
  const adapter = new OpenCodeAdapter({ command: [process.execPath, fixture], startupMs: 3000, shutdownMs: 1000, router: fixtureRouter, modelConfig });
  let store: RuntimeStore | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await mkdir(context.workspace);
    expect((await adapter.start(context)).ready).toBe(true);
    store = new RuntimeStore(context.home);
    const runtime = new RuntimeExecution(store, adapter, "boot", { files: new WorkspaceFiles(context.workspace) });
    const client = serve(store, runtime, adapter);
    server = client.server;
    const input = "artifact: saved /workspace/out/report.md, source https://example.com/page";
    const first = runtime.submit(input, undefined, "auto", "first");
    await runtime.waitForIdle();
    expect(store.getTurn(first.id)).toMatchObject({ status: "completed", finalReply: `reply: ${input}` });

    const plain = runtime.events.read(first.id, 0).events.map((event) => event.type);
    expect(plain.some((type) => type.startsWith("artifact.") || type === "citation.added" || type === "sources.updated")).toBe(false);
    const events = runtime.events.read(first.id, 0, new Set(["artifacts", "citations", "sources"])).events;
    for (const event of events) if (event.type !== "turn.finished") RuntimeAgentEventSchema.parse(event.data);
    const types = events.map((event) => event.type);
    const available = events.find((event) => event.type === "artifact.available")?.data;
    if (available?.type !== "artifact.available") throw new Error("Missing artifact.available");
    expect(available).toMatchObject({ path: "out/report.md", name: "report.md", media_type: "text/markdown", size: `# ${input}\n`.length });
    const write = events.find((event) => event.data.type === "tool.finished" && event.data.tool === "write")?.data;
    expect(write?.type === "tool.finished" && write.tool_call_id).toBe(available.tool_call_id);
    expect(types.indexOf("artifact.available")).toBeGreaterThan(types.findIndex((type, index) =>
      type === "tool.finished" && events[index]!.data === write));
    const completed = events.find((event) => event.type === "message.completed")?.data;
    if (completed?.type !== "message.completed") throw new Error("Missing message.completed");
    const citations = events.filter((event) => event.type === "citation.added").map((event) => event.data);
    expect(types.indexOf("citation.added")).toBeGreaterThan(types.indexOf("message.completed"));
    expect(citations).toEqual([
      expect.objectContaining({ part_id: completed.part_id, message_id: completed.message_id, text: "/workspace/out/report.md",
        target: { kind: "artifact", artifact_id: available.artifact_id, path: "out/report.md" } }),
    ]);
    expect(events.find((event) => event.type === "sources.updated")?.data).toMatchObject({ message_id: completed.message_id,
      sources: [{ url: "https://example.com/page", title: "Example page" }] });
    for (const citation of citations) {
      if (citation.type === "citation.added") expect(completed.text.slice(citation.start, citation.end)).toBe(citation.text);
    }

    const second = runtime.submit(input, first.threadId, "auto", "second");
    await runtime.waitForIdle();
    const updated = runtime.events.read(second.id, 0, new Set(["artifacts"])).events.find((event) => event.type === "artifact.updated")?.data;
    expect(updated).toMatchObject({ type: "artifact.updated", artifact_id: available.artifact_id, path: "out/report.md" });
    expect(runtime.events.read(second.id, 0, new Set(["artifacts"])).events.some((event) => event.type === "citation.added")).toBe(false);

    const referencePage = RuntimeHistoryPageSchema.parse(await (await client.send(
      `/v1/workspaces/default/threads/${first.threadId}/history?include=artifacts,citations,sources`)).json());
    const withReferences = referencePage.items;
    const tool = withReferences.find((item) => item.role === "tool" && item.tool === "write" && item.turn_id === first.id);
    const reply = withReferences.find((item) => item.role === "assistant" && item.turn_id === first.id);
    if (reply?.role !== "assistant" || !reply.citations) throw new Error("Missing reply citations");
    expect(withReferences.some((item) => "artifacts" in item)).toBe(false);
    expect(referencePage.turn_artifacts?.find((entry) => entry.turn_id === first.id)?.artifacts[0]).toMatchObject({ artifact_id: available.artifact_id, kind: "workspace", path: "out/report.md", tool_call_id: tool?.id });
    expect(reply.citations.map((citation) => reply.text.slice(citation.start, citation.end)))
      .toEqual(["/workspace/out/report.md"]);
    expect(reply.sources).toEqual([{ url: "https://example.com/page", title: "Example page" }]);
    const withoutPage = RuntimeHistoryPageSchema.parse(await (await client.send(`/v1/workspaces/default/threads/${first.threadId}/history`)).json());
    expect(withoutPage.items.some((item) => "citations" in item || "sources" in item)).toBe(false);
    expect(withoutPage).not.toHaveProperty("turn_artifacts");
    expect((await client.send(`/v1/workspaces/default/turns/${first.id}/events?include=artifacts,artifacts`)).status).toBe(400);
    // External file artifacts are part of the artifacts group; the former group name is unknown.
    for (const path of [`turns/${first.id}/events`, `threads/${first.threadId}/history`]) {
      const removed = await client.send(`/v1/workspaces/default/${path}?include=external_artifacts`);
      expect([removed.status, (await removed.json() as { type: string }).type]).toEqual([400, "urn:superclaw:invalid_request"]);
    }
    // Reasoning is an event group only; history does not keep it.
    expect((await client.send(`/v1/workspaces/default/threads/${first.threadId}/history?include=reasoning`)).status).toBe(400);
  } finally {
    server?.stop(true);
    store?.close();
    await adapter.stop();
    await rm(root, { recursive: true, force: true });
  }
});
