// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { AdapterError } from "./errors";
import { RestartingAdapter } from "./restarting-adapter";
import { modelConfigurationKey } from "./opencode/driver/config";
import type { AdapterContext, AdapterFailure, AgentAdapter, AgentRef, MemoryOperations, MessageRef, ModelConfiguration, QuestionRef, TurnInput } from "./types";
import { completed, fakeAdapter, interrupted } from "../runtime/testing/fake-adapter";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(5); }
  throw new Error("Adapter transition did not settle");
}
const context = { userid: "fixed", home: "/home/agent", workspace: "/workspace" };
function config(window = 65536, revision = "first"): ModelConfiguration {
  return { revision, source: "trusted",
    models: ["local-model", "cloud-model", "auto"].map((id) => ({
      id, context: window, input: window - 9216, output: 8192,
    })) };
}
function harness(overrides?: (index: number) => Partial<AgentAdapter>) {
  const configs: (ModelConfiguration | undefined)[] = [], starts: number[] = [], stops: number[] = [];
  const faults: ReturnType<typeof deferred<AdapterFailure>>[] = [];
  const adapter = new RestartingAdapter((value) => {
    const index = configs.length;
    configs.push(value);
    const fault = deferred<AdapterFailure>(); faults.push(fault);
    return fakeAdapter({
      failure: fault.promise,
      start: async (actual) => { expect(actual).toEqual(context); starts.push(index); return { ready: true, version: String(index) }; },
      stop: async () => { stops.push(index); fault.resolve(new AdapterError("process_exited").safe()); },
      applyModelConfig: async (next) => modelConfigurationKey(next) === modelConfigurationKey(value)
        ? { status: "applied", revision: next.revision }
        : { status: "not_applied", revision: next.revision, reason: "non_disruptive_reload_unavailable" },
      ...overrides?.(index),
    });
  });
  cleanup.push(() => adapter.stop());
  return { adapter, configs, starts, stops, faults };
}

test("startup stages LRM configuration before launching; revision-only changes never restart", async () => {
  const { adapter, configs, starts } = harness();
  await adapter.applyModelConfig(config(32768));
  expect(configs).toHaveLength(0);
  await adapter.start(context);
  expect(configs[0]?.models[0]?.context).toBe(32768);
  await adapter.applyModelConfig(config(32768, "new-model-same-window"));
  expect(starts).toEqual([0]);
  expect((await adapter.readiness()).ready).toBe(true);
});

test("explicit reload replaces unchanged configuration and preserves native handles without reporting expected exit", async () => {
  const { adapter, starts, stops, configs } = harness();
  let failed = false;
  void adapter.failure.then(() => { failed = true; });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const handle = await adapter.createThread();
  await adapter.reload();
  expect(starts).toEqual([0, 1]);
  expect(stops).toEqual([0]);
  expect(configs[1]).toEqual(configs[0]);
  expect((await adapter.history(handle)).items).toEqual([]);
  expect((await adapter.readiness()).ready).toBe(true);
  expect(failed).toBe(false);
});

test("explicit reload refuses active prompts and serializes concurrent reloads", async () => {
  const finish = deferred<ReturnType<typeof completed>>();
  const { adapter, starts } = harness(() => ({ prompt: async () => finish.promise }));
  cleanup.push(() => finish.resolve(completed("done")));
  await adapter.start(context);
  const running = adapter.prompt(await adapter.createThread(), { model: "auto", text: "busy" }, () => {});
  await expect(adapter.reload()).rejects.toMatchObject({ code: "busy" });
  finish.resolve(completed("done")); await running;
  await Promise.all([adapter.reload(), adapter.reload()]);
  expect(starts).toEqual([0, 1, 2]);
});

test("explicit reload startup failure is fatal, not successful recovery", async () => {
  const { adapter } = harness((index) => index ? ({
    start: async () => { throw new AdapterError("startup_failed"); },
  }) : {});
  await adapter.start(context);
  await expect(adapter.reload()).rejects.toMatchObject({ code: "startup_failed" });
  expect(await adapter.failure).toMatchObject({ code: "startup_failed" });
  expect((await adapter.readiness()).ready).toBe(false);
});

