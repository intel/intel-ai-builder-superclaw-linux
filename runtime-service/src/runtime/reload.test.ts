// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeAgentReloadProblemSchema, RuntimeAgentReloadSchema, RuntimeInstanceEventSchema } from "@superclaw/contracts";
import type { AgentAdapter, AgentRef, ApprovalRef, TurnOutcome } from "../adapter/types";
import { AdapterError } from "../adapter/errors";
import { RestartingAdapter } from "../adapter/restarting-adapter";
import { setLogSink } from "../log";
import { RuntimeExecution } from "./execution";
import { runtimeHttp } from "./http";
import { RuntimeModelSettings } from "./model-settings";
import { RuntimeReload } from "./reload";
import { RuntimeStore } from "./store";
import { LrmFixture } from "./testing/lrm-fixture";
import { completed, fakeAdapter, interrupted } from "./testing/fake-adapter";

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
  throw new Error("Reload did not settle");
}
function fixture(overrides: Parameters<typeof fakeAdapter>[0] = {}, models?: RuntimeModelSettings,
  options: { agent?: AgentAdapter; cancellationGraceMs?: number; onFailure?: () => void;
    events?: ConstructorParameters<typeof RuntimeReload>[6] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "runtime-reload-"));
  const store = new RuntimeStore(home);
  let reloads = 0;
  const agent = options.agent ?? fakeAdapter({ reload: async () => { reloads++; }, ...overrides });
  const bootId = crypto.randomUUID();
  const execution = new RuntimeExecution(store, agent, bootId, { admission: models });
  const reload = new RuntimeReload(execution, agent, bootId, models, options.cancellationGraceMs, options.onFailure,
    options.events ?? store.events);
  let initialized = true;
  const handler = runtimeHttp({ store, execution, reload, modelSettings: models, token: "secret", userid: "fixed", bootId,
    adapterInitialized: () => initialized, agentReadiness: () => agent.readiness() });
  const send = (path: string, method = "GET", data?: unknown, authenticated = true) => handler(new Request(`http://runtime${path}`, {
    method, headers: { ...(authenticated ? { authorization: "Bearer secret" } : {}), "content-type": "application/json",
      "idempotency-key": crypto.randomUUID() },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  }));
  cleanup.push(async () => {
    await agent.stop(); await reload.close(); await execution.waitForIdle();
    store.close(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  return { store, execution, reload, send, count: () => reloads, uninitialize: () => { initialized = false; } };
}

test("HTTP defaults omitted mode to when_idle, validates input and protects management routes", async () => {
  const f = fixture();
  expect(await (await f.send("/v1/agent/reload")).json()).toBeNull();
  const requests: ({ mode?: string } | undefined)[] = [undefined, {}, { mode: "when_idle" }, { mode: "immediate" }];
  for (const data of requests) {
    const response = await f.send("/v1/agent/reload", "POST", data);
    expect(response.status).toBe(202);
    const operation = RuntimeAgentReloadSchema.parse(await response.json());
    expect(operation.mode).toBe(data?.mode === "immediate" ? "immediate" : "when_idle");
    await until(() => f.reload.status()?.state === "succeeded");
    expect(f.reload.status()?.finished_at).not.toBeNull();
    expect(f.execution.accepting).toBe(true);
  }
  expect(f.count()).toBe(4);
  for (const data of [{ mode: null }, { mode: "" }, { mode: "later" }, { mode: 1 }, { extra: true }, null, []]) {
    expect((await f.send("/v1/agent/reload", "POST", data)).status).toBe(400);
  }
  expect((await f.send("/v1/agent/reload?mode=immediate", "POST", {})).status).toBe(400);
  expect((await f.send("/v1/agent/reload", "POST", {}, false)).status).toBe(401);
  expect((await f.send("/v1/agent/reload", "GET", undefined, false)).status).toBe(401);
  f.uninitialize();
  expect((await f.send("/v1/agent/reload", "POST", {})).status).toBe(503);
});

test("idle mode fences registration synchronously, drains all accepted turns and coalesces only matching requests", async () => {
  const first = deferred<TurnOutcome>(), second = deferred<TurnOutcome>();
  const f = fixture({ prompt: async (_handle, input) => input.text === "one" ? first.promise : second.promise });
  cleanup.push(() => { first.resolve(completed("one")); second.resolve(completed("two")); });
  const one = f.execution.submit("one", undefined, "auto", "one");
  const two = f.execution.submit("two", undefined, "auto", "two");
  // Both turns are still queued when reload fences submissions.
  const operation = f.reload.request({});
  expect(() => f.execution.submit("new", undefined, "auto", "new")).toThrow("Agent reload");
  expect(f.reload.request({ mode: "when_idle" }).id).toBe(operation.id);
  const status = await (await f.send("/v1/status")).json();
  expect(status).toMatchObject({ accepting_turns: false, reason: "agent_reloading", agent_reload: { id: operation.id } });
  const rejected = await f.send("/v1/workspaces/default/turns", "POST", { input: [{ type: "text", text: "new" }], model: "auto" });
  expect(rejected.status).toBe(503);
  expect(RuntimeAgentReloadProblemSchema.parse(await rejected.json()).type).toBe("urn:superclaw:agent_reloading");
  first.resolve(completed("one"));
  await until(() => f.store.getTurn(one.id)?.status === "completed");
  expect(f.count()).toBe(0);
  expect(f.reload.status()?.state).toBe("waiting");
  second.resolve(completed("two"));
  await until(() => f.reload.status()?.state === "succeeded");
  expect(f.store.getTurn(two.id)?.status).toBe("completed");
  expect(f.count()).toBe(1);
  expect(f.execution.submit("after", undefined, "auto", "after").status).toBe("accepted");
});

test("an immediate request upgrades a waiting idle reload behind a turn that never ends", async () => {
  // The turn ignores cancellation, like an agent that stopped answering, so only the process replacement ends it.
  const started = deferred<void>(), stopped = deferred<TurnOutcome>();
  const f = fixture({
    prompt: async () => { started.resolve(); return stopped.promise; },
    reload: async () => { stopped.resolve(interrupted()); },
  }, undefined, { cancellationGraceMs: 20 });
  cleanup.push(() => stopped.resolve(interrupted()));
  const turn = f.execution.submit("hung", undefined, "auto", "hung");
  await started.promise;
  const operation = f.reload.request({});
  await Bun.sleep(30);
  expect(f.reload.status()).toMatchObject({ id: operation.id, mode: "when_idle", state: "waiting" });
  const upgraded = await f.send("/v1/agent/reload", "POST", { mode: "immediate" });
  expect(upgraded.status).toBe(202);
  expect(RuntimeAgentReloadSchema.parse(await upgraded.json())).toMatchObject({ id: operation.id, mode: "immediate", state: "waiting" });
  await until(() => f.reload.status()?.state === "succeeded");
  expect(f.store.getTurn(turn.id)?.status).toBe("cancelled");
  expect(f.count()).toBe(0);
  expect(f.execution.accepting).toBe(true);
});

test("an upgrade is one way: an idle request does not downgrade an immediate reload that is still waiting", async () => {
  const cancelling = deferred<void>(), settled = deferred<void>();
  const started = deferred<void>();
  const f = fixture({
    prompt: async (_handle, _input, _sink, signal) => {
      started.resolve();
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => { cancelling.resolve(); resolve(); }, { once: true }));
      await settled.promise;
      return interrupted();
    },
  });
  cleanup.push(() => settled.resolve());
  f.execution.submit("busy", undefined, "auto", "busy");
  await started.promise;
  const operation = f.reload.request({ mode: "immediate" });
  await cancelling.promise;
  const downgrade = await f.send("/v1/agent/reload", "POST", {});
  expect(downgrade.status).toBe(409);
  expect(RuntimeAgentReloadProblemSchema.parse(await downgrade.json()).type).toBe("urn:superclaw:reload_busy");
  expect(f.reload.request({ mode: "immediate" }).id).toBe(operation.id);
  settled.resolve();
  await until(() => f.reload.status()?.state === "succeeded");
  expect(f.reload.status()?.mode).toBe("immediate");
});

