// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { DEFAULT_LIMIT_TABLE } from "@superclaw/contracts";
import { RestartingAdapter } from "../adapter/restarting-adapter";
import type { ModelConfiguration } from "../adapter/types";
import { IMAGE_PATHS, LRM_PROVIDER_ID, openCodeAgentFactory, openCodeOptions } from "./opencode-agent";
import { persistentPaths, processEnvironment } from "../adapter/opencode/driver/config";
import type { AgentInputs } from "./runtime-entry";

const modelConfig: ModelConfiguration = { revision: "test-1", source: "trusted", models: [
  { id: "auto", context: 32768, output: 4096, input: 23552 },
  { id: "cloud-model", context: 65536, output: 8192, input: 56320 },
  { id: "local-model", context: 32768, output: 4096, input: 23552 },
] };
const inputs: AgentInputs = { userid: "customer-1", dataKey: "test-data-key", routerUrl: "http://127.0.0.1:18322/v1",
  home: "/home/agent", workspace: "/workspace", timezone: "UTC" };

test("options wire the image paths and the loopback LRM without identity headers", () => {
  const options = openCodeOptions(inputs, IMAGE_PATHS);
  expect(options.command).toEqual(["/usr/local/bin/opencode"]);
  expect(options.profile).toEqual({ source: "/opt/superclaw/pro", dependencies: "/opt/opencode-deps" });
  expect(options.router?.providerID).toBe(LRM_PROVIDER_ID);
  expect(options.router?.baseURL).toBe("http://127.0.0.1:18322/v1");
  expect(options.router?.dataKey).toBe("test-data-key");
  expect(options.router?.identityHeaders("customer-1")).toEqual({});
  expect(options.environment).toEqual({ LRM_API_BASE_URL: "http://127.0.0.1:18322", LRM_API_KEY: "test-data-key",
    OPENCODE_LRM_OUTPUT_BUDGET: "1",
    OPENCODE_LRM_TIMEOUT_FAIL_FAST: "1",
    SUPERCLAW_STEP_BUDGET: "100", SUPERCLAW_LINEAGE_BUDGET: "250" });
  expect(options.modelConfig).toBeUndefined();
});

test("the shipped budget limits reach the isolated OpenCode process", () => {
  const options = openCodeOptions(inputs, IMAGE_PATHS);
  const env = processEnvironment(inputs, persistentPaths(inputs), {}, { username: "u", password: "p" }, options.environment,
    { SUPERCLAW_STEP_BUDGET: "1", SUPERCLAW_LINEAGE_BUDGET: "1", OPENCODE_LRM_OUTPUT_BUDGET: "0", OPENCODE_LRM_TIMEOUT_FAIL_FAST: "0" });
  expect(env.OPENCODE_LRM_OUTPUT_BUDGET).toBe("1");
  expect(env.OPENCODE_LRM_TIMEOUT_FAIL_FAST).toBe("1");
  for (const [id, name] of [["runtime.step_budget", "SUPERCLAW_STEP_BUDGET"], ["runtime.lineage_budget", "SUPERCLAW_LINEAGE_BUDGET"]] as const) {
    expect(env[name]).toBe(String(DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === id)?.value));
  }
});

test("LRM windows pass through without injecting a plugin output cap", () => {
  const options = openCodeOptions(inputs, IMAGE_PATHS, modelConfig);
  expect(options.modelConfig).toBe(modelConfig);
  expect(options.environment).toMatchObject({ SUPERCLAW_STEP_BUDGET: "100", SUPERCLAW_LINEAGE_BUDGET: "250" });
});

test("pro permission rules apply unless the deployment overrides them", () => {
  expect(openCodeOptions(inputs, IMAGE_PATHS)).not.toHaveProperty("nativeConfig");
  const ask = { permission: { bash: "ask" } };
  expect(openCodeOptions(inputs, { ...IMAGE_PATHS, nativeConfig: ask }).nativeConfig).toBe(ask);
});

test("the factory builds an Adapter that can replace its native OpenCode", () => {
  expect(openCodeAgentFactory(IMAGE_PATHS)(inputs)).toBeInstanceOf(RestartingAdapter);
});
