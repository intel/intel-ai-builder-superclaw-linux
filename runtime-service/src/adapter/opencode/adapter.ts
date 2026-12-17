// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AdapterError, nativeErrorFields, nativeFailure, safeFailure } from "../errors";
import { errorFields, logger } from "../../log";
import type { AdapterContext, AdapterFailure, AdapterReadiness, AgentAdapter, AppliedConfig, ApprovalDecision, ApprovalDenial, ApprovalRef,
  AgentRef, CancelResult, ChildOutcome, DeleteResult, EventSink, HistoryCursor, HistoryPage, MessageRef, LoadedSkills, ModelConfiguration, QueueCall, QueueOwner, QuestionRef, QuestionReply, ThreadHandle, TraceMessage, TurnInput, TurnOutcome } from "../types";
import { modelConfigurationKey, nativeConfig, persistentPaths, processEnvironment, type RouterConnection } from "./driver/config";
import { checkModelConfig } from "../model-configuration";
import { CALLBACK_TOKEN_ENV, CALLBACK_URL_ENV, type AgentCallbackChannel } from "./callback";
import { materializePro, type ProProfile } from "./driver/materialize";
import { OpenCodeProcess } from "./driver/process";
import { rootPromptHead } from "./driver/root-prompt";
import { loadedWorkspaceSkills, reportSkills } from "./driver/skills";
import { OPENCODE_EXTENSION_LAYOUT } from "./driver/layout";
import { projectMcp } from "./driver/mcp";
import { prepareProjectDependencies } from "./driver/project-dependencies";
import { attachmentPart } from "./protocol/attachments";
import { OpenCodeClient } from "./protocol/client";
import { Execution } from "./protocol/execution";
import { readHistory, toolContent, toolInput } from "./protocol/history";
import { inputMessageID } from "./protocol/input-id";
import { References } from "./protocol/refs";
import { callError, firstOutputMs, reasoningEffort, spanOutcome, toolFacts } from "./protocol/trace";
import { message, messageModel, messageTokens, object, record, string, text, type NativeEvent, type NativeMessage, type NativeObject } from "./protocol/values";

const log = logger("adapter");
/** Where the plugin reads the first line of the main agent's prompt; set by this Adapter next to the callback address and token. */
export const ROOT_PROMPT_HEAD_ENV = "SC_MEMORY_ROOT_PROMPT_HEAD";
const PLACEHOLDER_TITLE = /^New session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The pin ends the agent loop on a bare rejection, leaving the turn without a reply; a rejection that carries a message
 * reaches the model as the tool's error and the loop goes on, so the agent can tell the user what was not done.
 */
function denialFeedback(denial: ApprovalDenial): string {
  const seconds = denial.by === "timeout" ? Math.round(denial.waitedMs / 1000) : 0;
  const cause = denial.by === "timeout" ? `Nobody answered the approval within ${seconds} second${seconds === 1 ? "" : "s"}, so it was denied. ` : "";
  return `${cause}The action was not performed. Do not retry it or reach the same result another way. ` +
    "Tell the user what was not done and what you already completed, then ask how to continue.";
}

export interface OpenCodeOptions {
  /** A pinned executable; optional prefix arguments are useful for native-source tests. */
  readonly command: readonly [string, ...string[]];
  readonly configDir?: string;
  readonly profile?: ProProfile;
  readonly nativeConfig?: NativeObject;
  readonly router?: RouterConnection;
  readonly modelConfig?: ModelConfiguration;
  /** Explicit deployment/tool inputs only. Ambient env is never spread. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly startupMs?: number;
  readonly shutdownMs?: number;
  /**
   * Where the `sc_schedule` and `sc_memory` tools and the short-term memory plugin call back. Shared by every OpenCode
   * process of one deployment, so a reload keeps the address and the token. Used only if the start context offers
   * schedule or memory operations.
   */
  readonly callbackChannel?: AgentCallbackChannel;
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly extensionLayout = OPENCODE_EXTENSION_LAYOUT;
  readonly projectMcp = projectMcp;
  async loadedSkills(): Promise<LoadedSkills> {
    const { client, workspace } = this.requireNative();
    return loadedWorkspaceSkills(client, workspace);
  }
  readonly failure: Promise<AdapterFailure>;
  private resolveFailure!: (failure: AdapterFailure) => void;
  private fatalError: AdapterError | null = null;
  private running = false;
  private refs?: References;
  private client?: OpenCodeClient;
  private child?: OpenCodeProcess;
  private launching?: Promise<OpenCodeProcess>;
  private started = false;
  private closing = false;
  private stopped?: Promise<void>;
  private stream?: Promise<void>;
  private readonly streamAbort = new AbortController();
  private readonly fatalAbort = new AbortController();
  private queue: Promise<void> = Promise.resolve();
  private queuedEvents = 0;
  private queuedBytes = 0;
  private readonly active = new Map<string, Execution>();
  private readonly uncertain = new Set<string>();
  private readonly canceling = new Map<string, Promise<CancelResult>>();
  private readonly questionCleanup = new Map<string, Set<string>>();
  private readonly deleting = new Set<string>();
  private readonly trimming = new Map<string, Promise<void>>();
  private modelConfig?: ModelConfiguration;
  private workspace?: string;
  private detachCallbacks?: () => void;
  /**
   * The snapshot of the turn running in each root session, which the plugin asks for before every model call of the main
   * agent, and whether it ever asked. A turn the plugin never asked about never had its notes in a model call.
   */
  private readonly snapshots = new Map<string, { readonly text: string; asked: boolean }>();
  /** Whether this process has already been reported as never asking for a snapshot; the wiring does not recover within one process. */
  private snapshotUnusedLogged = false;
  private redact: (value: string, final?: boolean) => string = (value) => value;

