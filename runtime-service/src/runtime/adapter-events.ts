// SPDX-License-Identifier: Apache-2.0
import type { RuntimeAgentEvent } from "@superclaw/contracts";
import type { AdapterEvent, AgentRef } from "../adapter/types";

/** One turn owns these public IDs; native references are never decoded or forwarded. */
export class TurnEventMapper {
  private readonly references = new Map<string, string>();
  private readonly delegations = new Set<string>();
  /** The final reply is the text of the last root assistant message. */
  lastRootMessageId: string | null = null;

  constructor(private readonly durableRef: (kind: string, native: string) => string = () => crypto.randomUUID()) {}

  private reference(...scope: string[]): string {
    const key = JSON.stringify(scope);
    let id = this.references.get(key);
    if (!id) { id = crypto.randomUUID(); this.references.set(key, id); }
    return id;
  }

  /** Text deltas arrive at token rate; resolve each durable ID once per turn. */
  private durable(kind: string, native: string): string {
    const key = JSON.stringify(["durable", kind, native]);
    let id = this.references.get(key);
    if (!id) { id = this.durableRef(kind, native); this.references.set(key, id); }
    return id;
  }

  agent(ref: AgentRef): string { return this.reference("agent", ref); }

  private text(event: Extract<AdapterEvent, { type: "assistant.text.delta" | "assistant.text.completed" | "subagent.text.delta"
    | "subagent.text.completed" | "assistant.reasoning.delta" | "assistant.reasoning.completed" | "subagent.reasoning.completed" }>) {
    return { agent_ref: this.agent(event.agentRef), text: event.text,
      message_id: this.durable("message", event.messageRef),
      part_id: this.durable("part", event.partRef) };
  }

  /** A `task` call handing work to a child; each call and child pair is published once, however often the Adapter repeats it. */
  delegated(event: Extract<AdapterEvent, { type: "trace.delegation" }>): Extract<RuntimeAgentEvent, { type: "subagent.delegated" }> | null {
    const delegated = { type: "subagent.delegated" as const, agent_ref: this.agent(event.childRef),
      parent_agent_ref: this.agent(event.agentRef), tool_call_id: this.durable("call", event.callRef) };
    const key = `${delegated.tool_call_id}:${delegated.agent_ref}`;
    if (this.delegations.has(key)) return null;
    this.delegations.add(key);
    return delegated;
  }

  map(event: AdapterEvent): RuntimeAgentEvent | null {
    switch (event.type) {
      case "assistant.text.delta": return { type: "message.delta", ...this.text(event) };
      case "assistant.text.completed": {
        const text = this.text(event);
        this.lastRootMessageId = text.message_id;
        return { type: "message.completed", ...text };
      }
      case "subagent.text.delta": return { type: "subagent.text.delta", ...this.text(event) };
      case "subagent.text.completed": return { type: "subagent.text.completed", ...this.text(event) };
      // Reasoning never names the final message: only text completions do. No upstream path keeps its provenance.
      case "assistant.reasoning.delta": return { type: "reasoning.delta", kind: "unclassified", ...this.text(event) };
      case "assistant.reasoning.completed": return { type: "reasoning.completed", kind: "unclassified", ...this.text(event) };
      case "subagent.reasoning.completed": return { type: "subagent.reasoning.completed", kind: "unclassified", ...this.text(event) };
      case "tool.call.preparing": return { type: "tool.preparing", tool: event.tool,
        tool_call_id: this.durable("call", event.callRef), agent_ref: this.agent(event.agentRef) };
      case "tool.call.started": return { type: "tool.started", tool: event.tool, input: event.input ?? null,
        tool_call_id: this.durable("call", event.callRef), agent_ref: this.agent(event.agentRef) };
      case "tool.call.completed": return { type: "tool.finished", tool: event.tool, status: event.status, output: event.output,
        ...(event.a2ui ? { a2ui: event.a2ui } : {}),
        ...(event.imageAssets ? { image_assets: event.imageAssets } : {}),
        tool_call_id: this.durable("call", event.callRef), agent_ref: this.agent(event.agentRef) };
      case "subagent.started": return { type: "subagent.started", agent_ref: this.agent(event.agentRef), parent_agent_ref: this.agent(event.parentRef) };
      case "context.compaction": return { type: "context.compaction", agent_ref: this.agent(event.agentRef), phase: event.phase };
      case "context.usage": return { type: "context.usage", agent_ref: this.agent(event.agentRef),
        used_tokens: event.usedTokens, usable_tokens: event.usableTokens };
      // Runtime registers approvals and questions and owns public resolution/expiry, avoiding duplicates.
      case "approval.requested":
      case "approval.resolved":
      case "question.requested":
      case "question.resolved":
      // Usage awaits its separate persistence contract.
      case "usage.correlations": return null;
      case "trace.part":
      // Recorded as trace; its public form is delegated().
      case "trace.delegation": return null;
      // Runtime checks and records these before publishing artifact and citation events.
      case "artifact.produced":
      case "artifact.external.produced":
      case "artifact.truncated":
      case "assistant.text.citations": return null;
      case "assistant.sources": return null;
    }
    // Adding an Adapter event requires an explicit public or internal-only policy here.
    event satisfies never;
    throw new Error("Unsupported Adapter event");
  }
}
