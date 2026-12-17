// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRuntimeInputs, type RuntimeInputs } from "./runtime-input";
import { requestIdleTimeout, startRuntimeEntry } from "./runtime-entry";
import { ManagedServiceError, exitCodeFor, type ManagedProcess } from "./managed-service";
import { AdapterError } from "../adapter/errors";
import { RUNTIME_EXIT_CODES, RuntimeReadinessSchema, type RuntimeReadiness, type RuntimeStatus } from "@superclaw/contracts";
import { LrmManagement } from "../runtime/lrm";
import { completed, fakeAdapter } from "../runtime/testing/fake-adapter";
import type { AdapterFailure, AgentRef, EventSink, MessageRef, TurnOutcome } from "../adapter/types";
import { setLogContext, setLogSink } from "../log";
import { version } from "../../package.json";

const homes: string[] = [];
// Every entry start sets the boot's log context; later test files compare exact log lines.
afterEach(() => { setLogContext({}); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function inputs(overrides: NodeJS.ProcessEnv = {}): RuntimeInputs {
  const root = mkdtempSync(join(tmpdir(), "runtime-entry-"));
  homes.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  return parseRuntimeInputs({ SUPERCLAW_USERID: "customer-1", SUPERCLAW_CONTAINER_TOKEN: "test-container-token",
    SUPERCLAW_DATA_KEY: "test-data-key", SUPERCLAW_ROUTER_URL: "http://127.0.0.1:9000",
    SUPERCLAW_HOME: root, SUPERCLAW_WORKSPACE: workspace, SUPERCLAW_RUNTIME_HOST: "127.0.0.1",
    SUPERCLAW_RUNTIME_PORT: "0", TZ: "UTC", NODE_ENV: "test", ...overrides });
}

test("mock startup is explicit and needs no token; strict and invalid modes fail closed", () => {
  expect(inputs().authMode).toBe("token");
  expect(inputs({ SUPERCLAW_AUTH_MODE: "mock", SUPERCLAW_CONTAINER_TOKEN: undefined }).containerToken).toBeUndefined();
  for (const mode of ["", "invalid", "MOCK"]) {
    expect(() => inputs({ SUPERCLAW_AUTH_MODE: mode })).toThrow("SUPERCLAW_AUTH_MODE");
  }
  expect(() => inputs({ SUPERCLAW_CONTAINER_TOKEN: undefined })).toThrow("SUPERCLAW_CONTAINER_TOKEN");
});

test("entry wires mock authentication without a token and keeps it out of Adapter inputs", async () => {
  const config = inputs({ SUPERCLAW_AUTH_MODE: "mock", SUPERCLAW_CONTAINER_TOKEN: undefined });
  const entry = await startRuntimeEntry(config, (agentInputs) => {
    expect(agentInputs).not.toHaveProperty("containerToken");
    expect(agentInputs).not.toHaveProperty("authMode");
    return fakeAdapter();
  }, { onServiceExit: () => {} });
  try {
    const base = `http://127.0.0.1:${entry.port}`;
    expect((await fetch(base + "/v1/info")).status).toBe(200);
    expect((await fetch(base + "/v1/status", { headers: { authorization: "Basic temporary-secret" } })).status).toBe(200);
    expect((await fetch(base + "/v1/workspaces/default/turns", { method: "POST", headers: {
      "content-type": "application/json", "idempotency-key": "invalid",
    }, body: "{}" })).status).toBe(400);
  } finally { await entry.stop(); }
});

test.each([undefined, "customer", "", "unexpected"])("entry ignores the legacy prompt selector (%j)", (value) => {
  expect(inputs({ SUPERCLAW_AGENT_IDENTITY: value })).not.toHaveProperty("agentIdentity");
});

test("provisional startup inputs fail closed without creating state", () => {
  const valid = inputs();
  expect(valid.routerUrl).toBe("http://127.0.0.1:9000/");
  for (const [field, value] of [["SUPERCLAW_USERID", ""], ["SUPERCLAW_ROUTER_URL", "file:///etc/passwd"],
    ["SUPERCLAW_RUNTIME_PORT", "70000"], ["SUPERCLAW_HOME", "relative"], ["TZ", ""]]) {
    const env = { SUPERCLAW_USERID: valid.userid, SUPERCLAW_ROUTER_URL: valid.routerUrl,
      SUPERCLAW_RUNTIME_PORT: String(valid.port), SUPERCLAW_HOME: valid.home, TZ: valid.timezone,
      SUPERCLAW_CONTAINER_TOKEN: valid.containerToken, SUPERCLAW_DATA_KEY: valid.dataKey,
      SUPERCLAW_WORKSPACE: valid.workspace, NODE_ENV: "test", [field]: value };
    expect(() => parseRuntimeInputs(env)).toThrow(field);
  }
});

test("entry wires authenticated LRM management without sending the service token upstream", async () => {
  const config = inputs();
  let calls = 0;
  const lrm = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    expect(req.headers.has("authorization")).toBe(false);
    const path = new URL(req.url).pathname;
    if (path === "/llm-router/v1/model-info") return Response.json({
      contract_version: 1, saved_revision: 0, effective_revision: 0, pending: false,
      aliases: ["auto", "local-model", "cloud-model"].map((alias) => ({
        alias, status: "model_not_configured", model: null, window: null, vision: null, reasoning_effort: null, reasoning_efforts: null,
      })),
    });

    calls++;
    expect(path).toBe("/llm-router/v1/cloud/providers");
    return Response.json({ providers: [] });
  } });
  let entry: Awaited<ReturnType<typeof startRuntimeEntry>> | undefined;
  try {
    entry = await startRuntimeEntry(config, () => fakeAdapter(), { onServiceExit: () => {},
      lrm: new LrmManagement(`http://127.0.0.1:${lrm.port}`) });
    const url = `http://127.0.0.1:${entry.port}/v1/lrm/cloud/providers`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { authorization: `Bearer ${config.containerToken}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ providers: [] });
    expect(calls).toBe(1);
  } finally { await entry?.stop(); lrm.stop(true); }
});

test("entry uses the same boot ID for structured logs and the public Runtime info", async () => {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  let entry: Awaited<ReturnType<typeof startRuntimeEntry>> | undefined;
  try {
    entry = await startRuntimeEntry(inputs(), () => fakeAdapter(), { onServiceExit: () => {} });
    const response = await fetch(`http://127.0.0.1:${entry.port}/v1/info`, {
      headers: { authorization: "Bearer test-container-token" },
    });
    expect(response.status).toBe(200);
    const info: unknown = await response.json();
    if (!info || typeof info !== "object" || !("boot_id" in info) || typeof info.boot_id !== "string") {
      throw new Error("Missing Runtime boot ID");
    }
    expect(lines.some((line) => line.includes("runtime.listening") &&
      line.includes(`boot_id=${info.boot_id}`))).toBe(true);
    expect(lines.some((line) => line.includes("agent.started") &&
      line.includes(`boot_id=${info.boot_id}`))).toBe(true);
    expect(info).toMatchObject({ version: `${version}+source.unbuilt`, contract: "provisional" });
    expect(info).toHaveProperty("agent_version", (await Bun.file(new URL("../../../agent-assets/opencode-source.json", import.meta.url)).json()).commit);
    expect(info).toHaveProperty("agent_build", (await Bun.file(new URL("../../../agent-assets/PIN", import.meta.url)).text()).trim());
    expect(info).toHaveProperty("pro_version", (await Bun.file(new URL("../../../agent-assets/agent-config/pro/package.json", import.meta.url)).json()).version);
  } finally {
    await entry?.stop();
    setLogSink(previous);
    setLogContext({});
  }
});

