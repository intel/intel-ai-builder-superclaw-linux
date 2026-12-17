# SPDX-License-Identifier: Apache-2.0
"""Request lifecycle below the routes: stop handling at SSE event boundaries, unhandled-error containment, request
log lines and the sanitized log formatter. test_chat covers stopping waiting and streaming requests end to end."""
from __future__ import annotations

import asyncio
import io
import json
import logging
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, AsyncIterator, Iterator

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from llmrouter_manager.serving.lifecycle import ServiceMiddleware, ServiceState
from llmrouter_manager.serving.log import LOGGER, SanitizedFormatter, log_config
from llmrouter_manager.upstreams import openai_compatible as upstream

from .support import COMPLETION, LOCAL_SETTINGS, LOCAL_URL, SLOW, app, chat, configure, upstream_mock

PROMPT = "PROMPT-CONTENT-7f3a"
SECRET = "deployment-secret-value"
EVENT = b'data: {"choices":[{"index":0,"delta":{"content":"he"}}]}\n\n'


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        router.post(f"{LOCAL_URL}/chat/completions", name="local_chat").respond(json=COMPLETION)
        yield router


@pytest.fixture
def client(tmp_path: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    with app(tmp_path / "lrm", timeouts=SLOW) as c:
        configure(c, **LOCAL_SETTINGS)
        yield c


@pytest.fixture
def logs() -> Iterator[io.StringIO]:
    """The service's own log output, formatted as in deployment."""
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    handler.setFormatter(SanitizedFormatter("%(levelname)s %(name)s %(message)s", [SECRET]))
    logger = logging.getLogger(LOGGER)
    previous = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    try:
        yield out
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous)


def ask(c: TestClient, **body: Any) -> httpx.Response:
    return chat(c, messages=[{"role": "user", "content": PROMPT}], **body)


class HangingStream(httpx.AsyncByteStream):
    """Sends ``first``, then hangs until closed."""

    def __init__(self, first: bytes) -> None:
        self.first = first
        self.relayed = threading.Event()
        self.closed = threading.Event()

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self.first
        self.relayed.set()  # the consumer asked for more, so the first chunk went on
        await asyncio.sleep(3600)

    async def aclose(self) -> None:
        self.closed.set()


def test_stop_mid_event_withholds_the_partial_event_and_ends_with_an_error_event(
        client: TestClient, mock: respx.MockRouter) -> None:
    body = HangingStream(EVENT[:20])
    mock["local_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(ask, client, stream=True)
        assert body.relayed.wait(10)
        began = time.monotonic()
        client.app.state.service.request_stop()  # type: ignore[attr-defined]
        response = pending.result(10)
    assert time.monotonic() - began < 5
    # The relay forwards whole events only, so the stream is still at an event boundary.
    assert response.content.startswith(b"data: ") and response.content.endswith(b"\n\n")
    assert json.loads(response.content[len(b"data: "):])["error"]["code"] == "service_stopping"
    assert body.closed.wait(5)


async def _serve(app_: ASGIApp, stop_after_start: bool) -> tuple[list[Message], ServiceState]:
    """One request through ServiceMiddleware; optionally stop once the response has started."""
    service = ServiceState()
    service.bind(asyncio.get_running_loop())
    sent: list[Message] = []
    started = asyncio.Event()

    async def send(message: Message) -> None:
        sent.append(message)
        if message["type"] == "http.response.start":
            started.set()

    async def receive() -> Message:
        await asyncio.sleep(3600)
        return {"type": "http.disconnect"}

    call = asyncio.create_task(ServiceMiddleware(app_, service)({"type": "http", "method": "POST"}, receive, send))
    if stop_after_start:
        await asyncio.wait_for(started.wait(), 5)
        service.request_stop()
    await asyncio.wait_for(call, 5)
    return sent, service


def test_stop_before_the_first_sse_event_sends_an_error_event() -> None:
    async def headers_only(_scope: Scope, _receive: Receive, send: Send) -> None:
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/event-stream")]})
        await asyncio.sleep(3600)

    sent, _ = asyncio.run(_serve(headers_only, stop_after_start=True))
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    assert body.startswith(b"data: ") and body.endswith(b"\n\n")
    assert json.loads(body[len(b"data: "):])["error"]["code"] == "service_stopping"


def test_a_cancellation_without_stop_is_not_service_stopping() -> None:
    async def leaks_cancel(_scope: Scope, _receive: Receive, _send: Send) -> None:
        raise asyncio.CancelledError

    sent, service = asyncio.run(_serve(leaks_cancel, stop_after_start=False))
    assert not service.stopping
    assert sent[0]["status"] == 500
    assert json.loads(sent[1]["body"])["error"]["code"] == "internal_error"


def test_request_stop_rejects_at_once() -> None:
    async def main() -> None:
        service = ServiceState()
        service.bind(asyncio.get_running_loop())
        service.request_stop()
        assert service.stopping  # before the loop runs the scheduled cancellation

    asyncio.run(main())


def test_an_unhandled_exception_returns_internal_error_without_details(
        client: TestClient, logs: io.StringIO, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(body: Any, model_id: str) -> Any:
        raise KeyError(f"{PROMPT} {SECRET}")

    monkeypatch.setattr(upstream, "prepare_chat_body", broken)
    response = ask(client)
    assert response.status_code == 500
    assert response.json() == {"error": {"code": "internal_error", "message": "The router failed to handle the request"}}
    out = logs.getvalue()
    assert "builtins.KeyError" in out and "in broken" in out
    assert "outcome=internal_error" in out
    request_ids = {part for part in out.split() if part.startswith("request_id=")}
    assert len(request_ids) == 1  # the error and the request line share one ID
    assert PROMPT not in out and SECRET not in out


def test_the_request_log_line_has_routing_facts_but_no_content(client: TestClient, logs: io.StringIO) -> None:
    assert ask(client).status_code == 200
    line = next(line for line in logs.getvalue().splitlines() if "request_id=" in line)
    assert "method=POST route=/v1/chat/completions " in line
    assert " status=200 alias=local-model model=qwen outcome=completed duration_ms=" in line
    assert PROMPT not in logs.getvalue()


def test_the_formatter_drops_messages_across_the_exception_chain() -> None:
    try:
        try:
            raise ValueError(f"inner {PROMPT}")
        except ValueError as inner:
            raise RuntimeError(f"outer {SECRET}") from inner
    except RuntimeError:
        record = logging.LogRecord("x", logging.ERROR, __file__, 1, f"key {SECRET}", None, sys.exc_info())
    text = SanitizedFormatter("%(message)s", [SECRET]).format(record)
    assert "builtins.ValueError" in text and "builtins.RuntimeError" in text
    assert PROMPT not in text and SECRET not in text and "key [redacted]" in text


@pytest.mark.parametrize(("env", "level"), [({}, "INFO"), ({"SUPERCLAW_LOG_LEVEL": " debug "}, "DEBUG"),
                                            ({"SUPERCLAW_LOG_LEVEL": "verbose"}, "INFO")])
def test_the_log_level_switch_applies_to_this_package_only(env: dict[str, str], level: str) -> None:
    config = log_config(env)
    assert config["loggers"][LOGGER]["level"] == level
    assert config["root"]["level"] == "WARNING"


def test_log_lines_carry_utc_timestamps_with_milliseconds() -> None:
    record = logging.LogRecord("x", logging.INFO, __file__, 1, "m", None, None)
    record.created, record.msecs = 1798786700.644, 644
    assert SanitizedFormatter("%(asctime)s %(message)s").format(record) == "2027-01-01T06:58:20.644Z m"

