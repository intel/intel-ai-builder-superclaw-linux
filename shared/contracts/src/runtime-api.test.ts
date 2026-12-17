// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMIT_TABLE } from "./instance-budgets.js";
import card from "../fixtures/a2ui/card.json";
import uuidCarousel from "../fixtures/a2ui/uuid-carousel.json";
import { RuntimeProblemSchema, RUNTIME_PROBLEMS } from "./runtime-problem.js";
import {
  RuntimeAgentEventSchema, RuntimeAgentReloadProblemSchema, RuntimeAgentReloadRequestSchema, RuntimeAgentReloadSchema, RuntimeAttachmentSchema, RuntimeFilePermissionProblemSchema, RuntimeHistoryCursorProblemSchema, RuntimeHistoryPageSchema,
  RuntimeHistoryQuerySchema, RuntimeExternalArtifactDeclarationSchema, RuntimeQuestionReplyRequestSchema, RuntimeTracePageSchema, RuntimeTraceQuerySchema,
  RuntimeThreadSchema, RuntimeThreadPageSchema, RuntimeThreadBusyProblemSchema, RuntimeThreadCreateRequestSchema, RuntimeThreadUpdateRequestSchema,
  RuntimeTurnCreateRequestSchema, RuntimeTurnEventsQuerySchema, RuntimeTurnResultQuerySchema, RuntimeTurnResultSchema, RuntimeTurnSchema, RuntimeTurnErrorCodeSchema, RuntimeReadinessSchema, type RuntimeAgentEvent,
  RUNTIME_EXIT_CODES, RuntimeExitCodeSchema, RuntimeInfoSchema, RuntimeStatusSchema,
} from "./runtime-api.js";

const agent = "11111111-1111-4111-8111-111111111111";

it("turn event subscriptions list each optional group at most once", () => {
  for (const [include, groups] of [["reasoning", ["reasoning"]], ["activity", ["activity"]], ["reasoning,activity", ["reasoning", "activity"]],
    ["activity,reasoning", ["activity", "reasoning"]], ["artifacts,citations,sources", ["artifacts", "citations", "sources"]]] as const) {
    expect(RuntimeTurnEventsQuerySchema.parse({ include })).toEqual({ include: groups });
  }
  expect(RuntimeTurnEventsQuerySchema.parse({})).toEqual({});
  for (const query of [{ include: "" }, { include: "details" }, { include: "other" }, { include: "activity,activity" }, { include: "activity," },
    { include: "reasoning,activity,reasoning" }, { include: "activity", extra: "1" }]) {
    expect(RuntimeTurnEventsQuerySchema.safeParse(query).success, JSON.stringify(query)).toBe(false);
  }
});

it("artifacts of both kinds share one record, one event and one group", () => {
  const declaration = { source: "vlog", external_file_id: "123E4567-e89b-42d3-a456-426614174000", name: "demo.mp4", media_type: "video/mp4" };
  const external = { artifact_id: agent, kind: "external", ...declaration };
  const workspace = { artifact_id: agent, kind: "workspace", path: "out/report.md", name: "report.md", media_type: "text/markdown", size: 3,
    updated_at: "2026-01-01T00:00:00Z" };
  const from = { agent_ref: agent, tool_call_id: agent };
  for (const event of [{ type: "artifact.available", ...from, ...workspace }, { type: "artifact.available", ...from, ...external },
    { type: "artifact.updated", ...from, ...workspace }]) {
    expect(RuntimeAgentEventSchema.parse(event)).toEqual(event);
  }
  // A record carries only the fields of its kind, and only workspace artifacts are updated.
  for (const event of [{ type: "artifact.available", ...from, ...external, path: "out/demo.mp4" },
    { type: "artifact.available", ...from, ...workspace, source: "vlog" }, { type: "artifact.available", ...from, ...workspace, kind: undefined },
    { type: "artifact.updated", ...from, ...external }, { type: "artifact.external.available", ...from, ...external }]) {
    expect(RuntimeAgentEventSchema.safeParse(event).success, JSON.stringify(event)).toBe(false);
  }
  expect(RuntimeHistoryQuerySchema.parse({ include: "artifacts" })).toMatchObject({ include: ["artifacts"] });
  expect(RuntimeHistoryQuerySchema.safeParse({ include: "artifacts,external_artifacts" }).success).toBe(false);
  expect(RuntimeTurnEventsQuerySchema.safeParse({ include: "external_artifacts" }).success).toBe(false);

  // The page carries each turn's artifact list, keyed by turn_id; no item does. Each record names the call that first published it.
  const list = { artifacts: [{ ...workspace, tool_call_id: agent }, { ...external, tool_call_id: agent }], artifacts_truncated: true };
  const identity = { id: agent, message_id: agent, turn_id: agent, created_at: "2026-01-01T00:00:00Z" };
  for (const item of [{ ...identity, role: "user", text: "hi" }, { ...identity, role: "assistant", text: "done", model: null },
    { ...identity, role: "tool", tool_call_id: agent, tool: "bash", status: "ok", output: "" }]) {
    const page = { items: [item], next_cursor: null, turn_artifacts: [{ turn_id: agent, ...list }, { turn_id: agent, artifacts: [] }] };
    expect(RuntimeHistoryPageSchema.parse(page)).toEqual(page);
    expect(RuntimeHistoryPageSchema.safeParse({ items: [{ ...item, ...list }], next_cursor: null }).success).toBe(false);
    expect(RuntimeHistoryPageSchema.safeParse({ items: [{ ...item, external_artifacts: [] }], next_cursor: null }).success).toBe(false);
  }
  expect(RuntimeHistoryPageSchema.safeParse({ items: [], next_cursor: null, turn_artifacts: [{ turn_id: agent }] }).success).toBe(false);
  // Only a workspace record can be cited, and only as `true`.
  const listed = (artifact: object) => RuntimeHistoryPageSchema.safeParse({ items: [], next_cursor: null,
    turn_artifacts: [{ turn_id: agent, artifacts: [{ ...artifact, tool_call_id: agent }] }] }).success;
  expect([listed({ ...workspace, cited: true }), listed({ ...workspace, cited: false }), listed({ ...external, cited: true })]).toEqual([true, false, false]);
  const result = { turn_id: agent, thread_id: agent, text: "done" };
  expect(RuntimeTurnResultSchema.parse(result)).toEqual(result);
  expect(RuntimeTurnResultSchema.parse({ ...result, ...list })).toEqual({ ...result, ...list });
  expect(RuntimeTurnResultSchema.safeParse({ ...result, artifacts_truncated: false }).success).toBe(false);
  expect(RuntimeTurnResultQuerySchema.parse({ include: "artifacts" })).toEqual({ include: ["artifacts"] });
  expect(RuntimeTurnResultQuerySchema.parse({})).toEqual({});
  for (const include of ["citations", "artifacts,artifacts", "artifacts,", ""]) {
    expect(RuntimeTurnResultQuerySchema.safeParse({ include }).success, include).toBe(false);
  }
  for (const overrides of [{ source: "s3_media", external_file_id: "videos/2026/Clip.MP4" }, { source: "a", external_file_id: "1" },
    { source: "files.v2", external_file_id: "x".repeat(1024) }, { external_file_id: "file_abc123" }]) {
    expect(RuntimeExternalArtifactDeclarationSchema.parse({ ...declaration, ...overrides })).toEqual({ ...declaration, ...overrides });
  }
  for (const overrides of [{ source: undefined }, { source: "workspace" }, { source: "" }, { source: "Vlog" }, { source: "1vlog" }, { source: "v".repeat(65) },
    { external_file_id: "" }, { external_file_id: "a b" }, { external_file_id: "a\n" }, { external_file_id: "é" },
    { external_file_id: "x".repeat(1025) }, { name: "../demo.mp4" }, { name: "  " }, { name: "??".repeat(256) },
    { media_type: "video/mp4\n" }, { media_type: "video/mp4; charset=utf-8" }]) {
    expect(RuntimeExternalArtifactDeclarationSchema.safeParse({ ...declaration, ...overrides }).success).toBe(false);
  }
});

