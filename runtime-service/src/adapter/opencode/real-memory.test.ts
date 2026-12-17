// SPDX-License-Identifier: Apache-2.0
// Short-term memory through the pinned OpenCode and the real `pro` profile, with a scripted model: the shipped `sc_memory`
// tool, the snapshot plugin, the Adapter's callback channel and the Runtime's notes, wired as the entry wires them. The
// scripted model sees each request OpenCode sends it, so what is asserted is what a model would be given. What it cannot
// show is a model choosing these calls from natural language, or obeying the prompt.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LRM_ALIASES, LrmInstanceInternalModelInfoSchema, type RuntimeMemoryOperation, type RuntimeMemoryOperationResult, type RuntimeScheduleCaller } from "@superclaw/contracts";
import { modelConfiguration } from "../../runtime/model-configuration";
import { RuntimeExecution } from "../../runtime/execution";
import { memoryOperations } from "../../runtime/memory-operations";
import { MEMORY_WORKSPACE_ID } from "../../runtime/memory-store";
import { RuntimeScheduler } from "../../runtime/scheduler";
import { RuntimeStore } from "../../runtime/store";
import { RestartingAdapter } from "../restarting-adapter";
import type { AgentAdapter, MemoryOperations, ModelConfiguration } from "../types";
import { OpenCodeAdapter } from "./adapter";
import { AgentCallbackChannel } from "./callback";
import { record, type NativeObject } from "./protocol/values";
import { hasToolResult, lastUser, scriptedModel, type ModelReply, type ModelRequest } from "./testing/model-server";

const binary = process.env.SUPERCLAW_OPENCODE_BIN;
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const BOOT = "22222222-2222-4222-8222-222222222222";
const START = Date.parse("2026-11-03T00:00:00Z");
const PREAMBLE = "Notes you recorded in recent conversations of this workspace";
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const messagesOf = (body: NativeObject): NativeObject[] => Array.isArray(body.messages) ? body.messages.map(record) : [];
const toolResults = (body: NativeObject): number => messagesOf(body).filter((item) => item.role === "tool").length;
/** The text of each system message of a request, in order. */
const systemOf = (request: ModelRequest): string[] => messagesOf(request.body).filter((item) => item.role === "system").map((item) => JSON.stringify(item.content));
const agentOf = (request: ModelRequest): string | null => request.headers.get("superclaw-agent");
/** The prompt names the <short_term_memory> tag itself, so a snapshot is told by its fixed wording, which only the Runtime writes. */
const hasSnapshot = (request: ModelRequest): boolean => systemOf(request).some((text) => text.includes(PREAMBLE));

