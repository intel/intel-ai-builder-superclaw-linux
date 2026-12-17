// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import card from "../fixtures/a2ui/card.json";
import carousel from "../fixtures/a2ui/carousel.json";
import { A2UI_LIMITS, A2uiComponentSchema, A2uiImageAssetsSchema, A2uiImageUrlSchema, A2uiSurfaceSchema } from "./a2ui.js";

type Component = Record<string, unknown>;
const message = card[0];

/** The card fixture's snapshot with its components replaced. */
function surface(components: Component[]): unknown {
  return [{ ...message, createSurface: { ...message.createSurface, components } }];
}
/** A carousel of `slides` image slides under a root Column. */
function slides(count: number): Component[] {
  const ids = Array.from({ length: count }, (_, index) => `slide_${index}`);
  return [
    { id: "root", component: "Column", children: ["carousel"] },
    { id: "carousel", component: "Carousel", children: ids },
    ...ids.map((id) => ({ id, component: "Image", url: "https://example.com/a.png" })),
  ];
}
const text = (id: string, value = "Text"): Component => ({ id, component: "Text", text: value });

describe("A2UI v1.0 snapshots", () => {
  it.each([[card], [carousel], [surface(slides(1))], [surface(slides(A2UI_LIMITS.carouselSlides))],
    [surface([{ id: "root", component: "Card", child: "column" }, { id: "column", component: "Column", children: ["body"] },
      text("body", "字".repeat(A2UI_LIMITS.text))])]])("accepts a complete display snapshot %#", (value) => {
    expect(A2uiSurfaceSchema.parse(value)).toEqual(value);
  });

  it.each([
    ["no root", [text("top")]],
    ["a missing reference", [{ id: "root", component: "Card", child: "missing" }]],
    ["a self reference", [{ id: "root", component: "Card", child: "root" }]],
    ["a cycle", [{ id: "root", component: "Column", children: ["a"] }, { id: "a", component: "Card", child: "b" }, { id: "b", component: "Card", child: "a" }]],
    ["a component with two parents", [{ id: "root", component: "Column", children: ["a", "b"] },
      { id: "a", component: "Card", child: "title" }, { id: "b", component: "Card", child: "title" }, text("title")]],
    ["a repeated child", [{ id: "root", component: "Column", children: ["title", "title"] }, text("title")]],
    ["an unreachable component", [{ id: "root", component: "Column", children: [] }, text("orphan")]],
    ["a duplicate ID", [text("root", "One"), text("root", "Two")]],
    ["an unknown component", [{ id: "root", component: "Button", child: "label" }]],
    ["an extra property", [{ ...text("root"), color: "red" }]],
    ["accessibility attributes", [{ ...text("root"), accessibility: { label: "Text" } }]],
    ["a data binding", [{ id: "root", component: "Text", text: { "@path": "/title" } }]],
    ["a hyphenated ID", [{ id: "root", component: "Card", child: "body-text" }, text("body-text")]],
    ["an ID starting with a digit", [{ id: "root", component: "Card", child: "1body" }, text("1body")]],
    ["text over the limit", [text("root", "x".repeat(A2UI_LIMITS.text + 1))]],
    ["an image description over the limit", [{ id: "root", component: "Image", url: "https://example.com/a", description: "x".repeat(A2UI_LIMITS.description + 1) }]],
    ["an undefined variant", [{ ...text("root"), variant: "h6" }]],
    ["a heading variant outside the official Basic Text", [{ ...text("root"), variant: "h3" }]],
    ["an undefined image fit", [{ id: "root", component: "Image", url: "https://example.com/a", fit: "stretch" }]],
    ["an empty carousel", [{ id: "root", component: "Carousel", children: [] }]],
    ["too many slides", slides(A2UI_LIMITS.carouselSlides + 1)],
    ["too many components", [{ id: "root", component: "Column", children: Array.from({ length: A2UI_LIMITS.components }, (_, index) => `t_${index}`) },
      ...Array.from({ length: A2UI_LIMITS.components }, (_, index) => text(`t_${index}`))]],
    ["no components", []],
  ])("rejects %s", (_name, components) => {
    expect(A2uiSurfaceSchema.safeParse(surface(components)).success).toBe(false);
  });

  it.each([
    ["no message", []],
    ["a second message", [message, message]],
    ["version v1.0", [{ ...message, version: "v1.0" }]],
    ["version v0.9.1", [{ ...message, version: "v0.9.1" }]],
    ["another catalog", [{ ...message, createSurface: { ...message.createSurface, catalogId: "urn:other" } }]],
    ["an empty surface ID", [{ ...message, createSurface: { ...message.createSurface, surfaceId: "" } }]],
    ["a theme", [{ ...message, createSurface: { ...message.createSurface, theme: { primaryColor: "#000" } } }]],
    ["a data model", [{ ...message, createSurface: { ...message.createSurface, dataModel: {} } }]],
    ["an updateComponents message", [{ version: "1.0", updateComponents: { surfaceId: "s", components: message.createSurface.components } }]],
    ["an extra envelope key", [{ ...message, extra: true }]],
  ])("rejects a snapshot with %s", (_name, value) => {
    expect(A2uiSurfaceSchema.safeParse(value).success).toBe(false);
  });

  it("checks one component at a time without the tree rules", () => {
    expect(A2uiComponentSchema.safeParse(text("orphan")).success).toBe(true);
    expect(A2uiComponentSchema.safeParse({ ...text("orphan"), component: "Unknown" }).success).toBe(false);
  });
});