it("reply sources carry URL/title snapshots independently of file citation offsets", () => {
  const event = { type: "sources.updated", agent_ref: agent, message_id: agent,
    sources: [{ url: "https://example.com/Case?q=Keep#section", title: null }] };
  expect(RuntimeAgentEventSchema.parse(event)).toEqual(event);
  expect(RuntimeHistoryQuerySchema.parse({ include: "sources" })).toMatchObject({ include: ["sources"] });
  const credentialUrl = new URL("https://example.com");
  credentialUrl.username = "user";
  credentialUrl.password = crypto.randomUUID();
  for (const url of ["javascript:alert(1)", credentialUrl.href, "https://example.com/with space"]) {
    expect(RuntimeAgentEventSchema.safeParse({ ...event, sources: [{ url, title: null }] }).success).toBe(false);
  }
  expect(RuntimeAgentEventSchema.safeParse({ ...event, part_id: agent, start: 0, end: 1 }).success).toBe(false);
  expect(RuntimeAgentEventSchema.safeParse({ type: "citation.added", agent_ref: agent, message_id: agent, part_id: agent,
    citation_id: agent, start: 0, end: 1, text: "a", target: { kind: "url", url: "https://example.com", title: null } }).success).toBe(false);
});


it("excludes management-only LRM failures from the Turn contract", () => {
  for (const code of ["upstream_not_found", "upstream_managed_by_deployment", "catalog_provider_reserved",
    "key_managed_by_deployment", "api_key_required", "upstream_probe_failed", "context_window_required",
    "model_not_selectable", "model_probe_failed"]) {
    expect(RuntimeTurnErrorCodeSchema.safeParse(code).success).toBe(false);
  }
});

it("keeps filesystem permission denial distinct from bearer-token authorization", () => {
  const denied = { type: "urn:superclaw:permission_denied", title: "permission_denied", status: 403,
    detail: "Workspace file access denied", request_id: agent };
  expect(RuntimeFilePermissionProblemSchema.parse(denied)).toEqual(denied);
  expect(RuntimeFilePermissionProblemSchema.safeParse({ ...denied, status: 500 }).success).toBe(false);
  expect(RuntimeFilePermissionProblemSchema.safeParse({ ...denied, type: "urn:superclaw:forbidden" }).success).toBe(false);
});

const reloadProblems = [
  { type: "urn:superclaw:agent_reloading", status: 503 },
  { type: "urn:superclaw:reload_busy", status: 409 },
  { type: "urn:superclaw:reload_unavailable", status: 503 },
].map((value) => ({ ...value, title: "Reload unavailable", detail: "Inspect reload status", request_id: agent }));
const badReloadProblems = [
  ...reloadProblems.map((value) => ({ ...value, status: value.status === 503 ? 409 : 503 })),
  { ...reloadProblems[0], type: "urn:superclaw:unknown" },
  { ...reloadProblems[0], request_id: "" },
  { ...reloadProblems[0], extra: true },
];

it("defines strict reload errors with the matching HTTP status for each code", () => {
  for (const value of reloadProblems) expect(RuntimeAgentReloadProblemSchema.parse(value)).toEqual(value);
  for (const value of badReloadProblems) expect(RuntimeAgentReloadProblemSchema.safeParse(value).success).toBe(false);
});

