#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""PDF extraction CLI used by the OpenCode parse_pdf tool.

Usage: python extract_text.py <file.pdf> [--advanced] [--pages N-M] [--info]

Successful extraction writes Markdown and returns JSON metadata with md_path.
DOCX, PPTX and spreadsheets are handled by the Profile's document tools.
"""
import json
import logging
import sys
from pathlib import Path

logging.basicConfig(level=logging.WARNING)
logger = logging.getLogger(__name__)


def _parse_page_range(spec: str) -> tuple[int, int]:
    """Parse a 1-based inclusive page range."""
    if '-' in spec:
        parts = spec.split('-', 1)
        return int(parts[0]), int(parts[1])
    n = int(spec)
    return n, n


def extract_pdf(
    file_path: str, advanced: bool = False, page_range: tuple[int, int] | None = None,
) -> dict[str, object]:
    """Extract text and tables; advanced is retained for CLI compatibility."""
    from pdf_reader import SuperPDFReader

    reader = SuperPDFReader(advanced_parsing=advanced)
    parsed = reader.extract_markdown(file_path, page_range=page_range)
    result = {"ok": True, "text": parsed["text"], "pages": parsed["pages"], "format": "markdown"}
    if page_range is not None:
        result["page_range"] = f"{page_range[0]}-{page_range[1]}"
    return result


def main() -> None:
    if len(sys.argv) < 2:
        json.dump({"ok": False, "error": "Usage: extract_text.py <file.pdf> [--advanced] [--pages N-M] [--info]"}, sys.stdout)
        sys.exit(1)

    file_path = sys.argv[1]
    advanced = "--advanced" in sys.argv
    page_range = None
    if "--pages" in sys.argv:
        idx = sys.argv.index("--pages")
        if idx + 1 < len(sys.argv):
            try:
                page_range = _parse_page_range(sys.argv[idx + 1])
            except ValueError:
                json.dump({"ok": False, "error": "Invalid --pages value. Use N or N-M (e.g. 1 or 1-5)"}, sys.stdout)
                sys.exit(1)

    path = Path(file_path)
    if not path.is_file():
        json.dump({"ok": False, "error": f"File not found: {file_path}"}, sys.stdout)
        sys.exit(1)
    if path.suffix.lower() != ".pdf":
        json.dump({"ok": False, "error": f"Unsupported file type: {path.suffix.lower()}. Use read_docx, read_pptx or read_csv_xlsx for documents and spreadsheets."}, sys.stdout)
        sys.exit(1)

    if "--info" in sys.argv:
        json.dump({"ok": True, "file": file_path, "size_bytes": path.stat().st_size, "type": ".pdf"}, sys.stdout, ensure_ascii=False)
        return

    from pdf_reader import cache_key, read_cache, md_path, write_md, write_cache

    cache_key_val = cache_key(file_path, f"advanced={advanced}|pages={page_range}")
    cached = read_cache(cache_key_val)
    if cached is not None:
        md_file = md_path(file_path)
        if md_file.exists():
            out = {k: v for k, v in cached.items() if k != "text"}
            out["cached"] = True
            out["md_path"] = str(md_file)
            json.dump(out, sys.stdout, ensure_ascii=False)
            return
        # Re-extract if the Markdown file has been cleaned up.

    try:
        result = extract_pdf(file_path, advanced=advanced, page_range=page_range)
    except Exception as e:
        logger.exception("Extraction failed")
        result = {"ok": False, "error": str(e)}

    if result.get("ok"):
        try:
            result["md_path"] = str(write_md(file_path, result.get("text", "")))
            del result["text"]
            # Cache metadata only; the extracted text lives in the Markdown file.
            write_cache(cache_key_val, result)
        except Exception as e:
            logger.exception("Markdown write failed")
            result = {"ok": False, "error": f"Failed to write markdown output: {e}"}

    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
