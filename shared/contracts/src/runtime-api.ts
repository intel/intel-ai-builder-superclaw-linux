// SPDX-License-Identifier: Apache-2.0
/**
 * Runtime public API DTOs. Owner: Runtime. Routes, their queries, bodies and errors are listed in
 * `RUNTIME_ROUTES` (runtime-routes.ts); the customer Gateway forwards these payloads unchanged.
 */
import { z } from "zod";
import { DEFAULT_LIMIT_TABLE } from "./instance-budgets.js";
import { RUNTIME_PROBLEMS, RuntimeProblemSchema, RuntimeOptionalEventGroupSchema } from "./runtime-problem.js";
import { RuntimeModelSettingsStatusSchema } from "./runtime-lrm.js";
import { LrmAliasSchema, LrmInstanceDataPlaneErrorCodeSchema, LrmReasoningEffortSchema } from "./lrm-instance.js";
import { A2uiImageAssetsSchema, A2uiSurfaceSchema, validateImageAssetReferences } from "./a2ui.js";
import { WORKSPACE_PATH_PATTERN } from "./workspace-path.js";

const a2ui = A2uiSurfaceSchema.optional().describe("Optional complete immutable display snapshot, identified by surfaceId. Render when present; show output if rendering is unsupported or fails.");
const image_assets = A2uiImageAssetsSchema.optional();

/** The answer to an approval: allow this once, allow it from now on in the session, or deny it. */
export const ApprovalReplySchema = z.enum(["once", "always", "deny"]);
export type ApprovalReply = z.infer<typeof ApprovalReplySchema>;

/** Runtime-owned public references; message/part/call IDs survive restarts. */
export const RuntimeEventRefSchema = z.string().uuid();
const fromAgent = { agent_ref: RuntimeEventRefSchema };
const textPart = {
  ...fromAgent,
  message_id: RuntimeEventRefSchema,
  part_id: RuntimeEventRefSchema,
  text: z.string(),
};
const toolCall = { ...fromAgent, tool_call_id: RuntimeEventRefSchema, tool: z.string().min(1) };
const approval = { approval_id: RuntimeEventRefSchema, agent_ref: RuntimeEventRefSchema.optional() };
const question = { question_id: RuntimeEventRefSchema, agent_ref: RuntimeEventRefSchema.optional() };
/**
 * What a reasoning event's text is known to be. `unclassified`: readable reasoning the upstream supplied, which may be
 * original reasoning, a provider summary or a placeholder; the verified upstream paths keep no provenance this far.
 * Clients must accept values they do not know; new ones may be added when an upstream marks its summaries.
 */
export const RuntimeReasoningKindSchema = z.enum(["unclassified"]);
export type RuntimeReasoningKind = z.infer<typeof RuntimeReasoningKindSchema>;
const reasoningPart = { ...textPart, kind: RuntimeReasoningKindSchema };

/**
 * A file created or changed in the workspace during a turn. One workspace-relative path is one artifact per
 * thread; fields are those of its latest publication. Download it through the file API by `path`.
 */
export const RuntimeWorkspaceArtifactSchema = z.object({
  artifact_id: z.string().uuid(),
  kind: z.literal("workspace"),
  path: z.string().max(4096).regex(new RegExp(WORKSPACE_PATH_PATTERN)),
  name: z.string().min(1),
  media_type: z.string().min(1),
  size: z.number().int().nonnegative(),
  updated_at: z.iso.datetime(),
}).strict();
export type RuntimeWorkspaceArtifact = z.infer<typeof RuntimeWorkspaceArtifactSchema>;

/**
 * A file outside the workspace: `source` names the file service whose resolver the client uses, and
 * `external_file_id` is that service's opaque, case-sensitive ID. Runtime never resolves either. `workspace`
 * is reserved, since workspace files are artifacts checked by Runtime.
 */
export const RuntimeExternalArtifactDeclarationSchema = z.object({
  source: z.string().regex(/^(?!workspace$)[a-z][a-z0-9_.-]{0,63}$/),
  external_file_id: z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/),
  name: z.string().refine((name) => Array.from(name).length <= 255 && name.trim() !== "" && name !== "." && name !== ".."
    && !Array.from(name).some((char) => char === "/" || char === "\\" || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127), "Invalid external artifact name"),
  media_type: z.string().max(100).regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/),
}).strict();
const { source, external_file_id, name: externalName, media_type: externalMediaType } = RuntimeExternalArtifactDeclarationSchema.shape;
export const RuntimeExternalArtifactSchema = z.object({
  artifact_id: z.string().uuid(),
  kind: z.literal("external"),
  source, external_file_id, name: externalName, media_type: externalMediaType,
}).strict();
export type RuntimeExternalArtifact = z.infer<typeof RuntimeExternalArtifactSchema>;
/**
 * An artifact of a turn. `kind` selects the access method and the fields: a client reads `kind` first and
 * ignores a record whose `kind` it does not know.
 */
export const RuntimeArtifactSchema = z.discriminatedUnion("kind", [RuntimeWorkspaceArtifactSchema, RuntimeExternalArtifactSchema]);
export type RuntimeArtifact = z.infer<typeof RuntimeArtifactSchema>;
/**
 * An artifact in a turn's artifact list, with the tool call of its first publication in the turn. A workspace record
 * that a citation of the turn's root reply targets has `cited: true`; events carry no `cited`.
 */
const ofCall = { tool_call_id: z.string().uuid() };
export const RuntimeTurnArtifactSchema = z.discriminatedUnion("kind", [
  RuntimeWorkspaceArtifactSchema.extend({ ...ofCall,
    cited: z.literal(true).describe("The turn's root reply cites this file. Absent otherwise, and on every record of a turn that failed with schedule_time_invalid.").optional() }).strict(),
  RuntimeExternalArtifactSchema.extend(ofCall).strict()]);
export type RuntimeTurnArtifact = z.infer<typeof RuntimeTurnArtifactSchema>;
/**
 * A turn's artifact list, present on request: workspace artifacts in order of first publication in the turn,
 * then external file artifacts in registration order.
 */
const turnArtifacts = {
  artifacts: z.array(RuntimeTurnArtifactSchema).describe("Every artifact the turn published, by any of its agents: workspace artifacts first, one per artifact_id, then external file artifacts.").optional(),
  artifacts_truncated: z.literal(true).describe("Some artifacts of the turn are not listed, because a tool call changed or declared more files than can be published.").optional(),
};
/**
 * What a citation points to: an artifact of the turn or another workspace file that
 * existed as a regular file when the citation was recorded.
 */