test("a failed reload exits with the managed-service code rather than leaving admission fenced", async () => {
  const exits: number[] = [];
  const entry = await startRuntimeEntry(inputs(), () => fakeAdapter({ reload: async () => { throw new AdapterError("startup_failed"); } }),
    { onServiceExit: (code) => exits.push(code) });
  const send = (method: string, path: string, body?: string) => fetch(`http://127.0.0.1:${entry.port}${path}`,
    { method, headers: { authorization: "Bearer test-container-token", "content-type": "application/json" }, body });
  try {
    expect((await send("POST", "/v1/agent/reload", "{}")).status).toBe(202);
    for (let i = 0; i < 50 && !exits.length; i++) await Bun.sleep(5);
    expect(exits).toEqual([RUNTIME_EXIT_CODES.serviceExited]);
    expect(await (await send("GET", "/v1/agent/reload")).json()).toMatchObject({ state: "failed",
      error: { code: "agent_reload_failed" } });
  } finally { await entry.stop(); }
});

test("SSE and files never time out; LRM management and thread deletion outlast Bun's 10 s default", () => {
  expect(requestIdleTimeout("GET", "/v1/workspaces/default/turns/turn-id/events")).toBe(0);
  expect(requestIdleTimeout("PUT", "/v1/workspaces/default/files/content")).toBe(0);
  expect(requestIdleTimeout("PUT", "/v1/workspaces/default/extensions/skills/report")).toBe(0);
  expect(requestIdleTimeout("PATCH", "/v1/lrm/model-settings")).toBeGreaterThan(120);
  expect(requestIdleTimeout("DELETE", "/v1/workspaces/default/threads/thread-id")).toBeGreaterThan(120);
  expect(requestIdleTimeout("GET", "/v1/workspaces/default/threads/thread-id")).toBeUndefined();
  expect(requestIdleTimeout("GET", "/v1/turns/turn-id/events")).toBeUndefined();
  expect(requestIdleTimeout("GET", "/v1/workspaces/other/turns/turn-id/events")).toBeUndefined();
  expect(requestIdleTimeout("GET", "/v1/workspaces/default/turns/turn-id/result")).toBeUndefined();
});

