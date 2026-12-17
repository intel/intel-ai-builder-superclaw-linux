// SPDX-License-Identifier: Apache-2.0
import { html, nothing } from "lit";
import { Catalog, MessageProcessor, STRICT_VALIDATION } from "@a2ui/web_core";
import type { ProcessableMessagePayload } from "@a2ui/web_core/processing";
import type { FunctionImplementation } from "@a2ui/web_core/catalog";
import { basicCatalog } from "@a2ui/web_core/catalogs/basic/v1";
import { A2uiLitElement, A2uiSurface, type LitComponentApi } from "@a2ui/lit";
import catalog from "../../shared/contracts/generated/a2ui/superclaw-catalog-v1.json";
import card from "../../shared/contracts/fixtures/a2ui/card.json";
import carousel from "../../shared/contracts/fixtures/a2ui/carousel.json";

const pages = new Map<string, number>();
class WorkspaceImage extends A2uiLitElement {
  private requested = "";
  private loaded = "";
  private failed = false;
  createRenderRoot() { return this; }
  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.loaded) URL.revokeObjectURL(this.loaded);
  }
  render() {
    const props = this.controller?.props as { url?: string; description?: string; fit?: string } | undefined;
    if (!props?.url) return nothing;
    if (this.failed) return html`<span class="image-fallback">${props.description ?? "Image unavailable"}</span>`;
    if (props.url.startsWith("workspace:") && this.requested !== props.url) {
      this.requested = props.url;
      fetch(`/v1/workspaces/default/files/content?path=${encodeURIComponent(props.url.slice("workspace:".length))}`, { cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) throw new Error("Workspace image unavailable");
          const bytes = new Uint8Array(await response.arrayBuffer());
          const at = (text: string, offset = 0) => [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
          const mime = bytes[0] === 0x89 && at("PNG", 1) ? "image/png" : bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg"
            : at("GIF8") ? "image/gif" : at("RIFF") && at("WEBP", 8) ? "image/webp" : null;
          if (!mime) throw new Error("Unsupported image header");
          this.loaded = URL.createObjectURL(new Blob([bytes], { type: mime }));
          this.requestUpdate();
        }).catch(() => { this.failed = true; this.requestUpdate(); });
    }
    const source = props.url.startsWith("workspace:") ? this.loaded : props.url;
    if (!source) return html`<span>Loading workspace image…</span>`;
    const fit = props.fit === "scaleDown" ? "scale-down" : props.fit ?? "contain";
    return html`<img src=${source} alt=${props.description ?? "Image unavailable"} style=${`object-fit:${fit}`}
      @error=${() => { this.failed = true; this.requestUpdate(); }}>`;
  }
}
class PagedCarousel extends A2uiLitElement {
  createRenderRoot() { return this; }
  private key() { return `${this.closest("a2ui-surface")?.getAttribute("data-surface-id")}/${this.context?.componentModel.id}`; }
  render() {
    const children = (this.controller?.props as { children?: string[] } | undefined)?.children ?? [];
    if (!children.length) return nothing;
    const page = Math.min(pages.get(this.key()) ?? 0, children.length - 1);
    const move = (step: number) => { pages.set(this.key(), Math.max(0, Math.min(children.length - 1, page + step))); this.requestUpdate(); };
    return html`<div class="carousel">${children.map((child, index) => html`<div class="slide" ?hidden=${index !== page}>${this.renderNode(child)}</div>`)}
      <button class="prev" ?disabled=${page === 0} @click=${() => move(-1)}>Previous</button>
      <span class="page">${page + 1} / ${children.length}</span>
      <button class="next" ?disabled=${page === children.length - 1} @click=${() => move(1)}>Next</button></div>`;
  }
}
customElements.define("sc-workspace-image", WorkspaceImage);
customElements.define("sc-paged-carousel", PagedCarousel);

const parsed = Catalog.fromJson(catalog, "1.0");
const entries = [...parsed.components.values()].map((entry) => {
  if (entry.name === "Image") return { name: entry.name, schema: entry.schema, tagName: "sc-workspace-image", element: WorkspaceImage };
  if (entry.name === "Carousel") return { name: entry.name, schema: entry.schema, tagName: "sc-paged-carousel", element: PagedCarousel };
  const builtin = basicCatalog.components.get(entry.name);
  if (!builtin) throw new Error("Missing official component implementation");
  return { name: entry.name, schema: entry.schema, tagName: builtin.tagName, element: builtin.element };
});
// withEntries retains the API-only generic in this SDK version. Every entry now has a concrete
// Web Component implementation, and the catalog has no functions, so this narrowing is safe.
const rendererCatalog = parsed.withEntries(entries, []) as Catalog<LitComponentApi, FunctionImplementation>;
const processor = new MessageProcessor<LitComponentApi>([rendererCatalog], undefined, { version: "1.0", validationConfig: STRICT_VALIDATION });

function showOutput(output: string, container: HTMLElement): "fallback" {
  const node = document.createElement("p"); node.className = "tool-output"; node.textContent = output; container.append(node);
  return "fallback";
}
function deliver(entry: { a2ui?: unknown; output: string }, container = document.getElementById("surfaces")): "rendered" | "duplicate" | "fallback" {
  if (!container) throw new Error("Missing surface container");
  const messages = entry.a2ui;
  const surfaceId: unknown = Array.isArray(messages) ? messages[0]?.createSurface?.surfaceId : undefined;
  if (typeof surfaceId !== "string") return showOutput(entry.output, container);
  if (processor.getSurface(surfaceId)) return "duplicate";
  try {
    // The official SDK validates this external payload with STRICT_VALIDATION at its boundary.
    processor.processMessages(messages as ProcessableMessagePayload);
  } catch {
    if (processor.getSurface(surfaceId)) processor.processMessages([{ version: "1.0", deleteSurface: { surfaceId } }]);
    return showOutput(entry.output, container);
  }
  const surface = processor.getSurface(surfaceId);
  if (!surface) return showOutput(entry.output, container);
  const host = document.createElement("a2ui-surface") as A2uiSurface;
  host.setAttribute("data-surface-id", surfaceId); host.surface = surface; container.append(host);
  return "rendered";
}
Object.assign(window, { a2uiCheck: { deliver, surfaces: () => [...processor.getSurfaces().keys()] } });
const config = await fetch("/config.json").then((response) => response.json()) as { workspace_path: string };
for (const [name, fixture] of [["Card fixture", card], ["Carousel fixture", carousel]] as const) {
  const snapshot = structuredClone(fixture);
  for (const component of snapshot[0].createSurface.components) {
    if (component.component === "Image") component.url = component.url?.startsWith("workspace:")
      ? `workspace:${config.workspace_path}` : `${location.origin}/fixture.png`;
  }
  const section = document.createElement("section"), title = document.createElement("h2");
  title.textContent = name; section.append(title); document.getElementById("surfaces")?.append(section);
  deliver({ a2ui: snapshot, output: `${name}: readable summary` }, section);
}
const status = document.getElementById("status");
if (status) status.textContent = "Delivered catalog registered with strict A2UI v1.0 validation. HTTP fixture images are local; workspace image reads use the real Runtime proxy.";
