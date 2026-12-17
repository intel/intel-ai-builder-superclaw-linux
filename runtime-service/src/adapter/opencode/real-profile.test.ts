// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterEvent, QueueCall, QueueOwner } from "../types";
import { OpenCodeAdapter } from "./adapter";
import type { NativeObject } from "./protocol/values";
import { scriptedMcp } from "./testing/mcp-server";
import { hasToolResult, lastUser, scriptedModel, type ModelReply, type ModelRequest } from "./testing/model-server";

const binary = process.env.SUPERCLAW_OPENCODE_BIN;
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Test-only additions to the copied profile: tool files, permissions of the primary agent, agents and native configuration. */
type Fixture = { tools?: Record<string, string>; permission?: NativeObject; agents?: NativeObject; config?: NativeObject };

async function setup(respond: (request: ModelRequest) => ModelReply | Promise<ModelReply>, outputFixture = false, titles = false, vision = true, searchFixture = false, webfetchFixture = false,
  fixture: Fixture = {}) {
  if (!binary) throw new Error("SUPERCLAW_OPENCODE_BIN must name the agent-assets/PIN executable");
  const root = await mkdtemp(join(tmpdir(), "sc-current-pro-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), source = join(root, "pro"), dependencies = join(root, "dependencies");
  await mkdir(workspace);
  await cp(join(repo, "agent-assets/agent-config/pro"), source, { recursive: true });
  await cp(join(repo, "agent-assets/opencode-deps"), dependencies, { recursive: true });
  await symlink(join(repo, "node_modules"), join(dependencies, "node_modules"), "dir");
  const python = join(root, "search-bridge");
  if (searchFixture) {
    // Fake only the Python subprocess boundary; the shipped search tool, profile and native metadata path run unchanged.
    await writeFile(python, `#!/bin/sh\n# SPDX-License-Identifier: Apache-2.0\nprintf '%s' '{"status":"ok","results":[{"url":"https://example.com/Case?q=Keep#section","title":"Example source","content":"The reported value is 12."}]}'\n`, { mode: 0o755 });
  }
  if (outputFixture) {
    // Exercise the same native directory-tool truncation path as the Python wrappers without Python dependencies.
    await writeFile(join(source, "tools/fixture_output.ts"), [
      "// SPDX-License-Identifier: Apache-2.0",
      'import { tool } from "@opencode-ai/plugin";',
      'export default tool({ description: "Synthetic large output", args: {}, async execute() {',
      'return "CUSTOM_HEAD\\n" + "fixture row\\n".repeat(500) + "CUSTOM_TAIL";',
      "} });",
    ].join("\n"));
  }
  for (const [name, text] of Object.entries(fixture.tools ?? {})) await writeFile(join(source, "tools", name), text);
  const permission = { ...(outputFixture ? { fixture_output: "allow" } : {}), ...(webfetchFixture ? { webfetch: "allow" } : {}), ...fixture.permission };
  const model = scriptedModel((request) => request.headers.get("superclaw-agent") === "title"
    ? { text: "Profile regression" } : respond(request));
  cleanups.push(() => model.stop());
  // A stand-in npm registry: startup must find every package preinstalled and never ask for one.
  const registryRequests: string[] = [];
  const registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
    registryRequests.push(new URL(request.url).pathname);
    return new Response("not found", { status: 404 });
  } });
  cleanups.push(() => registry.stop(true));
  const adapter = new OpenCodeAdapter({
    command: [binary], profile: { source, dependencies },
    environment: { npm_config_registry: `http://127.0.0.1:${registry.port}`, ...(searchFixture ? { OPENCODE_PYTHON: python } : {}) },
    modelConfig: { revision: "profile-regression", source: "trusted",
      models: ["local-model", "cloud-model", "auto"].map((id) => ({ id, context: 65536, output: 8192, vision })) },
    router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "synthetic-test-key", identityHeaders: () => ({}) },
    nativeConfig: {
      ...fixture.config,
      agent: { ...(titles ? {} : { title: { disable: true } }), summary: { disable: true }, ...fixture.agents,
        ...(Object.keys(permission).length ? { "superclaw-default": { permission } } : {}) },
      ...(outputFixture ? { tool_output: { max_bytes: 1024 } } : {}),
    },
  });
  cleanups.push(() => adapter.stop());
  expect((await adapter.start({ userid: "profile-test", home: join(root, "home"), workspace })).ready).toBe(true);
  return { adapter, model, workspace, registryRequests };
}

