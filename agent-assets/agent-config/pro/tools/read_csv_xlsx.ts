import { tool } from "@opencode-ai/plugin"

export default tool({
  description:
    "Read a CSV or XLSX file: its schema plus deterministic auto-aggregations (sums grouped by each low-cardinality categorical column, with a TOTAL row). A sheet of at most 1000 cells (rows × cols) includes the full table; larger ones omit the rows, so call `query_table` for specifics. Every XLSX sheet is rendered in one call.",
  args: {
    path: tool.schema.string().describe("Absolute path to a .csv or .xlsx file."),
  },
  async execute(args, context) {
    const toolsDir = (import.meta as any).dir
      ?? `${context.worktree}/.opencode/tools`
    const payload = JSON.stringify({ path: args.path })

    try {
      const bun = (globalThis as any).Bun
      const py = process.env.OPENCODE_PYTHON || "python3"
      const proc = bun.$`${py} read_csv_xlsx.py ${payload}`
        .cwd(toolsDir)
        .nothrow()
      const result = await proc
      const stdout = result.stdout?.toString().trim() ?? ""
      const stderr = result.stderr?.toString().trim() ?? ""
      if (result.exitCode === 0) {
        return stdout
      }
      throw new Error(stderr || `read_csv_xlsx exited rc=${result.exitCode}`)
    } catch (error) {
      throw new Error(
        `read_csv_xlsx failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  },
})
