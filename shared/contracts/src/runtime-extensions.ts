// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export const EXTENSION_SKILL_LIMITS = { file_bytes: 10_000_000, total_bytes: 50_000_000, files: 200, archive_bytes: 51_000_000 } as const;
export const RuntimeExtensionNameSchema = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/);
export const RuntimeMcpNameSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.-]+$/).refine((value) => value !== "." && value !== "..", "Invalid MCP name");
export const RuntimeExtensionWriteSchema = z.object({ reload_required: z.literal(true) }).strict();
export const RuntimeExtensionDiagnosticSchema = z.object({
  name: z.string(),
  reason: z.enum(["unsupported_name", "unsupported_entry", "unsupported_configuration", "unreadable"]),
}).strict();
export const RuntimeSkillSchema = z.object({
  name: RuntimeExtensionNameSchema,
  description: z.string().nullable(),
  state: z.enum(["loaded", "not_loaded"]),
  validation_error: z.string().nullable(),
}).strict();
export const RuntimeSkillPageSchema = z.object({
  items: z.array(RuntimeSkillSchema), diagnostics: z.array(RuntimeExtensionDiagnosticSchema), next_cursor: z.null(),
}).strict();
export const RuntimeSkillDetailSchema = z.object({
  name: RuntimeExtensionNameSchema,
  files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative() }).strict()),
  skill_md: z.string(),
}).strict();

const RemoteUrlSchema = z.string().max(4096).refine((value) => {
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
}, "Expected an HTTP(S) URL without embedded credentials");
const HeaderNameSchema = z.string().min(1).max(256).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const HeaderValueSchema = z.string().max(16_384).regex(/^[\t\x20-\x7e]*$/, "Expected a valid HTTP header value");
const RemoteMcpFields = {
  type: z.literal("remote"), url: RemoteUrlSchema,
  enabled: z.boolean().optional(), timeout: z.number().int().positive().optional(),
  oauth: z.literal(false).optional(),
};
export const RuntimeMcpUpdateSchema = z.object({
  ...RemoteMcpFields,
  headers: z.record(HeaderNameSchema, HeaderValueSchema).refine((headers) => Object.keys(headers).length <= 100, "At most 100 headers").optional(),
}).strict();
export const RuntimeMcpViewSchema = z.object({
  name: RuntimeMcpNameSchema, ...RemoteMcpFields,
  headers: z.record(HeaderNameSchema, z.null()),
}).strict();
// TODO: Add "all"/"local" together with Adapter filtering and secret-safe local read schemas.
export const RuntimeMcpListQuerySchema = z.object({ type: z.literal("remote").default("remote").optional() }).strict();
export const RuntimeMcpPageSchema = z.object({
  type: z.literal("remote"), items: z.array(RuntimeMcpViewSchema),
  diagnostics: z.array(RuntimeExtensionDiagnosticSchema), next_cursor: z.null(),
}).strict();
export type RuntimeExtensionDiagnostic = z.infer<typeof RuntimeExtensionDiagnosticSchema>;
export type RuntimeMcpUpdate = z.infer<typeof RuntimeMcpUpdateSchema>;
export type RuntimeMcpView = z.infer<typeof RuntimeMcpViewSchema>;
export type RuntimeMcpPage = z.infer<typeof RuntimeMcpPageSchema>;
export type RuntimeSkill = z.infer<typeof RuntimeSkillSchema>;
export type RuntimeSkillPage = z.infer<typeof RuntimeSkillPageSchema>;
export type RuntimeSkillDetail = z.infer<typeof RuntimeSkillDetailSchema>;
