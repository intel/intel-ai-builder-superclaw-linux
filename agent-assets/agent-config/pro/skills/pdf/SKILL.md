---
name: pdf
description: "Load when guidance is needed on PDF parsing, bounded reading, whole-document summaries, or converting PDFs to Word (DOCX)."
---

## Working with PDF files

PDF files cannot be read directly. The workflow is two steps:

1. **Parse once** — call `parse_pdf` to extract all pages and save to a markdown file.
2. **Read from markdown** — all subsequent reads and searches use the returned markdown file path.

---

### Step 1: Parse the PDF with `parse_pdf`

Call `parse_pdf` exactly once per PDF file. It extracts **all pages** using advanced table extraction and saves the full content as a markdown file:

```
parse_pdf(file_path="/workspace/inbox/report.pdf")
```

The tool returns the path to the generated markdown file, e.g.:
```
PDF parsed successfully (42 pages). Markdown saved to: /workspace/tmp/pdf_md/report_3a7f2b1c9d4e.md
```

The markdown filename includes the source file stem plus a short id for uniqueness (e.g. `report_3a7f2b1c9d4e.md`).

**Important rules for this step:**
- Call `parse_pdf` once — results are cached, repeated calls are instant.
- Never pass page range arguments. The tool always parses the complete PDF.
- The "process large files in chunks" guideline does NOT apply here — `parse_pdf` handles all pages internally regardless of file size.

---

### Step 2: Read from the markdown file

Once parsed, use **Read** and **Grep** tools on the returned markdown path — never on the original `.pdf` file.

**For PDFs with 10 or fewer pages:**
- You may read the full markdown: `read({filePath: "/workspace/tmp/pdf_md/report_3a7f2b1c9d4e.md"})`

**For PDFs with more than 10 pages, use bounded reads:**
- For specific questions, search for keywords, then read nearby lines.
- For whole-document summaries, read successive sections to cover the document.
- Example: `read({filePath: "/workspace/tmp/pdf_md/report_3a7f2b1c9d4e.md", offset: 100, limit: 50})` reads 50 lines starting at line 100.

This avoids context overflow and keeps responses focused. Each page in the markdown is marked with `<!-- Page N -->`, so you can navigate by page number using Grep on that marker.

The markdown content format:
- Each page opens with `<!-- Page N -->` as a section header
- Tables are rendered as markdown tables (<=10 rows) or `Row N: col = val` lines (>10 rows)

---

### File locations

- Uploaded files (inbox): `/workspace/inbox/<filename>`
- Project files: `/workspace/<filename>`

### Important

- Never use Read/Grep directly on `.pdf` files — always go through `parse_pdf` first.
- After parsing, work only with the markdown file; ignore the original PDF.
- The markdown path is GIVEN to you in the `parse_pdf` result — you already have it, there is nothing to search for. NEVER Glob/Grep/list the workspace to "find" a PDF's markdown (e.g. `**/*.md`, `<name>.md`, `<name>.pdf.md`); the returned path is the single source of truth.
- A data/corpus directory may contain a decoy sidecar named `<name>.pdf.md` next to the source `.pdf`. That is NOT the extracted output — it is reference data outside your read scope. Ignore it even if a search surfaces it.
- The real output always lives under `/workspace/tmp/pdf_md/` and is named `<stem>_<id>.md` (note: NOT `.pdf.md`). If you are about to read a path that does not start with `/workspace/tmp/pdf_md/`, stop — you have the wrong path; return to the path `parse_pdf` gave you. Never fall back to running the Python reader yourself.
- If extraction fails, report the error to the user rather than guessing content.

---

## Converting PDF files to Word

Call `convert_pdf_to_docx` once per PDF; it does not need `parse_pdf` first:

```
convert_pdf_to_docx(file_path="/workspace/reports/report.pdf")
```

By default the Word file is written next to the PDF with the same name and a `.docx`
extension; pass `output_path` (an absolute `.docx` path) to choose another. The output must be
inside the workspace; for a PDF outside it, pass an `output_path` under `/workspace`. The
source PDF is never changed. For a directory, list its PDFs with `glob` and convert each one.

- The tool writes the Word file, reopens it and checks it holds the PDF's extracted text
  before reporting success. Its result states what was kept (text in page and line order,
  and Word tables only when it reports some) and what was not (fonts, layout positions,
  images). Relay those limits, including any images not converted or pages without text.
  Do not claim tables were preserved when the result reports none.
- If it fails, the reason is in the error: the font encoding cannot be decoded, the PDF has
  no text layer (scanned; OCR is not available), it is damaged or password-protected, or the
  output already exists or is outside the workspace. Report the failure for that file and do not write a substitute with
  another library or your own script. Ask before choosing another output name.
- In a batch, report which files converted and which failed.