test("an LRM management answer slower than Bun's default idle timeout reaches the caller", async () => {
  const lrm = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    if (new URL(req.url).pathname === "/llm-router/v1/model-info") return Response.json({
      contract_version: 1, saved_revision: 0, effective_revision: 0, pending: false,
      aliases: ["auto", "local-model", "cloud-model"].map((alias) => ({ alias, status: "model_not_configured", model: null, window: null, vision: null, reasoning_effort: null, reasoning_efforts: null })),
    });
    // Bun checks idle sockets in coarse steps: its 10 s default closes a silent request after about 12 s.
    await Bun.sleep(14_000);
    return Response.json({ providers: [] });
  } });
  let entry: Awaited<ReturnType<typeof startRuntimeEntry>> | undefined;
  try {
    entry = await startRuntimeEntry(inputs(), () => fakeAdapter(), { onServiceExit: () => {},
      lrm: new LrmManagement(`http://127.0.0.1:${lrm.port}`) });
    const response = await fetch(`http://127.0.0.1:${entry.port}/v1/lrm/cloud/providers`,
      { headers: { authorization: "Bearer test-container-token" } });
    expect(response.status).toBe(200);
  } finally { await entry?.stop(); lrm.stop(true); }
}, 25_000);

test("real HTTP uploads distinguish Runtime's size rejection from Bun's transport rejection", async () => {
  const config = inputs();
  writeFileSync(join(config.workspace, "existing"), "previous");
  const entry = await startRuntimeEntry(config, () => fakeAdapter(), { onServiceExit: () => {} });
  try {
    for (const mib of [100, 128]) {
      // Send only headers: rejection must happen before receiving a large body.
      const response = await new Promise<string>((resolve, reject) => {
        let received = "";
        const socket = connect(entry.port, "127.0.0.1", () => socket.write(
          "PUT /v1/workspaces/default/files/content?path=existing HTTP/1.1\r\n" +
          `Host: localhost\r\nAuthorization: Bearer ${config.containerToken}\r\n` +
          `Content-Length: ${mib * 1024 * 1024 + 1}\r\nConnection: close\r\n\r\n`));
        socket.setTimeout(3000, () => socket.destroy(new Error("Upload rejection timed out")));
        socket.on("data", (data) => { received += data.toString(); });
        socket.on("error", reject);
        socket.on("end", () => { socket.destroy(); resolve(received); });
      });
      expect(response).toMatch(/^HTTP\/1\.1 413 /);
      if (mib === 100) expect(response).toContain("urn:superclaw:payload_too_large");
      else expect(response.split("\r\n\r\n")[1]).toBe("");
      expect(readFileSync(join(config.workspace, "existing"), "utf8")).toBe("previous");
      expect(readdirSync(config.workspace)).toEqual(["existing"]);
    }
  } finally { await entry.stop(); }
});

test("disconnected HTTP uploads never publish incomplete files", async () => {
  const config = inputs();
  const target = join(config.workspace, "existing");
  writeFileSync(target, "previous");
  const entry = await startRuntimeEntry(config, () => fakeAdapter(), { onServiceExit: () => {} });
  try {
    for (const framing of ["Content-Length: 64\r\n", "Transfer-Encoding: chunked\r\n"]) {
      await new Promise<void>((resolve, reject) => {
        const socket = connect(entry.port, "127.0.0.1", () => socket.write(
          "PUT /v1/workspaces/default/files/content?path=existing HTTP/1.1\r\n" +
          `Host: localhost\r\nAuthorization: Bearer ${config.containerToken}\r\n` +
          framing + "Connection: close\r\n\r\n" +
          (framing.startsWith("Content-Length") ? "partial" : "7\r\npartial\r\n"),
          () => { socket.destroy(); resolve(); }));
        socket.on("error", reject);
      });
      await Bun.sleep(100);
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readdirSync(config.workspace)).toEqual(["existing"]);
    }
  } finally { await entry.stop(); }
});

test("workspace turn SSE stays connected through Bun's default idle timeout", async () => {
  const config = inputs();
  let emit!: EventSink;
  let finish!: (result: TurnOutcome) => void;
  const pending = new Promise<TurnOutcome>((resolve) => { finish = resolve; });
  const agent = fakeAdapter({ prompt: async (_handle, _input, sink) => { emit = sink; return pending; } });
  const entry = await startRuntimeEntry(config, () => agent, { onServiceExit: () => {} });
  const base = `http://127.0.0.1:${entry.port}`;
  const headers = { authorization: `Bearer ${config.containerToken}` };
  try {
    const accepted = await fetch(base + "/v1/workspaces/default/turns", { method: "POST", headers: {
      ...headers, "content-type": "application/json", "idempotency-key": "idle-sse",
    }, body: JSON.stringify({ input: [{ type: "text", text: "wait" }], model: "auto" }) });
    expect(accepted.status).toBe(202);
    const turn = await accepted.json() as { id: string };
    for (let i = 0; i < 50 && !emit; i++) await Bun.sleep(5);
    expect(emit).toBeDefined();
    await emit({ type: "assistant.text.delta", text: "started", agentRef: "root" as AgentRef,
      messageRef: "message" as MessageRef, partRef: "part" });
    const stream = await fetch(base + `/v1/workspaces/default/turns/${turn.id}/events`, { headers });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: message.delta");
    await Bun.sleep(11_000);
    finish(completed("done"));
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: turn.finished");
    await reader.cancel().catch(() => {});
  } finally { finish(completed("done")); await entry.stop(); }
}, 20_000);

