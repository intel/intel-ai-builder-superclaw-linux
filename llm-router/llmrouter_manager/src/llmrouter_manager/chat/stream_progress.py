# SPDX-License-Identifier: Apache-2.0
"""Bound a single-user Chat Completions stream by generation progress, not transport keepalives."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from typing import Any, AsyncGenerator, Callable

from ..errors import RouterError
from ..serving.log import LOGGER
from ..upstreams import openai_compatible as upstream

_log = logging.getLogger(f"{LOGGER}.chat")
_EVENT_END = re.compile(rb"\r\n\r\n|\n\n")


def _text(value: Any) -> bool:
    if isinstance(value, str):
        return bool(value.strip())
    return isinstance(value, list) and any(
        isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"].strip()
        for part in value
    )


class _Progress:
    def __init__(self) -> None:
        self.phase = "generation"
        self.argument_bytes = 0
        self.finished: set[int] = set()

    def observe(self, event: bytes) -> tuple[bool, bool]:
        data = b"\n".join(line[5:].removeprefix(b" ") for line in event.splitlines() if line.startswith(b"data:"))
        if data.strip() == b"[DONE]":
            return False, True
        try:
            payload = json.loads(data)
        except ValueError:
            return False, False
        if not isinstance(payload, dict):
            return False, False
        if payload.get("error") is not None:
            return False, True
        choices = payload.get("choices")
        if not isinstance(choices, list):
            return False, False
        progress = False
        for position, choice in enumerate(choices):
            if not isinstance(choice, dict):
                continue
            delta = choice.get("delta")
            if isinstance(delta, dict):
                if any(_text(delta.get(field)) for field in ("content", "reasoning_content", "reasoning", "refusal")):
                    progress = True
                    self.phase = "generation"
                calls = delta.get("tool_calls")
                functions = [call.get("function") for call in calls if isinstance(call, dict)] if isinstance(calls, list) else []
                functions.append(delta.get("function_call"))
                for function in functions:
                    if not isinstance(function, dict):
                        continue
                    self.phase = "tool_input"
                    arguments = function.get("arguments")
                    if isinstance(arguments, str) and arguments.strip():
                        self.argument_bytes += len(arguments.encode("utf-8"))
                        progress = True
            index = choice.get("index", position)
            if isinstance(index, int) and not isinstance(index, bool) and choice.get("finish_reason") and index not in self.finished:
                self.finished.add(index)
                progress = True
        return progress, False


async def guard_stream(chunks: AsyncGenerator[bytes, None], idle: float, on_failure: Callable[[], None],
                       request_id: str, upstream_id: str) -> AsyncGenerator[bytes, None]:
    """Keep complete events byte-identical; discard an unsent partial event on timeout and close the producer."""
    deadline = time.monotonic() + idle
    progress = _Progress()
    pending = b""
    try:
        while True:
            try:
                chunk = await asyncio.wait_for(chunks.__anext__(), max(deadline - time.monotonic(), 0))
            except StopAsyncIteration:
                if pending:
                    yield pending
                return
            except TimeoutError:
                on_failure()
                _log.warning("chat.stream_stalled usage_request_id=%s upstream_id=%s phase=%s argument_bytes=%d idle_ms=%d",
                             request_id, upstream_id, progress.phase, progress.argument_bytes, round(idle * 1000))
                yield upstream._error_event(RouterError("upstream_timeout", "The model provider timed out", 504))
                return
            scanned = len(pending)
            pending += chunk
            end = 0
            terminal = False
            for match in _EVENT_END.finditer(pending, max(scanned - 3, 0)):
                advanced, terminal = progress.observe(pending[end:match.end()])
                if advanced:
                    deadline = time.monotonic() + idle
                end = match.end()
                if terminal:
                    break
            if end:
                ready, pending = pending[:end], pending[end:]
                paused = time.monotonic()
                yield ready
                # Downstream backpressure is not an upstream generation stall.
                deadline += time.monotonic() - paused
            if terminal:
                return
    finally:
        await chunks.aclose()
