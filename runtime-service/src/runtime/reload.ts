// SPDX-License-Identifier: Apache-2.0
import type { RuntimeAgentReload, RuntimeAgentReloadRequest } from "@superclaw/contracts";
import type { AgentAdapter } from "../adapter/types";
import { errorFields, logger } from "../log";
import type { InstanceEventLog } from "./event-log";
import type { RuntimeExecution } from "./execution";
import type { RuntimeModelSettings } from "./model-settings";

const log = logger("runtime");

export class ReloadError extends Error {
  constructor(readonly code: "reload_busy" | "reload_unavailable", message: string) { super(message); }
}

export class RuntimeReload {
  private current: RuntimeAgentReload | null = null;
  private task?: Promise<void>;
  private closing = false;
  /** Ends an idle wait early when the waiting operation is upgraded to immediate. */
  private escalate?: () => void;

  constructor(private readonly execution: RuntimeExecution, private readonly agent: AgentAdapter,
    private readonly bootId: string, private readonly models?: Pick<RuntimeModelSettings, "holdForReload">,
    private readonly cancellationGraceMs = 5000, private readonly onFailure?: () => void,
    private readonly events?: Pick<InstanceEventLog, "append">) {}

  status(): RuntimeAgentReload | null { return structuredClone(this.current); }

  /** Each state or mode change of the operation, as an instance event valid within this boot. */
  private publish(operation: RuntimeAgentReload): void {
    try { this.events?.append({ type: "agent.reload.updated", data: structuredClone(operation) }, null); }
    // The event only notifies; GET /v1/agent/reload stays authoritative, so a failed append must not change the reload.
    catch (error) { log.warn("agent.reload_event_failed", { operation_id: operation.id, state: operation.state, ...errorFields(error) }); }
  }

  request(input: RuntimeAgentReloadRequest): RuntimeAgentReload {
    if (this.closing || this.current?.state === "failed" || !this.agent.reload) {
      throw new ReloadError("reload_unavailable", "Agent reload is unavailable");
    }
    const mode = input.mode ?? "when_idle";
    if (this.task) {
      const waiting = this.current?.state === "waiting" ? this.current : undefined;
      // An idle wait can last forever, for example behind a turn the agent no longer answers: an immediate request
      // upgrades it instead of being refused, so the caller always has a way out.
      if (waiting?.mode === "when_idle" && mode === "immediate") {
        waiting.mode = "immediate";
        log.info("agent.reload_escalated", { operation_id: waiting.id });
        this.publish(waiting);
        this.escalate?.();
        return structuredClone(waiting);
      }
      // Joining after replacement starts could report success without loading files written since.
      if (waiting?.mode !== mode) throw new ReloadError("reload_busy", "Another reload is already in progress");
      return this.status()!;
    }
    const operation: RuntimeAgentReload = { id: crypto.randomUUID(), boot_id: this.bootId, mode, state: "waiting",
      created_at: new Date().toISOString(), finished_at: null, error: null };
    this.current = operation;
    this.execution.setReloading(true);
    log.info("agent.reload_requested", { operation_id: operation.id, mode });
    this.publish(operation);
    this.task = this.run(operation).finally(() => { this.task = undefined; });
    return this.status()!;
  }

  private async run(operation: RuntimeAgentReload): Promise<void> {
    let leave: (() => void) | undefined;
    const started = performance.now();
    try {
      if (operation.mode === "when_idle") {
        const escalated = new Promise<void>((resolve) => { this.escalate = resolve; });
        await Promise.race([this.execution.waitForIdle(), escalated]);
        this.escalate = undefined;
      }
      if (this.closing) throw new ReloadError("reload_unavailable", "Runtime is stopping");
      // Hold across cancellation too: the last cancelled turn must not start a pending model apply.
      leave = await this.models?.holdForReload();
      let interrupt = false;
      // Read again: an idle wait may have been upgraded while it waited.
      if (operation.mode === "immediate") {
        await this.execution.cancelAll();
        interrupt = !await this.drainCancellation();
      }
      if (this.closing) throw new ReloadError("reload_unavailable", "Runtime is stopping");
      operation.state = "reloading";
      this.publish(operation);
      if (!this.agent.reload) throw new ReloadError("reload_unavailable", "Agent reload is unavailable");
      if (interrupt) log.warn("agent.reload_interrupting", { operation_id: operation.id, grace_ms: this.cancellationGraceMs });
      await this.agent.reload(interrupt ? { interrupt: true } : undefined);
      if (interrupt && !await this.drainCancellation()) throw new Error("Agent stop did not settle cancelled turns");
      operation.state = "succeeded";
      if (!this.closing) this.execution.setReloading(false);
      log.info("agent.reload_succeeded", { operation_id: operation.id, mode: operation.mode,
        duration_ms: Math.round(performance.now() - started) });
    } catch (error) {
      operation.state = "failed";
      operation.error = { code: "agent_reload_failed", message: "Agent reload failed; inspect Runtime logs" };
      log.error("agent.reload_failed", { operation_id: operation.id, mode: operation.mode,
        duration_ms: Math.round(performance.now() - started), ...errorFields(error) });
    } finally {
      this.escalate = undefined;
      operation.finished_at = new Date().toISOString();
      this.publish(operation);
      leave?.();
      if (operation.state === "failed" && !this.closing) this.onFailure?.();
    }
  }

  private async drainCancellation(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.execution.waitForIdle().then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.cancellationGraceMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async close(): Promise<void> {
    this.closing = true;
    this.execution.setReloading(true);
    await this.task;
  }
}
