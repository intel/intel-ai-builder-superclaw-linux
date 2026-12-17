// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMIT_TABLE } from "./instance-budgets.js";
import {
  RuntimeMemoryNotePageSchema, RuntimeMemoryNoteSchema, RuntimeMemoryOperationResultSchema, RuntimeMemoryOperationSchema,
  RuntimeMemorySettingsSchema,
} from "./runtime-memory.js";

const id = "11111111-1111-4111-8111-111111111111";
const time = "2026-11-03T01:00:00Z";
const note = { id: "12", text: "The user prefers summaries in Chinese.", thread_id: id, turn_id: id,
  created_at: time, updated_at: time, expires_at: "2026-11-10T01:00:00Z", delivered: true };
const limit = (name: string) => DEFAULT_LIMIT_TABLE.limits.find((entry) => entry.id === name)?.value;

describe("memory note objects", () => {
  it("carry the last writer and UTC times, and are listed on one page without a cursor", () => {
    expect(RuntimeMemoryNoteSchema.parse(note)).toEqual(note);
    expect(RuntimeMemoryNotePageSchema.parse({ items: [note], next_cursor: null })).toEqual({ items: [note], next_cursor: null });
    expect(RuntimeMemoryNotePageSchema.parse({ items: [], next_cursor: null }).items).toEqual([]);
    expect(RuntimeMemoryNotePageSchema.safeParse({ items: [note], next_cursor: "12" }).success).toBe(false);
    for (const bad of [{ ...note, id: 12 }, { ...note, updated_at: "2026-11-03T09:00:00+08:00" }, { ...note, thread_id: "native-id" },
      { ...note, text: "" }, { ...note, delivered: undefined }, { ...note, source: "agent" }]) {
      expect(RuntimeMemoryNoteSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("have a switch that is one boolean", () => {
    expect(RuntimeMemorySettingsSchema.parse({ enabled: false })).toEqual({ enabled: false });
    for (const bad of [{}, { enabled: "false" }, { enabled: true, extra: 1 }]) {
      expect(RuntimeMemorySettingsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("memory operations", () => {
  it("are tagged by action and name a note by a decimal string ID without leading zeros", () => {
    for (const operation of [{ action: "add", text: "x" }, { action: "replace", note_id: "12", text: "x" }, { action: "remove", note_id: "9007199254740993" }]) {
      expect(RuntimeMemoryOperationSchema.parse(operation)).toEqual(operation);
    }
    for (const bad of [{ action: "list" }, { action: "add" }, { action: "add", text: "x", note_id: "1" }, { action: "remove", note_id: "1", text: "x" },
      { action: "replace", text: "x" }, ...[12, "0", "012", "-3", "1.5", " 12", "", "a1"].map((note_id) => ({ action: "remove", note_id }))]) {
      expect(RuntimeMemoryOperationSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("leave an empty or overlong text to the Runtime, which refuses it as invalid_request", () => {
    for (const text of ["", "   ", "x".repeat(limit("memory.note_chars")! + 1)]) {
      expect(RuntimeMemoryOperationSchema.safeParse({ action: "add", text }).success).toBe(true);
    }
  });

  it("answer an add or replace with the note and how many notes the snapshot has no room for", () => {
    const ok = (response: object) => ({ status: "ok", response });
    for (const response of [{ action: "add", note_id: "12", undelivered: 0 }, { action: "replace", note_id: "12", undelivered: 3 }, { action: "remove", note_id: "12" }]) {
      expect(RuntimeMemoryOperationResultSchema.parse(ok(response))).toEqual(ok(response));
    }
    for (const response of [{ action: "add", note_id: "12" }, { action: "add", note_id: "12", undelivered: -1 }, { action: "replace", note_id: "12", undelivered: 1.5 },
      { action: "remove", note_id: "12", undelivered: 0 }, { action: "add", note_id: "12", undelivered: 0, text: "x" }]) {
      expect(RuntimeMemoryOperationResultSchema.safeParse(ok(response)).success, JSON.stringify(response)).toBe(false);
    }
  });

  it("are refused with one of seven codes and a message for the agent", () => {
    for (const code of ["invalid_request", "not_found", "memory_disabled", "memory_caller_inactive", "memory_caller_delegated",
      "memory_write_forbidden", "memory_write_limit_reached"]) {
      const rejected = { status: "rejected", code, message: "Short-term memory is switched off" };
      expect(RuntimeMemoryOperationResultSchema.parse(rejected)).toEqual(rejected);
    }
    const rejected = { status: "rejected", code: "memory_disabled", message: "off" };
    // The schedule operations' codes and the HTTP-only ones are not memory rejections.
    for (const code of ["schedule_caller_inactive", "schedule_action_forbidden", "internal", "memory_unavailable"]) {
      expect(RuntimeMemoryOperationResultSchema.safeParse({ ...rejected, code }).success, code).toBe(false);
    }
    expect(RuntimeMemoryOperationResultSchema.safeParse({ ...rejected, message: "" }).success).toBe(false);
  });
});
