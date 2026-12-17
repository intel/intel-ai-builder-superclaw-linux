// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setLogSink } from "../log";
import { migrateRuntime, RUNTIME_MIGRATIONS, RuntimeFormatError } from "./migrations";
import { RuntimeStore } from "./store";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function createHome(): string {
  const home = mkdtempSync(join(tmpdir(), "runtime-migration-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "runtime"));
  return home;
}
function fixture(name = "format-7.sqlite3"): { home: string; db: Database } {
  const home = createHome();
  copyFileSync(join(import.meta.dir, "fixtures", name), join(home, "runtime", "runtime.db"));
  const db = new Database(join(home, "runtime", "runtime.db"));
  db.exec("PRAGMA foreign_keys = ON");
  cleanups.push(() => db.close());
  return { home, db };
}
function rows(db: Database, table: string): unknown[] {
  const query = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`);
  try { return query.all(); } finally { query.finalize(); }
}
function schema(db: Database, excludedIndexes: readonly string[] = []): unknown[] {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return tables.map(({ name }) => ({ name, columns: db.query(`PRAGMA table_info(${name})`).all(),
    foreignKeys: db.query(`PRAGMA foreign_key_list(${name})`).all(),
    indexes: (db.query(`PRAGMA index_list(${name})`).all() as { name: string; unique: number; origin: string; partial: number }[])
      .filter((index) => !excludedIndexes.includes(index.name))
      .map((index) => ({ name: index.name, unique: index.unique, origin: index.origin, partial: index.partial,
        columns: db.query(`PRAGMA index_xinfo('${index.name}')`).all() })).sort((a, b) => a.name.localeCompare(b.name)) }));
}

function freshSchema(): unknown[] {
  const home = createHome();
  new RuntimeStore(home).close();
  const db = new Database(join(home, "runtime", "runtime.db"));
  cleanups.push(() => db.close());
  return schema(db);
}

test("the real baseline retains execution facts and obtains the same structure as a fresh store", () => {
  const { home, db } = fixture();
  const tables = ["turns", "public_refs", "schedules", "schedule_runs"];
  const before = tables.map((table) => rows(db, table));
  const threads = rows(db, "threads");
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  cleanups.push(() => { setLogSink(previous); });
  const store = new RuntimeStore(home);
  cleanups.push(() => store.close());
  expect(tables.map((table) => rows(db, table))).toEqual(before);
  expect(rows(db, "threads")).toEqual(threads.map((row) => ({ ...row as object,
    memory_snapshot: null, memory_snapshot_at: null, memory_snapshot_stale: null })));
  expect(rows(db, "memory_notes")).toEqual([]);
  expect(rows(db, "memory_settings")).toEqual([]);
  db.exec("INSERT INTO memory_settings VALUES ('default', 1, '2026-11-16T00:00:00Z')");
  expect(rows(db, "memory_settings")).toHaveLength(1);
  db.exec("INSERT INTO memory_notes (workspace_id, text, thread_id, turn_id, created_at, updated_at, expires_at) VALUES ('default', 'test note', 'old-thread', 'old-turn', '2026-11-16', '2026-11-16', '2099-01-01')");
  expect(rows(db, "memory_notes")).toHaveLength(1);
  expect(schema(db)).toEqual(freshSchema());
  expect(logs.filter((line) => line.includes("migration.finished"))).toHaveLength(1);
  logs.length = 0;
  const reopened = new RuntimeStore(home);
  reopened.close();
  expect(logs.filter((line) => line.includes("migration."))).toEqual([]);
});

test("the format-8 baseline keeps its data, gains reply resource tables and the fresh structure", () => {
  const { home, db } = fixture("format-8.sqlite3");
  const tables = ["threads", "turns", "public_refs", "schedules", "schedule_runs", "memory_notes", "memory_settings"];
  const before = tables.map((table) => rows(db, table));
  const store = new RuntimeStore(home);
  cleanups.push(() => store.close());
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 11 });
  expect(tables.map((table) => rows(db, table))).toEqual(before);
  expect(["artifacts", "artifact_events", "citations", "reply_sources", "external_artifacts"].map((table) => rows(db, table)))
    .toEqual([[], [], [], [], []]);
  expect(schema(db)).toEqual(freshSchema());
  const turn = db.query("SELECT id FROM turns LIMIT 1").get() as { id: string };
  const sources = [{ url: "https://example.com/New?Case=Keep", title: "New" }];
  store.references.recordSources(turn.id, "baseline-message", sources);
  const reopened = new RuntimeStore(home);
  cleanups.push(() => reopened.close());
  expect(reopened.references.messageSources(turn.id, "baseline-message")).toEqual(sources);
});

test("the format-9 baseline keeps its workspace references and adds external references and truncation markers", () => {
  const { home, db } = fixture("format-9.sqlite3");
  const oldSchema = schema(db);
  const tables = ["threads", "turns", "artifacts", "artifact_events", "citations", "reply_sources"];
  const before = tables.map((table) => rows(db, table));
  const { turn_id: turnId, thread_id: threadId } = db.query(`SELECT e.turn_id, a.thread_id FROM artifact_events e
    JOIN artifacts a ON a.id = e.artifact_id LIMIT 1`).get() as { turn_id: string; thread_id: string };
  const store = new RuntimeStore(home);
  cleanups.push(() => store.close());
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 11 });
  expect(schema(db, ["history_message_owners_thread_turn"])
    .filter((table) => !["external_artifacts", "artifact_truncations", "queue_waits"].includes((table as { name: string }).name))).toEqual(oldSchema);
  expect(schema(db)).toEqual(freshSchema());
  expect(tables.map((table) => rows(db, table))).toEqual(before);
  expect(rows(db, "external_artifacts")).toEqual([]);
  expect(rows(db, "artifact_truncations")).toEqual([]);
  const [{ artifact } = { artifact: undefined }] = store.references.turnArtifacts(turnId);
  expect(store.references.turnArtifacts(turnId)).toEqual([
    { artifact: expect.objectContaining({ kind: "workspace", path: "out/report.md", size: 20 }), callRef: "baseline-call" }]);
  expect(store.references.partCitations(turnId, "baseline-part").map(({ target }) => target)).toEqual([
    { kind: "artifact", artifact_id: artifact!.artifact_id, path: "out/report.md" }, { kind: "file", path: "fixture.txt" }]);
  expect(store.references.messageSources(turnId, "baseline-message")).toEqual([{ url: "https://example.com/page", title: "Example page" }]);
  const external = store.references.recordExternalArtifact(turnId, threadId, "baseline-call", {
    source: "vlog", external_file_id: "123E4567-e89b-42d3-a456-426614174000", name: "demo.mp4", media_type: "video/mp4",
  });
  expect(external).not.toBeNull();
  const reopened = new RuntimeStore(home);
  cleanups.push(() => reopened.close());
  expect(reopened.references.turnArtifacts(turnId).map((item) => item.artifact)).toEqual([artifact!, external!]);
  expect(reopened.references.artifactEvents(turnId)).toBe(2);
  expect(reopened.references.externalArtifactCount(turnId)).toBe(1);
  expect(reopened.references.turnArtifact(turnId, "out/report.md")).toBe(artifact!.artifact_id);
});

test("the format-10 baseline keeps its rows unchanged and gains an empty queue wait table", () => {
  const { home, db } = fixture("format-10.sqlite3");
  const oldSchema = schema(db, ["history_message_owners_thread_turn"]);
  const tables = ["threads", "turns", "public_refs", "trace_messages", "trace_parts", "trace_agents", "trace_delegations",
    "external_artifacts", "artifact_truncations"];
  const before = tables.map((table) => rows(db, table));
  const store = new RuntimeStore(home);
  cleanups.push(() => store.close());
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 11 });
  expect(tables.map((table) => rows(db, table))).toEqual(before);
  expect(rows(db, "queue_waits")).toEqual([]);
  expect(schema(db, ["history_message_owners_thread_turn"]).filter((table) => (table as { name: string }).name !== "queue_waits")).toEqual(oldSchema);
  expect(schema(db)).toEqual(freshSchema());
  const { id: turnId } = db.query("SELECT id FROM turns LIMIT 1").get() as { id: string };
  const { native_ref: child, id: childRef } = db.query("SELECT native_ref, id FROM trace_agents LIMIT 1").get() as { native_ref: string; id: string };
  // The upgraded store records a child's wait against the child's existing trace agent.
  expect(store.queueWaits.open({ turnId, agentRef: "00000000-0000-4000-8000-000000000001", childNativeRef: child,
    startedAt: "2026-12-06T00:00:00.000Z", position: 2, waitedMs: 100 })).toEqual({ id: expect.any(String) });
  expect(store.queueWaits.forTurn(turnId)).toMatchObject([{ child_ref: childRef, ended_at: null }]);
});

test("a current-format database missing the truncation table is refused without creating it", () => {
  const home = createHome();
  new RuntimeStore(home).close();
  const db = new Database(join(home, "runtime", "runtime.db"));
  cleanups.push(() => db.close());
  db.exec("DROP TABLE artifact_truncations");
  expect(() => new RuntimeStore(home)).toThrow("unsupported_format");
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'artifact_truncations'").get()).toBeNull();
});

test("a failed step rolls back its DDL, data and version, and never logs committed success", () => {
  const { db } = fixture();
  const before = rows(db, "threads");
  const logs: string[] = [];
  const previous = setLogSink((line) => logs.push(line));
  cleanups.push(() => { setLogSink(previous); });
  expect(() => migrateRuntime(db, [{ from: 7, to: 8, sql: `ALTER TABLE threads ADD COLUMN test_column TEXT;
    UPDATE threads SET title='changed'; INSERT INTO absent VALUES ('sensitive-test-content');` }, ...RUNTIME_MIGRATIONS.slice(1)])).toThrow(RuntimeFormatError);
  expect(rows(db, "threads")).toEqual(before);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
  expect(logs.some((line) => line.includes("migration.failed"))).toBe(true);
  expect(logs.some((line) => line.includes("migration.finished") || line.includes("sensitive-test-content"))).toBe(false);
});

test.each([[12, "data_newer_than_image"], [6, "unsupported_format"], [0, "unsupported_format"]] as const)(
  "version %d is rejected unchanged with %s", (version, code) => {
    const { db } = fixture();
    db.exec(`PRAGMA user_version=${version}`);
    const before = rows(db, "threads");
    try { migrateRuntime(db); throw new Error("Expected refusal"); }
    catch (error) { expect(error).toBeInstanceOf(RuntimeFormatError); expect((error as RuntimeFormatError).code).toBe(code); }
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: version });
    expect(rows(db, "threads")).toEqual(before);
  });

test("a missing chain and a failed foreign-key validation leave the source untouched", () => {
  const { db } = fixture();
  expect(() => migrateRuntime(db, [])).toThrow(RuntimeFormatError);
  const before = rows(db, "threads");
  expect(() => migrateRuntime(db, [{ from: 7, to: 8, sql: `
    CREATE TABLE invalid (parent TEXT REFERENCES threads(id) DEFERRABLE INITIALLY DEFERRED);
    INSERT INTO invalid VALUES ('absent');` }, ...RUNTIME_MIGRATIONS.slice(1)])).toThrow(RuntimeFormatError);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 7 });
  expect(db.query("SELECT name FROM sqlite_master WHERE name='invalid'").get()).toBeNull();
  expect(rows(db, "threads")).toEqual(before);
});
