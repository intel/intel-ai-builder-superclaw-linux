// SPDX-License-Identifier: Apache-2.0
/**
 * Per-instance contracts owned by LRM.
 * Runtime forwards management requests unchanged.
 */
import { z } from "zod";

export const LRM_ALIASES = ["local-model", "cloud-model", "auto"] as const;
export const LrmAliasSchema = z.enum(LRM_ALIASES);

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const modelId = z.string().min(1).max(512).regex(/\S/);
const positiveTokens = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const tokenizer = z.string().min(1).max(512).regex(/^\S+$/);
const balance = z.number().min(0).max(1);

export const LRM_LOCAL_UPSTREAM_ID = "local";

/**
 * Management request header: the milliseconds the caller still waits for the answer, a positive decimal integer.
 * Runtime sends it on every management request; `PATCH P/model-settings` stops probing when it runs out and answers
 * 504 `model_probe_timeout` without saving. Without it LRM sets no overall limit.
 */
export const LRM_DEADLINE_HEADER = "x-lrm-deadline-ms";

const correlationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/);

/**
 * Chat request headers that correlate a call with the agent's session, message and turn. The agent profile's plugins
 * send them; LRM reads them, each optional. A malformed session, message or turn ID is 400 `invalid_request`.
 */
export const LRM_CORRELATION_HEADERS = {
  /** The OpenCode session. Stored with the call's usage. */
  session_id: "superclaw-session",
  /** The OpenCode agent name; LRM reads its first 64 characters. */
  agent: "superclaw-agent",
  /** The originating OpenCode user message. Stored with the call's usage. */
  message_id: "x-opencode-message-id",
  /** The root session's user message that started the turn; a delegated agent's calls carry the same one. */
  turn_id: "x-opencode-turn-id",
} as const;

/**
 * The correlation headers, each optional. A local-model call carrying session and message is keyed by
 * (session, message, agent), so a retry with the same values keeps its place in the local queue; calls with the
 * same turn ID keep that turn's order.
 */
export const LrmCorrelationHeadersSchema = z.looseObject({
  "superclaw-session": correlationId.optional(),
  "superclaw-agent": z.string().optional(),
  "x-opencode-message-id": correlationId.optional(),
  "x-opencode-turn-id": correlationId.optional(),
});
export type LrmCorrelationHeaders = z.infer<typeof LrmCorrelationHeadersSchema>;

/**
 * Chat response headers naming what served a routed request, for logs and diagnosis; no component decides behavior
 * on them, and a caller may ignore them.
 */
export const LRM_ROUTING_HEADERS = {
  /** The alias the request was routed to: `local-model` or `cloud-model` for `auto`, otherwise the requested one. */
  routed_alias: "x-lrm-routed-alias",
  /** The upstream model ID, percent-encoded. */
  physical_model: "x-lrm-physical-model",
  /** The model configuration revision the request was resolved against. */
  config_revision: "x-lrm-config-revision",
} as const;

export const LrmRoutingHeadersSchema = z.looseObject({
  "x-lrm-routed-alias": z.enum(["local-model", "cloud-model"]),
  "x-lrm-physical-model": z.string().min(1),
  "x-lrm-config-revision": z.string().regex(/^(0|[1-9][0-9]*)$/),
});
export type LrmRoutingHeaders = z.infer<typeof LrmRoutingHeadersSchema>;
/** `local` or a cloud provider's `provider_id`. */
export const LrmUpstreamIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
/** `local` is reserved for the local-model upstream and cannot name a cloud provider. */
export const LrmCloudProviderIdSchema = LrmUpstreamIdSchema.refine((id) => id !== LRM_LOCAL_UPSTREAM_ID, {
  message: "local is reserved",
});

