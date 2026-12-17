import { tool } from "@opencode-ai/plugin"

export default tool({
  description:
    "Read a Word (.docx) file as markdown: paragraphs (with heading levels), bullet lists and tables. Use it instead of `read` for .docx files.",
  args: {
    file_path: tool.schema
      .string()
      .describe("Absolute path to the .docx file"),
  },
  async execute(args, context) {
    // Use import.meta.dir (this file's on-disk directory) instead of
    // `${context.worktree}/.opencode/tools` — worktree resolves to the
    // git root, which doesn't include `local/` in our layout, so the
    // resulting path doesn't exist and the python subprocess fails.
    const toolsDir = (import.meta as any).dir
      ?? `${context.worktree}/.opencode/tools`
    const payload = JSON.stringify({ file_path: args.file_path })

    try {
      const bun = (globalThis as any).Bun
      const py = process.env.OPENCODE_PYTHON || "python3"
      const output = await bun.$`${py} read_docx.py ${payload}`
        .cwd(toolsDir)
        .text()
      return output.trim()
    } catch (error) {
      throw new Error(
        `read_docx failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  },
})
