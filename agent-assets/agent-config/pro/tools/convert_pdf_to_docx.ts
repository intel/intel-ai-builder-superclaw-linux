// SPDX-License-Identifier: Apache-2.0
import { tool } from "@opencode-ai/plugin"

// The tools' Python environment and the converter beside the PDF parser, as parse_pdf uses them.
const PYTHON = "/opt/system-venv/bin/python"
const SCRIPT = "/opt/readers/pdf_to_docx.py"

type ShellResult = { exitCode: number; stdout: Uint8Array; stderr: Uint8Array }
type Shell = (strings: TemplateStringsArray, ...values: string[]) => { nothrow(): { quiet(): Promise<ShellResult> } }

type Report =
  | {
      ok: true
      output_path: string
      pages: number
      paragraphs: number
      tables: number
      characters: number
      pages_without_text: number[]
      pages_with_tables_as_text: number[]
      images_not_converted: number
    }
  | { ok: false; error: string }

function summary(report: Extract<Report, { ok: true }>): string {
  const lines = [
    `Converted and verified: ${report.output_path}`,
    `${report.pages} pages, ${report.paragraphs} paragraphs, ${report.tables} tables, ${report.characters} non-space characters; ` +
      "the Word file was reopened and holds the PDF's extracted text, in order, with nothing missing or added.",
    report.tables > 0
      ? `Kept: text in page and line order, and ${report.tables} ruled tables as Word tables. Not kept: fonts, layout positions and images.`
      : "Kept: text in page and line order; no Word tables were created. Not kept: fonts, layout positions and images.",
  ]
  if (report.images_not_converted > 0) lines.push(`${report.images_not_converted} images were not converted; tell the user.`)
  if (report.pages_without_text.length > 0) {
    lines.push(`Pages without extractable text (possibly scanned; no OCR): ${report.pages_without_text.join(", ")}; tell the user.`)
  }
  if (report.pages_with_tables_as_text.length > 0) {
    lines.push(`Tables on pages ${report.pages_with_tables_as_text.join(", ")} were kept as text lines, not Word tables.`)
  }
  return lines.join("\n")
}

export default tool({
  description:
    "Convert one PDF to a Word (.docx) file with its text in page and line order; a ruled table becomes a Word table when it separates cleanly from the other text, otherwise its text stays as lines. Reopens the Word file and checks it holds exactly the extracted text. Fails, without writing a file, when the text cannot be decoded (unsupported font encoding), the PDF has no text layer (scanned), the output already exists or is outside the workspace. Fonts, layout positions and images are not kept. Call it once per PDF.",
  args: {
    file_path: tool.schema.string().describe("Absolute path to the .pdf file"),
    output_path: tool.schema
      .string()
      .optional()
      .describe("Absolute .docx path inside the workspace; defaults to the PDF's path with a .docx extension"),
  },
  async execute(args, context) {
    // Bun is the runtime OpenCode loads tools in; it is not part of the plugin typings.
    const bun = (globalThis as unknown as { Bun: { $: Shell } }).Bun
    // The session directory is the workspace: the converter refuses to write outside it.
    const payload = JSON.stringify({ file_path: args.file_path, output_path: args.output_path, workspace: context.directory })
    const result = await bun.$`${PYTHON} ${SCRIPT} ${payload}`.nothrow().quiet()
    const stdout = new TextDecoder().decode(result.stdout).trim()
    let report: Report
    try {
      report = JSON.parse(stdout) as Report
    } catch {
      const stderr = new TextDecoder().decode(result.stderr).trim()
      throw new Error(`convert_pdf_to_docx failed (exit ${result.exitCode}); no conversion report.\n${stderr}`)
    }
    if (!report.ok) throw new Error(`convert_pdf_to_docx: conversion failed: ${report.error}`)
    return summary(report)
  },
})
