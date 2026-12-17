# SPDX-License-Identifier: Apache-2.0
"""Semantic stream deadlines through the single-user relay's byte-stream boundary."""
from __future__ import annotations

import asyncio
import json
import time
from typing import AsyncGenerator

import pytest

from llmrouter_manager.chat.stream_progress import guard_stream


def event(payload: object, ending: bytes = b"\n\n") -> bytes:
    return b"data: " + json.dumps(payload, ensure_ascii=False).encode() + ending


def delta(value: dict) -> bytes:
    return event({"choices": [{"index": 0, "delta": value, "finish_reason": None}]})


HEADER = delta({"tool_calls": [{"index": 0, "id": "call", "function": {"name": "write", "arguments": ""}}]})
DONE = b"data: [DONE]\n\n"


@pytest.mark.parametrize("heartbeat", [
    b": keepalive\n\n",
    delta({}),
    delta({"role": "assistant"}),
    delta({"content": ""}),
    delta({"content": "   "}),
    HEADER,
    event({"choices": [], "usage": {"completion_tokens": 1}}),
])
async def test_transport_keepalives_do_not_extend_generation_deadline(heartbeat: bytes, caplog) -> None:
    closed = False
    failures = []

    async def source() -> AsyncGenerator[bytes, None]:
        nonlocal closed
        try:
            yield HEADER
            while True:
                await asyncio.sleep(0.005)
                yield heartbeat
        finally:
            closed = True

    start = time.monotonic()
    chunks = [chunk async for chunk in guard_stream(source(), 0.06, lambda: failures.append(True), "request-1", "local")]
    elapsed = time.monotonic() - start
    assert 0.04 <= elapsed < 0.5
    errors = [json.loads(line[5:]) for chunk in chunks for line in chunk.splitlines()
              if line.startswith(b"data:") and b'"error"' in line]
    assert errors == [{"error": {"code": "upstream_timeout", "message": "The model provider timed out"}}]
    assert failures == [True] and closed
    assert "chat.stream_stalled usage_request_id=request-1 upstream_id=local phase=tool_input" in caplog.text


@pytest.mark.parametrize("fragment", [
    {"content": "next word"},
    {"content": [{"type": "text", "text": "next word"}]},
    {"reasoning_content": "next reasoning"},
    {"reasoning": "next reasoning"},
    {"refusal": "I cannot do that."},
    {"tool_calls": [{"index": 1, "function": {"arguments": ' "next":1'}}]},
    {"function_call": {"arguments": ' "next":1'}},
])
async def test_slow_growing_generation_has_no_total_response_deadline(fragment: dict) -> None:
    expected = HEADER + delta(fragment) * 6 + DONE
    closed = False
    failures = []

    async def source() -> AsyncGenerator[bytes, None]:
        nonlocal closed
        try:
            yield HEADER
            for _ in range(6):
                await asyncio.sleep(0.02)
                yield delta(fragment)
            yield DONE
            raise AssertionError("A terminal marker must close the producer before another read")
        finally:
            closed = True

    start = time.monotonic()
    actual = b"".join([chunk async for chunk in guard_stream(source(), 0.08, lambda: failures.append(True), "r", "cloud")])
    assert actual == expected
    assert time.monotonic() - start > 0.08
    assert failures == [] and closed


async def test_fragmented_utf8_and_multiple_sse_events_are_byte_identical() -> None:
    data = b": start\r\n\r\n" + delta({"content": "中文"}) + event(
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}, b"\r\n\r\n") + DONE

    async def source() -> AsyncGenerator[bytes, None]:
        for i in range(0, len(data), 7):
            yield data[i:i+7]
            await asyncio.sleep(0)

    actual = b"".join([chunk async for chunk in guard_stream(source(), 1, lambda: pytest.fail("unexpected timeout"), "r", "local")])
    assert actual == data


