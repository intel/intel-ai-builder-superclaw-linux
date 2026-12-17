// SPDX-License-Identifier: Apache-2.0
// Runtime-owned execution facts. OpenCode's native sessions are never read from this database.
import { Database } from "bun:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeTurnCreateRequest } from "@superclaw/contracts";
import type { AdapterEvent, AdapterFailure, MessageModel, TurnTokens } from "../adapter/types";
import { logger } from "../log";
import { EVENT_LOG_SCHEMA, InstanceEventLog, type InstanceEventLogOptions } from "./event-log";
import { MEMORY_SCHEMA, MemoryStore, memoryLimits, type MemoryLimits } from "./memory-store";
import { REFERENCE_SCHEMA, ReferenceStore } from "./reference-store";
import { QUEUE_WAIT_SCHEMA, QueueWaitStore } from "./queue-wait-store";
import { limitValue } from "./limits";
import { SCHEDULE_SCHEMA, ScheduleStore, scheduleLimits, type ScheduleLimits } from "./schedule-store";
import { ScheduleConfirmationState, scheduleChoice } from "./schedule-confirmation";
import { migrateRuntime, RUNTIME_FORMAT_VERSION } from "./migrations";

type TurnModel = RuntimeTurnCreateRequest["model"];
type TurnEffort = RuntimeTurnCreateRequest["reasoning_effort"];

const log = logger("runtime");

export type TurnStatus = "accepted" | "running" | "completed" | "failed" | "cancelled" | "interrupted_unconfirmed";
export type Thread = {
  id: string;
  title: string | null;
  handle: string | null;
  createdAt: string;
  updatedAt: string;
  deleting: boolean;
  activeTurnId: string | null;
  /** The schedule this thread belongs to, if it is a schedule thread. */
  scheduleId: string | null;
};
export type Turn = {
  id: string;
  threadId: string;
  input: string;
  /** Workspace-relative paths, in request order; checked at submission only. */
  attachments: readonly string[];
  status: TurnStatus;
  finalReply: string | null;
  error: string | null;
  errorCode: AdapterFailure["code"] | "model_settings_unavailable" | "schedule_time_invalid" | "timeout" | "memory_unavailable" | null;
  model: MessageModel | null;
  tokens: TurnTokens | null;
  createdAt: string;
  finishedAt: string | null;
};
export type ApprovalDecision = "once" | "always" | "deny";
export type Approval = {
  id: string;
  turnId: string;
  agentRef: string | null;
  summary: string;
  toolCallId: string | null;
  permission: string;
  patterns: readonly string[];
  status: "pending" | "answered" | "expired" | "closed";
  decision: ApprovalDecision | null;
  expiresAt: string;
};

export class RuntimeStoreError extends Error {
  constructor(readonly code: "not_found" | "invalid_request" | "invalid_cursor" | "idempotency_mismatch" | "thread_deleting" | "thread_busy" | "trace_cursor_unavailable", message: string) {
    super(message);
  }
}

type ThreadRow = { id: string; title: string | null; handle: string | null; created_at: string; updated_at: string; deleting: number; active_turn_id: string | null; schedule_id: string | null };
type TurnRow = { id: string; thread_id: string; input: string; attachments: string; status: TurnStatus; final_reply: string | null; error: string | null; error_code: Turn["errorCode"]; model: string | null; tokens: string | null; created_at: string; finished_at: string | null };
type IdempotencyRow = { fingerprint: string; turn_id: string };
type ApprovalRow = { id: string; turn_id: string; agent_ref: string | null; summary: string;
  tool_call_id: string | null; permission: string; patterns: string;
  status: Approval["status"]; decision: ApprovalDecision | null; expires_at: string };
export type TracePartRow = { id: string; seq: number; native_ref: string; call_ref: string | null; message_ref: string; agent_ref: string | null;
  message_id: string; message_seq: number; created_at: number; position: number; kind: "text" | "tool";
  role: "user" | "assistant"; delegation_id: string | null; child_ref: string | null };

const threadFrom = (r: ThreadRow): Thread => ({ id: r.id, title: r.title, handle: r.handle, createdAt: r.created_at,
  updatedAt: r.updated_at, deleting: r.deleting !== 0, activeTurnId: r.active_turn_id, scheduleId: r.schedule_id });
const turnFrom = (r: TurnRow): Turn => ({ id: r.id, threadId: r.thread_id, input: r.input, attachments: JSON.parse(r.attachments) as string[],
  status: r.status, finalReply: r.final_reply, error: r.error, errorCode: r.error_code,
  model: r.model === null ? null : JSON.parse(r.model) as MessageModel,
  tokens: r.tokens === null ? null : JSON.parse(r.tokens) as TurnTokens, createdAt: r.created_at, finishedAt: r.finished_at });
const approvalFrom = (r: ApprovalRow): Approval => ({ id: r.id, turnId: r.turn_id, agentRef: r.agent_ref,
  summary: r.summary, toolCallId: r.tool_call_id, permission: r.permission, patterns: JSON.parse(r.patterns) as string[],
  status: r.status, decision: r.decision, expiresAt: r.expires_at });
