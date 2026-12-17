// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "../../errors";
import type { AdapterEvent, AdapterFailure, ApprovalDecision, ApprovalRef, EventSink, KnownUsage, MessageRef, TurnTokens, UsageCorrelation } from "../../types";
import type { References } from "./refs";
import { CompactionChain } from "./compaction";
import { QuestionRequests } from "./questions";
import { toolContent, toolInput } from "./history";
import { toolA2ui } from "./a2ui";
import { locateCitations, observedPaths, producedArtifacts, webSources, type WebSource } from "./references";
import { DEFAULT_LIMIT_TABLE } from "@superclaw/contracts";
import { errorFields, logger } from "../../../log";
import type { LocatedCitation } from "../../types";
import { messageTokens, object, record, string, text, type NativeEvent, type NativeMessage, type NativeObject } from "./values";

interface TextState { text: string; sent: string; completed: boolean }
const log = logger("adapter");
/** Reasoning parts are kept apart from `parts`, so the reply, partial reply and finish() never include or complete them. */
interface MessageState { info: NativeObject; eligible: boolean; parts: Map<string, TextState>; reasoning: Map<string, TextState>;
  types: Map<string, string>; positions: Map<string, number>; delegationCallRef: string | null }
interface SessionState {
  parent: string | null;
  users: Set<string>;
  messages: Map<string, MessageState>;
  compaction: CompactionChain;
  task?: { key: string; awaitingUser: boolean; done: boolean };
}
const CITATIONS_PER_PART = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "citations.per_text_part")!.value; // The limit table defines it.
const SOURCES_PER_REPLY = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "sources.per_reply")!.value; // The limit table defines it.
const ARTIFACTS_PER_TURN = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "artifacts.per_turn")!.value; // The limit table defines it.

export interface PendingApproval { readonly session: string; readonly id: string; answering: boolean }

/** Only transient native protocol state. No platform turn/status/replay/approval timer. */
export class Execution {
  readonly startedAt = Date.now();
  readonly sessions = new Map<string, SessionState>();
  readonly approvals = new Map<ApprovalRef, PendingApproval>();
  readonly questions: QuestionRequests;
  readonly settled: Promise<void>;
  private resolveSettled!: () => void;
  private readonly correlations = new Map<string, UsageCorrelation>();
  /** Tool calls already seen in an ordered stream frame; the first such frame decides `tool.call.preparing`. */
  private readonly toolsSeen = new Set<string>();
  private readonly toolsStarted = new Set<string>();
  private readonly toolsCompleted = new Set<string>();
  private readonly questionCalls = new Set<string>();
  private readonly closedApprovals = new Set<ApprovalRef>();
  private readonly completedMessages = new Map<string, string>();
  /**
   * User messages a compaction adopted as the input since the Adapter last read them. Their parts streamed before the
   * adoption made them eligible, so they are read again for their trace parts, which tell Runtime the turn owns them.
   */
  readonly adopted: { readonly session: string; readonly id: string }[] = [];
  /** Root model calls whose context usage was published. */
  private readonly usageReported = new Set<string>();
  /** Root compaction summaries that completed with an error, by message ID, with their parent. */
  private readonly failedSummaries = new Map<string, string>();
  /** This turn's source metadata, first exact URL wins; no interpretation of the model's reply. */
  private readonly sources = new Map<string, WebSource>();
  private readonly sourceSnapshots = new Map<string, number>();
  private readonly artifacts: string[] = [];
  private readonly observed: string[] = [];
  private readonly completionWaiters = new Set<() => void>();
  private delivery: Promise<void> = Promise.resolve();
  private readonly deliveryBudget = { count: 0, bytes: 0 };
  private readonly resourceBudget = { count: 0, bytes: 0 };
  private readonly externalArtifactBudget = { count: 0, bytes: 0 };
  private resourceDropped = false;
  private deliveryError: AdapterFailure | null = null;
  cancelRequested = false;
  deleting = false;
  accepting = true;