  constructor(private readonly options: OpenCodeOptions) {
    this.failure = new Promise((resolve) => { this.resolveFailure = resolve; });
    this.modelConfig = options.modelConfig ? structuredClone(options.modelConfig) : undefined;
    for (const budget of [options.startupMs ?? 30000, options.shutdownMs ?? 5000]) {
      if (!Number.isFinite(budget) || budget <= 0) throw new AdapterError("invalid_input");
    }
  }
  private fail(error: AdapterError): void {
    if (this.closing || this.fatalError) return;
    this.fatalError = error;
    log.error("adapter.failed", { code: error.code, phase: this.running ? "running" : "startup" });
    this.fatalAbort.abort(error);
    this.resolveFailure(error.safe());
  }
  private requireNative(): { client: OpenCodeClient; refs: References; workspace: string } {
    if (!this.client || !this.refs || !this.workspace || this.closing || this.fatalError) throw new AdapterError("not_ready");
    return { client: this.client, refs: this.refs, workspace: this.workspace };
  }
  private enqueue(work: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(work).catch((error: unknown) => {
      this.fail(error instanceof AdapterError ? error : new AdapterError("protocol_error"));
    });
    return this.queue;
  }

  async start(input: AdapterContext): Promise<AdapterReadiness> {
    if (this.started || this.closing) throw new AdapterError("invalid_input");
    this.started = true;
    const deadline = performance.now() + (this.options.startupMs ?? 30000);
    try {
      persistentPaths(input, this.options.configDir); // Validate before any filesystem writes.
      await mkdir(input.home, { recursive: true, mode: 0o700 });
      const context = { ...input, home: await realpath(input.home), workspace: await realpath(input.workspace) };
      const paths = persistentPaths(context, this.options.configDir);
      await Promise.all(Object.values(paths).map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
      if (this.options.profile) {
        await materializePro(this.options.profile, paths.config, paths.cache, join(paths.xdgConfig, "opencode"));
        await prepareProjectDependencies(context.workspace, this.options.profile.dependencies);
      }
      this.refs = new References(context);
      this.workspace = context.workspace;
      const credentials = { username: "opencode", password: randomBytes(32).toString("base64url") };
      // The agent can read the callback token from its environment too, so it is redacted like the other credentials.
      const secrets = [credentials.password, this.options.router?.dataKey, this.options.callbackChannel?.token].filter((value): value is string => !!value);
      this.redact = (value, final = true) => {
        let end = final ? value.length : Math.max(0, value.length - Math.max(...secrets.map((secret) => secret.length - 1), 0));
        // Do not split a known secret at the streaming boundary.
        for (const secret of secrets) {
          const at = value.lastIndexOf(secret, end);
          if (at >= 0 && at < end && at + secret.length > end) end = at;
        }
        let result = value.slice(0, end);
        for (const secret of secrets) result = result.split(secret).join("[REDACTED]");
        return result;
      };
      const config = nativeConfig(context, this.options.nativeConfig ?? {}, this.options.router, this.modelConfig);
      const channel = this.options.callbackChannel;
      const callback: Record<string, string> = {};
      if (channel && (input.schedules || input.memory)) {
        callback[CALLBACK_URL_ENV] = channel.listen();
        callback[CALLBACK_TOKEN_ENV] = channel.token;
        if (input.memory) {
          const head = await this.rootPromptHead(paths.config);
          if (head !== undefined) callback[ROOT_PROMPT_HEAD_ENV] = head;
        }
        this.detachCallbacks = channel.attach({ resolve: (session) => this.sessionCaller(session), schedules: input.schedules, memory: input.memory,
          snapshot: (session) => this.askedSnapshot(session) });
      }
      const env = processEnvironment(context, paths, config, credentials, { ...this.options.environment, ...callback });
      if (this.closing) throw new AdapterError("execution_interrupted");
      this.launching = OpenCodeProcess.launch(this.options.command, context.workspace, env, Math.max(1, deadline - performance.now()), this.streamAbort.signal);
      this.child = await this.launching;
      if (this.closing) throw new AdapterError("execution_interrupted");
      void this.child.exited.then(() => this.fail(new AdapterError("process_exited")));
      this.client = new OpenCodeClient(await this.child.address, context.workspace, credentials);
      let health: AdapterReadiness = { ready: false, reason: new AdapterError("not_ready").safe() };
      while (performance.now() < deadline) {
        if (this.closing) throw new AdapterError("execution_interrupted");
        if (this.fatalError) throw this.fatalError;
        health = await this.health(250);
        if (health.ready) break;
        await Bun.sleep(25);
      }
      if (!health.ready) throw new AdapterError("startup_timeout");
      let connected!: () => void;
      const ready = new Promise<void>((resolve) => { connected = resolve; });
      this.stream = this.pump(connected);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort!: () => void;
      try {
        await Promise.race([ready, new Promise<never>((_, reject) => {
          abort = () => reject(this.fatalError ?? new AdapterError("execution_interrupted"));
          this.fatalAbort.signal.addEventListener("abort", abort, { once: true });
          if (this.fatalAbort.signal.aborted) abort();
        }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AdapterError("startup_timeout")), Math.max(1, deadline - performance.now())); })]);
      } finally { clearTimeout(timer); this.fatalAbort.signal.removeEventListener("abort", abort); }
      this.running = true;
      log.info("adapter.ready", { version: health.ready ? health.version : undefined });
      // Diagnostic only: it neither delays readiness nor fails startup.
      void reportSkills(this.client, context.workspace);
      return health;
    } catch (error) {
      const failure = error instanceof AdapterError ? error : new AdapterError("startup_failed");
      this.fail(failure);
      await this.stop();
      throw failure;
    }
  }
  /**
   * The first line of the main agent's prompt, which the plugin tells the main agent's model calls by; undefined, with a
   * warning, when it cannot be read, and the plugin then adds no snapshot in this process.
   */
  private async rootPromptHead(configDir: string): Promise<string | undefined> {
    const root = this.options.profile ? await rootPromptHead(configDir) : { reason: "no_profile" as const };
    if ("head" in root) return root.head;
    log.warn("memory.root_prompt_unresolved", { reason: root.reason });
    return undefined;
  }
  /** The snapshot of the turn running in a root session, noting that the plugin asked; null for any other session. */
  private askedSnapshot(session: string): string | null {
    const given = this.snapshots.get(session);
    if (given === undefined) return null;
    given.asked = true;
    return given.text;
  }
  /**
   * A completed turn made at least one model call of the main agent, so the plugin must have asked for the snapshot the
   * turn was given. When it did not, the plugin no longer recognises those calls -- the main agent's prompt line, the
   * assembly of the first system content, or the order of the `pro` plugins changed -- and the notes reach no model call
   * while writing them goes on working. Nothing else reports this, so say it once for this process.
   */
  private checkSnapshotUsed(root: string): void {
    if (this.snapshotUnusedLogged || this.snapshots.get(root)?.asked !== false) return;
    this.snapshotUnusedLogged = true;
    log.warn("memory.snapshot_unused", {});
  }
  /** The thread of a session's root, and whether the session is a delegated one below it (a subagent's). */
  private async sessionCaller(session: string): Promise<{ thread: ThreadHandle; delegated: boolean } | null> {
    const { client, refs } = this.requireNative();
    let current = session;
    // A subagent can delegate further, within the depth the profile allows.
    for (let depth = 0; depth < 32; depth++) {
      let info: NativeObject;
      try { info = record((await client.json("GET", `/session/${encodeURIComponent(current)}`)).value); }
      catch (error) { if (error instanceof AdapterError && error.code === "not_found") return null; throw error; }
      if (info.id !== current) return null;
      if (typeof info.parentID !== "string") return { thread: refs.thread(current), delegated: current !== session };
      current = info.parentID;
    }
    return null;
  }
  private async health(timeoutMs = 1000): Promise<AdapterReadiness> {
    if (!this.client || !this.child?.alive || this.closing || this.fatalError) {
      return { ready: false, reason: (this.fatalError ?? new AdapterError("not_ready")).safe() };
    }
    try {
      const info = record((await this.client.json("GET", "/global/health", undefined, timeoutMs)).value);
      if (info.healthy !== true) throw new AdapterError("protocol_error");
      return { ready: true, version: typeof info.version === "string" ? info.version : null };
    } catch (error) { return { ready: false, reason: safeFailure(error) }; }
  }
  readiness(): Promise<AdapterReadiness> { return this.health(); }

  private async pump(connected: () => void): Promise<void> {
    try {
      if (!this.client) throw new AdapterError("not_ready");
      let handshake = false;
      for await (const event of this.client.events(this.streamAbort.signal)) {
        if (event.type === "server.connected") { handshake = true; connected(); continue; }
        if (!handshake) throw new AdapterError("protocol_error");
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (++this.queuedEvents > 4096 || (this.queuedBytes += bytes) > 16 * 1024 * 1024) throw new AdapterError("event_stream_lost");
        // Keep reading while native translation or a Runtime sink is awaiting work.
        void this.enqueue(async () => {
          try { await this.dispatch(event); }
          finally { this.queuedEvents--; this.queuedBytes -= bytes; }
        });
      }
      this.fail(new AdapterError("event_stream_lost"));
    } catch (error) {
      this.fail(error instanceof AdapterError && error.code === "protocol_error" ? error : new AdapterError("event_stream_lost"));
    }
  }
  queueOwners(calls: readonly QueueCall[]): Map<QueueCall, QueueOwner> {
    const owners = new Map<QueueCall, QueueOwner>();
    const refs = this.refs;
    if (!refs || this.closing || this.fatalError) return owners;
    for (const call of calls) {
      const session = call.sessionId;
      const execution = this.findOwner(session);
      if (!execution || execution.deleting) continue;
      // The root's first call can come before its input's event; any other message must be one this execution holds.
      const root = session === execution.root;
      if (!(root && call.messageId === execution.inputID) && !execution.hasMessage(session, call.messageId)) continue;
      owners.set(call, { handle: refs.thread(execution.root), agentRef: refs.agent(session), delegated: !root });
    }
    return owners;
  }
  private findOwner(session: string): Execution | undefined {
    return this.active.get(session) ?? [...this.active.values()].find((item) => item.sessions.has(session));
  }
  private async dispatch(event: NativeEvent): Promise<void> {
    if (this.closing || this.fatalError) return;
    const p = event.properties;
    const info = object(p.info), part = object(p.part);
    const session = text(info?.sessionID ?? part?.sessionID ?? p.sessionID ?? (event.type === "session.created" ? info?.id : undefined));
    if (!session) return;
    // parentID proves the deletion tree, not which current input owns a child.
    // Only an eligible task part below authorizes a child's subsequent input events.
    const execution = this.findOwner(session);
    if (!execution?.accepting || execution.deleting) return;
    if (part && typeof part.messageID === "string" && !execution.hasMessage(session, part.messageID) && this.client) {
      const native = message((await this.client.json("GET", `/session/${encodeURIComponent(session)}/message/${encodeURIComponent(part.messageID)}`)).value);
      await execution.info(native.info);
    }
    await execution.event(event);
    // Without this, history read before the turn ends would show a compaction's continuation prompt as a user message.
    for (const { session: owner, id } of execution.adopted.splice(0)) {
      if (!this.client) break;
      await execution.ingest(message((await this.client.json("GET",
        `/session/${encodeURIComponent(owner)}/message/${encodeURIComponent(id)}`)).value));
    }
    if (part) await this.taskChild(execution, part, true);
    if (execution.cancelRequested && !execution.deleting && (event.type === "session.created" ||
      (event.type === "message.updated" && info?.role === "user" && info.id === execution.inputID) ||
      (event.type === "session.status" && object(p.status)?.type === "busy") || event.type === "question.asked")) {
      // An earlier abort may have beaten native runner registration. The latch wins.
      void this.cancel(this.refsHandle(execution.root)).catch(() => undefined);
    }
  }
  private refsHandle(root: string): ThreadHandle { return this.requireNative().refs.thread(root); }
  private async taskChild(execution: Execution, part: NativeObject, stream = false): Promise<void> {
    if (part.type !== "tool" || part.tool !== "task" || !stream || !this.client) return;
    const parent = string(part.sessionID), mid = string(part.messageID);
    if (!execution.eligibleMessage(parent, mid)) return;
    const state = object(part.state), metadata = object(state?.metadata);
    const child = metadata?.sessionId;
    if (typeof child !== "string") return;
    // Experimental background injection lacks a durable input association on this pin.
    if (metadata?.parentSessionId !== parent || metadata.background === true) throw new AdapterError("protocol_error");
    const owner = this.findOwner(child);
    if (owner && owner !== execution) throw new AdapterError("protocol_error");
    if (!execution.sessions.has(child)) {
      const info = record((await this.client.json("GET", `/session/${encodeURIComponent(child)}`)).value);
      if (info.id !== child || info.parentID !== parent) throw new AdapterError("protocol_error");
    }
    await execution.register(child, parent, this.requireNative().refs.call(parent, `${mid}:${string(part.callID)}`),
      state?.status === "completed" || state?.status === "error", this.requireNative().refs.message(parent, mid));
  }

  async createThread(input: { readonly title?: string } = {}): Promise<ThreadHandle> {
    const { client, refs } = this.requireNative();
    if (input.title !== undefined && (typeof input.title !== "string" || !input.title.length)) throw new AdapterError("invalid_input");
    const info = record((await client.json("POST", "/session", input)).value);
    if (info.parentID) throw new AdapterError("protocol_error");
    return refs.thread(string(info.id));
  }
  async threadTitle(handle: ThreadHandle): Promise<string | null> {
    const { client, refs } = this.requireNative();
    const session = refs.session(handle);
    if (this.deleting.has(session)) throw new AdapterError("deleting");
    const { title } = record((await client.json("GET", `/session/${encodeURIComponent(session)}`)).value);
    // OpenCode names a new session "New session - <ISO time>" until its title agent replaces it.
    return typeof title === "string" && title.length && !PLACEHOLDER_TITLE.test(title) ? this.redact(title) : null;
  }
  history(handle: ThreadHandle, options?: { readonly cursor?: HistoryCursor; readonly limit?: number }): Promise<HistoryPage> {
    const { client, refs } = this.requireNative();
    const session = refs.session(handle);
    if (this.deleting.has(session)) throw new AdapterError("deleting");
    return readHistory(client, refs, session, this.redact, options);
  }

  async traceMessage(handle: ThreadHandle, agentRef: AgentRef, messageRef: MessageRef): Promise<TraceMessage> {
    const { client, refs } = this.requireNative();
    const root = refs.session(handle);
    const { session, id } = refs.messageTarget(messageRef);
    if (refs.agentSession(agentRef) !== session || this.deleting.has(root)) throw new AdapterError("invalid_handle");
    await this.checkInTree(client, root, session);
    const native = message((await client.json("GET", `/session/${encodeURIComponent(session)}/message/${encodeURIComponent(id)}`)).value);
    if (native.info.id !== id || native.info.sessionID !== session || native.info.summary === true ||
        (native.info.role !== "user" && native.info.role !== "assistant")) throw new AdapterError("protocol_error");
    const createdAt = object(native.info.time)?.created;
    if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new AdapterError("protocol_error");
    const timestamp = (value: unknown): number | null =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const parts: TraceMessage["parts"][number][] = [];
    for (const part of native.parts) {
      const time = object(part.type === "tool" ? object(part.state)?.time : part.time);
      const startedAt = timestamp(time?.start);
      const end = timestamp(time?.end);
      const finishedAt = startedAt !== null && end !== null && end >= startedAt ? end : null;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ ref: refs.part(session, string(part.id)), content: { type: "text", text: this.redact(part.text) }, startedAt, finishedAt });
      }
      const tool = toolContent(session, id, part, refs, this.redact);
      if (tool) parts.push({ ref: refs.part(session, string(part.id)),
        content: { ...tool, input: toolInput(part, this.redact), ...toolFacts(part) }, startedAt, finishedAt });
    }
    const assistant = native.info.role === "assistant";
    return { role: native.info.role, createdAt, parts,
      model: assistant ? messageModel(native.info) : null, tokens: assistant ? messageTokens(native.info) : null,
      finishReason: assistant && typeof native.info.finish === "string" && native.info.finish ? native.info.finish : null,
      callError: assistant ? callError(native.info, this.redact) : null,
      reasoningEffort: assistant ? reasoningEffort(native.info) : null,
      firstOutputMs: assistant ? firstOutputMs(native.info, native.parts) : null };
  }

  async childOutcome(handle: ThreadHandle, childRef: AgentRef, start: MessageRef, otherStarts: readonly MessageRef[],
    maxMessages: number): Promise<ChildOutcome> {
    const { client, refs } = this.requireNative();
    const root = refs.session(handle);
    const child = refs.agentSession(childRef);
    const first = refs.messageTarget(start);
    const others = new Set(otherStarts.map((ref) => {
      const target = refs.messageTarget(ref);
      if (target.session !== child) throw new AdapterError("invalid_handle");
      return target.id;
    }));
    if (child === root || first.session !== child || this.deleting.has(root)) throw new AdapterError("invalid_handle");
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1) throw new AdapterError("invalid_input");
    await this.checkInTree(client, root, child);
    // Newest first: the span runs from the start message to the newest message or the next delegation's start.
    let read: NativeMessage[] = [];
    let before: string | undefined;
    while (read.length < maxMessages) {
      const query = new URLSearchParams({ limit: String(Math.min(100, maxMessages - read.length)), ...(before ? { before } : {}) });
      const response = await client.json("GET", `/session/${encodeURIComponent(child)}/message?${query}`);
      if (!Array.isArray(response.value)) throw new AdapterError("protocol_error");
      const items = response.value.map(message);
      if (items.some((item) => item.info.sessionID !== child)) throw new AdapterError("protocol_error");
      const from = items.findIndex((item) => item.info.id === first.id);
      if (from >= 0) {
        const span = [...items.slice(from), ...read];
        const end = span.findIndex((item, index) => index > 0 && others.has(string(item.info.id)));
        return spanOutcome(end < 0 ? span : span.slice(0, end), this.redact);
      }
      read = [...items, ...read];
      const next = response.headers.get("x-next-cursor");
      if (!next) break;
      if (next === before) throw new AdapterError("protocol_error");
      before = next;
    }
    return { outcome: "unfinished", error: null, tokens: null };
  }

  /** A native reference encodes a session, not authorization to read arbitrary sessions: it must descend from the root. */
  private async checkInTree(client: OpenCodeClient, root: string, session: string): Promise<void> {
    let ancestor = session;
    const visited = new Set<string>();
    while (ancestor !== root) {
      if (visited.has(ancestor) || visited.size >= 1024) throw new AdapterError("invalid_handle");
      visited.add(ancestor);
      const info = record((await client.json("GET", `/session/${encodeURIComponent(ancestor)}`)).value);
      if (info.id !== ancestor || typeof info.parentID !== "string") throw new AdapterError("invalid_handle");
      ancestor = info.parentID;
    }
  }

  async prompt(handle: ThreadHandle, input: TurnInput, sink: EventSink, signal?: AbortSignal): Promise<TurnOutcome> {
    const { client, refs, workspace } = this.requireNative();
    const root = refs.session(handle);
    const attached = attachmentPart(workspace, input.attachments ?? []);
    // An attachment-only turn still sends its (empty) text part: OpenCode generates the thread title only from a user
    // message that has a non-synthetic part, and the attachment reference part is synthetic.
    if (typeof input.text !== "string" || (!input.text.trim() && !attached)) throw new AdapterError("invalid_input");
    // A trim in progress removes messages the model would read; the next turn starts once it is done. The state checks follow the wait.
    const trim = this.trimming.get(root);
    if (trim) await trim;
    if (this.deleting.has(root)) throw new AdapterError("deleting");
    // A root whose earlier POST has no trusted result may still be running natively; it stays
    // quarantined until the native process is replaced. Report that distinctly from real activity.
    if (this.uncertain.has(root)) throw new AdapterError("native_state_unknown");
    if (this.active.has(root) || this.canceling.has(root) || this.questionCleanup.has(root)) throw new AdapterError("busy"); // Native POST would join the same runner.
    // Without a router the Adapter itself disabled every native provider (`enabled_providers: []`),
    // so the request cannot run. Fail from our own configuration instead of sending it and reading a
    // generic native 500, which would quarantine the conversation as an unknown native state.
    if (!this.options.router) {
      return { status: "failed", error: new AdapterError("provider_unset").safe(), reply: "", usage: { correlations: [], complete: false } };
    }
    // Only ready aliases carry LRM windows; a declared-but-unready alias would fail mid-turn at LRM.
    // OpenCode titles a conversation with this model too: alias IDs must avoid its small-model name hints (flash, nano, haiku, mini).
    const window = this.modelConfig?.models.find((model) => model.id === input.model);
    if (!window) throw new AdapterError("model_unavailable");
    const router = this.options.router;
    const inputID = inputMessageID();
    const execution = new Execution(root, inputID, refs, sink, this.redact, workspace, window.input ?? window.context);
    this.active.set(root, execution);
    if (input.memory) this.snapshots.set(root, { text: input.memory, asked: false });
    let sent = false;
    let nativeSettled = false;
    const abort = (): void => {
      if (this.active.get(root) !== execution) return;
      execution.cancelRequested = true;
      void this.cancel(handle).catch((error: unknown) => { log.warn("adapter.cancel_failed", errorFields(error)); });
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) throw new AdapterError("execution_interrupted");
      const info = record((await client.json("GET", `/session/${encodeURIComponent(root)}`)).value);
      if (info.id !== root || info.parentID) throw new AdapterError("invalid_handle");
      if (execution.cancelRequested || signal?.aborted || execution.deleting || this.closing) throw new AdapterError("execution_interrupted");
      sent = true;
      const response = await client.json("POST", `/session/${encodeURIComponent(root)}/message`, {
        messageID: inputID, model: { providerID: router.providerID, modelID: input.model },
        ...(input.reasoningEffort === undefined ? {} : { variant: input.reasoningEffort }),
        // Adapter-owned metadata consumed by the pro plugin, not model guidance or a user-controlled input field.
        parts: [{ type: "text", text: input.text.trim() ? input.text : "", ...(input.unattended === true ? { metadata: { superclaw_unattended: true } } : {}) },
          ...(attached ? [attached] : [])],
      }, 0, this.fatalAbort.signal);
      const final = message(response.value);
      // A failed compaction ends the native prompt on its errored summary; the runner is idle and the turn fails.
      const failedSummary = final.info.sessionID === root && final.info.role === "assistant" && final.info.summary === true &&
        Boolean(final.info.error);
      if (!failedSummary && (final.info.sessionID !== root || typeof final.info.parentID !== "string" ||
          final.info.role !== "assistant" || final.info.summary === true)) {
        throw new AdapterError("incomplete_reply");
      }
      execution.settle();
      if (execution.deleting || this.closing) {
        // Deletion deliberately suppresses SSE. A matched native response can settle
        // cancellation, but must never wait on a completion frame we chose to discard.
        nativeSettled = failedSummary || execution.ownsFinalParent(final.info);
        throw new AdapterError("execution_interrupted");
      }
      // A completed assistant update is a stream ordering barrier, NOT an OS stop proof.
      // It is published after the preceding tool/text/compaction events on this pin.
      if (failedSummary) {
        if (!await execution.failedSummaryObserved(string(final.info.id), this.fatalAbort.signal)) throw new AdapterError("incomplete_reply");
      } else {
        await execution.finalObserved(string(final.info.id), this.fatalAbort.signal);
        if (!execution.matchesFinal(final.info)) throw new AdapterError("incomplete_reply");
      }
      nativeSettled = true;
      if (execution.deleting || this.closing) throw new AdapterError("execution_interrupted");
      await this.enqueue(async () => {
        await this.reconcile(execution);
        if (!failedSummary) await execution.ingest(final);
        await execution.finish();
      });
      await execution.delivered(this.fatalAbort.signal);
      if (this.fatalError) throw this.fatalError;
      if (execution.deleting || this.closing) throw new AdapterError("execution_interrupted");
      if (execution.sinkError) return { status: "interrupted", reply: execution.partialReply(), usage: execution.usage, tokens: execution.tokens(false), error: execution.sinkError };
      const error = final.info.error ? nativeFailure(final.info.error) : null;
      const model = messageModel(final.info);
      if (error) log.warn("adapter.native_error", { ...nativeErrorFields(final.info.error), mapped: error.code });
      const reply = this.redact(final.parts.filter((part) => part.type === "text").map((part) => text(part.text)).join("\n"));
      if (error) return { status: error.code === "execution_interrupted" ? "interrupted" : "failed",
        error: { ...error, message: this.redact(error.message) }, reply, usage: execution.usage, model, tokens: execution.tokens(false) };
      if (final.info.finish === "length") throw new AdapterError("generation_budget_exceeded");
      if (final.info.finish !== "stop" || !reply.length) throw new AdapterError("incomplete_reply");
      this.checkSnapshotUsed(root);
      return { status: "completed", reply, usage: execution.usage, model, tokens: execution.tokens(true) };
    } catch (error) {
      if (sent && !nativeSettled) this.uncertain.add(root);
      execution.settle();
      await this.enqueue(() => execution.finish());
      await execution.delivered(this.fatalAbort.signal);
      const safe = safeFailure(this.fatalError ?? (sent && error instanceof AdapterError && error.httpStatus !== undefined ? new AdapterError("execution_failed") : error));
      // A lost/invalid synchronous result cannot prove its native runner is idle.
      // Keep this root unavailable until native process replacement.
      if (safe.code === "event_stream_lost") this.fail(new AdapterError("event_stream_lost"));
      const interrupted = ["execution_interrupted", "event_stream_lost", "process_exited", "request_timeout", "event_delivery_failed", "transport_failed", "protocol_error"].includes(safe.code);
      return { status: interrupted ? "interrupted" : "failed", error: safe, reply: execution.partialReply(), usage: execution.usage, tokens: execution.tokens(false) };
    } finally {
      signal?.removeEventListener("abort", abort);
      await this.canceling.get(root)?.catch(() => undefined);
      execution.close();
      if (execution.cancelRequested && !this.closing) this.retainQuestionCleanup(root, execution);
      this.active.delete(root);
      this.snapshots.delete(root);
    }
  }

  private async reconcile(execution: Execution): Promise<void> {
    if (!this.client || execution.deleting || this.closing) return;
    for (const session of execution.sessions.keys()) {
      let before: string | undefined;
      const pages: NativeMessage[][] = [];
      for (let n = 0; n < 100; n++) {
        const query = new URLSearchParams({ limit: "100", ...(before ? { before } : {}) });
        const response = await this.client.json("GET", `/session/${encodeURIComponent(session)}/message?${query}`);
        if (!Array.isArray(response.value)) throw new AdapterError("protocol_error");
        const items = response.value.map(message);
        pages.unshift(items);
        const next = response.headers.get("x-next-cursor");
        if (!next || items.some((item) => session === execution.root ? item.info.id === execution.inputID : Number(object(item.info.time)?.created) < execution.startedAt)) break;
        if (next === before || n === 99) throw new AdapterError("protocol_error");
        before = next;
      }
      for (const item of pages.flat()) {
        if (item.info.sessionID !== session) throw new AdapterError("protocol_error");
        await execution.ingest(item);
        for (const part of item.parts) await this.taskChild(execution, part);
      }
    }
  }

  private async tree(root: string): Promise<string[]> {
    const { client } = this.requireNative();
    const queue = [root, ...this.active.get(root)?.sessions.keys() ?? []];
    const seen = new Set<string>();
    const existing: string[] = [];
    for (const session of queue) {
      if (seen.has(session)) continue;
      if (seen.size >= 1024) throw new AdapterError("protocol_error");
      seen.add(session);
      let value: unknown;
      try { value = (await client.json("GET", `/session/${encodeURIComponent(session)}/children`)).value; }
      catch (error) { if (error instanceof AdapterError && error.code === "not_found") continue; throw error; }
      if (!Array.isArray(value)) throw new AdapterError("protocol_error");
      existing.push(session);
      for (const child of value) {
        const info = record(child);
        if (info.parentID !== session) throw new AdapterError("protocol_error");
        queue.push(string(info.id));
      }
    }
    return existing;
  }
  cancel(handle: ThreadHandle): Promise<CancelResult> {
    const { refs } = this.requireNative();
    const root = refs.session(handle);
    const execution = this.active.get(root);
    if (execution) {
      execution.cancelRequested = true;
      execution.questions.closeAll("canceled");
    }
    this.retainQuestionCleanup(root, execution);
    const previous = this.canceling.get(root);
    if (previous) return previous;
    const pending = this.cancelTree(root).finally(() => this.canceling.delete(root));
    this.canceling.set(root, pending);
    return pending;
  }
  private retainQuestionCleanup(root: string, execution?: Execution): void {
    const ids = execution?.questions.takeCancellations() ?? [];
    if (!ids.length) return;
    const pending = this.questionCleanup.get(root) ?? new Set<string>();
    for (const id of ids) pending.add(id);
    this.questionCleanup.set(root, pending);
  }
  private async cancelTree(root: string): Promise<CancelResult> {
    const { client } = this.requireNative();
    const execution = this.active.get(root);
    let requested = false;
    const known = new Set<string>();
    // Re-scan because a task may have created a child during the first abort wave.
    for (let wave = 0; wave < 3; wave++) {
      const sessions = (await this.tree(root)).filter((session) => !known.has(session));
      for (const session of sessions.reverse()) {
        known.add(session);
        try {
          if ((await client.json("POST", `/session/${encodeURIComponent(session)}/abort`)).value !== true) throw new AdapterError("protocol_error");
          requested = true;
        } catch (error) { if (!(error instanceof AdapterError && error.code === "not_found")) throw error; }
      }
      // This pin can leave a question deferred registered after abort. Dismiss only
      // this execution's observed, owned requests, never invent answers or race an in-flight reply.
      // Ownership moves to this Adapter queue before any I/O. Failed and unattempted
      // IDs survive Execution teardown for an explicit cancel/delete retry.
      this.retainQuestionCleanup(root, execution);
      const questions = [...this.questionCleanup.get(root) ?? []];
      for (const id of questions) {
        try {
          if ((await client.json("POST", `/question/${encodeURIComponent(id)}/reject`)).value !== true) throw new AdapterError("protocol_error");
          requested = true;
        } catch (error) { if (!(error instanceof AdapterError && error.code === "not_found")) throw error; }
        this.questionCleanup.get(root)?.delete(id);
      }
      if (this.questionCleanup.get(root)?.size === 0) this.questionCleanup.delete(root);
      if (!sessions.length && !questions.length) break;
    }
    return { requested, stopped: false, reason: requested ? "native_ack_only" : "already_absent" };
  }

  async replyApproval(ref: ApprovalRef, decision: ApprovalDecision, denial: ApprovalDenial = { by: "user" }): Promise<void> {
    const { client, refs } = this.requireNative();
    if (!["once", "always", "deny"].includes(decision)) throw new AdapterError("invalid_input");
    const { root, session, id } = refs.permission(ref);
    const execution = this.active.get(root);
    const pending = execution?.approvals.get(ref);
    if (!execution || execution.deleting || !pending || pending.answering || pending.session !== session || pending.id !== id) throw new AdapterError("approval_closed");
    pending.answering = true;
    try {
      const body = decision === "deny" ? { reply: "reject", message: denialFeedback(denial) } : { reply: decision };
      if ((await client.json("POST", `/permission/${encodeURIComponent(id)}/reply`, body)).value !== true) throw new AdapterError("protocol_error");
      // A sink may answer an approval immediately. Do not await its own queue.
      await execution.closeApproval(ref, decision);
    } catch (error) {
      pending.answering = false;
      if (error instanceof AdapterError && error.code === "not_found") throw new AdapterError("approval_closed");
      throw error;
    }
  }

  async replyQuestion(ref: QuestionRef, reply: QuestionReply): Promise<void> {
    const { client, refs } = this.requireNative();
    const target = refs.questionTarget(ref);
    const execution = this.active.get(target.root);
    if (!execution || execution.inputID !== target.input || execution.deleting || execution.cancelRequested || !execution.accepting) {
      throw new AdapterError("question_closed");
    }
    const claimed = execution.questions.claim(ref, reply);
    try {
      // A rejection is sent as an answer that says why nobody answered (see `rejectionAnswer`), so the agent goes on.
      if ((await client.json("POST", `/question/${encodeURIComponent(claimed.id)}/reply`, { answers: claimed.answers })).value !== true) {
        throw new AdapterError("protocol_error");
      }
      // Like approvals, immediate answers from inside the sink must not await their own queue.
      execution.questions.close(ref, reply.decision === "answer" ? "answered" : "rejected");
    } catch (error) {
      const absent = error instanceof AdapterError && error.code === "not_found";
      if (absent) {
        execution.questions.close(ref, "execution_ended");
        throw new AdapterError("question_closed");
      }
      execution.questions.unconfirmed(ref);
      if (execution.cancelRequested && this.active.get(target.root) === execution) void this.cancel(refs.thread(target.root)).catch(() => undefined);
      throw error;
    }
  }

  async deleteThread(handle: ThreadHandle): Promise<DeleteResult> {
    const { client, refs } = this.requireNative();
    const root = refs.session(handle);
    if (this.deleting.has(root)) throw new AdapterError("deleting");
    if (this.uncertain.has(root)) throw new AdapterError("deletion_unconfirmed");
    this.deleting.add(root);
    const execution = this.active.get(root);
    if (execution) execution.deleting = true;
    try {
      const sessions = await this.tree(root);
      await this.cancel(handle);
      if (execution) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([execution.settled, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new AdapterError("deletion_unconfirmed")), this.options.shutdownMs ?? 5000);
          })]);
        } finally { clearTimeout(timer); }
        execution.questions.closeAll("execution_ended", true);
        this.retainQuestionCleanup(root, execution);
        if (this.questionCleanup.has(root)) await this.cancel(handle);
      }
      if (this.uncertain.has(root)) throw new AdapterError("deletion_unconfirmed");
      const all = new Set([...sessions, ...await this.tree(root)].reverse());
      for (const session of all) {
        try {
          if ((await client.json("DELETE", `/session/${encodeURIComponent(session)}`)).value !== true) throw new AdapterError("protocol_error");
        } catch (error) { if (!(error instanceof AdapterError && error.code === "not_found")) throw error; }
      }
      for (const session of all) {
        try { await client.json("GET", `/session/${encodeURIComponent(session)}`); }
        catch (error) { if (error instanceof AdapterError && error.code === "not_found") continue; throw error; }
        throw new AdapterError("deletion_unconfirmed");
      }
      this.uncertain.delete(root);
      return { deleted: true, executionStopped: "unconfirmed" };
    } finally { this.deleting.delete(root); }
  }

  /**
   * Deletes the root session's messages created before `before`. A turn's messages all come after its prompt, so cutting at a
   * kept turn's start never splits a turn, nor a compaction marker from its summary. Subagent sessions are left alone: they are
   * not in the root's context.
   */
  async trimThread(handle: ThreadHandle, before: number): Promise<boolean> {
    const { refs } = this.requireNative();
    const root = refs.session(handle);
    if (this.deleting.has(root)) throw new AdapterError("deleting");
    if (this.uncertain.has(root)) throw new AdapterError("native_state_unknown");
    if (this.active.has(root) || this.trimming.has(root)) throw new AdapterError("busy");
    const trim = this.removeMessagesBefore(root, before);
    // A prompt for this root waits for the trim to settle; how it ended is reported to the caller of trimThread, not to the prompt.
    this.trimming.set(root, trim.then(() => undefined, () => undefined));
    try { return await trim; } finally { this.trimming.delete(root); }
  }

  private async removeMessagesBefore(root: string, before: number): Promise<boolean> {
    const { client } = this.requireNative();
    // Collected before deleting anything: removing messages may move the cursor of the pages still to read.
    const older: { id: string; created: number }[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const query = new URLSearchParams({ limit: "100", ...(cursor === null ? {} : { before: cursor }) });
      const response = await client.json("GET", `/session/${encodeURIComponent(root)}/message?${query}`);
      if (!Array.isArray(response.value)) throw new AdapterError("protocol_error");
      for (const item of response.value.map(message)) {
        const created = object(item.info.time)?.created;
        if (item.info.sessionID !== root || typeof created !== "number") throw new AdapterError("protocol_error");
        if (created < before) older.push({ id: string(item.info.id), created });
      }
      cursor = response.headers.get("x-next-cursor");
      if (!cursor) break;
    }
    if (cursor) throw new AdapterError("protocol_error");
    // Oldest first: if a delete fails midway, what remains is still one unbroken run of messages ending at the cut, never a gap.
    older.sort((a, b) => a.created - b.created);
    for (const { id } of older) {
      if (this.deleting.has(root)) throw new AdapterError("deleting");
      try {
        if ((await client.json("DELETE", `/session/${encodeURIComponent(root)}/message/${encodeURIComponent(id)}`)).value !== true) {
          throw new AdapterError("protocol_error");
        }
      } catch (error) { if (!(error instanceof AdapterError && error.code === "not_found")) throw error; }
    }
    return true;
  }

  async applyModelConfig(config: ModelConfiguration): Promise<AppliedConfig> {
    checkModelConfig(config);
    if (!this.started) {
      this.modelConfig = structuredClone(config);
      return { status: "applied", revision: config.revision };
    }
    this.requireNative();
    if (modelConfigurationKey(config) === modelConfigurationKey(this.modelConfig)) {
      this.modelConfig = structuredClone(config);
      return { status: "applied", revision: config.revision };
    }
    // Pinned PATCH /config disposes active runners. Never use it as a hot reload.
    return { status: "not_applied", revision: config.revision, reason: "non_disruptive_reload_unavailable" };
  }

  stop(): Promise<void> {
    this.stopped ??= this.shutdown();
    return this.stopped;
  }
  private async shutdown(): Promise<void> {
    this.closing = true;
    this.detachCallbacks?.();
    this.fatalAbort.abort(new AdapterError("execution_interrupted"));
    for (const execution of this.active.values()) execution.deleting = true;
    this.streamAbort.abort();
    this.client?.close();
    const child = this.child ?? await this.launching?.catch(() => undefined);
    await child?.stop(this.options.shutdownMs ?? 5000);
    await this.stream;
    await this.queue;
    this.questionCleanup.clear();
  }
}
