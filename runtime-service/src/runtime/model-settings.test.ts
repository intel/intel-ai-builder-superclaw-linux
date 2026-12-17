// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeModelSettingsStatusSchema } from "@superclaw/contracts";
import type { AgentAdapter, AgentRef, ApprovalRef, ModelConfiguration, TurnInput, TurnOutcome } from "../adapter/types";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeModelSettings } from "./model-settings";
import { LrmError } from "./lrm-error";
import { LrmFacade } from "./lrm-facade";
import { RuntimeStore } from "./store";
import { WorkspaceFiles } from "./files";
import { completed, fakeAdapter } from "./testing/fake-adapter";
import { LrmFixture } from "./testing/lrm-fixture";
import { setLogSink } from "../log";
import { AdapterError } from "../adapter/errors";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error("Model settings condition did not settle");
}
function fixture(configure?: AgentAdapter["applyModelConfig"], retryDelays?: readonly number[]) {
  const lrm = new LrmFixture();
  const configs: ModelConfiguration[] = [];
  const models = new RuntimeModelSettings(lrm.client, async (config) => {
    configs.push(config);
    return configure ? configure(config) : { status: "applied", revision: config.revision };
  }, retryDelays);
  const facade = new LrmFacade(lrm.client, (metadataChanged) => models.requestApply(metadataChanged));
  cleanup.push(async () => { await models.close(); lrm.close(); });
  return { lrm, models, configs, facade };
}

test("C: startup applies LRM saved state and configures its windows before admitting work", async () => {
  const { lrm, models, configs } = fixture();
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  cleanup.push(() => { setLogSink(previous); });
  expect(models.admissionStatus()).toEqual({ accepting: false, reason: "model_settings_unavailable" });
  lrm.context = 65536;
  lrm.save("saved-before-runtime-start");
  await models.initialize();
  expect(models.admissionStatus()).toEqual({ accepting: true, reason: null });
  expect(lrm.applyCalls).toBe(1);
  expect(lrm.effective.local?.model_id).toBe("saved-before-runtime-start");
  expect(models.status()).toMatchObject({ state: "idle", saved_revision: 1, effective_revision: 1, error: null });
  expect(RuntimeModelSettingsStatusSchema.safeParse(models.status()).success).toBe(true);
  expect(configs[0]?.models.every((model) => model.context === 65536 && model.input === 56320)).toBe(true);
  const synced = logs.filter((line) => line.includes("model_settings.synced"));
  expect(synced).toHaveLength(1);
  expect(synced[0]).toContain("revision=lrm-1 effective_revision=1 models=");
});

test("C: missing model configuration stays ready; it is not replaced with a guessed model", async () => {
  const { lrm, models, configs } = fixture();
  await models.initialize();
  expect(models.accepting).toBe(true);
  expect(lrm.applyCalls).toBe(0);
  expect(lrm.effective.local).toBeNull();
  expect(configs[0]).toMatchObject({ models: [] });
  const leave = await models.enter();
  leave();
});

test("model settings status normalizes LRM-specific failures to a public error code", async () => {
  let reject = false;
  const { lrm, models } = fixture(async (config) => {
    if (reject) throw new LrmError("upstream_auth", 502, "Native provider diagnostic");
    return { status: "applied", revision: config.revision };
  });
  await models.initialize();
  reject = true;
  lrm.save("model"); models.requestApply();
  await until(() => models.status().state === "failed");
  expect(models.status().error).toEqual({ code: "model_settings_failed", message: "Model settings synchronization failed" });
  expect(RuntimeModelSettingsStatusSchema.safeParse(models.status()).success).toBe(true);
});

test("model settings status keeps a public LRM error code and its message", async () => {
  let reject = false;
  const { lrm, models } = fixture(async (config) => {
    if (reject) throw new LrmError("lrm_invalid_response", 502, "LRM returned an invalid response");
    return { status: "applied", revision: config.revision };
  });
  await models.initialize();
  reject = true;
  lrm.save("model"); models.requestApply();
  await until(() => models.status().state === "failed");
  expect(models.status().error).toEqual({ code: "lrm_invalid_response", message: "LRM returned an invalid response" });
});

