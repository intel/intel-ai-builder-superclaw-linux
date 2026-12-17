import { z } from "zod";

export const ProductProfileIdSchema = z.enum(["lite", "standard", "pro"]);
export type ProductProfileId = z.infer<typeof ProductProfileIdSchema>;

export const ProductProfileSidecarIdSchema = z.enum(["intent-classifier", "hdr-sidecar"]);
export type ProductProfileSidecarId = z.infer<typeof ProductProfileSidecarIdSchema>;

export const ProductProfileFeatureFlagsSchema = z
  .object({
    intent_classifier: z.boolean(),
    local_tts: z.boolean(),
    local_vision: z.boolean(),
    hybrid_coding_agent: z.boolean(),
    hybrid_deep_research_agent: z.boolean(),
    email_agent: z.boolean(),
    skills_ui: z.boolean(),
    agent_authoring: z.boolean(),
  })
  .strict();
export type ProductProfileFeatureFlags = z.infer<typeof ProductProfileFeatureFlagsSchema>;

export const ProductProfileDescriptorSchema = z
  .object({
    schema_version: z.literal(1),
    profile: ProductProfileIdSchema,
    display_name: z.string().min(1),
    description: z.string().min(1),
    required_sidecars: z.array(ProductProfileSidecarIdSchema).max(2),
    feature_flags: ProductProfileFeatureFlagsSchema,
  })
  .strict();
export type ProductProfileDescriptor = z.infer<typeof ProductProfileDescriptorSchema>;
