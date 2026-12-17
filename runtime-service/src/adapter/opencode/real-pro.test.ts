// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterContext, AdapterEvent } from "../types";
import { OpenCodeAdapter } from "./adapter";
import { record, type NativeObject } from "./protocol/values";
import { mockPro } from "./testing/mock-pro";
import { hasToolResult, lastUser, scriptedModel, type ModelReply } from "./testing/model-server";

const binary = process.env.SUPERCLAW_OPENCODE_BIN;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(respond: (body: NativeObject) => ModelReply, keepPermission = false) {
  if (!binary) throw new Error("The real pro fixture requires the exact agent-assets/PIN executable");
  const root = await mkdtemp(join(tmpdir(), "sc-mock-pro-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const context: AdapterContext = { userid: "mock-pro-user", home: join(root, "home"), workspace: join(root, "workspace") };
  await mkdir(context.workspace);
  const model = scriptedModel(({ body }) => respond(body));
  cleanups.push(() => model.stop());
  const adapter = new OpenCodeAdapter({ command: [binary], profile: await mockPro(root), configDir: join(root, "config"),
    ...(keepPermission ? { environment: { MOCK_PRO_KEEP_PERMISSION: "1" } } : {}),
    modelConfig: { revision: "mock-pro", source: "phase1-simplified", models: [{ id: "auto", context: 65536, output: 8192 }] },
    router: { providerID: "router", baseURL: model.baseURL, dataKey: "mock-pro-test-key", identityHeaders: (userid) => ({ "x-test-user": userid }) },
  });
  cleanups.push(() => adapter.stop());
  expect((await adapter.start(context)).ready).toBe(true);
  expect(model.requests).toHaveLength(0);
  const trace = () => readFile(join(context.workspace, "mock-pro.trace"), "utf8");
  return { adapter, context, model, trace };
}
function toolResults(body: NativeObject): number {
  return Array.isArray(body.messages) ? body.messages.filter((item: unknown) => record(item).role === "tool").length : 0;
}
async function until(check: () => Promise<boolean>): Promise<void> {
  const end = performance.now() + 5000;
  while (performance.now() < end) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("Mock pro event observation timed out");
}

describe.skipIf(!binary)("mock business pro via real pin plugin/agent loading (opt-in)", () => {
  beforeAll(async () => {
    if (!binary) throw new Error("missing binary");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    expect((await new Response(probe.stdout).text()).trim()).toBe((await readFile(new URL("../../../../agent-assets/PIN", import.meta.url), "utf8")).trim());
    expect(await probe.exited).toBe(0);
  });
  test("profile prompts, plugin hooks, scaffold dependencies and both extension-tool paths reach Adapter", async () => {
    const { adapter, context, model, trace } = await setup((body) => {
      if (toolResults(body) === 0) return { tool: "mock_case", arguments: { value: "  case-42  " } };
      if (toolResults(body) === 1) return { tool: "mock_status", arguments: { label: "verified" } };
      return { text: "mock-root-complete" };
    });
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "auto", text: "mock-root" }, async (event) => {
      events.push(event);
      if (event.type === "approval.requested") {
        expect(event.permission).toBe("mock_case");
        expect(event.patterns).toEqual(["CASE-42"]);
        await adapter.replyApproval(event.approvalRef, "once");
      }
    });
    expect(outcome).toMatchObject({ status: "completed", reply: "mock-root-complete" });
    expect(await readFile(join(context.workspace, "mock-side-effect"), "utf8")).toBe("CASE-42");
    expect(model.requests).toHaveLength(3);
    for (const request of model.requests) {
      expect(request.headers.get("x-mock-pro")).toBe("mock-main");
      expect(request.headers.get("x-test-user")).toBe(context.userid);
      expect(request.body.temperature).toBe(0.23);
      const system = JSON.stringify(request.body.messages);
      expect(system).toContain("MOCK_PRO_MAIN_PROMPT");
      expect(system).toContain("MOCK_PRO_SYSTEM_HOOK");
      expect(system).not.toContain("{file:");
    }
    expect(JSON.stringify(model.requests[0].body.tools)).toContain("MOCK_PRO_DEFINITION_HOOK");
    expect(JSON.stringify(model.requests[0].body.tools)).toContain("MOCK_PRO_FILE_TOOL");
    expect(events.flatMap((event) => event.type === "tool.call.completed" ? [[event.tool, event.status, event.output]] : [])).toEqual([
      ["mock_case", "ok", "CASE:CASE-42:[MASKED]|AFTER_HOOK"], ["mock_status", "ok", "FILE_TOOL:verified:CASE-42"],
    ]);
    expect(events.filter((event) => event.type === "tool.call.started")).toHaveLength(2);
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
    expect(events.filter((event) => event.type === "approval.resolved")).toHaveLength(1);
    expect(JSON.stringify(model.requests.map((request) => request.body))).not.toContain("MOCK_RAW_VALUE");
    const history = JSON.stringify(await adapter.history(handle));
    expect(history).toContain("CASE:CASE-42:[MASKED]|AFTER_HOOK");
    expect(history).not.toContain("MOCK_RAW_VALUE");
    expect(JSON.stringify(events)).not.toContain("MOCK_RAW_VALUE");
    await until(async () => (await trace()).includes("extra:session.updated"));
    expect(await trace()).toContain("config:permission-ask");
    expect(await trace()).toContain("entered:mock-main");
    expect(await trace()).toContain("after:masked");
    expect(JSON.stringify(events)).not.toContain("MOCK_PRO_EXTRA_EVENT");
    expect((await adapter.readiness()).ready).toBe(true);
  }, 60000);
  test("permission control: the same tool's ask does not request approval when its original allow rule is retained", async () => {
    const { adapter, context, model, trace } = await setup((body) => hasToolResult(body)
      ? { text: "allowed-without-approval" } : { tool: "mock_case", arguments: { value: " allow " } }, true);
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "permission-control" }, async (event) => {
      events.push(event);
      // Deny an unexpected request so a broken control fails rather than hangs.
      if (event.type === "approval.requested") await adapter.replyApproval(event.approvalRef, "deny");
    });
    expect(outcome).toMatchObject({ status: "completed", reply: "allowed-without-approval" });
    expect(model.requests).toHaveLength(2);
    expect(events.filter((event) => event.type === "approval.requested" || event.type === "approval.resolved")).toHaveLength(0);
    expect(await readFile(join(context.workspace, "mock-side-effect"), "utf8")).toBe("ALLOW");
    expect(await trace()).toContain("config:permission-kept");
    expect(await trace()).not.toContain("config:permission-ask");
  }, 60000);
  test("plugin permission changes require approval; denial and a blocking before hook cannot execute business effects", async () => {
    for (const value of [" deny ", " block "]) {
      const denied = value.includes("deny");
      const { adapter, context, model, trace } = await setup((body) => hasToolResult(body) ? { text: "handled-tool-error" } : { tool: "mock_case", arguments: { value } });
      const events: AdapterEvent[] = [];
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "mock-negative" }, async (event) => {
        events.push(event);
        if (event.type === "approval.requested") await adapter.replyApproval(event.approvalRef, "deny");
      });
      // A denial reaches the model with the Adapter's feedback, so the agent replies instead of stopping;
      // an ordinary before-hook error only blocks the tool. Either way the model can recover.
      expect(outcome).toMatchObject({ status: "completed", reply: "handled-tool-error" });
      expect(model.requests).toHaveLength(2);
      expect(JSON.stringify(model.requests[1]?.body).includes("The action was not performed.")).toBe(denied);
      expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(denied ? 1 : 0);
      expect(events.filter((event) => event.type === "approval.resolved")).toHaveLength(denied ? 1 : 0);
      expect(events.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "mock_case", status: "error" }]);
      await expect(readFile(join(context.workspace, "mock-side-effect"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await trace()).toContain("before:normalized");
      expect((await trace()).includes("entered:mock-main")).toBe(denied);
      expect(await trace()).not.toContain("execute:approved");
      expect(await trace()).not.toContain("after:masked");
      expect((await adapter.readiness()).ready).toBe(true);
    }
  }, 60000);
  test("profile worker prompt and child plugin approval/events retain their ownership through a real task", async () => {
    const { adapter, context, model, trace } = await setup((body) => {
      if (lastUser(body).includes("mock-child")) return hasToolResult(body) ? { text: "mock-child-complete" } : { tool: "mock_case", arguments: { value: " child " } };
      if (hasToolResult(body)) return { text: "mock-root-complete" };
      return { tool: "task", arguments: { description: "Mock pro worker", subagent_type: "mock-worker", prompt: "mock-child", task_id: "fresh-dispatch-label" } };
    });
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "delegate" }, async (event) => {
      events.push(event);
      if (event.type === "approval.requested") await adapter.replyApproval(event.approvalRef, "once");
    });
    expect(outcome).toMatchObject({ status: "completed", reply: "mock-root-complete" });
    expect(await readFile(join(context.workspace, "mock-side-effect"), "utf8")).toBe("CHILD");
    const child = events.filter((event) => event.type === "subagent.started");
    expect(child).toHaveLength(1);
    expect(events.filter((event) => event.type === "subagent.text.completed")).toMatchObject([{ agentRef: child[0].agentRef, text: "mock-child-complete" }]);
    // Activity events: the task call is prepared before it starts, and the child's text streams before it completes.
    const task = events.find((event) => event.type === "tool.call.started" && event.tool === "task");
    if (task?.type !== "tool.call.started") throw new Error("missing task start");
    const preparing = events.findIndex((event) => event.type === "tool.call.preparing" && event.callRef === task.callRef);
    expect(preparing).toBeGreaterThanOrEqual(0);
    expect(preparing).toBeLessThan(events.indexOf(task));
    expect(events.filter((event) => event.type === "subagent.text.delta").map((event) => event.type === "subagent.text.delta" ? event.text : "").join(""))
      .toBe("mock-child-complete");
    expect(events.some((event) => event.type === "trace.delegation" && event.callRef === task.callRef && event.childRef === child[0].agentRef)).toBe(true);
    expect(events.filter((event) => event.type === "approval.requested")).toMatchObject([{ agentRef: child[0].agentRef, permission: "mock_case", patterns: ["CHILD"] }]);
    expect(events.filter((event) => event.type === "tool.call.completed" && event.tool === "mock_case")).toMatchObject([{ agentRef: child[0].agentRef, status: "ok", output: "CASE:CHILD:[MASKED]|AFTER_HOOK" }]);
    expect(events.find((event) => event.type === "assistant.text.completed")?.agentRef).not.toBe(child[0].agentRef);
    const requests = model.requests.filter((request) => request.headers.get("x-mock-pro") === "mock-worker");
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => JSON.stringify(request.body.messages).includes("MOCK_PRO_WORKER_PROMPT"))).toBe(true);
    expect(await trace()).toContain("before:task");
    expect(await trace()).toContain("entered:mock-worker");
    expect(outcome.usage.correlations.filter((item) => item.scope === "conversation")).toHaveLength(2);
  }, 60000);
});