test("C: parallel turns and pending approval hold old settings; new work waits across apply", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  const home = mkdtempSync(join(tmpdir(), "model-settings-execution-"));
  const store = new RuntimeStore(home);
  const first = deferred<TurnOutcome>(), approved = deferred<TurnOutcome>(), apply = deferred<void>();
  const revisions: number[] = [];
  let creates = 0;
  const adapter = fakeAdapter({
    createThread: async () => `native-${++creates}`,
    prompt: async (_handle, input, sink) => {
      revisions.push(lrm.effectiveRevision);
      if (input.text === "first") return first.promise;
      if (input.text === "approval") {
        await sink({ type: "approval.requested", agentRef: "root" as AgentRef,
          approvalRef: "approval" as ApprovalRef, permission: "bash", patterns: ["echo hello"], callRef: null });
        return approved.promise;
      }
      return completed("new settings");
    },
  });
  const runtime = new RuntimeExecution(store, adapter, "boot", { admission: models });
  cleanup.push(async () => {
    first.resolve(completed("done")); approved.resolve(completed("done")); apply.resolve();
    await runtime.waitForIdle();
    store.close(); rmSync(home, { recursive: true, force: true });
  });
  const t1 = runtime.submit("first", undefined, "auto", "one");
  const t2 = runtime.submit("approval", undefined, "auto", "two");
  await until(() => revisions.length === 2 && store.pendingApprovals(t2.id).length === 1);
  lrm.beforeApply = () => apply.promise;
  lrm.save("intermediate"); models.requestApply();
  lrm.save("latest"); models.requestApply();
  expect(models.status().state).toBe("pending");
  expect(lrm.applyCalls).toBe(0);
  first.resolve(completed("old"));
  await until(() => store.getTurn(t1.id)?.status === "completed");
  expect(lrm.applyCalls).toBe(0);
  expect(lrm.effectiveRevision).toBe(0);
  approved.resolve(completed("old"));
  await until(() => lrm.applyCalls === 1);
  const waiting = runtime.submit("new", undefined, "auto", "three");
  const cancelled = runtime.submit("cancel-before-start", undefined, "auto", "four");
  await runtime.cancelTurn(cancelled.id);
  await Bun.sleep(10);
  expect(revisions).toEqual([0, 0]);
  expect(creates).toBe(2);
  expect(store.getTurn(waiting.id)?.status).toBe("accepted");
  apply.resolve();
  await runtime.waitForIdle();
  expect(revisions).toEqual([0, 0, 2]);
  expect(lrm.effective.local?.model_id).toBe("latest");
  expect(creates).toBe(3);
  expect(store.getTurn(cancelled.id)?.status).toBe("cancelled");
  expect(models.status().state).toBe("idle");
});

test("C: HTTP attachments survive idle-apply queuing and replay without bypassing validation", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  const apply = deferred<void>();
  const home = mkdtempSync(join(tmpdir(), "model-settings-attachments-"));
  const store = new RuntimeStore(home);
  const prompts: TurnInput[] = [];
  const execution = new RuntimeExecution(store, fakeAdapter({
    prompt: async (_handle, input) => { prompts.push(input); return completed("read attachment"); },
  }), "boot", { admission: models });
  cleanup.push(async () => {
    apply.resolve(); await execution.waitForIdle();
    store.close(); rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(join(home, "notes.md"), "fixture");
  lrm.beforeApply = () => apply.promise;
  lrm.save("new"); models.requestApply();
  await until(() => lrm.applyCalls === 1);
  const handler = runtimeHttp({ store, execution, token: "test-token", userid: "fixed", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({
      ready: false, reason: { code: "not_ready", message: "Native replacement in progress" },
    }), files: new WorkspaceFiles(home), modelSettings: models });
  const submit = (path: string, key: string) => handler(new Request("http://runtime/v1/workspaces/default/turns", {
    method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ input: [{ type: "text", text: "read these" }], model: "auto", attachments: [{ path }] }),
  }));
  expect((await submit("missing.md", "invalid")).status).toBe(422);
  expect(store.listThreads(20).items).toHaveLength(0);
  const accepted = await submit("notes.md", "queued");
  expect(accepted.status).toBe(202);
  const turn = await accepted.json() as { id: string; attachments: { path: string }[] };
  expect(turn.attachments).toEqual([{ path: "notes.md" }]);
  expect(store.getTurn(turn.id)?.status).toBe("accepted");
  expect(prompts).toHaveLength(0);
  unlinkSync(join(home, "notes.md"));
  const replay = await submit("notes.md", "queued");
  expect(replay.status).toBe(202);
  expect(await replay.json()).toMatchObject({ id: turn.id, attachments: turn.attachments });
  expect((await submit("missing.md", "queued")).status).toBe(409);
  expect(prompts).toHaveLength(0);
  apply.resolve();
  await execution.waitForIdle();
  expect(prompts).toEqual([{ text: "read these", model: "auto", attachments: ["notes.md"] }]);
  expect(store.getTurn(turn.id)?.status).toBe("completed");
});

