// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeStore } from "./store";

const file = { source: "vlog", external_file_id: "123E4567-e89b-42d3-a456-426614174000", name: "demo.mp4", media_type: "video/mp4" };

function withStore(check: (store: RuntimeStore, home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "runtime-reference-"));
  try {
    const store = new RuntimeStore(home);
    try { check(store, home); } finally { store.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}

function register(store: RuntimeStore, key: string) {
  return store.register("generate", undefined, "auto", "turns.create", key, "boot").turn;
}

test("external artifacts are first-wins per source and case-sensitive ID within a call and counted apart from workspace publications", () => withStore((store) => {
  const turn = register(store, "turn");
  const otherTurn = register(store, "other");
  const references = store.references;
  const first = references.recordExternalArtifact(turn.id, turn.threadId, "call", file)!;
  expect(first).toEqual({ ...file, kind: "external", artifact_id: expect.any(String) });
  const replay = { ...file, name: "updated.webm", media_type: "video/webm" };
  expect(references.recordExternalArtifact(turn.id, turn.threadId, "call", replay)).toBeNull();
  expect(references.externalArtifactRecorded(turn.id, "call", file.source, file.external_file_id)).toBe(true);
  expect(references.externalArtifactRecorded(turn.id, "another-call", file.source, file.external_file_id)).toBe(false);
  expect(references.externalArtifactRecorded(turn.id, "call", file.source, file.external_file_id.toLowerCase())).toBe(false);
  const lowerCase = references.recordExternalArtifact(turn.id, turn.threadId, "call", { ...file, external_file_id: file.external_file_id.toLowerCase() })!;
  const otherSource = references.recordExternalArtifact(turn.id, turn.threadId, "call", { ...file, source: "files" })!;
  const independent = [[turn, "another-call"], [otherTurn, "call"]].map(([target, call]) => {
    const recorded = references.recordExternalArtifact((target as typeof turn).id, (target as typeof turn).threadId, call as string, replay)!;
    expect(recorded).toEqual({ ...replay, kind: "external", artifact_id: expect.any(String) });
    expect(recorded.artifact_id).not.toBe(first.artifact_id);
    return recorded;
  });
  const workspaceFile = { path: "demo.mp4", name: "demo.mp4", mediaType: "video/mp4", size: 4, updatedAt: "2026-11-16" };
  const { artifact } = references.recordArtifact(turn.id, turn.threadId, "call", workspaceFile);
  expect(artifact).toMatchObject({ kind: "workspace", path: "demo.mp4" });
  expect(references.recordArtifact(turn.id, turn.threadId, "call", workspaceFile).event).toBe("updated");
  expect(references.turnArtifacts(turn.id)).toEqual([{ artifact, callRef: "call" }, ...[first, lowerCase, otherSource].map((item) => ({ artifact: item, callRef: "call" })),
    { artifact: independent[0]!, callRef: "another-call" }]);
  expect(references.turnArtifacts(otherTurn.id)).toEqual([{ artifact: independent[1]!, callRef: "call" }]);
  expect(references.turnArtifact(turn.id, "updated.webm")).toBeNull();
  expect(() => references.recordExternalArtifact(turn.id, "missing-thread", "unrecorded", file)).toThrow();
  expect(references.artifactEvents(turn.id)).toBe(2);
  expect(references.artifactEvents(otherTurn.id)).toBe(0);
  expect(references.externalArtifactCount(turn.id)).toBe(4);
  expect(references.externalArtifactCount(otherTurn.id)).toBe(1);
}));

test("a turn's list holds each workspace artifact once, at its first publication in the turn and with current fields, before external ones", () => withStore((store) => {
  const turn = register(store, "turn");
  const references = store.references;
  const write = (target: typeof turn, callRef: string, path: string, size: number) => references.recordArtifact(target.id, turn.threadId, callRef,
    { path, name: path, mediaType: "text/plain", size, updatedAt: "2026-11-16" }).artifact;
  expect(references.turnArtifacts(turn.id)).toEqual([]);
  const external = references.recordExternalArtifact(turn.id, turn.threadId, "root-call", file)!;
  write(turn, "child-call", "b.txt", 1);
  const a = write(turn, "root-call", "a.txt", 1);
  const b = write(turn, "nested-call", "b.txt", 2);
  expect(references.turnArtifacts(turn.id)).toEqual([{ artifact: b, callRef: "child-call" }, { artifact: a, callRef: "root-call" },
    { artifact: external, callRef: "root-call" }]);

  // A later turn of the thread lists only what it published; the earlier turn then shows the path's current fields.
  store.startTurn(turn.id);
  store.finish(turn.id, "completed", "done", null, null);
  const later = store.register("again", turn.threadId, "auto", "turns.create", "later", "boot").turn;
  const updated = write(later, "later-call", "a.txt", 9);
  expect(updated.artifact_id).toBe(a.artifact_id);
  expect(references.turnArtifacts(later.id)).toEqual([{ artifact: updated, callRef: "later-call" }]);
  expect(references.turnArtifacts(turn.id).map(({ artifact }) => artifact)).toEqual([b, updated, external]);

  expect(references.artifactsTruncated(turn.id)).toBe(false);
  expect(references.recordArtifactTruncation(turn.id, "child-call")).toBe(true);
  expect(references.recordArtifactTruncation(turn.id, "child-call")).toBe(false);
  expect(references.artifactsTruncated(turn.id)).toBe(true);
  expect(references.artifactsTruncated(later.id)).toBe(false);
}));

test("external artifacts cascade with turn reclamation and thread deletion", () => withStore((store, home) => {
  const reclaimed = register(store, "reclaimed");
  const deletedThread = register(store, "deleted-thread");
  const references = store.references;
  references.recordExternalArtifact(reclaimed.id, reclaimed.threadId, "call", file);
  const retained = references.recordExternalArtifact(deletedThread.id, deletedThread.threadId, "call", file)!;
  const db = new Database(join(home, "runtime", "runtime.db"));
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.query("DELETE FROM turns WHERE id = ?").run(reclaimed.id);
    expect(store.getThread(reclaimed.threadId)).not.toBeNull();
    expect(references.turnArtifacts(reclaimed.id)).toEqual([]);
    expect(references.turnArtifacts(deletedThread.id)).toEqual([{ artifact: retained, callRef: "call" }]);
    store.markDeleting(deletedThread.threadId);
    store.completeDeletion(deletedThread.threadId);
    expect(db.query("SELECT COUNT(*) AS count FROM external_artifacts").get()).toEqual({ count: 0 });
  } finally { db.close(); }
}));
