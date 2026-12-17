import { tool } from "@opencode-ai/plugin"

export default tool({
  description:
    `Aggregate a CSV or XLSX file deterministically: sums, counts, averages, group-by, filters, sort, top-N. Use this for tabular calculations not already answered by matching computed results; never calculate totals from displayed rows alone. A wrong column name returns an error listing the available columns. Aggregate output columns are named "<col>_<op>" (e.g. "Market_Value_sum"); use that name in sort_by.`,
  args: {
    path: tool.schema.string().describe("Absolute path to a .csv or .xlsx file."),
    sheet: tool.schema.string().optional().describe("XLSX only: sheet name; defaults to the first sheet."),
    filter: tool.schema
      .array(tool.schema.object({
        col: tool.schema.string(),
        op:  tool.schema.string().describe("One of: == != > < >= <= in contains isnull notnull"),
        val: tool.schema.any().optional(),
      }))
      .optional()
      .describe('Row filters, ANDed. e.g. [{col:"Status", op:"in", val:["Delivered","In Transit"]}]'),
    group_by: tool.schema
      .array(tool.schema.string())
      .optional()
      .describe("Columns to group by; one output row per group."),
    aggregate: tool.schema
      .array(tool.schema.object({
        col: tool.schema.string(),
        op:  tool.schema.string().describe("One of: sum mean count min max first nunique"),
      }))
      .optional()
      .describe('Aggregations to compute, e.g. [{col:"Market_Value", op:"sum"}].'),
    sort_by: tool.schema
      .object({
        col: tool.schema.string(),
        dir: tool.schema.string().optional().describe("'asc' (default) or 'desc'"),
      })
      .optional()
      .describe("Sort the result by an OUTPUT column name."),
    limit: tool.schema.number().optional().describe("Return at most this many rows after sort."),
    add_pct_of_total: tool.schema
      .boolean()
      .optional()
      .describe("Add a pct-of-total column for each *_sum / *_count aggregation."),
  },
  async execute(args, context) {
    const toolsDir = (import.meta as any).dir
      ?? `${context.worktree}/.opencode/tools`
    const payload = JSON.stringify({
      path:             args.path,
      sheet:            args.sheet ?? null,
      filter:           args.filter ?? null,
      group_by:         args.group_by ?? null,
      aggregate:        args.aggregate ?? null,
      sort_by:          args.sort_by ?? null,
      limit:            args.limit ?? null,
      add_pct_of_total: !!args.add_pct_of_total,
    })

    try {
      const bun = (globalThis as any).Bun
      const py = process.env.OPENCODE_PYTHON || "python3"
      const proc = bun.$`${py} query_table.py ${payload}`
        .cwd(toolsDir)
        .nothrow()
      const result = await proc
      const stdout = result.stdout?.toString().trim() ?? ""
      const stderr = result.stderr?.toString().trim() ?? ""
      if (result.exitCode === 0) {
        return stdout
      }
      // Surface stderr (which is the {"error":...} JSON) directly to the agent
      // so it sees "available columns: [...]" inline.
      throw new Error(stderr || `query_table exited rc=${result.exitCode}`)
    } catch (error) {
      throw new Error(
        `query_table failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  },
})
