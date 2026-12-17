// SPDX-License-Identifier: Apache-2.0
// Local model queue status (local model queue design): while turns run, Runtime reads the LRM queue and turns each
// agent's place in it into `model.queue` events.
import type { LrmLocalQueue, RuntimeAgentEvent } from "@superclaw/contracts";
import type { AgentRef, QueueCall, QueueOwner, ThreadHandle } from "../adapter/types";
import { errorFields, logger } from "../log";
import { limitValue } from "./limits";

const log = logger("runtime");

export type QueueEvent = Extract<RuntimeAgentEvent, { type: "model.queue" }>;
/** One agent's entry in one read: present with its ticket, place and wait, or away between retries. */
export type QueueSighting = { readonly away: false; readonly ticketId: string; readonly position: number; readonly waitedMs: number } |
  { readonly away: true };
type OpenWait = { ticketId: string; position: number; waitedMs: number; rowId: string | null };

/** Where a turn's waits are stored for its trace; a failure to store never stops the events. */
export interface QueueWaitRecorder {
  /** The row of an opening wait, `full` when the turn already stores the most waits it keeps, null when it is gone. */
  open(agentRef: string, childNativeRef: AgentRef | null, position: number, waitedMs: number): { id: string } | { full: true } | null;
  close(id: string, waitedMs: number): void;
}
/** The native title request runs beside the turn's first model call and does not hold the reply back. */
const TITLE_AGENT = "title";

/** The queue waits of one running turn, keyed by the public `agent_ref` of its events. */
export class TurnQueueWaits {
  private readonly lastEvent = new Map<string, number>();
  private readonly children = new Set<string>();
  private readonly open = new Map<string, OpenWait>();
  /** The native agent ref of each delegated child seen in the queue, by public `agent_ref`. */
  private readonly childNatives = new Map<string, AgentRef>();
  private closed = false;
  private truncated = false;

  constructor(readonly turnId: string, readonly threadId: string, private readonly publicAgent: (native: AgentRef) => string,
    private readonly publish: (event: QueueEvent) => void, private readonly clock: () => number = () => performance.now(),
    private readonly recorder?: QueueWaitRecorder) {}

  /** Any other event of the turn naming an agent; a `subagent.started` makes that child's waits visible. */
  touched(event: RuntimeAgentEvent): void {
    if (event.type === "model.queue" || typeof event.agent_ref !== "string") return;
    this.lastEvent.set(event.agent_ref, this.clock());
    if (event.type === "subagent.started") this.children.add(event.agent_ref);
  }

  /** An Adapter event of the turn that carries an agent ref, published or not. */
  touchedNative(agentRef: AgentRef): void { this.lastEvent.set(this.publicAgent(agentRef), this.clock()); }

  /** The public `agent_ref` of an owned session, or null for a child whose `subagent.started` is not published yet. */
  agentOf(owner: QueueOwner): string | null {
    const ref = this.publicAgent(owner.agentRef);
    if (!owner.delegated) return ref;
    if (!this.children.has(ref)) return null;
    this.childNatives.set(ref, owner.agentRef);
    return ref;
  }

  /** One successful read sent at `sentAt`: the entries of this turn's agents, an absent agent having none. */
  observe(sentAt: number, sightings: ReadonlyMap<string, QueueSighting>): void {
    if (this.closed) return;
    // A read sent before the agent's last other event is older than what the agent is doing now.
    const stale = (ref: string) => (this.lastEvent.get(ref) ?? -Infinity) > sentAt;
    for (const [ref, seen] of sightings) {
      if (seen.away || stale(ref)) continue;
      const wait = this.open.get(ref);
      if (!wait) { this.start(ref, seen); continue; }
      if (seen.ticketId !== wait.ticketId) {
        // Another ticket: the agent's next call, or a call after LRM restarted.
        this.end(ref, wait);
        this.start(ref, seen);
        continue;
      }
      wait.waitedMs = seen.waitedMs;
      if (seen.position !== wait.position) {
        wait.position = seen.position;
        this.publish({ type: "model.queue", agent_ref: ref, phase: "updated", position: seen.position, waited_ms: seen.waitedMs });
      }
    }
    for (const [ref, wait] of [...this.open]) if (!sightings.has(ref) && !stale(ref)) this.end(ref, wait);
  }

  /** The turn ends: every open wait ends before the turn's final event, and later reads do not touch the turn. */
  close(): void {
    if (this.closed) return;
    for (const [ref, wait] of [...this.open]) this.end(ref, wait);
    this.closed = true;
  }

  private start(ref: string, { ticketId, position, waitedMs }: { ticketId: string; position: number; waitedMs: number }): void {
    this.open.set(ref, { ticketId, position, waitedMs, rowId: this.store(ref, position, waitedMs) });
    log.info("turn.queue_wait_started", { turn_id: this.turnId, agent_ref: ref, position, waited_ms: waitedMs });
    this.publish({ type: "model.queue", agent_ref: ref, phase: "started", position, waited_ms: waitedMs });
  }

