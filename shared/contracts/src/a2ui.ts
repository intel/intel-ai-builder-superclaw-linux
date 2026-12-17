// SPDX-License-Identifier: Apache-2.0
/** Immutable A2UI v1.0 display snapshots. Owner: Runtime; validated at the Adapter boundary. */
import { z } from "zod";

export const A2UI_VERSION = "1.0";
export const SUPERCLAW_A2UI_CATALOG_ID = "urn:superclaw:a2ui:catalog:v1";
export const A2UI_LIMITS = { text: 4000, description: 500, carouselSlides: 20, components: 64, imageAssets: 20 } as const;
/** An ASCII subset of the UAX #31 identifiers A2UI v1.0 requires, so every validator agrees on it. */
export const A2UI_COMPONENT_ID_PATTERN = "^[A-Za-z_][A-Za-z0-9_]*$";
/** Customer-owned media identifiers, preserved verbatim (not UI component IDs or local paths). */
export const A2UI_ASSET_UUID_PATTERN = "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$";
export const A2uiAssetIdSchema = z.string().length(36).regex(new RegExp(A2UI_ASSET_UUID_PATTERN));

export const A2uiImageAssetSchema = z.object({
  id: A2uiAssetIdSchema,
  asset_type: z.literal("IMAGE"),
  original_filename: z.string().max(500).optional(),
  mime_type: z.string().regex(/^image\/[A-Za-z0-9.+-]+$/).max(100).optional(),
  primary_date: z.iso.datetime({ offset: true }).optional(),
  tags: z.array(z.string().max(200)).max(50).optional(),
  llm_summary: z.string().max(A2UI_LIMITS.text).optional(),
}).strict();
export type A2uiImageAsset = z.infer<typeof A2uiImageAssetSchema>;
export const A2uiImageAssetsSchema = z.array(A2uiImageAssetSchema).min(1).max(A2UI_LIMITS.imageAssets)
  .refine((assets) => new Set(assets.map((asset) => asset.id)).size === assets.length, "Image asset IDs must be unique")
  .describe("Optional immutable metadata for customer UUID images referenced by this tool's A2UI. IDs are unique and match Image.url exactly. " +
    "Partial coverage is allowed; omit when unavailable. HTTP(S) and workspace images need no asset metadata. " +
    "primary_date and llm_summary retain their upstream meaning; they are not necessarily capture time or verified facts.");
export type A2uiImageAssets = z.infer<typeof A2uiImageAssetsSchema>;

export const A2uiImageUrlSchema = z.string().describe("Opaque image reference. Clients validate and resolve it before rendering.");

const id = z.string().regex(new RegExp(A2UI_COMPONENT_ID_PATTERN));
export const A2uiTextSchema = z.object({ id, component: z.literal("Text"), text: z.string().max(A2UI_LIMITS.text),
  variant: z.enum(["caption", "body"]).optional() }).strict();
export const A2uiImageSchema = z.object({ id, component: z.literal("Image"), url: A2uiImageUrlSchema,
  description: z.string().max(A2UI_LIMITS.description).optional(),
  fit: z.enum(["contain", "cover", "fill", "none", "scaleDown"]).optional(),
  variant: z.enum(["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"]).optional() }).strict();
export const A2uiColumnSchema = z.object({ id, component: z.literal("Column"), children: z.array(id) }).strict();
export const A2uiCardSchema = z.object({ id, component: z.literal("Card"), child: id }).strict();
export const A2uiCarouselSchema = z.object({ id, component: z.literal("Carousel"),
  children: z.array(id).min(1).max(A2UI_LIMITS.carouselSlides) }).strict();
const formKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const formLabel = z.string().regex(/^[\s\S]{1,120}$/u);
const formText = z.string().regex(/^[\s\S]{0,4000}$/u);
const formValue = z.string().regex(/^[\s\S]{1,120}$/u);
const formField = { key: formKey, label: formLabel };
const formOption = z.object({ label: formLabel, value: formValue }).strict();
const formItem = z.object({ id: formValue, label: formLabel, preview: A2uiImageUrlSchema.optional() }).strict();
const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

export const A2uiFormFieldSchema = z.discriminatedUnion("kind", [
  z.object({ ...formField, kind: z.literal("readonly"), value: formText }).strict(),
  z.object({ ...formField, kind: z.literal("text"), value: formText }).strict(),
  z.object({ ...formField, kind: z.literal("select"), value: formValue, options: z.array(formOption).min(1).max(32) }).strict(),
  z.object({ ...formField, kind: z.literal("imageSelection"), items: z.array(formItem).min(1).max(20) }).strict(),
]);
export const A2uiFormActionSchema = z.discriminatedUnion("mode", [
  z.object({ id: formKey, label: formLabel, mode: z.literal("local"), fields: z.array(formKey).max(0) }).strict(),
  z.object({ id: formKey, label: formLabel, mode: z.literal("new_turn"), fields: z.array(formKey).max(16) }).strict(),
]);
export const A2uiFormSchema = z.object({
  id, component: z.literal("Form"), fields: z.array(A2uiFormFieldSchema).min(1).max(16),
  actions: z.array(A2uiFormActionSchema).min(1).max(4),
}).strict().superRefine(({ fields, actions }, ctx) => {
  const reject = (path: (string | number)[], message: string): void => { ctx.addIssue({ code: "custom", path, message }); };
  if (!unique(fields.map((field) => field.key))) reject(["fields"], "Form field keys must be unique");
  if (!unique(actions.map((action) => action.id))) reject(["actions"], "Form action IDs must be unique");
  const editable = new Set(fields.filter((field) => field.kind !== "readonly").map((field) => field.key));
  fields.forEach((field, index) => {
    if (field.kind === "select") {
      const values = field.options.map((option) => option.value);
      if (!unique(values)) reject(["fields", index, "options"], "Select option values must be unique");
      if (!values.includes(field.value)) reject(["fields", index, "value"], "Selected value must match an option");
    }
    if (field.kind === "imageSelection" && !unique(field.items.map((item) => item.id))) {
      reject(["fields", index, "items"], "Image selection IDs must be unique");
    }
  });
  actions.forEach((action, index) => {
    if (!unique(action.fields) || action.fields.some((key) => !editable.has(key))) {
      reject(["actions", index, "fields"], "Action fields must be unique editable field keys");
    }
  });
});
export const A2uiComponentSchema = z.discriminatedUnion("component", [A2uiTextSchema, A2uiImageSchema, A2uiColumnSchema, A2uiCardSchema, A2uiCarouselSchema, A2uiFormSchema]);
export type A2uiComponent = z.infer<typeof A2uiComponentSchema>;
export type A2uiForm = z.infer<typeof A2uiFormSchema>;

