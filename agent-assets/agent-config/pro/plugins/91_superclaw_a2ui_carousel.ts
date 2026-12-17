// SPDX-License-Identifier: Apache-2.0
import { tool, type Plugin } from "@opencode-ai/plugin"
import { DESCRIPTION_LIMIT, SLIDE_LIMIT, TEXT_LIMIT, altSchema, display, image, imageUrl, sourceSchema, validated, type Component } from "../lib/a2ui-display"

const carouselArgs = {
  title: tool.schema.string().max(TEXT_LIMIT).optional().describe("Carousel title, at most 4000 characters."),
  images: tool.schema.array(tool.schema.object({
    source: sourceSchema,
    alt: altSchema,
    caption: tool.schema.string().max(DESCRIPTION_LIMIT).optional().describe("Slide caption, at most 500 characters."),
  })).min(1).max(SLIDE_LIMIT).describe("From 1 to 20 images; each alternative text and caption is at most 500 characters."),
}

const carousel = tool({
  description: "Prepare an image carousel with 1 to 20 images, an optional title and optional slide captions. Returns a plain-text summary and an A2UI display snapshot; client rendering is not guaranteed.",
  args: carouselArgs,
  async execute(input, context) {
    await context.ask({ permission: "sc_ui_carousel", patterns: ["*"], always: ["*"], metadata: {} })
    const args = validated(tool.schema.object(carouselArgs).safeParse(input))
    const children: string[] = []
    const slides: string[] = []
    const components: Component[] = [{ id: "root", component: "Column", children }]
    if (args.title !== undefined) {
      children.push("title")
      components.push({ id: "title", component: "Text", text: args.title, variant: "body" })
    }
    children.push("carousel")
    components.push({ id: "carousel", component: "Carousel", children: slides })
    for (const [index, entry] of args.images.entries()) {
      const id = `slide_${index}`
      slides.push(id)
      const url = await imageUrl(entry.source, context.directory)
      if (entry.caption === undefined) {
        components.push(image(id, url, entry.alt))
      } else {
        components.push(
          { id, component: "Column", children: [`image_${index}`, `caption_${index}`] },
          image(`image_${index}`, url, entry.alt),
          { id: `caption_${index}`, component: "Text", text: entry.caption, variant: "caption" },
        )
      }
    }
    const descriptions = args.images.map((entry) => entry.caption ?? entry.alt).filter((value) => value !== undefined)
    return display("carousel", components, `Carousel: ${args.title === undefined ? "" : args.title + "\n"}${args.images.length} ${args.images.length === 1 ? "image" : "images"}${descriptions.length ? "\n" + descriptions.join("\n") : ""}`)
  },
})

const plugin = (async () => ({ tool: { sc_ui_carousel: carousel } })) satisfies Plugin

export default plugin