test("C: another save during apply stays fenced until the latest saved revision is effective", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  const apply = deferred<void>();
  cleanup.push(() => { apply.resolve(); });
  lrm.beforeApply = () => apply.promise;
  lrm.save("first"); models.requestApply();
  await until(() => lrm.applyCalls === 1);
  let entered = false;
  const waiting = models.enter().then((leave) => { entered = true; leave(); });
  lrm.save("second"); models.requestApply();
  expect(entered).toBe(false);
  apply.resolve();
  await waiting;
  expect(lrm.effective.local?.model_id).toBe("second");
  expect(models.status()).toMatchObject({ state: "idle", effective_revision: 2 });
});

test("C: upstream metadata changes fence new work until idle validation succeeds", async () => {
  const { lrm, models } = fixture();
  lrm.save("initial");
  await models.initialize();
  const leave = await models.enter();
  lrm.context = 32768;
  lrm.output = 0;
  models.requestApply(true);
  expect(models.status().state).toBe("pending");
  expect(models.accepting).toBe(false);
  await expect(models.enter()).rejects.toMatchObject({ code: "model_settings_unavailable" });
  leave();
  await until(() => models.status().state === "failed");
  expect(models.status().error?.code).toBe("lrm_invalid_response");
  expect(lrm.applyCalls).toBe(1);
  lrm.output = 8192;
  models.requestApply(true);
  await until(() => models.status().state === "idle");
  expect(models.accepting).toBe(true);
});

test("C: a save between internal reads is detected even when pending stays false", async () => {
  const { lrm, models, configs } = fixture();
  await models.initialize();
  lrm.beforeInfoResponse = async (info) => {
    // Save after each snapshot is captured, without a Runtime facade notification.
    if (info.saved_revision === 0) lrm.save(null);
    // Revalidation after the same-content save must catch this subsequent model change.
    if (info.saved_revision === 1) lrm.save("latest");
  };
  models.requestApply();
  const leave = await models.enter();
  leave();
  expect(lrm.effective.local?.model_id).toBe("latest");
  expect(configs.map((config) => config.revision)).toEqual(["lrm-0", "lrm-2"]);
  expect(models.status()).toMatchObject({ state: "idle", saved_revision: 2, effective_revision: 2 });
});

test("C: a new saved model after apply is reconciled using apply's windows and internal reads", async () => {
  const { lrm, models, configs } = fixture();
  await models.initialize();
  const applied = deferred<void>(), respond = deferred<void>();
  cleanup.push(() => { respond.resolve(); });
  lrm.beforeInfoResponse = async (info) => {
    if (info.effective_revision === 1 && !info.pending) {
      applied.resolve();
      await respond.promise;
    }
  };
  lrm.save("first"); models.requestApply();
  let entered = false;
  const waiting = models.enter().then((leave) => { entered = true; leave(); });
  await applied.promise;
  lrm.save("latest"); // The apply response still carries the first model's snapshot.
  expect(entered).toBe(false);
  expect(models.status().state).toBe("applying");
  expect(configs.map((config) => config.revision)).toEqual(["lrm-0"]);
  respond.resolve();
  await waiting;
  expect(configs.map((config) => config.revision)).toEqual(["lrm-0", "lrm-2"]);
  expect(lrm.effective.local?.model_id).toBe("latest");
  expect(models.status()).toMatchObject({ state: "idle", saved_revision: 2, effective_revision: 2 });
});

