# SPDX-License-Identifier: Apache-2.0
"""Run the PDF-to-DOCX converter as the tool does, on synthetic Chinese and Latin PDFs."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

READERS = Path(__file__).resolve().parent.parent / "readers"
sys.path.insert(0, str(READERS))

from docx import Document  # noqa: E402
from pdf_fixture import pdf  # noqa: E402
from pdf_to_docx import ConversionError, docx_text, place, verify  # noqa: E402


def convert(source: Path, output: Path | None = None, workspace: Path | None = None) -> dict[str, object]:
    args = {"file_path": str(source), "workspace": str(workspace or source.parent)}
    args |= {"output_path": str(output)} if output else {}
    done = subprocess.run([sys.executable, str(READERS / "pdf_to_docx.py"), json.dumps(args)],
                          capture_output=True, text=True, check=False)
    report = json.loads(done.stdout)
    assert (done.returncode == 0) == report["ok"], done
    return report


def helvetica_pdf(ops: list[str]) -> bytes:
    """One A4 page drawing the given content-stream operations, with Helvetica as /F1."""
    content = "\n".join(ops).encode()
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
               b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
               f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"\nendstream"]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{offset:010d} 00000 n \n" for offset in offsets).encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def ruled_table_pdf(beside: str = "") -> bytes:
    """One Helvetica page: a heading, a ruled two-by-two table, optional text beside it, and a closing line."""
    cells = [("Item", "Amount"), ("Rent", "1200")]
    ops = ["BT /F1 12 Tf 50 780 Td (Budget summary) Tj ET", "0.5 w"]
    for row, values in enumerate(cells):
        top = 750 - row * 30
        for column, value in enumerate(values):
            left = 50 + column * 150
            ops.append(f"{left} {top - 30} 150 30 re S")
            ops.append(f"BT /F1 10 Tf {left + 5} {top - 20} Td ({value}) Tj ET")
    if beside:
        ops.append(f"BT /F1 10 Tf 400 730 Td ({beside}) Tj ET")
    ops.append("BT /F1 12 Tf 50 650 Td (Approved by finance) Tj ET")
    return helvetica_pdf(ops)


class PdfToDocxTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)

    def test_chinese_pdfs_convert_to_word_files_holding_their_text(self) -> None:
        # STSong-Light under UniGB-UCS2-H is the encoding that PyPDF2 garbled.
        for number, marker in enumerate(["校验甲-001", "校验乙-002"], start=1):
            source = self.dir / f"报告-{number}.pdf"
            source.write_bytes(pdf([[f"第{number}号季度工作报告", marker], ["附录", "数据口径：以财务系统月末结账数据为准。"]]))
            report = convert(source)
            self.assertEqual((report["ok"], report["pages"], report["tables"]), (True, 2, 0))
            text = docx_text(self.dir / f"报告-{number}.docx")
            self.assertIn(f"第{number}号季度工作报告{marker}", text)
            self.assertIn("数据口径：以财务系统月末结账数据为准。", text)
            self.assertTrue(source.is_file())

    def test_a_ruled_table_becomes_a_word_table_without_repeating_its_text(self) -> None:
        source = self.dir / "budget.pdf"
        source.write_bytes(ruled_table_pdf())
        report = convert(source, self.dir / "out.docx")
        self.assertEqual((report["tables"], report["pages_with_tables_as_text"]), (1, []))
        document = Document(str(self.dir / "out.docx"))
        self.assertEqual([[cell.text for cell in row.cells] for row in document.tables[0].rows],
                         [["Item", "Amount"], ["Rent", "1200"]])
        self.assertEqual([p.text for p in document.paragraphs if p.text], ["Budget summary", "Approved by finance"])

    def test_a_table_with_text_beside_it_is_kept_as_lines_rather_than_losing_that_text(self) -> None:
        source = self.dir / "budget.pdf"
        source.write_bytes(ruled_table_pdf(beside="Note: draft"))
        report = convert(source)
        self.assertEqual((report["tables"], report["pages_with_tables_as_text"]), (0, [1]))
        text = docx_text(self.dir / "budget.docx")
        for part in ("Budget summary", "Item", "Amount", "Rent", "1200", "Note: draft", "Approved by finance"):
            self.assertIn(part, text)

    def test_a_hyphen_that_ends_a_line_is_kept_as_a_hyphen(self) -> None:
        # pdfium reports such a hyphen as U+0002 and joins the lines; real PDFs with it were rejected as garbled.
        source = self.dir / "standard.pdf"
        source.write_bytes(helvetica_pdf(["BT /F1 11 Tf 14 TL 50 780 Td",
                                          "(The safety-) Tj T*", "(related parts.) Tj T*", "ET"]))
        report = convert(source)
        self.assertTrue(report["ok"], report)
        self.assertEqual(docx_text(self.dir / "standard.docx"), "The safety-related parts.")

    def test_text_that_decodes_to_control_or_replacement_characters_fails_without_a_file(self) -> None:
        # The observed corruption: undecodable text whose control characters were stripped to make it writable.
        for bad in ("\x03", "\ufffd"):
            source = self.dir / "garbled.pdf"
            source.write_bytes(pdf([["正常的第一行"], [f"损坏{bad}的文字"]]))
            report = convert(source)
            self.assertFalse(report["ok"])
            self.assertIn(f"page 2: the extracted text contains 1 undecodable or control characters (U+{ord(bad):04X})",
                          report["error"])
            self.assertFalse((self.dir / "garbled.docx").exists())

    def test_a_pdf_without_text_fails_as_needing_ocr(self) -> None:
        source = self.dir / "scan.pdf"
        source.write_bytes(pdf([[]]))
        report = convert(source)
        self.assertIn("no extractable text", report["error"])
        self.assertEqual(sorted(path.name for path in self.dir.iterdir()), ["scan.pdf"])

    def test_an_existing_output_is_not_overwritten(self) -> None:
        source = self.dir / "a.pdf"
        source.write_bytes(pdf([["内容"]]))
        (self.dir / "a.docx").write_bytes(b"keep")
        self.assertIn("output already exists", convert(source)["error"])
        self.assertEqual((self.dir / "a.docx").read_bytes(), b"keep")

    def test_an_output_outside_the_workspace_is_refused(self) -> None:
        workspace = self.dir / "workspace"
        workspace.mkdir()
        (workspace / "escape").symlink_to(self.dir)
        source = workspace / "a.pdf"
        source.write_bytes(pdf([["内容"]]))
        for output in (self.dir / "a.docx", workspace / "escape" / "a.docx"):
            self.assertIn("output must be inside the workspace", convert(source, output, workspace)["error"])
        self.assertFalse((self.dir / "a.docx").exists())

    def test_placing_the_output_never_replaces_a_file_created_after_the_early_check(self) -> None:
        staged, output = self.dir / "staged.docx", self.dir / "out.docx"
        document = Document()
        document.add_paragraph("新内容")
        document.save(staged)
        output.write_bytes(b"created meanwhile")
        with self.assertRaisesRegex(ConversionError, "output already exists"):
            place(staged, output)
        self.assertEqual(output.read_bytes(), b"created meanwhile")

    def test_verification_rejects_renamed_text_and_word_files_missing_the_source_text(self) -> None:
        # The CI failure wrote Markdown into files named .docx.
        renamed = self.dir / "renamed.docx"
        renamed.write_text("# 第1号季度工作报告\n校验甲-001\n", encoding="utf-8")
        with self.assertRaisesRegex(ConversionError, "renamed.docx is not a valid Word document"):
            verify(renamed, "第1号季度工作报告校验甲-001")

        other = self.dir / "other.docx"
        document = Document()
        document.add_paragraph("别的内容")
        document.save(other)
        with self.assertRaisesRegex(ConversionError, "does not contain the extracted PDF text"):
            verify(other, "第1号季度工作报告校验甲-001")
        verify(other, "别的 内容")


if __name__ == "__main__":
    unittest.main()
