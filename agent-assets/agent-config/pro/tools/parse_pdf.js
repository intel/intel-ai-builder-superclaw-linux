import { tool } from "@opencode-ai/plugin"

const PYTHON = "/opt/system-venv/bin/python"
const SCRIPT = "/opt/readers/extract_text.py"

export default tool({
  description:
    "Extract ALL pages of a PDF into a markdown file and return its path. Call it once per PDF, then use Read or Grep on the returned markdown path; never read the .pdf directly. It always processes the whole file; do not pass page ranges.",
  args: {
    file_path: tool.schema.string().describe("Absolute path to the PDF file"),
  },
  async execute(r, _ctx) {
    const bun = globalThis.Bun
    let raw
    try {
      raw = (await bun.$`${PYTHON} ${SCRIPT} ${r.file_path} --advanced`.text()).trim()
    } catch (n) {
      const t = (m) => m instanceof Uint8Array ? new TextDecoder().decode(m) : String(m ?? "")
      const u = t(n?.stdout), v = t(n?.stderr), l = n?.exitCode ?? n?.code ?? "unknown"
      const s = n instanceof Error ? n.stack : undefined
      throw new Error(
        [`parse_pdf failed: ${n instanceof Error ? n.message : String(n)}`,
         `file_path: ${r.file_path}`, `exitCode: ${String(l)}`,
         u && `--- stdout ---\n${u}`, v && `--- stderr ---\n${v}`,
         s && `--- stack ---\n${s}`].filter(Boolean).join("\n")
      )
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`parse_pdf: failed to parse script output as JSON\n${raw}`)
    }
    if (!parsed.ok) {
      throw new Error(`parse_pdf: extraction failed: ${parsed.error ?? "unknown error"}`)
    }
    return `PDF parsed successfully (${parsed.pages ?? "?"} pages). Markdown saved to: ${parsed.md_path}\nUse the Read or Grep tools on that path to read the content.`
  },
})
