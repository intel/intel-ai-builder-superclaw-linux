// SPDX-License-Identifier: Apache-2.0
import { RuntimeStore, type Approval, type ApprovalDecision, type Thread, type Turn } from "./store";
import { RuntimeEvents } from "./events";
import { TurnEventMapper } from "./adapter-events";
import { ToolHeartbeats } from "./tool-heartbeats";
import { LocalQueueWatch, TurnQueueWaits } from "./local-queue";
import type { LrmLocalQueue, QuestionReply, RuntimeHistoryGroup, RuntimeHistoryItem, RuntimeHistoryTurnArtifacts, RuntimeQuestion, RuntimeQuestionReplyRequest, RuntimeTraceItem, RuntimeTurnCreateRequest, RuntimeTurnTokens } from "@superclaw/contracts";
import type { AdapterEvent, AdapterFailure, AgentAdapter, AgentRef, ChildOutcome, ApprovalRef, HistoryCursor, HistoryMessage, MessageModel, MessageRef, ThreadHandle, TraceMessage, TurnTokens } from "../adapter/types";
import { AdapterError, safeFailure, type AdapterErrorCode } from "../adapter/errors";
import { errorFields, logger } from "../log";
import { AdmissionError, ReloadAdmissionError, type AdmissionGate } from "./admission";
import { MEMORY_WORKSPACE_ID, MemorySnapshotError } from "./memory-store";
import { publicErrorCode, publicModel, publicTokens, publicTurn, publicTurnTokens } from "./public";
import type { InputTimeIssue } from "./schedule-time";
import { QuestionError, RuntimeQuestions } from "./questions";
import { FileError, type WorkspaceFiles } from "./files";
import { limitValue } from "./limits";
import { checkCitations, mediaTypeOf } from "./references";
import { RuntimeExternalArtifactDeclarationSchema, RuntimeSourceSchema, RuntimeWorkspaceArtifactSchema, type RuntimeSource,
  type RuntimeTurnResult } from "@superclaw/contracts";

export { publicModel, publicTurn };

const log = logger("runtime");
/**
 * `files` checks the artifacts tools report; without it no artifact is recorded.
 * `localQueue` reads the LRM local queue while turns run; without it no `model.queue` event is published.
 */
type ExecutionOptions = { approvalTimeoutMs?: number; questionTimeoutMs?: number; timeoutGraceMs?: number; now?: () => number; admission?: AdmissionGate;
  files?: WorkspaceFiles; localQueue?: { read: () => Promise<LrmLocalQueue>; intervalMs?: number } };
/** How the turn of a scheduled run with a time limit is executed; `abandoned` is called if the Adapter did not return in time. */
type TimedOptions = { timeoutMs?: number; abandoned?: () => void; reasoningEffort?: RuntimeTurnCreateRequest["reasoning_effort"] };

export class ApprovalError extends Error {
  constructor(readonly code: "not_found" | "approval_closed" | "approval_busy" | "upstream_failed", message: string) { super(message); }
}

export class HistoryError extends Error {
  constructor(readonly code: "not_found" | "history_cursor_unavailable" | "trace_unavailable", message: string) { super(message); }
}

/** Argument names of one tool call as the audit record reports them; values never leave the call. */
type AuditArgNames = { names: string; dropped: number };
// A name the model invents is still model output: only identifier-shaped names are logged, and only a bounded number.
const AUDIT_ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const AUDIT_ARG_NAMES_MAX = 32;
function auditArgNames(input: Readonly<Record<string, unknown>> | null): AuditArgNames {
  const keys = Object.keys(input ?? {});
  const kept = keys.filter((key) => AUDIT_ARG_NAME.test(key)).slice(0, AUDIT_ARG_NAMES_MAX);
  return { names: kept.join(","), dropped: keys.length - kept.length };
}
const TIMEOUT_MESSAGE = "The scheduled run exceeded its time limit and was cancelled.";
function invalidScheduleTimeMessage(input: string, issue?: InputTimeIssue): string {
  const minimum = issue?.minimumMinutes;
  const reasons: Record<InputTimeIssue["reason"], readonly [string, string]> = {
    positive_minutes: ["延迟须为大于 0 的整数分钟。", "The delay must be a positive whole number of minutes."],
    horizon: ["时间或间隔须在 366 天以内。", "The time or interval must be within 366 days."],
    interval: [`重复间隔须至少为 ${minimum} 分钟。`, `The repeat interval must be at least ${minimum} minutes.`],
    frequency: [`计划的触发间隔须至少为 ${minimum} 分钟。`, `The schedule must not fire more often than every ${minimum} minutes.`],
  };
  const reason = issue ? reasons[issue.reason] : ["请重新提供提醒时间。", "Provide a new reminder time."];
  return /\p{Script=Han}/u.test(input)
    ? `本次提交的提醒时间未通过校验。${reason[0]}未自动改用其他时间，请在新消息中提供时间。本轮此前已完成的操作（如有）仍然有效；重新创建前请先查看提醒列表。`
    : `The submitted reminder time did not pass validation. ${reason[1]} No replacement time was applied; provide a time in a new message. Earlier completed operations in this turn, if any, remain effective; check the reminder list before creating again.`;
}
const MEMORY_UNAVAILABLE_MESSAGE = "Short-term memory could not be read, so the turn did not reach the agent. Submit it again; if it keeps failing, switch short-term memory off to continue without it.";
/** How long a timed-out turn waits for the Adapter to end the cancelled work before the Runtime ends the turn itself. */
const TIMEOUT_GRACE_MS = 30_000;

const PENDING_DELETION_CODES: ReadonlySet<AdapterErrorCode> = new Set(["deletion_unconfirmed", "deleting", "not_ready",
  "transport_failed", "request_timeout"]);
export function deletionPending(error: unknown): error is AdapterError {
  return error instanceof AdapterError && PENDING_DELETION_CODES.has(error.code);
}

const HISTORY_ANCHOR_SKIP_MAX = 1000;
const ARTIFACTS_PER_TURN = limitValue("artifacts.per_turn");
const EXTERNAL_ARTIFACTS_PER_TURN = limitValue("external_artifacts.per_turn");
const CITATIONS_PER_PART = limitValue("citations.per_text_part");
const ArtifactCandidateSchema = RuntimeWorkspaceArtifactSchema.omit({ artifact_id: true, kind: true });

/** Runtime owns registration and outcomes; Adapter owns native sessions and cancellation. */
export class RuntimeExecution {
  readonly events: RuntimeEvents;
  private readonly inFlight = new Map<string, { threadId: string; model: RuntimeTurnCreateRequest["model"]; controller: AbortController;
    cancelRequested: boolean; timedOut: boolean; scheduleTimeInvalid: boolean; scheduleTimeMessage: string }>();
  private readonly preparing = new Map<string, Promise<ThreadHandle>>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly submitted = new Set<string>();
  /** Schedule threads whose context trim failed at their last turn, so a repeated failure is not logged as new. */
  private readonly trimFailing = new Set<string>();
  private reloading = false;
  private readonly approvals = new Map<string, { turnId: string; ref: ApprovalRef;
    timer?: { handle: ReturnType<typeof setTimeout>; retry: boolean } }>();
  private readonly replying = new Set<string>();
  private readonly approvalTimeoutMs: number;
  private readonly questions: RuntimeQuestions;
  private readonly timeoutGraceMs: number;
  private readonly now: () => number;
  private readonly admission?: AdmissionGate;
  private readonly files?: WorkspaceFiles;
  private readonly localQueue?: LocalQueueWatch;
  /** Queue waits of the running turns, by turn ID. */
  private readonly queueWaits = new Map<string, TurnQueueWaits>();

