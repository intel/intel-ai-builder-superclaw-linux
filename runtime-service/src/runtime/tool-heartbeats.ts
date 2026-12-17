// SPDX-License-Identifier: Apache-2.0
import type { RuntimeAgentEvent } from "@superclaw/contracts";

type Started = Extract<RuntimeAgentEvent, { type: "tool.started" }>;
type Progress = Extract<RuntimeAgentEvent, { type: "tool.progress" }>;

export const TOOL_PROGRESS_INTERVAL_MS = 5_000;

/**
 * One turn's tool heartbeats: from `tool.started`, every full interval a `tool.progress` says the call is still
 * running, until its `tool.finished` or the turn's end. No tool output is read; every tool gets the same heartbeat.
 * `elapsed_ms` is measured on a monotonic clock from `tool.started`, so a delayed beat does not under-report.
 */
export class ToolHeartbeats {
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();

  constructor(private readonly publish: (event: Progress) => void, private readonly intervalMs = TOOL_PROGRESS_INTERVAL_MS,
    private readonly now: () => number = () => performance.now()) {}

  started(event: Started): void {
    if (this.timers.has(event.tool_call_id)) return;
    const startedAt = this.now();
    this.timers.set(event.tool_call_id, setInterval(() => {
      this.publish({ type: "tool.progress", agent_ref: event.agent_ref, tool_call_id: event.tool_call_id, tool: event.tool,
        elapsed_ms: Math.max(1, Math.round(this.now() - startedAt)) });
    }, this.intervalMs));
  }

  finished(toolCallId: string): void {
    clearInterval(this.timers.get(toolCallId));
    this.timers.delete(toolCallId);
  }

  stop(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }
}