test("a failed event append is logged and does not change the reload", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  try {
    const f = fixture({}, undefined, { events: { append: () => { throw new Error("disk full"); } } });
    const operation = f.reload.request({});
    await until(() => f.reload.status()?.state === "succeeded");
    expect(f.reload.status()?.id).toBe(operation.id);
    expect(f.count()).toBe(1);
    expect(f.execution.accepting).toBe(true);
    // One warning per change: created, reloading, succeeded.
    expect(lines.filter((line) => line.includes("agent.reload_event_failed"))).toHaveLength(3);
  } finally { setLogSink(previous); }
});

test("each state and mode change is an instance event that matches GET /v1/agent/reload", async () => {
  const finish = deferred<TurnOutcome>();
  const f = fixture({ prompt: async () => finish.promise, reload: async () => { finish.resolve(interrupted()); } },
    undefined, { cancellationGraceMs: 20 });
  cleanup.push(() => finish.resolve(interrupted()));
  const turn = f.execution.submit("busy", undefined, "auto", "busy");
  await until(() => f.store.getTurn(turn.id)?.status === "running");
  const head = f.store.events.head();
  const operation = f.reload.request({});
  f.reload.request({ mode: "immediate" });
  await until(() => f.reload.status()?.state === "succeeded");
  const events = f.store.events.read(head).filter((event) => event.type === "agent.reload.updated");
  expect(events.map((event) => [event.data.mode, event.data.state])).toEqual([
    ["when_idle", "waiting"], ["immediate", "waiting"], ["immediate", "reloading"], ["immediate", "succeeded"]]);
  for (const event of events) {
    expect(RuntimeInstanceEventSchema.parse(event)).toMatchObject({ workspace_id: null, data: { id: operation.id } });
  }
  expect(events.at(-1)?.data).toEqual(f.reload.status()!);
});

