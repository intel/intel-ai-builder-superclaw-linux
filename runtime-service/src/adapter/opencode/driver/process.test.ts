// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenCodeProcess } from "./process";
import { setLogSink } from "../../../log";
import { observeTree, type ProcessIdentity } from "./process-identity";

const fixture = fileURLToPath(new URL("../testing/process-tree.ts", import.meta.url));
function live(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]);
  } catch { return false; }
}
async function pidFile(path: string): Promise<number> {
  const end = performance.now() + 2000;
  while (performance.now() < end) {
    try {
      const pid = Number(await readFile(path, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch { /* the fixture may still be writing its first marker */ }
    await Bun.sleep(5);
  }
  throw new Error("process fixture did not start");
}
test("launch cancellation stops an unannounced child, without waiting for startup budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "sc-adapter-process-"));
  const signal = new AbortController();
  let pid: number | undefined;
  try {
    const pending = OpenCodeProcess.launch([process.execPath, fixture, "unannounced"], root, { PATH: process.env.PATH ?? "", FIXTURE_ROOT: root }, 10000, signal.signal);
    const outcome = pending.catch((error: unknown) => error);
    pid = await pidFile(join(root, "starting"));
    const started = performance.now();
    signal.abort();
    expect(await outcome).toMatchObject({ code: "execution_interrupted" });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(live(pid)).toBe(false);
  } finally {
    if (pid && live(pid)) process.kill(pid, "SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});
test("leader crash still cleans its group and observed setsid descendants, not an unrelated child", async () => {
  const root = await mkdtemp(join(tmpdir(), "sc-adapter-process-"));
  const unrelated = Bun.spawn([process.execPath, fixture, "worker", "unrelated"], { env: { PATH: process.env.PATH, FIXTURE_ROOT: root }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  let child: OpenCodeProcess | undefined;
  const workers: number[] = [];
  const lines: string[] = [];
  const previousSink = setLogSink((line) => { lines.push(line); });
  try {
    await pidFile(join(root, "unrelated"));
    child = await OpenCodeProcess.launch([process.execPath, fixture, "tree"], root, { PATH: process.env.PATH ?? "", FIXTURE_ROOT: root }, 3000);
    workers.push(await pidFile(join(root, "group-worker")), await pidFile(join(root, "escaped-worker")));
    expect(workers.every(live)).toBe(true);
    process.kill(child.pid, "SIGUSR1");
    expect((await child.exited).code).toBe(17);
    expect(lines.filter((line) => line.includes(" opencode.exited ") && line.includes(` pid=${child!.pid} `))).toEqual([
      expect.stringMatching(/ ERROR adapter opencode\.exited .*pid=\d+ exit_code=17 signal=null announced=true uptime_ms=\d+$/)]);
    expect(workers.every(live)).toBe(true);
    await child.stop(50);
    await child.stop(50);
    expect(workers.some(live)).toBe(false);
    expect(live(unrelated.pid)).toBe(true);
  } finally {
    setLogSink(previousSink);
    for (const pid of workers) if (live(pid)) process.kill(pid, "SIGKILL");
    await child?.stop(50);
    unrelated.kill("SIGKILL");
    await unrelated.exited;
    await rm(root, { recursive: true, force: true });
  }
});
test("launch works where setpriv cannot run, as in a sandbox that refuses capset", async () => {
  const root = await mkdtemp(join(tmpdir(), "sc-adapter-process-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  // OpenShell's workload seccomp filter refuses capset, which setpriv calls even for --pdeathsig alone.
  writeFileSync(join(bin, "setpriv"), "#!/bin/sh\necho 'setpriv: activate capabilities: Operation not permitted' >&2\nexit 127\n", { mode: 0o755 });
  let child: OpenCodeProcess | undefined;
  const workers: number[] = [];
  try {
    child = await OpenCodeProcess.launch([process.execPath, fixture, "tree"], root, { PATH: `${bin}:${process.env.PATH ?? ""}`, FIXTURE_ROOT: root }, 3000);
    workers.push(await pidFile(join(root, "group-worker")), await pidFile(join(root, "escaped-worker")));
    expect(child.alive).toBe(true);
    await child.stop(50);
    expect([child.pid, ...workers].some(live)).toBe(false);
  } finally {
    for (const pid of workers) if (live(pid)) process.kill(pid, "SIGKILL");
    await child?.stop(50);
    await rm(root, { recursive: true, force: true });
  }
});
test("a recycled leader/group number cannot reacquire cleanup ownership", () => {
  const item = (pid: number, parent: number, start: string, group = 100, session = 100): ProcessIdentity => ({ pid, parent, start, group, session, live: true });
  const snapshot = (...items: ProcessIdentity[]): Map<number, ProcessIdentity> => new Map(items.map((value) => [value.pid, value]));
  const known = new Map([[100, "original-leader"]]);
  const worker = item(101, 100, "original-worker");
  const escaped = item(102, 100, "original-escaped", 102, 102);
  expect(observeTree(100, known, snapshot(item(100, 1, "original-leader"), worker, escaped)).groupOwned).toBe(true);
  expect(observeTree(100, known, snapshot({ ...worker, parent: 1 }, { ...escaped, parent: 1 })).groupOwned).toBe(true);
  // The old group disappears between scans; an unrelated process reuses every number.
  const reused = snapshot(item(100, 1, "unrelated-new-leader"), item(103, 100, "unrelated-worker"), { ...escaped, parent: 1 });
  for (let scan = 0; scan < 2; scan++) {
    const observed = observeTree(100, known, reused);
    expect(observed.groupOwned).toBe(false);
    expect(observed.alive.map((value) => value.pid)).toEqual([102]);
    expect([...known.keys()]).toEqual([102]);
  }
});