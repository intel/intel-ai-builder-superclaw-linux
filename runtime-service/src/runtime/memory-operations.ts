// SPDX-License-Identifier: Apache-2.0
// What an agent may do with short-term memory notes, offered to the Adapter in-process. The Runtime does not know how the agent
// calls in: the Adapter identifies the calling thread, and Runtime checks what that thread may do.
import {
  RuntimeMemoryOperationSchema, RuntimeScheduleCallerSchema, type RuntimeMemoryOperationResponse, type RuntimeMemoryOperationResult,
  type RuntimeMemoryRejectionCode,
} from "@superclaw/contracts";
import type { MemoryOperations } from "../adapter/types";
import { logger } from "../log";
import type { RuntimeExecution } from "./execution";
import { limitValue } from "./limits";
import { MEMORY_WORKSPACE_ID, MemoryError } from "./memory-store";
import type { RuntimeStore } from "./store";

const log = logger("runtime");

export type MemoryOperationsDeps = {
  store: RuntimeStore;
  execution: RuntimeExecution;
  /** Test override of `memory.writes_per_turn`. */
  writesPerTurn?: number;
};

/**
 * The checks run in this order, and the first that holds refuses the call: the request is malformed, the memory switch is off,
 * the call comes from a delegated session, its thread is unknown, no turn is running in it, that turn is an unattended run, and
 * the turn has written as often as it may. Otherwise the memory rules decide, and a call they accept counts as a write.
 */
export function memoryOperations(deps: MemoryOperationsDeps): MemoryOperations {
  const { store, execution } = deps;
  const writesPerTurn = deps.writesPerTurn ?? limitValue("memory.writes_per_turn");
  /**
   * How often the running turn of a thread has written. Not persisted: a turn in flight is not replayed after a restart.
   * Only running turns are kept: each call first drops the count of a turn that has ended, so ended turns and deleted threads leave nothing.
   */
  const writes = new Map<string, { turnId: string; count: number }>();
  const dropEnded = (): void => {
    for (const [threadId, entry] of writes) if (execution.runningTurn(threadId)?.turn.id !== entry.turnId) writes.delete(threadId);
  };

  return async (rawCaller, rawRequest) => {
    const reject = (code: RuntimeMemoryRejectionCode, message: string, fields: Record<string, string | undefined> = {}): RuntimeMemoryOperationResult => {
      log.warn("memory.operation_rejected", { code, ...fields });
      return { status: "rejected", code, message };
    };
    // The caller and request come from the Adapter, which forwards what an agent sent: check both before using them.
    const caller = RuntimeScheduleCallerSchema.safeParse(rawCaller);
    const parsed = RuntimeMemoryOperationSchema.safeParse(rawRequest);
    if (!caller.success || !parsed.success) {
      const issue = parsed.success ? caller.error!.issues[0] : parsed.error.issues[0];
      return reject("invalid_request", `Invalid memory request: ${issue?.path.map(String).join(".") || "value"}: ${issue?.message ?? "invalid"}`);
    }
    const request = parsed.data;
    const fields = { action: request.action };
    if (!store.memory.isEnabled(MEMORY_WORKSPACE_ID)) {
      return reject("memory_disabled", "Short-term memory is switched off, so notes cannot be changed. Tell the user; do not retry.", fields);
    }
    if (caller.data.delegated) {
      return reject("memory_caller_delegated", "Notes can be changed only by the main agent, not from a delegated session.", fields);
    }
    const threadId = store.threadIdByHandle(caller.data.thread);
    if (threadId === null) return reject("not_found", "The conversation is not known.", fields);
    // An agent acts for a user only while that user's turn is running.
    const running = execution.runningTurn(threadId);
    if (!running) return reject("memory_caller_inactive", "No turn is running in this conversation, so notes cannot be changed from it.", { ...fields, thread_id: threadId });
    const turnId = running.turn.id;
    const logged = { ...fields, thread_id: threadId, turn_id: turnId };
    if (store.schedules.runOfTurn(turnId)) {
      return reject("memory_write_forbidden", "This is an unattended run: it can read the notes but not change them.", logged);
    }
    dropEnded();
    const written = writes.get(threadId)?.count ?? 0;
    if (written >= writesPerTurn) {
      return reject("memory_write_limit_reached",
        `This turn has already changed notes ${writesPerTurn} times and accepts no more. Tell the user, and continue in the next turn.`, logged);
    }

    try {
      const writer = { threadId, turnId };
      let response: RuntimeMemoryOperationResponse;
      if (request.action === "add") {
        const note = store.memory.add(MEMORY_WORKSPACE_ID, writer, request.text);
        response = { action: "add", note_id: note.noteId, undelivered: note.undelivered };
      } else if (request.action === "replace") {
        const note = store.memory.replace(MEMORY_WORKSPACE_ID, writer, request.note_id, request.text);
        response = { action: "replace", note_id: note.noteId, undelivered: note.undelivered };
      } else {
        store.memory.remove(MEMORY_WORKSPACE_ID, request.note_id, { source: "agent", threadId });
        response = { action: "remove", note_id: request.note_id };
      }
      writes.set(threadId, { turnId, count: written + 1 });
      return { status: "ok", response };
    } catch (error) {
      // A refusal by the memory rules is one the agent can act on, and does not count as a write; anything else is unexpected.
      if (!(error instanceof MemoryError)) throw error;
      return reject(error.code, error.message, logged);
    }
  };
}
