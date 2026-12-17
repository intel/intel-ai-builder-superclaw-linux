// SPDX-License-Identifier: Apache-2.0
import { A2UI_LIMITS, A2uiImageAssetSchema, A2uiSurfaceSchema, a2uiImageUrls, type A2uiImageAsset, type A2uiImageAssets, type A2uiSurface } from "@superclaw/contracts";
import { object, type NativeObject } from "./values";

export const redactStrings = (value: unknown, redact: (text: string) => string): unknown => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, redact));
  const fields = object(value);
  return fields ? Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, redactStrings(item, redact)])) : value;
};

/** A completed tool's validated display snapshot, with issue counts for whatever native metadata was rejected. */
export type ToolDisplay = { a2ui?: A2uiSurface; a2uiIssueCount?: number; imageAssets?: A2uiImageAssets; imageAssetsIssueCount?: number };

/** Native metadata is untrusted; invalid display data must not make persistent history unreadable. */
export function toolA2ui(part: NativeObject, redact: (text: string) => string): ToolDisplay {
  const state = object(part.state);
  if (state?.status !== "completed") return {};
  const metadata = object(state.metadata);
  const surface = toolSurface(metadata?.a2ui, redact);
  const assets = metadata?.image_assets;
  if (assets === undefined || assets === null) return surface;
  if (!Array.isArray(assets)) return { ...surface, imageAssetsIssueCount: 1 };
  // Asset metadata only describes images of a valid surface; without one, every entry is rejected.
  if (!surface.a2ui) return assets.length ? { ...surface, imageAssetsIssueCount: assets.length } : surface;
  const references = a2uiImageUrls(surface.a2ui);
  const spellings = new Map([...references].map((url) => [url.toLowerCase(), url]));
  const kept: A2uiImageAsset[] = [];
  let issues = 0;
  // Metadata is supplemental: an invalid optional field drops only itself, an entry without a valid identity drops only itself,
  // and an upstream null means the field is unavailable.
  for (const entry of assets) {
    const { asset, issues: entryIssues } = imageAsset(entry, redact);
    issues += entryIssues;
    if (!asset) continue;
    // A UUID is case-insensitive but the public contract joins it to Image.url exactly, so adopt the reference's spelling.
    const id = references.has(asset.id) ? asset.id : spellings.get(asset.id.toLowerCase());
    if (id === undefined || kept.length === A2UI_LIMITS.imageAssets || kept.some((other) => other.id.toLowerCase() === id.toLowerCase())) issues += 1;
    else kept.push({ ...asset, id });
  }
  // Every kept entry is valid, referenced, unique and within the limit, so the list satisfies A2uiImageAssetsSchema.
  return { ...surface, ...(kept.length ? { imageAssets: kept } : {}), ...(issues ? { imageAssetsIssueCount: issues } : {}) };
}

function toolSurface(value: unknown, redact: (text: string) => string): Pick<ToolDisplay, "a2ui" | "a2uiIssueCount"> {
  if (value === undefined) return {};
  // Validate before redacting: the schema has bounded depth, so arbitrarily nested input cannot overflow the stack.
  const raw = A2uiSurfaceSchema.safeParse(value);
  if (!raw.success) return { a2uiIssueCount: raw.error.issues.length };
  const result = A2uiSurfaceSchema.safeParse(redactStrings(raw.data, redact));
  return result.success ? { a2ui: result.data } : { a2uiIssueCount: result.error.issues.length };
}

const REQUIRED_ASSET_FIELDS = ["id", "asset_type"];

/** Keeps each known field that passes its own schema; undefined when the entry lacks a valid identity. */
function validFields(value: unknown): { fields: Record<string, unknown>; issues: number } | undefined {
  const input = object(value);
  if (!input) return undefined;
  const fields: Record<string, unknown> = {};
  let issues = 0;
  for (const [key, schema] of Object.entries(A2uiImageAssetSchema.shape)) {
    if (input[key] === undefined) continue;
    const result = schema.safeParse(input[key]);
    if (result.success) fields[key] = result.data;
    else if (REQUIRED_ASSET_FIELDS.includes(key)) return undefined;
    else issues += 1;
  }
  return REQUIRED_ASSET_FIELDS.every((key) => key in fields) ? { fields, issues } : undefined;
}

// Validate before redacting, as for the surface: redaction recurses, so unchecked nesting must not reach it.
function imageAsset(entry: unknown, redact: (text: string) => string): { asset?: A2uiImageAsset; issues: number } {
  const checked = validFields(withoutNulls(entry));
  if (!checked) return { issues: 1 };
  const redacted = validFields(redactStrings(checked.fields, redact));
  if (!redacted) return { issues: checked.issues + 1 };
  // validFields keeps only schema fields that each passed their own schema, including both required ones.
  return { asset: redacted.fields as A2uiImageAsset, issues: checked.issues + redacted.issues };
}

/** An upstream null means unavailable: drop null fields and null list items, and lists left empty. */
function withoutNulls(entry: unknown): unknown {
  const fields = object(entry);
  if (!fields) return entry;
  const present = Object.entries(fields).flatMap(([key, value]): [string, unknown][] => {
    if (value === null) return [];
    if (!Array.isArray(value)) return [[key, value]];
    const items = value.filter((item) => item !== null);
    return items.length ? [[key, items]] : [];
  });
  return Object.fromEntries(present);
}
