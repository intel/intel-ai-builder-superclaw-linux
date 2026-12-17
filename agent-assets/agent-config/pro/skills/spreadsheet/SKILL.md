---
name: spreadsheet
description: "Load when guidance is needed on CSV/XLSX queries, aggregation, or result interpretation."
---

## Reading and analyzing spreadsheets

### 1. Get an overview

Call `read_csv_xlsx` with the exact file path:

```json
{"path": "/workspace/inbox/sales.xlsx"}
```

The result includes sheet names, row and column counts, column descriptions, and
automatic grouped sums when applicable. Small sheets (at most 1000 cells) include
the full table; larger sheets omit raw rows.

### 2. Query or calculate

Use `query_table` for filters, counts, sums, averages, grouping, sorting,
and Top-N. Use column names from the overview and specify `sheet` when querying a
particular Excel sheet; otherwise the query uses the first sheet.

Example: total sales by region, highest first:

```json
{
  "path": "/workspace/inbox/sales.xlsx",
  "sheet": "Revenue",
  "group_by": ["Region"],
  "aggregate": [{"col": "Sales", "op": "sum"}],
  "sort_by": {"col": "Sales_sum", "dir": "desc"},
  "limit": 10
}
```

To preview rows, query with `path`, an optional `sheet`, and a small `limit`.
Apply `filter` to retrieve matching records. Use the tool's declared arguments;
there are no positional row-range or column-range parameters.

- Use computed results directly; never estimate totals from a partial table or sum rows mentally.
- Keep returned rows bounded with filters and `limit`; a truncated result is not the whole table.
- Uploaded files are under `/workspace/inbox/`; project files are under `/workspace/`.
- Do not use the built-in `read` tool on Excel binaries.
- If a query or extraction fails, report the error rather than guessing data.