test("entry listens before agent start; status gates turns; result survives restart", async () => {
  const config = inputs();
  let finishStart!: () => void;
  const startGate = new Promise<void>((resolve) => { finishStart = resolve; });
  let stopCount = 0;
  let nativeResponding = false;
  let nativeReason: "not_ready" | "startup_failed" = "not_ready";
  let probes = 0;
  let release!: () => void;
  const failure = new Promise<AdapterFailure>((resolve) => { release = () => resolve({ code: "process_exited", message: "Agent exited" }); });
  const agent = fakeAdapter({
    start: async (context) => { expect(context).toEqual({ userid: config.userid, home: config.home, workspace: config.workspace, schedules: expect.any(Function), memory: expect.any(Function) });
      await startGate; return { ready: true, version: null }; },
    readiness: async () => { probes++; return nativeResponding ? { ready: true, version: null } :
      { ready: false, reason: { code: nativeReason, message: "Agent not ready" } }; },
    failure, stop: async () => { stopCount++; nativeResponding = false; },
    createThread: async () => "persistent-agent-handle",
    prompt: async () => completed("hello"),
  });
  let crash: number | undefined;
  let port = 0;
  const starting = startRuntimeEntry(config, () => agent, {
    onServiceExit: (code) => { crash = code; }, onListening: (listening) => { port = listening; },
  });
  const base = `http://127.0.0.1:${port}`;
  const bearer = { authorization: `Bearer ${config.containerToken}` };
  expect((await fetch(base + "/v1/readiness")).status).toBe(401);
  const startingResponse = await fetch(base + "/v1/readiness", { headers: bearer });
  expect(startingResponse.status).toBe(503);
  expect(startingResponse.headers.get("content-type")).toContain("application/json");
  const starting_ = RuntimeReadinessSchema.parse(await startingResponse.json());
  expect(starting_.ready).toBe(false);
  expect(starting_.stages.map((stage) => [stage.stage, stage.outcome])).toEqual([["agent", "pending"]]);
  // Until startup finishes, business routes other than readiness/status/info are not served.
  expect((await fetch(base + "/v1/workspaces/default/threads", { headers: bearer })).status).toBe(503);
  expect((await fetch(base + "/v1/info", { headers: bearer })).status).toBe(200);
  const before = await fetch(base + "/v1/status", { headers: bearer });
  expect(await before.json()).toEqual({ services: { lrm: null, agent: false }, boot_id: starting_.boot_id,
    startup: "starting", accepting_turns: false, reason: "starting", agent_reload: null, model_settings: null });
  expect(probes).toBe(0);
  expect((await fetch(base + "/v1/workspaces/default/turns", { method: "POST", headers: {
    authorization: `Bearer ${config.containerToken}`, "content-type": "application/json", "idempotency-key": "before-start",
  }, body: JSON.stringify({ input: [{ type: "text", text: "hello" }], model: "auto" }) })).status).toBe(503);
  expect(probes).toBe(0);
  finishStart();
  const entry = await starting;
  const send = (path: string, init: RequestInit = {}) => fetch(base + path, {
    ...init, headers: { authorization: `Bearer ${config.containerToken}`, ...init.headers },
  });
  try {
    expect(entry.port).toBe(port);
    expect((await send("/v1/status")).status).toBe(200);
    expect(await (await send("/v1/status")).json()).toEqual({ services: { lrm: null, agent: false }, boot_id: starting_.boot_id,
      startup: "ready", accepting_turns: false, reason: "agent_unavailable", agent_reload: null, model_settings: null });
    const headers = { "content-type": "application/json", "idempotency-key": "once" };
    const body = JSON.stringify({ input: [{ type: "text", text: "hello" }], model: "auto" });
    expect((await send("/v1/workspaces/default/turns", { method: "POST", headers, body })).status).toBe(503);
    expect(probes).toBeGreaterThan(0);
    nativeReason = "startup_failed";
    expect(await (await send("/v1/status")).json()).toEqual({ services: { lrm: null, agent: false }, boot_id: starting_.boot_id,
      startup: "ready", accepting_turns: false, reason: "agent_unavailable", agent_reload: null, model_settings: null });
    nativeResponding = true;
    expect(await (await send("/v1/status")).json()).toEqual({ services: { lrm: null, agent: true }, boot_id: starting_.boot_id,
      startup: "ready", accepting_turns: true, reason: null, agent_reload: null, model_settings: null });
    expect((await fetch(base + "/v1/status")).status).toBe(401);
    const accepted = await send("/v1/workspaces/default/turns", { method: "POST", headers, body });
    expect(accepted.status).toBe(202);
    const turn = await accepted.json() as { id: string };
    let result = await send(`/v1/workspaces/default/turns/${turn.id}/result`);
    for (let i = 0; i < 50 && result.status !== 200; i++) { await Bun.sleep(5); result = await send(`/v1/workspaces/default/turns/${turn.id}/result`); }
    expect((await result.json() as { text: string }).text).toBe("hello");
    await entry.stop();
    await entry.stop();
    expect(stopCount).toBe(1);
    release();
    await Bun.sleep(0);
    expect(crash).toBeUndefined();
    const restarted = await startRuntimeEntry(config, () => ({ ...agent, start: async () => {
      nativeResponding = true; return { ready: true, version: null }; } }), { onServiceExit: () => {} });
    try {
      const persisted = await fetch(`http://127.0.0.1:${restarted.port}/v1/workspaces/default/turns/${turn.id}/result`,
        { headers: { authorization: `Bearer ${config.containerToken}` } });
      expect((await persisted.json() as { text: string }).text).toBe("hello");
    } finally { await restarted.stop(); }
  } finally { await entry.stop(); }
});

