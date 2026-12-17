#!/usr/bin/env python3
"""Thin CLI launcher for the PDF parser used by parse_pdf.

The real implementation lives in ``extract_text_impl``. This launcher is kept as
a tiny ``.py`` so callers can keep invoking
``python /opt/readers/extract_text.py <file> [options]`` unchanged.

Run ``extract_text_impl`` for the full usage/options documentation.
"""
from extract_text_impl import main

if __name__ == "__main__":
    main()