  constructor(private readonly store: RuntimeStore, private readonly adapter: AgentAdapter, private readonly bootId: string,
    options: ExecutionOptions = {}) {
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
    this.timeoutGraceMs = options.timeoutGraceMs ?? TIMEOUT_GRACE_MS;
    this.now = options.now ?? Date.now;
    this.admission = options.admission;
    this.files = options.files;
    this.events = new RuntimeEvents((id) => this.store.getTurn(id) !== null, (id, event) => this.queueWaits.get(id)?.touched(event));
    if (options.localQueue) {
      this.localQueue = new LocalQueueWatch({ ...options.localQueue, owners: (calls) => this.adapter.queueOwners(calls),
        turnOf: (handle) => {
          const threadId = this.store.threadIdByHandle(handle);
          // A thread runs at most one turn at a time.
          return threadId === null ? undefined : [...this.queueWaits.values()].find((waits) => waits.threadId === threadId);
        } });
    }
    this.questions = new RuntimeQuestions({ adapter, events: this.events, now: this.now, timeoutMs: options.questionTimeoutMs,
      running: (id) => this.store.getTurn(id)?.status === "running",
      cancelTurn: (id) => { void this.cancelTurn(id); } });
  }

  /**
   * A title the caller set stays. Otherwise take the agent-generated one, which can appear after the
   * first turn ends, so it is read on demand. Failure leaves the title null. After asynchronous
   * lookups, reread all threads together and omit those pending deletion.
   */
  async withTitles(threads: Thread[]): Promise<Thread[]> {
    const untitled = threads.filter((thread) => thread.title === null && thread.handle !== null);
    if (!untitled.length) return threads;
    await Promise.all(untitled.map(async (thread) => {
      let title: string | null;
      try {
        title = await this.adapter.threadTitle(thread.handle as ThreadHandle);
      } catch (error) {
        log.warn("thread.title_unavailable", { thread_id: thread.id, ...errorFields(error) });
        return;
      }
      if (title !== null) this.store.setTitleIfUnset(thread.id, title);
    }));
    return threads.map((thread) => this.store.getThread(thread.id)).filter((thread) => thread !== null);
  }

  /** Re-validates an external file reference and records it once per call; a failure drops it and never affects the turn. */
  private recordExternalArtifact(turn: Turn, event: Extract<AdapterEvent, { type: "artifact.external.produced" }>, agentRef: string): void {
    const rejected = (reason: string) => log.debug("artifact.external.rejected", { turn_id: turn.id, reason });
    const candidate = RuntimeExternalArtifactDeclarationSchema.safeParse({
      source: event.source, external_file_id: event.externalFileId, name: event.name, media_type: event.mediaType,
    });
    if (!candidate.success) return rejected("metadata_invalid");
    try {
      if (this.store.references.externalArtifactCount(turn.id) >= EXTERNAL_ARTIFACTS_PER_TURN) {
        // A replay of a reference this call registered is not a new one.
        if (this.store.references.externalArtifactRecorded(turn.id, event.callRef, candidate.data.source, candidate.data.external_file_id)) return;
        rejected("limit");
        this.markArtifactsTruncated(turn.id, event.callRef, agentRef);
        return;
      }
      const artifact = this.store.references.recordExternalArtifact(turn.id, turn.threadId, event.callRef, candidate.data);
      if (artifact) this.events.publish(turn.id, { type: "artifact.available", agent_ref: agentRef,
        tool_call_id: this.store.publicRef(turn.id, "call", event.callRef), ...artifact });
    } catch (error) {
      log.warn("artifact.external.record_failed", { turn_id: turn.id, ...errorFields(error) });
    }
  }

  /** Marks a call's artifact list as incomplete and tells subscribers once per call. */
  private markArtifactsTruncated(turnId: string, callRef: string, agentRef: string): void {
    if (this.store.references.recordArtifactTruncation(turnId, callRef)) {
      this.events.publish(turnId, { type: "artifact.truncated", agent_ref: agentRef,
        tool_call_id: this.store.publicRef(turnId, "call", callRef) });
    }
  }

  /**
   * A turn's artifact list as history and the result return it. A workspace record the root reply cites is marked
   * `cited`; a turn that failed with an invalid schedule time marks none, since history shows a clarification instead
   * of its reply.
   */
  turnArtifacts(turnId: string): Required<Pick<RuntimeTurnResult, "artifacts">> & Pick<RuntimeTurnResult, "artifacts_truncated"> {
    const cited = this.store.getTurn(turnId)?.errorCode === "schedule_time_invalid" ? new Set<string>()
      : this.store.references.citedArtifacts(turnId);
    const artifacts = this.store.references.turnArtifacts(turnId).map(({ artifact, callRef }) => ({ ...artifact,
      tool_call_id: this.store.publicRef(turnId, "call", callRef),
      ...(artifact.kind === "workspace" && cited.has(artifact.artifact_id) ? { cited: true as const } : {}) }));
    return { artifacts, ...(this.store.references.artifactsTruncated(turnId) ? { artifacts_truncated: true as const } : {}) };
  }

  /** Checks a file a tool reported writing and publishes it as an artifact; a failure drops it and never affects the turn. */
  private async recordArtifact(turn: Turn, event: Extract<AdapterEvent, { type: "artifact.produced" }>, agentRef: string): Promise<void> {
    if (!this.files) return;
    const rejected = (reason: string, extra: Record<string, unknown> = {}) =>
      log.debug("artifact.rejected", { turn_id: turn.id, reason, ...extra });
    if (!RuntimeWorkspaceArtifactSchema.shape.path.safeParse(event.path).success) return rejected("path_invalid");
    let info: Awaited<ReturnType<WorkspaceFiles["metadata"]>>;
    try { info = await this.files.metadata(event.path); }
    catch (error) {
      if (error instanceof FileError) return rejected(error.code === "not_directory" ? "not_found" : error.code);
      return rejected("unreadable", errorFields(error));
    }
    if (info.type !== "file") return rejected("not_regular_file");
    const name = event.path.split("/").at(-1)!; // A checked workspace path has at least one segment.
    const candidate = ArtifactCandidateSchema.safeParse({ path: event.path, name, media_type: mediaTypeOf(name), size: info.size, updated_at: info.modified_at });
    if (!candidate.success) return rejected("metadata_invalid");
    let recorded: ReturnType<RuntimeStore["references"]["recordArtifact"]>;
    try {
      if (this.store.references.artifactEvents(turn.id) >= ARTIFACTS_PER_TURN) {
        rejected("limit");
        this.markArtifactsTruncated(turn.id, event.callRef, agentRef);
        return;
      }
      recorded = this.store.references.recordArtifact(turn.id, turn.threadId, event.callRef,
        { path: candidate.data.path, name: candidate.data.name, mediaType: candidate.data.media_type, size: candidate.data.size, updatedAt: candidate.data.updated_at });
    } catch (error) { log.warn("artifact.record_failed", { turn_id: turn.id, ...errorFields(error) }); return; }
    const { artifact } = recorded;
    log.debug("artifact.recorded", { turn_id: turn.id, artifact_id: artifact.artifact_id, kind: recorded.event, media_type: artifact.media_type });
    this.events.publish(turn.id, { type: recorded.event === "available" ? "artifact.available" : "artifact.updated", agent_ref: agentRef,
      tool_call_id: this.store.publicRef(turn.id, "call", event.callRef), ...artifact });
  }