describe("A2UI image addresses", () => {
  it.each(["000042", "asset:test-file", "12345678-1234-4234-8234-123456789aBc", "HTTP://example.com/a.png",
    "workspace:images/中文 图.png", "", "  images/missing.png  "])("preserves %j", (url) => {
    expect(A2uiImageUrlSchema.parse(url)).toBe(url);
  });
  it.each([42, null, {}, ["asset:test-file"]].map((url) => ({ url })))("rejects non-string input %#", ({ url }) => {
    expect(A2uiImageUrlSchema.safeParse(url).success).toBe(false);
  });

  it.each(["000042", "asset:test-file", "workspace:../photo.png"])("keeps Form preview %j unchanged", (preview) => {
    const form = { id: "root", component: "Form",
      fields: [{ key: "photos", label: "Photos", kind: "imageSelection", items: [{ id: "one", label: "Photo", preview }] }],
      actions: [{ id: "close", label: "Close", mode: "local", fields: [] }] };
    expect(A2uiComponentSchema.parse(form)).toEqual(form);
  });

  it("rejects a Form preview that is not a string", () => {
    expect(A2uiComponentSchema.safeParse({ id: "root", component: "Form",
      fields: [{ key: "photos", label: "Photos", kind: "imageSelection", items: [{ id: "one", label: "Photo", preview: 42 }] }],
      actions: [{ id: "close", label: "Close", mode: "local", fields: [] }],
    }).success).toBe(false);
  });
});

describe("optional customer image asset metadata", () => {
  const asset = { id: "12345678-1234-4234-8234-123456789abc", asset_type: "IMAGE" };
  it("preserves upstream fields without requiring optional metadata", () => {
    expect(A2uiImageAssetsSchema.parse([asset])).toEqual([asset]);
    const full = { ...asset, original_filename: "photo.jpg", mime_type: "image/jpeg", primary_date: "2026-11-03T15:07:01.990000Z",
      tags: ["人物"], llm_summary: "Upstream summary" };
    expect(A2uiImageAssetsSchema.parse([full])).toEqual([full]);
  });
  it.each([
    [], [asset, asset], Array.from({ length: 21 }, () => asset),
    [{ ...asset, id: "not-a-uuid" }], [{ ...asset, asset_type: "VIDEO" }],
    [{ ...asset, original_filename: "x".repeat(501) }], [{ ...asset, mime_type: "text/plain" }],
    [{ ...asset, primary_date: "2026-02-30T00:00:00Z" }], [{ ...asset, tags: ["x".repeat(201)] }],
    [{ ...asset, tags: Array(51).fill("tag") }], [{ ...asset, llm_summary: "x".repeat(4001) }],
    [{ ...asset, download_url: "https://example.com/private" }],
  ].map((assets) => ({ assets })))("rejects malformed or unbounded metadata %#", ({ assets }) => {
    expect(A2uiImageAssetsSchema.safeParse(assets).success).toBe(false);
  });
});
