# SPDX-License-Identifier: Apache-2.0
"""Exercise the final DDGS adapter using the tools' installed dependency."""
from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

from ddgs.exceptions import DDGSException, RatelimitException

TOOL = Path(__file__).resolve().parents[2] / "agent-config/pro/tools/sc_web_search.py"


class DuckDuckGoSearchTest(unittest.TestCase):
    def test_final_adapter_returns_snippets_without_fetching_pages(self) -> None:
        spec = importlib.util.spec_from_file_location("sc_web_search", TOOL)
        assert spec and spec.loader
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        with patch.object(tool, "DDGS") as ddgs, patch.object(tool, "_post") as post:
            ddgs.return_value.text.return_value = [
                {"href": "https://example.test/weather", "title": "Weather", "body": "Shanghai: 11°C"},
            ]
            result = tool.search_provider("上海今天天气", "ddgs")
        self.assertEqual(result, {"status": "ok", "results": [
            {"url": "https://example.test/weather", "title": "Weather", "content": "Shanghai: 11°C"},
        ]})
        post.assert_not_called()

    def test_ddgs_exceptions_are_reported_without_inferring_http_429(self) -> None:
        spec = importlib.util.spec_from_file_location("sc_web_search", TOOL)
        assert spec and spec.loader
        tool = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tool)
        for error in (DDGSException("secret TLS detail"), RatelimitException("secret rate limit detail")):
            with self.subTest(error=type(error).__name__), patch.object(tool, "DDGS") as ddgs:
                ddgs.return_value.text.side_effect = error
                self.assertEqual(tool.search_provider("query", "ddgs"), {
                    "status": "unavailable", "error_code": "ddgs_error", "results": [],
                })


if __name__ == "__main__":
    unittest.main()