  /** Checks one text part's citations and publishes those that hold; a failure drops them and never affects the turn. */
  private async recordCitations(turnId: string, event: Extract<AdapterEvent, { type: "assistant.text.citations" }>, text: string,
    agentRef: string): Promise<void> {
    try {
      const { accepted, dropped } = checkCitations(text, event.citations, (path) => this.store.references.turnArtifact(turnId, path), CITATIONS_PER_PART);
      // A file the reply names is linked only if it is a regular workspace file now, by the file API's rules.
      const existing = await Promise.all(accepted.map(async (citation) => citation.target.kind !== "file" ||
        (await this.files?.metadata(citation.target.path).then((info) => info.type === "file", () => false) ?? false)));
      const kept = accepted.filter((_, index) => existing[index]);
      if (kept.length < accepted.length) dropped.set("file_unavailable", accepted.length - kept.length);
      for (const [reason, count] of dropped) log.debug("citation.dropped", { turn_id: turnId, reason, count });
      if (!kept.length) return;
      const partId = this.store.publicRef(turnId, "part", event.partRef);
      const messageId = this.store.publicRef(turnId, "message", event.messageRef);
      const recorded = this.store.references.recordCitations(turnId, partId, kept);
      log.debug("citations.recorded", { turn_id: turnId, count: recorded.length });
      for (const citation of recorded) {
        this.events.publish(turnId, { type: "citation.added", agent_ref: agentRef, message_id: messageId, part_id: partId, ...citation });
      }
    } catch (error) { log.warn("citations.record_failed", { turn_id: turnId, ...errorFields(error) }); }
  }

  private recordSources(turnId: string, event: Extract<AdapterEvent, { type: "assistant.sources" }>, agentRef: string): void {
    try {
      const sources = new Map<string, RuntimeSource>();
      let dropped = 0;
      for (const value of event.sources) {
        const parsed = RuntimeSourceSchema.safeParse(value);
        if (!parsed.success) { dropped++; continue; }
        if (sources.has(parsed.data.url)) continue;
        if (sources.size === limitValue("sources.per_reply")) { dropped++; continue; }
        sources.set(parsed.data.url, parsed.data);
      }
      if (dropped) log.debug("sources.dropped", { turn_id: turnId, count: dropped });
      const messageId = this.store.publicRef(turnId, "message", event.messageRef);
      const snapshot = [...sources.values()];
      this.store.references.recordSources(turnId, messageId, snapshot);
      this.events.publish(turnId, { type: "sources.updated", agent_ref: agentRef, message_id: messageId, sources: snapshot });
      log.debug("sources.recorded", { turn_id: turnId, count: snapshot.length });
    } catch (error) { log.warn("sources.record_failed", { turn_id: turnId, ...errorFields(error) }); }
  }

