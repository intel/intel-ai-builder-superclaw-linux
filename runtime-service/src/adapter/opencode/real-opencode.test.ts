// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LRM_ALIASES, LrmInstanceInternalModelInfoSchema } from "@superclaw/contracts";
import { setLogSink } from "../../log";
import { modelConfiguration } from "../../runtime/model-configuration";
import type { AdapterContext, AdapterEvent, ModelConfiguration } from "../types";
import { OpenCodeAdapter, type OpenCodeOptions } from "./adapter";
import { nativeConfig, persistentPaths, processEnvironment } from "./driver/config";
import { OpenCodeProcess } from "./driver/process";
import { OpenCodeClient } from "./protocol/client";
import { inputMessageID } from "./protocol/input-id";
import { References } from "./protocol/refs";
import { message, record, type NativeObject } from "./protocol/values";
import { hasToolResult, lastUser, scriptedModel } from "./testing/model-server";

const binary = process.env.SUPERCLAW_OPENCODE_BIN;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const modelConfig: ModelConfiguration = { revision: "pin-test", source: "phase1-simplified", models: [{ id: "auto", context: 65536, output: 8192 }] };
const baseConfig: NativeObject = { agent: { title: { disable: true }, summary: { disable: true } } };
const router = (baseURL: string) => ({ providerID: "router", baseURL, dataKey: "pin-test-data-key", identityHeaders: (userid: string) => ({ "x-test-user": userid }) });
async function resource(): Promise<AdapterContext> {
  const root = await mkdtemp(join(tmpdir(), "sc-adapter-pin-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const context: AdapterContext = { userid: "pin-test-user", home: join(root, "home"), workspace: join(root, "workspace") };
  await mkdir(context.workspace);
  return context;
}
async function setup(options: Partial<OpenCodeOptions> = {}, prepare?: (context: AdapterContext) => Promise<void>) {
  if (!binary) throw new Error("SUPERCLAW_OPENCODE_BIN must name the agent-assets/PIN executable");
  const context = await resource();
  await prepare?.(context);
  const settings: OpenCodeOptions = { command: [binary], startupMs: 30000, shutdownMs: 5000,
    nativeConfig: baseConfig, ...options };
  const adapter = new OpenCodeAdapter(settings);
  cleanups.push(() => adapter.stop());
  const ready = await adapter.start(context);
  return { adapter, context, settings, ready };
}
async function until(check: () => boolean | Promise<boolean>, budget = 10000): Promise<void> {
  const end = performance.now() + budget;
  while (performance.now() < end) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("pinned native condition timed out");
}
function live(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]);
  } catch { return false; }
}
async function toolProcess(context: AdapterContext): Promise<number> {
  let pid = 0;
  await until(async () => {
    try { pid = Number(await readFile(join(context.workspace, "long-tool.pid"), "utf8")); return Number.isSafeInteger(pid) && pid > 0; }
    catch { return false; }
  });
  return pid;
}
async function longTool(context: AdapterContext): Promise<void> {
  await writeFile(join(context.workspace, "long-tool.ts"), [
    "// SPDX-License-Identifier: Apache-2.0",
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("long-tool.pid", String(process.pid));',
    'process.on("SIGTERM", () => process.exit(0));',
    "setInterval(() => undefined, 1000);",
  ].join("\n"));
}
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const longCommand = `${shellQuote(process.execPath)} long-tool.ts`;
async function rawNative(modelURL?: string) {
  if (!binary) throw new Error("missing pinned executable");
  const context = await resource();
  const paths = persistentPaths(context);
  await Promise.all([context.home, ...Object.values(paths)].map((path) => mkdir(path, { recursive: true })));
  const credentials = { username: "opencode", password: crypto.randomUUID() };
  const config = nativeConfig(context, baseConfig, modelURL ? router(modelURL) : undefined, modelURL ? modelConfig : undefined);
  const child = await OpenCodeProcess.launch([binary], context.workspace, processEnvironment(context, paths, config, credentials), 30000);
  cleanups.push(() => child.stop());
  const client = new OpenCodeClient(await child.address, context.workspace, credentials);
  cleanups.push(async () => { client.close(); });
  await until(async () => { try { return record((await client.json("GET", "/global/health")).value).healthy === true; } catch { return false; } });
  return { client, context };
}