it("defines optional reload modes and boot-scoped operation states", () => {
  for (const request of [{}, { mode: "when_idle" }, { mode: "immediate" }]) {
    expect(RuntimeAgentReloadRequestSchema.safeParse(request).success).toBe(true);
  }
  for (const request of [{ mode: null }, { mode: "" }, { mode: "idle" }, { mode: 1 }, { unknown: true }]) {
    expect(RuntimeAgentReloadRequestSchema.safeParse(request).success).toBe(false);
  }
  const operation = { id: agent, boot_id: agent, mode: "when_idle", state: "waiting",
    created_at: "2026-01-01T00:00:00Z", finished_at: null, error: null };
  expect(RuntimeAgentReloadSchema.parse(operation)).toEqual(operation);
  expect(RuntimeAgentReloadSchema.safeParse({ ...operation, mode: "" }).success).toBe(false);
  expect(RuntimeAgentReloadSchema.safeParse({ ...operation, state: "unknown" }).success).toBe(false);
  expect(RuntimeAgentReloadSchema.safeParse({ ...operation, state: "failed", error: { code: "native_error", message: "oops" } }).success).toBe(false);
});

it("pins public status and info to the boot and safe enums", () => {
  const status = { boot_id: agent, startup: "ready", services: { lrm: null, agent: true },
    accepting_turns: true, reason: null, agent_reload: null, model_settings: null };
  expect(RuntimeStatusSchema.parse(status)).toEqual(status);
  for (const bad of [{ ...status, ready: true }, { ...status, reason: "process_exited" },
    { ...status, startup: "unknown" }, { ...status, model_settings: undefined },
    { ...status, services: { ...status.services, adapter: true } },
    { ...status, startup: "starting", reason: "starting" }, { ...status, startup: "failed", accepting_turns: false, reason: "starting" },
    { ...status, accepting_turns: false, reason: null }]) {
    expect(RuntimeStatusSchema.safeParse(bad).success).toBe(false);
  }
  const applying = { ...status, reason: "model_settings_applying" };
  expect(RuntimeStatusSchema.parse(applying)).toEqual(applying);
  const info = { version: "2.1.0", agent_version: "a".repeat(40), agent_build: "1.18.25-superclaw.0123456789abcdef",
    pro_version: "2.1.0", contract: "provisional", boot_id: agent };
  expect(RuntimeInfoSchema.parse(info)).toEqual(info);
  expect(RuntimeInfoSchema.safeParse({ ...info, agent_version: info.agent_build }).success).toBe(false);
  for (const agent_build of ["1.18.25", "1.18.25-superclaw", "1.18.25-superclaw.0123456789abcde", "1.18.25-superclaw.0123456789abcdeg", "a".repeat(40)]) {
    expect(RuntimeInfoSchema.safeParse({ ...info, agent_build }).success).toBe(false);
  }
  expect(RuntimeInfoSchema.safeParse({ ...info, contract: "stable" }).success).toBe(true);
  for (const version of ["0.0.0-dev", "2.1.0-rc.1", "2.1.0+build.5", "2.1.0-0.alpha-1+sha.5114f85"]) {
    expect(RuntimeInfoSchema.safeParse({ ...info, version }).success).toBe(true);
  }
  for (const version of ["2.1.0-01", "2.1.0-a..b", "2.1.0-", "2.1.0+", "01.2.3", "2.1", "v2.1.0"]) {
    expect(RuntimeInfoSchema.safeParse({ ...info, version }).success).toBe(false);
    expect(RuntimeInfoSchema.safeParse({ ...info, pro_version: version }).success).toBe(false);
  }
  expect(RuntimeInfoSchema.safeParse({ ...info, agent_version: "native-agent-name" }).success).toBe(false);
  expect(RuntimeInfoSchema.safeParse({ ...info, pro_version: undefined }).success).toBe(false);
});

