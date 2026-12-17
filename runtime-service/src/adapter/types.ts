// SPDX-License-Identifier: Apache-2.0
import type {
  A2uiImageAssets, A2uiSurface, LrmInstanceDataPlaneErrorCode, RuntimeMemoryOperation, RuntimeMemoryOperationResult, RuntimeScheduleCaller,
  RuntimeScheduleOperationResult, RuntimeMcpUpdate, RuntimeMcpPage,
} from "@superclaw/contracts";
import type { RuntimeScheduleEvent as ScheduleEvent } from "@superclaw/contracts";
import type { AdapterErrorCode } from "./errors";

/** Internal, agent-neutral seam; not the public Runtime HTTP contract. */
declare const opaque: unique symbol;
export type ThreadHandle = string & { readonly [opaque]: "thread" };
export type AgentRef = string & { readonly [opaque]: "agent" };
export type ApprovalRef = string & { readonly [opaque]: "approval" };
export type QuestionRef = string & { readonly [opaque]: "question" };
export type MessageRef = string & { readonly [opaque]: "message" };
export type HistoryCursor = string & { readonly [opaque]: "history-cursor" };

/**
 * What an agent may do with schedules, as the Runtime offers it in-process. The Adapter turns the agent's call into a
 * request, names the thread it comes from and whether from a delegated session, and returns the result to the agent.
 */
export type ScheduleOperations = (caller: RuntimeScheduleCaller, request: unknown, event?: ScheduleEvent) => Promise<RuntimeScheduleOperationResult>;

/**
 * What an agent may do with short-term memory notes, as the Runtime offers it in-process. The caller is named as for schedules:
 * the Runtime thread's handle, and whether the call comes from a delegated session of it. The result is a response or a refusal.
 */
export type MemoryOperations = (caller: RuntimeScheduleCaller, request: RuntimeMemoryOperation) => Promise<RuntimeMemoryOperationResult>;

export interface AdapterContext {
  /** Trusted startup identity, never taken from a prompt or browser header. */
  readonly userid: string;
  readonly workspace: string;
  /** Persistent deployment-owned SUPERCLAW_HOME, not a tmpfs. */
  readonly home: string;
  /** Present when the Runtime lets the agent manage schedules; an Adapter that offers no way to call it leaves the agent without. */
  readonly schedules?: ScheduleOperations;
  /** Present when the Runtime lets the agent write short-term memory notes; an Adapter that offers no way to call it leaves the agent unable to write. */
  readonly memory?: MemoryOperations;
}

export interface AdapterFailure {
  readonly code: AdapterErrorCode | LrmInstanceDataPlaneErrorCode;
  /** Static Adapter text or a contract-validated LRM message; relayed stream errors may contain upstream text. */
  readonly message: string;
}

export type AdapterReadiness =
  | { readonly ready: true; readonly version: string | null }
  | { readonly ready: false; readonly reason: AdapterFailure };

export type ApprovalDecision = "once" | "always" | "deny";
/** Who denied an approval: the user, or the timeout after `waitedMs` with nobody answering. The agent is told, so it can reply. */
export type ApprovalDenial = { readonly by: "user" } | { readonly by: "timeout"; readonly waitedMs: number };
export interface QuestionPrompt {
  readonly header: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly description: string }[];
  readonly multiple: boolean;
  readonly custom: boolean;
}
/**
 * Why a question got no answer: the user declined it, nobody answered within `waitedMs`, or the run is unattended.
 * The agent is told, so it can go on and reply.
 */
export type QuestionRejection = { readonly by: "user" } | { readonly by: "timeout"; readonly waitedMs: number } | { readonly by: "unattended" };
export type QuestionReply =
  | { readonly decision: "answer"; readonly answers: readonly (readonly string[])[] }
  | { readonly decision: "reject"; readonly rejection: QuestionRejection };