export const RuntimeCitationTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("artifact"), artifact_id: z.string().uuid(), path: RuntimeWorkspaceArtifactSchema.shape.path }).strict(),
  z.object({ kind: z.literal("file"), path: RuntimeWorkspaceArtifactSchema.shape.path }).strict(),
]);
export type RuntimeCitationTarget = z.infer<typeof RuntimeCitationTargetSchema>;
/** `[start, end)` in UTF-16 code units of the text it belongs to; `text` is that range's original text. */
export const RuntimeCitationSchema = z.object({
  citation_id: z.string().uuid(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  text: z.string().min(1),
  target: RuntimeCitationTargetSchema,
}).strict();
export type RuntimeCitation = z.infer<typeof RuntimeCitationSchema>;

/** A page returned by search or fetched during this turn; not evidence for any particular claim in the reply. */
export const RuntimeSourceSchema = z.object({
  url: z.string().max(2048).regex(/^https?:\/\/\S+$/).refine((value) => {
    try { const url = new URL(value); return !url.username && !url.password; } catch { return false; }
  }, "must be an HTTP(S) URL without credentials"),
  title: z.string().max(2048).nullable(),
}).strict();
export type RuntimeSource = z.infer<typeof RuntimeSourceSchema>;
export const RuntimeSourcesSchema = z.array(RuntimeSourceSchema).max(64);

/** One question the agent asks. Answer with option labels; free text only where `custom` is true. */
export const RuntimeQuestionPromptSchema = z.object({
  header: z.string(), question: z.string(),
  options: z.array(z.object({ label: z.string().min(1), description: z.string() }).strict()),
  multiple: z.boolean(), custom: z.boolean(),
}).strict();
export type RuntimeQuestionPrompt = z.infer<typeof RuntimeQuestionPromptSchema>;
/** Answer a question batch, or reject all of it. If rejecting stops the agent, the turn ends as `cancelled`; answer a question with `[]` to skip it. */
export const QuestionReplySchema = z.enum(["answer", "reject"]);
export type QuestionReply = z.infer<typeof QuestionReplySchema>;

/**
 * JSON in an SSE data field; its type also names the SSE event. Text completion
 * closes ONE text part (full replacement text), never the turn or its final reply.
 * Reasoning events carry an assistant part's readable reasoning, only to a subscription with `include=reasoning`:
 * the root agent's as reasoning.delta / reasoning.completed, a sub-agent's as one subagent.reasoning.completed per part.
 * Their completion closes that part and never adds to the reply.
 * Activity events (tool.preparing, tool.progress, subagent.text.delta, subagent.delegated) reach only a
 * subscription with `include=activity`; they never add to the reply either.
 * turn.finished wraps the Turn DTO with a type and the final root message ID.
 * New event types may be added: consumers must ignore types they do not know rather than fail an exhaustive match.
 */
export const RuntimeAgentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message.delta"), ...textPart }).strict(),
  z.object({ type: z.literal("message.completed"), ...textPart }).strict(),
  z.object({ type: z.literal("reasoning.delta"), ...reasoningPart }).strict(),
  z.object({ type: z.literal("reasoning.completed"), ...reasoningPart }).strict(),
  z.object({ type: z.literal("subagent.text.delta"), ...textPart }).strict(),
  z.object({ type: z.literal("subagent.text.completed"), ...textPart }).strict(),
  z.object({ type: z.literal("subagent.reasoning.completed"), ...reasoningPart }).strict(),
  z.object({ type: z.literal("tool.preparing"), ...toolCall }).strict(),
  z.object({ type: z.literal("tool.started"), ...toolCall, input: z.record(z.string(), z.unknown()).nullable() }).strict(),
  z.object({ type: z.literal("tool.progress"), ...toolCall, elapsed_ms: z.number().int().positive() }).strict(),
  z.object({ type: z.literal("tool.finished"), ...toolCall, status: z.enum(["ok", "error"]), output: z.string(), a2ui, image_assets }).strict().superRefine(validateImageAssetReferences),
  z.object({ type: z.literal("subagent.started"), ...fromAgent, parent_agent_ref: RuntimeEventRefSchema }).strict(),
  z.object({ type: z.literal("subagent.delegated"), ...fromAgent, parent_agent_ref: RuntimeEventRefSchema, tool_call_id: RuntimeEventRefSchema }).strict(),
  // Retained name only: the current Adapter has no independent child-ended producer.
  z.object({ type: z.literal("subagent.finished"), ...fromAgent, status: z.enum(["ok", "error"]).optional() }).strict(),
  z.object({ type: z.literal("context.compaction"), ...fromAgent, phase: z.enum(["started", "completed"]) }).strict(),
  // The root agent's latest completed model call: its input-side tokens (input plus cache) against the alias's usable input window.
  z.object({ type: z.literal("context.usage"), ...fromAgent, used_tokens: z.number().int().nonnegative(),
    usable_tokens: z.number().int().positive() }).strict(),
  // A model call of the agent waiting for a local model slot: `position` 1 is next; `waited_ms` counts from the call's
  // first arrival at the queue, across its retries; on `ended` it is the last value seen.
  z.discriminatedUnion("phase", [
    z.object({ type: z.literal("model.queue"), ...fromAgent, phase: z.enum(["started", "updated"]),
      position: z.number().int().min(1), waited_ms: z.number().int().nonnegative() }).strict(),
    z.object({ type: z.literal("model.queue"), ...fromAgent, phase: z.literal("ended"),
      position: z.null(), waited_ms: z.number().int().nonnegative() }).strict(),
  ]),
  z.object({ type: z.literal("approval.requested"), ...approval, text: z.string(), tool_call_id: RuntimeEventRefSchema.nullable(),
    permission: z.string().min(1), patterns: z.array(z.string()) }).strict(),
  z.object({ type: z.literal("approval.resolved"), ...approval, reply: ApprovalReplySchema }).strict(),
  z.object({ type: z.literal("approval.expired"), ...approval }).strict(),
  z.object({ type: z.literal("question.requested"), ...question, tool_call_id: RuntimeEventRefSchema,
    questions: z.array(RuntimeQuestionPromptSchema).min(1) }).strict(),
  z.object({ type: z.literal("question.resolved"), ...question, reply: QuestionReplySchema }).strict(),
  z.object({ type: z.literal("question.expired"), ...question }).strict(),
  // Sent only to subscriptions that opt into these groups.
  z.discriminatedUnion("kind", [
    z.object({ type: z.literal("artifact.available"), ...fromAgent, tool_call_id: RuntimeEventRefSchema, ...RuntimeWorkspaceArtifactSchema.shape }).strict(),
    z.object({ type: z.literal("artifact.available"), ...fromAgent, tool_call_id: RuntimeEventRefSchema, ...RuntimeExternalArtifactSchema.shape }).strict(),
  ]),
  z.object({ type: z.literal("artifact.updated"), ...fromAgent, tool_call_id: RuntimeEventRefSchema, ...RuntimeWorkspaceArtifactSchema.shape }).strict(),
  z.object({ type: z.literal("artifact.truncated"), ...fromAgent, tool_call_id: RuntimeEventRefSchema }).strict(),
  z.object({ type: z.literal("citation.added"), ...fromAgent, message_id: RuntimeEventRefSchema, part_id: RuntimeEventRefSchema,
    ...RuntimeCitationSchema.shape }).strict(),
  z.object({ type: z.literal("sources.updated"), ...fromAgent, message_id: RuntimeEventRefSchema,
    sources: RuntimeSourcesSchema }).strict(),
]);
export type RuntimeAgentEvent = z.infer<typeof RuntimeAgentEventSchema>;

