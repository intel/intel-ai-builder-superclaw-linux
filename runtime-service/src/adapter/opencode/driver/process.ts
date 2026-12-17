// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from "node:fs";
import { AdapterError } from "../../errors";
import { logger } from "../../../log";
import { observeTree, type ProcessIdentity } from "./process-identity";

const log = logger("adapter");

export interface NativeExit { readonly code: number; readonly signal: string | null }

/** Capture starttime at launch, not when it is already too late to trust a PID. */
function identity(pid: number): ProcessIdentity | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), start: fields[19], live: !["Z", "X"].includes(fields[0]) };
  } catch { return null; }
}

export class OpenCodeProcess {
  readonly pid: number;
  readonly exited: Promise<NativeExit>;
  readonly address: Promise<URL>;
  private resolveAddress!: (address: URL) => void;
  private announced = false;
  private stopping?: Promise<void>;
  private gone = false;
  private groupOwned = false;
  private readonly known = new Map<number, string>();
  private readonly readers = new Set<{ cancel(): Promise<void> }>();
  private readonly monitor: ReturnType<typeof setInterval>;

  private constructor(command: readonly string[], workspace: string, env: Record<string, string>) {
    this.address = new Promise((resolve) => { this.resolveAddress = resolve; });
    // Entry owns subreaping/PID 1; the child gets its own session and group. No parent-death signal: setpriv
    // calls capset, which an OpenShell sandbox refuses. If the entry dies without cleanup, a plain container ends
    // with its PID 1 entry and OpenShell restarts the workload container once LRM has exited with the entry.
    const proc = Bun.spawn(["setsid", "--", ...command,
      "serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: workspace, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    this.pid = proc.pid;
    const launchedAt = performance.now();
    log.info("opencode.launched", { pid: this.pid });
    const initial = identity(this.pid);
    if (initial) this.known.set(this.pid, initial.start);
    this.scan();
    // Remember ordinary setsid descendants while their ancestry is still visible.
    // Entry remains the subreaper for unobserved double-forks and final containment.
    this.monitor = setInterval(() => this.scan(), 100);
    this.monitor.unref();
    const pumps = [this.drain(proc.stdout), this.drain(proc.stderr)];
    this.exited = proc.exited.then(async (code) => {
      this.scan();
      this.gone = true;
      clearInterval(this.monitor);
      for (const reader of this.readers) void reader.cancel().catch(() => undefined);
      // Do not wait for pipes: a surviving tool may still hold them open.
      void Promise.allSettled(pumps);
      // Only the exit status is logged: OpenCode's own output may echo configuration or prompts and is never forwarded.
      const signalName = proc.signalCode === null ? null : String(proc.signalCode);
      const fields = { pid: this.pid, exit_code: code, signal: signalName,
        announced: this.announced, uptime_ms: Math.round(performance.now() - launchedAt) };
      if (this.stopping) log.info("opencode.exited", fields); else log.error("opencode.exited", fields);
      return { code, signal: signalName };
    });
  }

  static async launch(command: readonly [string, ...string[]], workspace: string, env: Record<string, string>, startupMs: number, signal?: AbortSignal): Promise<OpenCodeProcess> {
    if (signal?.aborted) throw new AdapterError("execution_interrupted");
    let child: OpenCodeProcess;
    try { child = new OpenCodeProcess(command, workspace, env); }
    catch { throw new AdapterError("startup_failed"); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      await Promise.race([
        child.address,
        child.exited.then(() => { throw new AdapterError("startup_failed"); }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AdapterError("startup_timeout")), startupMs); }),
        new Promise<never>((_, reject) => {
          abort = () => reject(new AdapterError("execution_interrupted"));
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        }),
      ]);
      child.scan();
      if (signal?.aborted) throw new AdapterError("execution_interrupted");
      if (!child.groupOwned || !child.alive) throw new AdapterError("startup_failed");
      return child;
    } catch (error) {
      await child.stop(500);
      throw error;
    } finally { clearTimeout(timer); if (abort) signal?.removeEventListener("abort", abort); }
  }

  private async drain(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let partial = "";
    const reader = stream.getReader();
    this.readers.add(reader);
    try {
      while (true) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        if (this.announced) continue; // Drain without forwarding potentially sensitive logs.
        partial += decoder.decode(chunk, { stream: true });
        const lines = partial.split("\n");
        partial = (lines.pop() ?? "").slice(-16384);
        for (const line of lines) {
          const address = /listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/.exec(line)?.[1];
          if (!address) continue;
          this.announced = true;
          this.resolveAddress(new URL(address));
          break;
        }
      }
    } catch { /* Exit/cleanup owns stream failures; raw output is never logged. */ }
    finally { this.readers.delete(reader); reader.releaseLock(); }
  }

  get alive(): boolean { return !this.gone; }

  stop(graceMs = 5000): Promise<void> {
    this.stopping ??= this.stopTree(graceMs);
    return this.stopping;
  }

  private async stopTree(graceMs: number): Promise<void> {
    const signal = (kind: NodeJS.Signals): void => {
      const alive = this.scan();
      // Group membership survives its leader, so leader exit must not skip it.
      if (this.groupOwned && alive.some((item) => item.group === this.pid && item.session === this.pid)) {
        try { process.kill(-this.pid, kind); } catch { /* group not created or gone */ }
      }
      for (const item of alive.reverse()) {
        if (identity(item.pid)?.start !== item.start) continue;
        try { process.kill(item.pid, kind); } catch { /* exited */ }
      }
    };
    signal("SIGTERM");
    const deadline = performance.now() + graceMs;
    while (this.scan().length && performance.now() < deadline) await Bun.sleep(10);
    if (this.scan().length) signal("SIGKILL");
    const killDeadline = performance.now() + 1000;
    while (this.scan().length && performance.now() < killDeadline) await Bun.sleep(10);
    if (this.scan().length) throw new AdapterError("shutdown_failed");
    clearInterval(this.monitor);
    await this.exited;
  }

  private scan(): ProcessIdentity[] {
    const all = new Map<number, ProcessIdentity>();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const item = identity(Number(name));
      if (item?.live) all.set(item.pid, item);
    }
    const observed = observeTree(this.pid, this.known, all);
    this.groupOwned = observed.groupOwned;
    return observed.alive;
  }
}