export type QuestionResolution = "answered" | "rejected" | "canceled" | "execution_ended" | "unconfirmed";
export interface UsageCorrelation {
  readonly scope: "conversation" | "input" | "request";
  /** Opaque to Runtime; forwarded only to the paired usage-query consumer. */
  readonly id: string;
}
export interface KnownUsage {
  readonly correlations: readonly UsageCorrelation[];
  /** Missing usage/correlations never mean zero usage. */
  readonly complete: boolean;
}
/** OpenCode's reported provider and model (an LRM alias, not the resolved upstream). */
export interface MessageModel {
  readonly providerID: string;
  readonly modelID: string;
}
/** One model call's token counts; `input` excludes cache. */
export interface MessageTokens {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}
/** Summed over the turn's model calls. Incomplete figures are a lower bound. */
export interface TurnTokens extends MessageTokens {
  readonly complete: boolean;
}

type FromAgent = { readonly agentRef: AgentRef };
export type AdapterEvent = FromAgent & (
  /** Durable trace facts, separate from the public, bounded SSE event stream. */
  | { readonly type: "trace.part"; readonly messageRef: MessageRef; readonly partRef: string;
      readonly role: "user" | "assistant"; readonly createdAt: number; readonly position: number;
      readonly delegationCallRef: string | null; readonly content: Exclude<HistoryContent, { type: "attachments" }> }
  | { readonly type: "trace.delegation"; readonly messageRef: MessageRef; readonly callRef: string;
      readonly childRef: AgentRef; readonly parentDelegationCallRef: string | null }
  | { readonly type: "assistant.text.delta"; readonly messageRef: MessageRef; readonly partRef: string; readonly text: string }
  /** A delegated session's text increment; never part of the reply. */
  | { readonly type: "subagent.text.delta"; readonly messageRef: MessageRef; readonly partRef: string; readonly text: string }
  | { readonly type: "assistant.text.completed" | "subagent.text.completed"; readonly messageRef: MessageRef; readonly partRef: string; readonly text: string }
  /** An assistant reasoning part; never part of the reply. Completed means the part stopped growing, not that reasoning
   * finished normally. Root parts stream deltas; a sub-agent part sends only its completion, like sub-agent text. */
  | { readonly type: "assistant.reasoning.delta" | "assistant.reasoning.completed" | "subagent.reasoning.completed"; readonly messageRef: MessageRef; readonly partRef: string; readonly text: string }
  /** The model started generating a tool call's input; at most once per call, and not every call that has one ever starts. */
  | { readonly type: "tool.call.preparing"; readonly callRef: string; readonly tool: string }
  | { readonly type: "tool.call.started"; readonly callRef: string; readonly tool: string; readonly input?: Readonly<Record<string, unknown>> | null }
  | { readonly type: "tool.call.completed"; readonly callRef: string; readonly tool: string; readonly status: "ok" | "error"; readonly output: string;
      readonly a2ui?: A2uiSurface; readonly a2uiIssueCount?: number;
      readonly imageAssets?: A2uiImageAssets; readonly imageAssetsIssueCount?: number }
  | { readonly type: "subagent.started"; readonly parentRef: AgentRef }
  | { readonly type: "approval.requested"; readonly approvalRef: ApprovalRef; readonly permission: string; readonly patterns: readonly string[]; readonly callRef: string | null }
  | { readonly type: "approval.resolved"; readonly approvalRef: ApprovalRef; readonly decision: ApprovalDecision }
  | { readonly type: "question.requested"; readonly questionRef: QuestionRef; readonly questions: readonly QuestionPrompt[]; readonly callRef: string }
  /** Does not repeat answers; they intentionally reach the agent through its tool result. */
  | { readonly type: "question.resolved"; readonly questionRef: QuestionRef; readonly resolution: QuestionResolution }
  /** `delegated`: the session that compacted is a delegated one (such as a subagent) of the thread's root, not the root itself. */
  | { readonly type: "context.compaction"; readonly phase: "started" | "completed"; readonly delegated: boolean }
  /** The root agent's latest completed model call: input-side tokens (input plus cache) against the alias's usable input window. */
  | { readonly type: "context.usage"; readonly usedTokens: number; readonly usableTokens: number }
  | { readonly type: "usage.correlations"; readonly usage: KnownUsage }
  /** A file a completed tool reported writing, as a workspace-relative path. Runtime checks the file before publishing it. */
  | { readonly type: "artifact.produced"; readonly callRef: string; readonly path: string }
  /** A file outside the workspace that a completed tool declared; Runtime re-validates and records it without resolving it. */
  | { readonly type: "artifact.external.produced"; readonly callRef: string; readonly source: string; readonly externalFileId: string;
      readonly name: string; readonly mediaType: string }
  /** The artifact declarations of a completed tool are incomplete: it declared more entries than the Adapter reads. */
  | { readonly type: "artifact.truncated"; readonly callRef: string }
  /** Citations located in one root text part's completed text; offsets are UTF-16 code units of that text. */
  | { readonly type: "assistant.text.citations"; readonly messageRef: MessageRef; readonly partRef: string;
      readonly citations: readonly LocatedCitation[] }
  /** Complete source snapshot for a root reply message, with no relationship to text ranges. */
  | { readonly type: "assistant.sources"; readonly messageRef: MessageRef;
      readonly sources: readonly import("@superclaw/contracts").RuntimeSource[] }
);