test("interrupting reload stops before draining and event-sink replies cannot deadlock the replacement", async () => {
  const stopping = deferred<void>(), settled = deferred<void>();
  const { adapter, starts } = harness((index) => !index ? ({
    stop: async () => { stopping.resolve(); await settled.promise; },
    prompt: async (_handle, _input, sink) => {
      await stopping.promise;
      try {
        await sink({ type: "question.requested", agentRef: "root" as AgentRef, questionRef: "question" as QuestionRef,
          questions: [], callRef: "question-call" });
      } finally { settled.resolve(); }
      return interrupted();
    },
  }) : {});
  cleanup.push(() => { stopping.resolve(); settled.resolve(); });
  await adapter.start(context);
  const running = adapter.prompt(await adapter.createThread(), { model: "auto", text: "busy" }, async (event) => {
    if (event.type === "question.requested") {
      await expect(adapter.replyQuestion(event.questionRef, { decision: "reject", rejection: { by: "user" } })).rejects.toMatchObject({ code: "execution_interrupted" });
    }
  });
  await adapter.reload({ interrupt: true });
  expect((await running).status).toBe("interrupted");
  expect(starts).toEqual([0, 1]);
  expect((await adapter.readiness()).ready).toBe(true);
});

test("shutdown during interrupting reload stops the retiring process without starting a replacement", async () => {
  const stopping = deferred<void>(), stopped = deferred<void>(), finished = deferred<ReturnType<typeof interrupted>>();
  const { adapter, starts } = harness(() => ({
    prompt: async () => finished.promise,
    stop: async () => { stopping.resolve(); await stopped.promise; finished.resolve(interrupted()); },
  }));
  cleanup.push(() => { stopped.resolve(); finished.resolve(interrupted()); });
  await adapter.start(context);
  const running = adapter.prompt(await adapter.createThread(), { model: "auto", text: "busy" }, () => {});
  const reloading = adapter.reload({ interrupt: true }).then(() => null, (error: unknown) => error);
  await stopping.promise;
  const closing = adapter.stop();
  stopped.resolve();
  await closing;
  expect(await reloading).toMatchObject({ code: "execution_interrupted" });
  expect((await running).status).toBe("interrupted");
  expect(starts).toEqual([0]);
});

test("shrinking and growing windows replace the native instance but preserve handles and forwarding", async () => {
  const calls: string[] = [];
  const { adapter, stops, starts } = harness((index) => ({
    prompt: async (handle, input) => { calls.push(`${index}:${handle}:${input.text}`); return completed("reply"); },
    history: async (handle) => { calls.push(`history:${index}:${handle}`); return { items: [], nextCursor: null }; },
  }));
  const failures: AdapterFailure[] = [];
  void adapter.failure.then((failure) => { failures.push(failure); });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const handle = await adapter.createThread();
  await adapter.prompt(handle, { model: "auto", text: "before" }, () => {});
  await adapter.applyModelConfig(config(32768));
  await adapter.history(handle);
  await adapter.prompt(handle, { model: "auto", text: "smaller" }, () => {});
  await adapter.applyModelConfig(config(131072));
  await adapter.prompt(handle, { model: "auto", text: "larger" }, () => {});
  expect(starts).toEqual([0, 1, 2]);
  expect(stops).toEqual([0, 1]);
  expect(calls).toEqual(["0:fixture:before", "history:1:fixture", "1:fixture:smaller", "2:fixture:larger"]);
  expect(failures).toEqual([]);
});

test("an active prompt rejects configuration replacement rather than deadlocking approvals", async () => {
  const finish = deferred<ReturnType<typeof completed>>();
  const { adapter, starts } = harness(() => ({ prompt: async () => finish.promise }));
  cleanup.push(() => { finish.resolve(completed("done")); });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const running = adapter.prompt(await adapter.createThread(), { model: "auto", text: "active" }, () => {});
  await expect(adapter.applyModelConfig(config(32768))).rejects.toMatchObject({ code: "busy" });
  expect(starts).toEqual([0]);
  finish.resolve(completed("done")); await running;
  await adapter.applyModelConfig(config(32768));
  expect(starts).toEqual([0, 1]);
});

test("replacement drains existing history reads and queues later operations until the new agent is ready", async () => {
  const history = deferred<void>(), ready = deferred<void>();
  const order: string[] = [];
  const { adapter } = harness((index) => ({
    start: async () => { order.push(`start:${index}`); if (index) await ready.promise; return { ready: true, version: null }; },
    history: async () => { order.push(`history:${index}`); if (!index) await history.promise; return { items: [], nextCursor: null }; },
  }));
  cleanup.push(() => { history.resolve(); ready.resolve(); });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const handle = await adapter.createThread();
  const reading = adapter.history(handle);
  const changing = adapter.applyModelConfig(config(32768));
  const queued = adapter.history(handle);
  expect(order).toEqual(["start:0", "history:0"]);
  expect((await adapter.readiness()).ready).toBe(false);
  history.resolve(); await reading;
  await until(() => order.includes("start:1"));
  expect(order).not.toContain("history:1");
  ready.resolve();
  await changing; await queued;
  expect(order).toEqual(["start:0", "history:0", "start:1", "history:1"]);
});

