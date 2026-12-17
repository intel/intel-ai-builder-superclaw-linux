# SPDX-License-Identifier: Apache-2.0
"""The router's contract error: a code, a message safe to return to the caller and an HTTP status."""
from __future__ import annotations

from typing import Mapping


class RouterError(Exception):
    def __init__(self, code: str, message: str, status: int, headers: Mapping[str, str] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.headers = dict(headers or {})
