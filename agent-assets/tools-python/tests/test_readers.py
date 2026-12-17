"""Verify that readers use the local schema without importing llama_index."""
import ast
import sys
import unittest
from pathlib import Path

READERS = Path(__file__).resolve().parent.parent / "readers"
sys.path.insert(0, str(READERS))

from reader_schema import BaseReader, Document  # noqa: E402  (after the path)


def imported_modules(path: Path) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module)
    return names


class ReadersTest(unittest.TestCase):
    def test_no_reader_imports_llama_index(self) -> None:
        files = sorted(READERS.glob("*.py"))
        self.assertTrue(files)
        offenders = {f.name: sorted(m for m in imported_modules(f) if m.split(".")[0] == "llama_index") for f in files}
        self.assertEqual({k: v for k, v in offenders.items() if v}, {})

    def test_document_keeps_what_the_readers_pass(self) -> None:
        self.assertEqual(Document(text="t", metadata={"a": 1}).metadata, {"a": 1})
        # extra_info is llama_index's older name for metadata, passed by the PDF reader.
        doc = Document(text=b"page", extra_info={"skip_splitter": True})
        self.assertEqual((doc.text, doc.metadata, doc.extra_info), (b"page", {"skip_splitter": True}, {"skip_splitter": True}))
        self.assertEqual(Document().metadata, {})
        with self.assertRaises(NotImplementedError):
            BaseReader().load_data()


if __name__ == "__main__":
    unittest.main()