test("trace reads drain before replacement and queued reads use the ready new generation with the same references", async () => {
  const reading = deferred<void>(), ready = deferred<void>();
  const calls: string[] = [];
  const agentRef = "trace-agent" as AgentRef, messageRef = "trace-message" as MessageRef;
  const { adapter } = harness((index) => ({
    start: async () => { calls.push(`start:${index}`); if (index) await ready.promise; return { ready: true, version: null }; },
    traceMessage: async (handle, agent, message) => {
      expect(String(handle)).toBe("fixture"); expect(agent).toBe(agentRef); expect(message).toBe(messageRef);
      calls.push(`trace:${index}`);
      if (!index) await reading.promise;
      return { role: "assistant", createdAt: index, model: null, tokens: null, finishReason: null, callError: null, reasoningEffort: null,
        firstOutputMs: null, parts: [] };
    },
  }));
  cleanup.push(() => { reading.resolve(); ready.resolve(); });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const handle = await adapter.createThread();
  const first = adapter.traceMessage(handle, agentRef, messageRef);
  const changing = adapter.applyModelConfig(config(32768));
  const queued = adapter.traceMessage(handle, agentRef, messageRef);
  expect(calls).toEqual(["start:0", "trace:0"]);
  reading.resolve(); expect((await first).createdAt).toBe(0);
  await until(() => calls.includes("start:1"));
  expect(calls).not.toContain("trace:1");
  ready.resolve(); await changing;
  expect((await queued).createdAt).toBe(1);
  expect(calls).toEqual(["start:0", "trace:0", "start:1", "trace:1"]);
});

test("shutdown interrupts replacement startup and never launches another generation", async () => {
  const ready = deferred<void>();
  const { adapter, configs } = harness((index) => index ? ({
    start: async () => { await ready.promise; return { ready: true, version: null }; },
    stop: async () => { ready.reject(new AdapterError("execution_interrupted")); },
  }) : ({}));
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const change = adapter.applyModelConfig(config(32768)).then(() => null, (error: unknown) => error);
  await until(() => configs.length === 2);
  await adapter.stop();
  expect(await change).toMatchObject({ code: "execution_interrupted" });
  await expect(adapter.createThread()).rejects.toMatchObject({ code: "execution_interrupted" });
  expect(configs).toHaveLength(2);
});

test("replacement startup failure is fatal, fails queued work and never claims the configuration applied", async () => {
  const { adapter } = harness((index) => index ? ({
    start: async () => { throw new AdapterError("startup_failed"); },
  }) : ({}));
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const changing = adapter.applyModelConfig(config(32768));
  const queued = adapter.createThread().then(() => null, (error: unknown) => error);
  await expect(changing).rejects.toMatchObject({ code: "startup_failed" });
  expect(await adapter.failure).toMatchObject({ code: "startup_failed" });
  expect(await queued).toMatchObject({ code: "startup_failed" });
  expect((await adapter.readiness()).ready).toBe(false);
});

test("unexpected native failure remains fatal and cannot be recovered by a later model update", async () => {
  const { adapter, faults, configs } = harness();
  await adapter.applyModelConfig(config()); await adapter.start(context);
  faults[0]!.resolve(new AdapterError("event_stream_lost").safe());
  expect(await adapter.failure).toMatchObject({ code: "event_stream_lost" });
  await expect(adapter.applyModelConfig(config(32768))).rejects.toMatchObject({ code: "not_ready" });
  expect(configs).toHaveLength(1);
});

test("initial startup failure cleans up and retains the original safe failure", async () => {
  const { adapter } = harness(() => ({ start: async () => { throw new AdapterError("startup_timeout"); } }));
  await expect(adapter.start(context)).rejects.toMatchObject({ code: "startup_timeout" });
  expect(await adapter.failure).toMatchObject({ code: "startup_timeout" });
});