test("requests after native replacement starts are rejected instead of joining a reload that may miss new files", async () => {
  const replacing = deferred<void>(), release = deferred<void>();
  const f = fixture({ reload: async () => { replacing.resolve(); await release.promise; } });
  cleanup.push(() => release.resolve());
  f.reload.request({});
  await replacing.promise;
  const busy = await f.send("/v1/agent/reload", "POST", {});
  expect(busy.status).toBe(409);
  expect(RuntimeAgentReloadProblemSchema.parse(await busy.json()).type).toBe("urn:superclaw:reload_busy");
  release.resolve();
  await until(() => f.reload.status()?.state === "succeeded");
  expect((await f.send("/v1/agent/reload", "POST", {})).status).toBe(202);
});

test("immediate mode cancels active and queued turns and closes approvals with terminal SSE", async () => {
  const approved = deferred<void>();
  const f = fixture({
    prompt: async (_handle, _input, sink, signal) => {
      await sink({ type: "approval.requested", agentRef: "root" as AgentRef, approvalRef: "approval" as ApprovalRef,
        permission: "bash", patterns: ["echo probe"], callRef: null });
      approved.resolve();
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
        if (signal?.aborted) resolve();
      });
      return interrupted();
    },
  });
  const active = f.execution.submit("approval", undefined, "auto", "active");
  await approved.promise;
  const approval = f.execution.pendingApprovals(active.id)[0];
  const queued = f.execution.submit("queued", undefined, "auto", "queued");
  f.reload.request({ mode: "immediate" });
  await until(() => f.reload.status()?.state === "succeeded");
  expect(f.store.getTurn(active.id)?.status).toBe("cancelled");
  expect(f.store.getTurn(queued.id)?.status).toBe("cancelled");
  expect(f.execution.pendingApprovals(active.id)).toEqual([]);
  expect(f.store.getApproval(active.id, approval.id)?.status).not.toBe("pending");
  const events = await f.send(`/v1/workspaces/default/turns/${active.id}/events`);
  expect(await events.text()).toContain('"status":"cancelled"');
  expect(f.count()).toBe(1);
});

