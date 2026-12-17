# SPDX-License-Identifier: Apache-2.0
"""Reads the provider's usage out of a relayed chat SSE stream without altering it, and settles the call once
when the stream completes, fails or is abandoned."""
from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncGenerator, Callable

from starlette.concurrency import run_in_threadpool

from ..storage.ledger import Outcome

# (outcome, the last usage object the stream carried or None)
Settle = Callable[[Outcome, Any], None]


def _event_usage(event: bytes) -> Any:
    usage = None
    for line in event.split(b"\n"):
        if not line.startswith(b"data:"):
            continue
        try:
            chunk = json.loads(line[5:].strip())
        except ValueError:
            continue
        if isinstance(chunk, dict) and chunk.get("usage") is not None:
            usage = chunk["usage"]
    return usage


class StreamUsage:
    def __init__(self, settle: Settle) -> None:
        self._settle = settle
        self._failed = False
        self._pending = b""
        self._usage: Any = None

    def failed(self) -> None:
        """The relay hit a mid-stream failure; its end then settles as failed."""
        self._failed = True

    def _scan(self, chunk: bytes) -> None:
        self._pending = (self._pending + chunk).replace(b"\r\n", b"\n")
        *events, self._pending = self._pending.split(b"\n\n")
        for event in events:
            usage = _event_usage(event)
            if usage is not None:
                self._usage = usage

    def _final(self) -> Any:
        # A last event need not be followed by a blank line.
        usage = _event_usage(self._pending)
        return usage if usage is not None else self._usage

    async def relay(self, chunks: AsyncGenerator[bytes, None]) -> AsyncGenerator[bytes, None]:
        try:
            async for chunk in chunks:
                self._scan(chunk)
                yield chunk
        except (asyncio.CancelledError, GeneratorExit):
            # The client left or the router is stopping: settle synchronously, as awaiting may not run.
            self._settle("cancelled", self._final())
            raise
        except Exception:
            self._settle("failed", self._final())
            raise
        else:
            await run_in_threadpool(self._settle, "failed" if self._failed else "completed", self._final())
        finally:
            await chunks.aclose()