test("a startup failure stops the Adapter, reports the failed stage over readiness, then closes the listener", async () => {
  const config = inputs();
  let stopped = 0;
  let listeningPort = 0;
  const stop = new AbortController();
  const failed = fakeAdapter({ start: async () => { throw new AdapterError("process_exited"); },
    stop: async () => { stopped++; } });
  const starting = startRuntimeEntry(config, (args) => {
    expect("containerToken" in args).toBe(false);
    expect(args.userid).toBe(config.userid);
    return failed;
  }, { onServiceExit: () => {}, onListening: (port) => { listeningPort = port; }, signal: stop.signal, failureHoldMs: 60_000 })
    .catch((error: unknown) => error);
  const bearer = { authorization: `Bearer ${config.containerToken}` };
  const readiness = async () => {
    const response = await fetch(`http://127.0.0.1:${listeningPort}/v1/readiness`, { headers: bearer });
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/json");
    return response.json() as Promise<RuntimeReadiness>;
  };
  let report = await readiness();
  for (let i = 0; i < 50 && report.stages[0]?.outcome !== "failed"; i++) { await Bun.sleep(5); report = await readiness(); }
  // The caller can tell "failed" from "still starting", and the Adapter is already stopped.
  expect(report.ready).toBe(false);
  expect(report.stages).toEqual([expect.objectContaining({ stage: "agent", outcome: "failed", reason: "agent_exited" })]);
  expect(await (await fetch(`http://127.0.0.1:${listeningPort}/v1/status`, { headers: bearer })).json())
    .toMatchObject({ startup: "failed", reason: "startup_failed", accepting_turns: false, boot_id: report.boot_id });
  expect(stopped).toBe(1);
  expect((await fetch(`http://127.0.0.1:${listeningPort}/v1/workspaces/default/threads`, { headers: bearer })).status).toBe(503);
  // A stop signal ends the window; the entry then fails with the startup error and stops listening.
  stop.abort();
  const failure = await starting;
  expect(exitCodeFor(failure)).toBe(3);
  expect(await fetch(`http://127.0.0.1:${listeningPort}/v1/readiness`).catch(() => null)).toBeNull();
});

test("without a stop signal the failed-readiness window ends on its own", async () => {
  let listeningPort = 0;
  const startedAt = performance.now();
  const failure = await startRuntimeEntry(inputs(), () => fakeAdapter({ start: async () => { throw new Error("boom"); } }),
    { onServiceExit: () => {}, onListening: (port) => { listeningPort = port; }, failureHoldMs: 50 }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(45);
  expect(await fetch(`http://127.0.0.1:${listeningPort}/v1/readiness`).catch(() => null)).toBeNull();
});

/** A controllable stand-in for the LRM child; process behaviour is covered by lrm-service.test.ts. */
function fakeLrm() {
  const events: string[] = [];
  let healthy = false;
  let markReady!: () => void;
  let failReady!: (error: Error) => void;
  const readyGate = new Promise<void>((resolve, reject) => { markReady = resolve; failReady = reject; });
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { exit = (code) => { healthy = false; resolve(code); }; });
  const process: ManagedProcess = {
    start: () => { events.push("start"); },
    waitReady: async () => { await readyGate; healthy = true; },
    get ready() { return healthy; },
    exited,
    stop: async () => { events.push("stop"); exit(0); },
  };
  return { process, events, markReady, failReady, exit };
}