  async history(threadId: string, cursor?: string, limit = 20, include: ReadonlySet<RuntimeHistoryGroup> = new Set()):
    Promise<{ items: RuntimeHistoryItem[]; nextCursor: string | null; turnArtifacts?: RuntimeHistoryTurnArtifacts[] }> {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new HistoryError("not_found", "Thread not found");
    const bookmark = cursor ? this.store.historyBookmark(threadId, cursor) : undefined;
    if (cursor && !bookmark) {
      throw new HistoryError("history_cursor_unavailable", "History cursor is unavailable; reload history without a cursor");
    }
    const withTurnArtifacts = (items: RuntimeHistoryItem[], nextCursor: string | null) => ({ items, nextCursor,
      // Each turn's list belongs to the turn, read once the page's items are known, in order of first appearance.
      ...(include.has("artifacts") ? { turnArtifacts: [...new Set(items.flatMap((item) => item.turn_id ? [item.turn_id] : []))]
        .map((turnId) => ({ turn_id: turnId, ...this.turnArtifacts(turnId) })) } : {}) });
    if (thread.handle === null) return withTurnArtifacts([], null);
    const items: RuntimeHistoryItem[] = [];
    let nativeCursor = bookmark?.nativeCursor ?? null;
    let offset = bookmark?.offset ?? 0;
    let anchorRef = bookmark?.anchorRef ?? null;
    let skipped = 0;
    let nextCursor: string | null = null;
    // One native message at a time: an assistant message can contain more items than the requested limit.
    while (items.length < limit) {
      const currentCursor = nativeCursor;
      let page;
      try {
        page = await this.adapter.history(thread.handle as ThreadHandle,
          { ...(currentCursor ? { cursor: currentCursor as HistoryCursor } : {}), limit: 1 });
      } catch (error) {
        if (!this.store.getThread(threadId)) throw new HistoryError("not_found", "Thread not found");
        throw error;
      }
      if (!this.store.getThread(threadId)) throw new HistoryError("not_found", "Thread not found");
      const message: HistoryMessage | undefined = page.items[0];
      if (anchorRef !== null && message?.ref !== anchorRef) {
        // Messages added since a mid-message cursor was issued come before its anchor; skip them.
        // shortcut: one Adapter read per skipped message, read larger native pages if active threads outgrow this.
        if (!page.nextCursor || ++skipped > HISTORY_ANCHOR_SKIP_MAX) {
          throw new HistoryError("history_cursor_unavailable", "History cursor is unavailable; reload history without a cursor");
        }
        nativeCursor = page.nextCursor;
        continue;
      }
      anchorRef = null;
      if (!message) break;
      const turnId = this.store.historyTurn(threadId, message.ref);
      if (turnId && message.role === "user" && this.store.historyInputRef(threadId, turnId) !== message.ref) {
        if (!page.nextCursor) break;
        nativeCursor = page.nextCursor;
        offset = 0;
        continue;
      }
      const owner = turnId ? this.store.getTurn(turnId) : null;
      const invalidTime = owner?.errorCode === "schedule_time_invalid";
      const messageId = turnId ? message.role === "user" ? this.store.rootMessageId(turnId)
        : this.store.publicRef(turnId, "message", message.ref) : this.store.historyRef(threadId, message.ref);
      const createdAt = new Date(message.createdAt).toISOString();
      const attached = message.content.flatMap((part) => part.type === "attachments" ? part.paths : []);
      const visibleItems: RuntimeHistoryItem[] = [];
      const identity = (index: number, callRef?: string) => ({
        id: callRef && turnId ? this.store.publicRef(turnId, "call", callRef) : index === 0 ? messageId
          : this.store.historyRef(threadId, `${message.ref}:${index}`),
        message_id: messageId, turn_id: turnId, created_at: createdAt,
      });
      // One item joins consecutive text parts; each part's citations move by the length joined before it.
      const citationsOf = (text: string, parts: readonly { ref?: string; offset: number }[]) => parts.flatMap(({ ref, offset }) =>
        !turnId || !ref ? [] : this.store.references.partCitations(turnId, this.store.publicRef(turnId, "part", ref))
          .map((citation) => ({ ...citation, start: citation.start + offset, end: citation.end + offset }))
          .filter((citation) => text.slice(citation.start, citation.end) === citation.text));
      const textItem = (text: string, parts: readonly { ref?: string; offset: number }[]): RuntimeHistoryItem => message.role === "user" && attached.length
        ? { role: "user", text, attachments: attached.map((path) => ({ path })), ...identity(visibleItems.length) }
        : message.role === "assistant"
          ? { role: "assistant", text, model: publicModel(message.model), ...identity(visibleItems.length),
            ...(include.has("citations") ? { citations: citationsOf(text, parts) } : {}),
            ...(include.has("sources") ? { sources: turnId ? this.store.references.messageSources(turnId, messageId) : [] } : {}) }
          : { role: "user", text, ...identity(visibleItems.length) };
      const visible = message.content.filter((part) => part.type !== "attachments");
      let text = "";
      let parts: { ref?: string; offset: number }[] = [];
      let hasText = false;
      for (const part of visible) {
        if (part.type === "text") { parts.push({ ref: part.partRef, offset: text.length }); text += part.text; hasText = true; continue; }
        if (part.type !== "tool") continue;
        if (hasText && !(invalidTime && message.role === "assistant")) visibleItems.push(textItem(text, parts));
        text = "";
        parts = [];
        hasText = false;
        visibleItems.push({ role: "tool", tool: part.tool, status: part.status, output: part.output,
          ...(part.a2ui ? { a2ui: part.a2ui } : {}),
          ...(part.imageAssets ? { image_assets: part.imageAssets } : {}),
          tool_call_id: turnId ? this.store.publicRef(turnId, "call", part.callRef) : null,
          ...identity(visibleItems.length, part.callRef) });
      }
      if ((hasText || visible.length === 0) && !(invalidTime && message.role === "assistant")) visibleItems.push(textItem(text, parts));
      if (invalidTime && owner && message.role === "user") {
        const noticeId = this.store.historyRef(threadId, `schedule-time-notice:${owner.id}`);
        visibleItems.push({ role: "assistant", id: noticeId, message_id: noticeId, turn_id: owner.id,
          created_at: createdAt, text: owner.error ?? invalidScheduleTimeMessage(owner.input), model: null,
          ...(include.has("citations") ? { citations: [] } : {}), ...(include.has("sources") ? { sources: [] } : {}) });
      }
      const end = offset > 0 ? offset : visibleItems.length;
      const start = Math.max(0, end - (limit - items.length));
      items.unshift(...visibleItems.slice(start, end));
      if (items.length === limit && (start > 0 || page.nextCursor)) {
        nextCursor = items[0]!.id;
        this.store.saveHistoryBookmark(threadId, nextCursor, start > 0 ? currentCursor : page.nextCursor, start,
          start > 0 ? message.ref : null);
        break;
      }
      if (!page.nextCursor) break;
      nativeCursor = page.nextCursor;
      offset = 0;
    }
    return withTurnArtifacts(items, nextCursor);
  }

  async trace(turnId: string, delegationId: string | null, limit: number, cursor?: string): Promise<{ items: RuntimeTraceItem[]; nextCursor: string | null } | null> {
    const turn = this.store.getTurn(turnId);
    if (!turn) return null;
    if (this.store.turnTrimmed(turnId)) {
      throw new HistoryError("trace_unavailable", "The turn's trace was removed from the agent's context; its result is still readable");
    }
    const page = this.store.trace(turnId, delegationId, limit, cursor);
    if (!page) return null;
    const thread = this.store.getThread(turn.threadId);
    if (!thread) return null;
    const messages = new Map<string, TraceMessage>();
    const items: RuntimeTraceItem[] = [];
    // A denial by timeout is stored as `deny` too, with status `expired`.
    const denied = new Set(page.rows.some((row) => row.call_ref !== null)
      ? this.store.turnApprovals(turnId).flatMap((approval) => approval.decision === "deny" && approval.toolCallId ? [approval.toolCallId] : [])
      : []);
    const callError = (failure: AdapterFailure | null) => failure && { code: publicErrorCode(failure.code), message: failure.message };
    for (const row of page.rows) {
      if (row.agent_ref === null && row.native_ref === "runtime-input-part" && !delegationId) {
        items.push({ role: "user", message_id: row.message_id, text: turn.input.trim() ? turn.input : "",
          created_at: new Date(row.created_at).toISOString(), started_at: null, finished_at: null });
        continue;
      }
      if (!thread.handle || !row.agent_ref) throw new Error("Trace message has no native owner");
      let native = messages.get(row.message_ref);
      if (!native) {
        native = await this.adapter.traceMessage(thread.handle as ThreadHandle, row.agent_ref as AgentRef, row.message_ref as MessageRef);
        messages.set(row.message_ref, native);
      }
      if (native.role !== row.role) throw new Error("Trace message role changed");
      const part = native.parts.find((value) => value.ref === row.native_ref);
      const content = part?.content;
      if (!part || !content || content.type !== row.kind) throw new Error("Trace part is unavailable");
      const timing = { created_at: new Date(native.createdAt).toISOString(),
        started_at: part.startedAt === null ? null : new Date(part.startedAt).toISOString(),
        finished_at: part.finishedAt === null ? null : new Date(part.finishedAt).toISOString() };
      const call = { model: publicModel(native.model), tokens: native.tokens && publicTokens(native.tokens), finish_reason: native.finishReason,
        call_error: callError(native.callError), reasoning_effort: native.reasoningEffort, first_output_ms: native.firstOutputMs };
      if (content.type === "text") items.push(row.role === "user" ? { role: "user", message_id: row.message_id, text: content.text, ...timing }
        : { role: "assistant", message_id: row.message_id, text: content.text, ...timing, ...call });
      else if (!row.call_ref) throw new Error("Trace tool has no call reference");
      else {
        const toolCallId = this.store.publicRef(turnId, "call", row.call_ref);
        const errorKind = content.status !== "error" ? null : denied.has(toolCallId) ? "denied" : content.errorKind ?? "failed";
        if (row.delegation_id && row.child_ref) {
          if (content.tool !== "task") throw new Error("Trace delegation tool changed");
          const child = await this.childStatus(turn, thread.handle as ThreadHandle, row.delegation_id, row.child_ref, content.status);
          items.push({ role: "delegation", message_id: row.message_id, tool_call_id: toolCallId,
            delegation_id: row.delegation_id, child_ref: row.child_ref, status: content.status, input: content.input,
            summary: content.status === "ok" || content.status === "error" ? content.output : null, error_kind: errorKind,
            child_status: child.status, child_error: callError(child.error), child_tokens: child.tokens, ...timing, ...call });
        } else items.push({ role: "tool", message_id: row.message_id, tool_call_id: toolCallId,
          ...(content.a2ui ? { a2ui: content.a2ui } : {}),
          ...(content.imageAssets ? { image_assets: content.imageAssets } : {}),
          tool: content.tool, status: content.status, output: content.output, output_truncated: content.outputTruncated,
          input: content.input, error_kind: errorKind, ...timing, ...call });
      }
    }
    if (!this.store.getTurn(turnId)) throw new HistoryError("not_found", "Turn not found");
    return { items, nextCursor: page.nextCursor };
  }

