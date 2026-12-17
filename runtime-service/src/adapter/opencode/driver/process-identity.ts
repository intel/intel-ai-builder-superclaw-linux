// SPDX-License-Identifier: Apache-2.0
export interface ProcessIdentity {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  readonly session: number;
  readonly start: string;
  readonly live: boolean;
}

/** Observe a /proc snapshot without reacquiring a recycled PID, PGID or SID. */
export function observeTree(root: number, known: Map<number, string>, snapshot: ReadonlyMap<number, ProcessIdentity>): {
  readonly groupOwned: boolean; readonly alive: ProcessIdentity[];
} {
  const candidates = new Set([...known].filter(([pid, start]) => {
    const item = snapshot.get(pid);
    return item?.live && item.start === start;
  }).map(([pid]) => pid));
  // An original, still-live identity must anchor group ownership at every scan.
  // A numeric match alone cannot distinguish a surviving group from a new one.
  const groupOwned = [...candidates].some((pid) => {
    const item = snapshot.get(pid);
    return item?.group === root && item.session === root;
  });
  if (groupOwned) for (const item of snapshot.values()) {
    if (item.live && item.group === root && item.session === root) candidates.add(item.pid);
  }
  let previous = -1;
  while (previous !== candidates.size) {
    previous = candidates.size;
    for (const item of snapshot.values()) if (item.live && candidates.has(item.parent)) candidates.add(item.pid);
  }
  const alive: ProcessIdentity[] = [];
  for (const pid of candidates) {
    const item = snapshot.get(pid);
    if (!item?.live) continue;
    known.set(pid, item.start);
    alive.push(item);
  }
  for (const [pid, start] of known) {
    const item = snapshot.get(pid);
    if (!item?.live || item.start !== start) known.delete(pid);
  }
  return { groupOwned, alive };
}