/**
 * Optional event groups a turn subscription can add. Each group is one source of content and no event is in two
 * groups. `reasoning`: the model's readable reasoning text (reasoning.delta, reasoning.completed,
 * subagent.reasoning.completed). `activity`: the progress of tool calls and sub-agents (tool.preparing, tool.progress,
 * subagent.text.delta, subagent.delegated). `artifacts`: workspace files created or changed and external file
 * references; `citations`: references in reply text.
 * A new event of another source gets a new group; each keeps the shared event id sequence.
 */
export const RuntimeTurnEventGroupSchema = RuntimeOptionalEventGroupSchema;
export type RuntimeTurnEventGroup = z.infer<typeof RuntimeTurnEventGroupSchema>;
/** A comma-separated list of groups, each at most once; an unknown or repeated group or an empty item is rejected. */
const groupList = (names: string) => z.string().regex(/^[a-z_]+(,[a-z_]+)*$/, "must be a comma-separated list of groups")
  .describe(`Comma-separated optional groups, each at most once: ${names}.`).transform((value) => value.split(","));
const distinct = (items: readonly string[]) => new Set(items).size === items.length;
/**
 * `GET .../turns/{turn_id}/events`. `include` is a comma-separated list of event groups, each at most once, added to
 * this connection only; an unknown or repeated group, an empty item or a repeated `include` parameter is rejected.
 */
export const RuntimeTurnEventsQuerySchema = z.object({
  include: groupList("reasoning, activity, artifacts, citations, sources").pipe(z.array(RuntimeTurnEventGroupSchema).refine(distinct, "repeats a group")).optional(),
}).strict();
export type RuntimeTurnEventsQuery = z.infer<typeof RuntimeTurnEventsQuerySchema>;

/** History groups: `artifacts` adds the page's `turn_artifacts`, the artifact list of each turn on the page; `citations` and `sources` add to assistant items. Reasoning is not kept in history. */
export const RuntimeHistoryGroupSchema = z.enum(["artifacts", "citations", "sources"]);
export type RuntimeHistoryGroup = z.infer<typeof RuntimeHistoryGroupSchema>;
/** Limit counts visible history items, not native messages; cursor is a persistent item ID. */
export const RuntimeHistoryQuerySchema = z.object({ cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  include: groupList("artifacts, citations, sources").pipe(z.array(RuntimeHistoryGroupSchema).refine(distinct, "repeats a group")).optional() }).strict();
export type RuntimeHistoryQuery = z.infer<typeof RuntimeHistoryQuerySchema>;

/**
 * A workspace file a turn refers to, by the file API's relative path syntax without control
 * characters, and at most 4096 characters (PATH_MAX). The Runtime also checks, at submission
 * only, that it exists, is a regular file reached without symbolic links, and is within
 * `turns.attachment_bytes`.
 */
export const RuntimeAttachmentSchema = z.object({
  path: z.string().max(4096).regex(new RegExp(WORKSPACE_PATH_PATTERN)),
}).strict();
export type RuntimeAttachment = z.infer<typeof RuntimeAttachmentSchema>;

/** Workspace file operations denied by filesystem permissions, not by the Runtime bearer token. */
export const RuntimeFilePermissionProblemSchema = z.object({
  ...RuntimeProblemSchema.shape,
  type: z.literal("urn:superclaw:permission_denied"),
  status: z.literal(403),
}).strict();
export type RuntimeFilePermissionProblem = z.infer<typeof RuntimeFilePermissionProblemSchema>;

const attachmentsMax = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "turns.attachments_max");
if (!attachmentsMax) throw new Error("The limit table has no turns.attachments_max");

/**
 * `POST /v1/workspaces/{workspace_id}/turns`. Omitted and empty attachments are the same. Paths must also be distinct,
 * which the Runtime checks; order is kept and is part of the Idempotency-Key comparison.
 */
export const RuntimeTurnCreateRequestSchema = z.object({
  // One text item for now; more items and item types are additive later. The text may be blank only when the turn has attachments.
  input: z.array(z.object({ type: z.literal("text"), text: z.string().meta({ description: "The message text. It must contain a non-whitespace character unless the turn has `attachments`; with attachments it may be empty." }) }).strict()).min(1).max(1),
  thread_id: z.string().min(1).optional(),
  attachments: z.array(RuntimeAttachmentSchema).max(attachmentsMax.value).optional(),
  // Required: the Runtime API has no default model. Part of the Idempotency-Key comparison.
  model: LrmAliasSchema.meta({
    description: "The LRM model alias this turn uses. Choose an `alias` whose `status` is `ready` in `aliases` of `GET /v1/lrm/model-settings`; " +
      "the same value is reported as `Turn.model.model_id`. A valid alias that is unavailable when the turn runs is still " +
      "accepted (202) and the turn then fails with the LRM error code (for example `model_not_configured`); " +
      "`model_unavailable` is the fallback when the native agent supplies no recognized LRM error.",
  }),
  // Part of the Idempotency-Key comparison when present.
  reasoning_effort: LrmReasoningEffortSchema.optional().meta({
    description: "Reasoning effort for this turn only. Allowed for `local-model` and `cloud-model` when the value is in " +
      "that alias's `reasoning_efforts` of `GET /v1/lrm/model-settings`; otherwise, and always with `auto`, 400 " +
      "`invalid_request`. Omitted: the alias's saved default (`reasoning_effort`), or for `auto` that of the model it routes to.",
  }),
}).strict().superRefine((request, context) => {
  // Zod runs this check even when `input` itself is invalid, so the item may be missing.
  const text = request.input[0]?.text;
  if (text !== undefined && !/\S/.test(text) && !request.attachments?.length) {
    context.addIssue({ code: "custom", path: ["input", 0, "text"], message: "must not be blank unless the turn has attachments" });
  }
});
export type RuntimeTurnCreateRequest = z.infer<typeof RuntimeTurnCreateRequestSchema>;

/** Omitted mode waits for all already accepted turns. */
export const RuntimeAgentReloadRequestSchema = z.object({
  mode: z.enum(["immediate", "when_idle"]).optional(),
}).strict();
export type RuntimeAgentReloadRequest = z.infer<typeof RuntimeAgentReloadRequestSchema>;

/** Reload admission and coordination errors, distinct from the legacy instance error table. */
export const RuntimeAgentReloadProblemSchema = z.discriminatedUnion("type", [
  z.object({ ...RuntimeProblemSchema.shape, type: z.literal("urn:superclaw:agent_reloading"), status: z.literal(503) }).strict(),
  z.object({ ...RuntimeProblemSchema.shape, type: z.literal("urn:superclaw:reload_busy"), status: z.literal(409) }).strict(),
  z.object({ ...RuntimeProblemSchema.shape, type: z.literal("urn:superclaw:reload_unavailable"), status: z.literal(503) }).strict(),
]);
export type RuntimeAgentReloadProblem = z.infer<typeof RuntimeAgentReloadProblemSchema>;

