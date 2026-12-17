---
name: docx
description: "Load when reading DOCX files, creating or editing Word documents, converting a PDF to Word, or when guidance is needed on reader limitations."
---

## Reading DOCX files

Call the `read_docx` tool with the exact file path:

```json
{"file_path": "/workspace/inbox/report.docx"}
```

The tool returns the document as Markdown, including headings, lists, and tables
in document order. Use this result to answer questions or summarize the document.

- Uploaded files are under `/workspace/inbox/`; project files are under `/workspace/`.
- Do not use the built-in `read` tool on the DOCX binary.
- If the output is truncated, do not claim to have read the complete document.
- If extraction fails, report the error rather than guessing content.

## Converting a PDF to Word

Call `convert_pdf_to_docx` once per PDF; see the `pdf` skill. Do not write a converter.

## Creating or editing Word documents

`python-docx` (`import docx`) is preinstalled in `python3`; do not install it or another
Word library. Write a script that builds the document and saves it at its final
`/workspace/...` path:

```python
from docx import Document

document = Document()
document.add_heading("季度报告", level=1)
document.add_paragraph("本季度重点工作进展。")
table = document.add_table(rows=1, cols=2)
table.style = "Table Grid"
table.rows[0].cells[0].text, table.rows[0].cells[1].text = "项目", "金额"
document.save("/workspace/季度报告.docx")
```

- Write real Word files with `python-docx`. Text or Markdown saved under a `.docx` name is not a Word document.
- Python strings are Unicode; Chinese text needs no encoding step. If source text holds
  replacement (`�`) or control characters, its extraction failed: report that rather than
  deleting the characters and writing the rest.
- Before reporting success, call `read_docx` on the saved file and check that its headings,
  key text and tables are what you wrote. A script that exited without error is not proof.
