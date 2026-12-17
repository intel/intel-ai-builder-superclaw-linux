// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeStore, RuntimeStoreError } from "./store";

const homes: string[] = [];
function home(): string {
  const path = mkdtempSync(join(tmpdir(), "runtime-store-"));
  homes.push(path);
  return path;
}
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });

test("registers a new conversation once and persists the reply across restart", () => {
  const path = home();
  const store = new RuntimeStore(path);
  const { turn, repeated } = store.register("hello", undefined, "auto", "turns.create", "key", "boot-1");
  expect(repeated).toBe(false);
  expect(store.getThread(turn.threadId)?.handle).toBeNull();
  expect(store.startTurn(turn.id)).toBe(true);
  expect(store.getThread(turn.threadId)?.activeTurnId).toBe(turn.id);
  expect(store.startTurn(turn.id)).toBe(false);
  const again = store.register("hello", undefined, "auto", "turns.create", "key", "boot-1");
  expect(again).toEqual({ turn: { ...turn, status: "running" }, repeated: true });
  expect(store.finish(turn.id, "completed", "full reply", null, null)).toBe(true);
  store.close();

  const restored = new RuntimeStore(path);
  expect(restored.getTurn(turn.id)).toMatchObject({ status: "completed", finalReply: "full reply" });
  expect(restored.register("hello", undefined, "auto", "turns.create", "key", "boot-2").turn.id).toBe(turn.id);
  expect(() => restored.register("different", undefined, "auto", "turns.create", "key", "boot-2"))
    .toThrow(new RuntimeStoreError("idempotency_mismatch", "Key used for a different request"));
  restored.close();
});

test("explicit thread id is part of fingerprint and invalid threads do not leave records", () => {
  const store = new RuntimeStore(home());
  expect(() => store.register("hello", "missing", "auto", "turns.create", "k", "boot"))
    .toThrow(new RuntimeStoreError("not_found", "Thread not found"));
  const thread = store.createThread();
  const { turn } = store.register("hello", thread.id, "auto", "turns.create", "k", "boot");
  expect(turn.threadId).toBe(thread.id);
  expect(store.getThread(thread.id)?.activeTurnId).toBe(turn.id);
  expect(store.listThreads(10).items.find((item) => item.id === thread.id)?.activeTurnId).toBe(turn.id);
  expect(() => store.register("second", thread.id, "auto", "turns.create", "another", "boot"))
    .toThrow(new RuntimeStoreError("thread_busy", "Thread already has an active turn"));
  expect(store.finish(turn.id, "completed", "done", null, null)).toBe(true);
  expect(store.getThread(thread.id)?.activeTurnId).toBeNull();
  expect(store.register("second", thread.id, "auto", "turns.create", "another", "boot").turn.threadId).toBe(thread.id);
  expect(() => store.register("hello", undefined, "auto", "turns.create", "k", "boot"))
    .toThrow(new RuntimeStoreError("idempotency_mismatch", "Key used for a different request"));
  store.close();
});

test("attachments keep their order, survive restart and are part of the idempotency fingerprint", () => {
  const path = home();
  const store = new RuntimeStore(path);
  const { turn } = store.register("read these", undefined, "auto", "turns.create", "k", "boot-1", ["notes.md", "reports/q3.pdf"]);
  expect(turn.attachments).toEqual(["notes.md", "reports/q3.pdf"]);
  expect(store.register("read these", undefined, "auto", "turns.create", "k", "boot-1", ["notes.md", "reports/q3.pdf"]))
    .toEqual({ turn, repeated: true });
  for (const other of [[], ["reports/q3.pdf", "notes.md"], ["notes.md"]]) {
    expect(() => store.register("read these", undefined, "auto", "turns.create", "k", "boot-1", other))
      .toThrow(new RuntimeStoreError("idempotency_mismatch", "Key used for a different request"));
  }
  expect(store.register("plain", undefined, "auto", "turns.create", "plain", "boot-1").turn.attachments).toEqual([]);
  store.close();

  const restored = new RuntimeStore(path);
  expect(restored.getTurn(turn.id)?.attachments).toEqual(["notes.md", "reports/q3.pdf"]);
  restored.close();
});