  constructor(readonly root: string, readonly inputID: string, private readonly refs: References,
    private readonly sink: EventSink, private readonly redact: (text: string, final?: boolean) => string,
    private readonly workspace: string, private readonly usableTokens?: number) {
    this.sessions.set(root, { parent: null, users: new Set([inputID]), messages: new Map(), compaction: new CompactionChain(inputID) });
    this.questions = new QuestionRequests(root, inputID, refs, (event) => this.emit(event), (value) => redact(value));
    this.settled = new Promise((resolve) => { this.resolveSettled = resolve; });
  }
  get usage(): KnownUsage { return { correlations: [...this.correlations.values()], complete: false }; }
  /** Each eligible assistant message is one model call: root steps, subagents and compaction summaries. */
  tokens(completed: boolean): TurnTokens | null {
    const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    let counted = false, complete = completed;
    for (const state of this.sessions.values()) for (const item of state.messages.values()) {
      if (!item.eligible || item.info.role !== "assistant") continue;
      const tokens = messageTokens(item.info);
      if (!tokens) { complete = false; continue; }
      counted = true;
      sum.input += tokens.input; sum.output += tokens.output; sum.reasoning += tokens.reasoning;
      sum.cacheRead += tokens.cacheRead; sum.cacheWrite += tokens.cacheWrite;
    }
    return counted ? { ...sum, complete } : null;
  }
  get sinkError(): AdapterFailure | null { return this.deliveryError; }
  hasMessage(session: string, id: string): boolean { return this.sessions.get(session)?.messages.has(id) ?? false; }
  eligibleMessage(session: string, id: string): boolean { return this.sessions.get(session)?.messages.get(id)?.eligible ?? false; }
  ownsFinalParent(info: NativeObject): boolean {
    return info.sessionID === this.root && info.role === "assistant" && info.summary !== true &&
      info.parentID === this.sessions.get(this.root)?.compaction.inputID;
  }
  matchesFinal(info: NativeObject): boolean {
    return this.ownsFinalParent(info) && this.completedMessages.get(string(info.id)) === info.parentID;
  }
  private emit(event: AdapterEvent): boolean {
    if (!this.accepting || this.deleting || this.deliveryError) return false;
    const external = event.type === "artifact.external.produced";
    const resource = external || event.type === "artifact.produced" || event.type === "artifact.truncated" ||
      event.type === "assistant.text.citations" || event.type === "assistant.sources";
    const budget = external ? this.externalArtifactBudget : resource ? this.resourceBudget : this.deliveryBudget;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (budget.count >= (resource ? 256 : 4096) || budget.bytes + bytes > (resource ? 1 : 16) * 1024 * 1024) {
      if (resource) this.dropResource("queue_limit");
      else this.deliveryError = new AdapterError("event_delivery_failed").safe();
      return false;
    }
    budget.count++;
    budget.bytes += bytes;
    // One serialized chain preserves tool/text-before-resource ordering; budgets and failures are isolated.
    this.delivery = this.delivery.then(async () => {
      try {
        if (this.accepting && !this.deleting && !this.deliveryError) await this.sink(event);
      } catch {
        if (resource) this.dropResource("sink_rejected");
        else this.deliveryError = new AdapterError("event_delivery_failed").safe();
      }
      finally { budget.count--; budget.bytes -= bytes; }
    });
    return true;
  }
  private dropResource(reason: "queue_limit" | "sink_rejected"): void {
    if (this.resourceDropped) return;
    this.resourceDropped = true;
    log.warn("resources.delivery_dropped", { agent_ref: this.refs.agent(this.root), reason });
  }
  async delivered(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    let abort!: () => void;
    const interrupted = new Promise<void>((resolve) => { abort = resolve; });
    signal.addEventListener("abort", abort, { once: true });
    try {
      let tail: Promise<void>;
      do {
        tail = this.delivery;
        await Promise.race([tail, interrupted]);
        if (signal.aborted) return;
      } while (tail !== this.delivery);
    } finally { signal.removeEventListener("abort", abort); }
  }
  async finalObserved(id: string, signal: AbortSignal): Promise<void> {
    await this.completion(() => this.completedMessages.has(id), signal);
    if (this.completedMessages.get(id) !== this.sessions.get(this.root)?.compaction.inputID) throw new AdapterError("incomplete_reply");
  }
  /**
   * The native prompt ended on a failed compaction summary. Its ordered error frame proves the preceding events were
   * handled; it belongs to this input when its parent is a compaction marker this execution claimed.
   */
  async failedSummaryObserved(id: string, signal: AbortSignal): Promise<boolean> {
    await this.completion(() => this.failedSummaries.has(id), signal);
    return this.sessions.get(this.root)?.compaction.isMarker(this.failedSummaries.get(id) ?? "") === true;
  }
  private async completion(done: () => boolean, signal: AbortSignal): Promise<void> {
    if (done()) return;
    let notify!: () => void;
    let abort!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        notify = () => { if (done()) resolve(); };
        abort = () => reject(new AdapterError("execution_interrupted"));
        this.completionWaiters.add(notify);
        signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(new AdapterError("event_stream_lost")), 5000);
        if (signal.aborted) abort();
        else notify();
      });
    } finally {
      clearTimeout(timer);
      this.completionWaiters.delete(notify);
      signal.removeEventListener("abort", abort);
    }
  }
  private async correlate(scope: UsageCorrelation["scope"], id: string): Promise<void> {
    const key = `${scope}:${id}`;
    if (this.correlations.has(key)) return;
    this.correlations.set(key, { scope, id });
    await this.emit({ type: "usage.correlations", agentRef: this.refs.agent(this.root), usage: this.usage });
  }
  async register(session: string, parent: string, key: string, done: boolean, messageRef: MessageRef): Promise<void> {
    if (!this.sessions.has(parent) || session === this.root) throw new AdapterError("protocol_error");
    const existing = this.sessions.get(session);
    if (existing) {
      if (existing.parent !== parent || !existing.task) throw new AdapterError("protocol_error");
      if (existing.task.key !== key) {
        // The pin has no child input ID in task metadata. Concurrent reuse is ambiguous.
        if (!existing.task.done || existing.task.awaitingUser) throw new AdapterError("protocol_error");
        existing.task = { key, awaitingUser: true, done };
      } else existing.task.done ||= done;
      await this.emit({ type: "trace.delegation", agentRef: this.refs.agent(parent), messageRef,
        callRef: key, childRef: this.refs.agent(session), parentDelegationCallRef: this.sessions.get(parent)?.task?.key ?? null });
      return;
    }
    this.sessions.set(session, { parent, users: new Set(), messages: new Map(), compaction: new CompactionChain(), task: { key, awaitingUser: true, done } });
    await this.correlate("conversation", session);
    await this.emit({ type: "subagent.started", agentRef: this.refs.agent(session), parentRef: this.refs.agent(parent) });
    await this.emit({ type: "trace.delegation", agentRef: this.refs.agent(parent), messageRef,
      callRef: key, childRef: this.refs.agent(session), parentDelegationCallRef: this.sessions.get(parent)?.task?.key ?? null });
  }
  async info(info: NativeObject, inputEvent = false): Promise<void> {
    const session = string(info.sessionID);
    const state = this.sessions.get(session);
    if (!state) return;
    const id = string(info.id);
    // Task metadata precedes its child user SSE on the pin. GET timestamps are not ownership.
    if (info.role === "user" && inputEvent && !object(info.summary) && state.task?.awaitingUser) {
      state.users.add(id);
      state.task.awaitingUser = false;
    }
    if (inputEvent) state.compaction.message(info, state.users.has(id));
    const eligible = info.role === "user" ? state.users.has(id) : info.role === "assistant" &&
      (state.users.has(text(info.parentID)) || (info.summary === true && state.compaction.isMarker(text(info.parentID))));
    if (info.role === "user" && eligible) {
      state.users.add(id);
      await this.correlate("conversation", session);
      await this.correlate("input", id);
    }
    if (info.role === "assistant" && eligible && typeof info.parentID === "string") {
      await this.correlate("conversation", session);
      await this.correlate("input", info.parentID);
    }
    const old = state.messages.get(id);
    state.messages.set(id, { info, eligible, parts: old?.parts ?? new Map(), reasoning: old?.reasoning ?? new Map(), types: old?.types ?? new Map(),
      positions: old?.positions ?? new Map(), delegationCallRef: old?.delegationCallRef ?? state.task?.key ?? null });
  }
  async ingest(native: NativeMessage): Promise<void> {
    await this.info(native.info);
    for (const [index, part] of native.parts.entries()) await this.part(part, false, index);
  }
  async part(part: NativeObject, stream = false, position?: number): Promise<void> {
    const session = string(part.sessionID);
    const messageID = string(part.messageID);
    const state = this.sessions.get(session);
    const item = state?.messages.get(messageID);
    if (stream && state && item?.info.role === "user" && state.compaction.part(part)) {
      await this.emit({ agentRef: this.refs.agent(session), type: "context.compaction", phase: "started", delegated: session !== this.root });
    }
    if (!item?.eligible) return;
    const id = string(part.id);
    const kind = string(part.type);
    item.types.set(id, kind);
    if (position !== undefined) item.positions.set(id, position);
    else if (!item.positions.has(id)) item.positions.set(id, item.positions.size);
    const display = toolA2ui(part, this.redact);
    if (item.info.summary !== true && (kind === "text" && typeof part.text === "string" || kind === "tool")) {
      const content = kind === "text" ? { type: "text" as const,
        text: this.redact(part.text as string, item.info.role === "user" || typeof object(part.time)?.end === "number") } :
        toolContent(session, messageID, part, this.refs, this.redact, display);
      if (content) await this.emit({ type: "trace.part", agentRef: this.refs.agent(session),
        messageRef: this.refs.message(session, messageID), partRef: this.refs.part(session, id),
        role: item.info.role as "user" | "assistant", createdAt: Number(object(item.info.time)?.created),
        position: item.positions.get(id)!, delegationCallRef: item.delegationCallRef, content });
    }
    const from = { agentRef: this.refs.agent(session) };
    if (kind === "text" && item.info.role === "assistant" && item.info.summary !== true) {
      const value = typeof part.text === "string" ? part.text : "";
      const state = item.parts.get(id) ?? { text: "", sent: "", completed: false };
      if (value.startsWith(state.text)) state.text = value;
      else if (!state.text.startsWith(value)) throw new AdapterError("protocol_error");
      item.parts.set(id, state);
      await this.text(session, messageID, id, state, typeof object(part.time)?.end === "number");
    }
    if (kind === "reasoning" && item.info.role === "assistant" && item.info.summary !== true) {
      const value = typeof part.text === "string" ? part.text : "";
      const state = item.reasoning.get(id) ?? { text: "", sent: "", completed: false };
      item.reasoning.set(id, state);
      if (value.startsWith(state.text)) state.text = value;
      // Reasoning is optional detail: text that no longer extends what was seen ends this part's events, not the turn.
      else if (!state.text.startsWith(value)) { this.dropReasoning(session, state); return; }
      await this.reasoningText(session, messageID, id, state, typeof object(part.time)?.end === "number");
    }
    const tool = toolContent(session, messageID, part, this.refs, this.redact, display);
    if (tool && item.info.role === "assistant") {
      if (stream && tool.tool === "question" && item.info.summary !== true) {
        if (tool.status === "running") this.questionCalls.add(tool.callRef);
        else this.questionCalls.delete(tool.callRef);
      }
      // Text written before a tool part cannot grow once the part appears, even while the model is still generating the
      // tool's input (`pending`), so complete it now with full redaction. Streaming redaction holds back a text's tail until
      // the native part ends, which can be after the call starts.
      const at = item.positions.get(id)!; // Set for this part at the top of part().
      for (const [partID, text] of item.parts) {
        if (!text.completed && (item.positions.get(partID) ?? Infinity) < at) await this.text(session, messageID, partID, text, true);
      }
      // Only an ordered stream frame proves the model is still generating the input; a reconciled part is not "seen".
      if (stream && !this.toolsSeen.has(tool.callRef)) {
        this.toolsSeen.add(tool.callRef);
        if (tool.status === "pending" && !this.toolsStarted.has(tool.callRef)) {
          await this.emit({ ...from, type: "tool.call.preparing", callRef: tool.callRef, tool: tool.tool });
        }
      }
      if (tool.status !== "pending" && !this.toolsStarted.has(tool.callRef)) {
        this.toolsStarted.add(tool.callRef);
        await this.emit({ ...from, type: "tool.call.started", callRef: tool.callRef, tool: tool.tool,
          input: toolInput(part, this.redact) });
      }
      if ((tool.status === "ok" || tool.status === "error") && !this.toolsCompleted.has(tool.callRef)) {
        this.toolsCompleted.add(tool.callRef);
        const { a2uiIssueCount, imageAssetsIssueCount } = display;
        await this.emit({ ...from, type: "tool.call.completed", callRef: tool.callRef, tool: tool.tool, status: tool.status, output: tool.output,
          ...(tool.a2ui ? { a2ui: tool.a2ui } : {}), ...(a2uiIssueCount !== undefined ? { a2uiIssueCount } : {}),
          ...(tool.imageAssets ? { imageAssets: tool.imageAssets } : {}),
          ...(imageAssetsIssueCount !== undefined ? { imageAssetsIssueCount } : {}) });
        if (item.info.summary !== true) for (const source of webSources(part)) {
          if (this.sources.size === SOURCES_PER_REPLY) break;
          if (!this.sources.has(source.url)) this.sources.set(source.url, source);
        }
        for (const path of observedPaths(part, this.workspace)) if (!this.observed.includes(path)) this.observed.push(path);
        const produced = producedArtifacts(part, this.workspace);
        for (const path of produced.paths) {
          const queued = this.emit({ ...from, type: "artifact.produced", callRef: tool.callRef, path });
          if (queued && this.artifacts.length < ARTIFACTS_PER_TURN && !this.artifacts.includes(path)) this.artifacts.push(path);
        }
        for (const artifact of produced.external) {
          this.emit({ ...from, type: "artifact.external.produced", callRef: tool.callRef, ...artifact });
        }
        if (produced.truncated) this.emit({ ...from, type: "artifact.truncated", callRef: tool.callRef });
      }
    }
  }
  private async text(session: string, messageID: string, partID: string, state: TextState, done: boolean): Promise<void> {
    const refs = { agentRef: this.refs.agent(session), messageRef: this.refs.message(session, messageID), partRef: this.refs.part(session, partID) };
    const value = this.redact(state.text, done);
    if (!state.completed && value.startsWith(state.sent) && value.length > state.sent.length) {
      await this.emit({ ...refs, type: session === this.root ? "assistant.text.delta" : "subagent.text.delta", text: value.slice(state.sent.length) });
      state.sent = value;
    }
    if (done && !state.completed) {
      state.completed = true;
      await this.emit({ ...refs, type: session === this.root ? "assistant.text.completed" : "subagent.text.completed", text: value });
      if (session === this.root) {
        // Citations are supplementary: a failure drops them and never changes the reply or the turn.
        let citations: LocatedCitation[] = [];
        try { citations = locateCitations(value, this.artifacts, this.observed, CITATIONS_PER_PART); }
        catch (error) { log.warn("citations.extract_failed", errorFields(error)); }
        if (citations.length) await this.emit({ ...refs, type: "assistant.text.citations", citations });
        if (this.sources.size && this.sourceSnapshots.get(messageID) !== this.sources.size) {
          this.sourceSnapshots.set(messageID, this.sources.size);
          await this.emit({ agentRef: refs.agentRef, messageRef: refs.messageRef, type: "assistant.sources", sources: [...this.sources.values()] });
        }
      }
    }
  }
  /** Same accumulation and redaction as text; an empty part emits nothing. A sub-agent part sends only its completion. */
  private async reasoningText(session: string, messageID: string, partID: string, state: TextState, done: boolean): Promise<void> {
    if (state.completed) return;
    const refs = { agentRef: this.refs.agent(session), messageRef: this.refs.message(session, messageID), partRef: this.refs.part(session, partID) };
    const value = this.redact(state.text, done);
    if (session === this.root && value.startsWith(state.sent) && value.length > state.sent.length) {
      await this.emit({ ...refs, type: "assistant.reasoning.delta", text: value.slice(state.sent.length) });
      state.sent = value;
    }
    if (done) {
      state.completed = true;
      if (value) await this.emit({ ...refs, type: session === this.root ? "assistant.reasoning.completed" : "subagent.reasoning.completed", text: value });
    }
  }
  /** Stop a reasoning part's events without a completion; its deltas so far stay sent. */
  private dropReasoning(session: string, state: TextState): void {
    state.completed = true;
    log.warn("adapter.reasoning_part_dropped", { reason: "text_rewritten", root: session === this.root, sent_chars: state.sent.length });
  }
  async event(event: NativeEvent): Promise<void> {
    const p = event.properties;
    if (event.type === "message.updated") {
      const info = record(p.info);
      await this.info(info, true);
      // GET/reconciliation can see completed data before its SSE frame is read.
      // Only this ordered stream frame proves preceding native events were handled.
      // A failed summary is final once its error is written, whether or not the pin also set its completion time.
      const failedSummary = info.summary === true && Boolean(info.error);
      if (info.sessionID === this.root && info.role === "assistant" &&
          (failedSummary || (info.summary !== true && typeof object(info.time)?.completed === "number"))) {
        if (failedSummary) this.failedSummaries.set(string(info.id), string(info.parentID));
        else this.completedMessages.set(string(info.id), string(info.parentID));
        for (const waiter of this.completionWaiters) waiter();
      }
      if (info.sessionID === this.root && info.role === "assistant" && info.summary !== true &&
          typeof object(info.time)?.completed === "number") await this.contextUsage(info);
    }
    if (event.type === "message.part.updated") await this.part(record(p.part), true);
    if (event.type === "message.part.delta" && p.field === "text") {
      const session = text(p.sessionID), mid = text(p.messageID), pid = text(p.partID);
      const item = this.sessions.get(session)?.messages.get(mid);
      const state = item?.parts.get(pid);
      if (item?.eligible && item.info.summary !== true && item.info.role === "assistant" && item.types.get(pid) === "text" && state && !state.completed) {
        state.text += text(p.delta);
        await this.text(session, mid, pid, state, false);
      }
      const reasoning = item?.reasoning.get(pid);
      if (item?.eligible && item.info.summary !== true && item.info.role === "assistant" &&
          item.types.get(pid) === "reasoning" && reasoning && !reasoning.completed) {
        reasoning.text += text(p.delta);
        await this.reasoningText(session, mid, pid, reasoning, false);
      }
    }
    if (event.type === "permission.asked") {
      const session = string(p.sessionID), id = string(p.id);
      const state = this.sessions.get(session);
      if (!state || state.users.size === 0) return;
      const tool = object(p.tool);
      if (typeof tool?.messageID === "string" && !this.eligibleMessage(session, tool.messageID)) return;
      const ref = this.refs.approval(this.root, session, id);
      if (this.approvals.has(ref) || this.closedApprovals.has(ref)) return;
      this.approvals.set(ref, { session, id, answering: false });
      await this.emit({ type: "approval.requested", agentRef: this.refs.agent(session), approvalRef: ref,
        permission: string(p.permission), patterns: Array.isArray(p.patterns) ? p.patterns.filter((v): v is string => typeof v === "string").map((value) => this.redact(value)) : [],
        callRef: tool && typeof tool.messageID === "string" && typeof tool.callID === "string" ? this.refs.call(session, `${tool.messageID}:${tool.callID}`) : null });
    }
    if (event.type === "permission.replied") {
      const id = text(p.requestID ?? p.id), session = text(p.sessionID);
      const decision = p.reply === "reject" ? "deny" : p.reply === "once" || p.reply === "always" ? p.reply : undefined;
      if (id && decision) await this.closeApproval(this.refs.approval(this.root, session, id), decision);
    }
    if (event.type === "question.asked") {
      const session = string(p.sessionID), tool = object(p.tool);
      if (typeof tool?.messageID === "string" && typeof tool.callID === "string" && this.eligibleMessage(session, tool.messageID)) {
        const callRef = this.refs.call(session, `${tool.messageID}:${tool.callID}`);
        if (this.questionCalls.has(callRef)) this.questions.asked(p, callRef, this.cancelRequested);
      }
    }
    if (event.type === "question.replied" || event.type === "question.rejected") {
      this.questions.resolved(string(p.sessionID), string(p.requestID), event.type === "question.replied" ? "answered" : "rejected");
    }
    if (event.type === "session.compacted" && typeof p.sessionID === "string" && this.sessions.has(p.sessionID)) {
      const state = this.sessions.get(p.sessionID);
      const result = state?.compaction.complete(this.cancelRequested || this.deleting);
      if (result?.input && state) {
        const item = state.messages.get(result.input);
        if (item) { state.users.add(result.input); await this.info(item.info); this.adopted.push({ session: p.sessionID, id: result.input }); }
      }
      if (result?.completed) await this.emit({ type: "context.compaction", agentRef: this.refs.agent(p.sessionID), phase: "completed", delegated: p.sessionID !== this.root });
    }
    // session.error has no input ID and may describe a recovered overflow or old turn.
    // Only the prompt response's own assistant error decides the execution outcome.
  }
  /** One completed root model call's input side; a call without reported usage publishes nothing. */
  private async contextUsage(info: NativeObject): Promise<void> {
    const id = string(info.id);
    if (this.usableTokens === undefined || this.usageReported.has(id) || !this.eligibleMessage(this.root, id)) return;
    const tokens = messageTokens(info);
    if (!tokens) return;
    this.usageReported.add(id);
    await this.emit({ type: "context.usage", agentRef: this.refs.agent(this.root),
      usedTokens: tokens.input + tokens.cacheRead + tokens.cacheWrite, usableTokens: this.usableTokens });
  }
  async closeApproval(ref: ApprovalRef, decision: ApprovalDecision): Promise<void> {
    const pending = this.approvals.get(ref);
    if (!pending) return;
    this.approvals.delete(ref);
    this.closedApprovals.add(ref);
    await this.emit({ type: "approval.resolved", agentRef: this.refs.agent(pending.session), approvalRef: ref, decision });
  }
  async finish(): Promise<void> {
    for (const [session, state] of this.sessions) for (const [id, msg] of state.messages) {
      for (const [partID, part] of msg.parts) await this.text(session, id, partID, part, true);
    }
    this.questions.closeAll(this.cancelRequested ? "canceled" : "execution_ended", true);
  }
  partialReply(): string {
    const messages = [...(this.sessions.get(this.root)?.messages.values() ?? [])];
    const last = messages.findLast((item) => item.eligible && item.info.role === "assistant" && item.info.summary !== true && item.parts.size > 0);
    return this.redact([...last?.parts.values() ?? []].map((part) => part.text).join("\n"));
  }
  close(): void {
    this.questions.closeAll("execution_ended", true);
    this.accepting = false;
    this.approvals.clear();
    this.settle();
  }
  /** Synchronous native request settled; not a delivery drain or tool-stop proof. */
  settle(): void { this.resolveSettled(); }
}
