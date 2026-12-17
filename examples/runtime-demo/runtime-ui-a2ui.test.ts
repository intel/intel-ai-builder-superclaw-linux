// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { A2uiSurfaceSchema, type A2uiSurface } from "../../shared/contracts/src/a2ui";
import card from "../../shared/contracts/fixtures/a2ui/card.json";
import carousel from "../../shared/contracts/fixtures/a2ui/carousel.json";
import uuidCarousel from "../../shared/contracts/fixtures/a2ui/uuid-carousel.json";

class Node {
  children: Node[] = [];
  textContent = "";
  className = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  inert = false;
  hover = false;
  focusVisible = false;
  open = false;
  src = "";
  title = "";
  referrerPolicy?: string;
  alt = "";
  disabled = false;
  checked = false;
  hidden = false;
  isConnected = true;
  value = "";
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  onclick?: () => void;
  onerror?: () => void;
  constructor(readonly tag: string) {}
  append(...items: Node[]) { this.children.push(...items); }
  replaceChildren(...items: Node[]) { this.children = items; }
  matches(selector: string) { return selector === ":hover" && this.hover; }
  querySelector(selector: string) { return selector === ":focus-visible" ? descendants(this).find((node) => node.focusVisible) ?? null : null; }
}
const descendants = (node: Node): Node[] => [node, ...node.children.flatMap(descendants)];
const html = await Bun.file(new URL("./runtime-ui.html", import.meta.url)).text();
const script = html.match(/<script id="a2ui-render">([\s\S]*?)<\/script>/)?.[1];
if (!script) throw new Error("Inline A2UI renderer is missing");
type ToolMessage = { role: string; tool: string; status: string; output: string; a2ui?: unknown; image_assets?: unknown };