test("idle mode includes approvals and permits their replies without admitting new turns", async () => {
  const finished = deferred<TurnOutcome>();
  const f = fixture({
    prompt: async (_handle, _input, sink) => {
      await sink({ type: "approval.requested", agentRef: "root" as AgentRef, approvalRef: "approval" as ApprovalRef,
        permission: "bash", patterns: ["echo probe"], callRef: null });
      return finished.promise;
    },
    replyApproval: async () => { finished.resolve(completed("approved")); },
  });
  cleanup.push(() => finished.resolve(completed("cleanup")));
  const turn = f.execution.submit("approval", undefined, "auto", "approved");
  await until(() => f.execution.pendingApprovals(turn.id).length === 1);
  f.reload.request({});
  await Bun.sleep(10);
  expect(f.count()).toBe(0);
  await f.execution.replyApproval(turn.id, f.execution.pendingApprovals(turn.id)[0].id, "once");
  await until(() => f.reload.status()?.state === "succeeded");
  expect(f.store.getTurn(turn.id)?.status).toBe("completed");
});

test("immediate reload waits for native cancellation cleanup, not just the abort request", async () => {
  const started = deferred<void>(), aborted = deferred<void>(), settled = deferred<void>();
  const f = fixture({ prompt: async (_handle, _input, _sink, signal) => {
    started.resolve();
    await new Promise<void>((resolve) => {
      signal?.addEventListener("abort", () => { aborted.resolve(); resolve(); }, { once: true });
    });
    await settled.promise;
    return interrupted();
  } });
  cleanup.push(() => settled.resolve());
  const turn = f.execution.submit("busy", undefined, "auto", "busy");
  await started.promise;
  f.reload.request({ mode: "immediate" });
  await aborted.promise;
  expect(f.store.getTurn(turn.id)?.status).toBe("running");
  expect(f.reload.status()?.state).toBe("waiting");
  expect(f.count()).toBe(0);
  settled.resolve();
  await until(() => f.reload.status()?.state === "succeeded");
  expect(f.store.getTurn(turn.id)?.status).toBe("cancelled");
  expect(f.count()).toBe(1);
});

test("immediate reload drains a cancelled turn still preparing its native session", async () => {
  const creating = deferred<void>(), created = deferred<string>();
  let prompts = 0;
  const f = fixture({
    createThread: async () => { creating.resolve(); return created.promise; },
    prompt: async () => { prompts++; return completed("unexpected"); },
  });
  cleanup.push(() => created.resolve("prepared"));
  const turn = f.execution.submit("preparing", undefined, "auto", "preparing");
  await creating.promise;
  f.reload.request({ mode: "immediate" });
  await until(() => f.store.getTurn(turn.id)?.status === "cancelled");
  expect(f.count()).toBe(0);
  created.resolve("prepared");
  await until(() => f.reload.status()?.state === "succeeded");
  expect(prompts).toBe(0);
  expect(f.store.getThread(turn.threadId)?.handle).toBe("prepared");
});

