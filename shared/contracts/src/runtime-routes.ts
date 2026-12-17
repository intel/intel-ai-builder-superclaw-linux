// SPDX-License-Identifier: Apache-2.0
/**
 * The Runtime route registry: every public route of an instance's Runtime, the single source for the
 * Runtime's dispatch, the generated OpenAPI document and the generated API list. Owner: Runtime.
 * Consumers: the customer Gateway and backend, which reach the Runtime through the instance's URL.
 *
 * Every route needs the service Bearer token. Errors are Problem Details (runtime-problem.ts); a
 * route's `errors` lists only its own codes, and `routeErrors` adds those every route can return.
 */
import { z } from "zod";
import {
  LrmCloudProviderIdSchema, LrmInstanceCloudCatalogViewSchema, LrmInstanceCloudProviderUpdateSchema,
  LrmInstanceCloudProviderViewSchema, LrmInstanceCloudProvidersViewSchema, LrmInstanceCredentialUpdateSchema,
  LrmInstanceLocalUpdateSchema, LrmInstanceLocalViewSchema,
  LrmInstanceModelSettingsUpdateSchema, LrmInstanceModelSettingsViewSchema, LrmInstanceUpstreamModelsSchema,
  LrmUpstreamIdSchema,
} from "./lrm-instance.js";
import {
  RuntimeAgentReloadRequestSchema, RuntimeAgentReloadSchema, RuntimeAgentReloadStatusSchema, RuntimeApprovalPageSchema, RuntimeApprovalReplyRequestSchema, RuntimeApprovalReplyResultSchema,
  RuntimeDirectoryCreateRequestSchema, RuntimeFileListQuerySchema, RuntimeFileMetadataSchema, RuntimeFileMoveRequestSchema,
  RuntimeFilePageSchema, RuntimeFilePathQuerySchema, RuntimeHistoryPageSchema,
  RuntimeHistoryQuerySchema, RuntimeInfoSchema, RuntimePageQuerySchema, RuntimeQuestionPageSchema, RuntimeQuestionReplyRequestSchema,
  RuntimeQuestionReplyResultSchema, RuntimeReadinessSchema, RuntimeStatusSchema,
  RuntimeThreadCreateRequestSchema, RuntimeThreadPageSchema, RuntimeThreadSchema, RuntimeThreadUpdateRequestSchema, RuntimeTracePageSchema,
  RuntimeTraceQuerySchema, RuntimeTurnCreateRequestSchema, RuntimeTurnEventsQuerySchema, RuntimeTurnResultQuerySchema, RuntimeTurnResultSchema, RuntimeTurnSchema,
  RuntimeWorkspacePageSchema, RuntimeWorkspaceSchema,
} from "./runtime-api.js";
import {
  RuntimeMemoryNoteIdSchema, RuntimeMemoryNotePageSchema, RuntimeMemorySettingsSchema,
} from "./runtime-memory.js";
import type { RuntimeProblemCode } from "./runtime-problem.js";
import {
  RuntimeExtensionNameSchema, RuntimeExtensionWriteSchema, RuntimeMcpListQuerySchema, RuntimeMcpNameSchema, RuntimeMcpPageSchema, RuntimeMcpUpdateSchema,
  RuntimeSkillDetailSchema, RuntimeSkillPageSchema,
} from "./runtime-extensions.js";
import {
  RuntimeScheduleCreateRequestSchema, RuntimeSchedulePageSchema, RuntimeScheduleRunPageSchema, RuntimeScheduleRunSchema,
  RuntimeScheduleSchema, RuntimeScheduleUpdateRequestSchema,
} from "./runtime-schedule.js";

export type RuntimeHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The schema of each `{name}` path segment; a segment that fails it matches no route (404). */
export const RUNTIME_PATH_PARAMS = {
  /** Phase 1 serves only `default`; any other workspace is 404 `not_found`. */
  workspace_id: z.string().min(1),
  thread_id: z.string().uuid(),
  turn_id: z.string().uuid(),
  approval_id: z.string().uuid(),
  question_id: z.string().uuid(),
  schedule_id: z.string().uuid(),
  note_id: RuntimeMemoryNoteIdSchema,
  provider_id: LrmCloudProviderIdSchema,
  upstream_id: LrmUpstreamIdSchema,
  extension_name: RuntimeExtensionNameSchema,
  mcp_name: RuntimeMcpNameSchema,
} as const;
export type RuntimePathParam = keyof typeof RUNTIME_PATH_PARAMS;

