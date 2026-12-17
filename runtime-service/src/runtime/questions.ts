// SPDX-License-Identifier: Apache-2.0
// Questions the agent asks during a turn: Runtime-owned public state, answers, rejection and expiry.
// Held in memory only: a question exists only while its turn runs in this process, and a restart ends every such turn.
import { randomUUID } from "node:crypto";
import type { QuestionReply, RuntimeQuestion, RuntimeQuestionReplyRequest } from "@superclaw/contracts";
import { AdapterError } from "../adapter/errors";
import type { AdapterEvent, AgentAdapter, AgentRef, QuestionPrompt, QuestionRef, QuestionResolution } from "../adapter/types";
import { errorFields, logger, type LogFields } from "../log";
import type { RuntimeEvents } from "./events";
import { limitValue } from "./limits";

const log = logger("runtime");
const RETRY_MS = 1000;
const copyPrompts = (questions: readonly QuestionPrompt[]) =>
  questions.map((item) => ({ ...item, options: item.options.map((option) => ({ ...option })) }));

export class QuestionError extends Error {
  constructor(readonly code: "not_found" | "question_answer_invalid" | "question_closed" | "question_busy" | "upstream_failed",
    message: string) { super(message); }
}

interface Pending {
  readonly id: string;
  readonly turnId: string;
  readonly threadId: string;
  readonly ref: QuestionRef;
  /** The native tool call that asked; its completion proves the agent received the reply. */
  readonly callRef: string;
  /** The native agent that asked; only its progress confirms a reply. */
  readonly asker: AgentRef;
  readonly agentRef: string;
  readonly toolCallId: string;
  readonly questions: readonly QuestionPrompt[];
  readonly expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  /** A reply or the expiry is being sent. */
  replying: boolean;
  /** A sent reply whose result is unknown: the Adapter cannot send another, so only its late confirmation or a cancel ends it. */
  unconfirmed: QuestionReply | null;
  expireFailing: boolean;
}

type Options = {
  adapter: AgentAdapter;
  events: RuntimeEvents;
  running: (turnId: string) => boolean;
  /** Ends a turn whose question can no longer be answered or rejected. */
  cancelTurn: (turnId: string) => void;
  now: () => number;
  /** Test override of `question.ask_timeout_ms`. */
  timeoutMs?: number;
};

export class RuntimeQuestions {
  private readonly pending = new Map<string, Pending>();
  private readonly byRef = new Map<QuestionRef, string>();
  /** Closed question IDs by turn, so a late reply is `question_closed` rather than `not_found` until the thread is deleted. */
  private readonly closed = new Map<string, Set<string>>();
  private readonly timeoutMs: number;

  constructor(private readonly options: Options) {
    this.timeoutMs = options.timeoutMs ?? limitValue("question.ask_timeout_ms");
  }

  request(turn: { id: string; threadId: string }, event: Extract<AdapterEvent, { type: "question.requested" }>, agentRef: string,
    toolCallId: string): void {
    const id = randomUUID();
    const { questionRef: ref, callRef, questions } = event;
    const expiresAt = this.options.now() + this.timeoutMs;
    const timer = setTimeout(() => { void this.expire(id); }, this.timeoutMs);
    const entry: Pending = { id, turnId: turn.id, threadId: turn.threadId, ref, callRef, asker: event.agentRef, agentRef, toolCallId,
      questions, expiresAt, timer,
      replying: false, unconfirmed: null, expireFailing: false };
    this.pending.set(id, entry);
    this.byRef.set(ref, id);
    log.info("question.requested", this.fields(entry, { question_count: questions.length }));
    this.options.events.publish(turn.id, { type: "question.requested", question_id: id, agent_ref: agentRef, tool_call_id: toolCallId,
      questions: copyPrompts(questions) });
  }

  list(turnId: string): RuntimeQuestion[] {
    return [...this.pending.values()].filter((entry) => entry.turnId === turnId && entry.unconfirmed === null).map((entry) => ({
      id: entry.id, turn_id: entry.turnId, agent_ref: entry.agentRef, tool_call_id: entry.toolCallId,
      questions: copyPrompts(entry.questions),
      expires_at: new Date(entry.expiresAt).toISOString(),
    }));
  }