const baseUrl = z.string().url().regex(/^https?:\/\/[^\s]+$/);
/** Name of the environment variable the router reads an upstream's key from at startup; chosen by the deployment. */
const envName = z.string().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
/**
 * How LRM speaks to a cloud provider; LRM's own data plane stays OpenAI Chat Completions (§2.2). `openai_compatible`:
 * an OpenAI-style address whose protocol LRM detects per model when the model is saved (Chat Completions, else OpenAI
 * Responses). `openai_chat` / `openai_responses`: that address with the protocol fixed. `bedrock_converse`: Amazon
 * Bedrock Converse at `https://bedrock-runtime.{region}.amazonaws.com` with a Bedrock API key. OpenAI-style providers
 * list models from `GET {base_url}/models`, Bedrock from that region's control plane. The local-model upstream always
 * speaks Chat Completions.
 */
const providerType = z.enum(["openai_compatible", "openai_chat", "openai_responses", "bedrock_converse"]);
const displayName = z.string().min(1).max(128).regex(/\S/);
const chatModel = z.object({ kind: z.literal("chat"), context: positiveTokens, tokenizer }).strict();
const embeddingModel = z.object({
  kind: z.literal("embedding"),
  context: positiveTokens,
  dimensions: z.number().int().positive().max(65536),
  tokenizer,
}).strict();
/** Keys are the upstream's `/models` IDs. */
const declaredModels = z.record(modelId, z.discriminatedUnion("kind", [chatModel, embeddingModel]));
/** Window metadata for chat models the upstream serves but `models` does not list (§2.5). */
const defaultChatModel = z.object({ context: positiveTokens, tokenizer }).strict();

/**
 * The local-model upstream. The routing embedding model is built into the router (it must match the trained routing
 * artefacts) and is not configured here; the router probes this upstream for it (§2.4).
 */
const localConfig = z.object({
  base_url: baseUrl,
  api_key_env: envName.optional(),
  models: declaredModels,
  default_chat_model: defaultChatModel.optional(),
}).strict();
const cloudProviderConfig = z.object({
  provider_id: LrmCloudProviderIdSchema,
  type: providerType,
  base_url: baseUrl,
  display_name: displayName.optional(),
  api_key_env: envName.optional(),
  models: declaredModels,
  default_chat_model: defaultChatModel.optional(),
}).strict();

/**
 * Deployment configuration (§4.6), read at startup. Cloud providers are read-only through the API; local is a
 * default the API may override. The API may also add cloud providers under other IDs (§2.2).
 */
export const LrmDeploymentConfigSchema = z.object({
  schema_version: z.literal(2),
  local: localConfig.optional(),
  cloud_providers: z.array(cloudProviderConfig).max(64).optional(),
}).strict().refine(
  (c) => new Set((c.cloud_providers ?? []).map((p) => p.provider_id)).size === (c.cloud_providers ?? []).length,
  { message: "provider_id must be unique", path: ["cloud_providers"] },
);

/** Write-only keys. `unavailable` is reserved for keys the router cannot decrypt. */
export const LrmInstanceKeyStatusSchema = z.enum(["not_configured", "configured", "unavailable", "managed_by_deployment"]);

/** Who defines an upstream: the deployment configuration or the API. */
export const LrmInstanceUpstreamManagerSchema = z.enum(["deployment", "user"]);

/** Result of the last probe of the local-model upstream for the built-in routing embedding model (KaLM). */
export const LrmInstanceRoutingEmbeddingStatusSchema = z.enum(["available", "unavailable"]);

/**
 * The local-model upstream in use, present when the deployment or the API defines it. The deployment's
 * local is a default that an API-defined local (`managed_by: "user"`) overrides; `default` is that deployment default,
 * restored when the override is deleted, or null when the deployment defines none.
 */
export const LrmInstanceLocalViewSchema = z.object({
  managed_by: LrmInstanceUpstreamManagerSchema,
  base_url: baseUrl,
  key_status: LrmInstanceKeyStatusSchema,
  default_context: positiveTokens.nullable(),
  routing_embedding_status: LrmInstanceRoutingEmbeddingStatusSchema,
  default: z.object({ base_url: baseUrl, key_status: LrmInstanceKeyStatusSchema }).strict().nullable(),
}).strict();