function setup(messages: ToolMessage[] = []) {
  const area = new Node("messages");
  const head = new Node("head");
  const document = { head, createElement: (tag: string) => new Node(tag), createDocumentFragment: () => new Node("fragment") };
  const paths: string[] = [];
  const revoked: string[] = [];
  const pages = new Map();
  const loadWorkspaceImage = async (path: string) => { paths.push(path); return "blob:workspace-image"; };
  const revokeWorkspaceImage = (url: string) => { revoked.push(url); };
  const timers = new Map<number, { callback: () => void; ms: number; next: number }>();
  let timerId = 0;
  let now = 0;
  const setInterval = (callback: () => void, ms: number) => {
    timers.set(++timerId, { callback, ms, next: now + ms });
    return timerId;
  };
  const clearInterval = (id: number) => { timers.delete(id); };
  const tick = (seconds: number) => {
    const end = now + seconds * 1000;
    while (timers.size) {
      const next = Math.min(...Array.from(timers.values(), (timer) => timer.next));
      if (next > end) break;
      now = next;
      for (const [id, timer] of [...timers]) {
        if (!timers.has(id) || timer.next !== now) continue;
        timer.next += timer.ms;
        timer.callback();
      }
    }
    now = end;
  };
  const motionListeners = new Set<() => void>();
  const reducedMotion = {
    matches: false,
    addEventListener: (_type: string, listener: () => void) => { motionListeners.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { motionListeners.delete(listener); },
  };
  const setReducedMotion = (matches: boolean) => {
    reducedMotion.matches = matches;
    for (const listener of [...motionListeners]) listener();
  };
  const renderer = runInNewContext(script + "\nSuperclawA2ui", { URL }) as {
    renderSurface: (a2ui: unknown, deps: object) => Node | null;
  };
  const state = { threadId: "thread", messages };
  const start = html.indexOf("  function renderMessages()");
  const end = html.indexOf("  function updateControls()", start);
  const tools = html.slice(html.indexOf("  function toolEvent("), html.indexOf("  let textRender"));
  const live = html.slice(html.indexOf("  function insertLive("), html.indexOf("  // message.delta appends"));
  const page = runInNewContext(`${html.slice(start, end)}\n${tools}\n${live}\n({ renderMessages, toolEvent })`, {
    document, state, $: () => area, SuperclawA2ui: renderer, loadWorkspaceImage, revokeWorkspaceImage, toolMeta: () => "Working",
    setInterval, clearInterval, matchMedia: (query: string) => {
      if (query !== "(prefers-reduced-motion: reduce)") throw new Error(`Unexpected media query ${query}`);
      return reducedMotion;
    },
  }) as { renderMessages: () => void; toolEvent: (active: object, type: string, event: object) => void };
  return { renderer, page, state, area, head, paths, revoked, timers, tick, reducedMotion, setReducedMotion, motionListeners, deps: { document, pages, loadWorkspaceImage } };
}

test.each([{ name: "card", a2ui: card }, { name: "carousel", a2ui: carousel }])("history renders $name and duplicate snapshots only once", ({ a2ui }) => {
  const message = { role: "tool", tool: "sc_ui_card", status: "ok", output: "Summary", a2ui };
  const { page, area } = setup([message, { ...message }]);
  page.renderMessages();
  const nodes = descendants(area);
  expect(nodes.filter((node) => node.dataset.surfaceId)).toHaveLength(1);
  expect(nodes.filter((node) => node.tag === "details").every((node) => !node.open)).toBe(true);
  expect(nodes.some((node) => node.textContent === "Summary")).toBe(true);
});

test("generic Form renders controls and sends only the chosen action's declared values", () => {
  const { renderer, deps } = setup();
  const sent: unknown[] = [];
  const form = A2uiSurfaceSchema.parse([{ version: "1.0", createSurface: { surfaceId: "form-1",
    catalogId: "urn:superclaw:a2ui:catalog:v1", components: [{ id: "root", component: "Form", fields: [
      { key: "title", label: "Title", kind: "readonly", value: "Plan" },
      { key: "style", label: "Style", kind: "select", value: "quiet", options: [{ label: "Quiet", value: "quiet" }, { label: "Bright", value: "bright" }] },
      { key: "note", label: "Notes", kind: "text", value: "not submitted" },
      { key: "assets", label: "Assets", kind: "imageSelection", items: [{ id: "first", label: "First" }, { id: "second", label: "Second" }] },
    ], actions: [{ id: "confirm", label: "Confirm", mode: "new_turn", fields: ["style", "assets"] },
      { id: "dismiss", label: "Dismiss", mode: "local", fields: [] }] }] } }]);
  const render = (active: boolean) => renderer.renderSurface(form, { ...deps, canSubmitForm: () => active, submitFormAction: (action: unknown) => sent.push(action) })!;
  const readonly = render(false);
  expect(descendants(readonly).find((node) => node.textContent === "Confirm")?.disabled).toBe(true);
  const active = render(true), nodes = descendants(active);
  expect(nodes.find((node) => node.tag === "select")?.value).toBe("quiet");
  nodes.find((node) => node.tag === "select")!.value = "bright";
  nodes.filter((node) => node.tag === "input")[0]!.checked = false;
  nodes.find((node) => node.textContent === "Confirm")!.onclick!();
  expect(sent).toEqual([{ kind: "a2ui_form_action", surface_id: "form-1", action_id: "confirm", values: { style: "bright", assets: ["second"] } }]);
  nodes.find((node) => node.textContent === "Dismiss")!.onclick!();
  expect(active.hidden).toBe(true);
  expect(sent).toHaveLength(1);
});

test("display cards have a distinct theme and typed text/header hooks, installed only once across re-renders", () => {
  const { page, area, head } = setup([{ role: "tool", tool: "sc_ui_card", status: "ok", output: "Summary", a2ui: card }]);
  page.renderMessages();
  page.renderMessages();
  expect(head.children.filter((node) => node.tag === "style")).toHaveLength(1);
  const styles = head.children[0]?.textContent;
  expect(styles).toContain(".a2ui-card");
  expect(styles).toContain("background:");
  expect(styles).toContain("box-shadow:");
  expect(styles).toContain(".a2ui-column");
  expect(styles).toContain("backdrop-filter:");
  expect(styles).toContain(".a2ui-slides { display: flex; transition: transform .5s ease; }");
  expect(styles).toContain("@media (prefers-reduced-motion: reduce) { .a2ui-slides { transition: none; } }");
  const nodes = descendants(area);
  expect(nodes.some((node) => node.className.includes("a2ui-panel"))).toBe(false);
  expect(nodes.find((node) => node.textContent === "Example card")?.className).toBe("a2ui-text a2ui-text-body");
  expect(nodes.some((node) => node.className === "a2ui-text a2ui-text-caption")).toBe(true);
  expect(nodes.some((node) => node.className === "a2ui-image a2ui-image-header")).toBe(true);
  expect(nodes.some((node) => node.className === "who" && node.textContent === "Display")).toBe(true);
});

test("live completion preserves A2UI and replay does not add another tool or surface", () => {
  const { page, area, state } = setup();
  const reply = { role: "assistant", text: "Working" };
  const active = { threadId: "thread", reply, tools: new Map(), subagents: new Map(), parts: new Map(), items: [] };
  state.messages.push(reply as unknown as ToolMessage);
  const image_assets = [{ id: "12345678-1234-4234-8234-123456789abc", asset_type: "IMAGE" }];
  const event = { tool: "sc_ui_card", tool_call_id: "ui-call", status: "ok", output: "Summary", a2ui: uuidCarousel, image_assets };
  page.toolEvent(active, "tool.finished", event);
  page.toolEvent(active, "tool.finished", event);
  expect(active.tools.size).toBe(1);
  expect(state.messages.find((item) => item.role === "tool")?.image_assets).toEqual(image_assets);
  expect(descendants(area).some((node) => node.tag === "pre" && node.textContent.includes(image_assets[0]!.id))).toBe(true);
  expect(descendants(area).filter((node) => node.dataset.surfaceId)).toHaveLength(1);
});

test("mixed images resolve UUIDs independently of optional image_assets", async () => {
  const { renderer, deps, paths } = setup();
  const ids: string[] = [];
  const root = renderer.renderSurface(uuidCarousel, { ...deps, resolveAssetImage: (id: string) => {
    ids.push(id); return `https://images.example.test/${id}.jpg`;
  } });
  if (!root) throw new Error("Expected mixed carousel");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(ids).toEqual(["12345678-1234-4234-8234-123456789abc"]);
  expect(paths).toEqual(["images/photo.png"]);
  expect(descendants(root).filter((node) => node.tag === "img").map((node) => node.src)).toEqual([
    `https://images.example.test/${ids[0]}.jpg`, "https://example.com/photo.jpg", "blob:workspace-image",
  ]);
});

test("without an add-on the chat page shows alternative text for UUID images and loads the others", async () => {
  const { page, area } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Photos", a2ui: uuidCarousel }]);
  page.renderMessages();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const nodes = descendants(area);
  expect(nodes.filter((node) => node.tag === "img").map((node) => node.src)).toEqual(
    ["", "https://example.com/photo.jpg", "blob:workspace-image"]);
  expect(nodes.filter((node) => node.className.includes("a2ui-image-failed"))).toHaveLength(1);
});

test("the Demo does not load unsupported or unsafe opaque references", async () => {
  const { renderer, deps, paths } = setup();
  const credentialed = new URL("https://example.com/image.png");
  credentialed.username = "user";
  for (const url of ["asset:test-fid", "file:///example/image.png", credentialed.href, "workspace:../image.png"]) {
    const a2ui = A2uiSurfaceSchema.parse([{ ...card[0], createSurface: { ...card[0]!.createSurface,
      components: [{ id: "root", component: "Image", url, description: "Unavailable" }],
    } }]);
    const node = renderer.renderSurface(a2ui, deps);
    if (!node) throw new Error("Expected an Image surface");
    const nodes = descendants(node);
    expect(nodes.find((item) => item.tag === "img")?.src).toBe("");
    expect(nodes.find((item) => item.className.includes("a2ui-image-failed"))?.textContent).toBe("Unavailable");
  }
  await Promise.resolve();
  expect(paths).toEqual([]);
});

test.each([undefined, () => { throw new Error("Asset not found"); }])("unavailable UUID resolver keeps the remaining images usable", async (resolveAssetImage) => {
  const { renderer, deps } = setup();
  const root = renderer.renderSurface(uuidCarousel, { ...deps, resolveAssetImage });
  if (!root) throw new Error("Expected mixed carousel");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const nodes = descendants(root);
  expect(nodes.some((node) => node.className.includes("a2ui-image-failed"))).toBe(true);
  expect(nodes.some((node) => node.src === "https://example.com/photo.jpg")).toBe(true);
});

test("carousel page survives text updates and DOM rebuilding", () => {
  const { page, area } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel }]);
  page.renderMessages();
  expect(descendants(area).find((node) => node.dataset.surfaceId)?.className).toBe("a2ui-column a2ui-panel");
  const next = descendants(area).find((node) => node.textContent === "→");
  expect(next).toBeDefined();
  next?.onclick?.();
  const indicator = () => descendants(area).find((node) => node.className === "a2ui-page")?.textContent;
  expect(indicator()).toBe("2 / 2");
  page.renderMessages();
  expect(indicator()).toBe("2 / 2");
});