export const A2uiFormActionInputSchema = z.object({
  kind: z.literal("a2ui_form_action"),
  surface_id: z.string().min(1),
  action_id: formKey,
  values: z.record(formKey, z.union([formText, z.array(formValue).max(20)])),
}).strict().refine(({ values }) => Object.keys(values).length <= 16, "Too many submitted form fields");
export type A2uiFormActionInput = z.infer<typeof A2uiFormActionInputSchema>;

/** Validates submitted values, not ownership, authorization or business constraints. */
export function validateA2uiFormAction(form: A2uiForm, input: A2uiFormActionInput): boolean {
  const action = form.actions.find(({ id, mode }) => id === input.action_id && mode === "new_turn");
  if (!action || action.fields.length !== Object.keys(input.values).length) return false;
  return action.fields.every((key) => {
    if (!Object.hasOwn(input.values, key)) return false;
    const field = form.fields.find((candidate) => candidate.key === key);
    const value = input.values[key];
    switch (field?.kind) {
      case "text": return typeof value === "string";
      case "select": return field.options.some((option) => option.value === value);
      case "imageSelection": return Array.isArray(value) && unique(value) &&
        value.every((itemId) => field.items.some((item) => item.id === itemId));
      default: return false;
    }
  });
}

export const A2uiCreateSurfaceSchema = z.object({ version: z.literal(A2UI_VERSION), createSurface: z.object({
  surfaceId: z.string().min(1), catalogId: z.literal(SUPERCLAW_A2UI_CATALOG_ID),
  components: z.array(A2uiComponentSchema).min(1).max(A2UI_LIMITS.components),
}).strict() }).strict();

const children = (component: A2uiComponent): string[] =>
  "children" in component ? component.children : "child" in component ? [component.child] : [];

export const A2uiSurfaceSchema = z.array(A2uiCreateSurfaceSchema).length(1).superRefine((messages, ctx) => {
  const reject = (message: string): void => { ctx.addIssue({ code: "custom", message }); };
  const components = messages[0]?.createSurface.components ?? [];
  const byId = new Map(components.map((component) => [component.id, component]));
  if (byId.size !== components.length) reject("Component IDs must be unique");
  if (!byId.has("root")) reject("Surface must have a root component");
  const indegrees = new Map(components.map((component) => [component.id, 0]));
  for (const component of components) {
    for (const child of children(component)) {
      if (!byId.has(child)) reject("Component reference must exist");
      else indegrees.set(child, (indegrees.get(child) ?? 0) + 1);
    }
  }
  for (const [componentId, count] of indegrees) {
    if (count !== (componentId === "root" ? 0 : 1)) reject("Components must have exactly one parent, except root");
  }
  const visited = new Set<string>();
  const queue = ["root"];
  for (let index = 0; index < queue.length; index++) {
    const component = byId.get(queue[index]);
    if (!component || visited.has(component.id)) continue;
    visited.add(component.id);
    queue.push(...children(component));
  }
  if (visited.size !== byId.size) reject("All components must be reachable from root");
}).describe("One A2UI v1.0 createSurface message carrying all components. Components form a tree rooted at root: unique IDs, " +
  "existing references, no cycles or shared children, all reachable.");
export type A2uiSurface = z.infer<typeof A2uiSurfaceSchema>;

/** The image addresses an asset ID can match; the one place that defines what counts as a reference. */
export function a2uiImageUrls(a2ui: A2uiSurface | undefined): Set<string> {
  // Zod can run the reference refinement even after the surface array fails its length check.
  return new Set(a2ui?.[0]?.createSurface.components.flatMap((component) => component.component === "Image" ? [component.url] : []) ?? []);
}

/** Image metadata is supplemental: only its supplied entries need a matching display reference. */
export function validateImageAssetReferences(value: { a2ui?: A2uiSurface; image_assets?: A2uiImageAssets }, ctx: z.RefinementCtx): void {
  if (!value.image_assets) return;
  const references = a2uiImageUrls(value.a2ui);
  value.image_assets.forEach((asset, index) => {
    if (!references.has(asset.id)) ctx.addIssue({ code: "custom", path: ["image_assets", index, "id"], message: "Asset must be referenced by this tool's A2UI" });
  });
}