const cloudProvider = z.object({
  provider_id: LrmCloudProviderIdSchema,
  type: providerType,
  managed_by: LrmInstanceUpstreamManagerSchema,
  display_name: displayName.nullable(),
  base_url: baseUrl,
  key_status: LrmInstanceKeyStatusSchema,
  default_context: positiveTokens.nullable(),
  /** The matching catalog entry (its `provider_id`), or null for a provider outside the catalog. */
  catalog_id: LrmCloudProviderIdSchema.nullable(),
}).strict();

/** Cloud providers, deployment ones in deployment order and then API ones in creation order; never local. */
export const LrmInstanceCloudProvidersViewSchema = z.object({
  providers: z.array(cloudProvider),
}).strict();

/** The provider just added or changed. */
export const LrmInstanceCloudProviderViewSchema = cloudProvider;

/**
 * The built-in cloud providers, in catalog order. A catalog entry is added as the cloud provider
 * whose `provider_id` equals its `catalog_id`; `configured` is whether that provider exists, from the deployment or
 * the API.
 */
export const LrmInstanceCloudCatalogViewSchema = z.object({
  entries: z.array(z.object({
    catalog_id: LrmCloudProviderIdSchema,
    display_name: displayName,
    type: providerType,
    base_url: baseUrl,
    configured: z.boolean(),
  }).strict()),
}).strict();

/** An upstream key: printable ASCII without spaces. Write-only; no response or log carries it. */
const apiKey = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);

/**
 * Set the local-model upstream, overriding the deployment's default if it defines one. An omitted `api_key`
 * keeps the key stored for the API-defined local, never the default's; an omitted `default_context` uses the
 * development default window (§2.5).
 */
export const LrmInstanceLocalUpdateSchema = z.object({
  base_url: baseUrl,
  api_key: apiKey.optional(),
  default_context: positiveTokens.optional(),
}).strict();

/**
 * The path's provider_id selects the request shape. Catalog IDs take type and address from the catalog;
 * other IDs require base_url and may name the type. An omitted default_context uses the cloud development default.
 */
export const LrmInstanceCloudProviderUpdateSchema = z.union([
  z.object({
    display_name: displayName.optional(),
    api_key: apiKey.optional(),
    default_context: positiveTokens.optional(),
  }).strict().meta({ id: "LrmInstanceCatalogProviderUpdate" }),
  z.object({
    /** Omitted: `bedrock_converse` for a Bedrock runtime address, otherwise `openai_compatible`. */
    type: providerType.optional(),
    base_url: baseUrl,
    display_name: displayName.optional(),
    api_key: apiKey.optional(),
    default_context: positiveTokens.optional(),
  }).strict().meta({ id: "LrmInstanceCustomProviderUpdate" }),
]);

/** Write the key of an upstream whose key the deployment does not provide. */
export const LrmInstanceCredentialUpdateSchema = z.object({ api_key: apiKey }).strict();

/** The upstream's live `/models` in upstream order, annotated with deployment metadata. */
export const LrmInstanceUpstreamModelsSchema = z.object({
  models: z.array(z.object({
    model_id: modelId,
    kind: z.enum(["chat", "embedding"]).nullable(),
    context: positiveTokens.nullable(),
    /** Not an embedding model and a usable window is known. */
    selectable: z.boolean(),
  }).strict()),
}).strict();

const cloudModel = z.object({ provider_id: LrmCloudProviderIdSchema, model_id: modelId }).strict();
const localModel = z.object({ model_id: modelId }).strict();

/**
 * Reasoning effort of a model. `model_default` sends no reasoning parameter and
 * is always available; the others are available when the model accepted them at save.
 */
export const LrmReasoningEffortSchema = z.enum(["model_default", "off", "low", "medium", "high"]);
const effort = LrmReasoningEffortSchema;
/** In a PATCH body: an omitted `reasoning_effort` is `model_default`. */
const cloudModelUpdate = cloudModel.extend({ reasoning_effort: effort.optional() });
const localModelUpdate = localModel.extend({ reasoning_effort: effort.optional() });
/** In the view: always present, so `saved` and `effective` can be sent back as a PATCH body. */
const cloudModelView = cloudModel.extend({ reasoning_effort: effort });
const localModelView = localModel.extend({ reasoning_effort: effort });

