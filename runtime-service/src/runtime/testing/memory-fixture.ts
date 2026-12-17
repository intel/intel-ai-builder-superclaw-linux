// SPDX-License-Identifier: Apache-2.0
// A Runtime with short-term memory on a fake clock and a fake agent, for the tests of how the memory is handed to a turn and
// written from one. Never used outside tests.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeMemoryOperation, RuntimeMemoryOperationResult } from "@superclaw/contracts";
import type { AgentAdapter, ThreadHandle, TurnInput, TurnOutcome } from "../../adapter/types";
import { LOG_LEVEL_ENV, setLogSink, type LogSink } from "../../log";
import type { AdmissionGate } from "../admission";
import { RuntimeExecution } from "../execution";
import { memoryOperations } from "../memory-operations";
import { MEMORY_WORKSPACE_ID, type MemoryLimits } from "../memory-store";
import { RuntimeScheduler } from "../scheduler";
import type { ScheduleLimits } from "../schedule-store";
import { RuntimeStore, type Turn } from "../store";
import { completed, fakeAdapter } from "./fake-adapter";

export const WS = MEMORY_WORKSPACE_ID;
export const MINUTE = 60_000;
export const BOOT = "22222222-2222-4222-8222-222222222222";
export const SENTENCE = "This run cannot change these notes.";

export type Prompt = { handle: string; input: TurnInput };
type Behaviour = (handle: ThreadHandle, input: TurnInput, sink: Parameters<AgentAdapter["prompt"]>[2], signal?: AbortSignal) => Promise<TurnOutcome>;
export type MemoryRuntimeOptions = {
  /** What the fake agent does in a turn; it replies "done" by default. */
  behave?: Behaviour;
  limits?: Partial<ScheduleLimits>;
  timeoutGraceMs?: number;
  admission?: AdmissionGate;
  writesPerTurn?: number;
  timeZone?: string;
  memory?: Partial<MemoryLimits>;
  /** Methods of the fake agent to replace, such as a deletion that cannot be confirmed. */
  adapter?: Partial<Omit<AgentAdapter, "createThread" | "prompt">>;
};

const homes: string[] = [];
const databases: Database[] = [];
let restoreSink: LogSink | undefined;
const logLines: string[] = [];

/** Starts collecting the log at DEBUG; call `endMemoryRuntimes` after each test. */
export function collectLog(): string[] {
  logLines.length = 0;
  restoreSink ??= setLogSink((line) => { logLines.push(line); });
  process.env[LOG_LEVEL_ENV] = "DEBUG";
  return logLines;
}
export function endMemoryRuntimes(): void {
  if (restoreSink) setLogSink(restoreSink);
  restoreSink = undefined;
  delete process.env[LOG_LEVEL_ENV];
  for (const db of databases.splice(0)) db.close();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
}

export function memoryRuntime(options: MemoryRuntimeOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), "runtime-memory-exec-"));
  homes.push(home);
  const lines = collectLog();
  const clock = { now: Date.now() };
  const open = () => new RuntimeStore(home, { bootId: BOOT, now: () => clock.now, timeZone: "timeZone" in options ? options.timeZone : "Asia/Shanghai", schedules: options.limits, memory: options.memory });
  const store = open();
  const prompts: Prompt[] = [];
  let behave = options.behave;
  const adapter = fakeAdapter({ ...options.adapter, createThread: async () => `native-${randomUUID()}`,
    prompt: async (handle, input, sink, signal) => {
      prompts.push({ handle, input });
      return behave ? behave(handle, input, sink, signal) : completed("done");
    } });
  const wire = (current: RuntimeStore) => {
    const execution = new RuntimeExecution(current, adapter, BOOT, { timeoutGraceMs: options.timeoutGraceMs, admission: options.admission });
    const scheduler = new RuntimeScheduler({ store: current, execution, accepting: async () => true, timeZone: "UTC", now: () => clock.now });
    const ops = memoryOperations({ store: current, execution, writesPerTurn: options.writesPerTurn });
    return { execution, scheduler, ops };
  };
  /** A second connection, to break the database. */
  const raw = () => { const db = new Database(join(home, "runtime", "runtime.db")); databases.push(db); return db; };
  const runtime = { ...wire(store), store, clock, prompts, lines, open, wire, raw,
    /** What the fake agent does from now on. */
    behave: (next: Behaviour | undefined) => { behave = next; } };

  /** Submits a turn, waits for it to end, and says what it was handed. */
  const ask = async (threadId?: string) => {
    lines.length = 0;
    const before = prompts.length;
    const submitted = runtime.execution.submit("hi", threadId, "auto", randomUUID());
    await runtime.execution.waitForIdle();
    const turn = runtime.store.getTurn(submitted.id)!;
    const prompt = prompts.length > before ? prompts.at(-1)! : null;
    return { turn, prompt, memory: prompt?.input.memory, how: howSnapshot(lines) };
  };
  return { ...runtime, ask };
}

/** What the log says the memory did for the last turn: its refresh reason, "reused", or "none". */
export function howSnapshot(lines: readonly string[]): string {
  const line = lines.find((entry) => /memory\.snapshot_(refreshed|reused)/.test(entry));
  if (!line) return "none";
  return line.includes("memory.snapshot_reused") ? "reused" : /reason=(\w+)/.exec(line)![1]!;
}

/** The wall-clock time a turn ended at; the fake clock is set from it, since turns are stamped with the wall clock. */
export const endedAt = (store: RuntimeStore, turn: Turn): number => Date.parse(store.getTurn(turn.id)!.finishedAt!);

/** The calls of an agent: what it asks of the memory, as the thread whose handle it was given. */
export const call = (ops: ReturnType<typeof memoryOperations>, handle: string, request: RuntimeMemoryOperation, delegated = false): Promise<RuntimeMemoryOperationResult> =>
  ops({ thread: handle, delegated }, request);

/** Waits until `find` returns something other than undefined. */
export async function until<T>(find: () => T | undefined): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const found = find();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting");
}
