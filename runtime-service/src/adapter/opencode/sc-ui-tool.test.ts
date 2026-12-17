// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tool, type ToolContext, type ToolResult } from "@opencode-ai/plugin";
import { A2UI_COMPONENT_ID_PATTERN, A2UI_LIMITS, A2uiSurfaceSchema, type A2uiComponent } from "@superclaw/contracts";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import cardPlugin from "../../../../agent-assets/agent-config/pro/plugins/90_superclaw_a2ui_card";
import carouselPlugin from "../../../../agent-assets/agent-config/pro/plugins/91_superclaw_a2ui_carousel";

const { tool: cardTools } = await cardPlugin();
const { tool: carouselTools } = await carouselPlugin();
const ui = { card: cardTools.sc_ui_card, carousel: carouselTools.sc_ui_carousel };
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
let temporary: string;
let workspace: string;
let context: ToolContext;
const remote = "https://example.com/photo.png";
const cardArgs = tool.schema.object(ui.card.args);
const carouselArgs = tool.schema.object(ui.carousel.args);

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "sc-ui-tool-"));
  workspace = join(temporary, "workspace");
  await mkdir(join(workspace, "images"), { recursive: true });
  await writeFile(join(workspace, "images", "photo.png"), "png");
  await writeFile(join(temporary, "outside.png"), "png");
  await symlink(join(temporary, "outside.png"), join(workspace, "outside-link.png"));
  await symlink(join(workspace, "images", "photo.png"), join(workspace, "inside-link.png"));
  await symlink(temporary, join(workspace, "linked-directory"));
  execFileSync("mkfifo", [join(workspace, "pipe.png")]);
  context = {
    directory: workspace, worktree: temporary, sessionID: "ses_ui", messageID: "msg_ui", agent: "test",
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
  };
});
afterAll(async () => { await rm(temporary, { recursive: true, force: true }); });

/** Parse through the public contract, also checking the model-facing fallback on every successful call. */
function snapshot(result: ToolResult, kind: "card" | "carousel"): Map<string, A2uiComponent> {
  if (typeof result === "string") throw new Error("Expected a structured tool result");
  const a2ui = A2uiSurfaceSchema.parse(result.metadata?.a2ui);
  expect(Object.keys(result).sort()).toEqual(["metadata", "output"]);
  expect(Object.keys(result.metadata ?? {})).toEqual(["a2ui"]);
  expect(a2ui[0].createSurface.surfaceId).toMatch(new RegExp(`^${kind}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`));
  expect(Array.from(result.output).length).toBeLessThanOrEqual(500);
  expect(() => JSON.parse(result.output)).toThrow();
  expect(result.output).toStartWith(kind === "card" ? "Card: " : "Carousel: ");
  for (const component of a2ui[0].createSurface.components) expect(component.id).toMatch(new RegExp(A2UI_COMPONENT_ID_PATTERN));
  return new Map(a2ui[0].createSurface.components.map((component) => [component.id, component]));
}