test("C: a save arriving during a failed apply is not lost", async () => {
  const { lrm, models } = fixture();
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  const apply = deferred<void>();
  cleanup.push(() => { setLogSink(previous); apply.resolve(); });
  await models.initialize();
  lrm.beforeApply = async () => {
    if (lrm.applyCalls === 1) await apply.promise;
    lrm.failApply = lrm.applyCalls === 1;
  };
  lrm.save("first"); models.requestApply();
  await until(() => lrm.applyCalls === 1);
  lrm.save("latest"); models.requestApply();
  apply.resolve();
  await until(() => models.status().state === "idle");
  expect(logs.filter((line) => line.includes("model_settings.failed"))).toHaveLength(1);
  expect(lrm.applyCalls).toBe(2);
  expect(lrm.effective.local?.model_id).toBe("latest");
  expect(models.status()).toMatchObject({ saved_revision: 2, effective_revision: 2, error: null });
});

test("C: work accepted during an apply that later fails never reaches native prompt", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  const apply = deferred<void>();
  const home = mkdtempSync(join(tmpdir(), "model-settings-queued-failure-"));
  const store = new RuntimeStore(home);
  let prompts = 0;
  const execution = new RuntimeExecution(store, fakeAdapter({
    prompt: async () => { prompts++; return completed("unexpected"); },
  }), "boot", { admission: models });
  cleanup.push(async () => {
    apply.resolve(); await execution.waitForIdle();
    store.close(); rmSync(home, { recursive: true, force: true });
  });
  lrm.beforeApply = () => apply.promise;
  lrm.failApply = true;
  lrm.save("new"); models.requestApply();
  await until(() => lrm.applyCalls === 1);
  const queued = execution.submit("queued", undefined, "auto", "queued-failure");
  expect(store.getTurn(queued.id)?.status).toBe("accepted");
  apply.resolve();
  await execution.waitForIdle();
  expect(prompts).toBe(0);
  expect(store.getTurn(queued.id)).toMatchObject({ status: "failed", errorCode: "model_settings_unavailable",
    error: "Model settings are not synchronized; inspect Runtime status" });
  const handler = runtimeHttp({ store, execution, token: "test-token", userid: "fixed", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), modelSettings: models });
  const request = (path: string) => handler(new Request(`http://runtime${path}`, {
    headers: { authorization: "Bearer test-token" },
  }));
  expect(await (await request(`/v1/workspaces/default/turns/${queued.id}`)).json()).toMatchObject({
    status: "failed", error: { code: "model_unavailable", message: "Model settings are not synchronized; inspect Runtime status" },
  });
  const events = await (await request(`/v1/workspaces/default/turns/${queued.id}/events`)).text();
  expect(events).toContain("Model settings are not synchronized; inspect Runtime status");
  expect(events).not.toContain("configured model is missing");
});