it("declares the Runtime-owned exit codes shared with the customer orchestrator", () => {
  expect(RUNTIME_EXIT_CODES).toEqual({ stopped: 0, failure: 1, serviceExited: 3, serviceTimeout: 4 });
  for (const code of Object.values(RUNTIME_EXIT_CODES)) expect(RuntimeExitCodeSchema.parse(code)).toBe(code);
  expect(RuntimeExitCodeSchema.safeParse(2).success).toBe(false);
});
const child = "22222222-2222-4222-8222-222222222222";
const message = "33333333-3333-4333-8333-333333333333";
const part = "44444444-4444-4444-8444-444444444444";
const call = "55555555-5555-4555-8555-555555555555";
const approval = "66666666-6666-4666-8666-666666666666";
const question = "77777777-7777-4777-8777-777777777777";
const prompt = { header: "Format", question: "Which format?", options: [{ label: "PDF", description: "Portable" }], multiple: false, custom: true };
const text = { agent_ref: agent, message_id: message, part_id: part, text: "hello" };
const tool = { agent_ref: agent, tool_call_id: call, tool: "shell" };
it("accepts optional A2UI snapshots on events, history and traces", () => {
  const history = { id: part, message_id: message, turn_id: agent, created_at: "2026-01-01T00:00:00Z",
    role: "tool", tool_call_id: call, tool: "sc_ui_card", status: "ok", output: "Example card" };
  const trace = { role: "tool", message_id: message, created_at: history.created_at,
    started_at: null, finished_at: null, model: null, tokens: null, finish_reason: null, call_error: null, reasoning_effort: null,
    first_output_ms: null, tool_call_id: call, status: "ok", input: null, error_kind: null, tool: "sc_ui_card", output: "Example card",
    output_truncated: null };
  const image_assets = [{ id: "12345678-1234-4234-8234-123456789abc", asset_type: "IMAGE", original_filename: "photo.jpg" }];
  for (const extra of [{}, { a2ui: card }, { a2ui: uuidCarousel }, { a2ui: uuidCarousel, image_assets }]) {
    const event = { type: "tool.finished", ...tool, status: "ok", output: "Example card", ...extra };
    expect(RuntimeAgentEventSchema.parse(event)).toEqual(event);
    const historyPage = { items: [{ ...history, ...extra }], next_cursor: null };
    expect(RuntimeHistoryPageSchema.parse(historyPage)).toEqual(historyPage);
    const tracePage = { items: [{ ...trace, ...extra }], next_cursor: null };
    expect(RuntimeTracePageSchema.parse(tracePage)).toEqual(tracePage);
  }
  for (const a2ui of [undefined, [], card]) {
    expect(RuntimeAgentEventSchema.safeParse({ type: "tool.finished", ...tool, status: "ok", output: "Summary", a2ui, image_assets }).success).toBe(false);
    expect(RuntimeHistoryPageSchema.safeParse({ items: [{ ...history, a2ui, image_assets }], next_cursor: null }).success).toBe(false);
    expect(RuntimeTracePageSchema.safeParse({ items: [{ ...trace, a2ui, image_assets }], next_cursor: null }).success).toBe(false);
  }
});
const goodEvents = [
  { type: "message.delta", ...text },
  { type: "message.completed", ...text },
  { type: "subagent.text.completed", ...text, agent_ref: child },
  { type: "tool.started", ...tool, input: { command: "echo hello" } },
  { type: "tool.finished", ...tool, status: "ok", output: "safe output" },
  { type: "tool.finished", ...tool, status: "error", output: "safe error" },
  { type: "subagent.started", agent_ref: child, parent_agent_ref: agent },
  // Name retained for compatibility; not evidence that the current Runtime emits it.
  { type: "subagent.finished", agent_ref: child },
  { type: "context.compaction", agent_ref: agent, phase: "started" },
  { type: "context.compaction", agent_ref: agent, phase: "completed" },
  { type: "context.usage", agent_ref: agent, used_tokens: 0, usable_tokens: 2000 },
  { type: "approval.requested", approval_id: approval, agent_ref: agent, text: "Allow shell?",
    tool_call_id: call, permission: "bash", patterns: ["echo hello"] },
  { type: "approval.resolved", approval_id: approval, agent_ref: agent, reply: "once" },
  { type: "approval.expired", approval_id: approval },
  { type: "question.requested", question_id: question, agent_ref: agent, tool_call_id: call, questions: [prompt] },
  { type: "question.resolved", question_id: question, agent_ref: agent, reply: "answer" },
  { type: "question.expired", question_id: question },
  { type: "reasoning.delta", ...text, kind: "unclassified" },
  { type: "reasoning.completed", ...text, kind: "unclassified" },
  { type: "subagent.reasoning.completed", ...text, agent_ref: child, kind: "unclassified" },
  { type: "tool.preparing", ...tool },
  { type: "tool.progress", ...tool, elapsed_ms: 5000 },
  { type: "subagent.text.delta", ...text, agent_ref: child },
  { type: "subagent.delegated", agent_ref: child, parent_agent_ref: agent, tool_call_id: call },
] satisfies RuntimeAgentEvent[];
const badEvents: unknown[] = [
  { type: "message.delta", text: "missing references" },
  { ...goodEvents[0], text: undefined },
  { ...goodEvents[0], agent_ref: "oc1.native-agent" },
  { ...goodEvents[1], part_id: "native-part" },
  { ...goodEvents[2], session_id: "native-session" },
  { ...goodEvents[3], tool_call_id: "native-call" },
  { ...goodEvents[4], output: undefined },
  { ...goodEvents[4], output: { raw: "native-object" } },
  { ...goodEvents[4], status: "completed" },
  { ...goodEvents[6], parent_agent_ref: undefined },
  { ...goodEvents[8], phase: undefined, summary_tokens: 1 },
  { ...goodEvents[8], phase: "failed" },
  { type: "approval.resolved", approval_id: approval, reply: "reject" },
  { type: "assistant.text.delta", ...text },
  { type: "question.resolved", questionRef: "native-question" },
  { type: "question.requested", question_id: question, tool_call_id: call, questions: [] },
  { type: "question.resolved", question_id: question, reply: "answer", answers: [["PDF"]] },
  { type: "usage.correlations", usage: { complete: false, correlations: [] } },
  // Reasoning always says what its text is known to be.
  { type: "reasoning.delta", ...text },
  { type: "subagent.reasoning.completed", ...text, kind: "summary" },
  { type: "tool.preparing", ...tool, input: {} },
  { type: "tool.progress", ...tool, elapsed_ms: 0 },
  { type: "tool.progress", ...tool, elapsed_ms: 2.5 },
  { type: "tool.progress", ...tool, elapsed_ms: 5000, output: "partial" },
  { type: "subagent.delegated", agent_ref: child, parent_agent_ref: agent },
  { type: "subagent.delegated", agent_ref: child, parent_agent_ref: agent, tool_call_id: "native-call" },
];
const goodQueries = [{}, { cursor: call }, { cursor: call, limit: "3" }];
const badQueries = [{ cursor: "" }, { cursor: 1 }, { limit: 0 }, { limit: 101 }, { cursor: call, native: "ref" }];
const identity = { id: message, message_id: message, turn_id: agent, created_at: "2026-01-01T00:00:00Z" };
const goodPages = [
  { items: [], next_cursor: null },
  { items: [{ ...identity, role: "user", text: "hi" }, { ...identity, role: "assistant", text: "answer", model: { provider_id: "router", model_id: "auto" } }], next_cursor: call },
  { items: [{ ...identity, role: "assistant", text: "before", model: null }, { ...identity, role: "tool", tool_call_id: call, tool: "bash", status: "ok", output: "file content" },
    { ...identity, role: "assistant", text: "after", model: null }, { ...identity, role: "tool", tool_call_id: call, tool: "read", status: "error", output: "failed" }], next_cursor: null },
  { items: [{ ...identity, role: "user", text: "summarize", attachments: [{ path: "reports/q3.pdf" }, { path: "notes.md" }] }], next_cursor: null },
];
const badPages = [
  { items: [] },
  { items: [], next_cursor: "native-cursor" },
  { items: [{ role: "system", text: "native" }], next_cursor: null },
  { items: [{ role: "assistant", text: "answer", ref: "native-message" }], next_cursor: null },
  { items: [{ role: "assistant", text: "answer", model: { provider_id: "router", model_id: "" } }], next_cursor: null },
  { items: [{ role: "tool", tool: "bash", status: "completed", output: "result" }], next_cursor: null },
  { items: [{ role: "tool", tool: "bash", status: "ok", output: "result", call_ref: "native" }], next_cursor: null },
  { items: [{ role: "tool", tool: "bash", status: "ok" }], next_cursor: null },
  { items: [], next_cursor: null, native_cursor: "native" },
  { items: [{ ...identity, role: "user", text: "hi", attachments: [] }], next_cursor: null },
  { items: [{ ...identity, role: "user", text: "hi", attachments: [{ path: "/workspace/a.md" }] }], next_cursor: null },
  { items: [{ ...identity, role: "assistant", text: "hi", model: null, attachments: [{ path: "a.md" }] }], next_cursor: null },
];
const tokens = { input: 120, output: 30, reasoning: 5, cache_read: 900, cache_write: 0, complete: true };
const goodTurns = [{ id: agent, thread_id: child, status: "accepted", created_at: "2026-01-01T00:00:00Z",
  finished_at: null, error: null, model: null, tokens: null, attachments: [] },
{ id: agent, thread_id: child, status: "completed", created_at: "2026-01-01T00:00:00Z",
  finished_at: "2026-01-01T00:00:01Z", error: null, model: { provider_id: "router", model_id: "auto" }, tokens, attachments: [] },
{ id: agent, thread_id: child, status: "failed", created_at: "2026-01-01T00:00:00Z",
  finished_at: "2026-01-01T00:00:01Z", error: { code: "model_unavailable", message: "Configure a model" },
  model: null, tokens: null, attachments: [] },
{ id: agent, thread_id: child, status: "failed", created_at: "2026-01-01T00:00:00Z",
  finished_at: "2026-01-01T00:00:01Z", error: { code: "generation_budget_exceeded", message: "Generation budget exhausted" },
  model: null, tokens: { ...tokens, complete: false }, attachments: [] },
{ id: agent, thread_id: child, status: "failed", created_at: "2026-01-01T00:00:00Z",
  finished_at: "2026-01-01T00:00:01Z", error: { code: "memory_unavailable", message: "Short-term memory could not be read" },
  model: null, tokens: null, attachments: [] }];
