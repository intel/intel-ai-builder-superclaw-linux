// SPDX-License-Identifier: Apache-2.0
// The per-instance LRM as a managed service of the Runtime entry: spawned on loopback after the entry
// listens, waited for, watched and stopped last.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ManagedServiceError, type ManagedProcess } from "./managed-service";

/** The pre-unpacked LRM in the `runtime` target of `deploy/Dockerfile`. */
const LRM_BINARY = "/opt/superclaw/lrm/llmrouter-instance";
const LRM_DEFAULT_PORT = "18322";
const LRM_READY_TIMEOUT_MS = 120_000;
const LRM_STOP_TIMEOUT_MS = 15_000;
/** Only LRM reads these; they leave the entry's environment as soon as the service is configured. */
const LRM_SECRET_ENV = ["LRM_LOCAL_API_KEY", "LRM_CLOUD_API_KEY", "LRM_SECRET_KEY_FILE"] as const;

export function lrmPort(env: NodeJS.ProcessEnv): number {
  const raw = env.SUPERCLAW_LRM_PORT ?? LRM_DEFAULT_PORT;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 65535) throw new Error("SUPERCLAW_LRM_PORT must be 1-65535");
  return Number(raw);
}

/** `<home>/lrm`, created owner-only. Not recursive: a missing home must fail rather than appear in the container layer. */
export function lrmDataRoot(home: string): string {
  const dataRoot = join(home, "lrm");
  try { mkdirSync(dataRoot, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("Cannot create the LRM data directory under SUPERCLAW_HOME");
  }
  return dataRoot;
}

export class LrmService implements ManagedProcess {
  readonly base: string;
  private readonly command: string[];
  private readonly env: NodeJS.ProcessEnv;
  private child?: ReturnType<typeof Bun.spawn>;
  private healthy = false;

  /** Takes LRM's environment now (without the Runtime token) and removes LRM-only secrets from `env`. */
  constructor(options: { dataRoot: string; port: number; env: NodeJS.ProcessEnv; binary?: string }) {
    const { dataRoot, port, env } = options;
    this.base = `http://127.0.0.1:${port}`;
    // With the entry's PID, LRM has the kernel kill it when the entry dies without cleanup (SIGKILL, OOM).
    // Otherwise it would keep the entry's inherited stdout/stderr open, and OpenShell never restarts a sandbox
    // whose main process output is still open.
    this.command = [options.binary ?? LRM_BINARY, "--data-root", dataRoot, "--port", String(port),
      "--parent-pid", String(process.pid)];
    this.env = { ...env };
    delete this.env.SUPERCLAW_CONTAINER_TOKEN;
    // OpenCode's environment is an allowlist, so this is defense in depth.
    for (const name of LRM_SECRET_ENV) delete env[name];
  }

  start(): void {
    if (this.child) throw new Error("LRM was already started");
    this.child = Bun.spawn(this.command, { env: this.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    void this.child.exited.then(() => { this.healthy = false; });
  }

  get ready(): boolean { return this.healthy && this.child?.exitCode === null && this.child.signalCode === null; }

  get exited(): Promise<number> {
    if (!this.child) throw new Error("LRM was not started");
    return this.child.exited;
  }

  async waitReady(signal?: AbortSignal, timeoutMs = LRM_READY_TIMEOUT_MS): Promise<void> {
    const child = this.child;
    if (!child) throw new Error("LRM was not started");
    let exited = false;
    void child.exited.then(() => { exited = true; });
    const deadline = Date.now() + timeoutMs;
    while (!exited && Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        if ((await fetch(`${this.base}/llm-router/v1/health`, { signal: AbortSignal.timeout(1000) })).ok && !exited) {
          this.healthy = true;
          return;
        }
      } catch { /* not listening yet */ }
      await Bun.sleep(250);
    }
    signal?.throwIfAborted();
    throw new ManagedServiceError("lrm", exited ? "exited" : "timeout");
  }

  async stop(timeoutMs = LRM_STOP_TIMEOUT_MS): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped: boolean;
    try {
      stopped = await Promise.race([child.exited.then(() => true), new Promise<false>((done) => {
        timer = setTimeout(() => done(false), timeoutMs);
      })]);
    } finally {
      // The timeout must not keep the entry alive after the LRM has already exited.
      clearTimeout(timer);
    }
    if (!stopped) { child.kill("SIGKILL"); await child.exited; }
  }
}