/** One copy of the model settings (§2.3): `local` is a model of the local-model upstream. */
const modelSettings = z.object({
  local: localModelView.nullable(),
  cloud: cloudModelView.nullable(),
  routing_balance: balance,
}).strict();

const settingsPatch = z.object({
  local: localModelUpdate.nullable().optional(),
  cloud: cloudModelUpdate.nullable().optional(),
  routing_balance: balance.optional(),
}).strict();
/**
 * Partial update of the saved settings; omitted fields stay, null clears a model. The union keeps
 * "at least one field" in JSON Schema and generated Python too.
 */
export const LrmInstanceModelSettingsUpdateSchema = z.union([
  settingsPatch.extend({ local: localModelUpdate.nullable() }),
  settingsPatch.extend({ cloud: cloudModelUpdate.nullable() }),
  settingsPatch.extend({ routing_balance: balance }),
]);

/**
 * Window of an effective model: declared context minus the router's output reserve and safety margin (§2.5).
 * `max_output` is the largest generation request the router accepts for the alias, independent of `output_reserve`.
 */
export const LrmInstanceWindowSchema = z.object({
  upstream_id: LrmUpstreamIdSchema,
  model_id: modelId,
  tokenizer,
  context: positiveTokens,
  output_reserve: z.number().int().nonnegative(),
  safety: z.number().int().nonnegative(),
  usable: positiveTokens,
  max_output: positiveTokens,
  source: z.enum(["deployment", "user"]),
}).strict().refine((w) => w.usable === w.context - w.output_reserve - w.safety, {
  message: "usable must equal context - output_reserve - safety",
  path: ["usable"],
}).refine((w) => w.max_output <= w.context - w.safety, {
  message: "max_output must not exceed context - safety",
  path: ["max_output"],
});

/**
 * Configuration only: `auto` is `ready` once local and cloud are, whatever the KaLM probe's outcome. Inference checks the
 * probe per request (`auto_route_unavailable`), so a model list built from this does not change when the probe ends.
 */
export const LrmInstanceAliasStatusSchema = z.enum([
  "ready", "model_not_configured", "auto_route_not_configured", "upstream_not_configured", "context_window_unknown",
]);

/** Public settings and alias context from the same settings and upstream snapshots. */
export const LrmInstanceModelSettingsViewSchema = z.object({
  saved: modelSettings,
  effective: modelSettings,
  pending: z.boolean(),
  aliases: z.array(z.object({
    alias: z.enum(LRM_ALIASES),
    status: LrmInstanceAliasStatusSchema,
    context: positiveTokens.nullable(),
    /** The effective default effort; null for auto or an alias that is not `ready`. */
    reasoning_effort: effort.nullable(),
    /** Efforts the effective model accepted at save, in enum order, always with `model_default`; null as above. */
    reasoning_efforts: z.array(effort).min(1).nullable(),
  }).strict()).length(LRM_ALIASES.length),
}).strict();

/** Loopback-only coordination and window wiring, consumed by Runtime. */
export const LrmInstanceInternalModelInfoSchema = z.object({
  contract_version: z.literal(1),
  saved_revision: revision,
  effective_revision: revision,
  pending: z.boolean(),
  aliases: z.array(z.object({
    alias: z.enum(LRM_ALIASES),
    status: LrmInstanceAliasStatusSchema,
    /** For auto, the model whose window is reported; the model serving a request is chosen per request. */
    model: z.object({ upstream_id: LrmUpstreamIdSchema, model_id: modelId }).strict().nullable(),
    /** Null unless `status` is `ready`. */
    window: LrmInstanceWindowSchema.nullable(),
    /**
     * Whether the model takes image input, from the probe when the model was saved. Null when that is unknown:
     * the probe was inconclusive or predates this field, the alias is not `ready`, or the alias is `auto`.
     */
    vision: z.boolean().nullable(),
    /** The effective default effort; null for auto or an alias that is not `ready`. */
    reasoning_effort: effort.nullable(),
    /** Efforts the effective model accepted at save, in enum order, always with `model_default`; null as above. */
    reasoning_efforts: z.array(effort).min(1).nullable(),
  }).strict()).length(LRM_ALIASES.length),
}).strict();

