#!/usr/bin/env node
/**
 * Generate bindings and reference material from the shared wire schemas.
 *
 * Pipeline (Zod-first):
 *   1. Zod schemas (src/*.ts)  -> JSON Schema      (generated/json-schema/*.json)
 *   2. Every JSON Schema       -> Pydantic models   (generated/python/contracts/*.py)
 *   3. The limit table's values -> generated Python (generated/python/contracts/default_limit_table.py)
 *   4. RUNTIME_ROUTES          -> OpenAPI 3.1 + API list (generated/openapi/, generated/docs/)
 *                                 + the delivered copy deploy/userguide/superclaw_api_spec.yaml
 *
 * All outputs are committed. CI runs `pnpm --filter @superclaw/contracts gen:check`
 * to verify that the regenerated contracts match what's checked in.
 *
 * `--check` is the same gate without a git checkout: it generates into a temporary
 * directory, compares with the committed outputs (under `--against DIR`, default this
 * package), lists each file that drifted and exits 1 on any drift. `--skip-python`
 * leaves the Pydantic step out, so a check then covers JSON Schema and the barrels.
 *
 * Pydantic generation shells out to `datamodel-codegen` via `uvx` (no global
 * install needed). If `uvx` is unavailable the Python step is skipped with a
 * warning so the TS/JSON outputs still regenerate locally; CI has uv installed,
 * so the gate still covers Python there.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { A2uiImageAssetsSchema, A2uiSurfaceSchema } from "../src/a2ui.ts";

import { ProductProfileDescriptorSchema } from "../src/capability/product-profile.ts";
import { DEFAULT_LIMIT_TABLE, LimitTableSchema } from "../src/instance-budgets.ts";
import {
  LrmDeploymentConfigSchema, LrmInstanceCloudCatalogViewSchema, LrmInstanceCloudProviderUpdateSchema,
  LrmInstanceCloudProviderViewSchema,
  LrmInstanceCloudProvidersViewSchema, LrmInstanceCredentialUpdateSchema, LrmInstanceLocalUpdateSchema,
  LrmInstanceLocalViewSchema, LrmInstanceErrorSchema, LrmInstanceDataPlaneErrorCodeSchema, LrmInstanceInternalModelInfoSchema, LrmInstanceModelSettingsUpdateSchema, LrmReasoningEffortSchema, LrmLocalQueueSchema,
  LrmCorrelationHeadersSchema, LrmRoutingHeadersSchema,
  LrmInstanceModelSettingsViewSchema, LrmInstanceUpstreamModelsSchema,
} from "../src/lrm-instance.ts";
import {
  ContextWindowSchema,
  ContextWindowErrorBodySchema,
  LrmResponseHeadersSchema,
  RuntimeRequestHeadersSchema,
} from "../src/context-window.ts";
import { RuntimeProblemSchema } from "../src/runtime-problem.ts";
import {
  RuntimeExtensionDiagnosticSchema, RuntimeExtensionWriteSchema, RuntimeSkillPageSchema, RuntimeSkillDetailSchema, RuntimeMcpListQuerySchema, RuntimeMcpUpdateSchema, RuntimeMcpPageSchema,
} from "../src/runtime-extensions.ts";
import { runtimeApiMarkdown, runtimeOpenApi } from "./runtime-api-docs.mjs";
import { a2uiCatalog } from "./a2ui-catalog.mjs";
import {
  RuntimeAgentEventSchema,
  RuntimeAgentReloadRequestSchema,
  RuntimeAgentReloadSchema,
  RuntimeAgentReloadProblemSchema,
  RuntimeAgentReloadStatusSchema,
  RuntimeApprovalPageSchema,
  RuntimeApprovalReplyRequestSchema,
  RuntimeApprovalReplyResultSchema,
  RuntimeQuestionPageSchema,
  RuntimeQuestionReplyRequestSchema,
  RuntimeQuestionReplyResultSchema,
  RuntimeApprovalSchema,
  RuntimeDirectoryCreateRequestSchema,
  RuntimeFileListQuerySchema,
  RuntimeFileMetadataSchema,
  RuntimeFileMoveRequestSchema,
  RuntimeFilePageSchema,
  RuntimeFilePathQuerySchema,
  RuntimeInfoSchema,
  RuntimeExitCodeSchema,
  RuntimePageQuerySchema,
  RuntimeStatusSchema,
  RuntimeThreadCreateRequestSchema,
  RuntimeThreadUpdateRequestSchema,
  RuntimeTurnResultSchema,
  RuntimeWorkspacePageSchema,
  RuntimeWorkspaceSchema,
  RuntimeAttachmentSchema,
  RuntimeFilePermissionProblemSchema,
  RuntimeHistoryCursorProblemSchema,
  RuntimeHistoryPageSchema,
  RuntimeHistoryQuerySchema,
  RuntimeSourceSchema,
  RuntimeTraceItemSchema,
  RuntimeTracePageSchema,
  RuntimeTraceQuerySchema,
  RuntimeTraceCursorProblemSchema,
  RuntimeThreadSchema,
  RuntimeThreadPageSchema,
  RuntimeThreadBusyProblemSchema,
  RuntimeTurnCreateRequestSchema,
  RuntimeTurnSchema,
  RuntimeTurnFinishedEventSchema,
  RuntimeResultUnavailableProblemSchema,
  RuntimeThreadDeletionPendingProblemSchema,
  RuntimeReadinessSchema,
} from "../src/runtime-api.ts";
import { RuntimeLrmProblemSchema, RuntimeModelSettingsStatusSchema } from "../src/runtime-lrm.ts";
import {
  RuntimeScheduleCallerSchema,
  RuntimeScheduleCreateRequestSchema,
  RuntimeScheduleInputSchema,
  RuntimeScheduleOperationResponseSchema,
  RuntimeScheduleOperationResultSchema,
  RuntimeScheduleOperationSchema,
  RuntimeScheduleEventSchema,
  RuntimeSchedulePageSchema,
  RuntimeScheduleRunPageSchema,
  RuntimeScheduleRunSchema,
  RuntimeScheduleSchema,
  RuntimeScheduleSpecSchema,
  RuntimeScheduleUpdateRequestSchema,
} from "../src/runtime-schedule.ts";
import { RuntimeInstanceEventSchema } from "../src/runtime-events.ts";
import {
  RuntimeMemoryNotePageSchema,
  RuntimeMemoryNoteSchema,
  RuntimeMemoryOperationResponseSchema,
  RuntimeMemoryOperationResultSchema,
  RuntimeMemoryOperationSchema,
  RuntimeMemorySettingsSchema,
} from "../src/runtime-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const ARGS = process.argv.slice(2);
const CHECK = ARGS.includes("--check");
const SKIP_PYTHON = ARGS.includes("--skip-python");
const AGAINST = ARGS.includes("--against") ? ARGS[ARGS.indexOf("--against") + 1] : PKG;
// Where outputs are written: this package, or a scratch directory when checking.
const OUT = CHECK ? mkdtempSync(join(tmpdir(), "contracts-gen-")) : PKG;
const GEN = join(OUT, "generated");
const JSON_SCHEMA_DIR = join(GEN, "json-schema");
const PY_DIR = join(GEN, "python", "contracts");
const OPENAPI_DIR = join(GEN, "openapi");
const DOCS_DIR = join(GEN, "docs");
const A2UI_DIR = join(GEN, "a2ui");
// Snapshots omit the entire user guide and the source checkout marker. In the source repository,
// a missing guide is still an error. --against only redirects package output checks.
const ROOT = join(PKG, "..", "..");
const GUIDE = join(ROOT, "deploy", "userguide");
const DELIVERY = existsSync(GUIDE) || existsSync(join(ROOT, "tools", "opensource", "source-checkout"));
const DELIVERED_SPEC = join(GUIDE, "superclaw_api_spec.yaml");
const DELIVERED_CATALOG = join(GUIDE, "superclaw_a2ui_catalog.json");

// Pin the generator version so `uvx` fetches the same tool everywhere and the
// drift gate stays reproducible. Bump deliberately and recommit the output.
const DMCG_SPEC = "datamodel-code-generator==0.66.0";
// Lowest Python the generated models must support. dmcg 0.66 dropped <3.10.
const PY_TARGET = "3.10";

const SPDX_PY = "# SPDX-License-Identifier: Apache-2.0\n";
const HEADER_PY = '"""@generated by shared/contracts/scripts/gen.mjs — DO NOT EDIT.\n\nRun `pnpm contracts:gen` to regenerate. Source: shared/contracts/src/*.ts.\n"""\n';

/** Deterministic JSON with sorted keys + trailing newline, so diffs are stable. */
function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, sortKeysReplacer(), 2) + "\n");
}
function sortKeysReplacer() {
  return (_key, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
      : val;
}

/**
 * Single source of truth for every generated wire schema. One entry per schema:
 *   name  — kebab file stem (JSON Schema + json filename)
 *   title — JSON Schema title / Pydantic root class hint
 *   schema — the Zod schema
 *   py    — generated Python module filename
 * `emitJsonSchemas`, `emitPython`, and the export inventory all iterate this list,
 * so a schema is registered exactly once.
 */
const DESCRIPTORS = [
  { name: "runtime-extension-diagnostic", title: "RuntimeExtensionDiagnostic", schema: RuntimeExtensionDiagnosticSchema, py: "runtime_extension_diagnostic.py", module: "runtime-extensions", spdx: true },
  { name: "runtime-extension-write", title: "RuntimeExtensionWrite", schema: RuntimeExtensionWriteSchema, py: "runtime_extension_write.py", module: "runtime-extensions", spdx: true },
  { name: "runtime-skill-page", title: "RuntimeSkillPage", schema: RuntimeSkillPageSchema, py: "runtime_skill_page.py", module: "runtime-extensions", spdx: true },
  { name: "runtime-skill-detail", title: "RuntimeSkillDetail", schema: RuntimeSkillDetailSchema, py: "runtime_skill_detail.py", module: "runtime-extensions", spdx: true },
  { name: "runtime-mcp-update", title: "RuntimeMcpUpdate", schema: RuntimeMcpUpdateSchema, py: "runtime_mcp_update.py", module: "runtime-extensions", spdx: true },
  { name: "runtime-mcp-list-query", title: "RuntimeMcpListQuery", schema: RuntimeMcpListQuerySchema, py: "runtime_mcp_list_query.py", module: "runtime-extensions", spdx: true },
  { name: "runtime-mcp-page", title: "RuntimeMcpPage", schema: RuntimeMcpPageSchema, py: "runtime_mcp_page.py", module: "runtime-extensions", spdx: true },
  { name: "a2ui-image-assets", title: "A2uiImageAssets", schema: A2uiImageAssetsSchema, py: "a2ui_image_assets.py", module: "a2ui", spdx: true },
  { name: "a2ui-surface", title: "A2uiSurface", schema: A2uiSurfaceSchema, py: "a2ui_surface.py", module: "a2ui", spdx: true },
  { name: "runtime-agent-reload-request", title: "RuntimeAgentReloadRequest", schema: RuntimeAgentReloadRequestSchema, py: "runtime_agent_reload_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-agent-reload", title: "RuntimeAgentReload", schema: RuntimeAgentReloadSchema, py: "runtime_agent_reload.py", module: "runtime-api", spdx: true },
  { name: "runtime-agent-reload-status", title: "RuntimeAgentReloadStatus", schema: RuntimeAgentReloadStatusSchema, py: "runtime_agent_reload_status.py", module: "runtime-api", spdx: true },
  { name: "runtime-agent-reload-problem", title: "RuntimeAgentReloadProblem", schema: RuntimeAgentReloadProblemSchema, py: "runtime_agent_reload_problem.py", module: "runtime-api", spdx: true },
  // Per-instance LRM data and management contracts
  { name: "lrm-instance-model-settings-view", title: "LrmInstanceModelSettingsView", schema: LrmInstanceModelSettingsViewSchema, py: "lrm_instance_model_settings_view.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-model-settings-update", title: "LrmInstanceModelSettingsUpdate", schema: LrmInstanceModelSettingsUpdateSchema, py: "lrm_instance_model_settings_update.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-internal-model-info", title: "LrmInstanceInternalModelInfo", schema: LrmInstanceInternalModelInfoSchema, py: "lrm_instance_internal_model_info.py", module: "lrm-instance", spdx: true },
  { name: "lrm-local-queue", title: "LrmLocalQueue", schema: LrmLocalQueueSchema, py: "lrm_local_queue.py", module: "lrm-instance", spdx: true },
  { name: "lrm-correlation-headers", title: "LrmCorrelationHeaders", schema: LrmCorrelationHeadersSchema, py: "lrm_correlation_headers.py", module: "lrm-instance", spdx: true },
  { name: "lrm-routing-headers", title: "LrmRoutingHeaders", schema: LrmRoutingHeadersSchema, py: "lrm_routing_headers.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-error", title: "LrmInstanceError", schema: LrmInstanceErrorSchema, py: "lrm_instance_error.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-data-plane-error-code", title: "LrmInstanceDataPlaneErrorCode", schema: LrmInstanceDataPlaneErrorCodeSchema, py: "lrm_instance_data_plane_error_code.py", module: "lrm-instance", spdx: true },
  { name: "lrm-reasoning-effort", title: "LrmReasoningEffort", schema: LrmReasoningEffortSchema, py: "lrm_reasoning_effort.py", module: "lrm-instance", spdx: true },
  { name: "lrm-deployment-config", title: "LrmDeploymentConfig", schema: LrmDeploymentConfigSchema, py: "lrm_deployment_config.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-local-view", title: "LrmInstanceLocalView", schema: LrmInstanceLocalViewSchema, py: "lrm_instance_local_view.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-cloud-providers-view", title: "LrmInstanceCloudProvidersView", schema: LrmInstanceCloudProvidersViewSchema, py: "lrm_instance_cloud_providers_view.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-upstream-models", title: "LrmInstanceUpstreamModels", schema: LrmInstanceUpstreamModelsSchema, py: "lrm_instance_upstream_models.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-cloud-provider-view", title: "LrmInstanceCloudProviderView", schema: LrmInstanceCloudProviderViewSchema, py: "lrm_instance_cloud_provider_view.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-cloud-catalog-view", title: "LrmInstanceCloudCatalogView", schema: LrmInstanceCloudCatalogViewSchema, py: "lrm_instance_cloud_catalog_view.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-local-update", title: "LrmInstanceLocalUpdate", schema: LrmInstanceLocalUpdateSchema, py: "lrm_instance_local_update.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-cloud-provider-update", title: "LrmInstanceCloudProviderUpdate", schema: LrmInstanceCloudProviderUpdateSchema, py: "lrm_instance_cloud_provider_update.py", module: "lrm-instance", spdx: true },
  { name: "lrm-instance-credential-update", title: "LrmInstanceCredentialUpdate", schema: LrmInstanceCredentialUpdateSchema, py: "lrm_instance_credential_update.py", module: "lrm-instance", spdx: true },
  // Instance limits (instance-budgets.ts)
  { name: "limit-table", title: "LimitTable", schema: LimitTableSchema, py: "limit_table.py", module: "instance-budgets" },
  // v1.4 context window (design §3.2)
  { name: "context-window", title: "ContextWindow", schema: ContextWindowSchema, py: "context_window.py", module: "context-window" },
  { name: "context-window-error-body", title: "ContextWindowErrorBody", schema: ContextWindowErrorBodySchema, py: "context_window_error_body.py", module: "context-window", spdx: true },
  { name: "lrm-response-headers", title: "LrmResponseHeaders", schema: LrmResponseHeadersSchema, py: "lrm_response_headers.py", module: "context-window" },
  { name: "runtime-request-headers", title: "RuntimeRequestHeaders", schema: RuntimeRequestHeadersSchema, py: "runtime_request_headers.py", module: "context-window" },
  // Runtime public API (runtime-problem.ts, runtime-api.ts); routes are RUNTIME_ROUTES in runtime-routes.ts.
  { name: "runtime-problem", title: "RuntimeProblem", schema: RuntimeProblemSchema, py: "runtime_problem.py", module: "runtime-problem", spdx: true },
  { name: "runtime-agent-event", title: "RuntimeAgentEvent", schema: RuntimeAgentEventSchema, py: "runtime_agent_event.py", module: "runtime-api", spdx: true },
  { name: "runtime-history-query", title: "RuntimeHistoryQuery", schema: RuntimeHistoryQuerySchema, py: "runtime_history_query.py", module: "runtime-api", spdx: true },
  { name: "runtime-source", title: "RuntimeSource", schema: RuntimeSourceSchema, py: "runtime_source.py", module: "runtime-api", spdx: true },
  { name: "runtime-history-page", title: "RuntimeHistoryPage", schema: RuntimeHistoryPageSchema, py: "runtime_history_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-history-cursor-problem", title: "RuntimeHistoryCursorProblem", schema: RuntimeHistoryCursorProblemSchema, py: "runtime_history_cursor_problem.py", module: "runtime-api", spdx: true },
  { name: "runtime-trace-item", title: "RuntimeTraceItem", schema: RuntimeTraceItemSchema, py: "runtime_trace_item.py", module: "runtime-api", spdx: true },
  { name: "runtime-trace-page", title: "RuntimeTracePage", schema: RuntimeTracePageSchema, py: "runtime_trace_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-trace-query", title: "RuntimeTraceQuery", schema: RuntimeTraceQuerySchema, py: "runtime_trace_query.py", module: "runtime-api", spdx: true },
  { name: "runtime-trace-cursor-problem", title: "RuntimeTraceCursorProblem", schema: RuntimeTraceCursorProblemSchema, py: "runtime_trace_cursor_problem.py", module: "runtime-api", spdx: true },
  { name: "runtime-attachment", title: "RuntimeAttachment", schema: RuntimeAttachmentSchema, py: "runtime_attachment.py", module: "runtime-api", spdx: true },
  { name: "runtime-file-permission-problem", title: "RuntimeFilePermissionProblem", schema: RuntimeFilePermissionProblemSchema, py: "runtime_file_permission_problem.py", module: "runtime-api", spdx: true },
  { name: "runtime-turn-create-request", title: "RuntimeTurnCreateRequest", schema: RuntimeTurnCreateRequestSchema, py: "runtime_turn_create_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-turn", title: "RuntimeTurn", schema: RuntimeTurnSchema, py: "runtime_turn.py", module: "runtime-api", spdx: true },
  { name: "runtime-turn-finished-event", title: "RuntimeTurnFinishedEvent", schema: RuntimeTurnFinishedEventSchema, py: "runtime_turn_finished_event.py", module: "runtime-api", spdx: true },
  { name: "runtime-result-unavailable-problem", title: "RuntimeResultUnavailableProblem", schema: RuntimeResultUnavailableProblemSchema, py: "runtime_result_unavailable_problem.py", module: "runtime-api", spdx: true },
  { name: "runtime-thread-deletion-pending-problem", title: "RuntimeThreadDeletionPendingProblem", schema: RuntimeThreadDeletionPendingProblemSchema, py: "runtime_thread_deletion_pending_problem.py", module: "runtime-api", spdx: true },
  { name: "runtime-thread", title: "RuntimeThread", schema: RuntimeThreadSchema, py: "runtime_thread.py", module: "runtime-api", spdx: true },
  { name: "runtime-thread-page", title: "RuntimeThreadPage", schema: RuntimeThreadPageSchema, py: "runtime_thread_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-thread-busy-problem", title: "RuntimeThreadBusyProblem", schema: RuntimeThreadBusyProblemSchema, py: "runtime_thread_busy_problem.py", module: "runtime-api", spdx: true },
  { name: "runtime-readiness", title: "RuntimeReadiness", schema: RuntimeReadinessSchema, py: "runtime_readiness.py", module: "runtime-api", spdx: true },
  { name: "runtime-exit-code", title: "RuntimeExitCode", schema: RuntimeExitCodeSchema, py: "runtime_exit_code.py", module: "runtime-api", spdx: true },
  { name: "runtime-page-query", title: "RuntimePageQuery", schema: RuntimePageQuerySchema, py: "runtime_page_query.py", module: "runtime-api", spdx: true },
  { name: "runtime-status", title: "RuntimeStatus", schema: RuntimeStatusSchema, py: "runtime_status.py", module: "runtime-api", spdx: true },
  { name: "runtime-info", title: "RuntimeInfo", schema: RuntimeInfoSchema, py: "runtime_info.py", module: "runtime-api", spdx: true },
  { name: "runtime-workspace", title: "RuntimeWorkspace", schema: RuntimeWorkspaceSchema, py: "runtime_workspace.py", module: "runtime-api", spdx: true },
  { name: "runtime-workspace-page", title: "RuntimeWorkspacePage", schema: RuntimeWorkspacePageSchema, py: "runtime_workspace_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-thread-create-request", title: "RuntimeThreadCreateRequest", schema: RuntimeThreadCreateRequestSchema, py: "runtime_thread_create_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-thread-update-request", title: "RuntimeThreadUpdateRequest", schema: RuntimeThreadUpdateRequestSchema, py: "runtime_thread_update_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-turn-result", title: "RuntimeTurnResult", schema: RuntimeTurnResultSchema, py: "runtime_turn_result.py", module: "runtime-api", spdx: true },
  { name: "runtime-approval", title: "RuntimeApproval", schema: RuntimeApprovalSchema, py: "runtime_approval.py", module: "runtime-api", spdx: true },
  { name: "runtime-approval-page", title: "RuntimeApprovalPage", schema: RuntimeApprovalPageSchema, py: "runtime_approval_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-approval-reply-request", title: "RuntimeApprovalReplyRequest", schema: RuntimeApprovalReplyRequestSchema, py: "runtime_approval_reply_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-approval-reply-result", title: "RuntimeApprovalReplyResult", schema: RuntimeApprovalReplyResultSchema, py: "runtime_approval_reply_result.py", module: "runtime-api", spdx: true },
  { name: "runtime-question-page", title: "RuntimeQuestionPage", schema: RuntimeQuestionPageSchema, py: "runtime_question_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-question-reply-request", title: "RuntimeQuestionReplyRequest", schema: RuntimeQuestionReplyRequestSchema, py: "runtime_question_reply_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-question-reply-result", title: "RuntimeQuestionReplyResult", schema: RuntimeQuestionReplyResultSchema, py: "runtime_question_reply_result.py", module: "runtime-api", spdx: true },
  { name: "runtime-file-path-query", title: "RuntimeFilePathQuery", schema: RuntimeFilePathQuerySchema, py: "runtime_file_path_query.py", module: "runtime-api", spdx: true },
  { name: "runtime-file-list-query", title: "RuntimeFileListQuery", schema: RuntimeFileListQuerySchema, py: "runtime_file_list_query.py", module: "runtime-api", spdx: true },
  { name: "runtime-file-page", title: "RuntimeFilePage", schema: RuntimeFilePageSchema, py: "runtime_file_page.py", module: "runtime-api", spdx: true },
  { name: "runtime-file-metadata", title: "RuntimeFileMetadata", schema: RuntimeFileMetadataSchema, py: "runtime_file_metadata.py", module: "runtime-api", spdx: true },
  { name: "runtime-directory-create-request", title: "RuntimeDirectoryCreateRequest", schema: RuntimeDirectoryCreateRequestSchema, py: "runtime_directory_create_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-file-move-request", title: "RuntimeFileMoveRequest", schema: RuntimeFileMoveRequestSchema, py: "runtime_file_move_request.py", module: "runtime-api", spdx: true },
  { name: "runtime-lrm-problem", title: "RuntimeLrmProblem", schema: RuntimeLrmProblemSchema, py: "runtime_lrm_problem.py", module: "runtime-lrm", spdx: true },
  { name: "runtime-model-settings-status", title: "RuntimeModelSettingsStatus", schema: RuntimeModelSettingsStatusSchema, py: "runtime_model_settings_status.py", module: "runtime-lrm", spdx: true },
  // Scheduled tasks and the instance event stream (runtime-schedule.ts, runtime-events.ts)
  { name: "runtime-schedule-spec", title: "RuntimeScheduleSpec", schema: RuntimeScheduleSpecSchema, py: "runtime_schedule_spec.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-input", title: "RuntimeScheduleInput", schema: RuntimeScheduleInputSchema, py: "runtime_schedule_input.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-run", title: "RuntimeScheduleRun", schema: RuntimeScheduleRunSchema, py: "runtime_schedule_run.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule", title: "RuntimeSchedule", schema: RuntimeScheduleSchema, py: "runtime_schedule.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-create-request", title: "RuntimeScheduleCreateRequest", schema: RuntimeScheduleCreateRequestSchema, py: "runtime_schedule_create_request.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-update-request", title: "RuntimeScheduleUpdateRequest", schema: RuntimeScheduleUpdateRequestSchema, py: "runtime_schedule_update_request.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-page", title: "RuntimeSchedulePage", schema: RuntimeSchedulePageSchema, py: "runtime_schedule_page.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-run-page", title: "RuntimeScheduleRunPage", schema: RuntimeScheduleRunPageSchema, py: "runtime_schedule_run_page.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-caller", title: "RuntimeScheduleCaller", schema: RuntimeScheduleCallerSchema, py: "runtime_schedule_caller.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-operation", title: "RuntimeScheduleOperation", schema: RuntimeScheduleOperationSchema, py: "runtime_schedule_operation.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-event", title: "RuntimeScheduleEvent", schema: RuntimeScheduleEventSchema, py: "runtime_schedule_event.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-operation-response", title: "RuntimeScheduleOperationResponse", schema: RuntimeScheduleOperationResponseSchema, py: "runtime_schedule_operation_response.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-schedule-operation-result", title: "RuntimeScheduleOperationResult", schema: RuntimeScheduleOperationResultSchema, py: "runtime_schedule_operation_result.py", module: "runtime-schedule", spdx: true },
  { name: "runtime-instance-event", title: "RuntimeInstanceEvent", schema: RuntimeInstanceEventSchema, py: "runtime_instance_event.py", module: "runtime-events", spdx: true },
  // Short-term memory (runtime-memory.ts); the operation's caller is runtime-schedule-caller
  { name: "runtime-memory-note", title: "RuntimeMemoryNote", schema: RuntimeMemoryNoteSchema, py: "runtime_memory_note.py", module: "runtime-memory", spdx: true },
  { name: "runtime-memory-note-page", title: "RuntimeMemoryNotePage", schema: RuntimeMemoryNotePageSchema, py: "runtime_memory_note_page.py", module: "runtime-memory", spdx: true },
  { name: "runtime-memory-settings", title: "RuntimeMemorySettings", schema: RuntimeMemorySettingsSchema, py: "runtime_memory_settings.py", module: "runtime-memory", spdx: true },
  { name: "runtime-memory-operation", title: "RuntimeMemoryOperation", schema: RuntimeMemoryOperationSchema, py: "runtime_memory_operation.py", module: "runtime-memory", spdx: true },
  { name: "runtime-memory-operation-response", title: "RuntimeMemoryOperationResponse", schema: RuntimeMemoryOperationResponseSchema, py: "runtime_memory_operation_response.py", module: "runtime-memory", spdx: true },
  { name: "runtime-memory-operation-result", title: "RuntimeMemoryOperationResult", schema: RuntimeMemoryOperationResultSchema, py: "runtime_memory_operation_result.py", module: "runtime-memory", spdx: true },
  // v1.2 capability gating
  { name: "product-profile-descriptor", title: "ProductProfileDescriptor", schema: ProductProfileDescriptorSchema, py: "product_profile_descriptor.py", module: "capability/product-profile" },
];

// Schema-less modules that must still be exported: the route registry has no top-level
// generated shape of its own.
const EXPORT_ONLY_MODULES = ["runtime-routes"];

/** Fail loudly if two descriptors ever collide on a name or python module. */
function assertNoCollisions() {
  const names = new Set();
  const pys = new Set();
  for (const d of DESCRIPTORS) {
    if (names.has(d.name)) throw new Error(`duplicate descriptor name: ${d.name}`);
    if (pys.has(d.py)) throw new Error(`duplicate python module: ${d.py}`);
    names.add(d.name);
    pys.add(d.py);
  }
}

function freshDir(path) {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

const SRC_DIR = join(OUT, "src");
const BARRELS = [join("src", "index.ts"), join("src", "capability", "index.ts")];
const HEADER_TS_BARREL =
  "// @generated by shared/contracts/scripts/gen.mjs — DO NOT EDIT.\n// Run `pnpm contracts:gen` to regenerate. Barrel driven by the DESCRIPTORS registry.\n\n";

/**
 * Generate the package barrels from the same registry that drives JSON/Python,
 * so a registered schema cannot be silently left unexported (its module always
 * lands in a barrel) and a removed schema cannot leave a dangling export.
 * `capability/index.ts` re-exports the capability modules; the root `index.ts`
 * re-exports the non-capability modules plus the capability barrel.
 */
function emitExports() {
  const allModules = [...DESCRIPTORS.map((d) => d.module), ...EXPORT_ONLY_MODULES];
  const uniq = (xs) => [...new Set(xs)];
  const capModules = uniq(allModules.filter((m) => m.startsWith("capability/")));
  const rootModules = uniq(allModules.filter((m) => !m.startsWith("capability/")));

  const capBarrel =
    HEADER_TS_BARREL +
    capModules.map((m) => `export * from "./${m.slice("capability/".length)}.js";`).join("\n") +
    "\n";
  writeTextIfChanged(join(SRC_DIR, "capability", "index.ts"), capBarrel);

  const rootBarrel =
    HEADER_TS_BARREL +
    [...rootModules.map((m) => `export * from "./${m}.js";`), `export * from "./capability/index.js";`].join("\n") +
    "\n";
  writeTextIfChanged(join(SRC_DIR, "index.ts"), rootBarrel);
  console.log(`✓ exports: ${rootModules.length} root modules + ${capModules.length} capability modules`);
}

function writeTextIfChanged(path, content) {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function emitJsonSchemas() {
  freshDir(JSON_SCHEMA_DIR);
  for (const { name, title, schema } of DESCRIPTORS) {
    const json = z.toJSONSchema(schema, { target: "draft-2020-12" });
    json.title = title;
    json.$id = `urn:superclaw:contracts:${name}`;
    writeJson(join(JSON_SCHEMA_DIR, `${name}.json`), json);
  }
  console.log(`✓ JSON Schema: ${DESCRIPTORS.length} schemas`);
}

/** The Runtime API's OpenAPI document and Markdown list, from RUNTIME_ROUTES; returns the delivered YAML text. */
function emitRuntimeApiDocs() {
  freshDir(OPENAPI_DIR);
  freshDir(DOCS_DIR);
  const openapi = runtimeOpenApi(DESCRIPTORS);
  writeJson(join(OPENAPI_DIR, "runtime.openapi.json"), openapi);
  writeFileSync(join(DOCS_DIR, "runtime-api.md"), runtimeApiMarkdown(DESCRIPTORS));
  // Document order (openapi, info, servers, paths, components) reads better than sorted keys and is as deterministic.
  const delivered = "# Generated from the Runtime route registry; do not edit.\n" + stringifyYaml(openapi, { lineWidth: 0 });
  if (DELIVERY && !CHECK) writeFileSync(DELIVERED_SPEC, delivered);
  console.log(`✓ Runtime API: OpenAPI document and Markdown list${DELIVERY ? ", plus delivery YAML" : ""}`);
  return delivered;
}

function emitPython() {
  if (SKIP_PYTHON) {
    console.warn("! --skip-python: Pydantic bindings not generated.");
    return false;
  }
  try {
    execFileSync("uvx", ["--version"], { stdio: "ignore" });
  } catch {
    console.warn(
      "! uvx not found — preserving committed Pydantic bindings. JSON/TS outputs still regenerated.\n" +
        "  Install uv (https://docs.astral.sh/uv/) to generate Python models locally; CI runs this step."
    );
    return false;
  }

  const pySpecs = DESCRIPTORS.map((d) => [d.name, d.py]);
  freshDir(PY_DIR);
  const pythonModules = [...pySpecs.map(([, out]) => out.replace(/\.py$/, "")), "default_limit_table"];
  const pyInit =
    HEADER_PY +
    "\n__all__ = [\n" +
    pythonModules.map((module) => `    ${JSON.stringify(module)},`).join("\n") +
    "\n]\n";
  writeFileSync(join(PY_DIR, "__init__.py"), pyInit);

  // The limit table's values, not only its schema, so Python reads a limit instead of
  // repeating the number. A JSON string literal
  // is a valid Python string literal.
  const pyLimits =
    HEADER_PY +
    "\nfrom __future__ import annotations\n\nfrom .limit_table import LimitTable\n\n" +
    "# `DEFAULT_LIMIT_TABLE` of shared/contracts/src/instance-budgets.ts.\n" +
    "DEFAULT_LIMIT_TABLE: LimitTable = LimitTable.model_validate_json(\n    " +
    JSON.stringify(JSON.stringify(LimitTableSchema.parse(DEFAULT_LIMIT_TABLE))) +
    "\n)\n";
  writeFileSync(join(PY_DIR, "default_limit_table.py"), pyLimits);

  // Pydantic represents an omitted optional field by None. Validate supplied values
  // separately and preserve omission when turn requests are serialized as JSON.
  const turnFields = Object.entries(RuntimeTurnCreateRequestSchema.shape)
    .filter(([, field]) => field.safeParse(undefined).success && !field.safeParse(null).success)
    .map(([key]) => key);
  const turnValidators = { RuntimeTurnCreateRequest: { validators: [
    { fields: turnFields, function: "contracts.input_validation.reject_explicit_null", mode: "before" },
  ] } };
  const turnBase = { RuntimeTurnCreateRequest: "contracts.input_validation.RuntimeTurnRequestBase" };
  writeFileSync(join(PY_DIR, "input_validation.py"), readFileSync(join(HERE, "python/input_validation.py")));

  for (const [name, out] of pySpecs) {
    execFileSync(
      "uvx",
      [
        "--from",
        DMCG_SPEC,
        "datamodel-codegen",
        "--input",
        join(JSON_SCHEMA_DIR, `${name}.json`),
        "--input-file-type",
        "jsonschema",
        "--output",
        join(PY_DIR, out),
        "--output-model-type",
        "pydantic_v2.BaseModel",
        "--target-python-version",
        PY_TARGET,
        "--use-double-quotes",
        ...(name === "runtime-turn-create-request" ? ["--validators", JSON.stringify(turnValidators),
          "--base-class-map", JSON.stringify(turnBase)] : []),
        "--disable-timestamp",
        "--formatters",
        "builtin",
      ],
      { stdio: "inherit" }
    );
  }
  for (const [, out] of pySpecs) normalizeLf(join(PY_DIR, out));
  // The license tag as the first line of each module whose descriptor
  // sets `spdx: true`. New descriptors set it; the older generated modules are in the check's
  // baseline and get the tag when that baseline shrinks, so the two never disagree.
  for (const { py } of DESCRIPTORS.filter((d) => d.spdx)) {
    const path = join(PY_DIR, py);
    writeFileSync(path, SPDX_PY + readFileSync(path, "utf8"));
  }
  console.log(`✓ Pydantic: ${pySpecs.length} modules`);
  return true;
}

/** Every file under `dir`, relative to `root`, skipping Python bytecode caches. */
function listFiles(root, dir) {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .map((e) => (e.isFile() ? join(e.parentPath ?? e.path, e.name) : null)) // `path` before Node 20.12
    .filter((path) => path !== null && !path.includes("__pycache__"))
    .map((path) => relative(root, path));
}

/** The generated paths whose scratch output differs from the committed file. */
function driftedFiles(pythonGenerated) {
  const dirs = [join("generated", "json-schema"), join("generated", "openapi"), join("generated", "docs"), join("generated", "a2ui")];
  if (pythonGenerated) dirs.push(join("generated", "python", "contracts"));
  const paths = new Set([...BARRELS, ...dirs.flatMap((d) => [...listFiles(OUT, d), ...listFiles(AGAINST, d)])]);
  const read = (root, path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  return [...paths].sort().filter((path) => read(OUT, path) !== read(AGAINST, path));
}

function normalizeLf(path) {
  const text = readFileSync(path, "utf8");
  const lf = text.replace(/\r\n/g, "\n");
  if (lf !== text) writeFileSync(path, lf);
}

assertNoCollisions();
emitJsonSchemas();
const deliveredSpec = emitRuntimeApiDocs();
freshDir(A2UI_DIR);
writeJson(join(A2UI_DIR, "superclaw-catalog-v1.json"), a2uiCatalog());
const deliveredCatalog = readFileSync(join(A2UI_DIR, "superclaw-catalog-v1.json"), "utf8");
if (DELIVERY && !CHECK) writeFileSync(DELIVERED_CATALOG, deliveredCatalog);
emitExports();
const pythonGenerated = emitPython();
if (CHECK) {
  const drifted = driftedFiles(pythonGenerated);
  if (DELIVERY) {
    if (!existsSync(DELIVERED_SPEC) || readFileSync(DELIVERED_SPEC, "utf8") !== deliveredSpec) drifted.push(relative(PKG, DELIVERED_SPEC));
    if (!existsSync(DELIVERED_CATALOG) || readFileSync(DELIVERED_CATALOG, "utf8") !== deliveredCatalog) drifted.push(relative(PKG, DELIVERED_CATALOG));
  }
  rmSync(OUT, { recursive: true, force: true });
  if (drifted.length > 0) {
    console.error(`! contracts drift: ${drifted.length} committed file(s) differ from a fresh generation:`);
    for (const path of drifted) console.error(`  ${path}`);
    console.error("  Run `pnpm contracts:gen` and commit the result; never edit generated files by hand.");
    process.exit(1);
  }
  console.log("contracts:gen --check: no drift.");
} else {
  console.log("contracts:gen complete.");
}
