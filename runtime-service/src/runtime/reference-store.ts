// SPDX-License-Identifier: Apache-2.0
// Artifacts and citations of turns: Runtime-owned records behind the `include` categories of events and history.
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { RuntimeSourcesSchema, type RuntimeArtifact, type RuntimeCitation, type RuntimeExternalArtifact, type RuntimeSource,
  type RuntimeWorkspaceArtifact } from "@superclaw/contracts";

export const REFERENCE_SCHEMA = `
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
`;

/** A citation checked by Runtime, before it has an ID. */
export type CitationInput = { start: number; end: number; text: string;
  target: { kind: "artifact"; artifactId: string } | { kind: "file"; path: string } };
type ArtifactRow = { id: string; path: string; name: string; media_type: string; size: number; updated_at: string };
type CitationRow = { id: string; start_offset: number; end_offset: number; text: string; target_kind: "file" | "artifact";
  artifact_id: string | null; path: string | null; artifact_path: string | null };

type ExternalRow = { artifact_id: string; source: string; external_file_id: string; name: string; media_type: string };

// `kind` is not stored: it follows from the table a record is read from.
const workspace = (row: ArtifactRow): RuntimeWorkspaceArtifact => ({ artifact_id: row.id, kind: "workspace", path: row.path, name: row.name,
  media_type: row.media_type, size: row.size, updated_at: row.updated_at });
const external = (row: ExternalRow): RuntimeExternalArtifact => ({ artifact_id: row.artifact_id, kind: "external", source: row.source,
  external_file_id: row.external_file_id, name: row.name, media_type: row.media_type });

export class ReferenceStore {
  constructor(private readonly db: Database) {}

  /** Publications and updates recorded for a turn, against `artifacts.per_turn`. */
  artifactEvents(turnId: string): number {
    return this.db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM artifact_events WHERE turn_id = ?").get(turnId)!.count;
  }

  externalArtifactCount(turnId: string): number {
    return this.db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM external_artifacts WHERE turn_id = ?").get(turnId)!.count;
  }

  recordArtifactTruncation(turnId: string, callRef: string): boolean {
    return this.db.query("INSERT OR IGNORE INTO artifact_truncations (turn_id, call_ref) VALUES (?, ?)")
      .run(turnId, callRef).changes === 1;
  }

  /** Whether any call of the turn has an incomplete artifact list. */
  artifactsTruncated(turnId: string): boolean {
    return this.db.query("SELECT 1 FROM artifact_truncations WHERE turn_id = ? LIMIT 1").get(turnId) !== null;
  }

  /** Whether this call already registered the reference, so that its replay is not a new one. */
  externalArtifactRecorded(turnId: string, callRef: string, source: string, externalFileId: string): boolean {
    return this.db.query("SELECT 1 FROM external_artifacts WHERE turn_id = ? AND call_ref = ? AND source = ? AND external_file_id = ?")
      .get(turnId, callRef, source, externalFileId) !== null;
  }

  /** First publication wins for a source and case-sensitive file ID within a call; a replay returns null. */
  recordExternalArtifact(turnId: string, threadId: string, callRef: string,
    input: Omit<RuntimeExternalArtifact, "artifact_id" | "kind">): RuntimeExternalArtifact | null {
    const row = this.db.query<ExternalRow, [string, string, string, string, string, string, string, string]>(`
      INSERT INTO external_artifacts (artifact_id, thread_id, turn_id, call_ref, source, external_file_id, name, media_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_id, call_ref, source, external_file_id) DO NOTHING
      RETURNING artifact_id, source, external_file_id, name, media_type`)
      .get(randomUUID(), threadId, turnId, callRef, input.source, input.external_file_id, input.name, input.media_type);
    return row && external(row);
  }