export interface RuntimeRoute {
  readonly method: RuntimeHttpMethod;
  /** `{name}` marks a path parameter of `RUNTIME_PATH_PARAMS`. */
  readonly path: `/v1/${string}`;
  readonly summary: string;
  readonly auth: "bearer";
  /** Answers during startup; every other route returns 503 `not_ready` until `/v1/readiness` is ready. */
  readonly beforeReady: boolean;
  /** Request headers the route reads besides `Authorization`. `Idempotency-Key` is then required. */
  readonly headers: readonly ("Idempotency-Key" | "Last-Event-ID")[];
  /** Query parameters; null accepts none. A parameter may appear at most once. */
  readonly query: z.ZodObject | null;
  /** A JSON body schema, `bytes` for a raw body, or null for none. */
  readonly request: z.ZodType | "bytes" | "tar" | null;
  /** Success statuses; every one has the `response` body. */
  readonly status: readonly number[];
  /** A JSON body schema, `bytes`, a `tar` archive, an `sse` event stream, or null for no body. */
  readonly response: z.ZodType | "bytes" | "tar" | "sse" | null;
  readonly errors: readonly RuntimeProblemCode[];
  /**
   * `lrm`: forwarded to the instance LRM's management API. The LRM validates the body and its business
   * errors keep their code and status (`RuntimeLrmProblemSchema`); the Runtime checks the response.
   */
  readonly forward?: "lrm";
}

const files = ["not_ready", "path_invalid", "path_reserved", "not_found", "not_directory", "is_directory", "already_exists", "not_empty", "permission_denied"] as const;
// not_found and not_ready are implicit for these routes. Reads report filesystem denial as permission_denied, writes as read_only.
const extensionReads = ["extension_invalid", "permission_denied"] as const;
const extensionWrites = ["extension_invalid", "read_only", "upstream_failed"] as const;
const lrm = ["lrm_unavailable", "lrm_timeout", "lrm_invalid_response", "payload_too_large"] as const;

type RouteOptions = Partial<Omit<RuntimeRoute, "method" | "path" | "summary" | "auth">>;
const defaults = {
  auth: "bearer", beforeReady: false, headers: [], query: null, request: null, status: [200], response: null, errors: [],
} as const;
type Defaults = typeof defaults;
/** Keeps each option's literal type, so the Runtime's handlers see the route's own query and body schemas. */
function route<const M extends RuntimeHttpMethod, const P extends `/v1/${string}`, const O extends RouteOptions = {}>(
  method: M, path: P, summary: string, options?: O,
): { method: M; path: P; summary: string } & Omit<Defaults, keyof O> & O {
  const built: RuntimeRoute = { method, path, summary, ...defaults, ...options };
  // The spread is exactly this type: each option replaces its default. `satisfies` on RUNTIME_ROUTES rechecks the shape.
  return built as unknown as { method: M; path: P; summary: string } & Omit<Defaults, keyof O> & O;
}
const ws = "/v1/workspaces/{workspace_id}" as const;
function lrmRoute<const M extends RuntimeHttpMethod, const P extends string, const O extends RouteOptions = {}>(
  method: M, path: P, summary: string, options?: O,
) {
  return route(method, `/v1/lrm${path}`, summary, { forward: "lrm" as const, errors: lrm, ...options } as
    { forward: "lrm"; errors: typeof lrm } & O);
}