/**
 * A text range of a root reply part and what it points to: a workspace path the turn produced or another
 * workspace path the reply names, which Runtime keeps only if it is an existing regular file.
 */
export interface LocatedCitation {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly target: { readonly kind: "artifact" | "file"; readonly path: string };
}

/** A Runtime-owned, promptly accepting sink, NOT a browser stream's backpressure. */
export type EventSink = (event: AdapterEvent) => void | Promise<void>;
export interface TurnInput {
  readonly text: string;
  /** Runtime-owned run mode: true for scheduled runs (including run-now), absent for interactive turns. */
  readonly unattended?: boolean;
  /** Model ID for this input, one of the configured `ModelConfiguration.models`; sent explicitly, never taken from the conversation. */
  readonly model: string;
  /** Workspace-relative paths of files the user attached, checked by Runtime at submission. */
  readonly attachments?: readonly string[];
  /** Reasoning effort for this input only; absent leaves it to LRM (the serving model's default). Checked by Runtime. */
  readonly reasoningEffort?: "model_default" | "off" | "low" | "medium" | "high";
  /**
   * The short-term memory snapshot for this turn: text the root agent must see on every model call of the turn, without it
   * entering the thread's history. Absent when the memory is off or holds no notes. An Adapter that cannot inject it leaves the agent without.
   */
  readonly memory?: string;
}
export type TurnOutcome = {
  readonly usage: KnownUsage;
  /** Model reported by the final root assistant message, if known. */
  readonly model?: MessageModel | null;
  /** Every model call of this execution, known or not; null when none reported usage. */
  readonly tokens?: TurnTokens | null;
  /** Full final root reply on success; explicitly partial on other outcomes. */
  readonly reply: string;
} & (
  | { readonly status: "completed" }
  | { readonly status: "failed" | "interrupted"; readonly error: AdapterFailure }
);

export type HistoryContent =
  /** `partRef` names the native part in history reads, where Runtime finds its citations; trace facts omit it. */
  | { readonly type: "text"; readonly text: string; readonly partRef?: string }
  | { readonly type: "tool"; readonly callRef: string; readonly tool: string; readonly status: "pending" | "running" | "ok" | "error"; readonly output: string;
      readonly a2ui?: A2uiSurface; readonly imageAssets?: A2uiImageAssets }
  /** Workspace-relative paths attached to a user message; never shown as text. */
  | { readonly type: "attachments"; readonly paths: readonly string[] };
export interface HistoryMessage {
  readonly ref: MessageRef;
  readonly role: "user" | "assistant";
  readonly createdAt: number;
  readonly content: readonly HistoryContent[];
  readonly error: AdapterFailure | null;
  readonly model?: MessageModel | null;
}
export interface HistoryPage {
  /** Each page is chronological; nextCursor fetches the preceding, older page. */
  readonly items: readonly HistoryMessage[];
  readonly nextCursor: HistoryCursor | null;
}
export interface TraceMessage {
  readonly role: "user" | "assistant";
  readonly createdAt: number;
  /** The assistant message's own model call; null for user messages or when not reported. */
  readonly model: MessageModel | null;
  readonly tokens: MessageTokens | null;
  /** The native finish reason of that model call; null for user messages, while unfinished or when not reported. */
  readonly finishReason: string | null;
  /** The error that model call ended with, redacted; null for user messages or when it ended without one. */
  readonly callError: AdapterFailure | null;
  /** The reasoning effort the call was asked for; null for user messages or when none was requested. */
  readonly reasoningEffort: TraceReasoningEffort | null;
  /** Milliseconds from the message's creation to its first text or reasoning output; null when there is none. */
  readonly firstOutputMs: number | null;
  readonly parts: readonly { readonly ref: string; readonly content: Extract<HistoryContent, { type: "text" }> |
    (Extract<HistoryContent, { type: "tool" }> & { readonly input: Readonly<Record<string, unknown>> | null;
      /** Whether the output is a shortened form of what the tool returned; null when not reported. */
      readonly outputTruncated: boolean | null;
      /** How a failed call failed, as the agent recorded it; null unless its status is `error`. */
      readonly errorKind: "interrupted" | "invalid_input" | "failed" | null });
    readonly startedAt: number | null; readonly finishedAt: number | null }[];
}
export type TraceReasoningEffort = NonNullable<TurnInput["reasoningEffort"]>;

