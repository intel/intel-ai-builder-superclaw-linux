// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "../../errors";
import type { AdapterEvent, QuestionPrompt, QuestionRef, QuestionRejection, QuestionReply, QuestionResolution } from "../../types";
import type { References } from "./refs";
import { record, string, type NativeObject } from "./values";

interface Pending {
  readonly session: string;
  readonly id: string;
  readonly prompts: readonly QuestionPrompt[];
  readonly raw: readonly QuestionPrompt[];
  answering: boolean;
  inFlight: boolean;
  /** The claimed reply is a rejection sent as an answer, so the native reply event means rejected. */
  rejecting: boolean;
}

function duration(ms: number): string {
  const [value, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), "minute"] : [Math.round(ms / 1000), "second"];
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

/**
 * The pin ends the agent loop on a native question rejection, leaving the turn without a reply, and its rejection carries
 * no message. A rejection is therefore sent as this answer to every question: the agent reads why nobody answered and goes on.
 */
export function rejectionAnswer(rejection: QuestionRejection): string {
  const cause = rejection.by === "user" ? "the user declined to answer."
    : rejection.by === "timeout" ? `nobody answered within ${duration(rejection.waitedMs)}.`
    : "this is an unattended scheduled run, so nobody can answer.";
  return `No answer: ${cause} Do not assume an answer or ask again with the question tool. ` +
    "Do only what does not depend on it, then tell the user in your reply what is still open.";
}
function label(value: unknown): string {
  if (typeof value !== "string" || value.length > 16384) throw new AdapterError("protocol_error");
  return value;
}
function prompts(value: unknown): QuestionPrompt[] {
  if (!Array.isArray(value) || !value.length || value.length > 64 || JSON.stringify(value).length > 262144) throw new AdapterError("protocol_error");
  return value.map((entry: unknown) => {
    const item = record(entry);
    if (!Array.isArray(item.options) || item.options.length > 128 || [item.multiple, item.custom].some((flag) => flag !== undefined && typeof flag !== "boolean")) {
      throw new AdapterError("protocol_error");
    }
    const options = item.options.map((entry: unknown) => {
      const option = record(entry);
      return { label: label(option.label), description: label(option.description) };
    });
    if (new Set(options.map((option) => option.label)).size !== options.length) throw new AdapterError("protocol_error");
    return { header: label(item.header), question: label(item.question), options, multiple: item.multiple === true, custom: item.custom !== false };
  });
}

/** Transient, single-use question transport. No durable UI state or business timeout. */
export class QuestionRequests {
  private readonly pending = new Map<QuestionRef, Pending>();
  private readonly closed = new Set<QuestionRef>();
  private readonly dismissals = new Set<string>();
  constructor(private readonly root: string, private readonly input: string, private readonly refs: References,
    private readonly emit: (event: AdapterEvent) => void, private readonly redact: (value: string) => string) {}
  asked(p: NativeObject, callRef: string, canceled = false): void {
    const session = string(p.sessionID), id = string(p.id);
    const ref = this.refs.question(this.root, this.input, session, id);
    if (this.pending.has(ref) || this.closed.has(ref)) return;
    if (this.pending.size + this.closed.size >= 1024) throw new AdapterError("protocol_error");
    if (canceled) {
      this.closed.add(ref);
      this.dismissals.add(id);
      return; // A late, owned native request needs cleanup, not a new Runtime interaction.
    }
    const raw = prompts(p.questions);
    const questions = raw.map((item) => ({ ...item, header: this.redact(item.header), question: this.redact(item.question),
      options: item.options.map((option) => ({ label: this.redact(option.label), description: this.redact(option.description) })) }));
    for (const item of questions) {
      if (new Set(item.options.map((option) => option.label)).size === item.options.length) continue;
      // Redaction is allowed to collapse labels; distinguish choices without exposing originals.
      item.options = item.options.map((option, index) => ({ ...option, label: `${index + 1}. ${option.label}` }));
    }
    this.pending.set(ref, { session, id, raw, prompts: questions, answering: false, inFlight: false, rejecting: false });
    this.emit({ type: "question.requested", questionRef: ref, agentRef: this.refs.agent(session), questions: structuredClone(questions), callRef });
  }
  claim(ref: QuestionRef, reply: QuestionReply): { id: string; answers: string[][] } {
    const pending = this.pending.get(ref);
    if (!pending || pending.answering) throw new AdapterError("question_closed");
    if (!reply || (reply.decision !== "answer" && reply.decision !== "reject")) throw new AdapterError("invalid_input");
    let answers: string[][];
    if (reply.decision === "reject") {
      const answer = rejectionAnswer(reply.rejection);
      answers = pending.prompts.map(() => [answer]);
      pending.rejecting = true;
    } else {
      if (!Array.isArray(reply.answers) || reply.answers.length !== pending.prompts.length) throw new AdapterError("invalid_input");
      let bytes = 0;
      answers = reply.answers.map((answer, index) => {
        const question = pending.prompts[index];
        if (!Array.isArray(answer) || answer.length > 128 || (!question.multiple && answer.length > 1) || new Set(answer).size !== answer.length) {
          throw new AdapterError("invalid_input");
        }
        return answer.map((value: unknown) => {
          if (typeof value !== "string" || !value.length || value.length > 16384 || (bytes += Buffer.byteLength(value)) > 262144) throw new AdapterError("invalid_input");
          const option = question.options.findIndex((option) => option.label === value);
          if (option < 0 && !question.custom) throw new AdapterError("invalid_input");
          // Public labels are redacted; selection still targets the original native option.
          return option < 0 ? value : pending.raw[index].options[option].label;
        });
      });
    }
    pending.answering = true; // Claim before awaiting HTTP; never automatically resend an ambiguous answer.
    pending.inFlight = true;
    return { id: pending.id, answers };
  }
  unconfirmed(ref: QuestionRef): void {
    const pending = this.pending.get(ref);
    if (pending) pending.inFlight = false; // Consumed, but ordered SSE can still confirm before execution ends.
  }
  resolved(session: string, id: string, resolution: QuestionResolution): void {
    this.dismissals.delete(id);
    const ref = this.refs.question(this.root, this.input, session, id);
    this.close(ref, resolution === "answered" && this.pending.get(ref)?.rejecting ? "rejected" : resolution);
  }
  close(ref: QuestionRef, resolution: QuestionResolution): void {
    const pending = this.pending.get(ref);
    if (!pending) return;
    this.pending.delete(ref);
    this.closed.add(ref);
    if (resolution === "canceled" || resolution === "unconfirmed") this.dismissals.add(pending.id);
    else this.dismissals.delete(pending.id);
    this.emit({ type: "question.resolved", questionRef: ref, agentRef: this.refs.agent(pending.session), resolution });
  }
  takeCancellations(): readonly string[] {
    const ids = [...this.dismissals];
    this.dismissals.clear();
    return ids;
  }
  closeAll(resolution: QuestionResolution, final = false): void {
    for (const [ref, pending] of this.pending) {
      // A reply may already have been accepted. Let its native event/ACK win;
      // if execution ends first, report uncertainty rather than a false cancellation.
      if (pending.inFlight && !final) continue;
      this.close(ref, pending.answering ? "unconfirmed" : resolution);
    }
  }
}