describe("A2UI display tool snapshots", () => {
  test("separate plugins each register exactly their own original tool with no legacy directory tool", async () => {
    expect(Object.keys(cardTools)).toEqual(["sc_ui_card"]);
    expect(Object.keys(carouselTools)).toEqual(["sc_ui_carousel"]);
    await expect(access(join(repo, "agent-assets", "agent-config", "pro", "tools", "sc_ui.ts")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  test("each plugin checks its own permission before assembling a snapshot", async () => {
    const checked: string[] = [];
    const denied: ToolContext = { ...context, ask: async ({ permission }) => {
      checked.push(permission);
      throw new Error("Display denied");
    } };
    const source = "images/missing.png";
    await expect(ui.card.execute({ title: "Title", image: { source } }, denied)).rejects.toThrow("Display denied");
    await expect(ui.carousel.execute({ images: [{ source }] }, denied)).rejects.toThrow("Display denied");
    expect(checked).toEqual(["sc_ui_card", "sc_ui_carousel"]);
  });

  test("a full card has the exact Card → Column → image and text structure", async () => {
    const result = await ui.card.execute(cardArgs.parse({
      title: "Example card", subtitle: "Overview", body: "A readable description.",
      image: { source: "workspace:images/photo.png", alt: "Example photo" },
    }), context);
    const components = snapshot(result, "card");
    expect([...components.values()]).toEqual([
      { id: "root", component: "Card", child: "content" },
      { id: "content", component: "Column", children: ["image", "title", "subtitle", "body"] },
      { id: "image", component: "Image", url: "workspace:images/photo.png", description: "Example photo", fit: "cover", variant: "header" },
      { id: "title", component: "Text", text: "Example card", variant: "body" },
      { id: "subtitle", component: "Text", text: "Overview", variant: "caption" },
      { id: "body", component: "Text", text: "A readable description.", variant: "body" },
    ]);
    if (typeof result === "string") throw new Error("Expected a structured result");
    expect(result.output).toBe("Card: Example card\nOverview\nA readable description.");
  });

  test("a title-only card omits all optional components and fields", async () => {
    const result = await ui.card.execute(cardArgs.parse({ title: "Title" }), context);
    expect([...snapshot(result, "card").values()]).toEqual([
      { id: "root", component: "Card", child: "content" },
      { id: "content", component: "Column", children: ["title"] },
      { id: "title", component: "Text", text: "Title", variant: "body" },
    ]);
  });

  test("a one-image carousel without title or caption uses a bare Image slide", async () => {
    const result = await ui.carousel.execute(carouselArgs.parse({ images: [{ source: "workspace:images/photo.png" }] }), context);
    expect([...snapshot(result, "carousel").values()]).toEqual([
      { id: "root", component: "Column", children: ["carousel"] },
      { id: "carousel", component: "Carousel", children: ["slide_0"] },
      { id: "slide_0", component: "Image", url: "workspace:images/photo.png", fit: "cover" },
    ]);
    if (typeof result === "string") throw new Error("Expected a structured result");
    expect(result.output).toBe("Carousel: 1 image");
  });

  test("a maximum carousel has exact parent-child relationships for bare and captioned slides", async () => {
    const images = Array.from({ length: A2UI_LIMITS.carouselSlides }, (_, index) => ({
      source: index % 2 === 0 ? remote : "workspace:images/photo.png", alt: `Photo ${index}`,
      ...(index % 2 === 0 ? {} : { caption: `Caption ${index}` }),
    }));
    const result = await ui.carousel.execute(carouselArgs.parse({ title: "Pictures", images }), context);
    const components = snapshot(result, "carousel");
    expect(components.get("root")).toEqual({ id: "root", component: "Column", children: ["title", "carousel"] });
    expect(components.get("title")).toEqual({ id: "title", component: "Text", text: "Pictures", variant: "body" });
    expect(components.get("carousel")).toEqual({ id: "carousel", component: "Carousel", children: images.map((_, index) => `slide_${index}`) });
    for (const [index, entry] of images.entries()) {
      const url = index % 2 === 0 ? remote : "workspace:images/photo.png";
      if (entry.caption === undefined) {
        expect(components.get(`slide_${index}`)).toEqual({ id: `slide_${index}`, component: "Image", url, description: entry.alt, fit: "cover" });
      } else {
        expect(components.get(`slide_${index}`)).toEqual({ id: `slide_${index}`, component: "Column", children: [`image_${index}`, `caption_${index}`] });
        expect(components.get(`image_${index}`)).toEqual({ id: `image_${index}`, component: "Image", url, description: entry.alt, fit: "cover" });
        expect(components.get(`caption_${index}`)).toEqual({ id: `caption_${index}`, component: "Text", text: entry.caption, variant: "caption" });
      }
    }
    expect(components.size).toBe(3 + 10 + 10 * 3);
    if (typeof result === "string") throw new Error("Expected a structured result");
    expect(result.output).toContain("Pictures\n20 images\nPhoto 0\nCaption 1");
  });

  test("empty optional text is retained rather than treated as absent", async () => {
    const card = snapshot(await ui.card.execute({ title: "", subtitle: "", body: "", image: { source: remote, alt: "" } }, context), "card");
    expect(card.get("content")).toMatchObject({ children: ["image", "title", "subtitle", "body"] });
    expect(card.get("image")).toHaveProperty("description", "");
    const carousel = snapshot(await ui.carousel.execute({ title: "", images: [{ source: remote, caption: "" }] }, context), "carousel");
    expect(carousel.get("root")).toMatchObject({ children: ["title", "carousel"] });
    expect(carousel.get("slide_0")).toMatchObject({ component: "Column", children: ["image_0", "caption_0"] });
    expect(carousel.get("image_0")).not.toHaveProperty("description");
    expect(carousel.get("caption_0")).toHaveProperty("text", "");
  });

  test("each invocation receives a new surface ID", async () => {
    const results = await Promise.all([ui.card.execute({ title: "Title" }, context), ui.card.execute({ title: "Title" }, context)]);
    const ids = results.map((result) => {
      if (typeof result === "string") throw new Error("Expected a structured result");
      return A2uiSurfaceSchema.parse(result.metadata?.a2ui)[0].createSurface.surfaceId;
    });
    expect(new Set(ids).size).toBe(2);
  });
});

describe("opaque image references", () => {
  test("returns an opaque customer FID unchanged from both display tools without a workspace file", async () => {
    const source = "test-fid-000042";
    const card = await ui.card.execute({ title: "Customer image", image: { source } }, context);
    const carousel = await ui.carousel.execute({ images: [{ source: remote }, { source }] }, context);
    expect(snapshot(card, "card").get("image")).toMatchObject({ url: source });
    expect(snapshot(carousel, "carousel").get("slide_1")).toMatchObject({ url: source });
  });
  test("UUID images need neither local files nor metadata, including a mixed carousel", async () => {
    const id = "12345678-1234-4234-8234-123456789aBc";
    const card = await ui.card.execute({ title: "Customer photo", image: { source: id } }, context);
    expect(snapshot(card, "card").get("image")).toMatchObject({ url: id });
    const result = await ui.carousel.execute({ images: [{ source: id }, { source: remote }, { source: "workspace:images/photo.png" }] }, context);
    const components = snapshot(result, "carousel");
    expect(components.get("slide_0")).toMatchObject({ url: id });
    expect(components.get("slide_1")).toMatchObject({ url: remote });
    expect(components.get("slide_2")).toMatchObject({ url: "workspace:images/photo.png" });
    expect(result).not.toHaveProperty("metadata.image_assets");
  });
  test.each([
    ["numeric FID", "000042"],
    ["URN form", "URN:UUID:12345678-1234-4234-8234-123456789aBc"],
    ["custom scheme", "asset:test-fid"],
    ["surrounding whitespace", " 12345678-1234-4234-8234-123456789aBc\n"],
    ["bare path", "images/missing.png"],
    ["workspace reference", "workspace:images/missing.png"],
    ["uppercase HTTP scheme", "HTTPS://example.com/a.png"],
    ["long reference", "a".repeat(4096)],
    ["empty source", ""],
  ])("preserves %s without interpreting it", async (_name, source) => {
    const card = snapshot(await ui.card.execute({ title: "Title", image: { source } }, context), "card");
    const carousel = snapshot(await ui.carousel.execute({ images: [{ source, caption: "Caption" }] }, context), "carousel");
    expect(card.get("image")).toMatchObject({ url: source });
    expect(carousel.get("image_0")).toMatchObject({ url: source });
  });
});

describe("workspace file paths", () => {
  test.each([
    ["a relative path", "images/photo.png"],
    ["a path with a dot segment", "./images/photo.png"],
    ["an absolute path inside the workspace", () => join(workspace, "images", "photo.png")],
  ])("turns %s to an ordinary workspace file into a workspace reference", async (_name, path) => {
    const source = typeof path === "string" ? path : path();
    const card = snapshot(await ui.card.execute({ title: "Title", image: { source } }, context), "card");
    const carousel = snapshot(await ui.carousel.execute({ images: [{ source }, { source: "test-fid-000042" }] }, context), "carousel");
    expect(card.get("image")).toMatchObject({ url: "workspace:images/photo.png" });
    expect(carousel.get("slide_0")).toMatchObject({ url: "workspace:images/photo.png" });
    expect(carousel.get("slide_1")).toMatchObject({ url: "test-fid-000042" });
  });

  test.each([
    ["a file outside the workspace", () => join(temporary, "outside.png")],
    ["a relative path leaving the workspace", () => "../outside.png"],
    ["a symbolic link to an outside file", () => "outside-link.png"],
    ["a symbolic link to a workspace file", () => "inside-link.png"],
    ["a path through a linked directory", () => "linked-directory/outside.png"],
    ["a directory", () => "images"],
    ["a special file", () => "pipe.png"],
  ])("passes %s through unchanged", async (_name, path) => {
    const source = path();
    const card = snapshot(await ui.card.execute({ title: "Title", image: { source } }, context), "card");
    expect(card.get("image")).toMatchObject({ url: source });
  });
});

describe("tool parameter limits and summaries", () => {
  test("card parameters match contract text and alternative-text limits", async () => {
    const valid = { title: "字".repeat(A2UI_LIMITS.text), subtitle: "s".repeat(A2UI_LIMITS.text), body: "b".repeat(A2UI_LIMITS.text),
      image: { source: remote, alt: "a".repeat(A2UI_LIMITS.description) } };
    snapshot(await ui.card.execute(cardArgs.parse(valid), context), "card");
    for (const field of ["title", "subtitle", "body"] as const) {
      expect(cardArgs.safeParse({ ...valid, [field]: valid[field] + "x" }).success).toBe(false);
      expect(ui.card.args[field].description).toContain(String(A2UI_LIMITS.text));
    }
    expect(cardArgs.safeParse({ ...valid, image: { ...valid.image, alt: valid.image.alt + "x" } }).success).toBe(false);
    expect(ui.card.args.image.unwrap().shape.alt.description).toContain(String(A2UI_LIMITS.description));
    expect(cardArgs.safeParse({}).success).toBe(false);
  });

  test("carousel parameters match title, caption, alternative-text and slide limits", async () => {
    const entry = { source: remote, alt: "a".repeat(A2UI_LIMITS.description), caption: "c".repeat(A2UI_LIMITS.description) };
    const valid = { title: "t".repeat(A2UI_LIMITS.text), images: Array.from({ length: A2UI_LIMITS.carouselSlides }, () => entry) };
    const result = await ui.carousel.execute(carouselArgs.parse(valid), context);
    expect(snapshot(result, "carousel").size).toBe(A2UI_LIMITS.components - 1);
    expect(carouselArgs.safeParse({ ...valid, title: valid.title + "x" }).success).toBe(false);
    for (const field of ["alt", "caption"] as const) {
      expect(carouselArgs.safeParse({ images: [{ ...entry, [field]: entry[field] + "x" }] }).success).toBe(false);
      expect(ui.carousel.args.images.element.shape[field].description).toContain(String(A2UI_LIMITS.description));
    }
    expect(carouselArgs.safeParse({ images: [] }).success).toBe(false);
    expect(carouselArgs.safeParse({ images: [...valid.images, entry] }).success).toBe(false);
    expect(ui.carousel.args.title.description).toContain(String(A2UI_LIMITS.text));
    expect(ui.carousel.args.images.description).toContain(`1 to ${A2UI_LIMITS.carouselSlides}`);
  });

  // Tool execution must return a corrective error instead of producing a partial snapshot.
  test.each([
    ["card title", () => ui.card.execute({ title: "t".repeat(A2UI_LIMITS.text + 1) }, context)],
    ["card alternative text", () => ui.card.execute({ title: "Title", image: { source: remote, alt: "a".repeat(A2UI_LIMITS.description + 1) } }, context)],
    ["card missing title", () => ui.card.execute({} as { title: string }, context)],
    ["card non-string source", () => ui.card.execute({ title: "Title", image: { source: 42 as unknown as string } }, context)],
    ["carousel non-string source", () => ui.carousel.execute({ images: [{ source: 42 as unknown as string }] }, context)],
    ["carousel caption", () => ui.carousel.execute({ images: [{ source: remote, caption: "c".repeat(A2UI_LIMITS.description + 1) }] }, context)],
    ["carousel without images", () => ui.carousel.execute({ images: [] }, context)],
    ["carousel over the slide limit", () => ui.carousel.execute({ images: Array.from({ length: A2UI_LIMITS.carouselSlides + 1 }, () => ({ source: remote })) }, context)],
  ])("execute rejects an invalid %s before producing a snapshot", async (_name, run) => {
    await expect(run()).rejects.toThrow("Invalid display arguments");
  });

  test("summaries truncate at 500 code points with an ellipsis, preserving non-BMP characters", async () => {
    for (const result of [
      await ui.card.execute({ title: "😀".repeat(600) }, context),
      await ui.carousel.execute({ images: [{ source: remote, caption: "😀".repeat(250) }, { source: remote, caption: "😀".repeat(250) }] }, context),
    ]) {
      if (typeof result === "string") throw new Error("Expected a structured result");
      expect(Array.from(result.output).length).toBe(500);
      expect(result.output).toEndWith("…");
      expect(result.output).not.toContain("\ufffd");
      expect(result.output).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
      expect(() => JSON.parse(result.output)).toThrow();
    }
  });

  test("a summary exactly at the limit is not truncated", async () => {
    const result = await ui.card.execute({ title: "x".repeat(500 - "Card: ".length) }, context);
    snapshot(result, "card");
    if (typeof result === "string") throw new Error("Expected a structured result");
    expect(result.output).toBe("Card: " + "x".repeat(494));
    expect(result.output).not.toEndWith("…");
  });
});