  /** The child's own state over one delegation's span of its messages, read from the agent on each trace read. */
  private async childStatus(turn: Turn, handle: ThreadHandle, delegationId: string, childRef: string, callStatus: string): Promise<{
    status: "unknown" | "running" | "completed" | "failed" | "cancelled"; error: AdapterFailure | null; tokens: RuntimeTurnTokens | null }> {
    const starts = this.store.delegationStarts(turn.id, delegationId);
    if (!starts) throw new Error(`Trace delegation ${delegationId} of child ${childRef} is unavailable`);
    let outcome: ChildOutcome = { outcome: "unfinished", error: null, tokens: null };
    if (starts.start !== null) {
      try {
        outcome = await this.adapter.childOutcome(handle, starts.child as AgentRef, starts.start as MessageRef,
          starts.others as MessageRef[], limitValue("trace.child_messages_read"));
      } catch (error) {
        if (!(error instanceof AdapterError && error.code === "not_found")) throw error;
        log.info("trace.child_unavailable", { turn_id: turn.id, delegation_id: delegationId });
        return { status: "unknown", error: null, tokens: null };
      }
    }
    const tokens = publicTurnTokens(outcome.tokens);
    if (outcome.outcome === "completed" || outcome.outcome === "failed" || outcome.outcome === "cancelled") {
      return { status: outcome.outcome, error: outcome.error, tokens };
    }
    const live = (turn.status === "accepted" || turn.status === "running") && (callStatus === "pending" || callStatus === "running");
    return { status: live ? "running" : "unknown", error: null, tokens };
  }

  /** `model` is held in memory only: an accepted turn is never re-executed after a restart. */
  submit(text: string, threadId: string | undefined, model: RuntimeTurnCreateRequest["model"], key: string, attachments: readonly string[] = [],
    reasoningEffort?: RuntimeTurnCreateRequest["reasoning_effort"]): Turn {
    if (this.reloading) throw new ReloadAdmissionError();
    const { turn, repeated } = this.store.register(text, threadId, model, "turns.create", key, this.bootId, attachments, reasoningEffort);
    if (!repeated) {
      log.info("turn.accepted", { turn_id: turn.id, thread_id: turn.threadId });
      void this.launch(turn, model, reasoningEffort === undefined ? {} : { reasoningEffort });
    }
    return turn;
  }

  /**
   * Starts the turn of a scheduled run in its schedule thread, which must have no active turn. `ended` settles when the
   * turn has reached its end state. The turn is cancelled and fails with `timeout` if it executes for `timeoutMs`
   * from when it starts, not counting the wait for model settings to be applied.
   */
  startScheduled(input: { text: string; threadId: string; model: RuntimeTurnCreateRequest["model"]; runId: string; timeoutMs: number }):
    { turn: Turn; ended: Promise<void> } {
    if (this.reloading) throw new ReloadAdmissionError();
    const turn = this.store.registerScheduled(input.text, input.threadId, input.runId, this.bootId);
    log.info("turn.accepted", { turn_id: turn.id, thread_id: turn.threadId, run_id: input.runId });
    return { turn, ended: this.launch(turn, input.model, { timeoutMs: input.timeoutMs }) };
  }

  /**
   * Queue only after the transaction has committed; callers receive an accepted turn. Resolves when the turn has ended and,
   * for a schedule thread, once its context has been trimmed; a timed-out turn the Adapter does not return from resolves when
   * the Runtime ends it, so the run frees its slot.
   */
  private launch(turn: Turn, model: RuntimeTurnCreateRequest["model"], options: TimedOptions = {}): Promise<void> {
    this.submitted.add(turn.id);
    return new Promise((resolve) => {
      queueMicrotask(() => {
        const task = this.execute(turn, model, { ...options, abandoned: resolve }).then(() => this.trimContext(turn.threadId));
        this.tasks.add(task);
        const settled = () => { this.tasks.delete(task); this.submitted.delete(turn.id); resolve(); };
        void task.then(settled, settled);
      });
    });
  }

  /**
   * After a turn of a schedule thread has ended, keeps only the thread's latest `schedules.context_turns` turns in the agent's
   * context. A failure leaves the conversation as it is; the next turn that ends tries again.
   */
  private async trimContext(threadId: string): Promise<void> {
    if (!this.adapter.trimThread) return;
    const cut = this.store.trimBoundary(threadId, this.store.schedules.limits.contextTurns);
    const handle = cut ? this.store.getThread(threadId)?.handle : null;
    if (!cut || !handle) { this.trimFailing.delete(threadId); return; }
    const started = this.now();
    try {
      if (!await this.adapter.trimThread(handle as ThreadHandle, cut.before)) return;
      this.store.markTrimmed(cut.turnIds);
      this.trimFailing.delete(threadId);
      log.info("thread.context_trimmed", { thread_id: threadId, turns: cut.turnIds.length, duration_ms: this.now() - started });
    } catch (error) {
      // Logged when the failure starts; while it repeats at each turn, only at DEBUG.
      const fields = { thread_id: threadId, turns: cut.turnIds.length, ...errorFields(error) };
      if (this.trimFailing.has(threadId)) log.debug("thread.context_trim_failed", fields);
      else log.warn("thread.context_trim_failed", fields);
      this.trimFailing.add(threadId);
    }
  }

  /** The turn running in a thread, with the model alias it was submitted with; null if the thread has none executing. */
  runningTurn(threadId: string): { turn: Turn; model: RuntimeTurnCreateRequest["model"]; scheduleTimeInvalid: boolean } | null {
    for (const [id, active] of this.inFlight) {
      const turn = active.threadId === threadId ? this.store.getTurn(id) : null;
      if (turn?.status === "running") return { turn, model: active.model, scheduleTimeInvalid: active.scheduleTimeInvalid };
    }
    return null;
  }

  rejectScheduleTime(turnId: string, issue: InputTimeIssue): void {
    const active = this.inFlight.get(turnId);
    const turn = this.store.getTurn(turnId);
    if (!active || turn?.status !== "running" || active.scheduleTimeInvalid) return;
    active.scheduleTimeInvalid = true;
    active.scheduleTimeMessage = invalidScheduleTimeMessage(turn.input, issue);
    log.warn("schedule.time_input_required", { turn_id: turnId, thread_id: active.threadId, reason: issue.reason });
    active.controller.abort();
  }