test("failed native cancellation escalates to process replacement, settles SSE and serializes pending model validation", async () => {
  const lrm = new LrmFixture(), stopped = deferred<TurnOutcome>();
  const order: string[] = [];
  let generations = 0, cancellationFailures = 0;
  const agent = new RestartingAdapter(() => {
    const index = generations++;
    const native = fakeAdapter({
      start: async () => { order.push(`start:${index}`); return { ready: true, version: null }; },
      applyModelConfig: async (config) => { order.push(`apply:${index}`); return { status: "applied", revision: config.revision }; },
      prompt: async (handle, _input, sink, signal) => {
        await sink({ type: "approval.requested", agentRef: "root" as AgentRef, approvalRef: "approval" as ApprovalRef,
          permission: "bash", patterns: ["echo probe"], callRef: null });
        signal?.addEventListener("abort", () => {
          void native.cancel(handle).catch((error: unknown) => {
            expect(error).toMatchObject({ code: "transport_failed" }); cancellationFailures++;
          });
        }, { once: true });
        return stopped.promise;
      },
      cancel: async () => { throw new AdapterError("transport_failed"); },
      stop: async () => { order.push(`stop:${index}`); stopped.resolve(interrupted()); },
    });
    return native;
  });
  const models = new RuntimeModelSettings(lrm.client, (config) => agent.applyModelConfig(config));
  cleanup.push(async () => { await models.close(); lrm.close(); });
  await models.initialize();
  await agent.start({ userid: "fixed", home: "/home/agent", workspace: "/workspace" });
  const f = fixture({}, models, { agent, cancellationGraceMs: 20 });
  cleanup.push(() => stopped.resolve(interrupted()));
  const turn = f.execution.submit("busy", undefined, "auto", "busy");
  await until(() => f.execution.pendingApprovals(turn.id).length === 1);
  lrm.save("new-model"); models.requestApply(true);
  expect(models.accepting).toBe(false);
  const before = performance.now();
  f.reload.request({ mode: "immediate" });
  await until(() => f.reload.status()?.state === "succeeded" && models.status().state === "idle");
  expect(performance.now() - before).toBeGreaterThanOrEqual(20);
  expect(performance.now() - before).toBeLessThan(1000);
  expect(cancellationFailures).toBe(1);
  expect(generations).toBe(2);
  expect(order).toEqual(["start:0", "stop:0", "start:1", "apply:1"]);
  expect(f.store.getTurn(turn.id)?.status).toBe("cancelled");
  expect(f.execution.pendingApprovals(turn.id)).toEqual([]);
  expect(await (await f.send(`/v1/workspaces/default/turns/${turn.id}/events`)).text()).toContain('"status":"cancelled"');
  expect(f.execution.accepting).toBe(true);
  expect((await agent.readiness()).ready).toBe(true);
});

test("immediate reload reports failure instead of waiting forever if an adapter cannot settle cancelled work", async () => {
  const started = deferred<void>(), finish = deferred<TurnOutcome>();
  let exits = 0;
  const f = fixture({ prompt: async () => { started.resolve(); return finish.promise; } },
    undefined, { cancellationGraceMs: 10, onFailure: () => { exits++; } });
  cleanup.push(() => finish.resolve(interrupted()));
  const turn = f.execution.submit("unresponsive", undefined, "auto", "unresponsive");
  await started.promise;
  f.reload.request({ mode: "immediate" });
  await until(() => f.reload.status()?.state === "failed");
  await until(() => exits === 1);
  expect(f.reload.status()).toMatchObject({ error: { code: "agent_reload_failed" } });
  expect(f.reload.status()?.finished_at).not.toBeNull();
  expect(exits).toBe(1);
  expect(f.store.getTurn(turn.id)?.status).toBe("running");
  expect(f.execution.accepting).toBe(false);
});

test("immediate reload never launches another process when controlled stop fails", async () => {
  const started = deferred<void>(), finish = deferred<TurnOutcome>();
  let generations = 0, stops = 0;
  const agent = new RestartingAdapter(() => {
    generations++;
    return fakeAdapter({
      prompt: async () => { started.resolve(); return finish.promise; },
      stop: async () => {
        if (++stops === 1) throw new AdapterError("shutdown_failed");
        finish.resolve(interrupted());
      },
    });
  });
  await agent.start({ userid: "fixed", home: "/home/agent", workspace: "/workspace" });
  const f = fixture({}, undefined, { agent, cancellationGraceMs: 10 });
  cleanup.push(() => finish.resolve(interrupted()));
  f.execution.submit("unresponsive", undefined, "auto", "unresponsive");
  await started.promise;
  f.reload.request({ mode: "immediate" });
  await until(() => f.reload.status()?.state === "failed");
  expect(await agent.failure).toMatchObject({ code: "shutdown_failed" });
  expect(generations).toBe(1);
  expect(f.execution.accepting).toBe(false);
});