test("entry listens before LRM is ready, reports the LRM layer and starts the Adapter after it", async () => {
  const config = inputs();
  const lrm = fakeLrm();
  let agentStarted = false;
  let port = 0;
  const starting = startRuntimeEntry(config, () => fakeAdapter({
    start: async () => { agentStarted = true; return { ready: true, version: null }; },
  }), { onServiceExit: () => {}, onListening: (listening) => { port = listening; }, lrmProcess: lrm.process });
  const status = async () => (await fetch(`http://127.0.0.1:${port}/v1/status`,
    { headers: { authorization: `Bearer ${config.containerToken}` } })).json();
  await Bun.sleep(0);
  expect(lrm.events).toEqual(["start"]);
  const initial = await status() as RuntimeStatus;
  expect(initial).toEqual({ services: { lrm: false, agent: false }, boot_id: initial.boot_id,
    startup: "starting", accepting_turns: false, reason: "starting", agent_reload: null, model_settings: null });
  const readiness = async () => (await fetch(`http://127.0.0.1:${port}/v1/readiness`,
    { headers: { authorization: `Bearer ${config.containerToken}` } })).json() as Promise<RuntimeReadiness>;
  expect((await readiness()).stages.map((stage) => [stage.stage, stage.outcome])).toEqual([["lrm", "pending"], ["agent", "pending"]]);
  expect(agentStarted).toBe(false);
  lrm.markReady();
  const entry = await starting;
  try {
    expect(agentStarted).toBe(true);
    expect(await status()).toEqual({ services: { lrm: true, agent: true }, boot_id: initial.boot_id,
      startup: "ready", accepting_turns: true, reason: null, agent_reload: null, model_settings: null });
    const ready = await readiness();
    expect(ready.ready).toBe(true);
    expect(ready.stages.map((stage) => stage.stage)).toEqual(["lrm", "agent"]);
  } finally { await entry.stop(); }
  expect(lrm.events).toEqual(["start", "stop"]);
});

test("an LRM exit after startup stops the entry with the service-exit code", async () => {
  const lrm = fakeLrm();
  const failures: number[] = [];
  lrm.markReady();
  const entry = await startRuntimeEntry(inputs(), () => fakeAdapter(), {
    onServiceExit: (code) => { failures.push(code); }, lrmProcess: lrm.process });
  try {
    lrm.exit(9);
    await Bun.sleep(0);
    expect(failures).toEqual([3]);
  } finally { await entry.stop(); }
  expect(failures).toEqual([3]);
});

test("an LRM exit after health but before agent.started fails startup on the lrm stage", async () => {
  const config = inputs();
  const lrm = fakeLrm();
  const failures: number[] = [];
  let port = 0;
  let agentStarting!: () => void;
  const starting = new Promise<void>((resolve) => { agentStarting = resolve; });
  const stop = new AbortController();
  lrm.markReady();
  const entry = startRuntimeEntry(config, () => fakeAdapter({
    start: async () => {
      agentStarting();
      return await new Promise<never>(() => {});
    },
  }), { onServiceExit: (code) => { failures.push(code); }, onListening: (listening) => { port = listening; }, lrmProcess: lrm.process,
    signal: stop.signal, failureHoldMs: 60_000 }).catch((error: unknown) => error);
  await starting;
  lrm.exit(9);
  const readiness = async () => await (await fetch(`http://127.0.0.1:${port}/v1/readiness`,
    { headers: { authorization: `Bearer ${config.containerToken}` } })).json() as RuntimeReadiness;
  let report = await readiness();
  for (let i = 0; i < 50 && report.stages[0]?.outcome !== "failed"; i++) { await Bun.sleep(5); report = await readiness(); }
  // The interrupted agent stage is not blamed, and the readiness window is kept.
  expect(report.stages.map((stage) => [stage.stage, stage.outcome])).toEqual([["lrm", "failed"], ["agent", "pending"]]);
  expect(report.stages[0]).toMatchObject({ reason: "lrm_exited" });
  stop.abort();
  const failure = await entry;
  expect(failure).toBeInstanceOf(ManagedServiceError);
  expect(exitCodeFor(failure)).toBe(3);
  // A startup failure is the entry's result, not a service exit after startup.
  expect(failures).toEqual([]);
});

test("a stop signal during startup is not reported as a failed stage", async () => {
  const stop = new AbortController();
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  const failure = await startRuntimeEntry(inputs(), () => fakeAdapter({
    start: async () => { stop.abort(); return await new Promise<never>(() => {}); },
  }), { onServiceExit: () => {}, signal: stop.signal, failureHoldMs: 60_000 }).catch((error: unknown) => error)
    .finally(() => { setLogSink(previous); });
  expect(failure).toBeInstanceOf(Error);
  expect(lines.some((line) => line.includes("runtime.startup_stages"))).toBe(false);
});

