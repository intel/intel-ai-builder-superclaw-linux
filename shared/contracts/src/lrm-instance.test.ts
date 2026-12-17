// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";

import {
  LRM_CORRELATION_HEADERS, LRM_ROUTING_HEADERS, LrmCorrelationHeadersSchema, LrmRoutingHeadersSchema,
  LrmCloudProviderIdSchema, LrmDeploymentConfigSchema, LrmInstanceCloudCatalogViewSchema,
  LrmInstanceCloudProviderUpdateSchema,
  LrmInstanceCloudProviderViewSchema, LrmInstanceCloudProvidersViewSchema, LrmInstanceCredentialUpdateSchema,
  LrmInstanceLocalUpdateSchema, LrmInstanceLocalViewSchema, LrmInstanceErrorSchema, LrmInstanceDataPlaneErrorCodeSchema, LrmInstanceInternalModelInfoSchema,
  LrmInstanceModelSettingsUpdateSchema, LrmInstanceModelSettingsViewSchema, LrmInstanceUpstreamModelsSchema,
  LrmUpstreamIdSchema,
} from "./lrm-instance.js";

const emptySettings = { local: null, cloud: null, routing_balance: 0.7 };
const aliases = [
  { alias: "local-model", status: "model_not_configured", context: null, reasoning_effort: null, reasoning_efforts: null },
  { alias: "cloud-model", status: "model_not_configured", context: null, reasoning_effort: null, reasoning_efforts: null },
  { alias: "auto", status: "auto_route_not_configured", context: null, reasoning_effort: null, reasoning_efforts: null },
];

