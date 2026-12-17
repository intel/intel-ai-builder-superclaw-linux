// SPDX-License-Identifier: Apache-2.0
// Container-side v2 assembly. The Adapter owns OpenCode; the Runtime owns execution.
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { RUNTIME_STARTUP_FAILURE_HOLD_MS, type RuntimeReadinessFailure, type RuntimeReadinessStageId } from "@superclaw/contracts";
import { RuntimeExecution } from "../runtime/execution";
import type { AgentAdapter } from "../adapter/types";
import { AdapterError } from "../adapter/errors";
import { WorkspaceFiles } from "../runtime/files";
import { RuntimeExtensions } from "../runtime/extensions";
import { runtimeHttp } from "../runtime/http";
import { createRuntimeAuthenticator } from "../runtime/auth";
import { RuntimeStore } from "../runtime/store";
import type { LrmManagement } from "../runtime/lrm";
import { LrmFacade } from "../runtime/lrm-facade";
import { limitValue } from "../runtime/limits";
import { RuntimeModelSettings } from "../runtime/model-settings";
import { StartupStages } from "../runtime/readiness";
import { memoryOperations } from "../runtime/memory-operations";
import { RuntimeReload } from "../runtime/reload";
import { RuntimeScheduler } from "../runtime/scheduler";
import { scheduleOperations } from "../runtime/schedule-operations";
import { assertTimeZone } from "../runtime/schedule-time";
import { serviceStatusProbe } from "../runtime/service-status";
import type { RuntimeInputs } from "./runtime-input";
import { parseRuntimeInputs } from "./runtime-input";
import { errorFields, logger, setLogContext } from "../log";
import { EXIT_CODES, exitCodeFor, ManagedServiceError, type ManagedProcess } from "./managed-service";
import { becomeTreeRoot, clearTree } from "../supervisor/tree";

const log = logger("entry");

/** Above LRM management's 120 s wait (runtime/lrm.ts), so its own 504 reaches the caller. Bun allows at most 255. */
const SERVICE_WAIT_TIMEOUT_S = 130;

/**
 * Bun's idle timeout for a request, or undefined for its 10 s default. SSE and streaming files never time out;
 * LRM management and thread deletion wait on another service without sending bytes.
 */
export function requestIdleTimeout(method: string, path: string): number | undefined {
  if (path === "/v1/events" || /^\/v1\/workspaces\/default\/(?:turns\/[^/]+\/events$|files(?:\/|$)|extensions(?:\/|$))/.test(path)) return 0;
  if (path.startsWith("/v1/lrm/") || (method === "DELETE" && /^\/v1\/workspaces\/default\/(?:threads|schedules)\/[^/]+$/.test(path))) {
    return SERVICE_WAIT_TIMEOUT_S;
  }
  return undefined;
}

export type AgentInputs = Readonly<Pick<RuntimeInputs, "userid" | "dataKey" | "routerUrl" | "home" | "workspace" | "timezone">>;
export type AgentFactory = (inputs: AgentInputs) => AgentAdapter;

type EntryOptions = {
  /** A managed service failed after startup; the argument is the exit code for the process. */
  onServiceExit: (code: number) => void;
  onListening?: (port: number) => void;
  signal?: AbortSignal;
  lrm?: LrmManagement;
  /** The LRM process to start after listening and before the Adapter; omitted when LRM runs elsewhere. */
  lrmProcess?: ManagedProcess;
  /** How long a failed startup keeps serving readiness; defaults to the contract value. */
  failureHoldMs?: number;
  /** How long each failure-path stop may run before the entry carries on without it. */
  cleanupTimeoutMs?: number;
};

const CLEANUP_TIMEOUT_MS = 10_000;

/** True if `work` settled within `ms`; rejects if it rejected first. A later settlement is ignored. */
async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work.then(() => true),
      new Promise<false>((done) => { timer = setTimeout(() => done(false), ms); })]);
  } finally { clearTimeout(timer); }
}

/** Last step of every failure exit (§6.2): whatever stop() did, no service process may outlive the entry. */
async function clearRemainingTree(): Promise<void> {
  try {
    const left = await clearTree(process.pid, [], 1_000, 1_000);
    if (left.length) log.error("runtime.cleanup_survivors", { count: left.length, pids: left.join(",") });
  } catch (error) { log.error("runtime.tree_clear_failed", errorFields(error)); }
}