test("LRM and Adapter startup failures map to service-exit and timeout codes and stop LRM", async () => {
  const timedOut = fakeLrm();
  timedOut.failReady(new ManagedServiceError("lrm", "timeout"));
  let agentCreated = false;
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  const failure = await startRuntimeEntry(inputs(), () => { agentCreated = true; return fakeAdapter({
    start: async () => { throw new Error("must not start before LRM"); } }); },
  { onServiceExit: () => {}, lrmProcess: timedOut.process, failureHoldMs: 0 }).catch((error: unknown) => error)
    .finally(() => { setLogSink(previous); });
  // The failed stage is also logged with its safe code, for callers that missed the readiness window.
  const stagesLine = lines.find((line) => line.includes("runtime.startup_stages"));
  expect(stagesLine).toContain("failed_stage=lrm");
  expect(stagesLine).toContain("reason=lrm_timeout");
  expect(stagesLine).toContain(`stages="lrm:failed,agent:pending"`);
  expect(failure).toBeInstanceOf(ManagedServiceError);
  expect(exitCodeFor(failure)).toBe(4);
  expect(agentCreated).toBe(true);
  expect(timedOut.events).toEqual(["start", "stop"]);

  for (const [code, expected] of [["startup_timeout", 4], ["process_exited", 3], ["startup_failed", 1]] as const) {
    const lrm = fakeLrm();
    lrm.markReady();
    const error = await startRuntimeEntry(inputs(), () => fakeAdapter({ start: async () => { throw new AdapterError(code); } }),
      { onServiceExit: () => {}, lrmProcess: lrm.process, failureHoldMs: 0 }).catch((caught: unknown) => caught);
    expect(exitCodeFor(error)).toBe(expected);
    expect(lrm.events).toEqual(["start", "stop"]);
  }
  // Four entry startup/cleanup cycles can outlast Bun's default 5 s on shared CI runners.
}, 20_000);

test("unexpected native failure is reported even with no native exit code", async () => {
  const config = inputs();
  let release!: () => void;
  const failure = new Promise<AdapterFailure>((resolve) => { release = () => resolve({ code: "process_exited", message: "Agent exited" }); });
  const failures: number[] = [];
  const entry = await startRuntimeEntry(config, () => fakeAdapter({ failure }), {
    onServiceExit: (code) => { failures.push(code); },
  });
  try {
    release();
    await Bun.sleep(0);
    expect(failures).toEqual([3]);
  } finally { await entry.stop(); }
});

test.skipIf(process.platform !== "linux")("process runner handles SIGTERM and leaves persistent Runtime state", async () => {
  const config = inputs();
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port;
  reservation.stop(true);
  const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures/runtime-entry.ts")], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, SUPERCLAW_USERID: config.userid,
      SUPERCLAW_CONTAINER_TOKEN: config.containerToken, SUPERCLAW_DATA_KEY: config.dataKey,
      SUPERCLAW_ROUTER_URL: config.routerUrl, SUPERCLAW_HOME: config.home,
      SUPERCLAW_WORKSPACE: config.workspace, SUPERCLAW_RUNTIME_HOST: config.host,
      SUPERCLAW_RUNTIME_PORT: String(port), TZ: config.timezone },
  });
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  try {
    let ready = false;
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`Runtime fixture exited before readiness: ${await stdout}${await stderr}`);
      }
      const response = await fetch(`http://127.0.0.1:${port}/v1/readiness`,
        { headers: { authorization: `Bearer ${config.containerToken}` }, signal: AbortSignal.timeout(250) })
        .catch(() => undefined);
      if (response?.ok && (await response.json() as RuntimeReadiness).ready) { ready = true; break; }
      await Bun.sleep(20);
    }
    expect(ready).toBe(true);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    await Promise.all([stdout, stderr]);
  }
}, 10_000);

test.skipIf(process.platform !== "linux")("process runner fails on unexpected native exit", async () => {
  const config = inputs();
  const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures/runtime-entry.ts")], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, SUPERCLAW_USERID: config.userid,
      SUPERCLAW_CONTAINER_TOKEN: config.containerToken, SUPERCLAW_DATA_KEY: config.dataKey,
      SUPERCLAW_ROUTER_URL: config.routerUrl, SUPERCLAW_HOME: config.home,
      SUPERCLAW_WORKSPACE: config.workspace, SUPERCLAW_RUNTIME_HOST: config.host,
      SUPERCLAW_RUNTIME_PORT: "0", TZ: config.timezone, NODE_ENV: "test", RUNTIME_FIXTURE_CRASH: "1" },
  });
  try { expect(await proc.exited).toBe(3); }
  finally { proc.kill("SIGKILL"); }
}, 10_000);