// An effort joins the compared values only when given, so a request without one matches keys saved before it existed.
const fingerprintFor = (input: string, threadId: string | undefined, model: TurnModel, attachments: readonly string[],
  effort?: TurnEffort): string =>
  createHash("sha256").update(JSON.stringify(effort === undefined ? [input, threadId ?? null, attachments, model]
    : [input, threadId ?? null, attachments, model, effort])).digest("hex");

const SCHEMA_VERSION = RUNTIME_FORMAT_VERSION;

export type RuntimeStoreOptions = {
  /** The boot that stamps the events this store appends; a random one if omitted. */
  bootId?: string;
  /** Clock of the schedules, the event log and the short-term memory. */
  now?: () => number;
  events?: Omit<InstanceEventLogOptions, "now">;
  schedules?: Partial<ScheduleLimits>;
  /** The instance's time zone, for the local time of the notes in a memory snapshot. */
  timeZone?: string;
  memory?: Partial<MemoryLimits>;
};

/** A single writer in one entry process; call close before releasing the home directory. */
export class RuntimeStore {
  private readonly db: Database;
  /** State changes of the instance, appended in the transaction of the change itself. */
  readonly events: InstanceEventLog;
  readonly schedules: ScheduleStore;
  /** The notes of the workspace, its memory switch, and the snapshot each thread keeps. */
  readonly memory: MemoryStore;
  readonly scheduleConfirmation: ScheduleConfirmationState;
  /** Artifacts and citations of the turns. */
  readonly references: ReferenceStore;
  readonly queueWaits: QueueWaitStore;