/**
 * How a delegated child ended over one delegation's span of its messages. `unfinished`: the span has no model call, its
 * last one has not finished, or the span could not be read in full.
 */
export interface ChildOutcome {
  readonly outcome: "completed" | "failed" | "cancelled" | "unfinished";
  /** The last call's error, redacted, for `failed` and `cancelled`; null otherwise. */
  readonly error: AdapterFailure | null;
  /** Summed over the span's model calls; null when there are none or the span was not read in full. */
  readonly tokens: TurnTokens | null;
}

export interface CancelResult {
  readonly requested: boolean;
  /** Neither an HTTP acknowledgement nor native idle proves OS-tree shutdown. */
  readonly stopped: boolean;
  readonly reason: "native_ack_only" | "already_absent";
}
export interface DeleteResult {
  readonly deleted: true;
  /** Native records are gone; this is not an OS-process stop certificate. */
  readonly executionStopped: "unconfirmed";
}

export interface ModelWindow {
  readonly id: string;
  readonly context: number;
  readonly input?: number;
  readonly output: number;
  /** Image input capability; omitted leaves the native default (no image input for custom aliases). */
  readonly vision?: boolean;
}
/** Supplied by the metadata owner, not inferred from overflow or model names. */
export interface ModelConfiguration {
  readonly revision: string;
  readonly source: "trusted" | "phase1-simplified";
  readonly models: readonly ModelWindow[];
  readonly compactionReserve?: number;
}
export type AppliedConfig =
  | { readonly status: "applied"; readonly revision: string }
  | { readonly status: "not_applied"; readonly revision: string; readonly reason: "non_disruptive_reload_unavailable" };

/** Where an agent reads project extensions, as workspace-relative names; static for an agent type. */
export interface ProjectExtensionLayout {
  /** The project extension directory, one workspace-root entry. */
  readonly root: string;
  /** The skills directory under `root`; a project skill is `<root>/<skills>/<name>/SKILL.md`. */
  readonly skills: string;
  /** Workspace-root entries holding agent configuration, which the Files API and attachments must not expose. */
  readonly reservedWorkspaceEntries: readonly string[];
}

/**
 * Runtime's serialized transaction over one workspace's extension root, lent to the Adapter for native
 * configuration edits. File system errors thrown inside `run` are translated by Runtime.
 */
export interface ProjectExtensionFiles {
  /** Absolute workspace path. */
  readonly workspace: string;
  /** Absolute path of the layout's extension root. */
  readonly root: string;
  /** Runs `preflight`, then (for writes) a writability check, then `work`, after every earlier transaction. */
  run<T>(write: boolean, work: () => Promise<T>, preflight?: () => Promise<void>): Promise<T>;
  /** Checks that the root and the given subdirectories are ordinary directories and returns the absolute path. */
  directory(parts: readonly string[]): Promise<string>;
  /** Reads a regular file under the root without following links. */
  read(parts: readonly string[], maximum: number): Promise<Buffer>;
  /** Atomically replaces a file directly under the root. */
  replaceFile(name: string, text: string): Promise<void>;
}

/** Skill names the native process reports, split by where it loaded them. */
export interface LoadedSkills {
  /** Loaded from `<root>/<skills>/<name>/SKILL.md` under that same name. */
  readonly managed: readonly string[];
  /** Provided from any other location, such as built-in or profile skills; project skill writes must not shadow them. */
  readonly elsewhere: readonly string[];
}