test("a database from before attachments is refused rather than migrated", () => {
  const path = home();
  mkdirSync(join(path, "runtime"));
  const old = new Database(join(path, "runtime", "runtime.db"), { create: true });
  old.exec("PRAGMA user_version = 1");
  old.close();
  expect(() => new RuntimeStore(path)).toThrow("Runtime database unsupported_format (from_version=1");
  expect(() => new RuntimeStore(path)).toThrow("see the user guide, Upgrades and data versions");
});

test("opening an existing store indexes a turn's first history input without changing its data or format", () => {
  const path = home();
  const store = new RuntimeStore(path);
  const turn = store.register("input", undefined, "auto", "turns.create", "key", "boot").turn;
  store.finish(turn.id, "completed", "done", null, null);
  store.close();
  const db = new Database(join(path, "runtime", "runtime.db"));
  try {
    // Model an existing database whose secondary performance index has not been created.
    db.exec("DROP INDEX IF EXISTS history_message_owners_thread_turn");
    const insert = db.query("INSERT INTO history_message_owners(thread_id, native_ref, turn_id) VALUES (?, ?, ?)");
    insert.run(turn.threadId, "z-original", turn.id);
    insert.run(turn.threadId, "a-replay", turn.id);
    const before = db.query("SELECT rowid, * FROM history_message_owners ORDER BY rowid").all();
    const version = db.query("PRAGMA user_version").get();
    const reopened = new RuntimeStore(path);
    try {
      expect(reopened.historyInputRef(turn.threadId, turn.id)).toBe("z-original");
      // Execute a real read to refresh this connection's schema after the other connection created the index.
      expect(db.query("SELECT rowid, * FROM history_message_owners ORDER BY rowid").all()).toEqual(before);
      const plan = db.query(`EXPLAIN QUERY PLAN SELECT native_ref FROM history_message_owners
        WHERE thread_id = ? AND turn_id = ? ORDER BY rowid LIMIT 1`).all(turn.threadId, turn.id) as { detail: string }[];
      expect(plan.map((row) => row.detail).join("\n")).toContain("history_message_owners_thread_turn (thread_id=? AND turn_id=?)");
      expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
      expect(db.query("PRAGMA user_version").get()).toEqual(version);
    } finally { reopened.close(); }
    const again = new RuntimeStore(path);
    try { expect(again.historyInputRef(turn.threadId, turn.id)).toBe("z-original"); }
    finally { again.close(); }
  } finally { db.close(); }
});

test("restart interrupts unconfirmed work without replay and retains failed results", () => {
  const path = home();
  const store = new RuntimeStore(path);
  const pending = store.register("pending", undefined, "auto", "turns.create", "p", "boot-1").turn;
  expect(store.getThread(pending.threadId)?.activeTurnId).toBe(pending.id);
  const failed = store.register("bad model", undefined, "auto", "turns.create", "f", "boot-1").turn;
  expect(store.finish(failed.id, "failed", null, "model unavailable", "model_unavailable")).toBe(true);
  expect(store.getThread(failed.threadId)).toMatchObject({ updatedAt: store.getTurn(failed.id)?.finishedAt });
  store.close();

  const restored = new RuntimeStore(path);
  expect(restored.getTurn(pending.id)).toMatchObject({ status: "interrupted_unconfirmed", finalReply: null, errorCode: null });
  expect(restored.getThread(pending.threadId)?.activeTurnId).toBeNull();
  expect(restored.getThread(pending.threadId)).toMatchObject({ updatedAt: restored.getTurn(pending.id)?.finishedAt });
  expect(restored.getTurn(failed.id)).toMatchObject({ status: "failed", error: "model unavailable", errorCode: "model_unavailable" });
  expect(restored.finish(pending.id, "completed", "late", null, null)).toBe(false);
  restored.close();
});