/** Where a startup failure happened and its public reason; never the error message. */
function stageFailure(error: unknown): [RuntimeReadinessFailure, RuntimeReadinessStageId?] {
  return error instanceof ManagedServiceError ? [`${error.service}_${error.kind}`, error.service] : ["startup_failed"];
}

/** Adapter startup failures that are a service exit or timeout rather than an entry failure. */
function agentStartupError(error: unknown): unknown {
  if (!(error instanceof AdapterError)) return error;
  if (error.code === "startup_timeout") return new ManagedServiceError("agent", "timeout");
  if (error.code === "process_exited") return new ManagedServiceError("agent", "exited");
  return error;
}

/** Waits out the failed-readiness window; a stop signal ends it early. */
function holdFailedReadiness(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((done) => {
    const finish = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", finish); done(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function startRuntimeEntry(inputs: RuntimeInputs, createAgent: AgentFactory,
  options: EntryOptions): Promise<{ port: number; stop: () => Promise<void> }> {
  const { onServiceExit, onListening, signal, lrm, lrmProcess, failureHoldMs = RUNTIME_STARTUP_FAILURE_HOLD_MS,
    cleanupTimeoutMs = CLEANUP_TIMEOUT_MS } = options;
  // A missing bind mount must not be silently replaced with disposable container data.
  for (const [name, path] of [["SUPERCLAW_HOME", inputs.home], ["SUPERCLAW_WORKSPACE", inputs.workspace]]) {
    try {
      if (!lstatSync(path).isDirectory()) throw new Error("not a directory");
    } catch { throw new Error(`${name} must be an existing directory`); }
  }
  const bootId = randomUUID();
  setLogContext({ boot_id: bootId });
  const stageIds = [...(lrmProcess ? ["lrm" as const] : []), ...(lrm ? ["model_settings" as const] : []), "agent" as const];
  const stages = new StartupStages(bootId, stageIds);
  const store = new RuntimeStore(inputs.home, { bootId, timeZone: inputs.timezone });
  let agent: AgentAdapter | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let stopping = false;
  let started = false;
  let stoppingTask: Promise<void> | undefined;
  let modelSettings: RuntimeModelSettings | undefined;
  let reload: RuntimeReload | undefined;
  let scheduler: RuntimeScheduler | undefined;
  try {
    const { userid, dataKey, routerUrl, home, workspace, timezone } = inputs;
    const activeAgent = agent = createAgent({ userid, dataKey, routerUrl, home, workspace, timezone });
    const models = modelSettings = lrm ? new RuntimeModelSettings(lrm, (config) => activeAgent.applyModelConfig(config)) : undefined;
    const management = lrm && models ? new LrmFacade(lrm, (metadataChanged) => models.requestApply(metadataChanged)) : undefined;
    const layout = activeAgent.extensionLayout;
    const files = new WorkspaceFiles(inputs.workspace, layout?.reservedWorkspaceEntries);
    // Its own client: a queue read waits at most lrm.local_queue_poll_timeout_ms, and the next read decides.
    const queue = lrm?.withTimeout(limitValue("lrm.local_queue_poll_timeout_ms"));
    const execution = new RuntimeExecution(store, activeAgent, bootId, { admission: modelSettings, files,
      ...(queue ? { localQueue: { read: () => queue.localQueue() } } : {}) });
    // A failed reload leaves the agent unusable, so it exits like any other agent service loss.
    reload = new RuntimeReload(execution, activeAgent, bootId, models, 5000,
      () => onServiceExit(EXIT_CODES.serviceExited), store.events);
    const status = serviceStatusProbe({ execution, modelSettings, adapterInitialized: () => started && !stopping, startup: stages,
      ...(lrmProcess ? { lrmReady: () => lrmProcess.ready } : {}), agentReadiness: () => activeAgent.readiness() });
    const activeScheduler = scheduler = new RuntimeScheduler({ store, execution, timeZone: timezone,
      accepting: async () => (await status()).accepting });
    const api = runtimeHttp({ store, execution, files,
      ...(layout ? { extensions: new RuntimeExtensions(inputs.workspace, activeAgent, layout) } : {}),
      lrm: management, modelSettings, reload,
      authenticate: createRuntimeAuthenticator(inputs), userid: inputs.userid, bootId,
      adapterInitialized: () => started && !stopping, startup: stages, serviceStatus: status, scheduler: activeScheduler,
      ...(lrmProcess ? { lrmReady: () => lrmProcess.ready } : {}),
      agentReadiness: () => activeAgent.readiness() });
    // Keep a finite transport cap above the 100 MiB file limit. Bun can reject
    // larger requests before fetch with a bare 413 (no Runtime problem body).
    server = Bun.serve({ hostname: inputs.host, port: inputs.port, maxRequestBodySize: 128 * 1024 * 1024, fetch(req, listener) {
      const timeout = requestIdleTimeout(req.method, new URL(req.url).pathname);
      if (timeout !== undefined) listener.timeout(req, timeout);
      return api(req);
    } });
    onListening?.(server.port ?? inputs.port);
    log.info("runtime.listening", { host: inputs.host, port: server.port ?? inputs.port });
    const stop = (): Promise<void> => stoppingTask ??= (async () => {
      stopping = true;
      log.info("runtime.stopping");
      activeScheduler.stop();
      server?.stop(true);
      try {
        await Promise.all([reload?.close(), modelSettings?.close(), activeAgent.stop()]);
        await execution.waitForIdle();
      } finally {
        // The Adapter may still call LRM while it stops, so LRM stops last.
        try { await lrmProcess?.stop(); } finally { store.close(); }
      }
    })();
    if (signal?.aborted) throw new Error("Entry startup interrupted");
    let interrupt!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
    const onAbort = (): void => interrupt(new Error("Entry startup interrupted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const failAfterStartup = (service: "lrm" | "agent", detail: Readonly<Record<string, string | number | undefined>>): void => {
      if (stopping) return;
      log.error(`${service}.failed`, detail);
      onServiceExit(EXIT_CODES.serviceExited);
    };
    // An LRM exit before startup finishes fails the startup itself, so readiness names the lrm stage.
    let lrmLost: ManagedServiceError | undefined;
    let agentStart = performance.now();
    const initialize = async () => {
      // A zone Intl does not know would make every cron and local time silently UTC, so the instance does not start.
      try { assertTimeZone(timezone); }
      catch (error) { stages.fail("startup_failed", stageIds[0]); throw error; }
      if (lrmProcess) {
        const lrmStart = performance.now();
        stages.begin("lrm");
        lrmProcess.start();
        // waitReady reports an exit before health; from then on an exit stops the entry, even mid-startup.
        await lrmProcess.waitReady(signal);
        stages.end("lrm");
        void lrmProcess.exited.then((code) => {
          if (started) return failAfterStartup("lrm", { exit_code: code });
          if (stopping) return;
          log.error("lrm.failed", { exit_code: code });
          interrupt(lrmLost = new ManagedServiceError("lrm", "exited"));
        });
        log.info("lrm.started", { duration_ms: Math.round(performance.now() - lrmStart) });
        agentStart = performance.now();
      }
      if (modelSettings) {
        stages.begin("model_settings");
        try { await modelSettings.initialize(); } catch (error) { stages.fail("model_settings_unavailable", "model_settings"); throw error; }
        stages.end("model_settings");
      }
      if (signal?.aborted) throw new Error("Entry startup interrupted");
      stages.begin("agent");
      // The agent manages schedules and writes short-term memory through the Adapter, which is handed what it may do and nothing of how the agent calls.
      const schedules = scheduleOperations({ store, execution, scheduler: activeScheduler, timeZone: timezone });
      const memory = memoryOperations({ store, execution });
      try { await activeAgent.start({ userid, home, workspace, schedules, memory }); }
      catch (error) { throw agentStartupError(error); }
    };
    try { await Promise.race([initialize(), interrupted]); }
    finally { signal?.removeEventListener("abort", onAbort); }
    if (stopping) throw new Error("Agent stopped during startup");
    await execution.completePendingDeletions();
    if (lrmLost) throw lrmLost;
    stages.end("agent");
    started = true;
    log.info("agent.started", { duration_ms: Math.round(performance.now() - agentStart) });
    // Ready: planned times that passed while the Runtime was not running, starting up included, are recorded as skipped.
    activeScheduler.start();
    const exitOnFailure = (failure?: { code?: string }): void => failAfterStartup("agent", { code: failure?.code });
    void activeAgent.failure.then(exitOnFailure, () => exitOnFailure());
    return { port: server.port ?? inputs.port, stop };
  } catch (error) {
    // A stop signal during startup is a requested stop, not a failed stage.
    if (!signal?.aborted) stages.fail(...stageFailure(error));
    const failed = stages.snapshot().stages.find((stage) => stage.outcome === "failed");
    // Also logged, for a caller that missed the readiness window; stages hold public reasons only.
    if (failed) {
      log.error("runtime.startup_stages", { failed_stage: failed.stage, reason: failed.outcome === "failed" ? failed.reason : undefined,
        stages: stages.snapshot().stages.map((stage) => `${stage.stage}:${stage.outcome}`).join(",") });
    }
    stopping = true;
    scheduler?.stop();
    // A stop that never settles must not outlast the failure; the runner clears the process tree afterwards.
    try {
      if (!await settledWithin(Promise.all([reload?.close(), modelSettings?.close(), agent?.stop()]), cleanupTimeoutMs)) {
        log.error("runtime.cleanup_timeout", { service: "agent" });
      }
    } finally {
      try {
        if (!await settledWithin(Promise.resolve(lrmProcess?.stop()), cleanupTimeoutMs)) log.error("runtime.cleanup_timeout", { service: "lrm" });
      } finally {
        // Managed services are gone; the listener stays so readiness can report the failed stage (§6.1)
        // until the window ends, then the caller exits non-zero (§6.2). Other routes stay 503 not_ready.
        try { if (server && failed) await holdFailedReadiness(failureHoldMs, signal); }
        finally { server?.stop(true); store.close(); }
      }
    }
    throw error;
  }
}

type RunnerOptions = {
  /** How long a failure-path cleanup may run before the entry clears the tree and exits anyway. */
  cleanupTimeoutMs?: number;
};

/** Process-level runner. The executable only needs to supply its Adapter factory. */
export async function runRuntimeEntry(createAgent: AgentFactory, env: NodeJS.ProcessEnv = process.env, lrm?: LrmManagement,
  lrmProcess?: ManagedProcess, options: RunnerOptions = {}): Promise<number> {
  const { cleanupTimeoutMs = CLEANUP_TIMEOUT_MS } = options;
  // Reject invalid inputs before creating any directories, listeners or child processes.
  const inputs = parseRuntimeInputs(env);
  // The entry stays dumpable so OpenShell can read workload memory to mediate bind/connect.
  // Deleting the Gateway's container token and the data key only keeps them out of the environment an
  // OpenCode child inherits (Adapter gets its data key explicitly). It is no isolation: this dumpable entry's
  // /proc/<pid>/environ still shows the original values to same-user processes, the agent's tools included.
  delete process.env.SUPERCLAW_CONTAINER_TOKEN;
  delete process.env.SUPERCLAW_DATA_KEY;
  becomeTreeRoot();
  const startupAbort = new AbortController();
  let starting: ReturnType<typeof startRuntimeEntry> | undefined;
  let running: Awaited<ReturnType<typeof startRuntimeEntry>> | undefined;
  let stopping: Promise<void> | undefined;
  let resolve!: (code: number) => void;
  const finished = new Promise<number>((done) => { resolve = done; });
  const shutdown = (code: number): void => {
    if (stopping) return;
    startupAbort.abort();
    stopping = (async () => {
      let exitCode = code;
      try {
        await starting?.catch(() => {});
        if (code === 0) await running?.stop();
        else {
          // A failed immediate reload or dead agent can leave a native call that never settles. Bound cleanup so
          // the container actually exits non-zero, then clear the tree however stop() ended.
          let settled = true;
          try { settled = !running || await settledWithin(running.stop(), cleanupTimeoutMs); }
          finally { await clearRemainingTree(); }
          if (!settled) {
            log.error("runtime.cleanup_timeout");
            process.exit(code);
          }
        }
      } catch {
        // A failed cleanup must not hide why the entry stopped: keep a service's 3 or 4 and fail only a requested stop.
        if (exitCode === 0) exitCode = EXIT_CODES.failure;
        log.error("runtime.cleanup_failed");
      }
      finally {
        process.off("SIGTERM", terminate);
        process.off("SIGINT", terminate);
        resolve(exitCode);
      }
    })();
  };
  const terminate = (): void => shutdown(0);
  process.on("SIGTERM", terminate);
  process.on("SIGINT", terminate);
  try {
    starting = startRuntimeEntry(inputs, createAgent, { onServiceExit: shutdown, signal: startupAbort.signal, lrm, lrmProcess,
      cleanupTimeoutMs });
    running = await starting;
    if (stopping) await running.stop();
  } catch (error) {
    if (!stopping) {
      log.error("runtime.startup_failed", { ...errorFields(error), detail: error instanceof Error ? error.message : String(error),
        ...(error instanceof ManagedServiceError ? { service: error.service, kind: error.kind } : {}) });
      shutdown(exitCodeFor(error));
    }
  }
  return finished;
}