/** Latest operation in this Runtime boot only; no automatic replay after a process restart.
 * `failed` is best-effort to observe: the Runtime immediately exits with the service-fault code. */
export const RuntimeAgentReloadSchema = z.object({
  id: z.string().uuid(),
  boot_id: z.string().uuid(),
  mode: z.enum(["immediate", "when_idle"]),
  state: z.enum(["waiting", "reloading", "succeeded", "failed"]),
  created_at: z.iso.datetime(),
  finished_at: z.iso.datetime().nullable(),
  error: z.object({ code: z.literal("agent_reload_failed"), message: z.string().min(1) }).strict().nullable(),
}).strict();
export type RuntimeAgentReload = z.infer<typeof RuntimeAgentReloadSchema>;
/** `GET /v1/agent/reload`: the latest operation of this boot, or null before the first. */
export const RuntimeAgentReloadStatusSchema = RuntimeAgentReloadSchema.nullable();
export type RuntimeAgentReloadStatus = z.infer<typeof RuntimeAgentReloadStatusSchema>;

/** OpenCode's reported provider and model: the LRM alias the request used (for example `auto`), not the upstream model LRM resolved it to. */
export const RuntimeMessageModelSchema = z.object({ provider_id: z.string().min(1), model_id: z.string().min(1) }).strict();
export type RuntimeMessageModel = z.infer<typeof RuntimeMessageModelSchema>;

const tokenCount = z.number().int().nonnegative();
/**
 * OpenCode's token counts summed over every model call of the turn: root steps, subagents and compaction.
 * `input` excludes cache reads and writes. `complete` is false when the turn did not complete or a call
 * reported no usage; the figures are then a lower bound. Unknown usage is never reported as zero.
 */
const tokenCounts = { input: tokenCount, output: tokenCount, reasoning: tokenCount, cache_read: tokenCount, cache_write: tokenCount };
export const RuntimeTurnTokensSchema = z.object({ ...tokenCounts, complete: z.boolean() }).strict();
export type RuntimeTurnTokens = z.infer<typeof RuntimeTurnTokensSchema>;

/**
 * Closed, public failure classes of a turn. Only the explicit LRM data-plane subset is reused unchanged;
 * management-only codes are not Turn failures. Agent-internal codes map onto Runtime classes.
 * Clients branch on `code`, never on `message`. Handling groups are not exact equivalence or blanket retry rules:
 * - Context recovery: `context_exceeded`, `context_length_exceeded`, `context_compaction_exhausted`.
 *   A failed turn already exhausted or failed native recovery; reduce context, start a new thread or choose a larger window.
 * - Configuration/routing: `model_unavailable`, `model_not_configured`, `auto_route_not_configured`,
 *   `provider_not_configured`, `credentials_unavailable`, `context_window_unknown`, `auto_route_unavailable`, `auto_route_failed`.
 *   Refresh model settings; repair the specific missing configuration, key access, window or routing dependency.
 * - Upstream: `upstream_auth`, `upstream_rate_limited`, `upstream_model_unavailable`, `upstream_timeout`,
 *   `upstream_rejected`, `upstream_unavailable`, `upstream_invalid_response`. Fix credentials/model/request errors;
 *   only retry transient failures deliberately, considering partial side effects.
 * - Local model capacity: `local_model_busy`. The local model service had no free request slot within the total queue wait,
 *   including the agent's retries, and the request was not sent; retry later or when other turns have finished.
 * - LRM service/request: `storage_unavailable`, `service_stopping`, `invalid_request`, `internal_error`.
 *   On a Turn, `invalid_request` means LRM rejected the agent's inference request, not that Runtime rejected POST /turns;
 *   `internal_error` is an LRM failure, distinct from Runtime's `internal`. Diagnose the failing component.
 * - `context_exceeded`: native context-overflow fallback without a recognized LRM cause.
 * - `generation_budget_exceeded`: the native final root reply ended at its generation limit (`length`).
 * - `model_unavailable`: native model failure without a recognized LRM cause, or Runtime model-settings coordination failure.
 * - `agent_unavailable`: the agent service could not run or reach the turn; a later turn may succeed.
 * - `interrupted`: execution stopped before an outcome was confirmed; its side effects may be partial.
 * - `execution_failed`: the agent ran but did not produce a complete reply.
 * - `timeout`: a scheduled run was cancelled for executing longer than `schedules.run_timeout_seconds`. Ordinary turns have no time limit.
 * - `memory_unavailable`: the Runtime could not read or save the short-term memory for the turn. The turn never reached the
 *   agent, so submit it again; if it keeps failing, switching short-term memory off lets turns run without it, provided the
 *   switch can still be saved.
 * - `schedule_time_invalid`: a schedule time submitted in the turn exceeded a limit the user may have asked to exceed (a delay
 *   of zero or less, too short an interval or frequency, more than 366 days ahead), so the Runtime stopped the turn rather
 *   than let the agent substitute another time. Operations completed earlier in the turn remain effective. Show the message,
 *   do not replay the turn automatically, and check the schedule list before the user asks again with a new time.
 * - `internal`: any other failure.
 */
export const RuntimeTurnErrorCodeSchema = z.enum(["context_exceeded", "generation_budget_exceeded", "model_unavailable", "agent_unavailable",
  "interrupted", "execution_failed", "timeout", "memory_unavailable", "schedule_time_invalid", "internal", ...LrmInstanceDataPlaneErrorCodeSchema.options]).describe(
  "Turn failure handling groups (not exact equivalence or blanket retry rules): " +
  "context: context_exceeded, context_length_exceeded, context_compaction_exhausted (reduce context, start a new thread or select a larger window); " +
  "configuration/routing: model_unavailable, model_not_configured, auto_route_not_configured, provider_not_configured, credentials_unavailable, context_window_unknown, auto_route_unavailable, auto_route_failed (refresh settings and repair the specific dependency); " +
  "upstream: upstream_auth, upstream_rate_limited, upstream_model_unavailable, upstream_timeout, upstream_rejected, upstream_unavailable, upstream_invalid_response (fix credentials/model/request errors; retry transient failures deliberately, considering partial side effects); " +
  "local model capacity: local_model_busy (no free slot on the local model service within the total queue wait, including the agent's retries; the request was not sent, retry later); " +
  "LRM service/request: storage_unavailable, service_stopping, invalid_request, internal_error. " +
  "On a Turn, invalid_request means LRM rejected the agent's inference request, not Runtime's POST /turns; internal_error belongs to LRM, internal to Runtime. " +
  "schedule_time_invalid: a submitted schedule time exceeded a schedule limit and the turn stopped; earlier operations in the turn remain effective (do not replay automatically; check the schedule list before asking again). " +
  "Only the explicit LRM data-plane subset is included. Branch on code, never message.",
);
export type RuntimeTurnErrorCode = z.infer<typeof RuntimeTurnErrorCodeSchema>;