const badTurns = [{ ...goodTurns[1], model: { provider_id: "router", model_id: "" } },
  { ...goodTurns[2], error: "Configure a model" },
  { ...goodTurns[2], error: { code: "not_a_known_code", message: "Failure" } },
  { ...goodTurns[2], error: { code: "protocol_error", message: "Internal agent code" } },
  { ...goodTurns[1], model: { provider_id: "router", model_id: "auto", upstream: "secret" } },
  { ...goodTurns[1], tokens: { ...tokens, input: -1 } },
  { ...goodTurns[1], tokens: { ...tokens, output: 1.5 } },
  { ...goodTurns[1], tokens: { ...tokens, total: 1055 } },
  { ...goodTurns[1], tokens: { input: 120, output: 30, reasoning: 5, cache_read: 900, cache_write: 0 } },
  (({ tokens: _, ...turn }) => turn)(goodTurns[1])];

it("defines Runtime thread recovery and busy responses independently of legacy instance contracts", () => {
  const idle = { id: agent, workspace_id: "default", title: null, created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z", active_turn_id: null, schedule_id: null };
  const active = { ...idle, active_turn_id: child };
  expect(RuntimeThreadSchema.parse(idle)).toEqual(idle);
  expect(RuntimeThreadSchema.parse(active)).toEqual(active);
  expect(RuntimeThreadSchema.parse({ ...idle, schedule_id: child }).schedule_id).toBe(child);
  expect(RuntimeThreadSchema.safeParse({ ...idle, schedule_id: undefined }).success).toBe(false);
  expect(RuntimeThreadSchema.safeParse({ ...idle, schedule_id: "native-id" }).success).toBe(false);
  expect(RuntimeThreadPageSchema.parse({ items: [idle, active], next_cursor: agent }).items).toHaveLength(2);
  expect(RuntimeThreadSchema.safeParse({ ...idle, active_turn_id: undefined }).success).toBe(false);
  expect(RuntimeThreadSchema.safeParse({ ...idle, active_turn_id: "native-id" }).success).toBe(false);
  const busy = { type: "urn:superclaw:thread_busy", title: "thread_busy", status: 409,
    detail: "Thread already has an active turn", request_id: "req-1" };
  expect(RuntimeThreadBusyProblemSchema.parse(busy)).toEqual(busy);
  expect(RuntimeThreadBusyProblemSchema.safeParse({ ...busy, type: "urn:superclaw:turn_active" }).success).toBe(false);
});

const goodThreadUpdates = ["New title", " 中文标题 ", "a".repeat(4097), "one\ntwo"].map((title) => ({ title }));
const badThreadUpdates = [{}, { title: null }, { title: "" }, { title: " \t\n" }, { title: 1 }, { title: "x", extra: true }];

it("thread updates require a title with exactly the creation format and no new length limit", () => {
  expect(RuntimeThreadCreateRequestSchema.parse({})).toEqual({});
  for (const value of goodThreadUpdates) {
    expect(RuntimeThreadUpdateRequestSchema.parse(value)).toEqual(RuntimeThreadCreateRequestSchema.parse(value));
  }
  for (const value of badThreadUpdates) {
    expect(RuntimeThreadUpdateRequestSchema.safeParse(value).success).toBe(false);
  }
});
const goodAttachments = [
  { path: "a.md" }, { path: "reports/q3 final.pdf" }, { path: ".hidden" }, { path: "..dots" }, { path: "a/.b/c..d/..." },
  { path: "中文/报告.docx" }, { path: "a".repeat(4095) }, { path: "a".repeat(4096) },
];
const badAttachments = [
  { path: "" }, { path: "/abs.md" }, { path: "a//b" }, { path: "a/" }, { path: "." }, { path: ".." }, { path: "a/../b" },
  { path: "./a" }, { path: "a/." }, { path: "a\\b" }, { path: "a\u0000b" }, { path: "a\nb.md" }, { path: "a/\rb" }, { path: "\tb" },
  { path: "a\u007fb" }, { path: "a".repeat(4097) }, {}, { path: 1 },
  { path: "a.md", size: 1 },
];
const tenAttachments = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.md` }));
const goodTurnRequests = [
  { input: [{ type: "text", text: "hi" }], model: "auto" },
  { input: [{ type: "text", text: "hi" }], thread_id: "t-1", attachments: [], model: "local-model" },
  { input: [{ type: "text", text: "hi" }], model: "local-model", reasoning_effort: "low" },
  { input: [{ type: "text", text: "read it" }], attachments: [{ path: "reports/q3.pdf" }], model: "cloud-model" },
  { input: [{ type: "text", text: "many" }], attachments: tenAttachments, model: "auto" },
  { input: [{ type: "text", text: " \t\n" }], attachments: tenAttachments.slice(0, -1), model: "local-model" },
  { input: [{ type: "text", text: "" }], attachments: [{ path: "photos/cat.png" }], model: "auto" },
];
const badTurnRequests = [
  { model: "auto" }, { input: [], model: "auto" },
  ...[null, "photo.png", [{ type: "image" }], [{ type: "text" }], [{ type: "text", text: null }],
    [{ type: "text", text: 42 }]].map((input) => ({ input, model: "auto", attachments: [{ path: "photo.png" }] })),
  { input: [{ type: "text", text: "a" }, { type: "text", text: "b" }], model: "auto" }, { input: [{ type: "text", text: "hi", extra: 1 }], model: "auto" },
  { input: [{ type: "text", text: "hi" }], thread_id: "", model: "auto" },
  ...["attachments", "thread_id", "reasoning_effort"].map((field) => ({ input: [{ type: "text", text: "hi" }], model: "auto", [field]: null })),
  { input: [{ type: "text", text: "hi" }], attachments: [...tenAttachments, { path: "f10.md" }], model: "auto" },
  { input: [{ type: "text", text: "hi" }], attachments: [{ path: "../escape" }], model: "auto" },
  { input: [{ type: "text", text: "hi" }], attachments: "a.md", model: "auto" },
  { input: [{ type: "text", text: "hi" }], files: [], model: "auto" },
  // No default model; only the three LRM aliases, as a plain string.
  { input: [{ type: "text", text: "hi" }] }, { input: [{ type: "text", text: "hi" }], model: "gpt-4o" },
  { input: [{ type: "text", text: "hi" }], model: { provider_id: "llmrouter", model_id: "auto" } },
];
const goodProblems = [{ type: "urn:superclaw:history_cursor_unavailable", title: "history_cursor_unavailable",
  status: 410, detail: "Reload history without a cursor", request_id: "test-request" }];
const badProblems = [
  { ...goodProblems[0], status: 502 },
  { ...goodProblems[0], type: "urn:superclaw:upstream_failed" },
  { ...goodProblems[0], cursor: "native-cursor" },
];

describe("Runtime trace contract", () => {
  const callModel = { model: { provider_id: "router", model_id: "auto" },
    tokens: { input: 120, output: 30, reasoning: 0, cache_read: 900, cache_write: 0 }, finish_reason: "tool-calls",
    call_error: null, reasoning_effort: "high", first_output_ms: 300 };
  const page = { items: [
    { role: "user", message_id: message, text: "prompt", created_at: "1970-01-01T00:00:01.000Z", started_at: null, finished_at: null },
    { role: "tool", message_id: message, tool_call_id: call, tool: "bash", status: "ok", output: "done", ...callModel,
      input: { command: "echo hello", env: { path: ["a", "b"] }, retries: 0 }, error_kind: null, output_truncated: false,
      created_at: "1970-01-01T00:00:01.100Z", started_at: "1970-01-01T00:00:01.200Z", finished_at: "1970-01-01T00:00:01.300Z" },
    { role: "delegation", message_id: message, tool_call_id: call, delegation_id: child,
      child_ref: agent, status: "error", summary: "result", child_status: "completed", model: null, tokens: null, finish_reason: null,
      call_error: { code: "upstream_rate_limited", message: "Rate limited" }, reasoning_effort: null, first_output_ms: null,
      error_kind: "interrupted", child_error: null,
      child_tokens: { input: 10, output: 5, reasoning: 0, cache_read: 0, cache_write: 0, complete: true },
      input: { prompt: "inspect code", subagent_type: "explore" }, created_at: "1970-01-01T00:00:01.100Z", started_at: "1970-01-01T00:00:01.200Z", finished_at: "1970-01-01T00:00:01.300Z" },
  ], next_cursor: part };
  it("scopes the trace query to an optional delegation", () => {
    expect(RuntimeTraceQuerySchema.parse({ delegation_id: child })).toEqual({ limit: 20, delegation_id: child });
  });
  it("keeps durable references opaque and distinguishes tool completion from child status", () => {
    expect(RuntimeTracePageSchema.parse(page)).toEqual(page);
    expect(RuntimeTraceQuerySchema.parse({ limit: "5", cursor: part })).toEqual({ limit: 5, cursor: part });
    for (const bad of [
      { ...page, next_cursor: "oc1.native" },
      { ...page, items: [{ ...page.items[2], child_status: "unfinished" }] },
      { ...page, items: [{ ...page.items[2], child_tokens: undefined }] },
      { ...page, items: [{ ...page.items[2], child_error: { code: "native_error", message: "x" } }] },
      { ...page, items: [{ ...page.items[2], output_truncated: false }] },
      { ...page, items: [{ ...page.items[1], error_kind: "timeout" }] },
      { ...page, items: [{ ...page.items[1], call_error: undefined }] },
      { ...page, items: [{ ...page.items[1], reasoning_effort: "inherit" }] },
      { ...page, items: [{ ...page.items[1], first_output_ms: -1 }] },
      { ...page, items: [{ ...page.items[0], call_error: null }] },
      { ...page, items: [{ ...page.items[2], native_session: "secret" }] },
      { ...page, items: [{ ...page.items[2], created_at: "2026-01-01" }] },
      { ...page, items: [{ ...page.items[2], started_at: -1 }] },
      { ...page, items: [{ ...page.items[2], input: "not an object" }] },
      { ...page, items: [{ ...page.items[2], input: undefined }] },
      { ...page, items: [{ ...page.items[1], tokens: undefined }] },
      { ...page, items: [{ ...page.items[1], finish_reason: undefined }] },
      { ...page, items: [{ ...page.items[1], finish_reason: "" }] },
      { ...page, items: [{ ...page.items[1], tokens: { ...callModel.tokens, complete: true } }] },
      { ...page, items: [{ ...page.items[1], tokens: { ...callModel.tokens, output: -1 } }] },
      { ...page, items: [{ ...page.items[1], model: { provider_id: "router", model_id: "" } }] },
      { ...page, items: [{ ...page.items[0], ...callModel }] },
    ]) expect(RuntimeTracePageSchema.safeParse(bad).success).toBe(false);
    expect(RuntimeTracePageSchema.parse({ items: [{ ...page.items[1], input: null }], next_cursor: null }).items[0])
      .toMatchObject({ input: null });
    expect(RuntimeTraceQuerySchema.safeParse({ cursor: "native-cursor" }).success).toBe(false);
    expect(RuntimeTraceQuerySchema.safeParse({ delegation_id: "native-child" }).success).toBe(false);
  });
  it("accepts the optional turn and approvals groups and rejects other groups", () => {
    const approval = { id: part, agent_ref: null, tool_call_id: call, permission: "bash", patterns: ["ls"], status: "closed",
      decision: null, expires_at: "1970-01-01T00:02:00.000Z" };
    const withGroups = { ...page, approvals: [approval, { ...approval, status: "answered", decision: "once" }] };
    expect(RuntimeTracePageSchema.parse(withGroups)).toEqual(withGroups);
    expect(RuntimeTracePageSchema.safeParse({ ...page, approvals: [{ ...approval, summary: "Run shell command?" }] }).success).toBe(false);
    expect(RuntimeTracePageSchema.safeParse({ ...page, approvals: [{ ...approval, decision: "maybe" }] }).success).toBe(false);
    expect(RuntimeTraceQuerySchema.parse({ include: "artifacts,turn,approvals" }).include).toEqual(["artifacts", "turn", "approvals"]);
    for (const include of ["reasoning", "turn,turn", "turn,"]) expect(RuntimeTraceQuerySchema.safeParse({ include }).success).toBe(false);
  });
  it("keeps generated Python trace timing nullable and in Unix milliseconds", () => {
    const script = `import json
import sys
from pydantic import ValidationError
from contracts.runtime_trace_page import RuntimeTracePage
page = json.loads(sys.stdin.buffer.read())
RuntimeTracePage.model_validate_json(json.dumps(page), strict=True)
for bad in [{**page, 'items': [{**page['items'][1], 'created_at': 'invalid'}]},
            {**page, 'items': [{**page['items'][1], 'started_at': -1}]},
            {**page, 'items': [{**page['items'][1], 'input': 'raw string'}]}]:
    try:
        RuntimeTracePage.model_validate_json(json.dumps(bad), strict=True)
    except ValidationError:
        continue
    raise AssertionError(f'accepted invalid trace timing: {bad}')
`;
    expect(execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script], {
      env: { ...process.env, PYTHONPATH: join(dirname(fileURLToPath(import.meta.url)), "..", "generated", "python"),
        PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8", input: JSON.stringify(page),
    })).toBe("");
  });
});

describe("Runtime-owned event/history contract slice", () => {
  it("preserves public names, discriminates required payloads and excludes native fields", () => {
    for (const value of goodEvents) expect(RuntimeAgentEventSchema.parse(value)).toEqual(value);
    for (const value of badEvents) expect(RuntimeAgentEventSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });

  it("answers a question batch with one array per question, or rejects all of it", () => {
    for (const value of [{ reply: "answer", answers: [["PDF"], []] }, { reply: "reject" }]) {
      expect(RuntimeQuestionReplyRequestSchema.parse(value)).toEqual(value);
    }
    for (const value of [{ reply: "answer" }, { reply: "answer", answers: ["PDF"] }, { reply: "reject", answers: [] }, { reply: "skip" }]) {
      expect(RuntimeQuestionReplyRequestSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it("keeps ordered text/tool history and Adapter-sized, latest-to-older pages", () => {
    for (const value of goodQueries) expect(RuntimeHistoryQuerySchema.parse(value)).toEqual({ ...value, limit: Number(value.limit ?? 20) });
    for (const value of badQueries) expect(RuntimeHistoryQuerySchema.safeParse(value).success).toBe(false);
    for (const value of goodPages) expect(RuntimeHistoryPageSchema.parse(value)).toEqual(value);
    for (const value of badPages) expect(RuntimeHistoryPageSchema.safeParse(value).success).toBe(false);
  });

  it("exposes the final root OpenCode model and the turn's tokens on Turn, including unknown values", () => {
    for (const value of goodTurns) expect(RuntimeTurnSchema.parse(value)).toEqual(value);
    for (const value of badTurns) expect(RuntimeTurnSchema.safeParse(value).success).toBe(false);
  });

  it("registers a distinct 410 Problem without changing upstream failure semantics", () => {
    expect(RUNTIME_PROBLEMS).toMatchObject({ history_cursor_unavailable: { status: 410 }, upstream_failed: { status: 502 }, replay_unavailable: { status: 410 } });
    for (const value of goodProblems) {
      expect(RuntimeProblemSchema.parse(value)).toEqual(value);
      expect(RuntimeHistoryCursorProblemSchema.parse(value)).toEqual(value);
    }
    for (const value of badProblems) expect(RuntimeHistoryCursorProblemSchema.safeParse(value).success).toBe(false);
  });

  it("accepts only workspace-relative attachment paths and at most turns.attachments_max of them", () => {
    for (const value of goodAttachments) expect(RuntimeAttachmentSchema.parse(value)).toEqual(value);
    for (const value of badAttachments) expect(RuntimeAttachmentSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    for (const value of goodTurnRequests) expect(RuntimeTurnCreateRequestSchema.parse(value)).toEqual(value);
    for (const value of badTurnRequests) expect(RuntimeTurnCreateRequestSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    // The cross-field rule is not expressible in the generated JSON Schema, so only the TypeScript schema enforces it.
    for (const text of ["", "  \n"]) {
      for (const attachments of [undefined, []]) {
        expect(RuntimeTurnCreateRequestSchema.safeParse({ input: [{ type: "text", text }], attachments, model: "auto" }).success, JSON.stringify({ text, attachments })).toBe(false);
      }
    }
    expect(DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "turns.attachments_max")?.value).toBe(tenAttachments.length);
    expect(RUNTIME_PROBLEMS).toMatchObject({ attachment_not_found: { status: 422 }, attachment_invalid: { status: 422 }, attachment_too_large: { status: 413 } });
  });

  it("validates request fixtures in Python and round-trips valid turn requests as wire JSON", () => {
    const script = `import json
import sys
from pydantic import ValidationError
from contracts.runtime_agent_event import RuntimeAgentEvent
from contracts.runtime_history_query import RuntimeHistoryQuery
from contracts.runtime_history_page import RuntimeHistoryPage
from contracts.runtime_history_cursor_problem import RuntimeHistoryCursorProblem
from contracts.runtime_attachment import RuntimeAttachment
from contracts.runtime_turn_create_request import RuntimeTurnCreateRequest
from contracts.runtime_turn import RuntimeTurn
from contracts.runtime_agent_reload_problem import RuntimeAgentReloadProblem
from contracts.runtime_thread_update_request import RuntimeThreadUpdateRequest
fixtures = json.loads(sys.stdin.buffer.read())
for model, name in [
    (RuntimeAgentEvent, 'events'),
    (RuntimeHistoryQuery, 'queries'),
    (RuntimeHistoryPage, 'pages'),
    (RuntimeHistoryCursorProblem, 'problems'),
    (RuntimeAttachment, 'attachments'),
    (RuntimeTurnCreateRequest, 'turn_requests'),
    (RuntimeTurn, 'turns'),
    (RuntimeAgentReloadProblem, 'reload_problems'),
    (RuntimeThreadUpdateRequest, 'thread_updates'),
]:
    for value in fixtures[name]:
        parsed = model.model_validate_json(json.dumps(value), strict=True)
        if model is RuntimeTurnCreateRequest:
            encoded = parsed.model_dump_json()
            assert json.loads(encoded) == value, f'Python turn JSON changed the request: {encoded}'
            assert parsed.model_dump(mode='json') == value, 'Python JSON-mode dump changed the turn request'
            model.model_validate_json(encoded, strict=True)
    for value in fixtures['bad_' + name]:
        try:
            model.model_validate_json(json.dumps(value), strict=True)
        except ValidationError:
            continue
        raise AssertionError(f'{model.__name__} accepted invalid fixture: {value}')
`;
    expect(execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script], {
      env: { ...process.env, PYTHONPATH: join(dirname(fileURLToPath(import.meta.url)), "..", "generated", "python"),
        PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8",
      input: JSON.stringify({ events: goodEvents, bad_events: badEvents,
        queries: goodQueries.map((query) => RuntimeHistoryQuerySchema.parse(query)), bad_queries: badQueries,
        pages: goodPages, bad_pages: badPages, problems: goodProblems, bad_problems: badProblems,
        attachments: goodAttachments, bad_attachments: badAttachments,
        turn_requests: goodTurnRequests, bad_turn_requests: badTurnRequests, turns: goodTurns, bad_turns: badTurns,
        reload_problems: reloadProblems, bad_reload_problems: badReloadProblems,
        thread_updates: goodThreadUpdates, bad_thread_updates: badThreadUpdates }),
    })).toBe("");
  });
});

describe("Runtime readiness", () => {
  const stage = (stage: string, outcome: string, extra: Record<string, unknown> = {}) =>
    ({ stage, elapsed_ms: 10, budget_ms: 1000, outcome, ...extra });

  it("is ready exactly when every stage finished ok or slow", () => {
    expect(RuntimeReadinessSchema.safeParse({ ready: true, boot_id: agent,
      stages: [stage("lrm", "ok"), stage("model_settings", "slow"), stage("agent", "ok")] }).success).toBe(true);
    expect(RuntimeReadinessSchema.safeParse({ ready: false, boot_id: agent,
      stages: [stage("lrm", "ok"), stage("agent", "pending")] }).success).toBe(true);
    expect(RuntimeReadinessSchema.safeParse({ ready: true, boot_id: agent,
      stages: [stage("lrm", "overdue")] }).success).toBe(false);
    expect(RuntimeReadinessSchema.safeParse({ ready: false, boot_id: agent, stages: [stage("agent", "ok")] }).success).toBe(false);
    expect(RuntimeReadinessSchema.safeParse({ ready: true, boot_id: "boot", stages: [stage("agent", "ok")] }).success).toBe(false);
  });

  it("names a known reason only on failed stages and rejects unknown stages", () => {
    expect(RuntimeReadinessSchema.safeParse({ ready: false, boot_id: agent,
      stages: [stage("lrm", "failed", { reason: "lrm_timeout" })] }).success).toBe(true);
    // Adapter-internal codes such as process_exited are not public reasons.
    for (const bad of [stage("lrm", "failed"), stage("agent", "failed", { reason: "process_exited" }),
      stage("lrm", "ok", { reason: "lrm_timeout" }), stage("router", "ok"), { ...stage("agent", "ok"), budget_ms: 0 }]) {
      expect(RuntimeReadinessSchema.safeParse({ ready: false, boot_id: agent, stages: [bad] }).success).toBe(false);
    }
  });
});
