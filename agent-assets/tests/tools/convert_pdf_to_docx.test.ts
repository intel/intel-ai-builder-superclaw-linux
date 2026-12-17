// SPDX-License-Identifier: Apache-2.0
import { expect, spyOn, test } from "bun:test"
import convert from "../../agent-config/pro/tools/convert_pdf_to_docx"
import { toolContext } from "../plugins/harness"

test("a successful conversion reports the written Word file and declares no artifact of its own", async () => {
  const report = { ok: true, output_path: "/workspace/out/report.docx", pages: 1, paragraphs: 2, tables: 0, characters: 10,
    pages_without_text: [], pages_with_tables_as_text: [], images_not_converted: 0 }
  const stdout = new TextEncoder().encode(JSON.stringify(report))
  const spy = spyOn(Bun, "$").mockImplementation((() => ({ nothrow: () => ({ quiet: async () => ({ exitCode: 0, stdout, stderr: new Uint8Array() }) }) })) as never)
  try {
    const result = await convert.execute({ file_path: "/workspace/report.pdf", output_path: "/workspace/out/report.docx" },
      toolContext({ sessionID: "convert" }))
    // The workspace change plugin declares the file, as for every tool; a second declaration would publish it twice.
    expect(typeof result).toBe("string")
    expect(result).toContain("Converted and verified: /workspace/out/report.docx")
  } finally { spy.mockRestore() }
})