  get accepting(): boolean { return !this.reloading; }

  setReloading(value: boolean): void { this.reloading = value; }

  async cancelAll(): Promise<void> {
    for (const id of [...this.submitted]) {
      if (this.store.getTurn(id)) await this.cancelTurn(id);
    }
  }

  async cancelTurn(id: string): Promise<Turn> {
    const turn = this.store.getTurn(id);
    if (!turn) throw new Error("Turn not found");
    if (turn.status !== "accepted" && turn.status !== "running") return turn;
    const active = this.inFlight.get(id);
    if (!active) {
      // A queued but not yet started turn has no native work to stop.
      if (turn.status === "accepted") this.finish(id, "cancelled", null, null);
      return this.store.getTurn(id) ?? turn;
    }
    active.cancelRequested = true;
    if (this.store.getThread(turn.threadId)?.handle === null) {
      // Preparation has no native execution yet. Its completion checks this signal before prompt.
      active.controller.abort();
      this.finish(id, "cancelled", null, null);
    } else {
      // Adapter observes the signal and owns native cancellation. Settle after prompt returns.
      active.controller.abort();
    }
    return this.store.getTurn(id) ?? turn;
  }

  pendingApprovals(turnId: string): Approval[] {
    if (!this.store.getTurn(turnId)) throw new ApprovalError("not_found", "Turn not found");
    // Drive overdue decisions even if a timer was delayed by a busy event loop.
    for (const approval of this.store.pendingApprovals(turnId)) {
      if (Date.parse(approval.expiresAt) <= this.now()) void this.expireApproval(turnId, approval.id);
    }
    return this.store.pendingApprovals(turnId).filter((approval) => Date.parse(approval.expiresAt) > this.now());
  }

  async replyApproval(turnId: string, id: string, decision: ApprovalDecision): Promise<Approval> {
    if (!this.store.getTurn(turnId)) throw new ApprovalError("not_found", "Turn not found");
    const approval = this.store.getApproval(turnId, id);
    if (!approval) throw new ApprovalError("not_found", "Approval not found");
    if (approval.status !== "pending" || Date.parse(approval.expiresAt) <= this.now()) {
      if (approval.status === "pending") void this.expireApproval(turnId, id);
      throw new ApprovalError("approval_closed", "Approval is no longer open");
    }
    const active = this.approvals.get(id);
    if (!active || active.turnId !== turnId || this.store.getTurn(turnId)?.status !== "running") {
      throw new ApprovalError("approval_closed", "Approval is no longer open");
    }
    if (this.replying.has(id)) throw new ApprovalError("approval_busy", "Approval reply is in progress");
    this.replying.add(id);
    try {
      await this.adapter.replyApproval(active.ref, decision, decision === "deny" ? { by: "user" } : undefined);
      if (!this.store.resolveApproval(turnId, id, "answered", decision)) {
        throw new ApprovalError("approval_closed", "Approval is no longer open");
      }
      log.info("approval.resolved", { turn_id: turnId, approval_id: id, tool_call_id: approval.toolCallId ?? null, decision });
      this.events.publish(turnId, { type: "approval.resolved", approval_id: id, reply: decision,
        ...(approval.agentRef ? { agent_ref: approval.agentRef } : {}) });
      this.clearApproval(id);
      return this.store.getApproval(turnId, id)!;
    } catch (error) {
      if (error instanceof ApprovalError) throw error;
      log.error("approval.reply_failed", { turn_id: turnId, approval_id: id, ...errorFields(error) });
      throw new ApprovalError("upstream_failed", "Agent approval reply failed");
    } finally { this.replying.delete(id); }
  }

  pendingQuestions(turnId: string): RuntimeQuestion[] {
    if (!this.store.getTurn(turnId)) throw new QuestionError("not_found", "Turn not found");
    return this.questions.list(turnId);
  }

  async replyQuestion(turnId: string, id: string, request: RuntimeQuestionReplyRequest): Promise<QuestionReply> {
    if (!this.store.getTurn(turnId)) throw new QuestionError("not_found", "Turn not found");
    return this.questions.reply(turnId, id, request);
  }

  /**
   * The audit record of one finished tool call: who ran which tool in which turn, and how it ended. Approval outcomes
   * are logged as `approval.resolved` and `approval.expired` once they are stored, joined to the call by `tool_call_id`.
   * Argument values, output and other content stay out of the log; the turn trace holds them.
   */
  private auditToolCall(turn: Turn, call: { tool: string; status: string; tool_call_id: string; agent_ref: string },
    args: AuditArgNames | undefined): void {
    log.info("tool.call_finished", { turn_id: turn.id, thread_id: turn.threadId, tool_call_id: call.tool_call_id,
      agent_ref: call.agent_ref, tool: call.tool, status: call.status, arg_names: args?.names ?? null,
      ...(args?.dropped ? { arg_names_dropped: args.dropped } : {}) });
  }

  private requestApproval(turnId: string, event: Extract<AdapterEvent, { type: "approval.requested" }>, agentRef: string): void {
    const summary = `${event.permission}: ${event.patterns.join(", ") || "(no scope)"}`;
    const approval = this.store.addApproval(turnId, summary, agentRef,
      new Date(this.now() + this.approvalTimeoutMs).toISOString(), event.permission, event.patterns, event.callRef);
    if (!approval) return; // Late callbacks cannot resurrect a finished or deleted turn.
    this.approvals.set(approval.id, { turnId, ref: event.approvalRef });
    this.scheduleApprovalExpiry(approval.id, this.approvalTimeoutMs, false);
    this.events.publish(turnId, { type: "approval.requested", approval_id: approval.id,
      text: approval.summary, tool_call_id: approval.toolCallId, permission: approval.permission, patterns: [...approval.patterns],
      ...(approval.agentRef ? { agent_ref: approval.agentRef } : {}) });
  }

  private scheduleApprovalExpiry(id: string, delayMs: number, retry: boolean): void {
    const active = this.approvals.get(id);
    if (!active || active.timer) return;
    const handle = setTimeout(() => {
      delete active.timer;
      void this.expireApproval(active.turnId, id);
    }, delayMs);
    active.timer = { handle, retry };
  }

  private async expireApproval(turnId: string, id: string): Promise<void> {
    const active = this.approvals.get(id);
    if (!active || active.timer?.retry) return;
    if (!this.store.pendingApprovals(turnId).some((a) => a.id === id)) { this.clearApproval(id); return; }
    // Catch up immediately if a read observes expiry before the original timer fires.
    if (active.timer) {
      clearTimeout(active.timer.handle);
      delete active.timer;
    }
    if (this.replying.has(id)) {
      this.scheduleApprovalExpiry(id, 1000, true);
      return;
    }
    this.replying.add(id);
    try {
      await this.adapter.replyApproval(active.ref, "deny", { by: "timeout", waitedMs: this.approvalTimeoutMs });
      if (this.store.resolveApproval(turnId, id, "expired", "deny")) {
        log.info("approval.expired", { turn_id: turnId, approval_id: id, tool_call_id: this.store.getApproval(turnId, id)?.toolCallId ?? null });
        this.events.publish(turnId, { type: "approval.expired", approval_id: id });
      }
      this.clearApproval(id);
    } catch {
      // Do not claim that the agent was denied if native delivery failed; retry while running.
      this.scheduleApprovalExpiry(id, 1000, true);
    } finally { this.replying.delete(id); }
  }