/** The current Runtime Turn response and terminal SSE payload (distinct from the legacy instance Turn). */
export const RuntimeTurnSchema = z.object({
  id: z.string().uuid(), thread_id: z.string().uuid(),
  status: z.enum(["accepted", "running", "completed", "failed", "cancelled", "interrupted_unconfirmed"]),
  created_at: z.iso.datetime(), finished_at: z.iso.datetime().nullable(),
  error: z.object({ code: RuntimeTurnErrorCodeSchema, message: z.string().min(1) }).strict().nullable(),
  model: RuntimeMessageModelSchema.nullable(), tokens: RuntimeTurnTokensSchema.nullable(),
  attachments: z.array(RuntimeAttachmentSchema),
}).strict();
export type RuntimeTurn = z.infer<typeof RuntimeTurnSchema>;
export const RuntimeTurnFinishedEventSchema = z.object({ type: z.literal("turn.finished"), turn: RuntimeTurnSchema,
  final_message_id: RuntimeEventRefSchema.nullable() }).strict();
export type RuntimeTurnFinishedEvent = z.infer<typeof RuntimeTurnFinishedEventSchema>;
/** Terminal result reads cannot become ready by retrying. */
export const RuntimeResultUnavailableProblemSchema = z.object({ ...RuntimeProblemSchema.shape,
  type: z.literal("urn:superclaw:result_unavailable"), status: z.literal(409) }).strict();
export const RuntimeThreadDeletionPendingProblemSchema = z.object({ ...RuntimeProblemSchema.shape,
  type: z.literal("urn:superclaw:thread_deletion_pending"), status: z.literal(503) }).strict();

/**
 * Runtime thread; only accepted/running turns are active, so an idle thread has null. `schedule_id` names the
 * schedule a schedule thread belongs to, and is null for every other thread.
 */
export const RuntimeThreadSchema = z.object({
  id: z.string().uuid(), workspace_id: z.string().min(1), title: z.string().nullable(),
  created_at: z.iso.datetime(), updated_at: z.iso.datetime(), active_turn_id: z.string().uuid().nullable(),
  schedule_id: z.string().uuid().nullable(),
}).strict();
export type RuntimeThread = z.infer<typeof RuntimeThreadSchema>;

export const RuntimeThreadPageSchema = z.object({
  items: z.array(RuntimeThreadSchema), next_cursor: z.string().min(1).nullable(),
}).strict();
export type RuntimeThreadPage = z.infer<typeof RuntimeThreadPageSchema>;

/** A different request cannot start a second turn on the same thread. */
export const RuntimeThreadBusyProblemSchema = z.object({
  ...RuntimeProblemSchema.shape,
  type: z.literal("urn:superclaw:thread_busy"), status: z.literal(409),
}).strict();
export type RuntimeThreadBusyProblem = z.infer<typeof RuntimeThreadBusyProblemSchema>;

/** Ordered root-conversation text and tools; native references and tool arguments are not exposed. */
const historyIdentity = { id: z.string().uuid(), message_id: z.string().uuid(), turn_id: z.string().uuid().nullable(), created_at: z.iso.datetime() };
export const RuntimeHistoryItemSchema = z.discriminatedUnion("role", [
  z.object({ ...historyIdentity, role: z.literal("user"), text: z.string(), attachments: z.array(RuntimeAttachmentSchema).min(1).optional() }).strict(),
  z.object({ ...historyIdentity, role: z.literal("assistant"), text: z.string(), model: RuntimeMessageModelSchema.nullable(),
    citations: z.array(RuntimeCitationSchema).optional(), sources: RuntimeSourcesSchema.optional() }).strict(),
  z.object({ ...historyIdentity, role: z.literal("tool"), tool_call_id: z.string().uuid().nullable(), tool: z.string(), status: z.enum(["pending", "running", "ok", "error"]), output: z.string(), a2ui, image_assets }).strict().superRefine(validateImageAssetReferences),
]);
export type RuntimeHistoryItem = z.infer<typeof RuntimeHistoryItemSchema>;

/** The artifact list of one turn that has items on a history page, read when the page is built. */
export const RuntimeHistoryTurnArtifactsSchema = z.object({
  turn_id: z.string().uuid(),
  artifacts: z.array(RuntimeTurnArtifactSchema).describe("Every artifact the turn published so far, in the order of the turn result's list; empty when it published none."),
  artifacts_truncated: turnArtifacts.artifacts_truncated,
}).strict();
export type RuntimeHistoryTurnArtifacts = z.infer<typeof RuntimeHistoryTurnArtifactsSchema>;

/**
 * Each page is chronological. The first page is the most recent; next_cursor
 * fetches an OLDER page, which clients prepend without reversing its items.
 * Cursors are thread-bound history item IDs and survive Runtime restarts.
 */
export const RuntimeHistoryPageSchema = z.object({
  items: z.array(RuntimeHistoryItemSchema),
  next_cursor: z.string().uuid().nullable(),
  turn_artifacts: z.array(RuntimeHistoryTurnArtifactsSchema).describe("With include=artifacts: one entry per distinct non-null turn_id of items, in order of first appearance; an empty array when items is empty.").optional(),
}).strict();
export type RuntimeHistoryPage = z.infer<typeof RuntimeHistoryPageSchema>;

/** Unknown, wrong-thread or vanished-message cursors require a fresh first page. */
export const RuntimeHistoryCursorProblemSchema = z.object({
  ...RuntimeProblemSchema.shape,
  type: z.literal("urn:superclaw:history_cursor_unavailable"),
  status: z.literal(RUNTIME_PROBLEMS.history_cursor_unavailable.status),
}).strict();
export type RuntimeHistoryCursorProblem = z.infer<typeof RuntimeHistoryCursorProblemSchema>;

/** Durable public IDs are Runtime UUIDs; times are ISO-8601, never inferred from event arrival. */
const traceMessage = { message_id: z.string().uuid(), created_at: z.iso.datetime(),
  started_at: z.iso.datetime().nullable(), finished_at: z.iso.datetime().nullable() };
/**
 * OpenCode's model and token counts for the one model call that produced this assistant message; every record
 * of the same `message_id` repeats them. `input` excludes cache. Null when not reported; never reported as zero.
 */
export const RuntimeMessageTokensSchema = z.object(tokenCounts).strict();
export type RuntimeMessageTokens = z.infer<typeof RuntimeMessageTokensSchema>;
const traceCallError = z.object({ code: RuntimeTurnErrorCodeSchema, message: z.string().min(1) }).strict().nullable();
/**
 * `finish_reason` is the native finish reason of the same model call: for example `stop`, `tool-calls` or `length`;
 * null while the call is unfinished or when not reported. Clients must accept values they do not know.
 */
