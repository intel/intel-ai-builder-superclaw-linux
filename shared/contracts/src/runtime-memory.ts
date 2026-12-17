// SPDX-License-Identifier: Apache-2.0
/**
 * Short-term memory of the Runtime: the note object and the memory routes' bodies, and the in-process memory
 * operations the Runtime offers an Adapter on an agent's behalf. Owner: Runtime. Consumers: the customer backend
 * (HTTP), and each Adapter (operations).
 *
 * Times in note objects are UTC (`Z`). The caller of an operation is `RuntimeScheduleCallerSchema`, as for schedule operations.
 * Limits (`memory.*` in the limit table) are enforced by the Runtime, so no schema here depends on one.
 */
import { z } from "zod";

/**
 * A note's ID: a positive decimal integer as a string, without leading zeros. It is also the schema of the `note_id`
 * path parameter, so a segment that is not one names no route.
 */
export const RuntimeMemoryNoteIdSchema = z.string().regex(/^[1-9]\d*$/);
const noteId = RuntimeMemoryNoteIdSchema;
const instant = z.iso.datetime();

/**
 * A note as the customer backend reads it. `thread_id` and `turn_id` are where the note was last written, kept when
 * the thread or turn is deleted. `updated_at` is the last write and `expires_at` is when the note expires.
 * `delivered` is whether the note enters a snapshot at the next refresh: false for one the snapshot has no room for.
 */
export const RuntimeMemoryNoteSchema = z.object({
  id: noteId, text: z.string().min(1), thread_id: z.string().uuid(), turn_id: z.string().uuid(),
  created_at: instant, updated_at: instant, expires_at: instant, delivered: z.boolean(),
}).strict();
export type RuntimeMemoryNote = z.infer<typeof RuntimeMemoryNoteSchema>;

/** All unexpired notes of the workspace, newest first, on one page (the workspace holds at most `memory.notes_max`). */
export const RuntimeMemoryNotePageSchema = z.object({ items: z.array(RuntimeMemoryNoteSchema), next_cursor: z.null() }).strict();
export type RuntimeMemoryNotePage = z.infer<typeof RuntimeMemoryNotePageSchema>;

/**
 * The memory switch of a workspace: the response of `GET .../memory/settings`, and the request and response of `PATCH`.
 * Off pauses the memory without forgetting it: no snapshot is given to a turn and every write is refused, while the notes
 * stay and expire as usual.
 */
export const RuntimeMemorySettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type RuntimeMemorySettings = z.infer<typeof RuntimeMemorySettingsSchema>;

/**
 * What an agent may do with notes: write a note, rewrite one by its ID (which renews its expiry), or delete one.
 * `text` is any string here: the Runtime normalises whitespace, then refuses an empty text, or one over
 * `memory.note_chars`, as `invalid_request`. There is no list or search: the agent reads the IDs in its snapshot.
 */
export const RuntimeMemoryOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), text: z.string() }).strict(),
  z.object({ action: z.literal("replace"), note_id: noteId, text: z.string() }).strict(),
  z.object({ action: z.literal("remove"), note_id: noteId }).strict(),
]);
export type RuntimeMemoryOperation = z.infer<typeof RuntimeMemoryOperationSchema>;

/**
 * `undelivered` is how many notes the snapshot of the next refresh has no room for, so an agent merges or deletes
 * outdated ones. The note's text is not repeated.
 */
export const RuntimeMemoryOperationResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), note_id: noteId, undelivered: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal("replace"), note_id: noteId, undelivered: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal("remove"), note_id: noteId }).strict(),
]);
export type RuntimeMemoryOperationResponse = z.infer<typeof RuntimeMemoryOperationResponseSchema>;

/**
 * Why an operation was refused, for the Adapter; none of the five `memory_*` codes is an HTTP error.
 * `memory_disabled`: the workspace's memory switch is off, also for a turn that started before it was switched off.
 * `memory_caller_inactive`: no turn is running in the caller's thread. `memory_caller_delegated`: the call came
 * from a delegated session. `memory_write_forbidden`: the running turn is an unattended run, which only reads notes.
 * `memory_write_limit_reached`: the turn has written `memory.writes_per_turn` times.
 * `not_found`: the note does not exist or has expired, or the caller's thread is not known; the message tells which.
 * `invalid_request`: the text is empty after normalising, or over `memory.note_chars`.
 */
export const RuntimeMemoryRejectionCodeSchema = z.enum([
  "invalid_request", "not_found", "memory_disabled", "memory_caller_inactive", "memory_caller_delegated",
  "memory_write_forbidden", "memory_write_limit_reached",
]);
export type RuntimeMemoryRejectionCode = z.infer<typeof RuntimeMemoryRejectionCodeSchema>;

export const RuntimeMemoryOperationResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), response: RuntimeMemoryOperationResponseSchema }).strict(),
  z.object({ status: z.literal("rejected"), code: RuntimeMemoryRejectionCodeSchema, message: z.string().min(1) }).strict(),
]);
export type RuntimeMemoryOperationResult = z.infer<typeof RuntimeMemoryOperationResultSchema>;
