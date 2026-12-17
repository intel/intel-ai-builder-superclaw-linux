// SPDX-License-Identifier: Apache-2.0
// The public shape of Runtime objects, shared by HTTP responses and the instance events.
import type { RuntimeApproval, RuntimeMessageModel, RuntimeMessageTokens, RuntimeTraceApproval, RuntimeThread, RuntimeTurn, RuntimeTurnErrorCode,
  RuntimeTurnTokens } from "@superclaw/contracts";
import { LrmInstanceDataPlaneErrorCodeSchema } from "@superclaw/contracts";
import type { AdapterErrorCode } from "../adapter/errors";
import type { MessageModel, MessageTokens, TurnTokens } from "../adapter/types";
import type { Approval, Thread, Turn } from "./store";

/** Agent-internal failure codes stay private; only their public class is part of the contract. */
const PUBLIC_ERROR_CODES: Partial<Record<NonNullable<Turn["errorCode"]>, RuntimeTurnErrorCode>> = {
  context_exceeded: "context_exceeded",
  generation_budget_exceeded: "generation_budget_exceeded",
  model_unavailable: "model_unavailable", provider_unset: "model_unavailable", unsupported_config: "model_unavailable",
  model_settings_unavailable: "model_unavailable",
  not_ready: "agent_unavailable", startup_failed: "agent_unavailable", startup_timeout: "agent_unavailable",
  process_exited: "agent_unavailable", shutdown_failed: "agent_unavailable", transport_failed: "agent_unavailable",
  native_state_unknown: "agent_unavailable", busy: "agent_unavailable", deleting: "agent_unavailable",
  request_timeout: "interrupted", event_stream_lost: "interrupted", execution_interrupted: "interrupted",
  execution_failed: "execution_failed", incomplete_reply: "execution_failed",
  timeout: "timeout", memory_unavailable: "memory_unavailable", schedule_time_invalid: "schedule_time_invalid",
  invalid_input: "internal", invalid_handle: "internal", not_found: "internal", protocol_error: "internal",
  event_delivery_failed: "internal", approval_closed: "internal", question_closed: "internal", deletion_unconfirmed: "internal",
} satisfies Record<AdapterErrorCode | "model_settings_unavailable" | "schedule_time_invalid" | "timeout" | "memory_unavailable", RuntimeTurnErrorCode>;

export function publicErrorCode(code: Turn["errorCode"]): RuntimeTurnErrorCode {
  if (code === null) return "internal";
  const mapped = PUBLIC_ERROR_CODES[code];
  if (mapped) return mapped;
  const lrm = LrmInstanceDataPlaneErrorCodeSchema.safeParse(code);
  return lrm.success ? lrm.data : "internal";
}

export function publicModel(model: MessageModel | null | undefined): RuntimeMessageModel | null {
  return model ? { provider_id: model.providerID, model_id: model.modelID } : null;
}

export function publicTokens(tokens: MessageTokens): RuntimeMessageTokens {
  return { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cache_read: tokens.cacheRead, cache_write: tokens.cacheWrite };
}

export function publicTurnTokens(tokens: TurnTokens | null): RuntimeTurnTokens | null {
  return tokens && { ...publicTokens(tokens), complete: tokens.complete };
}

/** The public Turn DTO, shared by HTTP responses and the terminal `turn.finished` event. */
export function publicTurn(turn: Turn): RuntimeTurn {
  const tokens = publicTurnTokens(turn.tokens);
  return { id: turn.id, thread_id: turn.threadId, status: turn.status, created_at: turn.createdAt,
    finished_at: turn.finishedAt, error: turn.error === null ? turn.status === "interrupted_unconfirmed"
      ? { code: "interrupted", message: "The previous execution outcome is unconfirmed." } : null
      : { code: publicErrorCode(turn.errorCode), message: turn.error },
    model: publicModel(turn.model), tokens, attachments: turn.attachments.map((path) => ({ path })) };
}

export function publicThread(thread: Thread): RuntimeThread {
  return { id: thread.id, workspace_id: "default", title: thread.title, created_at: thread.createdAt,
    updated_at: thread.updatedAt, active_turn_id: thread.activeTurnId, schedule_id: thread.scheduleId };
}

/** An approval of any status as the trace lists it; the display summary stays out. */
export function publicTraceApproval(approval: Approval): RuntimeTraceApproval {
  return { id: approval.id, agent_ref: approval.agentRef, tool_call_id: approval.toolCallId, permission: approval.permission,
    patterns: [...approval.patterns], status: approval.status, decision: approval.decision, expires_at: approval.expiresAt };
}

export function publicApproval(approval: Approval): RuntimeApproval {
  return { id: approval.id, turn_id: approval.turnId, agent_ref: approval.agentRef,
    summary: approval.summary, tool_call_id: approval.toolCallId, permission: approval.permission,
    patterns: [...approval.patterns], expires_at: approval.expiresAt };
}
