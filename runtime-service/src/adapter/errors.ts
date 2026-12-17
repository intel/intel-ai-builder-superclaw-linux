// SPDX-License-Identifier: Apache-2.0
import type { AdapterFailure } from "./types";
import { LrmInstanceDataPlaneErrorCodeSchema, LrmInstanceErrorSchema } from "@superclaw/contracts";

const MESSAGES = {
  invalid_input: "The adapter input is invalid.",
  invalid_handle: "The agent reference is invalid for this resource.",
  not_found: "The agent conversation or reference no longer exists.",
  busy: "This agent conversation already has an active native execution.",
  native_state_unknown: "The previous request's native outcome is unknown; this conversation is unavailable until the agent restarts.",
  provider_unset: "No model provider is configured for this agent; it must be restarted with its router connection.",
  deleting: "The agent conversation is being deleted.",
  not_ready: "The agent service is not ready.",
  startup_failed: "The agent service could not start.",
  startup_timeout: "The agent service did not become ready in time.",
  process_exited: "The agent service exited unexpectedly.",
  shutdown_failed: "The agent process tree could not be stopped in time.",
  transport_failed: "The agent service request failed.",
  request_timeout: "The agent service request timed out; execution may still be running.",
  protocol_error: "The agent service returned an invalid response.",
  event_stream_lost: "The native event stream was lost; execution is unconfirmed.",
  event_delivery_failed: "The execution event sink could not accept events.",
  execution_failed: "The agent execution failed.",
  model_unavailable: "The configured model is missing or unavailable.",
  context_exceeded: "The model context budget was exceeded.",
  generation_budget_exceeded: "The model generation budget was exhausted before a complete final reply.",
  execution_interrupted: "Native execution was interrupted; full tool shutdown is unconfirmed.",
  incomplete_reply: "The agent did not return a complete final reply.",
  approval_closed: "The native approval is no longer pending.",
  question_closed: "The agent question is no longer pending.",
  deletion_unconfirmed: "Native conversation deletion could not be confirmed.",
  unsupported_config: "This model configuration cannot be applied by the native agent.",
} as const;

export type AdapterErrorCode = keyof typeof MESSAGES;
export class AdapterError extends Error implements AdapterFailure {
  constructor(readonly code: AdapterErrorCode, readonly httpStatus?: number) {
    super(MESSAGES[code]);
    this.name = "AdapterError";
  }
  safe(): AdapterFailure { return { code: this.code, message: this.message }; }
}

/**
 * A rejected project configuration edit. The message is Adapter-authored guidance for the caller and never contains
 * configuration content, URLs or credentials; Runtime translates the reason into its contract error.
 */
export class ProjectConfigError extends Error {
  constructor(readonly reason: "invalid" | "not_found", message: string) {
    super(message);
    this.name = "ProjectConfigError";
  }
}

export function safeFailure(error: unknown): AdapterFailure {
  return error instanceof AdapterError ? error.safe() : new AdapterError("execution_failed").safe();
}

/**
 * The shared router answers a chat request for a model the user has not configured with HTTP 424
 * (`model_not_configured`, or `auto_route_not_configured` for `auto`). The native layer carries the
 * upstream status as the structured `data.statusCode` of an `APIError`.
 */
const ROUTER_MODEL_NOT_CONFIGURED_STATUS = 424;

/** Non-textual facts of a native error for logs: its class name and HTTP status, never the message or body. */
export function nativeErrorFields(error: unknown): { native_name?: string; status_code?: number } {
  const record = error !== null && typeof error === "object" ? error as { name?: unknown; data?: unknown } : undefined;
  const data = record?.data !== null && typeof record?.data === "object" ? record.data as { statusCode?: unknown } : undefined;
  return {
    ...(typeof record?.name === "string" && /^[A-Za-z0-9_]{1,64}$/.test(record.name) ? { native_name: record.name } : {}),
    ...(typeof data?.statusCode === "number" && Number.isInteger(data.statusCode) ? { status_code: data.statusCode } : {}),
  };
}

/** Decode only the pinned native wrappers for LRM errors, never arbitrary native message text. */
function lrmFailure(data: unknown, name: unknown): AdapterFailure | null {
  if (data === null || typeof data !== "object") return null;
  const fields = data as { responseBody?: unknown; message?: unknown };
  const stream = name === "UnknownError";
  if (!stream && name !== "APIError" && name !== "ContextOverflowError") return null;
  const encoded = stream ? fields.message : fields.responseBody;
  if (typeof encoded !== "string") return null;
  let decoded: unknown;
  try { decoded = JSON.parse(encoded); }
  catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  // HTTP keeps {error:{code,message}}. The pinned Chat SDK emits the inner object for SSE;
  // OpenCode then serializes it into UnknownError.data.message. Extra SDK fields are not forwarded.
  const inner = stream ? decoded : decoded !== null && typeof decoded === "object" ? (decoded as { error?: unknown }).error : undefined;
  const parsed = LrmInstanceErrorSchema.shape.error.extend({ code: LrmInstanceDataPlaneErrorCodeSchema }).strip().safeParse(inner);
  return parsed.success && parsed.data.message.length > 0 ? parsed.data : null;
}

/** Recognized LRM errors retain their contract; other native errors use static safe text. */
export function nativeFailure(error: unknown): AdapterFailure {
  const record = error !== null && typeof error === "object" ? error as { name?: unknown; data?: unknown } : undefined;
  const name = record?.name;
  const lrm = lrmFailure(record?.data, name);
  if (lrm) return lrm;
  if (name === "MessageAbortedError") return new AdapterError("execution_interrupted").safe();
  if (name === "ContextOverflowError") return new AdapterError("context_exceeded").safe();
  if (name === "ProviderModelNotFoundError" || name === "ProviderNoProvidersError" || name === "ModelNotFoundError") {
    return new AdapterError("model_unavailable").safe();
  }
  if (name === "APIError") {
    // Older/malformed router responses without a recognized body retain the status-only fallback.
    const data = record?.data !== null && typeof record?.data === "object" ? record.data as { statusCode?: unknown } : undefined;
    if (data?.statusCode === ROUTER_MODEL_NOT_CONFIGURED_STATUS || data?.statusCode === 504) return new AdapterError("model_unavailable").safe();
  }
  return new AdapterError("execution_failed").safe();
}