test("C: apply failure is visible in HTTP status and blocks new turns; a new save recovers", async () => {
  const { lrm, models, facade } = fixture();
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  cleanup.push(() => { setLogSink(previous); });
  await models.initialize();
  const home = mkdtempSync(join(tmpdir(), "model-settings-http-"));
  const store = new RuntimeStore(home);
  const execution = new RuntimeExecution(store, fakeAdapter(), "boot", { admission: models });
  cleanup.push(async () => { await execution.waitForIdle(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const handler = runtimeHttp({ store, execution, token: "test-token", userid: "fixed", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }),
    lrm: facade, modelSettings: models });
  const send = (path: string, method = "GET", data?: object) => handler(new Request(`http://runtime${path}`, {
    method, headers: { authorization: "Bearer test-token", "content-type": "application/json", "idempotency-key": "blocked" },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }));
  lrm.failApply = true;
  expect((await send("/v1/lrm/model-settings", "PATCH", { local: { model_id: "saved" } })).status).toBe(200);
  await until(() => models.status().state === "failed");
  const status = await (await send("/v1/status")).json();
  expect(status).toMatchObject({ startup: "ready", accepting_turns: false, reason: "model_settings_unavailable",
    model_settings: { state: "failed", saved_revision: 1, effective_revision: 0, error: { code: "storage_unavailable" } } });
  expect((await send("/v1/workspaces/default/turns", "POST", { input: [{ type: "text", text: "blocked" }], model: "auto" })).status).toBe(503);
  expect(store.listThreads(20).items).toHaveLength(0);
  lrm.failApply = false;
  expect((await send("/v1/lrm/model-settings", "PATCH", { local: { model_id: "recovered" } })).status).toBe(200);
  await until(() => models.status().state === "idle");
  expect(models.accepting).toBe(true);
  expect(lrm.effective.local?.model_id).toBe("recovered");
  expect(logs.filter((line) => line.includes("model_settings.failed"))).toHaveLength(1);
});

test("C: a lost save response is reconciled, never retried as another PATCH", async () => {
  const { lrm, models, facade } = fixture();
  await models.initialize();
  lrm.losePatchResponse = true;
  await expect(facade.forward(new Request("http://runtime/v1/lrm/model-settings", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ local: { model_id: "committed" } }),
  }))).rejects.toMatchObject({ code: "lrm_invalid_response" });
  await until(() => models.status().state === "idle" && lrm.effectiveRevision === 1);
  expect(lrm.patchCalls).toBe(1);
  expect(lrm.effective.local?.model_id).toBe("committed");
});

test("C: transient management failures recover with bounded retries while admission stays closed", async () => {
  for (const code of ["lrm_timeout", "lrm_unavailable", "storage_unavailable", "service_stopping"]) {
    const { lrm, models } = fixture(undefined, [30, 60]);
    await models.initialize();
    const settings = lrm.client.modelInfo.bind(lrm.client);
    let reads = 0;
    lrm.client.modelInfo = async (signal) => {
      if (++reads === 1) throw new LrmError(code, 503, "Temporary failure");
      return settings(signal);
    };
    lrm.save("recovered"); models.requestApply();
    await until(() => models.status().state === "failed");
    expect(models.accepting).toBe(false);
    await expect(models.enter()).rejects.toMatchObject({ code: "model_settings_unavailable" });
    await until(() => models.status().state === "idle");
    expect(models.accepting).toBe(true);
    expect(lrm.effective.local?.model_id).toBe("recovered");
    expect(lrm.applyCalls).toBe(1);
    expect(lrm.patchCalls).toBe(0);
  }
});

test("C: a lost apply response is reconciled before deciding whether another apply is needed", async () => {
  const { lrm, models } = fixture(undefined, [20]);
  await models.initialize();
  const apply = lrm.client.apply.bind(lrm.client);
  lrm.client.apply = async (signal) => {
    await apply(signal);
    throw new LrmError("lrm_timeout", 504, "Response lost after commit");
  };
  lrm.save("committed"); models.requestApply();
  await until(() => models.status().state === "idle" && lrm.effectiveRevision === 1);
  expect(lrm.applyCalls).toBe(1);
  expect(models.status().error).toBeNull();
  expect(lrm.effective.local?.model_id).toBe("committed");
});

test("C: retries back off, stop at the bound, and a new save resets recovery", async () => {
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  cleanup.push(() => { setLogSink(previous); });
  const { lrm, models } = fixture(undefined, [20, 40]);
  await models.initialize();
  const settings = lrm.client.modelInfo.bind(lrm.client);
  let broken = true, failures = 0;
  lrm.client.modelInfo = async (signal) => {
    if (broken) { failures++; throw new LrmError("lrm_unavailable", 503, "Unavailable"); }
    return settings(signal);
  };
  lrm.save("first"); models.requestApply();
  await until(() => failures === 3 && models.status().state === "failed");
  await Bun.sleep(80);
  expect(failures).toBe(3);
  expect(models.accepting).toBe(false);
  expect(logs.filter((line) => line.includes("model_settings.retry_scheduled"))).toHaveLength(2);
  expect(logs.some((line) => line.includes("delay_ms=20"))).toBe(true);
  expect(logs.some((line) => line.includes("delay_ms=40"))).toBe(true);
  expect(logs.some((line) => line.includes("model_settings.retry_exhausted"))).toBe(true);
  broken = false;
  lrm.save("latest"); models.requestApply();
  await until(() => models.status().state === "idle");
  broken = true;
  lrm.save("next"); models.requestApply();
  await until(() => failures === 4 && models.status().state === "failed");
  broken = false;
  await until(() => models.status().state === "idle");
  expect(lrm.effective.local?.model_id).toBe("next");
});

