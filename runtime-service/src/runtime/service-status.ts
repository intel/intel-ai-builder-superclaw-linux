// SPDX-License-Identifier: Apache-2.0
// The one judgement of whether the Runtime accepts new turns, shared by `GET /v1/status`, turn submission and the scheduler.
import type { RuntimeStatus } from "@superclaw/contracts";
import type { AdapterReadiness } from "../adapter/types";
import { errorFields, logger } from "../log";
import type { RuntimeExecution } from "./execution";
import type { RuntimeModelSettings } from "./model-settings";

const log = logger("runtime");

export type ServiceStatus = {
  lrm: boolean | null;
  agent: boolean;
  startup: RuntimeStatus["startup"];
  accepting: boolean;
  reason: RuntimeStatus["reason"];
};
export type ServiceStatusProbe = () => Promise<ServiceStatus>;

export type ServiceStatusDeps = {
  execution: Pick<RuntimeExecution, "accepting">;
  adapterInitialized: () => boolean;
  /** Present when the entry supervises LRM: false until LRM is healthy and again after it exits. */
  lrmReady?: () => boolean;
  /** The entry's startup stages. */
  startup?: { readonly ready: boolean; snapshot(): { ready: boolean; stages: readonly { outcome: string }[] } };
  agentReadiness: () => Promise<AdapterReadiness>;
  modelSettings?: Pick<RuntimeModelSettings, "admissionStatus">;
};

export function serviceStatusProbe(deps: ServiceStatusDeps): ServiceStatusProbe {
  return async () => {
    const lrm = deps.lrmReady?.();
    const adapter = deps.adapterInitialized();
    let agent = false;
    if (adapter) {
      try {
        const readiness = await deps.agentReadiness();
        agent = readiness.ready;
      } catch (error) {
        // Unknown probe failure keeps a safe generic reason; /v1/status is polled, so only DEBUG says why.
        log.debug("agent.probe_failed", errorFields(error));
      }
    }
    const admission = deps.modelSettings?.admissionStatus();
    const coordinating = admission?.reason === "model_settings_applying";
    const startup = deps.startup?.snapshot();
    const phase = startup ? startup.ready ? "ready" : startup.stages.some((stage) => stage.outcome === "failed")
      ? "failed" : "starting" : "ready";
    const reason: RuntimeStatus["reason"] = phase === "failed" ? "startup_failed" : phase === "starting" ? "starting"
      : lrm === false ? "lrm_unavailable" : !deps.execution.accepting ? "agent_reloading"
      : admission && !admission.accepting ? "model_settings_unavailable"
      : coordinating ? "model_settings_applying" : !adapter || !agent ? "agent_unavailable" : null;
    return { lrm: lrm ?? null, agent, startup: phase,
      accepting: phase === "ready" && lrm !== false && adapter && (agent || coordinating) &&
        (admission?.accepting ?? true) && deps.execution.accepting, reason };
  };
}