  constructor(home: string, options: RuntimeStoreOptions = {}) {
    mkdirSync(join(home, "runtime"), { recursive: true });
    this.db = new Database(join(home, "runtime", "runtime.db"), { create: true });
    try {
      this.db.exec("PRAGMA foreign_keys = ON");
      this.db.exec("PRAGMA journal_mode = WAL");
      if (migrateRuntime(this.db)) this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE threads (
            id TEXT PRIMARY KEY, title TEXT, handle TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            deleting INTEGER NOT NULL DEFAULT 0,
            memory_snapshot TEXT, memory_snapshot_at TEXT, memory_snapshot_stale TEXT
          );
          CREATE INDEX threads_recent ON threads(updated_at DESC, id DESC);
          CREATE TABLE turns (
            id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            input TEXT NOT NULL, attachments TEXT NOT NULL, status TEXT NOT NULL, final_reply TEXT, error TEXT, error_code TEXT, model TEXT, tokens TEXT,
            created_at TEXT NOT NULL, finished_at TEXT, boot_id TEXT NOT NULL,
            trimmed INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX turns_thread_status ON turns(thread_id, status);
          CREATE TABLE idempotency (
            route TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
            thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            PRIMARY KEY (route, key)
          );
          CREATE TABLE approvals (
            id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            agent_ref TEXT, summary TEXT NOT NULL, tool_call_id TEXT, permission TEXT NOT NULL, patterns TEXT NOT NULL, status TEXT NOT NULL,
            decision TEXT, expires_at TEXT NOT NULL
          );
          CREATE INDEX approvals_turn_status ON approvals(turn_id, status);
          CREATE TABLE trace_messages (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            native_ref TEXT NOT NULL, agent_ref TEXT, id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL,
            delegation_call_ref TEXT, UNIQUE(turn_id, native_ref)
          );
          CREATE INDEX trace_messages_native ON trace_messages(native_ref);
          CREATE TABLE trace_parts (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
            turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            message_seq INTEGER NOT NULL REFERENCES trace_messages(seq) ON DELETE CASCADE,
            native_ref TEXT NOT NULL, position INTEGER NOT NULL, kind TEXT NOT NULL, call_ref TEXT,
            UNIQUE(turn_id, native_ref)
          );
          CREATE INDEX trace_parts_message ON trace_parts(message_seq, position);
          CREATE TABLE public_refs (
            turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            kind TEXT NOT NULL, native_ref TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
            PRIMARY KEY (turn_id, kind, native_ref)
          );
          CREATE TABLE history_cursors (
            id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            native_cursor TEXT, part_offset INTEGER NOT NULL, anchor_ref TEXT
          );
          CREATE TABLE history_refs (
            thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            native_ref TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
            PRIMARY KEY (thread_id, native_ref)
          );
          CREATE TABLE history_message_owners (
            thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            native_ref TEXT NOT NULL, turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            PRIMARY KEY (thread_id, native_ref)
          );
          CREATE TABLE trace_agents (
            thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            native_ref TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(thread_id, native_ref)
          );
          CREATE TABLE trace_delegations (
            id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
            call_ref TEXT NOT NULL, parent_call_ref TEXT, child_ref TEXT NOT NULL,
            UNIQUE(turn_id, call_ref)
          );
          ${EVENT_LOG_SCHEMA}
          ${SCHEDULE_SCHEMA}
          ${MEMORY_SCHEMA}
          ${REFERENCE_SCHEMA}
          ${QUEUE_WAIT_SCHEMA}
          CREATE INDEX threads_handle ON threads(handle) WHERE handle IS NOT NULL;
          PRAGMA user_version = ${SCHEMA_VERSION};
        `);
      })();
      const now = options.now ?? Date.now;
      this.events = new InstanceEventLog(this.db, options.bootId ?? randomUUID(), { ...options.events, now });
      this.schedules = new ScheduleStore(this.db, this.events, now, scheduleLimits(options.schedules), (id) => this.getTurn(id));
      this.memory = new MemoryStore(this.db, now, memoryLimits(options.memory), options.timeZone);
      this.memory.purgeExpired();
      this.references = new ReferenceStore(this.db);
      this.queueWaits = new QueueWaitStore(this.db, (turnId, nativeRef) => {
        const turn = this.getTurn(turnId);
        return turn ? this.traceAgent(turn.threadId, nativeRef) : null;
      }, limitValue("trace.queue_waits_per_turn"));
      this.scheduleConfirmation = new ScheduleConfirmationState(home);
      // Refuse an inconsistent layout; never replace existing execution facts.
      const tables = this.db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
        'trace_messages', 'trace_parts', 'trace_agents', 'trace_delegations', 'public_refs', 'history_cursors', 'history_refs',
        'history_message_owners', 'external_artifacts', 'artifact_truncations', 'queue_waits')`).all();
      if (tables.length !== 11) throw new Error("Runtime database unsupported_format; see the user guide, Upgrades and data versions");
      // A secondary query index changes neither stored facts nor format; ensure it for fresh and existing stores.
      this.db.exec("CREATE INDEX IF NOT EXISTS history_message_owners_thread_turn ON history_message_owners(thread_id, turn_id)");
      // A previous entry cannot confirm whether its in-flight work completed. Never resume it.
      const interrupted = this.db.transaction(() => {
        const now = new Date().toISOString();
        // The same holds for an unattended run that the restart ends.
        const unattended = this.db.query(`SELECT DISTINCT thread_id FROM turns WHERE status IN ('accepted', 'running')
          AND id IN (SELECT turn_id FROM schedule_runs WHERE turn_id IS NOT NULL)`).all() as { thread_id: string }[];
        for (const row of unattended) this.memory.markStale(row.thread_id, "unattended_ended");
        this.db.query(`UPDATE threads SET updated_at = ?
          WHERE id IN (SELECT thread_id FROM turns WHERE status IN ('accepted', 'running'))`).run(now);
        const changed = this.db.query(`UPDATE turns SET status = 'interrupted_unconfirmed', finished_at = ?
          WHERE status IN ('accepted', 'running')`).run(now).changes;
        this.db.exec("UPDATE approvals SET status = 'closed' WHERE status = 'pending'");
        this.queueWaits.closeOpen(now);
        // The runs of those turns end with them, and a run still queued cannot start now.
        const runs = this.schedules.recoverRuns();
        return { changed, runs };
      })();
      if (interrupted.changed > 0) log.warn("store.turns_interrupted", { count: interrupted.changed });
      if (interrupted.runs > 0) log.warn("schedule.runs_recovered", { count: interrupted.runs });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  createThread(title: string | null = null): Thread {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.db.query("INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, title, createdAt, createdAt);
    return { id, title, handle: null, createdAt, updatedAt: createdAt, deleting: false, activeTurnId: null, scheduleId: null };
  }

  /** Keeps updated_at so list ordering and cursors do not move. */
  setTitleIfUnset(threadId: string, title: string): void {
    this.db.query("UPDATE threads SET title = ? WHERE id = ? AND title IS NULL AND deleting = 0").run(title, threadId);
  }

  renameThread(id: string, title: string): Thread {
    return this.db.transaction(() => {
      const state = this.db.query("SELECT deleting FROM threads WHERE id = ?").get(id) as { deleting: number } | null;
      if (!state) throw new RuntimeStoreError("not_found", "Thread not found");
      if (state.deleting) throw new RuntimeStoreError("thread_deleting", "Thread is being deleted");
      const before = this.getThread(id)!;
      if (before.scheduleId !== null) {
        throw new RuntimeStoreError("invalid_request", "A schedule thread must be renamed through its schedule");
      }
      if (before.title !== title) {
        this.db.query("UPDATE threads SET title = ? WHERE id = ? AND deleting = 0").run(title, id);
        log.info("thread.renamed", { thread_id: id });
      }
      return this.getThread(id)!;
    })();
  }

  getThread(id: string): Thread | null {
    const row = this.db.query(`SELECT h.id, h.title, h.handle, h.created_at, h.updated_at, h.deleting,
      (SELECT t.id FROM turns t WHERE t.thread_id = h.id AND t.status IN ('accepted', 'running') LIMIT 1) AS active_turn_id,
      (SELECT s.id FROM schedules s WHERE s.thread_id = h.id) AS schedule_id
      FROM threads h WHERE h.id = ? AND h.deleting = 0`).get(id) as ThreadRow | null;
    return row ? threadFrom(row) : null;
  }

  listThreads(limit: number, after?: string): { items: Thread[]; nextCursor: string | null } {
    let anchor: { updatedAt: string; id: string } | null = null;
    if (after) {
      if (after.length > 1024) throw new RuntimeStoreError("invalid_cursor", "Invalid thread cursor");
      try {
        const decoded = JSON.parse(Buffer.from(after, "base64url").toString("utf8")) as unknown;
        if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== "string" ||
            !Number.isFinite(Date.parse(decoded[0])) || typeof decoded[1] !== "string" || !/^[0-9a-f-]{36}$/.test(decoded[1])) throw new Error("bad cursor");
        anchor = { updatedAt: decoded[0], id: decoded[1] };
      } catch { throw new RuntimeStoreError("invalid_cursor", "Invalid thread cursor"); }
    }
    const rows = this.db.query(`SELECT h.id, h.title, h.handle, h.created_at, h.updated_at, h.deleting,
      (SELECT t.id FROM turns t WHERE t.thread_id = h.id AND t.status IN ('accepted', 'running') LIMIT 1) AS active_turn_id,
      (SELECT s.id FROM schedules s WHERE s.thread_id = h.id) AS schedule_id
      FROM threads h WHERE h.deleting = 0 AND (? IS NULL OR (h.updated_at, h.id) < (?, ?))
      ORDER BY h.updated_at DESC, h.id DESC LIMIT ?`).all(anchor?.updatedAt ?? null, anchor?.updatedAt ?? null, anchor?.id ?? null, limit + 1) as ThreadRow[];
    const items = rows.slice(0, limit).map(threadFrom);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.updatedAt, last.id])).toString("base64url") : null };
  }

  /** A handle is opaque to Runtime and must be durable before the adapter receives a prompt. */
  saveHandle(threadId: string, handle: string): void {
    // Creation can finish after deletion was marked. Persist the handle so deletion can
    // retry after a crash rather than orphaning a native session.
    const result = this.db.query("UPDATE threads SET handle = ? WHERE id = ? AND handle IS NULL").run(handle, threadId);
    if (result.changes === 0) throw new RuntimeStoreError("not_found", "Thread not found");
  }

  /** The thread an Adapter's native handle belongs to. */
  threadIdByHandle(handle: string): string | null {
    return (this.db.query("SELECT id FROM threads WHERE handle = ? AND deleting = 0").get(handle) as { id: string } | null)?.id ?? null;
  }

  getTurn(id: string): Turn | null {
    const row = this.db.query(`SELECT t.id, t.thread_id, t.input, t.attachments, t.status, t.final_reply, t.error, t.error_code, t.model, t.tokens, t.created_at, t.finished_at
      FROM turns t JOIN threads h ON h.id = t.thread_id WHERE t.id = ? AND h.deleting = 0`).get(id) as TurnRow | null;
    return row ? turnFrom(row) : null;
  }

  hasScheduleCancellationAfter(threadId: string, proposalTurn: string): boolean {
    const rows = this.db.query(`SELECT t.input FROM turns t
      WHERE t.thread_id = ? AND t.rowid > (SELECT rowid FROM turns WHERE id = ?) AND t.finished_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.turn_id = t.id)`)
      .all(threadId, proposalTurn) as { input: string }[];
    return rows.some((row) => scheduleChoice(row.input)?.kind === "cancel");
  }

  /** Shared, durable public identity for native messages, parts and calls. Never return the native reference. */
  publicRef(turnId: string, kind: string, nativeRef: string): string {
    this.db.query("INSERT OR IGNORE INTO public_refs VALUES (?, ?, ?, ?)").run(turnId, kind, nativeRef, randomUUID());
    const row = this.db.query("SELECT id FROM public_refs WHERE turn_id = ? AND kind = ? AND native_ref = ?")
      .get(turnId, kind, nativeRef) as { id: string } | null;
    if (!row) throw new Error("Public reference has no owner");
    return row.id;
  }

  historyRef(threadId: string, nativeRef: string): string {
    this.db.query("INSERT OR IGNORE INTO history_refs VALUES (?, ?, ?)").run(threadId, nativeRef, randomUUID());
    const row = this.db.query("SELECT id FROM history_refs WHERE thread_id = ? AND native_ref = ?")
      .get(threadId, nativeRef) as { id: string } | null;
    if (!row) throw new Error("History reference has no owner");
    return row.id;
  }

  historyTurn(threadId: string, nativeMessageRef: string): string | null {
    const traced = this.db.query(`SELECT m.turn_id FROM trace_messages m JOIN turns t ON t.id = m.turn_id
      WHERE t.thread_id = ? AND m.native_ref = ? LIMIT 1`).get(threadId, nativeMessageRef) as { turn_id: string } | null;
    if (traced) return traced.turn_id;
    const row = this.db.query("SELECT turn_id AS id FROM history_message_owners WHERE thread_id = ? AND native_ref = ?")
      .get(threadId, nativeMessageRef) as { id: string } | null;
    return row?.id ?? null;
  }

  /** A turn's input is its first recorded root user message; later ones are native replays or continuation prompts after compaction. */
  historyInputRef(threadId: string, turnId: string): string | null {
    const row = this.db.query("SELECT native_ref FROM history_message_owners WHERE thread_id = ? AND turn_id = ? ORDER BY rowid LIMIT 1")
      .get(threadId, turnId) as { native_ref: string } | null;
    return row?.native_ref ?? null;
  }

  rootMessageId(turnId: string): string {
    const row = this.db.query("SELECT id FROM trace_messages WHERE turn_id = ? AND native_ref = 'runtime-input'")
      .get(turnId) as { id: string } | null;
    if (!row) throw new Error("Turn has no root input message");
    return row.id;
  }

  historyBookmark(threadId: string, id: string): { nativeCursor: string | null; offset: number; anchorRef: string | null } | null {
    const row = this.db.query("SELECT native_cursor, part_offset, anchor_ref FROM history_cursors WHERE id = ? AND thread_id = ?")
      .get(id, threadId) as { native_cursor: string | null; part_offset: number; anchor_ref: string | null } | null;
    return row && { nativeCursor: row.native_cursor, offset: row.part_offset, anchorRef: row.anchor_ref };
  }

  /** A mid-message bookmark keeps its message's native ref, because newer messages can shift what its native cursor reads. */
  saveHistoryBookmark(threadId: string, id: string, nativeCursor: string | null, offset: number, anchorRef: string | null): void {
    this.db.query(`INSERT INTO history_cursors (id, thread_id, native_cursor, part_offset, anchor_ref) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET native_cursor = excluded.native_cursor, part_offset = excluded.part_offset, anchor_ref = excluded.anchor_ref`)
      .run(id, threadId, nativeCursor, offset, anchorRef);
  }

  /** The `trace_agents` id of a native agent ref in the thread, created when absent; the caller holds a transaction. */
  private traceAgent(threadId: string, nativeRef: string): string {
    const agent = this.db.query("SELECT id FROM trace_agents WHERE thread_id = ? AND native_ref = ?").get(threadId, nativeRef) as { id: string } | null;
    if (agent) return agent.id;
    const id = randomUUID();
    this.db.query("INSERT INTO trace_agents VALUES (?, ?, ?)").run(threadId, nativeRef, id);
    return id;
  }

  /** Persist facts before acknowledging an Adapter event; never expose native references. */
  recordTrace(turnId: string, event: Extract<AdapterEvent, { type: "trace.part" | "trace.delegation" }>): void {
    this.db.transaction(() => {
      const turn = this.getTurn(turnId);
      if (!turn || turn.status !== "running") return;
      if (event.type === "trace.delegation") {
        const childRef = this.traceAgent(turn.threadId, event.childRef);
        const existing = this.db.query("SELECT child_ref, parent_call_ref FROM trace_delegations WHERE turn_id = ? AND call_ref = ?")
          .get(turnId, event.callRef) as { child_ref: string; parent_call_ref: string | null } | null;
        if (existing && (existing.child_ref !== childRef || existing.parent_call_ref !== event.parentDelegationCallRef)) {
          throw new Error("Conflicting trace delegation");
        }
        if (!existing) this.db.query(`INSERT INTO trace_delegations (id, turn_id, call_ref, parent_call_ref, child_ref)
          VALUES (?, ?, ?, ?, ?)`).run(randomUUID(), turnId, event.callRef, event.parentDelegationCallRef, childRef);
        return;
      }
      // Link the actual native root user message to Runtime's synthetic input without copying its body.
      if (event.role === "user" && event.delegationCallRef === null) {
        const owner = this.db.query("SELECT turn_id FROM history_message_owners WHERE thread_id = ? AND native_ref = ?")
          .get(turn.threadId, event.messageRef) as { turn_id: string } | null;
        if (owner && owner.turn_id !== turnId) throw new Error("Conflicting history message owner");
        this.db.query("INSERT OR IGNORE INTO history_message_owners VALUES (?, ?, ?)").run(turn.threadId, event.messageRef, turnId);
        return;
      }
      if (!Number.isFinite(event.createdAt) || !Number.isInteger(event.position) || event.position < 0) throw new Error("Invalid trace part order");
      let message = this.db.query("SELECT seq FROM trace_messages WHERE turn_id = ? AND native_ref = ?")
        .get(turnId, event.messageRef) as { seq: number } | null;
      if (!message) {
        this.db.query(`INSERT INTO trace_messages (turn_id, native_ref, agent_ref, id, role, created_at, delegation_call_ref)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(turnId, event.messageRef, event.agentRef,
          this.publicRef(turnId, "message", event.messageRef), event.role, event.createdAt, event.delegationCallRef);
        message = this.db.query("SELECT seq FROM trace_messages WHERE turn_id = ? AND native_ref = ?")
          .get(turnId, event.messageRef) as { seq: number };
      }
      const previous = this.db.query("SELECT message_seq FROM trace_parts WHERE turn_id = ? AND native_ref = ?")
        .get(turnId, event.partRef) as { message_seq: number } | null;
      if (previous && previous.message_seq !== message.seq) throw new Error("Conflicting trace part owner");
      this.db.query(`INSERT INTO trace_parts (id, turn_id, message_seq, native_ref, position, kind, call_ref) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(turn_id, native_ref) DO UPDATE SET position = excluded.position, kind = excluded.kind, call_ref = excluded.call_ref`)
        .run(this.publicRef(turnId, "part", event.partRef), turnId, message.seq, event.partRef, event.position, event.content.type,
          event.content.type === "tool" ? event.content.callRef : null);
    })();
  }

  trace(turnId: string, delegationId: string | null, limit: number, cursor?: string): { rows: TracePartRow[]; nextCursor: string | null } | null {
    const turn = this.getTurn(turnId);
    if (!turn) return null;
    let scope: string | null = null;
    if (delegationId) {
      const delegation = this.db.query("SELECT call_ref FROM trace_delegations WHERE turn_id = ? AND id = ?")
        .get(turnId, delegationId) as { call_ref: string } | null;
      if (!delegation) return null;
      scope = delegation.call_ref;
    }
    const select = `SELECT p.id, p.seq, p.native_ref, p.call_ref, m.native_ref AS message_ref, m.agent_ref, m.id AS message_id,
      m.seq AS message_seq, m.created_at, p.position, p.kind, m.role, d.id AS delegation_id, d.child_ref
      FROM trace_parts p JOIN trace_messages m ON m.seq = p.message_seq
      LEFT JOIN trace_delegations d ON d.turn_id = p.turn_id AND d.call_ref = p.call_ref
      WHERE p.turn_id = ? AND m.delegation_call_ref IS ?`;
    let after: TracePartRow | null = null;
    if (cursor) {
      after = this.db.query(`${select} AND p.id = ?`).get(turnId, scope, cursor) as TracePartRow | null;
      if (!after) throw new RuntimeStoreError("trace_cursor_unavailable", "Trace cursor is unavailable");
    }
    const rows = this.db.query(`${select} ${after ? `AND (m.created_at, m.seq, p.position, p.seq) > (?, ?, ?, ?)` : ""}
      ORDER BY m.created_at, m.seq, p.position, p.seq LIMIT ?`)
      .all(turnId, scope, ...(after ? [after.created_at, after.message_seq, after.position, after.seq] : []), limit + 1) as TracePartRow[];
    return { rows: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
  }

  /**
   * The native agent ref of a delegation's child, the delegation's native start message (the first user message recorded
   * for it) and those of the thread's other delegations to the same child; null when the delegation is unknown, `start`
   * null before its input is recorded.
   */
  delegationStarts(turnId: string, delegationId: string): { child: string; start: string | null; others: string[] } | null {
    const delegation = this.db.query(`SELECT d.child_ref, t.thread_id, a.native_ref FROM trace_delegations d JOIN turns t ON t.id = d.turn_id
      JOIN trace_agents a ON a.thread_id = t.thread_id AND a.id = d.child_ref
      WHERE d.turn_id = ? AND d.id = ?`).get(turnId, delegationId) as { child_ref: string; thread_id: string; native_ref: string } | null;
    if (!delegation) return null;
    const rows = this.db.query(`SELECT d.id, (SELECT m.native_ref FROM trace_messages m WHERE m.turn_id = d.turn_id
        AND m.delegation_call_ref = d.call_ref AND m.role = 'user' ORDER BY m.created_at, m.seq LIMIT 1) AS start
      FROM trace_delegations d JOIN turns t ON t.id = d.turn_id WHERE t.thread_id = ? AND d.child_ref = ?`)
      .all(delegation.thread_id, delegation.child_ref) as { id: string; start: string | null }[];
    return { child: delegation.native_ref, start: rows.find((row) => row.id === delegationId)?.start ?? null,
      others: rows.flatMap((row) => row.id !== delegationId && row.start !== null ? [row.start] : []) };
  }

  addApproval(turnId: string, summary: string, agentRef: string | null, expiresAt: string,
    permission: string, patterns: readonly string[], callRef: string | null): Approval | null {
    return this.db.transaction(() => {
      const id = randomUUID();
      const result = this.db.query(`INSERT INTO approvals (id, turn_id, agent_ref, summary, tool_call_id, permission, patterns, status, expires_at)
        SELECT ?, t.id, ?, ?, ?, ?, ?, 'pending', ? FROM turns t JOIN threads h ON h.id = t.thread_id
        WHERE t.id = ? AND t.status = 'running' AND h.deleting = 0`).run(id, agentRef, summary,
          callRef ? this.publicRef(turnId, "call", callRef) : null, permission, JSON.stringify(patterns), expiresAt, turnId);
      const approval = result.changes ? this.getApproval(turnId, id) : null;
      if (approval) this.schedules.approval("requested", approval, this.getTurn(turnId)!.threadId); // the insert needed a live turn
      return approval;
    })();
  }

  getApproval(turnId: string, id: string): Approval | null {
    const row = this.db.query(`SELECT a.* FROM approvals a JOIN turns t ON t.id = a.turn_id
      JOIN threads h ON h.id = t.thread_id WHERE a.turn_id = ? AND a.id = ? AND h.deleting = 0`)
      .get(turnId, id) as ApprovalRow | null;
    return row ? approvalFrom(row) : null;
  }

  /** Every approval of the turn in any status, in order of creation. */
  turnApprovals(turnId: string): Approval[] {
    return (this.db.query("SELECT * FROM approvals WHERE turn_id = ? ORDER BY rowid").all(turnId) as ApprovalRow[]).map(approvalFrom);
  }

  pendingApprovals(turnId: string): Approval[] {
    return (this.db.query(`SELECT a.* FROM approvals a JOIN turns t ON t.id = a.turn_id
      JOIN threads h ON h.id = t.thread_id WHERE a.turn_id = ? AND a.status = 'pending'
      AND t.status = 'running' AND h.deleting = 0 ORDER BY a.expires_at, a.id`).all(turnId) as ApprovalRow[]).map(approvalFrom);
  }

  resolveApproval(turnId: string, id: string, status: "answered" | "expired", decision: ApprovalDecision): boolean {
    return this.db.transaction(() => {
      const resolved = this.db.query(`UPDATE approvals SET status = ?, decision = ? WHERE id = ? AND turn_id = ? AND status = 'pending'
        AND EXISTS (SELECT 1 FROM turns t JOIN threads h ON h.id = t.thread_id
          WHERE t.id = approvals.turn_id AND t.status = 'running' AND h.deleting = 0)`)
        .run(status, decision, id, turnId).changes === 1;
      const approval = resolved ? this.getApproval(turnId, id) : null;
      if (approval) this.schedules.approval(status === "answered" ? "resolved" : "expired", approval, this.getTurn(turnId)!.threadId);
      return resolved;
    })();
  }

  turnIds(threadId: string): string[] {
    return (this.db.query("SELECT id FROM turns WHERE thread_id = ?").all(threadId) as { id: string }[]).map((row) => row.id);
  }

  /** The Adapter may begin only after the accepted turn (and any native handle) is durable. */
  startTurn(id: string): boolean {
    return this.db.transaction(() => {
      const started = this.db.query(`UPDATE turns SET status = 'running' WHERE id = ? AND status = 'accepted'
        AND EXISTS (SELECT 1 FROM threads WHERE threads.id = turns.thread_id AND deleting = 0)`)
        .run(id).changes === 1;
      if (started) this.schedules.turnStarted(this.getTurn(id)!); // the update needed a live thread
      return started;
    })();
  }

  /** Lookup precedes thread validation: retrying a new conversation needs no thread id. */
  replay(input: string, threadId: string | undefined, model: TurnModel, route: string, key: string, attachments: readonly string[] = [],
    effort?: TurnEffort): Turn | null {
    const existing = this.db.query("SELECT fingerprint, turn_id FROM idempotency WHERE route = ? AND key = ?")
      .get(route, key) as IdempotencyRow | null;
    if (!existing) return null;
    if (existing.fingerprint !== fingerprintFor(input, threadId, model, attachments, effort)) throw new RuntimeStoreError("idempotency_mismatch", "Key used for a different request");
    const turn = this.getTurn(existing.turn_id);
    if (!turn) throw new RuntimeStoreError("not_found", "Thread is being deleted");
    return turn;
  }

  register(input: string, threadId: string | undefined, model: TurnModel, route: string, key: string, bootId: string,
    attachments: readonly string[] = [], effort?: TurnEffort): { turn: Turn; repeated: boolean } {
    if ((!input.trim() && !attachments.length) || !key || !route) throw new Error("input or attachments, route and idempotency key are required");
    const fingerprint = fingerprintFor(input, threadId, model, attachments, effort);
    return this.db.transaction(() => {
      const existing = this.replay(input, threadId, model, route, key, attachments, effort);
      if (existing) return { turn: existing, repeated: true };
      const id = threadId ?? this.createThread().id;
      const turnId = this.insertTurn(id, input, attachments, bootId);
      this.db.query("INSERT INTO idempotency (route, key, fingerprint, thread_id, turn_id) VALUES (?, ?, ?, ?, ?)")
        .run(route, key, fingerprint, id, turnId);
      const turn = this.getTurn(turnId);
      if (!turn) throw new Error("Registered turn could not be read");
      return { turn, repeated: false };
    })();
  }

  /**
   * Registers the turn of a scheduled run in the schedule thread. The run moves from queued to executing, and the turn's
   * event is appended, in the same transaction. Throws `thread_busy` if the thread has an active turn.
   */
  registerScheduled(input: string, threadId: string, runId: string, bootId: string): Turn {
    return this.db.transaction(() => {
      const turn = this.getTurn(this.insertTurn(threadId, input, [], bootId));
      if (!turn) throw new Error("Registered turn could not be read");
      this.schedules.turnAccepted(turn, runId);
      return turn;
    })();
  }

  /** The thread must exist, not be deleting and have no active turn; the turn is accepted with its root input message. */
  private insertTurn(threadId: string, input: string, attachments: readonly string[], bootId: string): string {
    const thread = this.db.query("SELECT deleting FROM threads WHERE id = ?").get(threadId) as { deleting: number } | null;
    if (!thread) throw new RuntimeStoreError("not_found", "Thread not found");
    if (thread.deleting) throw new RuntimeStoreError("thread_deleting", "Thread is being deleted");
    if (this.db.query("SELECT id FROM turns WHERE thread_id = ? AND status IN ('accepted', 'running') LIMIT 1").get(threadId)) {
      throw new RuntimeStoreError("thread_busy", "Thread already has an active turn");
    }
    const turnId = randomUUID();
    const now = new Date().toISOString();
    this.db.query(`INSERT INTO turns (id, thread_id, input, attachments, status, created_at, boot_id)
      VALUES (?, ?, ?, ?, 'accepted', ?, ?)`).run(turnId, threadId, input, JSON.stringify(attachments), now, bootId);
    this.db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId);
    const message = this.db.query(`INSERT INTO trace_messages (turn_id, native_ref, id, role, created_at)
      VALUES (?, 'runtime-input', ?, 'user', ?)`).run(turnId, randomUUID(), Date.parse(now));
    this.db.query(`INSERT INTO trace_parts (id, turn_id, message_seq, native_ref, position, kind)
      VALUES (?, ?, ?, 'runtime-input-part', 0, 'text')`).run(randomUUID(), turnId, message.lastInsertRowid);
    return turnId;
  }

  /** Late outcomes after deletion or recovery cannot recreate or overwrite the old turn. */
  finish(id: string, status: "completed" | "failed" | "cancelled", finalReply: string | null,
    error: string | null, errorCode: Turn["errorCode"], model: MessageModel | null = null, tokens: TurnTokens | null = null,
    finalMessageId: string | null = null): boolean {
    if (status === "completed" ? finalReply === null || error !== null || errorCode !== null :
      status === "failed" ? !error || !errorCode : finalReply !== null || errorCode !== null) {
      throw new Error("Invalid terminal outcome");
    }
    return this.db.transaction(() => {
      const finishedAt = new Date().toISOString();
      const updated = this.db.query(`UPDATE turns SET status = ?, final_reply = ?, error = ?, error_code = ?, model = ?, tokens = ?, finished_at = ?
        WHERE id = ? AND status IN ('accepted', 'running')
        AND EXISTS (SELECT 1 FROM threads WHERE threads.id = turns.thread_id AND deleting = 0)`)
        .run(status, finalReply, error, errorCode, model === null ? null : JSON.stringify(model),
          tokens === null ? null : JSON.stringify(tokens), finishedAt, id).changes === 1;
      if (updated) {
        this.db.query("UPDATE approvals SET status = 'closed' WHERE turn_id = ? AND status = 'pending'").run(id);
        this.db.query("UPDATE threads SET updated_at = ? WHERE id = (SELECT thread_id FROM turns WHERE id = ?)").run(finishedAt, id);
        const turn = this.getTurn(id)!; // the update needed a live thread
        this.schedules.turnFinished(turn, finalMessageId);
        // The snapshot of an unattended run says it cannot change the notes: the thread's next turn must not reuse it, however the run ended.
        if (this.schedules.runOfTurn(id)) this.memory.markStale(turn.threadId, "unattended_ended");
      }
      return updated;
    })();
  }

  /**
   * Where to cut a schedule thread's native conversation so that only its latest `keep` turns stay in the agent's context:
   * before the start of the oldest kept turn. Null if the thread is no schedule thread, is busy, or has no turn left to cut.
   * The cut is a turn's `created_at`, the wall clock, because the Adapter compares it with the times of the agent's own messages.
   */
  trimBoundary(threadId: string, keep: number): { before: number; turnIds: string[] } | null {
    const thread = this.getThread(threadId);
    if (!thread?.scheduleId || thread.activeTurnId) return null;
    const oldestKept = this.db.query("SELECT created_at FROM turns WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?")
      .get(threadId, keep - 1) as { created_at: string } | null;
    if (!oldestKept) return null;
    const rows = this.db.query("SELECT id FROM turns WHERE thread_id = ? AND trimmed = 0 AND created_at < ?")
      .all(threadId, oldestKept.created_at) as { id: string }[];
    return rows.length ? { before: Date.parse(oldestKept.created_at), turnIds: rows.map((row) => row.id) } : null;
  }

  /** The Adapter removed these turns from the agent's context: their trace is gone, the turns and their results stay. */
  markTrimmed(turnIds: readonly string[]): void {
    this.db.transaction(() => {
      for (const id of turnIds) this.db.query("UPDATE turns SET trimmed = 1 WHERE id = ?").run(id);
    })();
  }

  turnTrimmed(id: string): boolean {
    return (this.db.query("SELECT trimmed FROM turns WHERE id = ?").get(id) as { trimmed: number } | null)?.trimmed === 1;
  }

  /**
   * Deletes the turns of schedule threads that were removed from the agent's context and finished before `finishedBefore`,
   * except those a kept run record names. Returns how many were deleted.
   */
  deleteExpiredTurns(finishedBefore: string): number {
    return this.db.query(`DELETE FROM turns WHERE trimmed = 1 AND finished_at IS NOT NULL AND finished_at < ?
      AND thread_id IN (SELECT thread_id FROM schedules)
      AND id NOT IN (SELECT turn_id FROM schedule_runs WHERE turn_id IS NOT NULL)`).run(finishedBefore).changes;
  }

  /** Persist deletion intent before asking the Adapter to cancel/delete its native tree. */
  markDeleting(id: string): string | null {
    return this.db.transaction(() => {
      const row = this.db.query("SELECT handle, deleting FROM threads WHERE id = ?").get(id) as { handle: string | null; deleting: number } | null;
      if (!row) throw new RuntimeStoreError("not_found", "Thread not found");
      this.db.query("UPDATE threads SET deleting = 1 WHERE id = ?").run(id);
      // Only the first marking is a change; a retried deletion finds it already made.
      if (row.deleting === 0) this.schedules.threadDeleting(id);
      return row.handle;
    })();
  }

  deletingThreads(): { id: string; handle: string | null }[] {
    return this.db.query("SELECT id, handle FROM threads WHERE deleting = 1").all() as { id: string; handle: string | null }[];
  }

  /** Only call after the Adapter confirms native deletion (including descendants). */
  completeDeletion(id: string): void {
    const result = this.db.query("DELETE FROM threads WHERE id = ? AND deleting = 1").run(id);
    if (result.changes === 0) throw new RuntimeStoreError("not_found", "Thread is not being deleted");
  }
}