test("C: production recovery waits 1, 2 and 4 seconds and exhausts three retries", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  const exhausted = deferred<void>();
  const times: number[] = [];
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  cleanup.push(() => { setLogSink(previous); });
  lrm.client.modelInfo = async () => {
    times.push(performance.now());
    if (times.length === 4) exhausted.resolve();
    throw new LrmError("lrm_timeout", 504, "Temporary timeout");
  };
  models.requestApply();
  await exhausted.promise;
  await Bun.sleep(30);
  expect(times).toHaveLength(4);
  for (const [index, delay] of [1_000, 2_000, 4_000].entries()) {
    expect(times[index + 1]! - times[index]!).toBeGreaterThanOrEqual(delay - 10);
  }
  expect(logs.some((line) => line.includes("model_settings.retry_exhausted"))).toBe(true);
  expect(models.status().state).toBe("failed");
  expect(models.accepting).toBe(false);
}, 12_000);

test("C: a newer save cancels a scheduled retry and reconciles immediately", async () => {
  const { lrm, models, configs } = fixture(undefined, [80]);
  await models.initialize();
  const settings = lrm.client.modelInfo.bind(lrm.client);
  let broken = true;
  lrm.client.modelInfo = async (signal) => {
    if (broken) throw new LrmError("lrm_timeout", 504, "Timeout");
    return settings(signal);
  };
  lrm.save("first"); models.requestApply();
  await until(() => models.status().state === "failed");
  broken = false;
  lrm.save("latest"); models.requestApply();
  await until(() => models.status().state === "idle");
  await Bun.sleep(120);
  expect(configs).toHaveLength(2);
  expect(lrm.applyCalls).toBe(1);
  expect(lrm.effective.local?.model_id).toBe("latest");
});

test("C: invalid metadata and fatal native errors are not automatically retried", async () => {
  for (const error of [new LrmError("lrm_invalid_response", 502, "Invalid metadata"), new AdapterError("process_exited")]) {
    let calls = 0, broken = false;
    const { lrm, models } = fixture(async (config) => {
      if (broken) { calls++; throw error; }
      return { status: "applied", revision: config.revision };
    }, [20]);
    await models.initialize();
    broken = true;
    lrm.save("new"); models.requestApply();
    await until(() => models.status().state === "failed");
    await Bun.sleep(60);
    expect(calls).toBe(1);
    expect(models.accepting).toBe(false);
  }
});

test("C: shutdown cancels scheduled recovery and startup failure remains fail-fast", async () => {
  const { lrm, models } = fixture(undefined, [20]);
  await models.initialize();
  let calls = 0;
  lrm.client.modelInfo = async () => { calls++; throw new LrmError("lrm_unavailable", 503, "Unavailable"); };
  models.requestApply();
  await until(() => models.status().state === "failed");
  await models.close();
  await Bun.sleep(60);
  expect(calls).toBe(1);
  expect(models.status().state).toBe("stopped");
  const startup = new RuntimeModelSettings(lrm.client, fakeAdapter().applyModelConfig, [20]);
  cleanup.push(() => startup.close());
  await expect(startup.initialize()).rejects.toMatchObject({ code: "model_settings_unavailable" });
  await Bun.sleep(60);
  expect(calls).toBe(2);
});

