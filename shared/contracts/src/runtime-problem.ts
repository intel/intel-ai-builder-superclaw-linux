// SPDX-License-Identifier: Apache-2.0
/**
 * Runtime API errors: RFC 9457 Problem Details. Owner: Runtime. Every Problem the Runtime itself
 * returns is listed here with its one HTTP status; `type` is `urn:superclaw:<code>`. LRM management
 * business errors keep the LRM's code and status and are described by `RuntimeLrmProblemSchema`;
 * the LRM's `invalid_request` for a management body is therefore 422 on `/v1/lrm/*`, not 400.
 */
import { z } from "zod";

export const RUNTIME_PROBLEMS = {
  invalid_request: { status: 400, description: "The query, headers or body are malformed, a caller identity header was sent, or an operation is not allowed for this resource (for example, renaming a schedule's dedicated thread). On `/v1/lrm/*` the LRM returns it as 422 for an invalid management body." },
  invalid_cursor: { status: 400, description: "The thread list cursor is malformed." },
  path_invalid: { status: 400, description: "A file path is not a workspace-relative path." },
  path_reserved: { status: 403, description: "The path is the agent's workspace-root extension or configuration entry (`.opencode`, `opencode.json` or `opencode.jsonc` and anything under them), which the Files API and attachments do not expose; use the extensions API." },
  read_only: { status: 403, description: "Project extensions are mounted read-only or filesystem permissions deny an extension write." },
  extension_protected: { status: 403, description: "The agent already provides a skill with this name outside the workspace skills, such as a built-in skill; it cannot be created, replaced or deleted." },
  extension_invalid: { status: 422, description: "An extension package, frontmatter or existing configuration is invalid; the saved extension is unchanged." },
  unauthorized: { status: 401, description: "The service Bearer token is missing or wrong." },
  permission_denied: { status: 403, description: "Filesystem permissions deny access to a workspace file; distinct from service Bearer authorization." },
  not_found: { status: 404, description: "No such route, workspace, thread, turn, approval, question, delegation, schedule or file." },
  method_not_allowed: { status: 405, description: "The path exists but not with this method; `Allow` lists the methods it has." },
  thread_busy: { status: 409, description: "The thread already has an active turn." },
  idempotency_mismatch: { status: 409, description: "The `Idempotency-Key` was used before with a different request." },
  result_not_ready: { status: 409, description: "The turn is accepted or running; poll for its terminal state before reading the result." },
  result_unavailable: { status: 409, description: "The turn has ended without a final reply; do not retry this result." },
  approval_closed: { status: 409, description: "The approval was already answered, expired, or its turn ended." },
  approval_busy: { status: 409, description: "Another reply to the same approval is in progress." },
  question_closed: { status: 409, description: "The question was already answered or rejected, expired, or its turn ended." },
  question_busy: { status: 409, description: "Another reply to the same question is in progress." },
  schedule_limit_reached: { status: 409, description: "The instance already holds the most schedules it allows, not counting those disabled as `completed`." },
  schedule_running: { status: 409, description: "Run now: the schedule already has a run queued or executing. Update: a one-time schedule's own scheduled run is queued or executing, so its timing cannot be changed yet." },
  reload_busy: { status: 409, description: "The agent is already being replaced, or an immediate reload is waiting and an idle one was requested; retry after it finishes." },
  is_directory: { status: 409, description: "The path is a directory where a file is required." },
  not_directory: { status: 409, description: "The path, or one of its parents, is not a directory." },
  already_exists: { status: 409, description: "The target path already exists." },
  not_empty: { status: 409, description: "The directory is not empty." },
  replay_unavailable: { status: 410, description: "The event cursor is outside the replay window. For a turn stream it is also one from another boot: read the turn, result and trace instead. For `GET /v1/events` it is before the oldest kept event or after the newest one: subscribe again without `Last-Event-ID`, then read the current state." },
  history_cursor_unavailable: { status: 410, description: "The history item cursor is unknown, from another thread, or its message is gone; reload the first page. Valid cursors survive restart." },
  trace_cursor_unavailable: { status: 410, description: "The trace cursor is unknown, from another turn or delegation, or no longer kept; reload the first page." },
  trace_unavailable: { status: 410, description: "The turn's trace was removed from the agent's context to bound it; the turn and its result are still readable." },
  attachment_too_large: { status: 413, description: "An attachment is larger than `turns.attachment_bytes`." },
  payload_too_large: { status: 413, description: "The request body is over its limit." },
  schedule_invalid: { status: 422, description: "The schedule's timing is invalid: a time in the past or more than 366 days ahead, an interval shorter than the minimum or longer than 366 days, an unparsable cron expression, a local time skipped by a daylight-saving change, or a one-time schedule re-enabled without a future time." },
  question_answer_invalid: { status: 422, description: "The answers do not match the questions: one array per question, at most one answer where `multiple` is false, offered labels only where `custom` is false, no empty or repeated answers. The question stays open." },
  attachment_not_found: { status: 422, description: "An attachment path names no workspace file." },
  attachment_invalid: { status: 422, description: "An attachment escapes the workspace, crosses a symbolic link or is not a regular file." },
  internal: { status: 500, description: "A Runtime bug; `detail` carries no stack trace or secret." },
  upstream_failed: { status: 502, description: "The agent failed the request." },
  lrm_invalid_response: { status: 502, description: "The instance LRM returned an invalid response." },
  rate_limited: { status: 429, description: "The Runtime request rate exceeds its instance budget; wait for Retry-After before retrying." },
  not_ready: { status: 503, description: "The Runtime or the agent is not ready; `/v1/readiness` and `/v1/status` say why." },
  thread_deletion_pending: { status: 503, description: "Native thread deletion is unconfirmed; retry this DELETE after the Retry-After interval." },
  agent_reloading: { status: 503, description: "An agent reload is pending or running, so new turns are not accepted; `/v1/status` reports it." },
  reload_unavailable: { status: 503, description: "Agent reload is not available in this Runtime, or the Runtime is stopping." },
  model_settings_unavailable: { status: 503, description: "Model settings are not synchronized; `/v1/status` reports their state." },
  lrm_unavailable: { status: 503, description: "The instance LRM is unavailable; a write may have committed, so read its state before retrying." },
  lrm_timeout: { status: 504, description: "The instance LRM timed out; a write may have committed, so read its state before retrying." },
} as const satisfies Record<string, { status: number; description: string }>;
export type RuntimeProblemCode = keyof typeof RUNTIME_PROBLEMS;
export const RUNTIME_PROBLEM_CODES = Object.keys(RUNTIME_PROBLEMS) as [RuntimeProblemCode, ...RuntimeProblemCode[]];

export const RuntimeOptionalEventGroupSchema = z.enum(["reasoning", "activity", "artifacts", "citations", "sources"]);

export const RuntimeProblemSchema = z.object({
  type: z.enum(RUNTIME_PROBLEM_CODES.map((code) => `urn:superclaw:${code}` as const) as [string, ...string[]]),
  title: z.string().min(1),
  status: z.number().int().min(400).max(599),
  detail: z.string().min(1),
  /** Quote it when reporting a problem; the Runtime logs the request under it. */
  request_id: z.string().min(1),
  expired_groups: z.array(RuntimeOptionalEventGroupSchema).min(1).optional().describe(
    "Only on turn replay_unavailable when the default window is available: optional groups whose replay expired. Retry with these groups removed; restore durable references from history."),
}).strict().refine((p) => RUNTIME_PROBLEMS[p.type.slice("urn:superclaw:".length) as RuntimeProblemCode]?.status === p.status, {
  message: "status must be the problem type's status",
  path: ["status"],
});
export type RuntimeProblem = z.infer<typeof RuntimeProblemSchema>;