/** A model call waiting in the local queue: its native session and the user message it answers. */
export interface QueueCall { readonly sessionId: string; readonly messageId: string }
/** The running execution a queued model call belongs to (`AgentAdapter.queueOwners`). */
export interface QueueOwner { readonly handle: ThreadHandle; readonly agentRef: AgentRef; readonly delegated: boolean }

export interface AgentAdapter {
  /** Where this agent reads project extensions; absent when it supports none. */
  readonly extensionLayout?: ProjectExtensionLayout;
  /** The skills the native process actually loaded; never inferred from disk presence. */
  loadedSkills?(): Promise<LoadedSkills>;
  /** Native project MCP configuration translation inside Runtime's workspace transaction; rejects with `ProjectConfigError`. */
  readonly projectMcp?: {
    list(files: ProjectExtensionFiles): Promise<RuntimeMcpPage>;
    put(files: ProjectExtensionFiles, name: string, input: RuntimeMcpUpdate): Promise<void>;
    remove(files: ProjectExtensionFiles, name: string): Promise<void>;
  };
  /** Entry MUST observe this and exit nonzero; no automatic agent restart. */
  readonly failure: Promise<AdapterFailure>;
  start(context: AdapterContext): Promise<AdapterReadiness>;
  readiness(): Promise<AdapterReadiness>;
  createThread(input?: { readonly title?: string }): Promise<ThreadHandle>;
  history(handle: ThreadHandle, options?: { readonly cursor?: HistoryCursor; readonly limit?: number }): Promise<HistoryPage>;
  /** The title the agent generated for the conversation; null while none exists yet. */
  threadTitle(handle: ThreadHandle): Promise<string | null>;
  /** Read an observed message, verifying its native session remains in this root's tree. */
  traceMessage(handle: ThreadHandle, agentRef: AgentRef, messageRef: MessageRef): Promise<TraceMessage>;
  /**
   * How a delegated child of this thread ended over one delegation's span: its messages from `start`, the input the
   * delegation gave it, up to the first of `otherStarts` (the inputs of the child's other delegations) that follows it.
   * Reads at most `maxMessages` messages. Rejects with `not_found` when the child session no longer exists.
   */
  childOutcome(handle: ThreadHandle, childRef: AgentRef, start: MessageRef, otherStarts: readonly MessageRef[],
    maxMessages: number): Promise<ChildOutcome>;
  /** Only the execution lifecycle may abort this signal; never use HTTP disconnect. */
  prompt(handle: ThreadHandle, input: TurnInput, sink: EventSink, signal?: AbortSignal): Promise<TurnOutcome>;
  cancel(handle: ThreadHandle): Promise<CancelResult>;
  /**
   * The running executions that own these model calls, from memory and without a native call: the thread and the
   * agent ref of the session, as the execution's other events carry it, and whether the session is a delegated child.
   * A call is owned when its session belongs to a running execution and its message to that execution's input; calls
   * it does not own, such as one left by an earlier turn of the same session, are absent.
   */
  queueOwners(calls: readonly QueueCall[]): Map<QueueCall, QueueOwner>;
  /** `denial` applies to `deny` only and defaults to the user's. */
  replyApproval(ref: ApprovalRef, decision: ApprovalDecision, denial?: ApprovalDenial): Promise<void>;
  /** Single-use, execution-scoped interaction; Runtime owns persistence and timeout policy. */
  replyQuestion(ref: QuestionRef, reply: QuestionReply): Promise<void>;
  deleteThread(handle: ThreadHandle): Promise<DeleteResult>;
  /**
   * Removes from the thread's native conversation every root message created before `before` (epoch milliseconds), to bound the
   * agent's context; later messages stay. Call only while the thread has no active turn. Resolves false if this agent cannot
   * remove part of a conversation, leaving it whole.
   */
  trimThread?(handle: ThreadHandle, before: number): Promise<boolean>;
  applyModelConfig(config: ModelConfiguration): Promise<AppliedConfig>;
  /** Interrupt stops the old process before draining calls; otherwise active prompts are rejected. */
  reload?(options?: { readonly interrupt?: boolean }): Promise<void>;
  stop(): Promise<void>;
}