  private clearApproval(id: string): void {
    const active = this.approvals.get(id);
    if (active?.timer) clearTimeout(active.timer.handle);
    this.approvals.delete(id);
  }

  private clearTurnApprovals(turnId: string): void {
    for (const [id, active] of this.approvals) if (active.turnId === turnId) this.clearApproval(id);
  }

  private finish(id: string, status: "completed" | "failed" | "cancelled", reply: string | null,
    error: string | null, errorCode: Turn["errorCode"] = null, model: MessageModel | null = null, tokens: TurnTokens | null = null,
    finalMessageId: string | null = null): void {
    if (this.store.finish(id, status, reply, error, errorCode, model, tokens, finalMessageId)) {
      this.endQueueWaits(id);
      this.clearTurnApprovals(id);
      this.questions.closeTurn(id);
      const turn = this.store.getTurn(id);
      if (turn) {
        const duration = turn.finishedAt ? Date.parse(turn.finishedAt) - Date.parse(turn.createdAt) : undefined;
        const fields = { turn_id: turn.id, thread_id: turn.threadId, status: turn.status, error_code: errorCode, duration_ms: duration };
        if (status === "failed") log.warn("turn.finished", fields); else log.info("turn.finished", fields);
        this.events.finish(turn, publicTurn(turn), finalMessageId);
      }
    }
  }

  /** Ends the turn's open queue waits, before its final event, and stops reading the queue for it. */
  private endQueueWaits(turnId: string): void {
    const waits = this.queueWaits.get(turnId);
    if (!waits) return;
    this.queueWaits.delete(turnId);
    this.localQueue?.detach(waits);
    waits.close();
  }

  private async handleFor(threadId: string): Promise<ThreadHandle> {
    const existing = this.store.getThread(threadId);
    if (!existing) throw new Error("Thread is no longer available");
    if (existing.handle !== null) return existing.handle as ThreadHandle;
    const pending = this.preparing.get(threadId);
    if (pending) return pending;
    const preparation = (async () => {
      const handle = await this.adapter.createThread();
      this.store.saveHandle(threadId, handle);
      return handle;
    })();
    this.preparing.set(threadId, preparation);
    try {
      return await preparation;
    } finally {
      this.preparing.delete(threadId);
    }
  }

  /**
   * The short-term memory snapshot the turn starts with: null for none. A memory that cannot be read ends the turn as
   * `memory_unavailable` before the Adapter is given it, and undefined is returned.
   */
  private memorySnapshot(turn: Turn, unattended: boolean): string | null | undefined {
    try {
      return this.store.memory.snapshotFor({ workspaceId: MEMORY_WORKSPACE_ID, threadId: turn.threadId, turnId: turn.id, unattended });
    } catch (error) {
      if (!(error instanceof MemorySnapshotError)) throw error;
      log.error("memory.snapshot_failed", { thread_id: turn.threadId, turn_id: turn.id, workspace_id: MEMORY_WORKSPACE_ID, stage: error.stage,
        refresh_reason: error.refreshReason, duration_ms: error.durationMs, ...errorFields(error.cause) });
      this.finish(turn.id, "failed", null, MEMORY_UNAVAILABLE_MESSAGE, "memory_unavailable");
      return undefined;
    }
  }

