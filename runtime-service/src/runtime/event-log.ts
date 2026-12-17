// SPDX-License-Identifier: Apache-2.0
// The instance event log: state changes appended in the same SQLite transaction as the state they describe, then
// pushed to subscribers once that transaction has committed. Durable, and the sequence survives restarts.
import type { Database } from "bun:sqlite";
import type { RuntimeInstanceEvent } from "@superclaw/contracts";
import { limitValue } from "./limits";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event as a caller builds it: the log adds the sequence, boot, time and, by default, the workspace. */
export type InstanceEventInput = DistributiveOmit<RuntimeInstanceEvent, "seq" | "boot_id" | "workspace_id" | "occurred_at">;

/** The `Last-Event-ID` is before the oldest kept event or after the newest one. */
export class EventReplayWindowError extends Error {
  constructor() { super("Event cursor is outside the replay window"); }
}

export type InstanceEventLogOptions = {
  /** Test overrides of `events.retention_hours` and `events.max`. */
  retentionHours?: number;
  max?: number;
  now?: () => number;
};

type EventRow = { seq: number; type: RuntimeInstanceEvent["type"]; boot_id: string; workspace_id: string | null; data: string; occurred_at: string };

export const EVENT_LOG_SCHEMA = `
  CREATE TABLE runtime_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, boot_id TEXT NOT NULL, workspace_id TEXT,
    data TEXT NOT NULL, occurred_at TEXT NOT NULL
  );
  CREATE INDEX runtime_events_time ON runtime_events(occurred_at);
`;

/** A single writer in one entry process, sharing the Runtime store's connection and its transactions. */
export class InstanceEventLog {
  private readonly listeners = new Set<() => void>();
  private readonly retentionMs: number;
  private readonly max: number;
  private readonly now: () => number;
  private wakePending = false;

  constructor(private readonly db: Database, readonly bootId: string, options: InstanceEventLogOptions = {}) {
    this.retentionMs = (options.retentionHours ?? limitValue("events.retention_hours")) * 3_600_000;
    this.max = options.max ?? limitValue("events.max");
    this.now = options.now ?? Date.now;
    this.trim();
  }

  /**
   * Adds an event. Call it inside the transaction that changes the state it describes: both commit or neither
   * does, and subscribers are woken only after the outermost transaction has ended.
   */
  append(event: InstanceEventInput, workspaceId: string | null = "default"): void {
    this.db.query("INSERT INTO runtime_events (type, boot_id, workspace_id, data, occurred_at) VALUES (?, ?, ?, ?, ?)")
      .run(event.type, this.bootId, workspaceId, JSON.stringify(event.data), new Date(this.now()).toISOString());
    this.trim();
    if (this.wakePending) return;
    this.wakePending = true;
    // A transaction runs synchronously, so by this microtask it has committed or rolled back; a subscriber that
    // reads then sees only events that exist.
    queueMicrotask(() => {
      this.wakePending = false;
      for (const listener of [...this.listeners]) listener();
    });
  }

  /** The newest sequence ever assigned, 0 before the first event. Kept across trimming. */
  head(): number {
    const row = this.db.query("SELECT seq FROM sqlite_sequence WHERE name = 'runtime_events'").get() as { seq: number } | null;
    return row?.seq ?? 0;
  }

  /** The events after `after`, oldest first. Throws if some of them were trimmed, or `after` is beyond the newest. */
  read(after: number, limit = 500): RuntimeInstanceEvent[] {
    this.assertReplayable(after);
    const rows = this.db.query("SELECT seq, type, boot_id, workspace_id, data, occurred_at FROM runtime_events WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(after, limit) as EventRow[];
    return rows.map((row) => ({ seq: row.seq, type: row.type, boot_id: row.boot_id, workspace_id: row.workspace_id,
      occurred_at: row.occurred_at, data: JSON.parse(row.data) as unknown }) as RuntimeInstanceEvent);
  }

  /** Every event after `after` is still kept, and `after` names no event that has not happened. */
  assertReplayable(after: number): void {
    const head = this.head();
    const oldest = (this.db.query("SELECT MIN(seq) AS seq FROM runtime_events").get() as { seq: number | null }).seq;
    if (after > head || after < (oldest ?? head + 1) - 1) throw new EventReplayWindowError();
  }

  /** The listener runs, after a commit, when events were added; it reads what it has not yet seen. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private trim(): void {
    const head = this.head();
    this.db.query("DELETE FROM runtime_events WHERE seq <= ?").run(head - this.max);
    const cutoff = new Date(this.now() - this.retentionMs).toISOString();
    this.db.query("DELETE FROM runtime_events WHERE seq <= (SELECT MAX(seq) FROM runtime_events WHERE occurred_at < ?)").run(cutoff);
  }
}