test("model availability is delegated to the agent rather than interpreted by the wrapper", async () => {
  let prompts = 0;
  const { adapter } = harness(() => ({ prompt: async () => { prompts++; return completed("unexpected"); } }));
  const partial = { ...config(), models: config().models.filter((model) => model.id === "local-model") };
  await adapter.applyModelConfig(partial); await adapter.start(context);
  expect((await adapter.prompt(await adapter.createThread(), { model: "auto", text: "auto" }, () => {})).status).toBe("completed");
  expect(prompts).toBe(1);
});

test("a hot-reload-capable agent applies changed windows without replacement and gates later calls", async () => {
  const ready = deferred<void>();
  const updates: number[] = [];
  const { adapter, starts, stops } = harness(() => ({
    applyModelConfig: async (next) => {
      updates.push(next.models[0]!.context);
      await ready.promise;
      return { status: "applied", revision: next.revision };
    },
  }));
  cleanup.push(() => { ready.resolve(); });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  const changing = adapter.applyModelConfig(config(32768));
  let created = false;
  const queued = adapter.createThread().then(() => { created = true; });
  await until(() => updates.length === 1);
  expect(created).toBe(false);
  ready.resolve();
  expect(await changing).toMatchObject({ status: "applied" });
  await queued;
  expect(starts).toEqual([0]);
  expect(stops).toEqual([]);
});

test("a rejected hot apply does not stop or mark the current agent as fatally failed", async () => {
  const { adapter, starts, stops } = harness(() => ({
    applyModelConfig: async () => { throw new AdapterError("unsupported_config"); },
  }));
  await adapter.applyModelConfig(config()); await adapter.start(context);
  await expect(adapter.applyModelConfig(config(32768))).rejects.toMatchObject({ code: "unsupported_config" });
  expect(starts).toEqual([0]);
  expect(stops).toEqual([]);
  expect((await adapter.readiness()).ready).toBe(true);
});

test("failed old-process shutdown never launches a replacement or hides the failure", async () => {
  let created = 0;
  const adapter = new RestartingAdapter(() => {
    created++;
    return fakeAdapter({
      stop: async () => { throw new AdapterError("shutdown_failed"); },
      applyModelConfig: async (next) => ({
        status: "not_applied", revision: next.revision, reason: "non_disruptive_reload_unavailable",
      }),
    });
  });
  await adapter.applyModelConfig(config()); await adapter.start(context);
  await expect(adapter.applyModelConfig(config(32768))).rejects.toMatchObject({ code: "shutdown_failed" });
  expect(await adapter.failure).toMatchObject({ code: "shutdown_failed" });
  expect(created).toBe(1);
  await expect(adapter.stop()).rejects.toMatchObject({ code: "shutdown_failed" });
});

test("what outlives each native replacement is disposed once, after the last native has stopped", async () => {
  const order: string[] = [];
  const adapter = new RestartingAdapter(() => fakeAdapter({ stop: async () => { order.push("stop"); } }), () => { order.push("dispose"); });
  cleanup.push(() => adapter.stop());
  await adapter.start(context);
  await adapter.reload();
  expect(order).toEqual(["stop"]); // a reload replaces the native, not what outlives it
  await Promise.all([adapter.stop(), adapter.stop()]);
  expect(order).toEqual(["stop", "stop", "dispose"]);
});

test("the memory operations and a turn's snapshot reach the native Adapter unchanged, also after it is replaced", async () => {
  const contexts: AdapterContext[] = [];
  const inputs: TurnInput[] = [];
  const adapter = new RestartingAdapter(() => fakeAdapter({
    start: async (actual) => { contexts.push(actual); return { ready: true, version: null }; },
    prompt: async (_handle, input) => { inputs.push(input); return completed("ok"); },
  }));
  cleanup.push(() => adapter.stop());
  const memory: MemoryOperations = async () => ({ status: "rejected", code: "not_found", message: "no" });
  const snapshot = "<short_term_memory>\nnotes\n</short_term_memory>";
  await adapter.start({ ...context, memory });
  const handle = await adapter.createThread();
  await adapter.prompt(handle, { text: "hi", model: "auto", memory: snapshot }, () => {});
  await adapter.reload();
  await adapter.prompt(handle, { text: "again", model: "auto", memory: snapshot }, () => {});
  await adapter.prompt(handle, { text: "none", model: "auto" }, () => {});
  expect(contexts.map((actual) => actual.memory)).toEqual([memory, memory]);
  expect(inputs.map((input) => input.memory)).toEqual([snapshot, snapshot, undefined]);
});
