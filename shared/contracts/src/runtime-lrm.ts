// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { RuntimeProblemSchema } from "./runtime-problem.js";
import { LrmInstanceErrorSchema } from "./lrm-instance.js";

/**
 * Runtime facade of the LRM-owned DTOs in lrm-instance.ts: the `lrm.*` routes of `RUNTIME_ROUTES`
 * under this prefix. Apply is internal only.
 */
export const RUNTIME_LRM_PREFIX = "/v1/lrm";

/** Runtime normalizes LRM business, transport and admission errors to Problem. */
export const RuntimeLrmProblemSchema = z.object({
  ...RuntimeProblemSchema.shape,
  type: z.enum([
    "urn:superclaw:unauthorized",
    "urn:superclaw:rate_limited",
    "urn:superclaw:not_ready",
    "urn:superclaw:internal",
    "urn:superclaw:lrm_unavailable",
    "urn:superclaw:lrm_timeout",
    "urn:superclaw:lrm_invalid_response",
    "urn:superclaw:model_settings_unavailable",
    "urn:superclaw:not_found",
    "urn:superclaw:method_not_allowed",
    "urn:superclaw:payload_too_large",
    ...LrmInstanceErrorSchema.shape.error.shape.code.options.map((code) => `urn:superclaw:${code}` as const),
  ]),
  status: z.number().int().min(400).max(599),
}).strict();
export type RuntimeLrmProblem = z.infer<typeof RuntimeLrmProblemSchema>;

/** Closed set of public model-settings failure codes; any other upstream failure is `model_settings_failed`. */
export const RuntimeModelSettingsErrorCodeSchema = z.enum(["lrm_unavailable", "lrm_timeout", "lrm_invalid_response",
  "storage_unavailable", "service_stopping", "model_configuration_not_applied", "model_settings_failed"]);
export type RuntimeModelSettingsErrorCode = z.infer<typeof RuntimeModelSettingsErrorCodeSchema>;

/** Volatile coordination state, not another copy of LRM's persisted model settings. */
export const RuntimeModelSettingsStatusSchema = z.object({
  state: z.enum(["initializing", "idle", "pending", "applying", "failed", "stopped"]),
  saved_revision: z.number().int().nonnegative().nullable(),
  effective_revision: z.number().int().nonnegative().nullable(),
  error: z.object({ code: RuntimeModelSettingsErrorCodeSchema, message: z.string().min(1) }).strict().nullable(),
}).strict();
export type RuntimeModelSettingsStatus = z.infer<typeof RuntimeModelSettingsStatusSchema>;