test("deletion fences late outcomes, survives restart, and clears idempotency, replies and references", () => {
  const path = home();
  const store = new RuntimeStore(path);
  const turn = store.register("hello", undefined, "auto", "turns.create", "k", "boot-1").turn;
  store.saveHandle(turn.threadId, "opaque-session");
  const { artifact } = store.references.recordArtifact(turn.id, turn.threadId, "write",
    { path: "a.txt", name: "a.txt", mediaType: "text/plain", size: 1, updatedAt: "2026-01-01T00:00:00.000Z" });
  store.references.recordCitations(turn.id, "part", [
    { start: 0, end: 5, text: "a.txt", target: { kind: "artifact", artifactId: artifact.artifact_id } },
  ]);
  expect(store.references.turnArtifacts(turn.id)).toHaveLength(1);
  expect(store.references.partCitations(turn.id, "part")).toHaveLength(1);
  store.references.recordSources(turn.id, "message", [{ url: "https://example.com", title: null }]);
  expect(store.references.messageSources(turn.id, "message")).toHaveLength(1);
  expect(store.markDeleting(turn.threadId)).toBe("opaque-session");
  expect(store.getTurn(turn.id)).toBeNull();
  expect(store.finish(turn.id, "completed", "late reply", null, null)).toBe(false);
  expect(() => store.register("another", turn.threadId, "auto", "turns.create", "new", "boot-1"))
    .toThrow(new RuntimeStoreError("thread_deleting", "Thread is being deleted"));
  store.close();

  const restored = new RuntimeStore(path);
  expect(restored.deletingThreads()).toEqual([{ id: turn.threadId, handle: "opaque-session" }]);
  restored.completeDeletion(turn.threadId);
  const db = new Database(join(path, "runtime", "runtime.db"), { readonly: true });
  try {
    for (const table of ["artifacts", "artifact_events", "citations", "reply_sources"])
      expect(db.query(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
  } finally { db.close(); }
  expect(restored.getThread(turn.threadId)).toBeNull();
  expect(restored.getTurn(turn.id)).toBeNull();
  expect(() => restored.register("hello", turn.threadId, "auto", "turns.create", "k", "boot-2"))
    .toThrow(new RuntimeStoreError("not_found", "Thread not found"));
  const next = restored.register("hello", undefined, "auto", "turns.create", "k", "boot-2").turn;
  expect(next.id).not.toBe(turn.id);
  restored.close();
});

test("a queue wait open when the Runtime stops is closed when the store opens again, and goes with its thread", () => {
  const path = home();
  const store = new RuntimeStore(path);
  const { turn } = store.register("hello", undefined, "auto", "turns.create", "key", "boot-1");
  store.startTurn(turn.id);
  const opened = store.queueWaits.open({ turnId: turn.id, agentRef: "00000000-0000-4000-8000-000000000001", childNativeRef: null,
    startedAt: "2026-12-06T00:00:00.000Z", position: 3, waitedMs: 1200 });
  expect(opened).toEqual({ id: expect.any(String) });
  expect(store.queueWaits.forTurn(turn.id)).toEqual([{ agent_ref: "00000000-0000-4000-8000-000000000001", child_ref: null,
    started_at: "2026-12-06T00:00:00.000Z", ended_at: null, first_position: 3, waited_ms: 1200 }]);
  store.close();
  const restored = new RuntimeStore(path);
  const [wait] = restored.queueWaits.forTurn(turn.id);
  expect(wait?.ended_at).toEqual(expect.any(String));
  expect(wait?.waited_ms).toBe(1200);
  restored.markDeleting(turn.threadId);
  restored.completeDeletion(turn.threadId);
  expect(restored.queueWaits.forTurn(turn.id)).toEqual([]);
  restored.close();
});