type Options = { restarting?: boolean; modelConfig?: ModelConfiguration; environment?: Record<string, string>; nativeConfig?: NativeObject };
async function setup(respond: (request: ModelRequest) => ModelReply, options: Options = {}) {
  if (!binary) throw new Error("SUPERCLAW_OPENCODE_BIN must name the agent-assets/PIN executable");
  const root = await mkdtemp(join(tmpdir(), "sc-memory-real-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), source = join(root, "pro"), dependencies = join(root, "dependencies"), home = join(root, "home");
  await mkdir(workspace);
  await cp(join(repo, "agent-assets/agent-config/pro"), source, { recursive: true });
  await cp(join(repo, "agent-assets/opencode-deps"), dependencies, { recursive: true });
  await symlink(join(repo, "node_modules"), join(dependencies, "node_modules"), "dir");
  const model = scriptedModel(respond);
  cleanups.push(() => model.stop());
  const clock = { now: START };
  const store = new RuntimeStore(home, { bootId: BOOT, now: () => clock.now, timeZone: "Asia/Shanghai" });
  cleanups.push(() => store.close());
  const channel = new AgentCallbackChannel();
  const defaults: ModelConfiguration = options.modelConfig ?? { revision: "memory-regression", source: "trusted", models: ["local-model", "cloud-model", "auto"].map((id) => ({ id, context: 65536, output: 8192 })) };
  const opencode = (modelConfig: ModelConfiguration | undefined): AgentAdapter => new OpenCodeAdapter({
    command: [binary], profile: { source, dependencies }, callbackChannel: channel, modelConfig: modelConfig ?? defaults,
    ...(options.environment ? { environment: options.environment } : {}),
    router: { providerID: "llmrouter", baseURL: model.baseURL, dataKey: "synthetic-test-key", identityHeaders: () => ({}) },
    // Titles are left on, to see what their requests are given; a summary agent is not part of this profile's flow.
    nativeConfig: { ...options.nativeConfig, agent: { summary: { disable: true }, ...record(options.nativeConfig?.agent ?? {}) } },
  });
  const adapter = options.restarting ? new RestartingAdapter(opencode, () => channel.close()) : opencode(undefined);
  const execution = new RuntimeExecution(store, adapter, BOOT);
  const scheduler = new RuntimeScheduler({ store, execution, accepting: async () => true, timeZone: "Asia/Shanghai", now: () => clock.now });
  const operations = memoryOperations({ store, execution });
  const calls: { caller: RuntimeScheduleCaller; request: RuntimeMemoryOperation; result: RuntimeMemoryOperationResult }[] = [];
  const memory: MemoryOperations = async (caller, request) => {
    const result = await operations(caller, request);
    calls.push({ caller, request, result });
    return result;
  };
  cleanups.push(async () => { scheduler.stop(); await adapter.stop(); channel.close(); await execution.waitForIdle(); });
  expect((await adapter.start({ userid: "memory-test", home, workspace, memory })).ready).toBe(true);
  const note = (text: string) => store.memory.add(MEMORY_WORKSPACE_ID, { threadId: crypto.randomUUID(), turnId: crypto.randomUUID() }, text);
  const turn = async (text: string, thread?: string) => {
    const submitted = execution.submit(text, thread, "auto", crypto.randomUUID());
    await execution.waitForIdle();
    return store.getTurn(submitted.id)!;
  };
  return { adapter, execution, scheduler, store, model, clock, calls, home, note, turn };
}

describe.skipIf(!binary)("short-term memory through the pinned OpenCode and the shipped pro profile (opt-in, scripted model)", () => {
  beforeAll(async () => {
    if (!binary) throw new Error("missing pinned binary");
    const probe = Bun.spawn([binary, "--version"], { stdout: "pipe", stderr: "ignore" });
    expect((await new Response(probe.stdout).text()).trim()).toBe((await readFile(join(repo, "agent-assets/PIN"), "utf8")).trim());
    expect(await probe.exited).toBe(0);
  });

  test("a note written in one conversation is given to another, with the snapshot after the main prompt on every step, and is kept out of everything the native process stores", async () => {
    const { turn, model, calls, store, home, execution, note } = await setup((request) => {
      if (agentOf(request) === "title") return { text: "A title" };
      if (lastUser(request.body).includes("remember that")) {
        return toolResults(request.body) === 0 ? { tool: "sc_memory", arguments: { action: "add", text: "The user is vegetarian." } } : { text: "Noted." };
      }
      return { text: systemOf(request).join("").includes("The user is vegetarian.") ? "You are vegetarian." : "I do not know." };
    });
    void note;
    const first = await turn("Please remember that I am vegetarian");
    expect(first).toMatchObject({ status: "completed", finalReply: "Noted." });
    // The tool is offered to the main agent and reaches the Runtime as its call, naming this conversation; with no notes yet nothing was injected.
    const mainOfFirst = model.requests.filter((request) => agentOf(request) === "superclaw-default");
    expect(mainOfFirst).toHaveLength(2);
    expect(JSON.stringify(mainOfFirst[0]!.body.tools)).toContain("sc_memory");
    expect(mainOfFirst.some(hasSnapshot)).toBe(false);
    const handle = store.getThread(first.threadId)?.handle;
    expect(handle).toEqual(expect.any(String));
    expect(calls).toEqual([{ caller: { thread: handle, delegated: false }, request: { action: "add", text: "The user is vegetarian." },
      result: { status: "ok", response: { action: "add", note_id: "1", undelivered: 0 } } }] as unknown as typeof calls);
    expect(store.memory.list(MEMORY_WORKSPACE_ID).map((item) => item.text)).toEqual(["The user is vegetarian."]);

    // A new conversation is given the note: after the first system content, as the Runtime rendered it.
    const second = await turn("What is my diet?");
    expect(second).toMatchObject({ status: "completed", finalReply: "You are vegetarian." });
    const request = model.requests.filter((item) => agentOf(item) === "superclaw-default").at(-1)!;
    const systems = systemOf(request);
    expect(systems).toHaveLength(1);
    const system = systems[0]!;
    expect(system.indexOf("You are SuperClaw")).toBeGreaterThan(-1);
    expect(system.indexOf(`<short_term_memory>\\n${PREAMBLE}`)).toBeGreaterThan(system.indexOf("You are SuperClaw"));
    expect(system).toContain("another conversation: The user is vegetarian.");
    expect(system).toContain("</short_term_memory>");

    // The conversation that wrote it keeps the snapshot it was given at its start, which had no notes: the delay the design accepts.
    const third = await turn("What is my diet?", first.threadId);
    expect(third).toMatchObject({ status: "completed", finalReply: "I do not know." });
    expect(hasSnapshot(model.requests.filter((item) => agentOf(item) === "superclaw-default").at(-1)!)).toBe(false);

    // The title request, made with the same model, is not given the notes either.
    const titles = model.requests.filter((item) => agentOf(item) === "title");
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.some(hasSnapshot)).toBe(false);

    // Nothing of the snapshot is in the history the Runtime reads back, nor in what OpenCode keeps of its sessions, where the user's own text is.
    expect(JSON.stringify((await execution.history(second.threadId, undefined, 100)).items)).not.toContain(PREAMBLE);
    const kept = [join(home, "opencode", "data"), join(home, "opencode", "state")];
    expect(await findInTree(kept, "What is my diet?")).toBe(true);
    expect(await findInTree(kept, PREAMBLE)).toBe(false);
    expect(await findInTree(kept, "another conversation: The user is vegetarian.")).toBe(false);
  }, 90_000);

  test("a subagent and the title request are not given the snapshot, the main agent is on every step, and the subagent cannot call the tool", async () => {
    const { turn, model, calls, note } = await setup((request) => {
      if (agentOf(request) === "title") return { text: "A title" };
      if (agentOf(request) === "fixture-worker") return { text: "child-done" };
      return hasToolResult(request.body) ? { text: "root-done" }
        : { tool: "task", arguments: { subagent_type: "fixture-worker", description: "Look it up", prompt: "Find the weather" } };
    }, { nativeConfig: { agent: {
      "superclaw-default": { permission: { task: { "*": "deny", "fixture-worker": "allow" } } },
      "fixture-worker": { mode: "subagent", prompt: "Run the scripted fixture.", permission: { "*": "deny" } },
    } } });
    note("The user lives in Chengdu.");
    expect(await turn("delegate")).toMatchObject({ status: "completed", finalReply: "root-done" });
    const main = model.requests.filter((request) => agentOf(request) === "superclaw-default");
    expect(main).toHaveLength(2);
    expect(main.every(hasSnapshot)).toBe(true);
    const child = model.requests.filter((request) => agentOf(request) === "fixture-worker");
    expect(child.length).toBeGreaterThan(0);
    expect(child.some(hasSnapshot)).toBe(false);
    expect(JSON.stringify(child[0]!.body.tools ?? [])).not.toContain("sc_memory");
    expect(model.requests.filter((request) => agentOf(request) === "title").some(hasSnapshot)).toBe(false);
    expect(calls).toEqual([]);
  }, 90_000);

  test("an automatic compaction in the middle of a turn keeps the snapshot for the rest of the turn, its summary request is not given it, and the next turn takes a fresh one", async () => {
    const metadata = LrmInstanceInternalModelInfoSchema.parse({
      contract_version: 1, saved_revision: 1, effective_revision: 1, pending: false,
      aliases: LRM_ALIASES.map((alias) => ({ alias, status: "ready", model: { upstream_id: "local", model_id: "fixture" },
        window: { upstream_id: "local", model_id: "fixture", tokenizer: "unknown", context: 65536, output_reserve: 8192, safety: 1024,
          usable: 65536 - 9216, max_output: 32768, source: "deployment" }, vision: null, reasoning_effort: null, reasoning_efforts: null })),
    });
    const usable = 65536 - 9216;
    let first = true;
    const { turn, model, note } = await setup((request) => {
      if (agentOf(request) === "title") return { text: "A title" };
      if (JSON.stringify(request.body.messages).includes("PIN_CONTEXT_SUMMARY")) return { text: "The fixture tool completed; finish the task." };
      if (first) {
        first = false;
        return { tool: "bash", arguments: { command: "printf budget", timeout: 10000 }, usage: { prompt_tokens: usable - 20, completion_tokens: 20, total_tokens: usable } };
      }
      return { text: "budget verified" };
    }, { modelConfig: modelConfiguration(metadata), environment: { OPENCODE_LRM_OUTPUT_BUDGET: "1" },
      nativeConfig: { agent: { compaction: { prompt: "PIN_CONTEXT_SUMMARY" } }, permission: { bash: "allow" } } });
    note("The user is vegetarian.");
    const ended = await turn("Run the budget fixture");
    expect(ended).toMatchObject({ status: "completed", finalReply: "budget verified" });
    const requests = model.requests.filter((request) => agentOf(request) !== "title");
    const summaries = requests.filter((request) => JSON.stringify(request.body.messages).includes("PIN_CONTEXT_SUMMARY"));
    const steps = requests.filter((request) => !summaries.includes(request));
    expect(summaries).toHaveLength(1);
    expect(steps).toHaveLength(2);
    // The step before the compaction and the step after it, in the same turn, were both given the snapshot; the summary was not.
    expect(steps.every(hasSnapshot)).toBe(true);
    expect(systemOf(steps[0]!)).toEqual(systemOf(steps[1]!));
    expect(hasSnapshot(summaries[0]!)).toBe(false);
    expect(model.requests.filter((request) => agentOf(request) === "title").some(hasSnapshot)).toBe(false);

    // The Runtime was told of the compaction of the root conversation, so the next turn in this thread, far from idle, takes a fresh snapshot.
    note("The user lives in Chengdu.");
    first = false;
    await turn("hello again", ended.threadId);
    const next = model.requests.filter((request) => agentOf(request) === "superclaw-default").at(-1)!;
    expect(systemOf(next).join("")).toContain("The user lives in Chengdu.");
  }, 120_000);

  test("an unattended run is given the notes read-only and refused when it tries to write, and the user's own turn in its thread is told it may", async () => {
    const { turn, model, calls, store, scheduler, execution, note } = await setup((request) => {
      if (agentOf(request) === "title") return { text: "A title" };
      if (lastUser(request.body).includes("This is an unattended run")) {
        return toolResults(request.body) === 0 ? { tool: "sc_memory", arguments: { action: "add", text: "A note from a run." } } : { text: "[SILENT]" };
      }
      return { text: "ok" };
    });
    note("The user is vegetarian.");
    scheduler.start();
    const schedule = scheduler.create({ name: "Standup", prompt: "Summarise the news", schedule: { kind: "every", minutes: 60 }, model: "auto" }, { source: "api", key: "k" });
    scheduler.run(schedule.id, "run-1");
    for (let i = 0; i < 1200 && !scheduler.runs(schedule.id).some((run) => run.status === "completed"); i++) await Bun.sleep(25);
    await execution.waitForIdle();
    expect(scheduler.runs(schedule.id)[0]).toMatchObject({ status: "completed", silent: true });

    const run = model.requests.filter((request) => agentOf(request) === "superclaw-default" && lastUser(request.body).includes("This is an unattended run"));
    expect(run).toHaveLength(2);
    expect(run.every((request) => systemOf(request).join("").includes("This run cannot change these notes."))).toBe(true);
    expect(JSON.stringify(run[1]!.body.messages)).toContain("memory_write_forbidden");
    expect(calls).toMatchObject([{ caller: { delegated: false }, request: { action: "add" }, result: { status: "rejected", code: "memory_write_forbidden" } }]);
    expect(store.memory.list(MEMORY_WORKSPACE_ID).map((item) => item.text)).toEqual(["The user is vegetarian."]);

    // The user's own turn in the schedule thread is not told the run's sentence.
    await turn("hello", schedule.thread_id);
    const attended = model.requests.filter((request) => agentOf(request) === "superclaw-default").at(-1)!;
    expect(systemOf(attended).join("")).toContain("The user is vegetarian.");
    expect(systemOf(attended).join("")).not.toContain("This run cannot change these notes.");
  }, 90_000);

  test("after the native process is replaced the same notes are given and the tool still reaches the Runtime", async () => {
    const { turn, model, calls, store, adapter, note } = await setup((request) => {
      if (agentOf(request) === "title") return { text: "A title" };
      if (lastUser(request.body).includes("remember that")) {
        return toolResults(request.body) === 0 ? { tool: "sc_memory", arguments: { action: "add", text: "The user is vegetarian." } } : { text: "Noted." };
      }
      return { text: "ok" };
    }, { restarting: true });
    note("The user lives in Chengdu.");
    await turn("hello");
    expect(hasSnapshot(model.requests.filter((request) => agentOf(request) === "superclaw-default").at(-1)!)).toBe(true);

    await (adapter as RestartingAdapter).reload();
    const after = await turn("Please remember that I am vegetarian");
    expect(after).toMatchObject({ status: "completed", finalReply: "Noted." });
    const main = model.requests.filter((request) => agentOf(request) === "superclaw-default");
    expect(systemOf(main.at(-2)!).join("")).toContain("The user lives in Chengdu.");
    expect(calls).toMatchObject([{ request: { action: "add" }, result: { status: "ok" } }]);
    expect(store.memory.list(MEMORY_WORKSPACE_ID).map((item) => item.text)).toEqual(["The user is vegetarian.", "The user lives in Chengdu."]);
  }, 120_000);
});

/** Whether any file under these directories holds this text; installed packages are not what is looked for. */
async function findInTree(dirs: string[], needle: string): Promise<boolean> {
  const wanted = Buffer.from(needle);
  for (const dir of dirs) {
    for (const entry of await readdir(dir, { recursive: true })) {
      if (entry.includes("node_modules")) continue;
      let content: Buffer;
      try { content = await readFile(join(dir, entry)); } catch { continue; } // a directory, or a file gone meanwhile
      if (content.includes(wanted)) return true;
    }
  }
  return false;
}