/**
 * The local model queue, loopback-only, read by Runtime while turns run. One entry per ticket with a queue key, in
 * `position` order. `position` is 1 plus the tickets that arrived earlier and are waiting (keyed or not) or away
 * between retries; `waited_ms` counts from the ticket's first arrival on LRM's monotonic clock. `message_id` is the
 * message part of the ticket's queue key, the user message the call answers. `away` is true while
 * the ticket's request is away between retries or was cancelled while waiting.
 */
export const LrmLocalQueueSchema = z.object({
  limit: z.number().int().min(1),
  in_flight: z.number().int().nonnegative(),
  waiting: z.array(z.object({
    /** Opaque, unique to one ticket across LRM restarts; a different value is a different ticket. */
    ticket_id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    session_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/),
    message_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/),
    agent: z.string().max(64),
    position: z.number().int().min(1),
    waited_ms: z.number().int().nonnegative(),
    away: z.boolean(),
  }).strict()),
}).strict();

/** Error body; `code` is the stable field, `message` an English developer hint (§4.5). */
export const LrmInstanceErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      /** 400 for a query parameter or a malformed data-plane request; 422 for a management body. */
      "invalid_request",
      /** 503: persistent data could not be read or written. */
      "storage_unavailable",
      /** 503, retry after restart: the router is stopping. */
      "service_stopping",
      /** 500: an unhandled router failure; details are logged under a request ID, never returned. */
      "internal_error",
       /** 404: neither the deployment nor the API defines such an upstream (or local). */
      "upstream_not_found",
      /** 409: the deployment defines this upstream. */
      "upstream_managed_by_deployment",
      /** 409: the `provider_id` belongs to a catalog entry and the body includes `type` or `base_url`. */
      "catalog_provider_reserved",
      /** 409: the deployment provides this upstream's key. */
      "key_managed_by_deployment",
      /** 424: a stored credential cannot be decrypted, or no deployment master key is available to save one. */
      "credentials_unavailable",
      /**
       * 409: the address changes, a key is stored and no `api_key` is given. A stored key is never sent
       * to another address; provide a new key or clear it first.
       */
      "api_key_required",
      /** 424: `/models` with the candidate address and key failed; nothing changed. */
      "upstream_probe_failed",
      /** Upstream failures (§4.5): 502 for 401/403. */
      "upstream_auth",
      /** 429. */
      "upstream_rate_limited",
      /** 502 for 404. */
      "upstream_model_unavailable",
      /**
       * 504: 408, or no response in time to a request the provider received, so a retry repeats inference.
       * OpenCode does not retry it when `OPENCODE_LRM_TIMEOUT_FAIL_FAST` is set.
       */
      "upstream_timeout",
      /** 400: another 4xx. */
      "upstream_rejected",
      /** 502: 5xx, unreachable, or a connect timeout (the request was not sent). */
      "upstream_unavailable",
      /** 502: not valid JSON or not a model list. */
      "upstream_invalid_response",
      /**
       * 503 with Retry-After while the request's total queue time lasts, then 424: the local model service had no free
       * request slot; the request was not sent. A retry after the 503 with the same correlation headers
       * (`LRM_CORRELATION_HEADERS`) keeps the request's queue place; the 424 is final.
       */
      "local_model_busy",
      /** 424: the requested role has no model. */
      "model_not_configured",
      /** 424: auto needs both local and cloud. */
      "auto_route_not_configured",
      /** 424: the model's upstream is not configured. */
      "provider_not_configured",
      /** 503: the effective model's window is unknown. */
      "context_window_unknown",
      /** 422: the model has no declared window and its upstream no default. */
      "context_window_required",
      /** 422: the deployment declares the model as an embedding model. */
      "model_not_selectable",
      /** 424: the model did not answer a test chat; the settings are unchanged. */
      "model_probe_failed",
      /**
       * 504, SA16: probing the submitted models did not finish within the caller's deadline
       * (`LRM_DEADLINE_HEADER`); nothing was saved, then or later. Retrying, or saving one model at a time, may succeed.
       */
      "model_probe_timeout",
      /** 422, SA16: the submitted `reasoning_effort` is not among the efforts the model accepted; nothing changed. */
      "reasoning_effort_unsupported",
      /**
       * 424: the KaLM probe failed, or the routing artefacts are unusable. A request during the startup probe
       * waits for it instead. Not a 5xx, and its message avoids transient-failure wording, so OpenCode does not retry.
       */
      "auto_route_unavailable",
      /** 502: the KaLM call or scoring failed. */
      "auto_route_failed",
      /** 400: compaction signal; the prompt exceeds the selected model's window. */
      "context_length_exceeded",
      /** 400: still too long after compaction, or no session to compact. */
      "context_compaction_exhausted",
    ]),
    message: z.string(),
  }).strict(),
}).strict();