test.skipIf(process.platform !== "linux")("a cleanup failure keeps the service-exit code", async () => {
  const config = inputs();
  const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures/runtime-entry.ts")], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, SUPERCLAW_USERID: config.userid,
      SUPERCLAW_CONTAINER_TOKEN: config.containerToken, SUPERCLAW_DATA_KEY: config.dataKey,
      SUPERCLAW_ROUTER_URL: config.routerUrl, SUPERCLAW_HOME: config.home,
      SUPERCLAW_WORKSPACE: config.workspace, SUPERCLAW_RUNTIME_HOST: config.host,
      SUPERCLAW_RUNTIME_PORT: "0", TZ: config.timezone, NODE_ENV: "test", RUNTIME_FIXTURE_CRASH: "1",
      RUNTIME_FIXTURE_STOP_FAILS: "1" },
  });
  try {
    expect(await proc.exited).toBe(3);
    expect(await new Response(proc.stdout).text() + await new Response(proc.stderr).text()).toContain("runtime.cleanup_failed");
  } finally { proc.kill("SIGKILL"); }
}, 10_000);

test.skipIf(process.platform !== "linux")("a cleanup that never settles still exits with the service-exit code", async () => {
  const config = inputs();
  const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures/runtime-entry.ts")], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, SUPERCLAW_USERID: config.userid,
      SUPERCLAW_CONTAINER_TOKEN: config.containerToken, SUPERCLAW_DATA_KEY: config.dataKey,
      SUPERCLAW_ROUTER_URL: config.routerUrl, SUPERCLAW_HOME: config.home,
      SUPERCLAW_WORKSPACE: config.workspace, SUPERCLAW_RUNTIME_HOST: config.host,
      SUPERCLAW_RUNTIME_PORT: "0", TZ: config.timezone, NODE_ENV: "test", RUNTIME_FIXTURE_CRASH: "1",
      RUNTIME_FIXTURE_STOP_HANGS: "1", RUNTIME_FIXTURE_CLEANUP_TIMEOUT_MS: "200" },
  });
  try {
    const start = performance.now();
    expect(await proc.exited).toBe(3);
    // Without the bound the hanging stop() would keep the process alive indefinitely.
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(await new Response(proc.stdout).text() + await new Response(proc.stderr).text()).toContain("runtime.cleanup_timeout");
  } finally { proc.kill("SIGKILL"); }
}, 10_000);

test.skipIf(process.platform !== "linux")("a rejected stop still clears the process tree before exiting with the service-exit code", async () => {
  const config = inputs();
  const pidFile = join(config.home, "orphan.pid");
  const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures/runtime-entry.ts")], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, SUPERCLAW_USERID: config.userid,
      SUPERCLAW_CONTAINER_TOKEN: config.containerToken, SUPERCLAW_DATA_KEY: config.dataKey,
      SUPERCLAW_ROUTER_URL: config.routerUrl, SUPERCLAW_HOME: config.home,
      SUPERCLAW_WORKSPACE: config.workspace, SUPERCLAW_RUNTIME_HOST: config.host,
      SUPERCLAW_RUNTIME_PORT: "0", TZ: config.timezone, NODE_ENV: "test", RUNTIME_FIXTURE_CRASH: "1",
      RUNTIME_FIXTURE_STOP_FAILS: "1", RUNTIME_FIXTURE_ORPHAN_PID_FILE: pidFile },
  });
  let orphan = 0;
  try {
    expect(await proc.exited).toBe(3);
    orphan = Number(await Bun.file(pidFile).text());
    // A zombie awaiting its reaper is already dead.
    const alive = (): boolean => { try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${orphan}/stat`, "utf8")); } catch { return false; } };
    expect(alive()).toBe(false);
  } finally {
    proc.kill("SIGKILL");
    if (orphan) try { process.kill(orphan, "SIGKILL"); } catch { /* already gone */ }
  }
}, 10_000);

for (const hanging of ["agent", "lrm"] as const) {
  test(`a startup failure whose ${hanging} stop never settles still ends, so the entry can exit non-zero`, async () => {
    const hang = async (): Promise<never> => await new Promise<never>(() => {});
    const lrmProcess = hanging === "lrm" ? { start() {}, waitReady: async () => { throw new ManagedServiceError("lrm", "exited"); },
      ready: false, exited: new Promise<number>(() => {}), stop: hang } as unknown as ManagedProcess : undefined;
    const agent = () => fakeAdapter({ start: async () => { throw new AdapterError("process_exited"); },
      ...(hanging === "agent" ? { stop: hang } : {}) });
    const result = await Promise.race([
      startRuntimeEntry(inputs(), agent, { onServiceExit: () => {}, lrmProcess, failureHoldMs: 0, cleanupTimeoutMs: 100 })
        .then(() => "started", (error: unknown) => error),
      Bun.sleep(3_000).then(() => "hung"),
    ]);
    expect(result).toBeInstanceOf(ManagedServiceError);
  }, 10_000);
}