/** Every Runtime route, by a stable operation id. Order is documentation order. */
export const RUNTIME_ROUTES = {
  "readiness.get": route("GET", "/v1/readiness", "Startup stages of this boot; ready once every stage finished.",
    { beforeReady: true, status: [200, 503], response: RuntimeReadinessSchema }),
  "status.get": route("GET", "/v1/status", "Current service state and whether turns are accepted.",
    { beforeReady: true, response: RuntimeStatusSchema }),
  "info.get": route("GET", "/v1/info", "Release version, pinned agent version and agent build, contract state and boot id.",
    { beforeReady: true, response: RuntimeInfoSchema }),

  "events.stream": route("GET", "/v1/events", "Stream the instance's state changes; resume with Last-Event-ID, which survives a restart.",
    { headers: ["Last-Event-ID"], response: "sse", errors: ["replay_unavailable"] }),

  "agent.reload.get": route("GET", "/v1/agent/reload", "Read the latest agent reload of this boot, or null.",
    { response: RuntimeAgentReloadStatusSchema, errors: ["reload_unavailable"] }),
  "agent.reload.request": route("POST", "/v1/agent/reload", "Restart the agent process, reloading its extensions: when idle (default), or now, cancelling accepted turns; immediate also upgrades a waiting idle reload.",
    { request: RuntimeAgentReloadRequestSchema, status: [202], response: RuntimeAgentReloadSchema,
      errors: ["reload_busy", "reload_unavailable"] }),

  "workspaces.list": route("GET", "/v1/workspaces", "List workspaces.", { response: RuntimeWorkspacePageSchema }),
  "workspaces.get": route("GET", `${ws}`, "Read a workspace.", { response: RuntimeWorkspaceSchema, errors: ["not_found"] }),

  "threads.list": route("GET", `${ws}/threads`, "List threads by most recent update, with an opaque cursor.",
    { query: RuntimePageQuerySchema, response: RuntimeThreadPageSchema, errors: ["invalid_cursor"] }),
  "threads.create": route("POST", `${ws}/threads`, "Create a thread; not idempotent.",
    { request: RuntimeThreadCreateRequestSchema, status: [201], response: RuntimeThreadSchema }),
  "threads.get": route("GET", `${ws}/threads/{thread_id}`, "Read a thread.",
    { response: RuntimeThreadSchema, errors: ["not_found"] }),
  "threads.update": route("PATCH", `${ws}/threads/{thread_id}`,
    "Rename an ordinary thread without changing updated_at. Missing or deleting threads return not_found. Rename schedule threads through their schedule instead.",
    { request: RuntimeThreadUpdateRequestSchema, response: RuntimeThreadSchema, errors: ["not_found"] }),
  "threads.delete": route("DELETE", `${ws}/threads/{thread_id}`,
    "Delete a thread after native cleanup; retry 503 after Retry-After. A later 404 means the ID is absent.",
    { status: [204], errors: ["not_found", "thread_deletion_pending"] }),
  "threads.history": route("GET", `${ws}/threads/{thread_id}/history`, "Read the thread's conversation, newest page first; tool items retain optional A2UI and image_assets snapshots. include=artifacts adds turn_artifacts, one entry per distinct turn_id of the page's items with that turn's artifact list, and artifacts_truncated when it is incomplete; include=citations adds file citations with offsets into the history item's text; include=sources adds the reply message's source list of URL/title pairs without text offsets.",
    { query: RuntimeHistoryQuerySchema, response: RuntimeHistoryPageSchema,
      errors: ["not_found", "history_cursor_unavailable", "upstream_failed"] }),

  "turns.create": route("POST", `${ws}/turns`, "Submit a turn in a new or the given thread.",
    { headers: ["Idempotency-Key"], request: RuntimeTurnCreateRequestSchema, status: [202], response: RuntimeTurnSchema,
      errors: ["not_found", "thread_busy", "idempotency_mismatch", "attachment_not_found", "attachment_invalid",
        "attachment_too_large", "path_reserved", "not_ready", "agent_reloading", "model_settings_unavailable"] }),
  "turns.get": route("GET", `${ws}/turns/{turn_id}`, "Read a turn.", { response: RuntimeTurnSchema, errors: ["not_found"] }),
  "turns.result": route("GET", `${ws}/turns/{turn_id}/result`, "Read the final reply of a completed turn. include=artifacts adds the turn's artifact list, and artifacts_truncated when it is incomplete.",
    { query: RuntimeTurnResultQuerySchema, response: RuntimeTurnResultSchema, errors: ["not_found", "result_not_ready", "result_unavailable"] }),
  "turns.cancel": route("POST", `${ws}/turns/{turn_id}/cancel`, "Request cancellation; the turn stays running until the agent stops.",
    { status: [202], response: RuntimeTurnSchema, errors: ["not_found"] }),
  "turns.events": route("GET", `${ws}/turns/{turn_id}/events`, "Stream the turn's events; resume with Last-Event-ID. include lists optional event groups; reasoning adds reasoning.delta, reasoning.completed and subagent.reasoning.completed; activity adds tool.preparing, tool.progress, subagent.text.delta and subagent.delegated; artifacts adds artifact.available for workspace and external file artifacts, artifact.updated and artifact.truncated; citations adds citation.added for files; sources adds sources.updated, a complete reply-message source list without text offsets. Each group has an independent replay window. A 410 with expired_groups permits retrying the same cursor with only those groups removed; without that field, query the durable turn/result. Event ids may have gaps. tool.finished may carry A2UI and optional image_assets metadata.",
    { query: RuntimeTurnEventsQuerySchema, headers: ["Last-Event-ID"], response: "sse", errors: ["not_found", "replay_unavailable"] }),
  "turns.trace": route("GET", `${ws}/turns/{turn_id}/trace`, "Read the turn's root messages, tool calls and delegations, or one delegation's; tool items retain optional A2UI and image_assets snapshots. include lists optional groups added to every page: artifacts adds the whole turn's artifact list, with each record's tool_call_id matching the trace's tool items, and artifacts_truncated when it is incomplete; turn adds the turn as GET turns/{id} returns it; approvals adds every approval of the turn with its status and decision; queue adds every stored wait of the turn's agents for the local model, as queue_waits. Assistant, tool and delegation items carry finish_reason, call_error, reasoning_effort and first_output_ms of their model call; tool and delegation items carry error_kind, tool items output_truncated, and delegation items the child's own child_status, child_error and child_tokens for that delegation.",
    { query: RuntimeTraceQuerySchema, response: RuntimeTracePageSchema,
      errors: ["not_found", "trace_cursor_unavailable", "trace_unavailable", "upstream_failed"] }),

  "schedules.list": route("GET", `${ws}/schedules`, "List all schedules, newest first.", { response: RuntimeSchedulePageSchema }),
  "schedules.create": route("POST", `${ws}/schedules`, "Create a schedule and its schedule thread.",
    { headers: ["Idempotency-Key"], request: RuntimeScheduleCreateRequestSchema, status: [201], response: RuntimeScheduleSchema,
      errors: ["idempotency_mismatch", "schedule_invalid", "schedule_limit_reached"] }),
  "schedules.get": route("GET", `${ws}/schedules/{schedule_id}`, "Read a schedule.", { response: RuntimeScheduleSchema, errors: ["not_found"] }),
  "schedules.update": route("PATCH", `${ws}/schedules/{schedule_id}`, "Change a schedule, or disable or enable it.",
    { request: RuntimeScheduleUpdateRequestSchema, response: RuntimeScheduleSchema,
      errors: ["not_found", "schedule_invalid", "schedule_limit_reached", "schedule_running"] }),
  "schedules.delete": route("DELETE", `${ws}/schedules/{schedule_id}`,
    "Delete a schedule and its schedule thread; retry 503 after Retry-After. A later 404 means the ID is absent.",
    { status: [204], errors: ["not_found", "thread_deletion_pending"] }),
  "schedules.run": route("POST", `${ws}/schedules/{schedule_id}/runs`, "Run a schedule once now, without using up its planned time.",
    { headers: ["Idempotency-Key"], status: [202], response: RuntimeScheduleRunSchema,
      errors: ["not_found", "idempotency_mismatch", "schedule_running"] }),
  "schedules.runs": route("GET", `${ws}/schedules/{schedule_id}/runs`, "List the schedule's latest runs, newest first.",
    { response: RuntimeScheduleRunPageSchema, errors: ["not_found"] }),

  "memory.list": route("GET", `${ws}/memory`, "List the workspace's unexpired short-term memory notes, newest first, with whether each enters the snapshot.",
    { response: RuntimeMemoryNotePageSchema }),
  "memory.delete": route("DELETE", `${ws}/memory/{note_id}`, "Delete one note; each thread whose snapshot holds it gets a fresh snapshot at its next turn.",
    { status: [204], errors: ["not_found"] }),
  "memory.clear": route("DELETE", `${ws}/memory`, "Delete every note; each thread whose snapshot is not empty gets a fresh snapshot at its next turn.", { status: [204] }),
  "memory.settings.get": route("GET", `${ws}/memory/settings`, "Read the short-term memory switch; on unless switched off.",
    { response: RuntimeMemorySettingsSchema }),
  "memory.settings.update": route("PATCH", `${ws}/memory/settings`,
    "Switch short-term memory on or off; off gives no turn a snapshot and refuses every write, and the notes stay and expire as usual.",
    { request: RuntimeMemorySettingsSchema, response: RuntimeMemorySettingsSchema }),

  "approvals.list": route("GET", `${ws}/turns/{turn_id}/approvals`, "List the turn's pending approvals.",
    { response: RuntimeApprovalPageSchema, errors: ["not_found"] }),
  "approvals.reply": route("POST", `${ws}/turns/{turn_id}/approvals/{approval_id}`, "Answer a pending approval.",
    { request: RuntimeApprovalReplyRequestSchema, response: RuntimeApprovalReplyResultSchema,
      errors: ["not_found", "approval_closed", "approval_busy", "upstream_failed"] }),
  "questions.list": route("GET", `${ws}/turns/{turn_id}/questions`, "List the turn's pending questions.",
    { response: RuntimeQuestionPageSchema, errors: ["not_found"] }),
  "questions.reply": route("POST", `${ws}/turns/{turn_id}/questions/{question_id}`,
    "Answer or reject a pending question. If rejecting stops the agent, the turn ends as cancelled; answer a question with [] to skip it. After 502 the reply may or may not have reached the agent; do not resend it.",
    { request: RuntimeQuestionReplyRequestSchema, response: RuntimeQuestionReplyResultSchema,
      errors: ["not_found", "question_answer_invalid", "question_closed", "question_busy", "upstream_failed"] }),

  "extensions.skills.list": route("GET", `${ws}/extensions/skills`, "List manageable workspace skills and actual native state; report unsupported entries separately in diagnostics. State does not guarantee the latest saved version is active.",
    { response: RuntimeSkillPageSchema, errors: [...extensionReads, "upstream_failed"] }),
  "extensions.skills.get": route("GET", `${ws}/extensions/skills/{extension_name}`, "Read a workspace skill's file list and SKILL.md.",
    { response: RuntimeSkillDetailSchema, errors: extensionReads }),
  "extensions.skills.put": route("PUT", `${ws}/extensions/skills/{extension_name}`, "Atomically create or replace a skill using an uncompressed ustar archive rooted at SKILL.md; 50 MB total, 10 MB per file, 200 files (decimal bytes). Reload explicitly.",
    { request: "tar", response: RuntimeExtensionWriteSchema, errors: [...extensionWrites, "extension_protected", "payload_too_large"] }),
  "extensions.skills.delete": route("DELETE", `${ws}/extensions/skills/{extension_name}`, "Delete a workspace skill; names of skills the agent provides outside the workspace skills, such as built-in ones, are protected. Reload explicitly.",
    { response: RuntimeExtensionWriteSchema, errors: [...extensionWrites, "extension_protected"] }),
  "extensions.mcp.list": route("GET", `${ws}/extensions/mcp`, "List manageable remote MCP entries (type=remote, also the default) with safe diagnostics for unsupported entries; local entries are excluded and header values are always null.",
    { query: RuntimeMcpListQuerySchema, response: RuntimeMcpPageSchema, errors: [...extensionReads, "upstream_failed"] }),
  "extensions.mcp.put": route("PUT", `${ws}/extensions/mcp/{mcp_name}`, "Replace a remote MCP entry; omitted headers preserve existing values, an explicit object replaces them, and {} clears them. Reload or restart explicitly.",
    { request: RuntimeMcpUpdateSchema, response: RuntimeExtensionWriteSchema, errors: extensionWrites }),
  "extensions.mcp.delete": route("DELETE", `${ws}/extensions/mcp/{mcp_name}`, "Delete a named remote MCP entry, including one with unsupported settings. Local and unknown entry types cannot be deleted. Reload or restart explicitly.",
    { response: RuntimeExtensionWriteSchema, errors: extensionWrites }),

  "files.list": route("GET", `${ws}/files`, "List a directory; the root omits .opencode, opencode.json, and opencode.jsonc.",
    { query: RuntimeFileListQuerySchema, response: RuntimeFilePageSchema, errors: files }),
  "files.delete": route("DELETE", `${ws}/files`, "Delete a file or an empty directory.",
    { query: RuntimeFilePathQuerySchema, status: [204], errors: files }),
  "files.content.get": route("GET", `${ws}/files/content`, "Read a file's raw bytes.",
    { query: RuntimeFilePathQuerySchema, response: "bytes", errors: files }),
  "files.content.put": route("PUT", `${ws}/files/content`, "Create or replace a file with raw bytes (e.g. edit a text file).",
    { query: RuntimeFilePathQuerySchema, request: "bytes", status: [204], errors: [...files, "payload_too_large"] }),
  "files.upload": route("POST", `${ws}/files/upload`, "Upload a file from the raw request body; create or replace the named file.",
    { query: RuntimeFilePathQuerySchema, request: "bytes", status: [204], errors: [...files, "payload_too_large"] }),
  "files.download": route("GET", `${ws}/files/download`, "Download a file as an attachment.",
    { query: RuntimeFilePathQuerySchema, response: "bytes", errors: files }),
  "files.metadata": route("GET", `${ws}/files/metadata`, "Read a file's or directory's metadata.",
    { query: RuntimeFilePathQuerySchema, response: RuntimeFileMetadataSchema, errors: files }),
  "files.archive": route("GET", `${ws}/files/archive`, "Download a directory as a tar archive, excluding reserved workspace-root extension and agent configuration paths.",
    { query: RuntimeFilePathQuerySchema, response: "tar", errors: files }),
  "files.directories.create": route("POST", `${ws}/files/directories`, "Create a directory.",
    { request: RuntimeDirectoryCreateRequestSchema, status: [201], errors: files }),
  "files.move": route("POST", `${ws}/files/move`, "Move or rename a file or directory.",
    { request: RuntimeFileMoveRequestSchema, status: [204], errors: files }),

  "lrm.local.get": lrmRoute("GET", "/local", "Read the local upstream.", { response: LrmInstanceLocalViewSchema }),
  "lrm.local.put": lrmRoute("PUT", "/local", "Set the local upstream, overriding the deployment default.",
    { request: LrmInstanceLocalUpdateSchema, status: [200, 201], response: LrmInstanceLocalViewSchema }),
  "lrm.local.delete": lrmRoute("DELETE", "/local", "Clear the local upstream, restoring the deployment default.", { status: [204] }),
  "lrm.local.models": lrmRoute("GET", "/local/models", "List the local upstream's models.", { response: LrmInstanceUpstreamModelsSchema }),
  "lrm.cloud.catalog": lrmRoute("GET", "/cloud/catalog", "List the cloud provider catalog.", { response: LrmInstanceCloudCatalogViewSchema }),
  "lrm.cloud.providers.list": lrmRoute("GET", "/cloud/providers", "List cloud providers.", { response: LrmInstanceCloudProvidersViewSchema }),
  "lrm.cloud.providers.models": lrmRoute("GET", "/cloud/providers/{provider_id}/models", "List a cloud provider's models.",
    { response: LrmInstanceUpstreamModelsSchema }),
  "lrm.cloud.providers.put": lrmRoute("PUT", "/cloud/providers/{provider_id}", "Create or replace a cloud provider.",
    { request: LrmInstanceCloudProviderUpdateSchema, status: [200, 201], response: LrmInstanceCloudProviderViewSchema }),
  "lrm.cloud.providers.delete": lrmRoute("DELETE", "/cloud/providers/{provider_id}", "Delete a cloud provider.", { status: [204] }),
  "lrm.credentials.put": lrmRoute("PUT", "/credentials/{upstream_id}", "Set an upstream's key; keys are never returned.",
    { request: LrmInstanceCredentialUpdateSchema, status: [204] }),
  "lrm.credentials.delete": lrmRoute("DELETE", "/credentials/{upstream_id}", "Clear an upstream's key.", { status: [204] }),
  "lrm.model_settings.get": lrmRoute("GET", "/model-settings", "Read the saved and effective model settings.",
    { response: LrmInstanceModelSettingsViewSchema }),
  "lrm.model_settings.patch": lrmRoute("PATCH", "/model-settings", "Update model settings; they take effect when the instance is idle.",
    { request: LrmInstanceModelSettingsUpdateSchema, response: LrmInstanceModelSettingsViewSchema }),
} as const satisfies Record<string, RuntimeRoute>;
export type RuntimeRouteId = keyof typeof RUNTIME_ROUTES;

/** Every code a route can return: the ones every route can, then its own. */
export function routeErrors(route: RuntimeRoute): RuntimeProblemCode[] {
  const common: RuntimeProblemCode[] = ["invalid_request", "unauthorized", "method_not_allowed", "rate_limited", "internal"];
  // A path parameter that fails its schema, or names nothing, is 404.
  if (route.path.includes("{")) common.push("not_found");
  if (!route.beforeReady) common.push("not_ready");
  return [...new Set([...common, ...route.errors])];
}