function carouselView(area: Node) {
  const nodes = () => descendants(area);
  return {
    indicator: () => nodes().find((node) => node.className === "a2ui-page")?.textContent,
    button: (text: string) => nodes().find((node) => node.tag === "button" && (node.textContent === text || node.title === text)),
    carousel: () => nodes().find((node) => node.className === "a2ui-carousel"),
    slides: () => nodes().find((node) => node.className === "a2ui-slides"),
  };
}

test("carousel autoplays every five seconds and wraps around", () => {
  const { page, area, tick } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel }]);
  page.renderMessages();
  const view = carouselView(area);
  tick(4);
  expect(view.indicator()).toBe("1 / 2");
  tick(1);
  expect(view.indicator()).toBe("2 / 2");
  expect(view.slides()?.style.transform).toBe("translateX(-100%)");
  expect(view.slides()?.children.map((slide) => slide.inert)).toEqual([true, false]);
  expect(view.button("Slide 2")?.className).toBe("a2ui-dot a2ui-dot-active");
  tick(5);
  expect(view.indicator()).toBe("1 / 2");
});

test.each(["hover", "keyboard focus"])("carousel pauses for one autoplay tick during %s and resumes afterwards", (attention) => {
  const { page, area, tick } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel }]);
  page.renderMessages();
  const view = carouselView(area);
  const target = attention === "hover" ? view.carousel() : view.button("Next slide");
  if (!target) throw new Error("Expected carousel interaction target");
  target.hover = attention === "hover";
  target.focusVisible = attention === "keyboard focus";
  tick(5);
  expect(view.indicator()).toBe("1 / 2");
  target.hover = false;
  target.focusVisible = false;
  tick(5);
  expect(view.indicator()).toBe("2 / 2");
});

