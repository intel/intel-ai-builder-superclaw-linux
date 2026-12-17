# SPDX-License-Identifier: Apache-2.0
"""Log a repeated failure condition when it starts or changes and when it clears, not on every request."""
from __future__ import annotations

import logging


class ConditionLog:
    """Per key (an upstream ID, or the auto router), the failure last logged. ``detail_field`` names the
    identifier or fixed reason code logged with each failure."""

    def __init__(self, log: logging.Logger, failed_event: str, recovered_event: str, detail_field: str) -> None:
        self._log = log
        self._failed_event = failed_event
        self._recovered_event = recovered_event
        self._detail_field = detail_field
        self._failures: dict[str, tuple[str, str]] = {}

    def failed(self, key: str, code: str, detail: str) -> None:
        if self._failures.get(key) == (code, detail):
            return
        self._failures[key] = (code, detail)
        self._log.warning("%s key=%s code=%s %s=%s", self._failed_event, key, code, self._detail_field, detail)

    def cleared(self, key: str) -> None:
        if self._failures.pop(key, None) is not None:
            self._log.info("%s key=%s", self._recovered_event, key)