test("C: an unapplied native configuration fails closed instead of reporting idle", async () => {
  let reject = false;
  const { lrm, models } = fixture(async (config) => reject ?
    { status: "not_applied", revision: config.revision, reason: "non_disruptive_reload_unavailable" } :
    { status: "applied", revision: config.revision });
  await models.initialize();
  reject = true;
  lrm.context = 32768;
  lrm.save("too-small"); models.requestApply();
  await until(() => models.status().state === "failed");
  expect(models.status().error?.code).toBe("model_configuration_not_applied");
  expect(models.accepting).toBe(false);
  await expect(models.enter()).rejects.toMatchObject({ code: "model_settings_unavailable" });
});

test("C: HTTP accepts and queues new work while native readiness is false during a controlled restart", async () => {
  const gate = deferred<void>();
  let restarting = false, prompts = 0, creates = 0;
  const { lrm, models } = fixture(async (config) => {
    if (config.models.length) { restarting = true; await gate.promise; restarting = false; }
    return { status: "applied", revision: config.revision };
  });
  await models.initialize();
  const home = mkdtempSync(join(tmpdir(), "model-settings-restarting-http-"));
  const store = new RuntimeStore(home);
  const agent = fakeAdapter({
    createThread: async () => { creates++; return "native"; },
    prompt: async () => { prompts++; return completed("after restart"); },
    readiness: async () => restarting ?
      { ready: false, reason: { code: "not_ready", message: "Restarting" } } : { ready: true, version: null },
  });
  const execution = new RuntimeExecution(store, agent, "boot", { admission: models });
  cleanup.push(async () => {
    gate.resolve(); await execution.waitForIdle();
    store.close(); rmSync(home, { recursive: true, force: true });
  });
  const handler = runtimeHttp({ store, execution, token: "token", userid: "fixed", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: () => agent.readiness(), modelSettings: models });
  const request = (path: string, method = "GET", data?: object) => handler(new Request(`http://runtime${path}`, {
    method, headers: { authorization: "Bearer token", "content-type": "application/json", "idempotency-key": "queued-restart" },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }));
  lrm.save("new-window"); models.requestApply();
  await until(() => restarting);
  expect(await (await request("/v1/status")).json()).toMatchObject({
    startup: "ready", services: { agent: false }, accepting_turns: true, reason: "model_settings_applying",
  });
  const response = await request("/v1/workspaces/default/turns", "POST", { input: [{ type: "text", text: "queued" }], model: "auto" });
  expect(response.status).toBe(202);
  const turn: unknown = await response.json();
  if (!turn || typeof turn !== "object" || !("id" in turn) || typeof turn.id !== "string") throw new Error("Missing turn id");
  const turnId = turn.id;
  expect(store.getTurn(turnId)?.status).toBe("accepted");
  expect(creates).toBe(0);
  expect(prompts).toBe(0);
  gate.resolve(); await execution.waitForIdle();
  expect(store.getTurn(turnId)?.status).toBe("completed");
  expect(prompts).toBe(1);
});

test("C: a save during native reconfiguration remains fenced until its newer windows are applied", async () => {
  const gate = deferred<void>();
  let configuring = false, entered = false;
  const { lrm, models, configs } = fixture(async (config) => {
    if (config.models.length && !configuring) { configuring = true; await gate.promise; }
    return { status: "applied", revision: config.revision };
  });
  cleanup.push(() => { gate.resolve(); });
  await models.initialize();
  lrm.context = 65536; lrm.save("first"); models.requestApply();
  await until(() => configuring);
  const waiting = models.enter().then((leave) => { entered = true; leave(); });
  lrm.context = 32768; lrm.save("latest"); models.requestApply();
  expect(entered).toBe(false);
  gate.resolve(); await waiting;
  expect(configs.map((config) => config.models.map((model) => model.context)))
    .toEqual([[], [65536, 65536, 65536], [32768, 32768, 32768]]);
  expect(lrm.effective.local?.model_id).toBe("latest");
  expect(models.status()).toMatchObject({ state: "idle", effective_revision: 2 });
});