const traceCall = { model: RuntimeMessageModelSchema.nullable(), tokens: RuntimeMessageTokensSchema.nullable(),
  finish_reason: z.string().min(1).nullable(),
  call_error: traceCallError.describe("The error the model call ended with, with a turn error code and redacted message; null when it ended without one."),
  reasoning_effort: LrmReasoningEffortSchema.nullable().describe("The reasoning effort the turn requested for this call; null when it requested none and the model's saved default applied."),
  first_output_ms: z.number().int().nonnegative().nullable().describe(
    "Milliseconds from when the agent started this step to its first text or reasoning output. Not the upstream's time to first byte: " +
    "it includes request preparation, LRM routing and any local model queue wait. Null when the step produced neither."),
};
const traceErrorKind = z.enum(["interrupted", "denied", "invalid_input", "failed"]).nullable().describe(
  "How the call failed: denied (an approval was denied or expired), interrupted (stopped before it finished), " +
  "invalid_input (its arguments did not match the tool's schema) or failed; null unless status is error.");
const traceTool = { ...traceMessage, ...traceCall, tool_call_id: z.string().uuid(), status: z.enum(["pending", "running", "ok", "error"]),
  input: z.record(z.string(), z.unknown()).nullable(), error_kind: traceErrorKind };
export const RuntimeTraceItemSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), ...traceMessage, text: z.string() }).strict(),
  z.object({ role: z.literal("assistant"), ...traceMessage, ...traceCall, text: z.string() }).strict(),
  z.object({ role: z.literal("tool"), ...traceTool, tool: z.string(), output: z.string(),
    output_truncated: z.boolean().nullable().describe("Whether output is a shortened form of what the tool returned; null when not reported."),
    a2ui, image_assets }).strict().superRefine(validateImageAssetReferences),
  z.object({ role: z.literal("delegation"), ...traceTool, delegation_id: z.string().uuid(),
    child_ref: z.string().uuid(), summary: z.string().nullable(),
    child_status: z.enum(["unknown", "running", "completed", "failed", "cancelled"]).describe(
      "The child's own state for this delegation, from its last model call in the delegation: running only while the turn and the call run; " +
      "unknown when the child did not finish, its messages for this delegation lie beyond the read limit, or its session no longer exists; " +
      "any other failure to read the child fails the page with 502 upstream_failed. Independent of the delegation call's status."),
    child_error: traceCallError.describe("The child's last call error when child_status is failed or cancelled; null otherwise."),
    child_tokens: RuntimeTurnTokensSchema.nullable().describe(
      "The child's own model calls in this delegation, summed, without the delegations it started; null when it made none or they could not all be read."),
  }).strict(),
]);
export type RuntimeTraceItem = z.infer<typeof RuntimeTraceItemSchema>;

/**
 * An approval of the turn in any status. `decision` is null while pending, and also for an approval a restart
 * closed, which no one answered. `summary` is left out: it is for display only.
 */
export const RuntimeTraceApprovalSchema = z.object({
  id: z.string().uuid(), agent_ref: z.string().min(1).nullable(), tool_call_id: RuntimeEventRefSchema.nullable(),
  permission: z.string().min(1), patterns: z.array(z.string()),
  status: z.enum(["pending", "answered", "expired", "closed"]), decision: z.enum(["once", "always", "deny"]).nullable(),
  expires_at: z.iso.datetime(),
}).strict();
export type RuntimeTraceApproval = z.infer<typeof RuntimeTraceApprovalSchema>;

/**
 * One wait of an agent of the turn for the local model service. `agent_ref` matches only the same turn's events;
 * `child_ref` is the `child_ref` of that child's delegation items, null for the root agent. `started_at` is when
 * Runtime first saw the wait, `waited_ms` had passed by then; `ended_at` is null while it is open, and `waited_ms`
 * is the last value seen.
 */
export const RuntimeTraceQueueWaitSchema = z.object({
  agent_ref: z.string().uuid(), child_ref: z.string().uuid().nullable(),
  started_at: z.iso.datetime(), ended_at: z.iso.datetime().nullable(),
  first_position: z.number().int().min(1), waited_ms: z.number().int().nonnegative(),
}).strict();
export type RuntimeTraceQueueWait = z.infer<typeof RuntimeTraceQueueWaitSchema>;

/**
 * Each page is chronological; next_cursor is bound to this turn and delegation, if any. The optional fields appear on
 * every page of a request that includes their group, whichever scope is read: `artifacts` and `artifacts_truncated`
 * are the whole turn's artifact list as the turn result returns it, `turn` is the turn as `GET .../turns/{id}` returns
 * it, `approvals` holds every approval of the turn, and `queue_waits` every stored local model queue wait of the turn,
 * in `started_at` order.
 */
export const RuntimeTracePageSchema = z.object({ items: z.array(RuntimeTraceItemSchema), next_cursor: z.string().uuid().nullable(),
  ...turnArtifacts, turn: RuntimeTurnSchema.optional(), approvals: z.array(RuntimeTraceApprovalSchema).optional(),
  queue_waits: z.array(RuntimeTraceQueueWaitSchema).optional() }).strict();
export type RuntimeTracePage = z.infer<typeof RuntimeTracePageSchema>;

export const RuntimeTraceGroupSchema = z.enum(["artifacts", "turn", "approvals", "queue"]);
export type RuntimeTraceGroup = z.infer<typeof RuntimeTraceGroupSchema>;
/** `include` is a comma-separated list of groups, each at most once. */
export const RuntimeTraceQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().uuid().optional(),
  delegation_id: z.string().uuid().optional(),
  include: groupList("artifacts, turn, approvals, queue").pipe(z.array(RuntimeTraceGroupSchema).refine(distinct, "repeats a group")).optional(),
}).strict();
export type RuntimeTraceQuery = z.infer<typeof RuntimeTraceQuerySchema>;

/** A cursor from another turn/delegation, or a stale/unknown cursor, requires a fresh first page. */
export const RuntimeTraceCursorProblemSchema = z.object({
  ...RuntimeProblemSchema.shape,
  type: z.literal("urn:superclaw:trace_cursor_unavailable"),
  status: z.literal(RUNTIME_PROBLEMS.trace_cursor_unavailable.status),
}).strict();
export type RuntimeTraceCursorProblem = z.infer<typeof RuntimeTraceCursorProblemSchema>;

/**
 * Startup stages of the Runtime entry, in start order: the instance LRM (only when the entry supervises
 * it), Runtime's first model-settings read from LRM, then the agent (Adapter / OpenCode) and recovery of
 * pending deletions. Readiness does not cover model configuration or upstream availability.
 */
export const RUNTIME_READINESS_STAGES = ["lrm", "model_settings", "agent"] as const;
export const RuntimeReadinessStageIdSchema = z.enum(RUNTIME_READINESS_STAGES);
export type RuntimeReadinessStageId = z.infer<typeof RuntimeReadinessStageIdSchema>;

