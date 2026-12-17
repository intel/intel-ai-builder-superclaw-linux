// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { AdapterError } from "../../errors";
import type { AdapterContext, AgentRef, ApprovalRef, HistoryCursor, MessageRef, QuestionRef, ThreadHandle } from "../../types";
import { object } from "./values";

/** Encoding is versioned and durable, not encryption or an authorization boundary. */
export class References {
  private readonly scope: string;
  constructor(context: AdapterContext) {
    this.scope = createHash("sha256").update(JSON.stringify([context.userid, context.workspace])).digest("hex");
  }
  private encode(kind: string, values: readonly string[]): string {
    return `oc1.${Buffer.from(JSON.stringify({ kind, scope: this.scope, values })).toString("base64url")}`;
  }
  private decode(ref: string, kind: string, count: number): string[] {
    try {
      if (!ref.startsWith("oc1.") || ref.length > 8192) throw new Error();
      const value = object(JSON.parse(Buffer.from(ref.slice(4), "base64url").toString("utf8")));
      if (value?.kind !== kind || value.scope !== this.scope || !Array.isArray(value.values) ||
          value.values.length !== count || !value.values.every((v: unknown) => typeof v === "string" && v.length > 0)) {
        throw new Error();
      }
      return value.values as string[];
    } catch {
      throw new AdapterError("invalid_handle");
    }
  }
  thread(session: string): ThreadHandle { return this.encode("thread", [session]) as ThreadHandle; }
  session(handle: ThreadHandle): string { return this.decode(handle, "thread", 1)[0]; }
  agent(session: string): AgentRef { return this.encode("agent", [session]) as AgentRef; }
  agentSession(ref: AgentRef): string { return this.decode(ref, "agent", 1)[0]; }
  message(session: string, id: string): MessageRef { return this.encode("message", [session, id]) as MessageRef; }
  messageTarget(ref: MessageRef): { session: string; id: string } {
    const [session, id] = this.decode(ref, "message", 2);
    return { session, id };
  }
  part(session: string, id: string): string { return this.encode("part", [session, id]); }
  call(session: string, id: string): string { return this.encode("call", [session, id]); }
  approval(root: string, session: string, id: string): ApprovalRef {
    return this.encode("approval", [root, session, id]) as ApprovalRef;
  }
  permission(ref: ApprovalRef): { root: string; session: string; id: string } {
    const [root, session, id] = this.decode(ref, "approval", 3);
    return { root, session, id };
  }
  question(root: string, input: string, session: string, id: string): QuestionRef {
    return this.encode("question", [root, input, session, id]) as QuestionRef;
  }
  questionTarget(ref: QuestionRef): { root: string; input: string; session: string; id: string } {
    const [root, input, session, id] = this.decode(ref, "question", 4);
    return { root, input, session, id };
  }
  cursor(session: string, before: string): HistoryCursor { return this.encode("cursor", [session, before]) as HistoryCursor; }
  before(session: string, cursor: HistoryCursor): string {
    const [owner, before] = this.decode(cursor, "cursor", 2);
    if (owner !== session) throw new AdapterError("invalid_handle");
    return before;
  }
}
