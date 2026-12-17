// SPDX-License-Identifier: Apache-2.0
// Static OpenCode Adapter factory for the Runtime entry. Deployment owns the image paths and any native
// overrides; Runtime supplies the model windows it reads from LRM. Nothing is chosen from the environment.
import { DEFAULT_LIMIT_TABLE, type LimitId } from "@superclaw/contracts";
import { OpenCodeAdapter, type OpenCodeOptions } from "../adapter/opencode/adapter";
import { AgentCallbackChannel } from "../adapter/opencode/callback";
import { OPENCODE_EXTENSION_LAYOUT } from "../adapter/opencode/driver/layout";
import type { ProProfile } from "../adapter/opencode/driver/materialize";
import type { NativeObject } from "../adapter/opencode/protocol/values";
import { RestartingAdapter } from "../adapter/restarting-adapter";
import type { ModelConfiguration } from "../adapter/types";
import type { AgentFactory, AgentInputs } from "./runtime-entry";

/** Must match the `providerID` of the LRM provider in the `pro` profile's `opencode.jsonc`. */
export const LRM_PROVIDER_ID = "llmrouter";

function toolBudget(id: LimitId): string {
  const value = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === id)?.value;
  if (value === undefined || !Number.isSafeInteger(value) || value < 1) throw new Error(`Missing or invalid ${id}`);
  return String(value);
}

export interface OpenCodeDeployment {
  readonly command: readonly [string, ...string[]];
  readonly profile: ProProfile;
  /** Optional trusted overrides of the `pro` profile, such as permission rules. */
  readonly nativeConfig?: NativeObject;
}

/** Paths fixed by the `agent` target of `deploy/Dockerfile`. */
export const IMAGE_PATHS = {
  command: ["/usr/local/bin/opencode"],
  profile: { source: "/opt/superclaw/pro", dependencies: "/opt/opencode-deps" },
} as const satisfies OpenCodeDeployment;

/** Options for one native OpenCode; `modelConfig` is the window table Runtime last read from LRM, if any. */
export function openCodeOptions(inputs: AgentInputs, deployment: OpenCodeDeployment,
  modelConfig?: ModelConfiguration): OpenCodeOptions {
  return {
    command: deployment.command,
    profile: deployment.profile,
    ...(deployment.nativeConfig ? { nativeConfig: deployment.nativeConfig } : {}),
    environment: {
      // The `pro` provider reads these; the Adapter's provider config overrides the base URL and key.
      LRM_API_BASE_URL: inputs.routerUrl.replace(/\/v1\/?$/, ""), LRM_API_KEY: inputs.dataKey,
      // The instance LRM enforces the output limit after routing.
      OPENCODE_LRM_OUTPUT_BUDGET: "1",
      OPENCODE_LRM_TIMEOUT_FAIL_FAST: "1",
      SUPERCLAW_STEP_BUDGET: toolBudget("runtime.step_budget"),
      SUPERCLAW_LINEAGE_BUDGET: toolBudget("runtime.lineage_budget"),
    },
    router: {
      providerID: LRM_PROVIDER_ID, baseURL: inputs.routerUrl, dataKey: inputs.dataKey,
      // The per-instance LRM serves a single owner and reads no identity header.
      identityHeaders: () => ({}),
    },
    modelConfig,
  };
}

/** The Adapter replaces its native OpenCode when Runtime applies a different window table. */
export function openCodeAgentFactory(deployment: OpenCodeDeployment): AgentFactory {
  return (inputs) => {
    // One channel for the Adapter's life: each replacement OpenCode finds the same callback address and token.
    const channel = new AgentCallbackChannel();
    return new RestartingAdapter(
      (modelConfig) => new OpenCodeAdapter({ ...openCodeOptions(inputs, deployment, modelConfig), callbackChannel: channel }),
      () => channel.close(), OPENCODE_EXTENSION_LAYOUT);
  };
}