test("autoplay keeps going after manual navigation and resumes after a hovered surface was rebuilt", () => {
  const { page, area, tick } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel }]);
  page.renderMessages();
  const view = carouselView(area);
  view.button("Next slide")?.onclick?.();
  tick(5);
  expect(view.indicator()).toBe("1 / 2");
  view.carousel()!.hover = true;
  page.renderMessages();
  tick(5);
  expect(view.indicator()).toBe("1 / 2");
  view.carousel()!.hover = false;
  tick(5);
  expect(view.indicator()).toBe("2 / 2");
});

test("manual carousel navigation wraps and restarts the autoplay countdown", () => {
  const { page, area, tick } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel }]);
  page.renderMessages();
  const view = carouselView(area);
  view.button("←")?.onclick?.();
  expect(view.indicator()).toBe("2 / 2");
  expect(view.button("←")?.disabled).toBe(false);
  tick(4.9);
  view.button("Slide 1")?.onclick?.();
  expect(view.indicator()).toBe("1 / 2");
  tick(4.999);
  expect(view.indicator()).toBe("1 / 2");
  tick(0.001);
  expect(view.indicator()).toBe("2 / 2");
});

test("shown carousels respond to reduced-motion changes and release their listeners", () => {
  const message = { role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel };
  const { page, area, state, tick, setReducedMotion, timers, motionListeners } = setup([message]);
  page.renderMessages();
  const view = carouselView(area);
  tick(4);
  setReducedMotion(true);
  tick(5);
  expect(view.indicator()).toBe("1 / 2");
  expect(timers.size).toBe(0);
  page.renderMessages();
  tick(10);
  expect(view.indicator()).toBe("1 / 2");
  setReducedMotion(false);
  tick(4.999);
  expect(view.indicator()).toBe("1 / 2");
  tick(0.001);
  expect(view.indicator()).toBe("2 / 2");
  expect(motionListeners.size).toBe(1);
  view.button("Slide 1")?.onclick?.();
  expect(timers.size).toBe(1);
  expect(motionListeners.size).toBe(1);
  state.messages.length = 0;
  page.renderMessages();
  expect(timers.size).toBe(0);
  expect(motionListeners.size).toBe(0);
  setReducedMotion(true);
  setReducedMotion(false);
  expect(timers.size).toBe(0);
});