/** Explicit inference failure subset; management-only additions do not expand the public Turn contract. */
export const LrmInstanceDataPlaneErrorCodeSchema = LrmInstanceErrorSchema.shape.error.shape.code.extract([
  "invalid_request", "storage_unavailable", "service_stopping", "internal_error", "credentials_unavailable",
  "upstream_auth", "upstream_rate_limited", "upstream_model_unavailable", "upstream_timeout", "upstream_rejected",
  "upstream_unavailable", "upstream_invalid_response", "local_model_busy", "model_not_configured", "auto_route_not_configured",
  "provider_not_configured", "context_window_unknown", "auto_route_unavailable", "auto_route_failed",
  "context_length_exceeded", "context_compaction_exhausted",
]);
export type LrmInstanceDataPlaneErrorCode = z.infer<typeof LrmInstanceDataPlaneErrorCodeSchema>;

export type LrmDeploymentConfig = z.infer<typeof LrmDeploymentConfigSchema>;
export type LrmReasoningEffort = z.infer<typeof LrmReasoningEffortSchema>;
export type LrmInstanceKeyStatus = z.infer<typeof LrmInstanceKeyStatusSchema>;
export type LrmInstanceUpstreamManager = z.infer<typeof LrmInstanceUpstreamManagerSchema>;
export type LrmInstanceRoutingEmbeddingStatus = z.infer<typeof LrmInstanceRoutingEmbeddingStatusSchema>;
export type LrmInstanceLocalView = z.infer<typeof LrmInstanceLocalViewSchema>;
export type LrmInstanceCloudProvidersView = z.infer<typeof LrmInstanceCloudProvidersViewSchema>;
export type LrmInstanceCloudProviderView = z.infer<typeof LrmInstanceCloudProviderViewSchema>;
export type LrmInstanceCloudCatalogView = z.infer<typeof LrmInstanceCloudCatalogViewSchema>;
export type LrmInstanceLocalUpdate = z.infer<typeof LrmInstanceLocalUpdateSchema>;
export type LrmInstanceCloudProviderUpdate = z.infer<typeof LrmInstanceCloudProviderUpdateSchema>;
export type LrmInstanceCredentialUpdate = z.infer<typeof LrmInstanceCredentialUpdateSchema>;
export type LrmInstanceUpstreamModels = z.infer<typeof LrmInstanceUpstreamModelsSchema>;
export type LrmInstanceModelSettingsView = z.infer<typeof LrmInstanceModelSettingsViewSchema>;
export type LrmInstanceModelSettingsUpdate = z.infer<typeof LrmInstanceModelSettingsUpdateSchema>;
export type LrmInstanceWindow = z.infer<typeof LrmInstanceWindowSchema>;
export type LrmInstanceInternalModelInfo = z.infer<typeof LrmInstanceInternalModelInfoSchema>;
export type LrmLocalQueue = z.infer<typeof LrmLocalQueueSchema>;
export type LrmInstanceError = z.infer<typeof LrmInstanceErrorSchema>;
