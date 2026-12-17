// SPDX-License-Identifier: Apache-2.0
// Published forward steps are immutable and independent of the current fresh schema.
import type { Database } from "bun:sqlite";
import { errorFields, logger } from "../log";

export const RUNTIME_FORMAT_VERSION = 11;
export const RUNTIME_MIN_FORMAT_VERSION = 7;
export type MigrationStep = { readonly from: number; readonly to: number; readonly sql: string };
const log = logger("runtime");

export class RuntimeFormatError extends Error {
  constructor(readonly code: "data_newer_than_image" | "unsupported_format" | "migration_failed", readonly fromVersion: number,
    options?: ErrorOptions) {
    super(`Runtime database ${code} (from_version=${fromVersion}, to_version=${RUNTIME_FORMAT_VERSION}); see the user guide, Upgrades and data versions`, options);
  }
}

export const RUNTIME_MIGRATIONS: readonly MigrationStep[] = [{ from: 7, to: 8, sql: `
  ALTER TABLE threads ADD COLUMN memory_snapshot TEXT;
  ALTER TABLE threads ADD COLUMN memory_snapshot_at TEXT;
  ALTER TABLE threads ADD COLUMN memory_snapshot_stale TEXT;
  CREATE TABLE memory_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, text TEXT NOT NULL,
    thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL
  );
  CREATE INDEX memory_notes_recent ON memory_notes(workspace_id, updated_at DESC, id DESC);
  CREATE TABLE memory_settings (workspace_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at TEXT NOT NULL);
` }, { from: 8, to: 9, sql: `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    path TEXT NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL,
    size INTEGER NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (thread_id, path)
  );
  CREATE TABLE artifact_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    call_ref TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('available', 'updated'))
  );
  CREATE INDEX artifact_events_call ON artifact_events(turn_id, call_ref, seq);
  CREATE TABLE citations (
    id TEXT PRIMARY KEY,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    part_id TEXT NOT NULL,
    start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, text TEXT NOT NULL,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('artifact', 'file')),
    artifact_id TEXT REFERENCES artifacts(id) ON DELETE CASCADE,
    path TEXT,
    CHECK ((target_kind = 'artifact' AND artifact_id IS NOT NULL AND path IS NULL)
      OR (target_kind = 'file' AND path IS NOT NULL AND artifact_id IS NULL))
  );
  CREATE INDEX citations_part ON citations(turn_id, part_id, start_offset);
  CREATE TABLE reply_sources (
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL, sources TEXT NOT NULL,
    PRIMARY KEY (turn_id, message_id)
  );
` }, { from: 9, to: 10, sql: `
  CREATE TABLE external_artifacts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    artifact_id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    call_ref TEXT NOT NULL,
    source TEXT NOT NULL, external_file_id TEXT NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL
  );
  CREATE UNIQUE INDEX external_artifacts_call_file ON external_artifacts(turn_id, call_ref, source, external_file_id);
  CREATE INDEX external_artifacts_thread ON external_artifacts(thread_id);
  CREATE TABLE artifact_truncations (
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    call_ref TEXT NOT NULL,
    PRIMARY KEY (turn_id, call_ref)
  );
` }, { from: 10, to: 11, sql: `
  CREATE TABLE queue_waits (
    id TEXT PRIMARY KEY,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    agent_ref TEXT NOT NULL, child_ref TEXT,
    started_at TEXT NOT NULL, ended_at TEXT,
    first_position INTEGER NOT NULL, waited_ms INTEGER NOT NULL
  );
  CREATE INDEX queue_waits_turn ON queue_waits(turn_id);
` }];

const versionOf = (db: Database): number => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

/** Returns true only for an empty, unversioned store: the caller creates the current schema. */
export function migrateRuntime(db: Database, steps: readonly MigrationStep[] = RUNTIME_MIGRATIONS): boolean {
  let from = versionOf(db);
  if (from === 0 && !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) return true;
  if (from === RUNTIME_FORMAT_VERSION) return false;
  const started = performance.now();
  let completed = 0;
  const fields = () => ({ store: "runtime", from_version: from, to_version: RUNTIME_FORMAT_VERSION,
    steps: completed, duration_ms: Math.round(performance.now() - started) });
  try {
    db.transaction(() => {
      // Check again under the write lock; a stale observation must never replay a step.
      from = versionOf(db);
      if (from === RUNTIME_FORMAT_VERSION) return;
      if (from > RUNTIME_FORMAT_VERSION) throw new RuntimeFormatError("data_newer_than_image", from);
      if (from < RUNTIME_MIN_FORMAT_VERSION) throw new RuntimeFormatError("unsupported_format", from);
      const chain: MigrationStep[] = [];
      for (let version = from; version !== RUNTIME_FORMAT_VERSION;) {
        const candidates = steps.filter((step) => step.from === version);
        const step = candidates[0];
        if (candidates.length !== 1 || !step || step.to <= version || step.to > RUNTIME_FORMAT_VERSION) {
          throw new RuntimeFormatError("unsupported_format", from);
        }
        chain.push(step);
        version = step.to;
      }
      log.info("migration.started", fields());
      for (const step of chain) {
        db.exec(step.sql);
        completed++;
        log.info("migration.step_finished", { ...fields(), from_version: step.from, to_version: step.to });
      }
      db.exec(`PRAGMA user_version = ${RUNTIME_FORMAT_VERSION}`);
      if (db.query("PRAGMA foreign_key_check").get()) throw new RuntimeFormatError("migration_failed", from);
    }).immediate();
    if (completed) log.info("migration.finished", fields());
    return false;
  } catch (error) {
    log.error("migration.failed", { ...fields(), ...errorFields(error) });
    if (error instanceof RuntimeFormatError) throw error;
    // The entry logs this fixed message, never SQLite's raw exception text.
    throw new RuntimeFormatError("migration_failed", from, { cause: error });
  }
}
