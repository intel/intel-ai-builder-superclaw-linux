# SPDX-License-Identifier: Apache-2.0
"""Sanitized stderr logging for the router, with timestamps and a level switch that read like the Runtime's lines in
the same container log.

Exception messages can carry prompt text, request bodies or upstream error bodies, so a traceback is reduced to
exception types and code locations. Known deployment secrets are replaced in every formatted record as a second
guard.
"""
from __future__ import annotations

import logging
import time
import traceback
from collections.abc import Iterable, Mapping
from types import TracebackType
from typing import Any

LOGGER = "llmrouter_manager"
# One variable for the whole instance: Runtime reads it too, and the container passes its environment to LRM.
LOG_LEVEL_ENV = "SUPERCLAW_LOG_LEVEL"
_LEVELS = frozenset({"DEBUG", "INFO", "WARNING", "ERROR"})
_REDACTED = "[redacted]"
_ExcInfo = tuple[type[BaseException], BaseException, TracebackType | None] | tuple[None, None, None]


class SanitizedFormatter(logging.Formatter):
    def __init__(self, fmt: str | None = None, secrets: Iterable[str] = ()) -> None:
        super().__init__(fmt)
        self._secrets = tuple(s for s in secrets if s)

    def formatException(self, ei: _ExcInfo) -> str:  # noqa: N802 - logging.Formatter API
        lines = ["Traceback (exception messages omitted):"]
        exc: BaseException | None = ei[1]
        seen: set[int] = set()
        while exc is not None and id(exc) not in seen:
            seen.add(id(exc))
            for frame in traceback.extract_tb(exc.__traceback__):
                lines.append(f'  File "{frame.filename}", line {frame.lineno}, in {frame.name}')
            lines.append(f"{type(exc).__module__}.{type(exc).__qualname__}")
            exc = exc.__cause__ or (None if exc.__suppress_context__ else exc.__context__)
        return "\n".join(lines)

    def formatTime(self, record: logging.LogRecord, datefmt: str | None = None) -> str:  # noqa: N802 - logging API
        """ISO-8601 UTC with milliseconds (``2026-10-27T06:58:20.644Z``), the Runtime's timestamp layout."""
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created)) + f".{int(record.msecs):03d}Z"

    def format(self, record: logging.LogRecord) -> str:
        text = super().format(record)
        for secret in self._secrets:
            text = text.replace(secret, _REDACTED)
        return text


def log_config(env: Mapping[str, str], secrets: Iterable[str] = ()) -> dict[str, Any]:
    """dictConfig for uvicorn's ``log_config``: this package at INFO or the level from ``SUPERCLAW_LOG_LEVEL``,
    third-party loggers at WARNING.

    An unknown level keeps INFO, as in Runtime. Only this package's logger follows the switch: third-party
    loggers stay at WARNING so a debug run does not echo request details from the HTTP stack.
    """
    level = env.get(LOG_LEVEL_ENV, "").strip().upper()
    return {
        "version": 1,
        "disable_existing_loggers": False,
        "formatters": {"sanitized": {
            "()": SanitizedFormatter,
            "fmt": "%(asctime)s %(levelname)s %(name)s %(message)s",
            "secrets": tuple(secrets),
        }},
        "handlers": {"stderr": {
            "class": "logging.StreamHandler", "formatter": "sanitized", "stream": "ext://sys.stderr",
        }},
        "root": {"handlers": ["stderr"], "level": "WARNING"},
        "loggers": {
            LOGGER: {"level": level if level in _LEVELS else "INFO"},
            # Startup, bind and shutdown notices.
            "uvicorn.error": {"level": "INFO"},
        },
    }
