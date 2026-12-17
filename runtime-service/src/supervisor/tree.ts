// The entry's process tree. The entry leads its own session and is a child subreaper, so
// every descendant, including one that calls setsid or loses its parent, stays below it
// and is found by walking parent pids in /proc. Each service leads its own process group,
// so the outer layer's `kill -TERM -<entry pgid>` reaches only the entry, and the entry
// alone decides the order of the cleanup. Linux with glibc (`libc.so.6`) only.
import { dlopen } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";

const PR_SET_CHILD_SUBREAPER = 36;

function openLibc() {
  return dlopen("libc.so.6", {
    setsid: { args: [], returns: "i32" },
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
  });
}

// Orphaned descendants are reparented to this process rather than to init.
function becomeSubreaper(): void {
  const libc = openLibc();
  const rc = libc.symbols.prctl(PR_SET_CHILD_SUBREAPER, 1n, 0n, 0n, 0n);
  libc.close();
  if (rc !== 0) throw new Error("prctl(PR_SET_CHILD_SUBREAPER) failed");
}

// setsid fails with EPERM when the entry already leads a process group, which is enough
// for `kill -TERM -<pid>`.
export function becomeTreeRoot(): void {
  const libc = openLibc();
  libc.symbols.setsid();
  libc.close();
  becomeSubreaper();
}

type Stat = { pid: number; ppid: number; pgrp: number; session: number; state: string };

function readStat(pid: number): Stat | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after "(comm)": state ppid pgrp session ...; comm may itself contain spaces or ")".
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), session: Number(f[3]) };
  } catch {
    return null; // exited while we looked
  }
}

// Live descendants of `root` (zombies excluded: they hold no resources and are reaped
// by init once the entry exits).
function liveDescendants(root: number): Stat[] {
  const all = new Map<number, Stat>();
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const s = readStat(Number(name));
    if (s === null) continue;
    all.set(s.pid, s);
    children.set(s.ppid, [...(children.get(s.ppid) ?? []), s.pid]);
  }
  const out: Stat[] = [];
  const queue = [...(children.get(root) ?? [])];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    const s = all.get(pid);
    if (s !== undefined && s.state !== "Z") out.push(s);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

// `signal` to each service's process group, and to each descendant that left them all.
function signalTree(root: number, groups: number[], signal: NodeJS.Signals): void {
  const send = (target: number): void => {
    try {
      process.kill(target, signal);
    } catch {
      // already gone
    }
  };
  for (const g of groups) send(-g);
  for (const s of liveDescendants(root)) if (!groups.includes(s.pgrp)) send(s.pid);
}

// TERM the tree, wait up to `gracefulMs`, then KILL what is left and wait up to `killMs`.
// Returns the pids still alive at the end (empty on success).
export async function clearTree(root: number, groups: number[], gracefulMs: number, killMs: number): Promise<number[]> {
  const waitEmpty = async (ms: number): Promise<number[]> => {
    const deadline = performance.now() + ms;
    let left = liveDescendants(root);
    while (left.length > 0 && performance.now() < deadline) {
      await Bun.sleep(10);
      left = liveDescendants(root);
    }
    return left.map((s) => s.pid);
  };
  signalTree(root, groups, "SIGTERM");
  if ((await waitEmpty(gracefulMs)).length === 0) return [];
  signalTree(root, groups, "SIGKILL");
  return waitEmpty(killMs);
}