  private async execute(turn: Turn, model: RuntimeTurnCreateRequest["model"], options: TimedOptions = {}): Promise<void> {
    if (this.store.getTurn(turn.id)?.status !== "accepted") return;
    const controller = new AbortController();
    const active = { threadId: turn.threadId, model, controller, cancelRequested: false, timedOut: false, scheduleTimeInvalid: false, scheduleTimeMessage: "" };
    let leave: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let heartbeats: ToolHeartbeats | undefined;
    try {
      if (this.admission) leave = await this.admission.enter();
      if (this.store.getTurn(turn.id)?.status !== "accepted") return;
      this.inFlight.set(turn.id, active);
      const handle = await this.handleFor(turn.threadId);
      if (controller.signal.aborted) {
        // The native session exists but prompt has not started; no running work to cancel.
        this.finish(turn.id, "cancelled", null, null);
        return;
      }
      if (!this.store.startTurn(turn.id)) return;
      this.events.begin(turn.id);
      if (controller.signal.aborted) return;
      const unattended = this.store.schedules.runOfTurn(turn.id) !== null;
      const memory = this.memorySnapshot(turn, unattended);
      if (memory === undefined) return;
      // The time limit counts from here: admission above may have waited for model settings to be applied.
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          log.warn("turn.timed_out", { turn_id: turn.id, thread_id: turn.threadId, timeout_ms: options.timeoutMs });
          active.timedOut = true;
          active.cancelRequested = true;
          controller.abort();
          // An Adapter that does not end the cancelled work would keep the run, and every later trigger skipped behind it.
          // The Runtime then ends the turn itself; a later outcome from the Adapter is refused by the store.
          grace = setTimeout(() => {
            log.warn("turn.timeout_abandoned", { turn_id: turn.id, thread_id: turn.threadId, grace_ms: this.timeoutGraceMs });
            this.finish(turn.id, "failed", null, TIMEOUT_MESSAGE, "timeout");
            options.abandoned?.();
          }, this.timeoutGraceMs);
        }, options.timeoutMs);
      }
      const mapper = new TurnEventMapper((kind, native) => this.store.publicRef(turn.id, kind, native));
      let waits: TurnQueueWaits | undefined;
      if (this.localQueue) {
        const at = () => new Date(this.now()).toISOString();
        waits = new TurnQueueWaits(turn.id, turn.threadId, (native) => mapper.agent(native), (event) => this.events.publish(turn.id, event),
          undefined, {
            open: (agentRef, childNativeRef, position, waitedMs) => this.store.queueWaits.open({ turnId: turn.id, agentRef, childNativeRef,
              startedAt: at(), position, waitedMs }),
            close: (id, waitedMs) => this.store.queueWaits.close(id, at(), waitedMs),
          });
        this.queueWaits.set(turn.id, waits);
        this.localQueue.attach(waits);
      }
      // Citations are checked against the completed text of their part.
      const completedTexts = new Map<string, string>();
      // Argument names seen when each tool call started, for its audit record when it finishes.
      const argNames = new Map<string, AuditArgNames>();
      heartbeats = new ToolHeartbeats((progress) => {
        if (this.store.getTurn(turn.id)?.status === "running") this.events.publish(turn.id, progress);
        else heartbeats?.stop();
      });
      const outcome = await this.adapter.prompt(handle, { text: turn.input, model, attachments: turn.attachments,
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
        ...(unattended ? { unattended: true } : {}), ...(memory === null ? {} : { memory }) }, async (event) => {
        if (this.store.getTurn(turn.id)?.status !== "running") return;
        if ("agentRef" in event) waits?.touchedNative(event.agentRef);
        this.questions.observed(turn.id, event);
        if (event.type === "trace.part" || event.type === "trace.delegation") {
          this.store.recordTrace(turn.id, event);
          const delegated = event.type === "trace.delegation" ? mapper.delegated(event) : null;
          if (delegated) this.events.publish(turn.id, delegated);
        } else if (event.type === "approval.requested") {
          this.requestApproval(turn.id, event, mapper.agent(event.agentRef));
        } else if (event.type === "question.requested") {
          if (unattended) {
            // Nobody can answer a scheduled run; reject at once rather than keep its turn waiting. The agent is told and goes on.
            log.info("question.unattended_rejected", { turn_id: turn.id, thread_id: turn.threadId, question_count: event.questions.length });
            await this.adapter.replyQuestion(event.questionRef, { decision: "reject", rejection: { by: "unattended" } });
          } else {
            this.questions.request(turn, event, mapper.agent(event.agentRef), this.store.publicRef(turn.id, "call", event.callRef));
          }
        } else if (event.type === "question.resolved") {
          this.questions.resolved(event.questionRef, event.resolution);
        } else if (event.type === "artifact.produced") {
          await this.recordArtifact(turn, event, mapper.agent(event.agentRef));
        } else if (event.type === "artifact.external.produced") {
          this.recordExternalArtifact(turn, event, mapper.agent(event.agentRef));
        } else if (event.type === "artifact.truncated") {
          try { this.markArtifactsTruncated(turn.id, event.callRef, mapper.agent(event.agentRef)); }
          catch (error) { log.warn("artifact.record_failed", { turn_id: turn.id, ...errorFields(error) }); }
        } else if (event.type === "assistant.text.citations") {
          await this.recordCitations(turn.id, event, completedTexts.get(event.partRef) ?? "", mapper.agent(event.agentRef));
        } else if (event.type === "assistant.sources") {
          this.recordSources(turn.id, event, mapper.agent(event.agentRef));
        } else {
          if (event.type === "assistant.text.completed") completedTexts.set(event.partRef, event.text);
          // A compaction of the root conversation makes the thread's snapshot due for a refresh; one of a delegated session does not.
          if (event.type === "context.compaction" && event.phase === "completed" && !event.delegated) {
            this.store.memory.markStale(turn.threadId, "compaction");
          }
          const mapped = mapper.map(event);
          if (event.type === "tool.call.completed" && event.a2uiIssueCount !== undefined && mapped?.type === "tool.finished") {
            log.warn("tool.a2ui_rejected", { turn_id: turn.id, tool_call_id: mapped.tool_call_id, tool: event.tool, issue_count: event.a2uiIssueCount });
          }
          if (event.type === "tool.call.completed" && event.imageAssetsIssueCount !== undefined && mapped?.type === "tool.finished") {
            log.warn("tool.image_assets_rejected", { turn_id: turn.id, tool_call_id: mapped.tool_call_id, tool: event.tool, issue_count: event.imageAssetsIssueCount });
          }
          if (mapped) this.events.publish(turn.id, mapped);
          if (mapped?.type === "tool.started") {
            heartbeats?.started(mapped);
            argNames.set(mapped.tool_call_id, auditArgNames(mapped.input));
          }
          if (mapped?.type === "tool.finished") {
            heartbeats?.finished(mapped.tool_call_id);
            this.auditToolCall(turn, mapped, argNames.get(mapped.tool_call_id));
            argNames.delete(mapped.tool_call_id);
          }
        }
      }, controller.signal);
      const tokens = outcome.tokens ?? null;
      // A run past its time limit fails as `timeout`, even if it completed while the cancellation was arriving.
      if (active.scheduleTimeInvalid) this.finish(turn.id, "failed", null, active.scheduleTimeMessage || invalidScheduleTimeMessage(turn.input), "schedule_time_invalid", outcome.model ?? null, tokens);
      else if (active.timedOut) this.finish(turn.id, "failed", null, TIMEOUT_MESSAGE, "timeout", outcome.model ?? null, tokens);
      else if (outcome.status === "completed") this.finish(turn.id, "completed", outcome.reply, null, null, outcome.model ?? null, tokens,
        mapper.lastRootMessageId);
      else if (outcome.status === "interrupted" && active.cancelRequested) this.finish(turn.id, "cancelled", null, null, null, null, tokens);
      else this.finish(turn.id, "failed", null, outcome.error.message, outcome.error.code, outcome.model ?? null, tokens);
    } catch (error) {
      // safeFailure() keeps only a coarse public code; the class and code of the real cause go to the log.
      log.error("turn.execute_error", { turn_id: turn.id, thread_id: turn.threadId, ...errorFields(error) });
      const failure: { code: NonNullable<Turn["errorCode"]>; message: string } = active.scheduleTimeInvalid
        ? { code: "schedule_time_invalid", message: active.scheduleTimeMessage || invalidScheduleTimeMessage(turn.input) }
        : active.timedOut ? { code: "timeout", message: TIMEOUT_MESSAGE }
        : error instanceof AdmissionError ? { code: error.code, message: error.message } : safeFailure(error);
      this.finish(turn.id, "failed", null, failure.message, failure.code);
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      heartbeats?.stop();
      this.endQueueWaits(turn.id);
      this.inFlight.delete(turn.id);
      leave?.();
    }
  }

  /** Resume deletion attempts after restart; do not resume work in progress. */
  async deleteThread(threadId: string): Promise<void> {
    const turnIds = this.store.turnIds(threadId);
    let handle = this.store.markDeleting(threadId);
    for (const id of turnIds) {
      this.clearTurnApprovals(id);
      this.questions.forgetTurn(id);
    }
    for (const { threadId: activeThread, controller } of this.inFlight.values()) {
      if (activeThread === threadId) controller.abort();
    }
    // Native creation must finish before deleting; its handle is persisted even if deletion won.
    const pending = this.preparing.get(threadId);
    if (pending) {
      handle = await pending;
    }
    if (handle !== null) {
      try { await this.adapter.deleteThread(handle as ThreadHandle); }
      catch (error) {
        // A bad native deletion response cannot prove which sessions were removed. Keep the intent for retry.
        if (error instanceof AdapterError && error.code === "protocol_error") {
          log.warn("thread.deletion_unconfirmed", { thread_id: threadId, ...errorFields(error) });
          throw new AdapterError("deletion_unconfirmed");
        }
        throw error;
      }
    }
    this.store.completeDeletion(threadId);
    this.events.forget(turnIds);
  }

  async completePendingDeletions(): Promise<void> {
    for (const { id } of this.store.deletingThreads()) {
      try { await this.deleteThread(id); }
      catch (error) {
        if (!deletionPending(error)) throw error;
        // Keep the intent and handle for an explicit retry or next boot.
        log.warn("thread.deletion_pending", { thread_id: id, ...errorFields(error) });
      }
    }
  }

  /** Entry stops the Adapter before closing the database used by active executions. */
  async waitForIdle(): Promise<void> {
    // A newly accepted turn is queued in a microtask before it enters the task set.
    await Promise.resolve();
    await Promise.allSettled([...this.tasks]);
  }
}
