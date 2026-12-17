// SPDX-License-Identifier: Apache-2.0
// Stored local model queue waits of a turn, for its trace (local model queue design, queue wait).
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { RuntimeTraceQueueWait } from "@superclaw/contracts";

export const QUEUE_WAIT_SCHEMA = `
  CREATE TABLE queue_waits (
    id TEXT PRIMARY KEY,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    agent_ref TEXT NOT NULL, child_ref TEXT,
    started_at TEXT NOT NULL, ended_at TEXT,
    first_position INTEGER NOT NULL, waited_ms INTEGER NOT NULL
  );
  CREATE INDEX queue_waits_turn ON queue_waits(turn_id);
`;

/** A wait as it opens: `childNativeRef` is the delegated child's native agent ref, null for the root agent. */
export type QueueWaitOpening = { turnId: string; agentRef: string; childNativeRef: string | null; startedAt: string;
  position: number; waitedMs: number };

export class QueueWaitStore {
  /** `traceAgent` gives a native agent ref's `trace_agents` id in the turn's thread, creating it when absent. */
  constructor(private readonly db: Database, private readonly traceAgent: (turnId: string, nativeRef: string) => string | null,
    private readonly perTurn: number) {}

  /** Stores an opening wait and returns its id, or null when the turn is gone or already has `perTurn` waits. */
  open(wait: QueueWaitOpening): { id: string } | { full: true } | null {
    return this.db.transaction(() => {
      const stored = (this.db.query("SELECT count(*) AS n FROM queue_waits WHERE turn_id = ?").get(wait.turnId) as { n: number }).n;
      if (stored >= this.perTurn) return { full: true as const };
      if (!this.db.query("SELECT 1 FROM turns WHERE id = ?").get(wait.turnId)) return null;
      const childRef = wait.childNativeRef === null ? null : this.traceAgent(wait.turnId, wait.childNativeRef);
      if (wait.childNativeRef !== null && childRef === null) return null;
      const id = randomUUID();
      this.db.query(`INSERT INTO queue_waits (id, turn_id, agent_ref, child_ref, started_at, ended_at, first_position, waited_ms)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`).run(id, wait.turnId, wait.agentRef, childRef, wait.startedAt, wait.position, wait.waitedMs);
      return { id };
    })();
  }

  close(id: string, endedAt: string, waitedMs: number): void {
    this.db.query("UPDATE queue_waits SET ended_at = ?, waited_ms = ? WHERE id = ? AND ended_at IS NULL").run(endedAt, waitedMs, id);
  }

  /** Opening the store: a wait left open by the previous entry ended with it. */
  closeOpen(now: string): number {
    return this.db.query("UPDATE queue_waits SET ended_at = ? WHERE ended_at IS NULL").run(now).changes;
  }

  forTurn(turnId: string): RuntimeTraceQueueWait[] {
    return (this.db.query(`SELECT agent_ref, child_ref, started_at, ended_at, first_position, waited_ms FROM queue_waits
      WHERE turn_id = ? ORDER BY started_at, rowid`).all(turnId) as RuntimeTraceQueueWait[]).map((row) => ({ ...row }));
  }
}
