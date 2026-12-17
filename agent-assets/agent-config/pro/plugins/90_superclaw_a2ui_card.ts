// SPDX-License-Identifier: Apache-2.0
import { tool, type Plugin } from "@opencode-ai/plugin"
import { TEXT_LIMIT, altSchema, display, image, imageUrl, sourceSchema, validated, type Component } from "../lib/a2ui-display"

const cardArgs = {
  title: tool.schema.string().max(TEXT_LIMIT).describe("Card title, at most 4000 characters."),
  subtitle: tool.schema.string().max(TEXT_LIMIT).optional().describe("Card subtitle, at most 4000 characters."),
  body: tool.schema.string().max(TEXT_LIMIT).optional().describe("Card body, at most 4000 characters."),
  image: tool.schema.object({ source: sourceSchema, alt: altSchema }).optional().describe("Optional card image; omit it without a verified source. Alternative text is at most 500 characters."),
}

const card = tool({
  description: "Prepare a display card with a title, optional subtitle, body and image. Returns a plain-text summary and an A2UI display snapshot; client rendering is not guaranteed.",
  args: cardArgs,
  async execute(input, context) {
    await context.ask({ permission: "sc_ui_card", patterns: ["*"], always: ["*"], metadata: {} })
    const args = validated(tool.schema.object(cardArgs).safeParse(input))
    const children: string[] = []
    const components: Component[] = [
      { id: "root", component: "Card", child: "content" },
      { id: "content", component: "Column", children },
    ]
    if (args.image !== undefined) {
      children.push("image")
      components.push(image("image", await imageUrl(args.image.source, context.directory), args.image.alt, true))
    }
    children.push("title")
    components.push({ id: "title", component: "Text", text: args.title, variant: "body" })
    if (args.subtitle !== undefined) {
      children.push("subtitle")
      components.push({ id: "subtitle", component: "Text", text: args.subtitle, variant: "caption" })
    }
    if (args.body !== undefined) {
      children.push("body")
      components.push({ id: "body", component: "Text", text: args.body, variant: "body" })
    }
    return display("card", components, `Card: ${[args.title, args.subtitle, args.body].filter((value) => value !== undefined).join("\n")}`)
  },
})

const plugin = (async () => ({ tool: { sc_ui_card: card } })) satisfies Plugin

export default plugin
