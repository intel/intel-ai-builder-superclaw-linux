#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""PDF-to-Word conversion used by the OpenCode convert_pdf_to_docx tool.

Usage: python pdf_to_docx.py '{"file_path": "/abs/in.pdf", "output_path": "/abs/out.docx", "workspace": "/abs/root"}'
output_path is optional and defaults to the PDF's path with a .docx suffix; it must resolve inside
workspace, the agent's working directory. Prints one JSON object: {"ok": true, ...report} or
{"ok": false, "error": "..."}.

Text comes from pdfium, as parse_pdf's does; ruled tables come from pdfplumber. The Word file keeps
the text in page and line order, and tables that separate cleanly from the other text, but not
fonts, positions or images. A conversion that would lose, duplicate or corrupt text fails rather
than writing a file: undecodable or control characters in the extracted text are rejected, not
stripped, and the written file is reopened and its text compared with the extraction before the
target is created, exclusively, so an existing file is never replaced.
"""
from __future__ import annotations

import json
import re
import sys
import tempfile
from collections import Counter
from pathlib import Path

# U+FFFD marks text pdfium could not decode; C0/C1 controls (other than tab and line breaks) and the
# U+FFFE/U+FFFF noncharacters do not occur in readable text and cannot be written to Word XML.
GARBLED = re.compile("[\ufffd\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffe\uffff]")
# pdfium reports a hyphen that ends a line as U+0002 and joins the two lines ("safety-" / "related"
# reads "safety\x02related"); it stands for the printed hyphen, not for undecoded text.
PDFIUM_LINE_END_HYPHEN = "\x02"
WHITESPACE = re.compile(r"\s+")

Table = list[list[str]]
Block = str | Table


class ConversionError(Exception):
    """A conversion that cannot produce a faithful Word file; the message tells the user why."""


def check_text(text: str, page_number: int) -> None:
    """Reject extracted text that is not readable source text."""
    bad = GARBLED.findall(text)
    if bad:
        codes = ", ".join(sorted({f"U+{ord(char):04X}" for char in bad}))
        raise ConversionError(
            f"page {page_number}: the extracted text contains {len(bad)} undecodable or control characters "
            f"({codes}); the PDF's font encoding is not supported, so a converted file would be garbled. "
            "No Word file was written.")


def characters(text: str) -> str:
    return WHITESPACE.sub("", text)


def pdf_text(textpage, **bounds: float) -> str:
    """Text pdfium extracts from a page, or from the bounds given, with its line-end hyphens restored."""
    return textpage.get_text_bounded(**bounds, errors="replace").replace(PDFIUM_LINE_END_HYPHEN, "-")


def lines(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()]


def block_text(block: Block) -> str:
    return block if isinstance(block, str) else "".join(cell for row in block for cell in row)


def page_blocks(pdf_page, plumber_page) -> tuple[list[Block], bool]:
    """A page's lines and tables in reading order, and whether its tables had to be flattened to lines.

    Text between tables is read from pdfium in full-width horizontal bands. When the bands and the
    cells do not hold exactly the page's characters (text beside a table, or cells pdfplumber reads
    differently), the page falls back to its plain lines, so a table never costs or repeats text.
    """
    textpage = pdf_page.get_textpage()
    full = pdf_text(textpage)
    check_text(full, plumber_page.page_number)
    tables = sorted(plumber_page.find_tables(), key=lambda table: table.bbox[1])
    if not tables:
        return lines(full), False

    left, _, right, top = pdf_page.get_mediabox()

    def band(upper: float, lower: float) -> list[Block]:
        if lower <= upper:
            return []
        return lines(pdf_text(textpage, left=left, bottom=top - lower, right=right, top=top - upper))

    blocks: list[Block] = []
    cursor = 0.0
    for table in tables:
        _, table_top, _, table_bottom = table.bbox
        if table_top < cursor:  # Tables side by side: no band order exists.
            return lines(full), True
        blocks += band(cursor, table_top)
        rows = [[cell or "" for cell in row] for row in table.extract()]
        if rows:
            blocks.append(rows)
        cursor = table_bottom
    blocks += band(cursor, float(plumber_page.height))

    structured = "".join(block_text(block) for block in blocks)
    check_text(structured, plumber_page.page_number)
    if Counter(characters(structured)) != Counter(characters(full)):
        return lines(full), True
    return blocks, False


def docx_text(path: Path) -> str:
    """The text of a Word file's body in document order; ConversionError when it is not a Word file."""
    from docx import Document
    from docx.oxml.ns import qn

    try:
        document = Document(str(path))
    except Exception as error:  # python-docx raises several types for a non-OOXML or damaged package.
        raise ConversionError(f"{path.name} is not a valid Word document ({type(error).__name__})") from error
    return "".join(node.text or "" for node in document.element.body.iter(qn("w:t")))


