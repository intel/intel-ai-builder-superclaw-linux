// SPDX-License-Identifier: Apache-2.0
// Volatile, bounded event delivery. Durable turn status and result remain in RuntimeStore.
import type { Turn } from "./store";
import type { RuntimeAgentEvent, RuntimeTurnEventGroup, RuntimeTurnFinishedEvent } from "@superclaw/contracts";
import { limitValue } from "./limits";

export type AgentEvent = RuntimeAgentEvent;

export type TurnEvent = { id: number; type: AgentEvent["type"] | "turn.finished"; data: AgentEvent | RuntimeTurnFinishedEvent };

export class EventReplayUnavailable extends Error {
  constructor(readonly expiredGroups?: RuntimeTurnEventGroup[]) { super("Event replay unavailable"); }
}

/** One replay window: its events and the largest id it has evicted (0 when none). */
type Window = { events: TurnEvent[]; evicted: number };
type ReplayGroup = RuntimeTurnEventGroup;
type Stream = { other: Window; optional: Record<ReplayGroup, Window>; next: number; finished: boolean; listeners: Set<() => void> };

/** The optional group an event belongs to; null for the events every subscription receives. */
function categoryOf(type: TurnEvent["type"]): RuntimeTurnEventGroup | null {
  switch (type) {
    case "reasoning.delta":
    case "reasoning.completed":
    case "subagent.reasoning.completed": return "reasoning";
    case "tool.preparing":
    case "tool.progress":
    case "subagent.text.delta":
    case "subagent.delegated": return "activity";
    case "artifact.available":
    case "artifact.updated":
    case "artifact.truncated": return "artifacts";
    case "citation.added": return "citations";
    case "sources.updated": return "sources";
    default: return null;
  }
}

/**
 * Optional groups share the turn's id sequence and each have an independent replay window,
 * so they never evict the events that a subscriber without `include` replays.
 */
export class RuntimeEvents {
  private readonly streams = new Map<string, Stream>();
  private readonly finished: string[] = [];
  private readonly perTurn = limitValue("sse.replay_events");
  private readonly optionalPerTurn: Record<ReplayGroup, number> = {
    reasoning: limitValue("sse.replay_reasoning_events"),
    artifacts: limitValue("sse.replay_artifact_events"),
    citations: limitValue("sse.replay_citation_events"),
    sources: limitValue("sse.replay_source_events"),
    activity: limitValue("sse.replay_activity_events"),
  };
  private readonly maxFinished = 100;

  /** `published` sees every agent event a turn publishes, in order, before its subscribers do. */
  constructor(private readonly isAvailable: (turnId: string) => boolean = () => true,
    private readonly published: (turnId: string, event: AgentEvent) => void = () => {}) {}

  private stream(turnId: string): Stream {
    let stream = this.streams.get(turnId);
    if (!stream) {
      stream = { other: { events: [], evicted: 0 }, optional: { artifacts: { events: [], evicted: 0 }, citations: { events: [], evicted: 0 },
        sources: { events: [], evicted: 0 }, reasoning: { events: [], evicted: 0 }, activity: { events: [], evicted: 0 } },
        next: 1, finished: false, listeners: new Set() };
      this.streams.set(turnId, stream);
    }
    return stream;
  }

  publish(turnId: string, event: AgentEvent): void {
    if (!this.isAvailable(turnId)) return;
    const stream = this.stream(turnId);
    if (stream.finished) return;
    this.published(turnId, event);
    this.append(stream, event.type, event);
  }

  finish(turn: Turn, data: RuntimeTurnFinishedEvent["turn"], finalMessageId: string | null = null): void {
    if (!this.isAvailable(turn.id)) return;
    const stream = this.stream(turn.id);
    if (stream.finished) return;
    this.append(stream, "turn.finished", { type: "turn.finished", turn: data, final_message_id: finalMessageId });
    stream.finished = true;
    this.finished.push(turn.id);
    while (this.finished.length > this.maxFinished) this.streams.delete(this.finished.shift()!);
  }

  private append(stream: Stream, type: TurnEvent["type"], data: TurnEvent["data"]): void {
    const group = categoryOf(type);
    const window = group ? stream.optional[group] : stream.other;
    // A heartbeat has no replay value beyond the latest per call, so it replaces that call's previous one; heartbeats
    // of long tools would otherwise push every other activity event out of the window.
    if (data.type === "tool.progress") {
      const callId = data.tool_call_id;
      window.events = window.events.filter((event) => event.data.type !== "tool.progress" || event.data.tool_call_id !== callId);
    }
    // Only the latest place in the queue matters on replay, as for a heartbeat.
    if (data.type === "model.queue" && data.phase === "updated") {
      const agentRef = data.agent_ref;
      window.events = window.events.filter((event) => event.data.type !== "model.queue" || event.data.phase !== "updated"
        || event.data.agent_ref !== agentRef);
    }
    window.events.push({ id: stream.next++, type, data });
    // Longer than its limit, so the window is not empty and shift() returns an event.
    if (window.events.length > (group ? this.optionalPerTurn[group] : this.perTurn)) window.evicted = window.events.shift()!.id;
    for (const listener of stream.listeners) listener();
  }

  /**
   * Events after `cursor`, in id order: the events every subscription receives, plus those of each category in `include`.
   * A cursor before a window it reads is gone.
   */
  read(turnId: string, cursor: number, include: ReadonlySet<RuntimeTurnEventGroup> = new Set()): { events: TurnEvent[]; finished: boolean } {
    if (!this.isAvailable(turnId)) throw new EventReplayUnavailable();
    const stream = this.streams.get(turnId);
    if (!stream) {
      if (cursor !== 0) throw new EventReplayUnavailable();
      return { events: [], finished: false };
    }
    const windows = [stream.other, ...[...include].map((category) => stream.optional[category])];
    if (cursor > stream.next - 1 || cursor < stream.other.evicted) throw new EventReplayUnavailable();
    const expired = [...include].filter((group) => cursor < stream.optional[group].evicted);
    if (expired.length) throw new EventReplayUnavailable(expired);
    const events = windows.flatMap((window) => window.events.filter((event) => event.id > cursor));
    if (windows.length > 1) events.sort((a, b) => a.id - b.id);
    return { events, finished: stream.finished };
  }

  subscribe(turnId: string, listener: () => void): () => void {
    if (!this.isAvailable(turnId)) throw new EventReplayUnavailable();
    const stream = this.stream(turnId);
    stream.listeners.add(listener);
    return () => stream.listeners.delete(listener);
  }

  has(turnId: string): boolean { return this.streams.has(turnId); }

  begin(turnId: string): void { if (this.isAvailable(turnId)) this.stream(turnId); }

  forget(turnIds: string[]): void {
    for (const id of turnIds) {
      const stream = this.streams.get(id);
      if (stream) for (const listener of stream.listeners) listener();
      this.streams.delete(id);
    }
    for (let i = this.finished.length - 1; i >= 0; i--) if (turnIds.includes(this.finished[i]!)) this.finished.splice(i, 1);
  }
}