test("C: Runtime restart restores state from LRM rather than a Runtime-side settings copy", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  await models.close();
  lrm.save("saved-while-runtime-stopped");
  const restarted = new RuntimeModelSettings(lrm.client, fakeAdapter().applyModelConfig);
  cleanup.push(() => restarted.close());
  await restarted.initialize();
  expect(restarted.status()).toMatchObject({ state: "idle", saved_revision: 1, effective_revision: 1 });
  expect(lrm.effective.local?.model_id).toBe("saved-while-runtime-stopped");
});

test("C: shutdown aborts an in-flight apply and releases queued work with an explicit error", async () => {
  const { lrm, models } = fixture();
  await models.initialize();
  const gate = deferred<void>();
  cleanup.push(() => { gate.resolve(); });
  lrm.beforeApply = () => gate.promise;
  lrm.save("pending"); models.requestApply();
  await until(() => lrm.applyCalls === 1);
  const waiting = models.enter().then(() => null, (error: unknown) => error);
  await models.close();
  expect(await waiting).toMatchObject({ code: "model_settings_unavailable" });
  expect(models.status().state).toBe("stopped");
});

test("a turn's reasoning effort is checked against the alias's available efforts, then reaches the Adapter", async () => {
  const { lrm, models, configs } = fixture();
  lrm.efforts = ["model_default", "low", "high"];
  lrm.save("q");
  const home = mkdtempSync(join(tmpdir(), "model-settings-effort-"));
  const store = new RuntimeStore(home);
  const prompts: TurnInput[] = [];
  const execution = new RuntimeExecution(store, fakeAdapter({
    prompt: async (_handle, input) => { prompts.push(input); return completed("ok"); },
  }), "boot", { admission: models });
  cleanup.push(async () => { await execution.waitForIdle(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const handler = runtimeHttp({ store, execution, token: "test-token", userid: "fixed", bootId: "boot",
    adapterInitialized: () => true, agentReadiness: async () => ({ ready: true, version: null }), modelSettings: models });
  const submit = (key: string, body: Record<string, unknown>) => handler(new Request("http://runtime/v1/workspaces/default/turns", {
    method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ input: [{ type: "text", text: "hi" }], ...body }),
  }));
  const detail = async (response: Response) => ((await response.json()) as { detail: string }).detail;
  // Before the first coordination no alias lists efforts yet: the client gets the retryable readiness error.
  const early = await submit("early", { model: "local-model", reasoning_effort: "high" });
  expect(early.status).toBe(503);
  expect(((await early.json()) as { type: string }).type).toBe("urn:superclaw:model_settings_unavailable");
  await models.initialize();
  const auto = await submit("auto", { model: "auto", reasoning_effort: "low" });
  expect(auto.status).toBe(400);
  expect(await detail(auto)).toBe("reasoning_effort cannot be set for auto");
  const unavailable = await submit("medium", { model: "local-model", reasoning_effort: "medium" });
  expect(unavailable.status).toBe(400);
  expect(await detail(unavailable)).toContain("medium");
  expect(store.listThreads(20).items).toHaveLength(0);
  expect((await submit("high", { model: "local-model", reasoning_effort: "high" })).status).toBe(202);
  expect((await submit("none", { model: "local-model" })).status).toBe(202);
  await execution.waitForIdle();
  expect(prompts.map((input) => input.reasoningEffort)).toEqual(["high", undefined]);
  // The same key with only another effort is a different request; without one, an existing key still matches.
  expect((await submit("high", { model: "local-model", reasoning_effort: "low" })).status).toBe(409);
  expect((await submit("high", { model: "local-model", reasoning_effort: "high" })).status).toBe(202);
  expect((await submit("none", { model: "local-model" })).status).toBe(202);
  expect((await submit("none", { model: "local-model", reasoning_effort: "model_default" })).status).toBe(409);
  // A change of available efforts alone reaches Runtime without a new native configuration.
  const before = configs.length;
  lrm.efforts = ["model_default"];
  lrm.savedRevision++; models.requestApply();
  await until(() => models.reasoningEfforts("local-model").length === 1);
  expect(configs.at(-1)).toEqual(configs[before - 1]);
  expect((await submit("high-again", { model: "local-model", reasoning_effort: "high" })).status).toBe(400);
});