const readinessStage = {
  stage: RuntimeReadinessStageIdSchema,
  /** Time spent in the stage so far, or in total once it finished; 0 while it has not started. */
  elapsed_ms: z.number().int().nonnegative(),
  /** Expected duration. Past it a running stage is `overdue` and a finished one `slow`; neither is a failure. */
  budget_ms: z.number().int().positive(),
};

/**
 * Why a startup stage failed; the stage itself says where. `startup_failed` covers every other cause,
 * whose detail stays in the entry log. Owner: Runtime.
 */
export const RuntimeReadinessFailureSchema = z.enum([
  "lrm_exited", "lrm_timeout", "model_settings_unavailable", "agent_exited", "agent_timeout", "startup_failed",
]);
export type RuntimeReadinessFailure = z.infer<typeof RuntimeReadinessFailureSchema>;

/**
 * `pending` has not finished within budget; `overdue` past it. `ok`/`slow` finished; `failed` names its
 * reason. Only the first failure is reported: later stages, and one interrupted by it, stay `pending`.
 */
export const RuntimeReadinessStageSchema = z.discriminatedUnion("outcome", [
  z.object({ ...readinessStage, outcome: z.literal("pending") }).strict(),
  z.object({ ...readinessStage, outcome: z.literal("overdue") }).strict(),
  z.object({ ...readinessStage, outcome: z.literal("ok") }).strict(),
  z.object({ ...readinessStage, outcome: z.literal("slow") }).strict(),
  z.object({ ...readinessStage, outcome: z.literal("failed"), reason: RuntimeReadinessFailureSchema }).strict(),
]);
export type RuntimeReadinessStage = z.infer<typeof RuntimeReadinessStageSchema>;

/**
 * `GET /v1/readiness`, bearer-authenticated. Reports startup only: once every stage finished `ok` or `slow`
 * it stays ready for this boot; runtime state (agent probes, model-settings coordination) is `/v1/status`.
 * Until ready, other business routes except `/v1/status` and `/v1/info` return 503 `not_ready`. After a
 * failed stage the entry stops its managed services, keeps answering for `RUNTIME_STARTUP_FAILURE_HOLD_MS`
 * so callers can read the stage and its reason, then exits non-zero; callers must also treat an
 * unreachable instance as not ready.
 */
export const RuntimeReadinessSchema = z.object({
  ready: z.boolean(),
  boot_id: z.string().uuid(),
  stages: z.array(RuntimeReadinessStageSchema),
}).strict().refine((r) => r.ready === r.stages.every((s) => s.outcome === "ok" || s.outcome === "slow"), {
  message: "ready must be true exactly when every stage is ok or slow",
  path: ["ready"],
});
export type RuntimeReadiness = z.infer<typeof RuntimeReadinessSchema>;

/**
 * How long the Runtime entry keeps serving readiness after a startup stage failed, before it exits
 * non-zero for OpenShell to restart the sandbox. A stop signal ends the window early. Owner: Runtime.
 */
export const RUNTIME_STARTUP_FAILURE_HOLD_MS = 10_000;

/** Runtime-owned process exit codes. A reload failure is a service fault (3), not a distinct
 * orchestrator action; the customer orchestrator restarts on 3 or 4. */
export const RUNTIME_EXIT_CODES = { stopped: 0, failure: 1, serviceExited: 3, serviceTimeout: 4 } as const;
// Integer type and x-enum-varnames give the generated Python an IntEnum with readable member names.
export const RuntimeExitCodeSchema = z.enum(RUNTIME_EXIT_CODES).meta({
  type: "integer",
  "x-enum-varnames": Object.keys(RUNTIME_EXIT_CODES).map((key) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)),
});
export type RuntimeExitCode = z.infer<typeof RuntimeExitCodeSchema>;

const pageCursor = z.string().min(1).nullable();
/** `limit` defaults to 20; `cursor` is the previous page's `next_cursor`. */
export const RuntimePageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
}).strict();
export type RuntimePageQuery = z.infer<typeof RuntimePageQuerySchema>;

/** Priority when multiple conditions apply: startup, LRM, reload, model settings unavailable,
 * model settings applying, agent unavailable. No native Adapter probe codes escape this enum. */
export const RuntimeStatusReasonSchema = z.enum([
  "starting", "startup_failed", "lrm_unavailable", "agent_reloading", "model_settings_unavailable",
  "model_settings_applying", "agent_unavailable",
]);

/** `GET /v1/status`: current admission and diagnostic state. Only `accepting_turns` decides admission;
 * model configuration effectiveness is `model_settings.state`. `services` is diagnostic only.
 * `reason` is not a health flag: it may be non-null while `accepting_turns` is true (for example
 * `model_settings_applying`, where new turns are accepted and queued). While not accepting it is never null,
 * and before startup is `ready` nothing is accepted. */
export const RuntimeStatusSchema = z.object({
  services: z.object({
    /** Null when the instance has no supervised LRM. */
    lrm: z.boolean().nullable(),
    agent: z.boolean(),
  }).strict(),
  boot_id: z.string().uuid(),
  startup: z.enum(["starting", "ready", "failed"]),
  accepting_turns: z.boolean(),
  reason: RuntimeStatusReasonSchema.nullable(),
  /** Latest operation in this boot; null if no operation or reload is not configured. */
  agent_reload: RuntimeAgentReloadStatusSchema,
  /** Null when model-settings coordination is not configured. */
  model_settings: RuntimeModelSettingsStatusSchema.nullable(),
}).strict().refine((s) => s.startup === "ready" ||
  (!s.accepting_turns && s.reason === (s.startup === "failed" ? "startup_failed" : "starting")), {
  message: "before startup is ready, accepting_turns must be false and reason must be starting or startup_failed",
  path: ["startup"],
}).refine((s) => s.accepting_turns || s.reason !== null, {
  message: "reason must name why turns are not accepted",
  path: ["reason"],
});
export type RuntimeStatus = z.infer<typeof RuntimeStatusSchema>;

/** `GET /v1/info`. `version` is the release SemVer, `agent_version` is the pinned OpenCode commit,
 * `agent_build` the OpenCode build (public version plus SuperClaw build-input digest), and `pro_version` is the packaged profile's independent version. There is no separate contract
 * version: the `/v1` path and the `version` major carry API compatibility, but only once `contract` is
 * `stable` (M2); while `provisional`, any release may change fields. A changed boot_id invalidates cached instance state. */
// The semver.org reference pattern (no numeric prerelease identifier with a leading zero, no empty identifier), made non-capturing.
const ReleaseVersionSchema = z.string().regex(
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/);
export const RuntimeInfoSchema = z.object({
  version: ReleaseVersionSchema,
  agent_version: z.string().regex(/^[0-9a-f]{40}$/),
  agent_build: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+-superclaw\.[0-9a-f]{16}$/),
  pro_version: ReleaseVersionSchema,
  contract: z.enum(["provisional", "stable"]),
  boot_id: z.string().uuid(),
}).strict();
export type RuntimeInfo = z.infer<typeof RuntimeInfoSchema>;