describe.skipIf(!binary)("real pinned OpenCode (opt-in, scripted upstream model)", () => {
  beforeAll(async () => {
    const expected = (await readFile(new URL("../../../../agent-assets/PIN", import.meta.url), "utf8")).trim();
    if (!binary) throw new Error("missing binary");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    const version = (await new Response(probe.stdout).text()).trim();
    expect(await probe.exited).toBe(0);
    expect(version).toBe(expected);
  });
  test.each([32768, 65536, 262144])("LRM net budgets reach the real pin without another reserve (%i local context)", async (localContext) => {
    const metadata = LrmInstanceInternalModelInfoSchema.parse({
      contract_version: 1, saved_revision: 1, effective_revision: 1, pending: false,
      aliases: LRM_ALIASES.map((alias) => {
        const context = alias === "local-model" ? localContext : alias === "cloud-model" ? 196608 : Math.min(localContext, 196608);
        return { alias, status: "ready", model: { upstream_id: "local", model_id: "fixture" },
          window: { upstream_id: "local", model_id: "fixture", tokenizer: "unknown", context,
            output_reserve: 8192, safety: 1024, usable: context - 9216, max_output: Math.min(32768, context - 1024),
            source: "deployment" }, vision: null, reasoning_effort: null, reasoning_efforts: null };
      }),
    });
    let first = true, total = 0;
    const model = scriptedModel(({ body }) => {
      if (JSON.stringify(body.messages).includes("PIN_CONTEXT_SUMMARY")) return { text: "The fixture tool completed; finish the task." };
      if (!first) return { text: "budget verified" };
      first = false;
      return { tool: "bash", arguments: { command: "printf budget", timeout: 10000 },
        usage: { prompt_tokens: total - 20, completion_tokens: 20, total_tokens: total } };
    });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig: modelConfiguration(metadata),
      environment: { OPENCODE_LRM_OUTPUT_BUDGET: "1" },
      router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "fixture", identityHeaders: () => ({}) },
      nativeConfig: { agent: { title: { disable: true }, summary: { disable: true }, compaction: { prompt: "PIN_CONTEXT_SUMMARY" } },
        permission: { bash: "allow" } },
    });
    for (const item of metadata.aliases) {
      if (!item.window) throw new Error("The fixture must supply each alias window");
      for (const atLimit of [false, true]) {
        first = true;
        total = item.window.usable - (atLimit ? 0 : 1);
        const start = model.requests.length;
        const events: AdapterEvent[] = [];
        const outcome = await adapter.prompt(await adapter.createThread(), { model: item.alias, text: "Run the budget fixture" },
          (event) => { events.push(event); });
        expect(outcome).toMatchObject({ status: "completed", reply: "budget verified" });
        // The current pin deliberately makes llmrouter/local-model reactive-only.
        const compact = atLimit && item.alias !== "local-model";
        expect(events.flatMap((event) => event.type === "context.compaction" ? [event.phase] : [])).toEqual(compact ? ["started", "completed"] : []);
        const requests = model.requests.slice(start);
        expect(requests).toHaveLength(compact ? 3 : 2);
        for (const request of requests) {
          expect(request.headers.get("x-opencode-context-usable")).toBe(String(item.window.usable));
          expect(request.headers.get("x-opencode-context-reserve")).toBe("0");
        }
      }
    }
  }, 60000);
  test.each([8192, 32768])("LRM requests retain output allowance across net input boundaries (%i)", async (output) => {
    const model = scriptedModel(() => ({ text: "output budget verified" }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({
      environment: { OPENCODE_LRM_OUTPUT_BUDGET: "1" },
      modelConfig: { revision: "output-budget", source: "trusted", compactionReserve: 0,
        models: LRM_ALIASES.map((id) => ({ id, context: 65536, input: 56320, output })) },
      router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "fixture", identityHeaders: () => ({}) },
      nativeConfig: { ...baseConfig, default_agent: "verify", agent: { ...record(baseConfig.agent),
        verify: { mode: "primary", prompt: "Reply briefly.", tools: { "*": false } } } },
    });
    for (const alias of LRM_ALIASES) {
      const first = model.requests.length;
      await adapter.prompt(await adapter.createThread(), { model: alias, text: "ping" }, () => undefined);
      const overhead = Number(model.requests[first]?.headers.get("x-opencode-next-request-estimate")) - 1;
      expect(overhead).toBeGreaterThan(0);
      for (const estimate of [54036, 56319, 56320, 56321, 70000]) {
        const start = model.requests.length;
        const outcome = await adapter.prompt(await adapter.createThread(),
          { model: alias, text: "x".repeat((estimate - overhead) * 4) }, () => undefined);
        expect(outcome).toMatchObject({ status: "completed", reply: "output budget verified" });
        expect(model.requests.length - start).toBe(1);
        const request = model.requests[start];
        if (!request) throw new Error("The pin must send one request per boundary case");
        expect(Number(request.headers.get("x-opencode-next-request-estimate"))).toBe(estimate);
        expect(request.body.max_tokens).toBe(output);
      }
    }
  }, 60000);
  test.each([undefined, "0"])("requests without the LRM budget opt-in retain legacy clamping (%s)", async (flag) => {
    const model = scriptedModel(() => ({ text: "legacy allowance received" }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({
      environment: flag === undefined ? {} : { OPENCODE_LRM_OUTPUT_BUDGET: flag },
      modelConfig: { revision: "windows-output-budget", source: "trusted",
        models: LRM_ALIASES.map((id) => ({ id, context: 262144, output: 8192 })) },
      router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "fixture", identityHeaders: () => ({}) },
      nativeConfig: { ...baseConfig, default_agent: "verify", agent: { ...record(baseConfig.agent),
        verify: { mode: "primary", prompt: "Reply briefly.", tools: { "*": false } } } },
    }, async (context) => {
      const plugins = join(context.home, "opencode", "config", "plugins");
      await mkdir(plugins, { recursive: true });
      await writeFile(join(plugins, "output-budget.ts"), [
        '// SPDX-License-Identifier: Apache-2.0',
        'export default async () => ({ "chat.params": async (_input, output) => { output.maxOutputTokens = 32768; } });',
      ].join("\n"));
    });
    for (const alias of LRM_ALIASES) {
      const first = model.requests.length;
      await adapter.prompt(await adapter.createThread(), { model: alias, text: "ping" }, () => undefined);
      const overhead = Number(model.requests[first]?.headers.get("x-opencode-next-request-estimate")) - 1;
      expect(overhead).toBeGreaterThan(0);
      expect(model.requests[first]?.body.max_tokens).toBe(32768);
      const outcome = await adapter.prompt(await adapter.createThread(),
        { model: alias, text: "x".repeat((249856 - overhead) * 4) }, () => undefined);
      expect(outcome).toMatchObject({ status: "completed", reply: "legacy allowance received" });
      expect(model.requests.length - first).toBe(2);
      // No limit.input: 262144 - 8192 = 253952 input budget; 4096 remains.
      expect(model.requests[first + 1]?.headers.get("x-opencode-next-request-estimate")).toBe("249856");
      expect(model.requests[first + 1]?.body.max_tokens).toBe(4096);
    }
  }, 60000);
  test("a plugin may override a stale output default before LRM applies its ceiling", async () => {
    const model = scriptedModel(() => ({ text: "plugin allowance received" }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig,
      environment: { OPENCODE_LRM_OUTPUT_BUDGET: "1" },
      router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "fixture", identityHeaders: () => ({}) },
    }, async (context) => {
      const plugins = join(context.home, "opencode", "config", "plugins");
      await mkdir(plugins, { recursive: true });
      await writeFile(join(plugins, "output-budget.ts"), [
        '// SPDX-License-Identifier: Apache-2.0',
        'export default async () => ({ "chat.params": async (_input, output) => { output.maxOutputTokens = 32768; } });',
      ].join("\n"));
    });
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Reply briefly" }, () => undefined);
    expect(outcome).toMatchObject({ status: "completed", reply: "plugin allowance received" });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.body.max_tokens).toBe(32768);
  }, 60000);
  test.each([
    { code: "context_compaction_exhausted", message: "The selected model has insufficient output space after context recovery", status: 400, mapped: "context_compaction_exhausted" },
    { code: "output_budget_exhausted", message: "The selected model has insufficient output space", status: 400, mapped: "execution_failed" },
    { code: "context_window_unknown", message: "The selected upstream has no known context window", status: 424, mapped: "context_window_unknown" },
    { code: "local_model_busy", message: "The local model service is busy; retry later", status: 424, mapped: "local_model_busy" },
  ])("terminal LRM error $code is not retried or compacted", async ({ code, message, status, mapped }) => {
    const model = scriptedModel(() => ({ error: message, status, code }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig,
      environment: { OPENCODE_LRM_OUTPUT_BUDGET: "1" },
      router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "fixture", identityHeaders: () => ({}) } });
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Run the fixture" },
      (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "failed", error: { code: mapped } });
    expect(model.requests).toHaveLength(1);
    expect(events.filter((event) => event.type === "context.compaction")).toEqual([]);
  }, 60000);
  test("F8: empty-model Adapter readiness makes no model request; submitted execution fails safely", async () => {
    const model = scriptedModel(() => ({ error: "No model configured", status: 400 }));
    cleanups.push(() => model.stop());
    const { adapter, ready } = await setup();
    expect(ready.ready).toBe(true);
    expect((await adapter.readiness()).ready).toBe(true);
    expect(model.requests).toHaveLength(0);
    const handle = await adapter.createThread();
    // No router: the Adapter disabled every provider, so it fails from its own configuration.
    const outcome = await adapter.prompt(handle, { model: "auto", text: "missing model" }, () => undefined);
    expect(outcome.status).toBe("failed");
    if (outcome.status !== "completed") expect(outcome.error.code).toBe("provider_unset");
    expect(outcome.reply).toBe("");
    expect(model.requests).toHaveLength(0);
    // Not quarantined: the same thread answers the same way and can be deleted.
    expect(await adapter.prompt(handle, { model: "auto", text: "again" }, () => undefined)).toMatchObject({ status: "failed", error: { code: "provider_unset" } });
    expect(await adapter.deleteThread(handle)).toMatchObject({ deleted: true });
  }, 60000);
  test.each(["reasoning_content", "reasoning"] as const)("streamed %s becomes one reasoning part, apart from the reply", async (field) => {
    const model = scriptedModel(() => ({ text: "visible answer", reasoning: { field, chunks: ["PIN_", "REASONING_", "TEXT"] } }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL) });
    const events: AdapterEvent[] = [];
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "Reply briefly." }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "visible answer" });
    const deltas = events.flatMap((event) => event.type === "assistant.reasoning.delta" ? [event.text] : []);
    const completed = events.flatMap((event) => event.type === "assistant.reasoning.completed" ? [event.text] : []);
    expect(completed).toEqual(["PIN_REASONING_TEXT"]);
    expect(deltas.join("")).toBe("PIN_REASONING_TEXT");
    expect(JSON.stringify(events.filter((event) => event.type.startsWith("assistant.text") || event.type === "trace.part"))).not.toContain("PIN_REASONING");
    expect(JSON.stringify(await adapter.history(handle))).not.toContain("PIN_REASONING");
  }, 60000);
  test("F8 native protocol: basic health leaves the persistent session list empty", async () => {
    const { client } = await rawNative();
    expect((await client.json("GET", "/session")).value).toEqual([]);
    await client.json("GET", "/global/health");
    expect((await client.json("GET", "/session")).value).toEqual([]);
  }, 60000);
  test("trusted 32K generation budget reaches the pinned native request without the 32000 default ceiling", async () => {
    const model = scriptedModel(() => ({ text: "32K configured" }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({
      router: router(model.baseURL),
      modelConfig: { revision: "32k", source: "trusted",
        models: [{ id: "auto", context: 65536, input: 56320, output: 32768 }] },
    });
    expect(await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Reply briefly." },
      () => undefined)).toMatchObject({ status: "completed", reply: "32K configured" });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.body.max_tokens).toBe(32768);
  }, 60000);
  test("simplified fixed alias: execution-time model rejection does not block a later explicit prompt", async () => {
    let configured = false;
    const model = scriptedModel(() => configured ? { text: "configured explicitly" } : { error: "No user model configured", status: 400 });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL) });
    expect(model.requests).toHaveLength(0);
    const handle = await adapter.createThread();
    expect((await adapter.prompt(handle, { model: "auto", text: "before configuration" }, () => undefined)).status).toBe("failed");
    configured = true;
    expect(await adapter.prompt(handle, { model: "auto", text: "after configuration" }, () => undefined)).toMatchObject({ status: "completed", reply: "configured explicitly" });
    expect(model.requests).toHaveLength(2);
    expect((await adapter.readiness()).ready).toBe(true);
  }, 60000);
  test("router 424 keeps model_not_configured; the same thread recovers and deletes", async () => {
    let configured = false;
    const model = scriptedModel(() => configured ? { text: "configured" } : { error: "No model is configured for auto", status: 424 });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL) });
    const handle = await adapter.createThread();
    const rejected = await adapter.prompt(handle, { model: "auto", text: "before configuration" }, () => undefined);
    expect(rejected).toMatchObject({ status: "failed", error: { code: "model_not_configured", message: "No model is configured for auto" } });
    configured = true;
    expect(await adapter.prompt(handle, { model: "auto", text: "after configuration" }, () => undefined)).toMatchObject({ status: "completed", reply: "configured" });
    expect(await adapter.deleteThread(handle)).toMatchObject({ deleted: true });
  }, 60000);

  test.each([
    { stream: false, status: 502, code: "upstream_auth", message: "The model provider rejected the router's credentials" },
    { stream: false, status: 429, code: "upstream_rate_limited", message: "The model provider is rate limiting requests" },
    { stream: true, status: 200, code: "upstream_rejected", message: "The model provider rejected the request" },
    { stream: true, status: 200, code: "upstream_timeout", message: "The model provider timed out" },
  ])("LRM $code reaches the Adapter after native processing (stream=$stream)", async ({ stream, status, code, message }) => {
    const error = { code, message };
    const partial = { choices: [{ index: 0, delta: { content: "partial reply" }, finish_reason: null }] };
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      return stream ? new Response(`data: ${JSON.stringify(partial)}\n\ndata: ${JSON.stringify({ error })}\n\n`,
        { headers: { "content-type": "text/event-stream" } })
        // Keep the pin's real retries, but avoid the backoff delay in this transport fixture.
        : Response.json({ error }, { status, headers: { "retry-after-ms": "1" } });
    } });
    cleanups.push(async () => { server.stop(true); });
    const { adapter } = await setup({ modelConfig, router: router(`http://127.0.0.1:${server.port}/v1`) });
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "Run the failure fixture" }, () => undefined);
    expect(outcome).toMatchObject({ status: "failed", error });
    const history = await adapter.history(handle);
    expect(history.items.findLast((item) => item.role === "assistant")?.error).toEqual(error);
  }, 120000);

  test("a recovered LRM HTTP failure does not replace the successful final outcome", async () => {
    let calls = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      if (++calls === 1) return Response.json({ error: { code: "upstream_unavailable", message: "The model provider could not be reached" } },
        { status: 502, headers: { "retry-after-ms": "1" } });
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    } });
    cleanups.push(async () => { server.stop(true); });
    const { adapter } = await setup({ modelConfig, router: router(`http://127.0.0.1:${server.port}/v1`) });
    expect(await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Run the recovery fixture" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "recovered" });
    expect(calls).toBe(2);
  }, 60000);
  test.each([429, 502, 503])("LRM retry policy still recovers from a transient %i", async (status) => {
    let attempts = 0;
    const model = scriptedModel(() => ++attempts === 1
      ? { error: "fixture transient failure", status, code: "upstream_unavailable" } : { text: "recovered" });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, environment: { OPENCODE_LRM_TIMEOUT_FAIL_FAST: "1" },
      router: { ...router(model.baseURL), providerID: "llmrouter" } });
    expect(await adapter.prompt(await adapter.createThread(), { model: "auto", text: "retry fixture" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "recovered" });
    expect(attempts).toBe(2);
  }, 30000);
  test("an ordinary HTTP 200 refusal reply completes rather than becoming a timeout or unavailable error", async () => {
    const model = scriptedModel(() => ({ text: "I cannot answer that request." }));
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, environment: { OPENCODE_LRM_TIMEOUT_FAIL_FAST: "1" },
      router: { ...router(model.baseURL), providerID: "llmrouter" } });
    expect(await adapter.prompt(await adapter.createThread(), { model: "auto", text: "synthetic refusal fixture" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "I cannot answer that request." });
    expect(model.requests).toHaveLength(1);
  }, 30000);
  test.each([
    { enabled: "0", providerID: "llmrouter", code: "upstream_timeout" },
    { enabled: "1", providerID: "router", code: "upstream_timeout" },
    { enabled: "1", providerID: "llmrouter", code: "other_timeout" },
  ])("LRM retry opt-in preserves other 504 behavior (%j)", async ({ enabled, providerID, code }) => {
    let attempts = 0;
    const model = scriptedModel(() => ++attempts === 1
      ? { error: "fixture timeout", status: 504, code } : { text: "recovered" });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, environment: { OPENCODE_LRM_TIMEOUT_FAIL_FAST: enabled },
      router: { ...router(model.baseURL), providerID } });
    expect(await adapter.prompt(await adapter.createThread(), { model: "auto", text: "control fixture" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "recovered" });
    expect(attempts).toBe(2);
  }, 30000);
  test("each prompt's model reaches the upstream and is reported back, switching within one session", async () => {
    const model = scriptedModel(({ body }) => ({ text: `served by ${String(body.model)}` }));
    cleanups.push(() => model.stop());
    const two = { ...modelConfig, models: [...modelConfig.models, { id: "local-model", context: 65536, output: 8192 }] };
    const { adapter } = await setup({ modelConfig: two, router: router(model.baseURL) });
    const handle = await adapter.createThread();
    for (const alias of ["local-model", "auto", "local-model"]) {
      expect(await adapter.prompt(handle, { model: alias, text: `use ${alias}` }, () => undefined))
        .toMatchObject({ status: "completed", reply: `served by ${alias}`, model: { providerID: "router", modelID: alias } });
    }
    expect(model.requests.map((request) => request.body.model)).toEqual(["local-model", "auto", "local-model"]);
  }, 60000);
  test("F4/F6: fixed database ignores historical files; history, cursor pages and durable handle survive native restart", async () => {
    const model = scriptedModel(({ body }) => ({ text: `fixed reply: ${lastUser(body)}` }));
    cleanups.push(() => model.stop());
    const { adapter, context, settings } = await setup({ modelConfig, router: {
      providerID: "router", baseURL: model.baseURL, dataKey: "pin-test-data-key", identityHeaders: (userid) => ({ "x-test-user": userid }),
    } }, async (context) => {
      const data = join(context.home, "opencode", "data", "opencode");
      await mkdir(data, { recursive: true });
      for (const suffix of ["", "-wal", "-shm"]) await writeFile(join(data, `opencode-dev.db${suffix}`), "historical state");
    });
    const handle = await adapter.createThread({ title: "fixed pin integration" });
    expect(await Bun.file(join(context.home, "opencode", "data", "opencode", "opencode.db")).exists()).toBe(true);
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "auto", text: "first" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "fixed reply: first" });
    const completed = events.flatMap((event) => event.type === "assistant.text.completed" ? [event.text] : []);
    expect(completed.join("\n")).toBe(outcome.reply);
    expect(events.filter((event) => event.type === "assistant.text.delta").map((event) => event.text).join("")).toBe(outcome.reply);
    const history = await adapter.history(handle);
    expect(history.items.at(-1)?.content).toEqual([{ type: "text", text: outcome.reply, partRef: expect.any(String) }]);
    const page = await adapter.history(handle, { limit: 1 });
    expect(page.items).toHaveLength(1);
    if (!page.nextCursor) throw new Error("expected native cursor");
    expect((await adapter.history(handle, { cursor: page.nextCursor, limit: 1 })).items[0]?.role).toBe("user");
    expect(model.requests.length).toBeGreaterThan(0);
    for (const request of model.requests) {
      expect(request.headers.get("authorization")).toBe("Bearer pin-test-data-key");
      expect(request.headers.get("x-test-user")).toBe(context.userid);
      expect(request.headers.get("x-session-id")).toBeTruthy();
    }
    await adapter.stop();
    const replacement = new OpenCodeAdapter(settings);
    cleanups.push(() => replacement.stop());
    await replacement.start(context);
    expect(await replacement.history(handle)).toEqual(history);
    expect(await replacement.prompt(handle, { model: "auto", text: "second" }, () => undefined)).toMatchObject({ status: "completed", reply: "fixed reply: second" });
    const modelMessages = model.requests.at(-1)?.body.messages;
    if (!Array.isArray(modelMessages)) throw new Error("expected model request messages");
    const dialogue = modelMessages.map(record).filter((item) => item.role === "user" || item.role === "assistant");
    expect(dialogue.map((item) => item.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(dialogue[0].content)).toContain("first");
    expect(JSON.stringify(dialogue[1].content)).toContain("fixed reply: first");
    expect(JSON.stringify(dialogue[2].content)).toContain("second");
    for (const suffix of ["", "-wal", "-shm"]) {
      expect(await readFile(join(context.home, "opencode", "data", "opencode", `opencode-dev.db${suffix}`), "utf8")).toBe("historical state");
    }
    await replacement.deleteThread(handle);
    await expect(replacement.history(handle)).rejects.toMatchObject({ code: "not_found" });
  }, 60000);
  test("F1 native protocol: concurrent prompts in one session join one native runner", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const model = scriptedModel(async ({ body }) => { await gate; return { text: `native reply: ${lastUser(body)}` }; });
    cleanups.push(() => model.stop());
    const { client } = await rawNative(model.baseURL);
    const root = record((await client.json("POST", "/session", {})).value).id;
    if (typeof root !== "string") throw new Error("missing native session");
    const firstID = inputMessageID();
    const first = client.json("POST", `/session/${root}/message`, { messageID: firstID, parts: [{ type: "text", text: "first native input" }] }, 0);
    await until(() => model.requests.length === 1);
    const secondID = inputMessageID();
    const second = client.json("POST", `/session/${root}/message`, { messageID: secondID, parts: [{ type: "text", text: "second native input" }] }, 0);
    await until(async () => {
      const all = (await client.json("GET", `/session/${root}/message`)).value;
      return Array.isArray(all) && all.map(message).some((item) => item.info.id === secondID);
    });
    expect(model.requests.length).toBe(1);
    release();
    const [one, two] = (await Promise.all([first, second])).map((response) => message(response.value));
    expect(one.info.id).toBe(two.info.id);
    expect(one.info.parentID).toBe(secondID);
    expect(model.requests).toHaveLength(2);
  }, 60000);
  test("real bash approval: once runs the command; deny never creates its output file", async () => {
    const model = scriptedModel(({ body }) => {
      if (hasToolResult(body)) return { text: "tool finished" };
      const decision = lastUser(body).includes("deny") ? "deny" : "once";
      return { tool: "bash", arguments: { command: `printf verified > approval-${decision}.txt`, timeout: 10000 } };
    });
    cleanups.push(() => model.stop());
    const { adapter, context } = await setup({ modelConfig, router: router(model.baseURL), nativeConfig: { ...baseConfig, permission: { bash: "ask", external_directory: "allow" } } });
    for (const decision of ["once", "deny"] as const) {
      const events: AdapterEvent[] = [];
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: `permission-${decision}` }, async (event) => {
        events.push(event);
        if (event.type === "approval.requested") await adapter.replyApproval(event.approvalRef, decision);
      });
      expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
      expect(events.filter((event) => event.type === "approval.resolved")).toHaveLength(1);
      if (decision === "once") {
        expect(outcome.status).toBe("completed");
        expect(await readFile(join(context.workspace, "approval-once.txt"), "utf8")).toBe("verified");
      } else await expect(readFile(join(context.workspace, "approval-deny.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 60000);
  test("one running prompt keeps its in-flight response and accepts a changed endpoint snapshot on its next request", async () => {
    let published = "old";
    const snapshots: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const model = scriptedModel(async ({ body }) => {
      const snapshot = published;
      snapshots.push(snapshot);
      if (hasToolResult(body)) return { text: `next snapshot: ${snapshot}` };
      await gate;
      return { tool: "bash", arguments: { command: `printf ${snapshot}`, timeout: 10000 } };
    });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL), nativeConfig: { ...baseConfig, permission: { bash: "allow" } } });
    const events: AdapterEvent[] = [];
    const pending = adapter.prompt(await adapter.createThread(), { model: "auto", text: "two snapshots" }, (event) => { events.push(event); });
    try {
      await until(() => snapshots.length === 1);
      published = "new";
      expect((await adapter.readiness()).ready).toBe(true);
    } finally { release(); }
    expect(await pending).toMatchObject({ status: "completed", reply: "next snapshot: new" });
    expect(snapshots).toEqual(["old", "new"]);
    expect(events.some((event) => event.type === "tool.call.completed" && event.output === "old")).toBe(true);
  }, 60000);
  test("a variant sends its reasoning_effort on every model call of the turn, a sub-agent's included; titles send none", async () => {
    const model = scriptedModel(({ body }) => {
      if (lastUser(body).includes("child-return")) return { text: "child-native-result" };
      if (hasToolResult(body)) return { text: "root-native-result" };
      if (lastUser(body).includes("launch-child")) {
        return { tool: "task", arguments: { description: "effort child", subagent_type: "pin-worker", prompt: "child-return" } };
      }
      return { text: "plain-reply" };
    });
    cleanups.push(() => model.stop());
    // Titles enabled: the pin's small request uses the first variant, which must send no reasoning_effort.
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL), nativeConfig: {
      agent: { summary: { disable: true }, "pin-worker": { mode: "subagent", description: "Effort worker" } },
      permission: { task: "allow" } } });
    const efforts = (from: number) => model.requests.slice(from).map((request) => request.body.reasoning_effort ?? null);
    const handle = await adapter.createThread();
    let start = model.requests.length;
    expect(await adapter.prompt(handle, { model: "auto", text: "launch-child", reasoningEffort: "high" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "root-native-result" });
    await until(() => model.requests.some((request) => request.body.reasoning_effort === undefined));
    const turn = model.requests.slice(start).filter((request) => Array.isArray(request.body.tools) && request.body.tools.length > 0);
    // Root call, child call and the root's follow-up after the task result: all three carry the variant.
    expect(turn.length).toBeGreaterThanOrEqual(3);
    expect(turn.every((request) => request.body.reasoning_effort === "high")).toBe(true);
    const small = model.requests.slice(start).filter((request) => !Array.isArray(request.body.tools) || request.body.tools.length === 0);
    expect(small.length).toBeGreaterThan(0);
    expect(small.every((request) => request.body.reasoning_effort === undefined)).toBe(true);
    for (const [variant, sent] of [[undefined, null], ["model_default", "model_default"], ["off", "off"], ["low", "low"]] as const) {
      start = model.requests.length;
      // A new thread each time: the scripted model answers by what the conversation already holds.
      expect(await adapter.prompt(await adapter.createThread(), { model: "auto", text: `plain ${variant}`,
        ...(variant ? { reasoningEffort: variant } : {}) }, () => undefined)).toMatchObject({ status: "completed", reply: "plain-reply" });
      expect(efforts(start).filter((_, index) => Array.isArray(model.requests[start + index]?.body.tools))).toEqual([sent]);
    }
  }, 60000);
  test("traced calls carry the requested effort and first output time; schema-invalid tool arguments fail as invalid input", async () => {
    const model = scriptedModel(({ body }) => hasToolResult(body) ? { text: "read failed" } : { tool: "read", arguments: { wrong: 1 } });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL) });
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    expect(await adapter.prompt(handle, { model: "auto", text: "invalid-read", reasoningEffort: "high" }, (event) => { events.push(event); }))
      .toMatchObject({ status: "completed", reply: "read failed" });
    const traced = async (role: "tool" | "text") => {
      const part = events.find((event) => event.type === "trace.part" && event.role === "assistant" && event.content.type === role);
      if (part?.type !== "trace.part") throw new Error(`missing ${role} trace part`);
      return adapter.traceMessage(handle, part.agentRef, part.messageRef);
    };
    const call = await traced("tool");
    expect(call).toMatchObject({ reasoningEffort: "high", callError: null, finishReason: "tool-calls" });
    expect(call.parts.find((part) => part.content.type === "tool")?.content).toMatchObject({ tool: "read", status: "error",
      errorKind: "invalid_input", outputTruncated: null });
    const reply = await traced("text");
    expect(reply).toMatchObject({ reasoningEffort: "high", callError: null, finishReason: "stop", firstOutputMs: expect.any(Number) });
  }, 60000);
  test("real task ownership and workspace AGENTS/project-defined agents reach the native model", async () => {
    const model = scriptedModel(({ body }) => {
      if (lastUser(body).includes("child-return")) return { text: "child-native-result" };
      if (hasToolResult(body)) return { text: "root-native-result" };
      return { tool: "task", arguments: { description: "test child ownership", subagent_type: "pin-worker", prompt: "child-return" } };
    });
    cleanups.push(() => model.stop());
    const { adapter } = await setup({ modelConfig, router: router(model.baseURL), nativeConfig: { ...baseConfig, permission: { task: "allow" } } }, async (context) => {
      await writeFile(join(context.workspace, "AGENTS.md"), "PIN_PROJECT_RULE: keep test replies deterministic.");
      await writeFile(join(context.workspace, "opencode.json"), JSON.stringify({ agent: { "pin-worker": { mode: "subagent", description: "Integration test worker", prompt: "PIN_PROJECT_AGENT: return the scripted result." } } }));
    });
    const events: AdapterEvent[] = [];
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "auto", text: "launch-child" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "root-native-result" });
    const start = events.find((event) => event.type === "trace.part" && event.role === "user" && event.delegationCallRef);
    if (start?.type !== "trace.part") throw new Error("missing child start message");
    expect(await adapter.childOutcome(handle, start.agentRef, start.messageRef, [], 1000)).toMatchObject({ outcome: "completed", error: null });
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(1);
    expect(events.flatMap((event) => event.type === "subagent.text.completed" ? [event.text] : [])).toEqual(["child-native-result"]);
    expect(outcome.usage.correlations.filter((item) => item.scope === "conversation")).toHaveLength(2);
    expect(model.requests.some((request) => JSON.stringify(request.body.messages).includes("PIN_PROJECT_RULE"))).toBe(true);
    expect(model.requests.some((request) => JSON.stringify(request.body.messages).includes("PIN_PROJECT_AGENT"))).toBe(true);
  }, 60000);
  test("F2: cancelling a real long bash command interrupts its reply and its observed process exits", async () => {
    const model = scriptedModel(({ body }) => lastUser(body).includes("after-cancel") ? { text: "continued explicitly" } : { tool: "bash", arguments: { command: longCommand, timeout: 60000 } });
    cleanups.push(() => model.stop());
    const { adapter, context } = await setup({ modelConfig, router: router(model.baseURL), nativeConfig: { ...baseConfig, permission: { bash: "allow", external_directory: "allow" } } }, longTool);
    const handle = await adapter.createThread();
    const running = adapter.prompt(handle, { model: "auto", text: "long-tool" }, () => undefined);
    const pid = await toolProcess(context);
    expect(live(pid)).toBe(true);
    expect(await adapter.cancel(handle)).toMatchObject({ requested: true, stopped: false });
    expect((await running).status).toBe("interrupted");
    await until(() => !live(pid), 5000);
    expect(live(pid)).toBe(false);
    expect((await adapter.prompt(handle, { model: "auto", text: "after-cancel" }, () => undefined)).status).toBe("completed");
  }, 60000);
  test("F2/F3: nested task approval, running deletion and native descendant absence; workspace remains", async () => {
    const model = scriptedModel(({ body }) => {
      const input = lastUser(body);
      if (input.includes("long-child")) return { tool: "bash", arguments: { command: longCommand, timeout: 60000 } };
      if (input.includes("spawn-inner")) return { tool: "task", arguments: { description: "inner worker", subagent_type: "pin-worker", prompt: "long-child" } };
      return { tool: "task", arguments: { description: "outer worker", subagent_type: "pin-worker", prompt: "spawn-inner" } };
    });
    cleanups.push(() => model.stop());
    const { adapter, context } = await setup({ modelConfig, router: router(model.baseURL), nativeConfig: {
      agent: { title: { disable: true }, summary: { disable: true }, "pin-worker": { mode: "subagent", description: "Test nested worker", permission: { task: "allow", bash: "ask", external_directory: "allow" } } },
      permission: { task: "allow", external_directory: "allow" }, subagent_depth: 3,
    } }, longTool);
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const running = adapter.prompt(handle, { model: "auto", text: "launch-nested" }, async (event) => {
      events.push(event);
      if (event.type === "approval.requested") await adapter.replyApproval(event.approvalRef, "once");
    });
    const pid = await toolProcess(context);
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(2);
    expect(events.filter((event) => event.type === "approval.requested")).toHaveLength(1);
    const result = await adapter.deleteThread(handle);
    expect(result).toEqual({ deleted: true, executionStopped: "unconfirmed" });
    const outcome = await running;
    expect(outcome.status).toBe("interrupted");
    const count = events.length;
    await until(() => !live(pid), 5000);
    const refs = new References(context);
    const sessions = outcome.usage.correlations.filter((item) => item.scope === "conversation");
    expect(sessions).toHaveLength(3);
    for (const item of sessions) await expect(adapter.history(refs.thread(item.id))).rejects.toMatchObject({ code: "not_found" });
    expect(events.length).toBe(count);
    expect(await readFile(join(context.workspace, "long-tool.pid"), "utf8")).toBe(String(pid));
  }, 60000);
  // A 1x1 PNG: the native read tool sniffs the bytes, not the extension.
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const imageParts = (body: NativeObject): string[] => (Array.isArray(body.messages) ? body.messages : []).flatMap((item: unknown) => {
    const content = record(item).content;
    return Array.isArray(content) ? content.flatMap((part: unknown) => {
      const value = record(part);
      return value.type === "image_url" ? [String(record(value.image_url).url)] : [];
    }) : [];
  });
  test.each([true, false, undefined])("an attached image read with the native tool reaches the model only when vision is %p", async (vision) => {
    let readTarget = "";
    const model = scriptedModel(({ body }) => hasToolResult(body)
      ? { text: imageParts(body).length ? "image received" : "no image" }
      : { tool: "read", arguments: { filePath: readTarget } });
    cleanups.push(() => model.stop());
    const config: ModelConfiguration = { ...modelConfig, models: modelConfig.models.map((item) => vision === undefined ? item : { ...item, vision }) };
    const { adapter, context } = await setup({ modelConfig: config, router: router(model.baseURL), nativeConfig: { ...baseConfig, permission: { read: "allow" } } },
      async (context) => { await mkdir(join(context.workspace, "uploads")); await writeFile(join(context.workspace, "uploads", "pixel.png"), PNG); });
    readTarget = join(context.workspace, "uploads", "pixel.png");
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "describe the picture", attachments: ["uploads/pixel.png"] }, () => undefined);
    expect(outcome).toMatchObject({ status: "completed", reply: vision ? "image received" : "no image" });
    // Two requests: the read call, then the answer that carries the tool result.
    expect(model.requests).toHaveLength(2);
    const final = model.requests[1]?.body ?? {};
    if (vision) expect(imageParts(final)).toEqual([`data:image/png;base64,${PNG.toString("base64")}`]);
    else {
      expect(imageParts(final)).toEqual([]);
      expect(JSON.stringify(final.messages)).toContain("this model does not support image input");
    }
  }, 60000);
  test("after start, the workspace skills the real pin skipped are logged by directory", async () => {
    const lines: string[] = [];
    const previous = setLogSink((line) => { if (line.includes(" skills.")) lines.push(line); });
    cleanups.push(async () => setLogSink(previous));
    await setup({}, async (context) => {
      for (const [dir, text] of [["skills/loaded", "---\nname: pin-loaded\ndescription: d\n---\nBody"],
        ["skill/nested/deeper", "---\nname: pin-nested\ndescription: d\n---\nBody"], ["skills/nameless", "---\ndescription: d\n---\nBody"]]) {
        await mkdir(join(context.workspace, ".opencode", dir), { recursive: true });
        await writeFile(join(context.workspace, ".opencode", dir, "SKILL.md"), text);
      }
    });
    await until(() => lines.length >= 2);
    expect(lines[0]).toMatch(/ skills\.loaded .*workspace_count=3 /);
    expect(lines[1]).toMatch(/ skills\.skipped .*reason=not_loaded count=1 skills=skills\/nameless$/);
  }, 60000);
});