  /** Records one declaration of `path`: a new artifact of the thread is `available`, a known one `updated`. */
  recordArtifact(turnId: string, threadId: string, callRef: string,
    file: { path: string; name: string; mediaType: string; size: number; updatedAt: string }): { artifact: RuntimeWorkspaceArtifact; event: "available" | "updated" } {
    return this.db.transaction(() => {
      const existing = this.db.query("SELECT id FROM artifacts WHERE thread_id = ? AND path = ?").get(threadId, file.path) as { id: string } | null;
      const id = existing?.id ?? randomUUID();
      if (existing) {
        this.db.query("UPDATE artifacts SET name = ?, media_type = ?, size = ?, updated_at = ? WHERE id = ?")
          .run(file.name, file.mediaType, file.size, file.updatedAt, id);
      } else {
        this.db.query("INSERT INTO artifacts (id, thread_id, path, name, media_type, size, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, threadId, file.path, file.name, file.mediaType, file.size, file.updatedAt);
      }
      const event = existing ? "updated" as const : "available" as const;
      this.db.query("INSERT INTO artifact_events (artifact_id, turn_id, call_ref, kind) VALUES (?, ?, ?, ?)").run(id, turnId, callRef, event);
      return { artifact: { artifact_id: id, kind: "workspace" as const, path: file.path, name: file.name, media_type: file.mediaType,
        size: file.size, updated_at: file.updatedAt }, event };
    })();
  }

  /** The artifact a turn recorded for `path`, if any. */
  turnArtifact(turnId: string, path: string): string | null {
    const row = this.db.query(`SELECT a.id FROM artifacts a JOIN artifact_events e ON e.artifact_id = a.id
      WHERE e.turn_id = ? AND a.path = ? LIMIT 1`).get(turnId, path) as { id: string } | null;
    return row?.id ?? null;
  }

  /**
   * Every artifact a turn published, by any of its calls: workspace artifacts once each, in order of their first
   * publication in the turn and with current fields, then external references in registration order. `callRef` is
   * the call of that first publication.
   */
  turnArtifacts(turnId: string): { artifact: RuntimeArtifact; callRef: string }[] {
    const files = this.db.query<ArtifactRow & { call_ref: string }, [string]>(`
      SELECT a.id, a.path, a.name, a.media_type, a.size, a.updated_at, e.call_ref
      FROM artifact_events e JOIN artifacts a ON a.id = e.artifact_id
      WHERE e.turn_id = ?1 AND e.seq = (SELECT MIN(seq) FROM artifact_events WHERE turn_id = ?1 AND artifact_id = e.artifact_id)
      ORDER BY e.seq`).all(turnId);
    const references = this.db.query<ExternalRow & { call_ref: string }, [string]>(`
      SELECT artifact_id, source, external_file_id, name, media_type, call_ref FROM external_artifacts
      WHERE turn_id = ? ORDER BY seq`).all(turnId);
    return [...files.map((row) => ({ artifact: workspace(row), callRef: row.call_ref })),
      ...references.map((row) => ({ artifact: external(row), callRef: row.call_ref }))];
  }

  /** The artifacts a citation of the turn targets. */
  citedArtifacts(turnId: string): Set<string> {
    const rows = this.db.query<{ artifact_id: string }, [string]>(`SELECT DISTINCT artifact_id FROM citations
      WHERE turn_id = ? AND target_kind = 'artifact'`).all(turnId);
    return new Set(rows.map((row) => row.artifact_id));
  }

  recordCitations(turnId: string, partId: string, citations: readonly CitationInput[]): RuntimeCitation[] {
    const ids = new Set<string>();
    this.db.transaction(() => {
      for (const citation of citations) {
        const id = randomUUID();
        ids.add(id);
        const artifactId = citation.target.kind === "artifact" ? citation.target.artifactId : null;
        const path = citation.target.kind === "file" ? citation.target.path : null;
        this.db.query(`INSERT INTO citations (id, turn_id, part_id, start_offset, end_offset, text, target_kind, artifact_id, path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, turnId, partId, citation.start, citation.end, citation.text,
           citation.target.kind, artifactId, path);
      }
    })();
    return this.partCitations(turnId, partId).filter((item) => ids.has(item.citation_id));
  }

  /** A part's citations, ordered by start; offsets are in that part's text. */
  partCitations(turnId: string, partId: string): RuntimeCitation[] {
    const rows = this.db.query(`SELECT c.id, c.start_offset, c.end_offset, c.text, c.target_kind, c.artifact_id, c.path,
      a.path AS artifact_path FROM citations c LEFT JOIN artifacts a ON a.id = c.artifact_id
      WHERE c.turn_id = ? AND c.part_id = ? ORDER BY c.start_offset`)
      .all(turnId, partId) as CitationRow[];
    return rows.map((row) => ({ citation_id: row.id, start: row.start_offset, end: row.end_offset, text: row.text,
      // The table's CHECK requires artifact_id (joined to its path) for artifacts and path for files.
      target: row.target_kind === "artifact" ? { kind: "artifact", artifact_id: row.artifact_id!, path: row.artifact_path! }
        : { kind: "file", path: row.path! } }));
  }

  recordSources(turnId: string, messageId: string, sources: readonly RuntimeSource[]): void {
    this.db.query(`INSERT INTO reply_sources (turn_id, message_id, sources) VALUES (?, ?, ?)
      ON CONFLICT(turn_id, message_id) DO UPDATE SET sources = excluded.sources`).run(turnId, messageId, JSON.stringify(sources));
  }

  messageSources(turnId: string, messageId: string): RuntimeSource[] {
    const row = this.db.query("SELECT sources FROM reply_sources WHERE turn_id = ? AND message_id = ?")
      .get(turnId, messageId) as { sources: string } | null;
    return row ? RuntimeSourcesSchema.parse(JSON.parse(row.sources)) : [];
  }
}