test("reload and model applies serialize, including updates arriving during native restart", async () => {
  const lrm = new LrmFixture();
  const applying = deferred<void>(), restarting = deferred<void>();
  const order: string[] = [];
  const models = new RuntimeModelSettings(lrm.client, async (config) => {
    order.push(`apply:${config.revision}`);
    await applying.promise;
    return { status: "applied", revision: config.revision };
  });
  applying.resolve(); await models.initialize();
  cleanup.push(async () => { await models.close(); lrm.close(); });
  const f = fixture({ reload: async () => {
    order.push("reload:start"); await restarting.promise; order.push("reload:done");
  } }, models);
  cleanup.push(() => restarting.resolve());
  f.reload.request({});
  await until(() => order.includes("reload:start"));
  const before = order.length;
  lrm.save("new-model"); models.requestApply(true);
  await Bun.sleep(10);
  expect(order).toHaveLength(before);
  expect(models.status().state).toBe("pending");
  restarting.resolve();
  await until(() => models.status().state === "idle" && f.reload.status()?.state === "succeeded");
  expect(order.at(-2)).toBe("reload:done");
  expect(order.at(-1)).toStartWith("apply:");
});

test("reload waits for an already running model apply before replacing the native process", async () => {
  const lrm = new LrmFixture();
  const barrier = deferred<void>();
  const order: string[] = [];
  const models = new RuntimeModelSettings(lrm.client, async (config) => {
    order.push("apply"); return { status: "applied", revision: config.revision };
  });
  await models.initialize();
  cleanup.push(async () => { await models.close(); lrm.close(); });
  const f = fixture({ reload: async () => { order.push("reload"); } }, models);
  cleanup.push(() => barrier.resolve());
  lrm.beforeApply = () => barrier.promise;
  lrm.save("new-model"); models.requestApply();
  await until(() => lrm.applyCalls === 1);
  f.reload.request({});
  await Bun.sleep(10);
  expect(order).toEqual(["apply"]);
  barrier.resolve();
  await until(() => f.reload.status()?.state === "succeeded");
  expect(order).toEqual(["apply", "apply", "reload"]);
});

test("failed replacement stays fenced and exposes a safe failure; unsupported agents reject explicitly", async () => {
  const f = fixture({ reload: async () => { throw new AdapterError("startup_failed"); } });
  f.reload.request({});
  await until(() => f.reload.status()?.state === "failed");
  expect(f.execution.accepting).toBe(false);
  expect(f.reload.status()).toMatchObject({ error: { code: "agent_reload_failed" } });
  expect(RuntimeAgentReloadSchema.safeParse(await (await f.send("/v1/agent/reload")).json()).success).toBe(true);
  expect((await f.send("/v1/agent/reload", "POST", {})).status).toBe(503);
  const unsupported = fixture({ reload: undefined });
  const unavailable = await unsupported.send("/v1/agent/reload", "POST", {});
  expect(unavailable.status).toBe(503);
  expect(RuntimeAgentReloadProblemSchema.parse(await unavailable.json()).type).toBe("urn:superclaw:reload_unavailable");
});

test("shutdown while waiting never launches a new agent or reopens admission", async () => {
  const finish = deferred<TurnOutcome>();
  const f = fixture({ prompt: async () => finish.promise });
  f.execution.submit("busy", undefined, "auto", "busy");
  f.reload.request({});
  const closing = f.reload.close();
  finish.resolve(completed("done"));
  await closing;
  expect(f.count()).toBe(0);
  expect(f.execution.accepting).toBe(false);
  expect(f.reload.status()?.state).toBe("failed");
});