describe.skipIf(!binary)("current pro cleanup via pinned OpenCode (opt-in, scripted model)", () => {
  beforeAll(async () => {
    if (!binary) throw new Error("missing pinned binary");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    expect((await new Response(probe.stdout).text()).trim()).toBe((await readFile(join(repo, "agent-assets/PIN"), "utf8")).trim());
    expect(await probe.exited).toBe(0);
  });

  test("the primary agent exposes direct search without delegation and retains model budgets and LRM correlation", async () => {
    let file = "";
    const { adapter, model, workspace, registryRequests } = await setup(({ body }) => {
      if (hasToolResult(body)) return { text: "root-complete" };
      return { tool: "read", arguments: { filePath: file } };
    });
    file = join(workspace, "fixture.txt");
    await writeFile(file, "Profile fixture");
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Read the fixture" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "root-complete" });
    // Plugins loaded for the turn, so the native dependency checks of every config directory have finished.
    expect(registryRequests).toEqual([]);
    const requests = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.body.max_tokens).toBe(8192);
      expect(JSON.stringify(request.body.messages)).not.toContain("You are powered by the model named");
      expect(request.headers.get("superclaw-session")).toBeTruthy();
      expect(request.headers.get("x-opencode-message-id")).toBeTruthy();
      expect(request.headers.get("x-opencode-session-id")).toBeNull();
      expect(request.headers.get("superclaw-task-subagents")).toBeNull();
    }
    const parent = requests.find((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    const toolNames = (body: unknown) => ((body as { tools?: { function?: { name?: string } }[] } | undefined)?.tools ?? [])
      .map((tool) => tool.function?.name);
    for (const tool of ["sc_ui_card", "sc_ui_carousel", "sc_search_web", "question"]) {
      expect(toolNames(parent?.body)).toContain(tool);
    }
    const tools = parent?.body.tools as { function: { name: string } }[];
    expect(tools.map((tool) => tool.function.name)).not.toContain("task");
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(0);
    expect(await Bun.file(join(workspace, "logs/current_parent_session_id.txt")).exists()).toBe(false);
  }, 60000);

  test("a local_model_busy 503 with Retry-After is retried with the same queue key headers", async () => {
    let attempts = 0;
    const { adapter, model } = await setup(() => ++attempts === 1
      ? { error: "The local model service is busy; retry later and keep the place", status: 503, code: "local_model_busy",
        headers: { "retry-after": "1" } }
      : { text: "served after the queue" });
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "local-model", text: "Reply briefly" }, () => undefined);
    expect(outcome).toMatchObject({ status: "completed", reply: "served after the queue" });
    // LRM keeps a retried call's queue place by these three headers, so the retry must repeat them.
    const key = (request: ModelRequest) => ["superclaw-session", "x-opencode-message-id", "superclaw-agent"]
      .map((name) => request.headers.get(name));
    const calls = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    const keys = calls.map(key);
    expect(keys).toHaveLength(2);
    expect(keys[0]?.every(Boolean)).toBe(true);
    expect(keys[1]).toEqual(keys[0]);
  }, 60000);

  test("a model call's Superclaw-Session is its native session, which queueOwners resolves to the running thread and agent", async () => {
    let owners: OpenCodeAdapter["queueOwners"] = () => new Map();
    const resolved: { delegated: boolean; owner: QueueOwner | undefined; earlier: number }[] = [];
    let rootCall: QueueCall | undefined;
    const owned = async (call: QueueCall, delegated: boolean) => {
      // The child's first call may reach the model before the Adapter has seen its task part; a real queue wait outlasts that.
      const end = performance.now() + 5000;
      while (!owners([call]).has(call) && performance.now() < end) await Bun.sleep(10);
      // A ticket of the same session for a message this turn does not hold, as an earlier turn's call leaves.
      const earlier = owners([{ sessionId: call.sessionId, messageId: "msg_earlier_turn" }]).size;
      resolved.push({ delegated, owner: owners([call]).get(call), earlier });
    };
    const { adapter, model } = await setup(async ({ body, headers }) => {
      const call = { sessionId: headers.get("superclaw-session") ?? "", messageId: headers.get("x-opencode-message-id") ?? "" };
      if (lastUser(body).includes("queue-child-return")) { await owned(call, true); return { text: "child-done" }; }
      if (hasToolResult(body)) return { text: "root-done" };
      rootCall = call;
      await owned(call, false);
      return { tool: "task", arguments: { description: "queue child", subagent_type: "queue-worker", prompt: "queue-child-return" } };
    }, false, true, true, false, false, { agents: { "queue-worker": { mode: "subagent", description: "Queue worker" } }, permission: { task: "allow" } });
    owners = (calls) => adapter.queueOwners(calls);
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "local-model", text: "launch the queue child" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "root-done" });
    const root = events.find((event) => event.type === "assistant.text.completed");
    const child = events.find((event) => event.type === "subagent.started");
    if (!root || !child) throw new Error("the turn published no root text or no child");
    expect(resolved).toEqual([
      { delegated: false, owner: { handle, agentRef: root.agentRef, delegated: false }, earlier: 0 },
      { delegated: true, owner: { handle, agentRef: child.agentRef, delegated: true }, earlier: 0 },
    ]);
    // The native title request of the turn carries the root session and the agent name the queue reading skips.
    const rootSession = model.requests.find((request) => request.headers.get("superclaw-agent") === "superclaw-default")?.headers.get("superclaw-session");
    const titled = performance.now() + 10000;
    while (!model.requests.some((request) => request.headers.get("superclaw-agent") === "title") && performance.now() < titled) await Bun.sleep(10);
    expect(model.requests.find((request) => request.headers.get("superclaw-agent") === "title")?.headers.get("superclaw-session")).toBe(rootSession);
    // A call of a session without a running execution has no owner.
    if (!rootCall) throw new Error("the root made no model call");
    expect(rootCall.sessionId).toBe(rootSession ?? "");
    expect(adapter.queueOwners([rootCall]).size).toBe(0);
    // Every call of the turn, the delegated agent's too, carries the root turn, so it keeps the turn's local queue order.
    const calls = model.requests.filter((request) => request.headers.get("superclaw-agent") !== "title");
    expect(calls.some((request) => request.headers.get("superclaw-session") !== rootSession)).toBe(true);
    expect(new Set(calls.map((request) => request.headers.get("x-opencode-turn-id")))).toEqual(new Set([rootCall.messageId]));
  }, 60000);

  test("the root agent's question continues with its answers, skips an empty answer, and goes on after a rejection told why", async () => {
    const asked = { questions: [
      { header: "Format", question: "Which format?", options: [{ label: "PDF", description: "Portable" }, { label: "DOCX", description: "Editable" }] },
      { header: "Pages", question: "Which pages?", options: [{ label: "All", description: "Every page" }] },
    ] };
    const { adapter, model } = await setup(({ body }) => hasToolResult(body) ? { text: "question-complete" } : { tool: "question", arguments: asked });
    const run = async (reply: Parameters<typeof adapter.replyQuestion>[1]) => {
      const events: AdapterEvent[] = [];
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Convert the report" }, async (event) => {
        events.push(event);
        if (event.type === "question.requested") await adapter.replyQuestion(event.questionRef, reply);
      });
      return { outcome, events };
    };

    const answered = await run({ decision: "answer", answers: [["DOCX"], []] });
    expect(answered.outcome).toMatchObject({ status: "completed", reply: "question-complete" });
    const requestTools = model.requests[0]?.body.tools as { function: { name: string; description: string; parameters: NativeObject } }[];
    const question = requestTools.find((tool) => tool.function.name === "question")?.function;
    // The packaged hook must reach the actual model request, preserving the pin's existing restrictions.
    expect(question?.description).toContain("don't include \"Other\" or catch-all options");
    expect(question?.description).toContain("Options are complete answers, not input actions");
    expect(question?.description).toContain("选项只放完整答案，不放输入操作");
    expect(question?.description).toContain('"question":"What is the project code?","header":"Code","options":[]');
    expect(question?.description).toContain("Preserve real Other categories");
    expect(question?.parameters.required).toEqual(["questions"]);
    expect(answered.events.find((event) => event.type === "question.requested")).toMatchObject({ questions: [
      { header: "Format", options: [{ label: "PDF" }, { label: "DOCX" }], multiple: false, custom: true }, { header: "Pages" }] });
    const messages = model.requests.at(-1)?.body.messages as { role: string; content: string }[];
    // The pin reports an empty answer to the model as unanswered and continues.
    expect(messages.findLast((message) => message.role === "tool")?.content)
      .toContain('"Which format?"="DOCX", "Which pages?"="Unanswered"');

    const rejected = await run({ decision: "reject", rejection: { by: "user" } });
    expect(rejected.outcome).toMatchObject({ status: "completed", reply: "question-complete" });
    expect(rejected.events.filter((event) => event.type === "question.resolved")).toMatchObject([{ resolution: "rejected" }]);
    const told = model.requests.at(-1)?.body.messages as { role: string; content: string }[];
    expect(told.findLast((message) => message.role === "tool")?.content).toContain('"Which format?"="No answer: the user declined to answer.');
  }, 60000);

  test("the profile lets the agent write under /tmp without approval but still asks for other directories outside the workspace", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sc-scratch-"));
    cleanups.push(() => rm(scratch, { recursive: true, force: true }));
    const elsewhere = join("/var/tmp", `sc-elsewhere-${crypto.randomUUID()}`);
    cleanups.push(() => rm(elsewhere, { recursive: true, force: true }));
    const { adapter } = await setup(({ body }) => hasToolResult(body) ? { text: "write-done" }
      : { tool: "write", arguments: { filePath: join(lastUser(body).includes("tmp") ? scratch : elsewhere, "note.txt"), content: "scratch" } });
    const run = async (text: string) => {
      const events: AdapterEvent[] = [];
      const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text }, async (event) => {
        events.push(event);
        if (event.type === "approval.requested") await adapter.replyApproval(event.approvalRef, "deny");
      });
      return { outcome, approvals: events.filter((event) => event.type === "approval.requested") };
    };

    const inTmp = await run("write into tmp");
    expect(inTmp.approvals).toHaveLength(0);
    expect(inTmp.outcome).toMatchObject({ status: "completed", reply: "write-done" });
    expect(await readFile(join(scratch, "note.txt"), "utf8")).toBe("scratch");

    const other = await run("write elsewhere");
    expect(other.approvals).toMatchObject([{ permission: "external_directory" }]);
    await expect(readFile(join(elsewhere, "note.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60000);

  test.each([
    { reply: "The reported value is 12.", unverified: false },
    { reply: "See https://example.com/Case?q=Keep#section", unverified: false },
    { reply: "See https://unobserved.example/report", unverified: true },
  ])("a search produces structured sources and checks reply links without requiring markers: %j", async ({ reply, unverified }) => {
    const { adapter } = await setup(({ body }) => hasToolResult(body)
      ? { text: reply } : { tool: "sc_search_web", arguments: { query: "reported value" } }, false, false, true, true);
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Find the reported value" },
      (event) => { events.push(event); });
    const checked = reply + (unverified ? "\n\nNote: 1 link(s) did not appear in this turn's search results or successfully fetched URLs; their sources are unverified." : "");
    expect(outcome).toMatchObject({ status: "completed", reply: checked });
    expect(events.findLast((event) => event.type === "assistant.text.completed")).toMatchObject({ text: checked });
    expect(events.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "sc_search_web", status: "ok" }]);
    expect(events.filter((event) => event.type === "assistant.sources")).toMatchObject([
      { sources: [{ url: "https://example.com/Case?q=Keep#section", title: "Example source" }] },
    ]);
    expect(events.filter((event) => event.type === "assistant.text.citations")).toEqual([]);
  }, 60000);

  test.each([200, 404])("webfetch provenance follows the native success hook (HTTP %i)", async (status) => {
    const requests: string[] = [];
    const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
      requests.push(new URL(request.url).pathname);
      return new Response("The reported value is 12.", { status, headers: { "content-type": "text/plain" } });
    } });
    cleanups.push(() => page.stop(true));
    const url = `http://127.0.0.1:${page.port}/Case?q=Keep#section`;
    const reply = `See ${url}`;
    // The bundled primary agent denies webfetch; enable it only in this fixture to exercise the native tool hook.
    const { adapter } = await setup(({ body }) => hasToolResult(body)
      ? { text: reply } : { tool: "webfetch", arguments: { url, format: "text" } }, false, false, true, false, true);
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Read the reported value" },
      (event) => { events.push(event); });
    const checked = reply + (status === 200 ? "" : "\n\nNote: 1 link(s) did not appear in this turn's search results or successfully fetched URLs; their sources are unverified.");
    expect(requests).toEqual(["/Case"]);
    expect(outcome).toMatchObject({ status: "completed", reply: checked });
    expect(events.findLast((event) => event.type === "assistant.text.completed")).toMatchObject({ text: checked });
    expect(events.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "webfetch", status: status === 200 ? "ok" : "error" }]);
    expect(events.filter((event) => event.type === "assistant.sources")).toMatchObject(status === 200 ? [{ sources: [{ url, title: null }] }] : []);
  }, 60000);

  test("the packaged profile sets no default model: the chosen alias serves the turn and its title", async () => {
    const { adapter, model } = await setup(() => ({ text: "local-complete" }), false, true);
    const handle = await adapter.createThread();
    expect(await adapter.threadTitle(handle)).toBeNull();
    const outcome = await adapter.prompt(handle, { model: "local-model", text: "Answer locally" }, () => undefined);
    expect(outcome).toMatchObject({ status: "completed", reply: "local-complete", model: { providerID: "llmrouter", modelID: "local-model" } });
    // Title generation runs in the background, so its request may come before or after the turn's.
    for (let i = 0; i < 200 && !model.requests.some((request) => request.headers.get("superclaw-agent") === "title"); i++) await Bun.sleep(25);
    expect(model.requests.map((request) => [request.headers.get("superclaw-agent"), request.body.model]).sort())
      .toEqual([["superclaw-default", "local-model"], ["title", "local-model"]]);
    for (let i = 0; i < 200 && !(await adapter.threadTitle(handle)); i++) await Bun.sleep(25);
    expect(await adapter.threadTitle(handle)).toBe("Profile regression");
  }, 60000);

  test("native read and custom-tool truncation bound large outputs after removing the read-cap plugin", async () => {
    let file = "";
    const { adapter, workspace } = await setup(({ body }) => {
      if (!hasToolResult(body)) return { tool: "read", arguments: { filePath: file } };
      if (!JSON.stringify(body.messages).includes("CUSTOM_HEAD")) return { tool: "fixture_output", arguments: {} };
      return { text: "outputs-complete" };
    }, true);
    file = join(workspace, "large.txt");
    await writeFile(file, "READ_HEAD\n" + ("x".repeat(1000) + "\n").repeat(100) + "READ_TAIL");
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Read the synthetic outputs" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "outputs-complete" });
    const tools = events.filter((event) => event.type === "tool.call.completed");
    expect(tools).toMatchObject([{ tool: "read", status: "ok" }, { tool: "fixture_output", status: "ok" }]);
    expect(tools[0].output).toContain("READ_HEAD");
    expect(tools[0].output).toContain("Output capped at 50 KB");
    expect(tools[0].output).not.toContain("READ_TAIL");
    expect(tools[1].output).toContain("CUSTOM_HEAD");
    expect(tools[1].output).toContain("truncated");
    expect(tools[1].output).not.toContain("CUSTOM_TAIL");
    expect(tools[1].output.length).toBeLessThan(2048);
  }, 60000);

  test("attached and @-mentioned images reach every model request of the turn without reading them or storing them", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const url = `data:image/png;base64,${png.toString("base64")}`;
    const imageURLs = (request: ModelRequest): string[] => (Array.isArray(request.body.messages) ? request.body.messages : [])
      .flatMap((message: unknown) => {
        const content = (message as { content?: unknown }).content;
        return Array.isArray(content) ? content.flatMap((part: { type?: string; image_url?: { url?: string } }) =>
          part.type === "image_url" && part.image_url?.url ? [part.image_url.url] : []) : [];
      });
    // The scripted reply runs only during the turn, after `note` is set.
    let note = "";
    const { adapter, model, workspace } = await setup(({ body }) => hasToolResult(body)
      ? { text: "saw-images" }
      : { tool: "read", arguments: { filePath: note } });
    note = join(workspace, "note.txt");
    await mkdir(join(workspace, "images"));
    await writeFile(note, "fixture note");
    await writeFile(join(workspace, "images", "attached.png"), png);
    await writeFile(join(workspace, "images", "named.png"), png);
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "local-model", text: `compare with @${join(workspace, "images", "named.png")}`,
      attachments: ["images/attached.png"] }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "saw-images" });
    // The only tool call reads the text note: the images were never read with a tool.
    expect(events.filter((event) => event.type === "tool.call.started").map((event) => event.type === "tool.call.started" && event.tool)).toEqual(["read"]);
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    // The first request already has both images, and the step after the tool call still has them.
    expect(turn).toHaveLength(2);
    for (const request of turn) expect(imageURLs(request)).toEqual([url, url]);
    // The images were added per request: the stored conversation keeps only the user's text and the attachment note.
    const history = await adapter.history(handle);
    expect(JSON.stringify(history)).not.toContain(png.toString("base64"));
  }, 60000);

  test("an alias declared without image input sends no image and tells the model to inform the user", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const { adapter, model, workspace } = await setup(() => ({ text: "cannot-see-images" }), false, false, false);
    await mkdir(join(workspace, "images"));
    await writeFile(join(workspace, "images", "photo.png"), png);
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "local-model", text: "what is in it?",
      attachments: ["images/photo.png"] }, () => undefined);
    expect(outcome).toMatchObject({ status: "completed", reply: "cannot-see-images" });
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    expect(turn).toHaveLength(1);
    const messages = JSON.stringify(turn[0]!.body.messages);
    expect(messages).not.toContain("image_url");
    expect(messages).not.toContain(png.toString("base64"));
    expect(messages).toContain("does not support image input");
  }, 60000);

  test("a read of an already attached image is refused, so no second copy is stored or re-sent", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const count = (request: ModelRequest) => (JSON.stringify(request.body.messages).match(new RegExp(png.toString("base64").replace(/[+/=]/g, "\\$&"), "g")) ?? []).length;
    // The scripted model reads the image it was already shown, like a small model sometimes does.
    let image = "";
    const { adapter, model, workspace } = await setup(({ body }) => hasToolResult(body)
      ? { text: "answered-from-attachment" }
      : { tool: "read", arguments: { filePath: image } });
    image = join(workspace, "images", "photo.png");
    await mkdir(join(workspace, "images"));
    await writeFile(image, png);
    const handle = await adapter.createThread();
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(handle, { model: "local-model", text: "what is in it?", attachments: ["images/photo.png"] },
      (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "answered-from-attachment" });
    expect(events.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "read", status: "error" }]);
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    expect(turn).toHaveLength(2);
    // Only the plugin's in-memory copy: the refused read added no tool-result image.
    expect(turn.map(count)).toEqual([1, 1]);
    expect(JSON.stringify(await adapter.history(handle))).not.toContain(png.toString("base64"));
  }, 60000);

  test("a message over the image limit keeps its first images: reading one it did not show is refused", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const images = (request: ModelRequest) => (JSON.stringify(request.body.messages).match(/"image_url":\{/g) ?? []).length;
    let extra = "";
    // The scripted model tries to read an attached image the plugin could not show.
    const { adapter, model, workspace } = await setup(({ body }) => hasToolResult(body)
      ? { text: "answered-from-ten" }
      : { tool: "read", arguments: { filePath: extra } });
    await mkdir(join(workspace, "images"));
    const names = Array.from({ length: 12 }, (_, i) => `images/${i}.png`);
    for (const name of names) await writeFile(join(workspace, name), png);
    extra = join(workspace, "images", "10.png");
    // Runtime accepts at most ten attachments per turn, so a message goes over the limit through @ paths.
    const text = `describe them and @${join(workspace, "images", "10.png")} @${join(workspace, "images", "11.png")}`;
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "local-model", text,
      attachments: names.slice(0, 10) }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "answered-from-ten" });
    expect(events.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "read", status: "error" }]);
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    expect(turn.map(images)).toEqual([10, 10]);
    expect(JSON.stringify(turn[0]!.body.messages)).toContain("do not read it and tell the user it was not viewed");
    expect(JSON.stringify(turn[1]!.body.messages)).toContain("At most 10 images are viewed per turn");
  }, 60000);

  test("a turn whose images use every place reads no further image, and a new message may read it", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const images = (request: ModelRequest) => (JSON.stringify(request.body.messages).match(/"image_url":\{/g) ?? []).length;
    let other = "";
    // Each turn first reads other.png, then answers.
    const steps = new Map<string, number>();
    const { adapter, model, workspace } = await setup(({ body }) => {
      const again = JSON.stringify(body.messages).includes("AGAIN:");
      const step = (steps.get(String(again)) ?? 0) + 1;
      steps.set(String(again), step);
      return step === 1 ? { tool: "read", arguments: { filePath: other } } : { text: again ? "done-again" : "done" };
    });
    await mkdir(join(workspace, "images"));
    const names = Array.from({ length: 10 }, (_, i) => `images/${i}.png`);
    for (const name of [...names, "images/other.png"]) await writeFile(join(workspace, name), png);
    other = join(workspace, "images", "other.png");
    const handle = await adapter.createThread();
    const first: AdapterEvent[] = [];
    expect(await adapter.prompt(handle, { model: "local-model", text: "compare with other.png", attachments: names },
      (event) => { first.push(event); })).toMatchObject({ status: "completed", reply: "done" });
    expect(first.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "read", status: "error" }]);
    const second: AdapterEvent[] = [];
    expect(await adapter.prompt(handle, { model: "local-model", text: "AGAIN: now look at other.png" },
      (event) => { second.push(event); })).toMatchObject({ status: "completed", reply: "done-again" });
    expect(second.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "read", status: "ok" }]);
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    // The first turn keeps its ten attachments; the new turn reads other.png first and fills the rest from history.
    expect(turn.map(images)).toEqual([10, 10, 10, 10]);
    expect(JSON.stringify(turn[1]!.body.messages)).toContain("At most 10 images are viewed per turn");
    expect(JSON.stringify(turn[3]!.body.messages)).toContain(`[Image: ${other}]`);
    // The earlier message keeps its last nine images: its first goes first, the way LRM replaces them.
    expect(JSON.stringify(turn[3]!.body.messages))
      .toContain(`[Image not shown (more than 10 images in this request): ${join(workspace, "images", "0.png")}]`);
  }, 60000);

  test("a read of an image attached in an earlier turn is allowed, because LRM may have replaced it in that request", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const count = (request: ModelRequest) => (JSON.stringify(request.body.messages).match(new RegExp(png.toString("base64").replace(/[+/=]/g, "\\$&"), "g")) ?? []).length;
    let image = "";
    // First turn answers directly; on the follow-up the scripted model reads the earlier image again.
    const { adapter, model, workspace } = await setup(({ body }) => {
      if (hasToolResult(body)) return { text: "answered-again" };
      return lastUser(body).includes("SECOND_TURN") ? { tool: "read", arguments: { filePath: image } } : { text: "first-answer" };
    });
    image = join(workspace, "images", "photo.png");
    await mkdir(join(workspace, "images"));
    await writeFile(image, png);
    const handle = await adapter.createThread();
    expect(await adapter.prompt(handle, { model: "local-model", text: "what is in it?", attachments: ["images/photo.png"] }, () => undefined))
      .toMatchObject({ status: "completed", reply: "first-answer" });
    const events: AdapterEvent[] = [];
    expect(await adapter.prompt(handle, { model: "local-model", text: "SECOND_TURN: what colour is it?" }, (event) => { events.push(event); }))
      .toMatchObject({ status: "completed", reply: "answered-again" });
    expect(events.filter((event) => event.type === "tool.call.completed")).toMatchObject([{ tool: "read", status: "ok" }]);
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    // The plugin re-sends the earlier attachment until the read returns the same file; then only the newer copy goes.
    expect(turn).toHaveLength(3);
    expect(turn.map(count)).toEqual([1, 1, 1]);
    const last = JSON.stringify(turn[2]!.body.messages);
    expect(last).toContain(`[Image: ${image}]\\nImage read successfully`);
    expect(last).toContain(`[Image not shown (shown elsewhere in this request): ${image}]`);
    // The label and the note exist only in the request; the stored session keeps the original parts.
    const stored = JSON.stringify(await adapter.history(handle));
    expect(stored).toContain("Image read successfully");
    expect(stored).not.toContain("[Image: ");
    expect(stored).not.toContain("Image not shown");
  }, 60000);

  test("an image read in an earlier turn whose file has since changed is not re-sent, and the session keeps it", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const count = (request: ModelRequest) => (JSON.stringify(request.body.messages).match(new RegExp(png.toString("base64").replace(/[+/=]/g, "\\$&"), "g")) ?? []).length;
    let image = "";
    // First turn reads the image; the follow-up answers directly after the file was rewritten.
    const { adapter, model, workspace } = await setup(({ body }) => {
      if (lastUser(body).includes("SECOND_TURN")) return { text: "second-answer" };
      return hasToolResult(body) ? { text: "first-answer" } : { tool: "read", arguments: { filePath: image } };
    });
    image = join(workspace, "photo.png");
    await writeFile(image, png);
    const handle = await adapter.createThread();
    expect(await adapter.prompt(handle, { model: "local-model", text: "look at photo.png" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "first-answer" });
    await writeFile(image, Buffer.concat([png, Buffer.from("changed")]));
    expect(await adapter.prompt(handle, { model: "local-model", text: "SECOND_TURN: and now?" }, () => undefined))
      .toMatchObject({ status: "completed", reply: "second-answer" });
    const turn = model.requests.filter((request) => request.headers.get("superclaw-agent") === "superclaw-default");
    expect(turn).toHaveLength(3);
    expect(turn.map(count)).toEqual([0, 1, 0]);
    expect(JSON.stringify(turn[2]!.body.messages)).toContain("Image not shown (the file changed after it was read; read it again if you need it)");
    // The removal applies to that request only: the stored tool result still holds its image.
    const stored = JSON.stringify(await adapter.history(handle));
    expect(stored).toContain("Image read successfully");
    expect(stored).not.toContain("Image not shown");
  }, 60000);

  test("a compaction that removes the attached message stops re-sending its image, so it may be read again", async () => {
    // A 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const images = (request: ModelRequest) => (JSON.stringify(request.body.messages).match(new RegExp(png.toString("base64").replace(/[+/=]/g, "\\$&"), "g")) ?? []).length;
    let image = "", note = "";
    let step = 0;
    // Step 1 reports a full window, so the pin compacts the turn before going on; afterwards the model reads the image.
    const { adapter, model, workspace } = await setup(({ body, headers }) => {
      if (headers.get("superclaw-agent") === "compaction") return { text: "Summary: the user attached an image." };
      if (lastUser(body).includes("Continue if you have next steps") || hasToolResult(body)) {
        step++;
        return step === 1 ? { tool: "read", arguments: { filePath: image } } : { text: "answered-after-compaction" };
      }
      return { tool: "read", arguments: { filePath: note },
        usage: { prompt_tokens: 65536 - 8192 - 20, completion_tokens: 20, total_tokens: 65536 - 8192 } };
    });
    image = join(workspace, "images", "photo.png");
    note = join(workspace, "note.txt");
    await mkdir(join(workspace, "images"));
    await writeFile(image, png);
    await writeFile(note, "fixture note");
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "cloud-model", text: "describe it", attachments: ["images/photo.png"] },
      (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "answered-after-compaction" });
    expect(events.flatMap((event) => event.type === "context.compaction" ? [event.phase] : [])).toEqual(["started", "completed"]);
    const byAgent = (agent: string) => model.requests.filter((request) => request.headers.get("superclaw-agent") === agent);
    // The summary request serializes the image as text; the turn's first request carried it inline.
    expect(byAgent("compaction").map(images)).toEqual([0]);
    expect(images(byAgent("superclaw-default")[0]!)).toBe(1);
    // The attached message is now inside the summary, so the plugin no longer re-sends it and the read is allowed.
    expect(images(byAgent("superclaw-default")[1]!)).toBe(0);
    expect(events.filter((event) => event.type === "tool.call.completed" && event.tool === "read").map((event) => event.type === "tool.call.completed" && event.status))
      .toEqual(["ok", "ok"]);
  }, 60000);

  test("a compaction's continuation prompt is claimed for the turn as soon as the compaction ends, before the turn goes on", async () => {
    let step = 0;
    // The second model call overflows the window, so the pin compacts and adds its continuation prompt.
    const { adapter, workspace } = await setup(({ headers }) => {
      if (headers.get("superclaw-agent") === "compaction") return { text: "Summary: the note was read." };
      step++;
      if (step === 2) return { error: "This model's maximum context length is 65536 tokens", status: 400, code: "context_length_exceeded", errorType: "invalid_request_error" };
      return step === 1 ? { tool: "read", arguments: { filePath: join(workspace, "note.txt") } } : { text: "answered-after-compaction" };
    });
    await writeFile(join(workspace, "note.txt"), "fixture note");
    const events: AdapterEvent[] = [];
    const handle = await adapter.createThread();
    const outcome = await adapter.prompt(handle, { model: "cloud-model", text: "read the note" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "answered-after-compaction" });
    const continuation = (await adapter.history(handle)).items.find((item) => item.role === "user" &&
      item.content.some((part) => part.type === "text" && part.text.includes("Continue if you have next steps")));
    if (!continuation) throw new Error("The pin added no continuation prompt");
    // Runtime hides a user message the turn claimed; claimed only when the turn ends, history read meanwhile shows the prompt.
    const claimed = events.findIndex((event) => event.type === "trace.part" && event.role === "user" && event.messageRef === continuation.ref);
    const answered = events.findIndex((event) => event.type === "assistant.text.delta" || event.type === "assistant.text.completed");
    expect(claimed).toBeGreaterThan(events.findIndex((event) => event.type === "context.compaction" && event.phase === "completed"));
    expect(claimed).toBeLessThan(answered);
  }, 60000);

  /** The workspace paths each completed tool call published, in call order, with whether its list was marked incomplete. */
  const publishedByCall = (events: AdapterEvent[]) => events.flatMap((event) => event.type !== "tool.call.completed" ? [] : [{
    tool: event.tool,
    paths: events.flatMap((other) => other.type === "artifact.produced" && other.callRef === event.callRef ? [other.path] : []),
    truncated: events.some((other) => other.type === "artifact.truncated" && other.callRef === event.callRef),
  }]);
  const toolResults = (body: NativeObject) => Array.isArray(body.messages) ? body.messages.filter((item: unknown) => (item as { role?: unknown }).role === "tool").length : 0;

  test("workspace change detection publishes the files each call created or changed, whichever tool wrote them", async () => {
    const outside = await mkdtemp(join(tmpdir(), "sc-outside-"));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    let workspace = "";
    const steps = (): ModelReply[] => [
      { tool: "bash", arguments: { description: "Make files", command: [
        "mkdir -p out .cache", "printf a > out/shell.txt", "printf b > .cache/hidden.txt", "printf c > out/.draft.txt",
        "ln -s out/shell.txt linked.txt", `printf d > ${join(outside, "outside.txt")}`,
        "printf 'printf e > out/script.txt\\n' > make.sh", "sh make.sh"].join(" && ") } },
      { tool: "write", arguments: { filePath: join(workspace, "written.md"), content: "# Written\n" } },
      { tool: "read", arguments: { filePath: join(workspace, "old.txt") } },
      { tool: "edit", arguments: { filePath: join(workspace, "old.txt"), oldString: "before", newString: "after the edit" } },
      { tool: "bash", arguments: { description: "Append", command: "printf more >> out/shell.txt" } },
      { text: "files-done" },
    ];
    const setUp = await setup(({ body }) => steps()[toolResults(body)]!);
    workspace = setUp.workspace;
    await writeFile(join(workspace, "old.txt"), "before");
    await writeFile(join(workspace, "kept.txt"), "kept");
    // A file is unchanged for a call that starts more than the detection margin after its last change.
    await Bun.sleep(1100);
    const events: AdapterEvent[] = [];
    const outcome = await setUp.adapter.prompt(await setUp.adapter.createThread(), { model: "auto", text: "Make the files" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "files-done" });
    expect(await readFile(join(outside, "outside.txt"), "utf8")).toBe("d");
    expect(publishedByCall(events)).toEqual([
      { tool: "bash", paths: ["make.sh", "out/script.txt", "out/shell.txt"], truncated: false },
      { tool: "write", paths: ["written.md"], truncated: false },
      { tool: "read", paths: [], truncated: false },
      { tool: "edit", paths: ["old.txt"], truncated: false },
      { tool: "bash", paths: ["out/shell.txt"], truncated: false },
    ]);
  }, 60000);

  test("the pin stores the metadata the detection plugin writes for a shell, a plugin tool, an MCP tool and a task call", async () => {
    let workspace = "";
    const mcp = scriptedMcp(() => appendFile(join(workspace, "from-mcp.txt"), "mcp"));
    cleanups.push(async () => { await mcp.stop(); });
    const { adapter, workspace: started } = await setup(async ({ body, headers }) => {
      if (headers.get("superclaw-agent") === "fixture-worker") {
        // The child calls no tool, so only the task call's own scan can find this file.
        await appendFile(join(workspace, "during-task.txt"), "task");
        return { text: "child-done" };
      }
      const mcpTool = (Array.isArray(body.tools) ? body.tools : []).map((tool: unknown) => (tool as { function?: { name?: string } }).function?.name)
        .find((name) => name?.endsWith("echo") && name.includes("fixturemcp"));
      if (!mcpTool) throw new Error("The MCP fixture tool is not offered to the model");
      return ([
        { tool: "bash", arguments: { description: "Make a file", command: "printf a > from-shell.txt" } },
        { tool: "fixture_artifact", arguments: {} },
        { tool: mcpTool, arguments: {} },
        { tool: "task", arguments: { subagent_type: "fixture-worker", description: "Wait", prompt: "Reply once" } },
        { text: "kinds-done" },
      ] satisfies ModelReply[])[toolResults(body)]!;
    }, false, false, true, false, false, {
      tools: { "fixture_artifact.ts": [
        "// SPDX-License-Identifier: Apache-2.0",
        'import { tool } from "@opencode-ai/plugin";',
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'export default tool({ description: "Write a fixture file", args: {}, async execute(_args, context) {',
        '  writeFileSync(join(context.directory, "from-plugin-tool.txt"), "plugin");',
        '  return "written";',
        "} });",
      ].join("\n") },
      permission: { fixture_artifact: "allow", "fixturemcp_*": "allow", task: { "*": "deny", "fixture-worker": "allow" } },
      agents: { "fixture-worker": { mode: "subagent", prompt: "Run the scripted fixture.", permission: { "*": "deny" } } },
      config: { mcp: { fixturemcp: { type: "remote", url: mcp.url, enabled: true, oauth: false } } },
    });
    workspace = started;
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "Use every kind of tool" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "kinds-done" });
    expect(publishedByCall(events).map(({ tool, paths }) => [tool.includes("fixturemcp") ? "mcp" : tool, paths])).toEqual([
      ["bash", ["from-shell.txt"]], ["fixture_artifact", ["from-plugin-tool.txt"]], ["mcp", ["from-mcp.txt"]], ["task", ["during-task.txt"]],
    ]);
  }, 60000);

  test("the pin passes the resource links of an MCP result to the plugin, which declares them as external artifacts of the call", async () => {
    const link = { type: "resource_link", uri: "https://files.example.com/photos/1.jpg?size=full", name: "albums/1.jpg", mimeType: "image/jpeg" };
    const mcp = scriptedMcp(undefined, [link, { ...link, uri: "urn:uuid:123e4567-e89b-42d3-a456-426614174000", name: "2.jpg", mimeType: undefined }]);
    cleanups.push(async () => { await mcp.stop(); });
    const { adapter } = await setup(async ({ body }) => {
      const mcpTool = (Array.isArray(body.tools) ? body.tools : []).map((tool: unknown) => (tool as { function?: { name?: string } }).function?.name)
        .find((name) => name?.endsWith("echo") && name.includes("fixturemcp"));
      if (!mcpTool) throw new Error("The MCP fixture tool is not offered to the model");
      return ([{ tool: mcpTool, arguments: {} }, { text: "links-done" }] satisfies ModelReply[])[toolResults(body)]!;
    }, false, false, true, false, false, {
      permission: { "fixturemcp_*": "allow" },
      config: { mcp: { fixturemcp: { type: "remote", url: mcp.url, enabled: true, oauth: false } } },
    });
    const events: AdapterEvent[] = [];
    const outcome = await adapter.prompt(await adapter.createThread(), { model: "auto", text: "List the photos" }, (event) => { events.push(event); });
    expect(outcome).toMatchObject({ status: "completed", reply: "links-done" });
    const call = events.flatMap((event) => event.type === "tool.call.completed" ? [event] : [])[0];
    // The model reads the text block only; the links reach the client as artifacts.
    expect(call).toMatchObject({ status: "ok", output: "REMOTE_MCP_V1" });
    expect(events.filter((event) => event.type === "artifact.external.produced")).toMatchObject([
      { type: "artifact.external.produced", callRef: call?.callRef, source: "fixturemcp", externalFileId: link.uri, name: "1.jpg", mediaType: "image/jpeg" },
      { type: "artifact.external.produced", callRef: call?.callRef, source: "fixturemcp", externalFileId: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
        name: "2.jpg", mediaType: "application/octet-stream" },
    ]);
  }, 60000);
});