describe("LRM single-user contracts", () => {
  it("represents the initial settings view", () => {
    expect(LrmInstanceModelSettingsViewSchema.safeParse({
      saved: emptySettings, effective: emptySettings, pending: false, aliases,
    }).success).toBe(true);
  });

  it("keeps local out of cloud provider IDs and takes no owner field", () => {
    expect(LrmUpstreamIdSchema.safeParse("local").success).toBe(true);
    expect(LrmCloudProviderIdSchema.safeParse("local").success).toBe(false);
    expect(LrmCloudProviderIdSchema.safeParse("openai-1").success).toBe(true);
    expect(LrmCloudProviderIdSchema.safeParse("OpenAI").success).toBe(false);
    const settings = { ...emptySettings, cloud: { provider_id: "local", model_id: "m", reasoning_effort: "model_default" } };
    expect(LrmInstanceModelSettingsViewSchema.safeParse({
      saved: settings, effective: emptySettings, pending: true, aliases,
    }).success).toBe(false);
    expect(LrmInstanceModelSettingsViewSchema.safeParse({
      saved: emptySettings, effective: emptySettings, pending: false, aliases, owner: "x",
    }).success).toBe(false);
  });

  it("reports alias states with consistent windows", () => {
    const window = {
      upstream_id: "local", model_id: "qwen", tokenizer: "org/qwen", context: 32768,
      output_reserve: 8192, safety: 1024, usable: 23552, max_output: 31744, source: "user",
    };
    const info = (w: object) => ({
      contract_version: 1, saved_revision: 7, effective_revision: 3, pending: false,
      aliases: [
        { alias: "local-model", status: "ready", model: { upstream_id: "local", model_id: "qwen" }, window: w, vision: true, reasoning_effort: "low", reasoning_efforts: ["model_default", "low"] },
        { alias: "cloud-model", status: "upstream_not_configured", model: { upstream_id: "gone", model_id: "m" }, window: null, vision: null, reasoning_effort: null, reasoning_efforts: null },
        { alias: "auto", status: "auto_route_not_configured", model: null, window: null, vision: null, reasoning_effort: null, reasoning_efforts: null },
      ],
    });
    expect(LrmInstanceInternalModelInfoSchema.safeParse(info(window)).success).toBe(true);
    expect(LrmInstanceInternalModelInfoSchema.safeParse(info({ ...window, usable: 1 })).success).toBe(false);
    expect(LrmInstanceInternalModelInfoSchema.safeParse(info({ ...window, max_output: 31745 })).success).toBe(false);
    expect(LrmInstanceInternalModelInfoSchema.safeParse(info({ ...window, max_output: 0 })).success).toBe(false);
    expect(LrmInstanceInternalModelInfoSchema.safeParse(info({ ...window, catalog_revision: "r1" })).success).toBe(false);
    // The KaLM probe is checked per request, not reported here.
    const kalmDown = info(window);
    kalmDown.aliases[2] = { alias: "auto", status: "auto_route_unavailable", model: null, window: null, vision: null, reasoning_effort: null, reasoning_efforts: null };
    expect(LrmInstanceInternalModelInfoSchema.safeParse(kalmDown).success).toBe(false);
  });

  it("takes an optional effort in an update and always reports it in the view", () => {
    expect(LrmInstanceModelSettingsUpdateSchema.safeParse({ local: { model_id: "q" } }).success).toBe(true);
    expect(LrmInstanceModelSettingsUpdateSchema.safeParse({ local: { model_id: "q", reasoning_effort: "off" } }).success).toBe(true);
    expect(LrmInstanceModelSettingsUpdateSchema.safeParse({ cloud: { provider_id: "c", model_id: "m", reasoning_effort: "xhigh" } }).success).toBe(false);
    const saved = { local: { model_id: "q", reasoning_effort: "high" }, cloud: null, routing_balance: 0.7 };
    expect(LrmInstanceModelSettingsViewSchema.safeParse({ saved, effective: saved, pending: false, aliases }).success).toBe(true);
    expect(LrmInstanceModelSettingsViewSchema.safeParse({ saved: { ...saved, local: { model_id: "q" } }, effective: saved,
      pending: false, aliases }).success).toBe(false);
    // The view's saved copy is a valid PATCH body.
    expect(LrmInstanceModelSettingsUpdateSchema.safeParse(saved).success).toBe(true);
  });

  it("validates the deployment configuration", () => {
    const config = {
      schema_version: 2,
      local: {
        base_url: "http://local:8000/v1",
        models: { qwen: { kind: "chat", context: 32768, tokenizer: "t" } },
      },
      cloud_providers: [{
        provider_id: "minimax", type: "openai_compatible", base_url: "https://api.minimaxi.com/v1",
        api_key_env: "MINIMAX_KEY", models: {}, default_chat_model: { context: 196608, tokenizer: "unknown" },
      }],
    };
    const provider = config.cloud_providers[0];
    expect(LrmDeploymentConfigSchema.safeParse(config).success).toBe(true);
    expect(LrmDeploymentConfigSchema.safeParse({ schema_version: 2 }).success).toBe(true);
    const withProvider = (p: object) => ({ ...config, cloud_providers: [p] });
    expect(LrmDeploymentConfigSchema.safeParse(withProvider({ ...provider, provider_id: "local" })).success).toBe(false);
    expect(LrmDeploymentConfigSchema.safeParse(withProvider({ ...provider, type: "litellm" })).success).toBe(false);
    expect(LrmDeploymentConfigSchema.safeParse(withProvider({ ...provider, api_key_file: "/k" })).success).toBe(false);
    expect(LrmDeploymentConfigSchema.safeParse(withProvider({ ...provider, api_key_env: "A-B" })).success).toBe(false);
    expect(LrmDeploymentConfigSchema.safeParse({ ...config, cloud_providers: [provider, provider] }).success).toBe(false);
    // The routing embedding model is built in, not configured.
    expect(LrmDeploymentConfigSchema.safeParse({ ...config, local: { ...config.local, embedding_model: "x" } }).success)
      .toBe(false);
    expect(LrmDeploymentConfigSchema.safeParse({ ...config, edge: config.local }).success).toBe(false);
  });

  it("reports key status, who manages each upstream and catalog annotations without keys", () => {
    const provider = {
      provider_id: "minimax", type: "openai_compatible", managed_by: "deployment", display_name: null, default_context: null,
      base_url: "https://x.test/v1", key_status: "managed_by_deployment", catalog_id: "minimax",
    };
    expect(LrmInstanceCloudProvidersViewSchema.safeParse({ providers: [provider] }).success)
      .toBe(true);
    expect(LrmInstanceCloudProvidersViewSchema.safeParse({
      providers: [{ ...provider, api_key: "k" }],
    }).success).toBe(false);
    expect(LrmInstanceCloudProviderViewSchema.safeParse({
      ...provider, managed_by: "user", key_status: "configured", default_context: 196608,
    }).success).toBe(true);
    expect(LrmInstanceCloudProviderViewSchema.safeParse({ ...provider, managed_by: "x" }).success)
      .toBe(false);
    expect(LrmInstanceCloudProviderViewSchema.safeParse({ ...provider, catalog_id: null }).success)
      .toBe(true);
    const { catalog_id: _omitted, ...withoutCatalogId } = provider;
    expect(LrmInstanceCloudProvidersViewSchema.safeParse({ providers: [withoutCatalogId] })
      .success).toBe(false);
    const local = {
      managed_by: "user", base_url: "http://e/v1", default_context: 65536,
      key_status: "not_configured", routing_embedding_status: "unavailable", default: null,
    };
    expect(LrmInstanceLocalViewSchema.safeParse(local).success).toBe(true);
    const overriding = { ...local, default: { base_url: "http://d/v1", key_status: "managed_by_deployment" } };
    expect(LrmInstanceLocalViewSchema.safeParse(overriding).success).toBe(true);
    const { default: _default, ...withoutDefault } = local;
    expect(LrmInstanceLocalViewSchema.safeParse(withoutDefault).success).toBe(false);
    expect(LrmInstanceLocalViewSchema.safeParse({ ...local, default: { base_url: "http://d/v1" } }).success)
      .toBe(false);
    expect(LrmInstanceLocalViewSchema.safeParse({ ...local, routing_embedding_status: "unknown" }).success).toBe(false);
    expect(LrmInstanceLocalViewSchema.safeParse({ ...local, embedding_model: null }).success).toBe(false);
    const entry = { model_id: "m", kind: null, context: 196608, selectable: true };
    const models = (e: object) => ({ models: [e] });
    expect(LrmInstanceUpstreamModelsSchema.safeParse(models(entry)).success).toBe(true);
    expect(LrmInstanceUpstreamModelsSchema.safeParse(models({ ...entry, source: "user" })).success).toBe(false);
    expect(LrmInstanceUpstreamModelsSchema.safeParse(models({ ...entry, source: "guess" })).success).toBe(false);
  });

  it("adds and changes upstreams and keys through the API", () => {
    const local = (v: object) => LrmInstanceLocalUpdateSchema.safeParse(v).success;
    expect(local({ base_url: "http://local:8000/v1" })).toBe(true);
    expect(local({ base_url: "http://local:8000/v1", api_key: "sk-1",
      default_context: 32768 })).toBe(true);
    expect(local({ base_url: "ftp://local" })).toBe(false);
    expect(local({ base_url: "http://local/v1", api_key: "has space" })).toBe(false);
    expect(local({ base_url: "http://local/v1", api_key: "" })).toBe(false);
    expect(local({ base_url: "http://local/v1", models: {} })).toBe(false);
    const cloud = (v: object) => LrmInstanceCloudProviderUpdateSchema.safeParse(v).success;
    expect(cloud({ type: "openai_compatible", base_url: "https://api.x/v1", display_name: "X", api_key: "k" }))
      .toBe(true);
    // The type is inferred from the address when omitted.
    expect(cloud({ base_url: "https://api.x/v1" })).toBe(true);
    expect(cloud({ type: "litellm", base_url: "https://api.x/v1" })).toBe(false);
    for (const type of ["openai_chat", "openai_responses", "bedrock_converse"]) {
      expect(cloud({ type, base_url: "https://bedrock-runtime.us-west-2.amazonaws.com", api_key: "k" })).toBe(true);
    }
    expect(cloud({ type: "openai_compatible", base_url: "https://api.x/v1", api_key_env: "K" })).toBe(false);
    expect(cloud({})).toBe(true);
    expect(cloud({ api_key: "k", display_name: "Mine", default_context: 65536 })).toBe(true);
    expect(cloud({ catalog_id: "deepseek" })).toBe(false);
    // A catalog entry's address comes from the catalog, never from the request.
    expect(cloud({ catalog_id: "deepseek", base_url: "https://api.x/v1" })).toBe(false);
    expect(cloud({ catalog_id: "deepseek", type: "openai_compatible" })).toBe(false);
    expect(cloud({ catalog_id: "local" })).toBe(false);
    const key = (v: object) => LrmInstanceCredentialUpdateSchema.safeParse(v).success;
    expect(key({ api_key: "sk-abc" })).toBe(true);
    expect(key({ api_key: "sk\nabc" })).toBe(false);
    expect(key({})).toBe(false);
  });

  it("lists the provider catalog with addresses and no keys", () => {
    const entry = {
      catalog_id: "deepseek", display_name: "DeepSeek", type: "openai_compatible",
      base_url: "https://api.deepseek.com", configured: false,
    };
    const view = (e: object) => LrmInstanceCloudCatalogViewSchema.safeParse({ entries: [e] }).success;
    expect(view(entry)).toBe(true);
    expect(view({ ...entry, configured: true })).toBe(true);
    expect(view({ ...entry, api_key: "k" })).toBe(false);
    expect(view({ ...entry, type: "anthropic" })).toBe(false);
    expect(view({ ...entry, catalog_id: "local" })).toBe(false);
    const { base_url: _omitted, ...withoutAddress } = entry;
    expect(view(withoutAddress)).toBe(false);
  });

  it("accepts any positive API default_context without filling omitted inputs", () => {
    for (const [schema, body] of [
      [LrmInstanceLocalUpdateSchema, { base_url: "http://local.test/v1" }],
      [LrmInstanceCloudProviderUpdateSchema, {}],
      [LrmInstanceCloudProviderUpdateSchema, { type: "openai_compatible", base_url: "https://cloud.test/v1" }],
    ] as const) {
      expect(schema.parse(body)).not.toHaveProperty("default_context");
      for (const value of [1, 9216, 65536, Number.MAX_SAFE_INTEGER]) {
        expect(schema.safeParse({ ...body, default_context: value }).success).toBe(true);
      }
      for (const value of [null, 0, -1, 9216.5, "65536", true, Number.MAX_SAFE_INTEGER + 1]) {
        expect(schema.safeParse({ ...body, default_context: value }).success).toBe(false);
      }
      expect(schema.safeParse({ ...body, default_chat_model: { context: 65536, tokenizer: "unknown" } }).success).toBe(false);
    }
  });

  it("keeps internal revisions and window details out of the public settings view", () => {
    const view = { saved: emptySettings, effective: emptySettings, pending: false, aliases };
    for (const extra of [{ contract_version: 1 }, { saved_revision: 0 }, { effective_revision: 0 }]) {
      expect(LrmInstanceModelSettingsViewSchema.safeParse({ ...view, ...extra }).success).toBe(false);
    }
    expect(LrmInstanceModelSettingsViewSchema.safeParse({ ...view,
      aliases: aliases.map((alias) => ({ ...alias, window: null })),
    }).success).toBe(false);
  });

  it("updates at least one setting and clears models with null", () => {
    const ok = (v: object) => LrmInstanceModelSettingsUpdateSchema.safeParse(v).success;
    expect(ok({ local: { model_id: "qwen" } })).toBe(true);
    expect(ok({ local: null, cloud: null })).toBe(true);
    expect(ok(emptySettings)).toBe(true);
    expect(ok({ local_model_id: "qwen" })).toBe(false);
    expect(ok({ local: {} })).toBe(false);
    expect(ok({ cloud: { provider_id: "minimax", model_id: "m" }, routing_balance: 0 })).toBe(true);
    expect(ok({ routing_balance: 1 })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ routing_balance: null })).toBe(false);
    expect(ok({ routing_balance: 1.5 })).toBe(false);
    expect(ok({ cloud: { provider_id: "local", model_id: "m" } })).toBe(false);
    expect(ok({ cloud_model_id: "m" })).toBe(false);
    expect(ok({ local_model_id: "qwen", owner: "x" })).toBe(false);
  });

  it("limits error codes to the documented set", () => {
    expect(LrmInstanceErrorSchema.safeParse({ error: { code: "service_stopping", message: "m" } }).success).toBe(true);
    expect(LrmInstanceErrorSchema.safeParse({ error: { code: "upstream_not_found", message: "m" } }).success).toBe(true);
    expect(LrmInstanceErrorSchema.safeParse({ error: { code: "auto_route_unavailable", message: "m" } }).success)
      .toBe(true);
    for (const code of ["upstream_managed_by_deployment", "key_managed_by_deployment", "api_key_required",
      "upstream_probe_failed", "catalog_provider_reserved"]) {
      expect(LrmInstanceErrorSchema.safeParse({ error: { code, message: "m" } }).success).toBe(true);
    }
    expect(LrmInstanceErrorSchema.safeParse({ error: { code: "invalid_user_credential", message: "m" } }).success)
      .toBe(false);
  });

  it("keeps management errors in the LRM contract but outside its inference subset", () => {
    for (const code of ["upstream_not_found", "upstream_managed_by_deployment", "catalog_provider_reserved",
      "key_managed_by_deployment", "api_key_required", "upstream_probe_failed", "context_window_required",
      "model_not_selectable", "model_probe_failed"]) {
      expect(LrmInstanceErrorSchema.safeParse({ error: { code, message: "Management hint" } }).success).toBe(true);
      expect(LrmInstanceDataPlaneErrorCodeSchema.safeParse(code).success).toBe(false);
    }
    for (const code of ["invalid_request", "internal_error", "context_length_exceeded", "context_compaction_exhausted"]) {
      expect(LrmInstanceDataPlaneErrorCodeSchema.safeParse(code).success).toBe(true);
    }
  });

  it("declares the chat correlation and routing headers, with names matching their schemas", () => {
    expect(Object.keys(LrmCorrelationHeadersSchema.shape).sort()).toEqual(Object.values(LRM_CORRELATION_HEADERS).sort());
    expect(Object.keys(LrmRoutingHeadersSchema.shape).sort()).toEqual(Object.values(LRM_ROUTING_HEADERS).sort());
    expect(LrmCorrelationHeadersSchema.safeParse({}).success).toBe(true);
    expect(LrmCorrelationHeadersSchema.safeParse({ "superclaw-session": "ses_1", "x-opencode-turn-id": "msg_01J" }).success)
      .toBe(true);
    expect(LrmCorrelationHeadersSchema.safeParse({ "x-opencode-turn-id": "-msg" }).success).toBe(false);
    expect(LrmRoutingHeadersSchema.safeParse({ "x-lrm-routed-alias": "auto", "x-lrm-physical-model": "m",
      "x-lrm-config-revision": "1" }).success).toBe(false);
  });
});