test("carousel autoplay stops once its surface is hidden and is off under reduced motion", () => {
  const message = { role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel };
  const { page, area, state, timers, reducedMotion, setReducedMotion, tick } = setup([message]);
  page.renderMessages();
  page.renderMessages();
  expect(timers.size).toBe(1);
  state.messages.length = 0;
  page.renderMessages();
  expect(timers.size).toBe(0);
  reducedMotion.matches = true;
  state.messages.push(message);
  page.renderMessages();
  expect(timers.size).toBe(0);
  expect(carouselView(area).indicator()).toBe("1 / 2");
  setReducedMotion(false);
  tick(5);
  expect(carouselView(area).indicator()).toBe("2 / 2");
});

test("a single-slide carousel shows its slide without controls or autoplay", () => {
  const a2ui: A2uiSurface = A2uiSurfaceSchema.parse([{ version: "1.0", createSurface: {
    surfaceId: "single", catalogId: "urn:superclaw:a2ui:catalog:v1", components: [
      { id: "root", component: "Carousel", children: ["only"] },
      { id: "only", component: "Text", text: "Only slide", variant: "body" },
    ],
  } }]);
  const { page, area, timers } = setup([{ role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui }]);
  page.renderMessages();
  expect(descendants(area).some((node) => node.textContent === "Only slide")).toBe(true);
  expect(descendants(area).some((node) => node.className === "a2ui-controls")).toBe(false);
  expect(timers.size).toBe(0);
});

test("re-renders reuse a shown surface's images and reload them only after the surface was hidden", async () => {
  const message = { role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel };
  const { page, area, state, paths } = setup([message]);
  const image = () => descendants(area).find((node) => node.tag === "img" && node.src === "blob:workspace-image");
  page.renderMessages();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const shown = image();
  expect(shown).toBeDefined();
  page.renderMessages();
  state.messages.splice(0, 1, { ...message });
  page.renderMessages();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(image()).toBe(shown);
  expect(paths).toEqual(["images/example.png"]);
  state.messages.length = 0;
  page.renderMessages();
  state.messages.push(message);
  page.renderMessages();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(image()).not.toBe(shown);
  expect(paths).toEqual(["images/example.png", "images/example.png"]);
});

test("workspace image URLs stay valid while their surface is shown and are revoked once it is hidden", async () => {
  const message = { role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel };
  const { page, state, revoked } = setup([message]);
  page.renderMessages();
  await new Promise((resolve) => setTimeout(resolve, 0));
  page.renderMessages();
  page.renderMessages();
  expect(revoked).toEqual([]);
  state.messages.length = 0;
  page.renderMessages();
  expect(revoked).toEqual(["blob:workspace-image"]);
  page.renderMessages();
  expect(revoked).toEqual(["blob:workspace-image"]);
});

test("a workspace image that finishes loading after its surface was hidden is revoked immediately", async () => {
  const message = { role: "tool", tool: "sc_ui_carousel", status: "ok", output: "Summary", a2ui: carousel };
  const { page, state, revoked } = setup([message]);
  page.renderMessages();
  state.messages.length = 0;
  page.renderMessages();
  expect(revoked).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(revoked).toEqual(["blob:workspace-image"]);
});