/** Phase 1 serves one workspace, `default`. */
export const RuntimeWorkspaceSchema = z.object({ id: z.string().min(1) }).strict();
export type RuntimeWorkspace = z.infer<typeof RuntimeWorkspaceSchema>;
export const RuntimeWorkspacePageSchema = z.object({ items: z.array(RuntimeWorkspaceSchema), next_cursor: pageCursor }).strict();
export type RuntimeWorkspacePage = z.infer<typeof RuntimeWorkspacePageSchema>;

/** Creating a thread is not idempotent: a retry creates another thread. */
export const RuntimeThreadCreateRequestSchema = z.object({ title: z.string().regex(/\S/, "must not be blank").optional() }).strict();
export type RuntimeThreadCreateRequest = z.infer<typeof RuntimeThreadCreateRequestSchema>;

/** Rename an ordinary thread without changing its activity timestamp; clearing the title is not supported. */
export const RuntimeThreadUpdateRequestSchema = RuntimeThreadCreateRequestSchema.required();
export type RuntimeThreadUpdateRequest = z.infer<typeof RuntimeThreadUpdateRequestSchema>;

/** The final reply of a completed turn; with `include=artifacts`, also the turn's artifact list. */
export const RuntimeTurnResultSchema = z.object({
  turn_id: z.string().uuid(), thread_id: z.string().uuid(), text: z.string(), ...turnArtifacts,
}).strict();
export type RuntimeTurnResult = z.infer<typeof RuntimeTurnResultSchema>;
export const RuntimeTurnResultGroupSchema = z.enum(["artifacts"]);
export type RuntimeTurnResultGroup = z.infer<typeof RuntimeTurnResultGroupSchema>;
/** `GET .../turns/{turn_id}/result`. `include` accepts only `artifacts`, at most once. */
export const RuntimeTurnResultQuerySchema = z.object({
  include: groupList("artifacts").pipe(z.array(RuntimeTurnResultGroupSchema).refine(distinct, "repeats a group")).optional(),
}).strict();
export type RuntimeTurnResultQuery = z.infer<typeof RuntimeTurnResultQuerySchema>;

/** A pending approval of a running turn; unanswered by `expires_at`, it is denied. */
export const RuntimeApprovalSchema = z.object({
  id: z.string().uuid(), turn_id: z.string().uuid(), agent_ref: z.string().min(1).nullable(),
  tool_call_id: RuntimeEventRefSchema.nullable(), permission: z.string().min(1), patterns: z.array(z.string()),
  summary: z.string(), expires_at: z.iso.datetime(),
}).strict();
export type RuntimeApproval = z.infer<typeof RuntimeApprovalSchema>;
/** Every pending approval of the turn, on one page. */
export const RuntimeApprovalPageSchema = z.object({ items: z.array(RuntimeApprovalSchema), next_cursor: z.null() }).strict();
export type RuntimeApprovalPage = z.infer<typeof RuntimeApprovalPageSchema>;
export const RuntimeApprovalReplyRequestSchema = z.object({ reply: ApprovalReplySchema }).strict();
export type RuntimeApprovalReplyRequest = z.infer<typeof RuntimeApprovalReplyRequestSchema>;
export const RuntimeApprovalReplyResultSchema = z.object({ approval_id: z.string().uuid(), reply: ApprovalReplySchema }).strict();
export type RuntimeApprovalReplyResult = z.infer<typeof RuntimeApprovalReplyResultSchema>;

/** A question batch the agent is waiting on; unanswered by `expires_at`, it is rejected. */
export const RuntimeQuestionSchema = z.object({
  id: z.string().uuid(), turn_id: z.string().uuid(), agent_ref: z.string().min(1).nullable(),
  tool_call_id: RuntimeEventRefSchema, questions: z.array(RuntimeQuestionPromptSchema).min(1), expires_at: z.iso.datetime(),
}).strict();
export type RuntimeQuestion = z.infer<typeof RuntimeQuestionSchema>;
/** Every pending question batch of the turn, on one page. */
export const RuntimeQuestionPageSchema = z.object({ items: z.array(RuntimeQuestionSchema), next_cursor: z.null() }).strict();
export type RuntimeQuestionPage = z.infer<typeof RuntimeQuestionPageSchema>;
/** `answers` holds one array per question, in order: option labels, or free text where `custom` is true. */
export const RuntimeQuestionReplyRequestSchema = z.discriminatedUnion("reply", [
  z.object({ reply: z.literal("answer"), answers: z.array(z.array(z.string())) }).strict(),
  z.object({ reply: z.literal("reject") }).strict(),
]);
export type RuntimeQuestionReplyRequest = z.infer<typeof RuntimeQuestionReplyRequestSchema>;
export const RuntimeQuestionReplyResultSchema = z.object({ question_id: z.string().uuid(), reply: QuestionReplySchema }).strict();
export type RuntimeQuestionReplyResult = z.infer<typeof RuntimeQuestionReplyResultSchema>;

/**
 * A workspace file path: relative and `/`-separated. The Runtime resolves it under the workspace and
 * refuses `.`/`..` segments, escapes and symbolic links with `path_invalid`. The empty path is the
 * workspace root, which only listing accepts.
 */
const filePath = z.string();
export const RuntimeFilePathQuerySchema = z.object({ path: filePath }).strict();
export type RuntimeFilePathQuery = z.infer<typeof RuntimeFilePathQuerySchema>;
export const RuntimeFileListQuerySchema = z.object({ path: filePath, ...RuntimePageQuerySchema.shape }).strict();
export type RuntimeFileListQuery = z.infer<typeof RuntimeFileListQuerySchema>;

const fileType = z.enum(["file", "directory"]);
/** A directory's entries by name; `next_cursor` is the last name of this page. */
export const RuntimeFilePageSchema = z.object({
  items: z.array(z.object({ name: z.string().min(1), type: fileType }).strict()),
  next_cursor: pageCursor,
}).strict();
export type RuntimeFilePage = z.infer<typeof RuntimeFilePageSchema>;
export const RuntimeFileMetadataSchema = z.object({
  path: filePath, type: fileType, size: z.number().int().nonnegative(), modified_at: z.iso.datetime(),
}).strict();
export type RuntimeFileMetadata = z.infer<typeof RuntimeFileMetadataSchema>;
export const RuntimeDirectoryCreateRequestSchema = z.object({ path: filePath }).strict();
export type RuntimeDirectoryCreateRequest = z.infer<typeof RuntimeDirectoryCreateRequestSchema>;
export const RuntimeFileMoveRequestSchema = z.object({ from: filePath, to: filePath }).strict();
export type RuntimeFileMoveRequest = z.infer<typeof RuntimeFileMoveRequestSchema>;