def verify(path: Path, expected: str) -> None:
    """Fail unless the Word file at path holds exactly the expected text, ignoring whitespace."""
    actual = characters(docx_text(path))
    if not actual:
        raise ConversionError(f"{path.name} contains no text")
    if actual != characters(expected):
        raise ConversionError(f"{path.name} does not contain the extracted PDF text")


def write_docx(pages: list[list[Block]], path: Path) -> None:
    from docx import Document

    document = Document()
    for index, blocks in enumerate(pages):
        if index:
            document.add_page_break()
        for block in blocks:
            if isinstance(block, str):
                document.add_paragraph(block)
                continue
            width = max(len(row) for row in block)
            table = document.add_table(rows=len(block), cols=width)
            table.style = "Table Grid"
            for row_cells, row in zip(table.rows, block):
                for cell, value in zip(row_cells.cells, row):
                    cell.text = value
    document.save(str(path))


def place(staged: Path, output: Path) -> None:
    """Create output with staged's bytes, failing if it exists, so a concurrent file is never replaced."""
    try:
        with output.open("xb") as target:
            try:
                target.write(staged.read_bytes())
            except BaseException:
                output.unlink()
                raise
    except FileExistsError as error:
        raise ConversionError(f"output already exists, not overwritten: {output}") from error


def convert(source: Path, output: Path, workspace: Path) -> dict[str, object]:
    if source.suffix.lower() != ".pdf":
        raise ConversionError(f"not a PDF file: {source}")
    if not source.is_file():
        raise ConversionError(f"file not found: {source}")
    if output.suffix.lower() != ".docx":
        raise ConversionError(f"output_path must end in .docx: {output}")
    if not output.parent.is_dir():
        raise ConversionError(f"output directory does not exist: {output.parent}")
    # Resolving the directory follows symbolic links, so a link cannot lead the write outside.
    if not output.parent.resolve().is_relative_to(workspace.resolve()):
        raise ConversionError(f"output must be inside the workspace {workspace}; pass an output_path there: {output}")
    if output.exists() or output.is_symlink():
        raise ConversionError(f"output already exists, not overwritten: {output}")

    import pdfplumber
    import pypdfium2
    import pypdfium2.raw as pdfium_c

    try:
        pdf = pypdfium2.PdfDocument(str(source))
    except pypdfium2.PdfiumError as error:
        raise ConversionError(f"cannot open {source.name}: it is damaged or password-protected ({error})") from error

    pages: list[list[Block]] = []
    flattened: list[int] = []
    without_text: list[int] = []
    images = 0
    try:
        with pdfplumber.open(str(source)) as plumber_pdf:
            for index in range(len(pdf)):
                blocks, was_flattened = page_blocks(pdf[index], plumber_pdf.pages[index])
                images += sum(1 for _ in pdf[index].get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE]))
                pages.append(blocks)
                if was_flattened:
                    flattened.append(index + 1)
                if not blocks:
                    without_text.append(index + 1)
    finally:
        pdf.close()

    expected = "".join(block_text(block) for blocks in pages for block in blocks)
    if not characters(expected):
        raise ConversionError(
            f"{source.name} has no extractable text (it is probably scanned images); OCR is not available, "
            "so no Word file was written.")

    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".pdf_to_docx.") as staging:
        staged = Path(staging) / output.name
        write_docx(pages, staged)
        verify(staged, expected)
        place(staged, output)

    blocks = [block for page in pages for block in page]
    return {
        "output_path": str(output),
        "pages": len(pages),
        "paragraphs": sum(isinstance(block, str) for block in blocks),
        "tables": sum(not isinstance(block, str) for block in blocks),
        "characters": len(characters(expected)),
        "pages_without_text": without_text,
        "pages_with_tables_as_text": flattened,
        "images_not_converted": images,
    }


def main() -> int:
    try:
        args = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
        source = Path(args["file_path"])
        output = Path(args.get("output_path") or source.with_suffix(".docx"))
        report = {"ok": True, **convert(source, output, Path(args["workspace"]))}
    except (ConversionError, KeyError, TypeError, json.JSONDecodeError) as error:
        message = str(error) if isinstance(error, ConversionError) else 'pass JSON: {"file_path": "...", "output_path": "...", "workspace": "..."}'
        report = {"ok": False, "error": message}
    json.dump(report, sys.stdout, ensure_ascii=False)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