  async reply(turnId: string, id: string, request: RuntimeQuestionReplyRequest): Promise<QuestionReply> {
    const entry = this.pending.get(id);
    if (!entry || entry.turnId !== turnId) {
      if (this.closed.get(turnId)?.has(id)) throw new QuestionError("question_closed", "Question is no longer open");
      throw new QuestionError("not_found", "Question not found");
    }
    if (entry.unconfirmed !== null || !this.options.running(turnId)) throw new QuestionError("question_closed", "Question is no longer open");
    if (entry.replying) throw new QuestionError("question_busy", "Question reply is in progress");
    if (entry.expiresAt <= this.options.now()) {
      void this.expire(id);
      throw new QuestionError("question_closed", "Question is no longer open");
    }
    entry.replying = true;
    try {
      await this.options.adapter.replyQuestion(entry.ref, request.reply === "answer"
        ? { decision: "answer", answers: request.answers } : { decision: "reject", rejection: { by: "user" } });
    } catch (error) {
      entry.replying = false;
      if (error instanceof AdapterError && error.code === "invalid_input") {
        log.info("question.answer_rejected", this.fields(entry));
        throw new QuestionError("question_answer_invalid", "The answers do not match the questions");
      }
      if (error instanceof AdapterError && error.code === "question_closed") {
        this.close(entry, "closed");
        throw new QuestionError("question_closed", "Question is no longer open");
      }
      // The Adapter has consumed the question; keep the timer so that an unconfirmed reply cannot hold the turn forever.
      entry.unconfirmed = request.reply;
      log.error("question.reply_failed", this.fields(entry, errorFields(error)));
      throw new QuestionError("upstream_failed", "Agent question reply failed");
    }
    // The turn ended while the reply was in flight: its questions closed with it, without an event.
    if (this.pending.has(entry.id)) this.resolve(entry, request.reply);
    return request.reply;
  }

  /** The Adapter's view of a native question; public resolution stays with the Runtime. */
  resolved(ref: QuestionRef, resolution: QuestionResolution): void {
    const id = this.byRef.get(ref);
    const entry = id ? this.pending.get(id) : undefined;
    if (!entry || entry.replying) return;
    log.debug("question.native_resolved", this.fields(entry, { resolution }));
    if (entry.unconfirmed !== null && (resolution === "answered" || resolution === "rejected")) {
      this.resolve(entry, entry.unconfirmed);
    } else if (resolution !== "unconfirmed") {
      this.close(entry, "closed");
    }
  }

  /**
   * Later progress of the asking agent proves that an unconfirmed reply arrived: the question's own tool call completing,
   * or that agent writing text or starting another tool. A delegated agent running in parallel proves nothing.
   */
  observed(turnId: string, event: AdapterEvent): void {
    const progress = event.type === "assistant.text.delta" || event.type === "assistant.text.completed" || event.type === "tool.call.started";
    for (const entry of [...this.pending.values()]) {
      if (entry.turnId !== turnId || entry.unconfirmed === null) continue;
      if ((progress && event.agentRef === entry.asker) || (event.type === "tool.call.completed" && event.callRef === entry.callRef)) {
        this.resolve(entry, entry.unconfirmed);
      }
    }
  }

  /** Every pending question of a turn that ended closes without an event of its own. */
  closeTurn(turnId: string): void {
    for (const entry of [...this.pending.values()]) if (entry.turnId === turnId) this.close(entry, "closed");
  }

  forgetTurn(turnId: string): void {
    this.closeTurn(turnId);
    this.closed.delete(turnId);
  }

  private async expire(id: string): Promise<void> {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (!this.options.running(entry.turnId)) { this.close(entry, "closed"); return; }
    if (entry.unconfirmed !== null) {
      log.warn("question.unconfirmed_cancelled", this.fields(entry));
      this.close(entry, "closed");
      this.options.cancelTurn(entry.turnId);
      return;
    }
    if (entry.replying) { entry.timer = setTimeout(() => { void this.expire(id); }, RETRY_MS); return; }
    entry.replying = true;
    try {
      await this.options.adapter.replyQuestion(entry.ref, { decision: "reject", rejection: { by: "timeout", waitedMs: this.timeoutMs } });
    } catch (error) {
      entry.replying = false;
      if (error instanceof AdapterError && error.code === "question_closed") { this.close(entry, "closed"); return; }
      // Do not claim that the question expired if native delivery failed; retry while the turn runs.
      if (!entry.expireFailing) log.warn("question.expire_failed", this.fields(entry, errorFields(error)));
      entry.expireFailing = true;
      entry.timer = setTimeout(() => { void this.expire(id); }, RETRY_MS);
      return;
    }
    // The turn ended while the rejection was in flight: its questions closed with it, without an event.
    if (!this.pending.has(entry.id)) return;
    this.close(entry, "expired");
    this.options.events.publish(entry.turnId, { type: "question.expired", question_id: entry.id, agent_ref: entry.agentRef });
  }

  private resolve(entry: Pending, reply: QuestionReply): void {
    this.close(entry, reply === "answer" ? "answered" : "rejected");
    this.options.events.publish(entry.turnId, { type: "question.resolved", question_id: entry.id, agent_ref: entry.agentRef, reply });
  }

  private close(entry: Pending, status: "answered" | "rejected" | "expired" | "closed"): void {
    clearTimeout(entry.timer);
    this.pending.delete(entry.id);
    this.byRef.delete(entry.ref);
    const closed = this.closed.get(entry.turnId) ?? new Set<string>();
    closed.add(entry.id);
    this.closed.set(entry.turnId, closed);
    if (status === "closed") log.debug("question.closed", this.fields(entry));
    else log.info(`question.${status}`, this.fields(entry));
  }

  private fields(entry: Pending, extra: LogFields = {}): LogFields {
    return { turn_id: entry.turnId, thread_id: entry.threadId, question_id: entry.id, ...extra };
  }
}