async def test_partial_event_is_not_appended_to_the_terminal_error(caplog) -> None:
    closed = False
    failures = []
    sensitive = b'data: {"choices":[{"delta":{"content":"private-user-content'

    async def source() -> AsyncGenerator[bytes, None]:
        nonlocal closed
        try:
            yield HEADER + sensitive
            while True:
                await asyncio.sleep(0.005)
                yield b" "
        finally:
            closed = True

    actual = b"".join([chunk async for chunk in guard_stream(source(), 0.06, lambda: failures.append(True), "safe-id", "local")])
    assert actual.startswith(HEADER)
    remaining = actual[len(HEADER):]
    assert json.loads(remaining.removeprefix(b"data: ").strip())["error"]["code"] == "upstream_timeout"
    assert b"private-user-content" not in remaining
    assert "private-user-content" not in caplog.text
    assert failures == [True] and closed


async def test_empty_argument_tools_and_finish_usage_trailer_are_not_rejected() -> None:
    finish = event({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]})
    usage = event({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 2}})
    empty = delta({"tool_calls": [{"index": 0, "function": {"arguments": "{}"}}]})

    async def source() -> AsyncGenerator[bytes, None]:
        for chunk in (HEADER, empty, finish, usage, DONE):
            await asyncio.sleep(0.005)
            yield chunk

    actual = b"".join([chunk async for chunk in guard_stream(source(), 0.2, lambda: pytest.fail("unexpected timeout"), "r", "local")])
    assert actual == HEADER + empty + finish + usage + DONE


async def test_repeated_finish_and_accounting_do_not_keep_an_unclosed_stream_alive() -> None:
    finish = event({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})

    async def source() -> AsyncGenerator[bytes, None]:
        while True:
            yield finish
            await asyncio.sleep(0.005)

    failures = []
    chunks = [chunk async for chunk in guard_stream(source(), 0.06, lambda: failures.append(True), "r", "local")]
    assert b"upstream_timeout" in chunks[-1]
    assert failures == [True]


async def test_consumer_backpressure_is_not_classified_as_an_upstream_stall() -> None:
    async def source() -> AsyncGenerator[bytes, None]:
        yield delta({"content": "first"})
        await asyncio.sleep(0.01)
        yield delta({"content": "second"})
        yield DONE

    stream = guard_stream(source(), 0.06, lambda: pytest.fail("unexpected timeout"), "r", "local")
    assert await anext(stream) == delta({"content": "first"})
    await asyncio.sleep(0.1)
    assert b"".join([chunk async for chunk in stream]) == delta({"content": "second"}) + DONE


async def test_consumer_cancellation_closes_source_without_marking_provider_failed() -> None:
    closed = False
    failures = []

    async def source() -> AsyncGenerator[bytes, None]:
        nonlocal closed
        try:
            yield delta({"content": "first"})
            await asyncio.sleep(10)
        finally:
            closed = True

    stream = guard_stream(source(), 0.1, lambda: failures.append(True), "r", "local")
    await anext(stream)
    await stream.aclose()
    assert closed and failures == []


async def test_existing_error_and_done_stop_without_consuming_following_content() -> None:
    for ending in (DONE, event({"error": {"code": "upstream_rejected", "message": "Rejected"}})):
        closed = False
        failures = []

        async def source() -> AsyncGenerator[bytes, None]:
            nonlocal closed
            try:
                yield delta({"content": "first"}) + ending + delta({"content": "must not leak"})
                raise AssertionError("Read past terminal event")
            finally:
                closed = True

        actual = b"".join([chunk async for chunk in guard_stream(source(), 1, lambda: failures.append(True), "r", "local")])
        assert actual == delta({"content": "first"}) + ending
        assert closed and failures == []


async def test_last_event_without_blank_line_is_preserved_at_eof() -> None:
    last = event({"choices": [{"delta": {"content": "last"}, "finish_reason": "stop"}]}, b"")

    async def source() -> AsyncGenerator[bytes, None]:
        yield last[:10]
        yield last[10:]

    actual = b"".join([chunk async for chunk in guard_stream(source(), 1, lambda: pytest.fail("unexpected timeout"), "r", "local")])
    assert actual == last