test("text is literal and containers render catalog-valid combinations outside tool templates", () => {
  const a2ui: A2uiSurface = A2uiSurfaceSchema.parse([{ version: "1.0", createSurface: {
    surfaceId: "free-layout", catalogId: "urn:superclaw:a2ui:catalog:v1", components: [
      { id: "root", component: "Carousel", children: ["card", "column"] },
      { id: "card", component: "Card", child: "text" },
      { id: "text", component: "Text", text: "<script>unsafe()</script>", variant: "body" },
      { id: "column", component: "Column", children: ["nested"] },
      { id: "nested", component: "Card", child: "caption" },
      { id: "caption", component: "Text", text: "Second slide", variant: "caption" },
    ],
  } }]);
  const { renderer, deps } = setup();
  const node = renderer.renderSurface(a2ui, deps);
  expect(node).not.toBeNull();
  if (!node) throw new Error("Expected free-layout surface");
  const nodes = descendants(node);
  expect(nodes.filter((item) => item.className === "a2ui-card")).toHaveLength(2);
  expect(nodes.find((item) => item.className === "a2ui-text a2ui-text-body")?.textContent).toBe("<script>unsafe()</script>");
  expect(nodes.some((item) => item.tag === "script")).toBe(false);
});

test.each([null, [{ ...card[0], version: "v0.9.1" }], [{ ...card[0], version: "v1.0" }], [...card, ...card]])("unsupported shapes show output instead of an empty surface", (a2ui) => {
  const { page, area } = setup([{ role: "tool", tool: "sc_ui_card", status: "ok", output: "Readable fallback", a2ui }]);
  page.renderMessages();
  const nodes = descendants(area);
  expect(nodes.filter((node) => node.dataset.surfaceId)).toHaveLength(0);
  expect(nodes.find((node) => node.tag === "pre")?.textContent).toBe("Readable fallback");
  if (a2ui) expect(nodes.find((node) => node.tag === "details")?.open).toBe(true);
});

test("workspace images use the supplied loader and failures show alternative text", async () => {
  const { renderer, deps, paths } = setup();
  const root = renderer.renderSurface(carousel, deps);
  if (!root) throw new Error("Expected carousel");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(paths).toEqual(["images/example.png"]);
  const images = descendants(root).filter((node) => node.tag === "img");
  expect(images.some((node) => node.src === "blob:workspace-image")).toBe(true);
  expect(images.some((node) => node.src === "https://example.com/photo.png")).toBe(true);
  images[0].onerror?.();
  expect(descendants(root).some((node) => node.textContent === images[0].alt)).toBe(true);
  expect(descendants(root).some((node) => node.className.includes("a2ui-image-failed") && node.textContent === images[0].alt)).toBe(true);
  const failed = renderer.renderSurface(carousel, { ...deps, loadWorkspaceImage: async () => { throw new Error("Missing file"); } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failed && descendants(failed).some((node) => node.textContent === "Workspace photo")).toBe(true);
});

test("remote images omit the page referrer without changing workspace image loading", async () => {
  const { renderer, deps } = setup();
  const root = renderer.renderSurface(carousel, deps);
  if (!root) throw new Error("Expected carousel");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const images = descendants(root).filter((node) => node.tag === "img");
  expect(images.find((image) => image.src === "https://example.com/photo.png")?.referrerPolicy).toBe("no-referrer");
  expect(images.find((image) => image.src === "blob:workspace-image")?.referrerPolicy).toBeUndefined();
});

test("workspace loader uses the proxy, detects image headers and never supplies service credentials", async () => {
  const start = html.indexOf("  function sniffFormat(");
  const end = html.indexOf("  function looksBinary(", start);
  const requests: { path: string; options: object }[] = [];
  const blobs: Blob[] = [];
  const timers: unknown[] = [];
  const load = runInNewContext(html.slice(start, end) + "\nloadWorkspaceImage", {
    base: "/v1/workspaces/default", Blob, Uint8Array, encodeURIComponent, setTimeout: (...args: unknown[]) => { timers.push(args); },
    URL: { createObjectURL: (blob: Blob) => { blobs.push(blob); return "blob:image"; } },
    fetch: async (path: string, options: object) => {
      requests.push({ path, options });
      return new Response(new Uint8Array([0x89, 80, 78, 71, 13, 10]));
    },
  }) as (path: string) => Promise<string>;
  expect(await load("images/a b.png")).toBe("blob:image");
  expect(requests).toEqual([{ path: "/v1/workspaces/default/files/content?path=images%2Fa%20b.png", options: { cache: "no-store" } }]);
  expect(blobs[0].type).toBe("image/png");
  // The rendered surface owns the URL's lifetime; the loader schedules no revocation of its own.
  expect(timers).toEqual([]);
});