  private store(ref: string, position: number, waitedMs: number): string | null {
    if (!this.recorder) return null;
    try {
      const row = this.recorder.open(ref, this.childNatives.get(ref) ?? null, position, waitedMs);
      if (row && "full" in row && !this.truncated) {
        this.truncated = true;
        log.info("turn.queue_waits_truncated", { turn_id: this.turnId });
      }
      return row && "id" in row ? row.id : null;
    } catch (error) {
      log.warn("turn.queue_wait_store_failed", { turn_id: this.turnId, ...errorFields(error) });
      return null;
    }
  }

  private end(ref: string, wait: OpenWait): void {
    this.open.delete(ref);
    if (wait.rowId !== null && this.recorder) {
      try { this.recorder.close(wait.rowId, wait.waitedMs); }
      catch (error) { log.warn("turn.queue_wait_store_failed", { turn_id: this.turnId, ...errorFields(error) }); }
    }
    log.info("turn.queue_wait_ended", { turn_id: this.turnId, agent_ref: ref, waited_ms: wait.waitedMs });
    this.publish({ type: "model.queue", agent_ref: ref, phase: "ended", position: null, waited_ms: wait.waitedMs });
  }
}

export type LocalQueueWatchOptions = {
  /** One read of `GET /llm-router/v1/local-queue`; a rejection is a failed read. */
  read: () => Promise<LrmLocalQueue>;
  owners: (calls: readonly QueueCall[]) => Map<QueueCall, QueueOwner>;
  /** The queue waits of the running turn of the thread a handle names. */
  turnOf: (handle: ThreadHandle) => TurnQueueWaits | undefined;
  intervalMs?: number;
  clock?: () => number;
};

/** Reads the queue while at least one turn runs: one read, then `lrm.local_queue_poll_ms` after it settles, never overlapping. */
export class LocalQueueWatch {
  private readonly turns = new Set<TurnQueueWaits>();
  private readonly intervalMs: number;
  private readonly clock: () => number;
  private running = false;
  private failing: { since: number; failures: number } | null = null;

  constructor(private readonly options: LocalQueueWatchOptions) {
    this.intervalMs = options.intervalMs ?? limitValue("lrm.local_queue_poll_ms");
    this.clock = options.clock ?? (() => performance.now());
  }

  attach(turn: TurnQueueWaits): void {
    this.turns.add(turn);
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  detach(turn: TurnQueueWaits): void { this.turns.delete(turn); }

  private async loop(): Promise<void> {
    try {
      while (this.turns.size) {
        await this.poll();
        if (!this.turns.size) break;
        await new Promise<void>((resolve) => { setTimeout(resolve, this.intervalMs).unref?.(); });
      }
    } finally {
      this.running = false;
    }
  }

  private async poll(): Promise<void> {
    const sentAt = this.clock();
    let view: LrmLocalQueue;
    try {
      view = await this.options.read();
    } catch (error) {
      if (this.failing) this.failing.failures++;
      else {
        this.failing = { since: this.clock(), failures: 1 };
        log.warn("lrm.local_queue_poll_failed", errorFields(error));
      }
      return;
    }
    if (this.failing) {
      log.info("lrm.local_queue_poll_recovered", { failures: this.failing.failures, duration_ms: Math.round(this.clock() - this.failing.since) });
      this.failing = null;
    }
    const calls = view.waiting.filter((entry) => entry.agent !== TITLE_AGENT)
      .map((entry) => ({ entry, call: { sessionId: entry.session_id, messageId: entry.message_id } }));
    const owners = calls.length ? this.options.owners(calls.map(({ call }) => call)) : new Map<QueueCall, QueueOwner>();
    const byTurn = new Map<TurnQueueWaits, Map<string, QueueSighting>>();
    for (const { entry, call } of calls) {
      const owner = owners.get(call);
      const turn = owner && this.options.turnOf(owner.handle);
      if (!owner || !turn || !this.turns.has(turn)) continue;
      const ref = turn.agentOf(owner);
      if (ref === null) continue;
      let sightings = byTurn.get(turn);
      if (!sightings) byTurn.set(turn, sightings = new Map());
      const seen = sightings.get(ref);
      // An agent's entry is its present ticket with the lowest place; an away ticket of a cancelled call does not hide it.
      if (entry.away) { if (!seen) sightings.set(ref, { away: true }); continue; }
      if (!seen || seen.away || entry.position < seen.position) {
        sightings.set(ref, { away: false, ticketId: entry.ticket_id, position: entry.position, waitedMs: entry.waited_ms });
      }
    }
    for (const turn of [...this.turns]) turn.observe(sentAt, byTurn.get(turn) ?? new Map());
  }
}
