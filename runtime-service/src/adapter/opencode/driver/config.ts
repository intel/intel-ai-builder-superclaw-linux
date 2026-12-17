// SPDX-License-Identifier: Apache-2.0
import { join, isAbsolute } from "node:path";
import { AdapterError } from "../../errors";
import { checkModelConfig } from "../../model-configuration";
import type { AdapterContext, ModelConfiguration } from "../../types";
import type { NativeCredentials } from "../protocol/client";
import { object, type NativeObject } from "../protocol/values";

export interface RouterConnection {
  readonly providerID: string;
  readonly baseURL: string;
  readonly dataKey: string;
  /** The paired consumer supplies any legacy identity headers; single-user LRM needs none. */
  readonly identityHeaders: (userid: string) => Readonly<Record<string, string>>;
}

export function modelConfigurationKey(config?: ModelConfiguration): string {
  return JSON.stringify([config?.models, config?.compactionReserve]);
}

/**
 * Every alias gets the same OpenCode variants, in this order. `inherit` must stay first: the pinned OpenCode gives
 * small requests (titles) the first variant, and `inherit` sends no reasoning_effort, so LRM applies the default.
 * The others carry their effort as reasoning_effort; LRM rewrites or drops it per model. A fixed set keeps the native
 * configuration, and with it the OpenCode process, unchanged when a model's available efforts change.
 */
export const REASONING_VARIANTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  inherit: {}, model_default: { reasoningEffort: "model_default" }, off: { reasoningEffort: "off" },
  low: { reasoningEffort: "low" }, medium: { reasoningEffort: "medium" }, high: { reasoningEffort: "high" },
};

export function nativeConfig(context: AdapterContext, base: NativeObject, router?: RouterConnection, config?: ModelConfiguration): NativeObject {
  if (config) checkModelConfig(config);
  if (!router) {
    if (config?.models.length) throw new AdapterError("invalid_input");
    return { ...base, enabled_providers: [], share: "disabled" };
  }
  let url: URL;
  try { url = new URL(router.baseURL); } catch { throw new AdapterError("invalid_input"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !router.dataKey ||
      !/^[a-zA-Z0-9_.-]+$/.test(router.providerID)) throw new AdapterError("invalid_input");
  const headers = router.identityHeaders(context.userid);
  // If identity headers are needed, the owner encodes arbitrary customer userid values, including Unicode.
  try { new Headers(headers); } catch { throw new AdapterError("invalid_input"); }
  if (Object.keys(headers).some((name) => /^(authorization|host|content-length)$/i.test(name))) {
    throw new AdapterError("invalid_input");
  }
  const models = Object.fromEntries((config?.models ?? []).map((model) => [model.id, {
    name: model.id, tool_call: true,
    limit: { context: model.context, output: model.output, ...(model.input === undefined ? {} : { input: model.input }) },
    variants: REASONING_VARIANTS,
    // An explicit declaration overrides native metadata; text-only must stay explicit too.
    ...(model.vision === undefined ? {} : { modalities: { input: model.vision ? ["text", "image"] : ["text"], output: ["text"] } }),
  }]));
  // No `model` / `small_model`: every input names its model, and OpenCode titles a conversation with that model.
  return {
    ...base, share: "disabled", enabled_providers: [router.providerID],
    ...(config?.compactionReserve === undefined ? {} : { compaction: { ...object(base.compaction), reserved: config.compactionReserve } }),
    provider: {
      ...object(base.provider),
      [router.providerID]: {
        npm: "@ai-sdk/openai-compatible", name: "User router", models,
        options: { baseURL: router.baseURL, apiKey: router.dataKey, headers },
      },
    },
  };
}

export function persistentPaths(context: AdapterContext, configDir?: string) {
  if (!context.userid || !isAbsolute(context.home) || !isAbsolute(context.workspace) || (configDir !== undefined && !isAbsolute(configDir))) {
    throw new AdapterError("invalid_input");
  }
  const root = join(context.home, "opencode");
  return { config: configDir ?? join(root, "config"), data: join(root, "data"), state: join(root, "state"), cache: join(root, "cache"), xdgConfig: join(root, "xdg-config"), runtime: join(root, "runtime-config") };
}
export type OpenCodePaths = ReturnType<typeof persistentPaths>;

/** Native caps every request at its own 32000 default unless told otherwise, silently lowering a larger configured `limit.output`. */
function outputCeiling(config: NativeObject): number | undefined {
  const outputs = Object.values(object(config.provider) ?? {}).flatMap((provider) => Object.values(object(object(provider)?.models) ?? {}))
    .map((model) => object(object(model)?.limit)?.output).filter((output): output is number => typeof output === "number");
  return outputs.length ? Math.max(...outputs) : undefined;
}

// The CA variables are paths, not secrets: an OpenShell sandbox terminates TLS with its own CA and points
// these at its bundle, and the system store does not contain that CA. Without them OpenCode and every tool
// it runs (curl, pip, git) reject the sandbox's certificates.
const TLS_TRUST = ["NODE_EXTRA_CA_CERTS", "DENO_CERT", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO"];
const INHERITED = ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", ...TLS_TRUST];
export function processEnvironment(context: AdapterContext, paths: OpenCodePaths, config: NativeObject, credentials: NativeCredentials,
  extra: Readonly<Record<string, string>> = {}, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of INHERITED) if (inherited[key] !== undefined) env[key] = inherited[key];
  const ceiling = outputCeiling(config);
  return {
    ...env, ...extra,
    HOME: context.home, XDG_CONFIG_HOME: paths.xdgConfig, XDG_DATA_HOME: paths.data,
    XDG_STATE_HOME: paths.state, XDG_CACHE_HOME: paths.cache,
    OPENCODE_DB: join(paths.data, "opencode", "opencode.db"),
    OPENCODE_CONFIG_DIR: paths.config, SC_RUNTIME_CONFIG_DIR: paths.runtime,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_SERVER_USERNAME: credentials.username, OPENCODE_SERVER_PASSWORD: credentials.password,
    OPENCODE_SERVER_EPHEMERAL_PORT: "1", OPENCODE_REQUIRE_CONTEXT_LIMIT: "1",
    ...(ceiling === undefined ? {} : { OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: String(ceiling) }),
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_NPM_INSTALL: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
    // Project opencode.json, skills, AGENTS.md and MCP remain enabled.
  };
}
