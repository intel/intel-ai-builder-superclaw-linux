# SPDX-License-Identifier: Apache-2.0
"""Inference records usage in ``usage.sqlite3`` by ``upstream_id``.

The store's own rules (schema, duplicates, damaged files, locking) are in ``test_usage_store.py``.
"""
from __future__ import annotations

import asyncio
import logging
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, AsyncIterator, Iterator

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.routing.kalm import KALM
from llmrouter_manager.storage.store import OWNER
from llmrouter_manager.storage.usage_store import USAGE_DB

from .support import (
    BOTH_SETTINGS,
    CLOUD_URL,
    COMPLETION,
    CONFIG,
    LOCAL_SETTINGS,
    LOCAL_URL,
    SLOW,
    P,
    app,
    chat,
    configure,
    error_code,
    upstream_mock,
    wait_for_kalm,
)

HEADERS = {"superclaw-session": "s1", "x-opencode-message-id": "m1"}
LOCAL_USABLE = 32768 - 8192 - 1024
EVENTS = (b'data: {"choices":[{"index":0,"delta":{"content":"he"}}]}\n\n'
          b'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n'
          b"data: [DONE]\n\n")
COLUMNS = ("userid", "call_type", "session_id", "message_id", "provider_id", "model_id", "config_revision",
           "outcome", "tokens_source", "prompt_tokens", "completion_tokens", "total_tokens", "alias",
           "routed_alias", "route_reason", "window_check")


def events(data_root: Path) -> list[dict[str, Any]]:
    conn = sqlite3.connect(data_root / USAGE_DB)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(f"SELECT {', '.join(COLUMNS)} FROM usage_events ORDER BY seq")]
    finally:
        conn.close()


@pytest.fixture
def data_root(tmp_path: Path) -> Path:
    return tmp_path / "lrm"


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        router.post(f"{LOCAL_URL}/chat/completions", name="local_chat").respond(json=COMPLETION)
        router.post(f"{CLOUD_URL}/chat/completions", name="cloud_chat").respond(json=COMPLETION)
        yield router


@pytest.fixture
def client(data_root: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    with app(data_root) as c:
        assert wait_for_kalm(c) == "available"
        yield c


def test_completed_call_records_upstream_usage_with_request_context(client: TestClient, data_root: Path) -> None:
    revision = configure(client, **BOTH_SETTINGS)["effective_revision"]
    assert chat(client, headers=HEADERS).status_code == 200
    assert chat(client, "cloud-model").status_code == 200
    local, cloud = events(data_root)
    assert {k: local[k] for k in COLUMNS if k != "window_check"} == {
        "userid": OWNER, "call_type": "chat", "session_id": "s1", "message_id": "m1", "provider_id": "local",
        "model_id": "qwen", "config_revision": revision, "outcome": "completed", "tokens_source": "upstream",
        "prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4, "alias": "local-model",
        "routed_alias": "local-model", "route_reason": "explicit"}
    assert local["window_check"] is not None
    assert (cloud["provider_id"], cloud["model_id"], cloud["session_id"]) == ("minimax", "big", None)


def test_completed_call_without_usage_is_not_recorded(client: TestClient, data_root: Path,
                                                      mock: respx.MockRouter) -> None:
    configure(client, **LOCAL_SETTINGS)
    mock["local_chat"].respond(json={k: v for k, v in COMPLETION.items() if k != "usage"})
    assert chat(client).status_code == 200
    assert events(data_root) == []


def test_stream_records_the_last_usage_it_carried(client: TestClient, data_root: Path,
                                                  mock: respx.MockRouter) -> None:
    configure(client, **LOCAL_SETTINGS)
    mock["local_chat"].respond(headers={"content-type": "text/event-stream"}, content=EVENTS)
    assert chat(client, stream=True).content == EVENTS
    [row] = events(data_root)
    assert (row["outcome"], row["tokens_source"], row["prompt_tokens"], row["completion_tokens"]) == \
        ("completed", "upstream", 3, 2)


def test_failed_call_records_the_admission_count(client: TestClient, data_root: Path,
                                                 mock: respx.MockRouter) -> None:
    configure(client, **LOCAL_SETTINGS)
    mock["local_chat"].respond(500)
    assert chat(client).status_code == 502
    [row] = events(data_root)
    assert (row["outcome"], row["tokens_source"], row["completion_tokens"]) == ("failed", "counted", None)
    assert row["prompt_tokens"] > 0


class _BrokenStream(httpx.AsyncByteStream):
    """A usage event, then the connection breaks."""

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield EVENTS.split(b"data: [DONE]")[0]
        raise httpx.ReadError("connection reset by peer")


def test_failed_stream_ignores_the_usage_it_carried(client: TestClient, data_root: Path,
                                                    mock: respx.MockRouter) -> None:
    configure(client, **LOCAL_SETTINGS)
    mock["local_chat"].side_effect = lambda _request: httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=_BrokenStream())
    response = chat(client, stream=True)
    assert response.status_code == 200 and b'"error"' in response.content
    [row] = events(data_root)
    assert (row["outcome"], row["tokens_source"], row["completion_tokens"]) == ("failed", "counted", None)
    assert row["prompt_tokens"] == int(response.headers["x-lrm-prompt-tokens"]) != 3


def test_compaction_signal_records_not_sent_without_tokens(client: TestClient, data_root: Path,
                                                           mock: respx.MockRouter) -> None:
    configure(client, **LOCAL_SETTINGS)
    response = chat(client, headers={**HEADERS, "x-opencode-next-request-estimate": str(LOCAL_USABLE + 1)})
    assert (response.status_code, error_code(response)) == (400, "context_length_exceeded")
    assert not mock["local_chat"].called
    [row] = events(data_root)
    assert (row["outcome"], row["tokens_source"], row["prompt_tokens"], row["window_check"]) == \
        ("not_sent", None, None, "compact")


def test_scored_auto_records_kalm_apart_from_chat(client: TestClient, data_root: Path) -> None:
    configure(client, **BOTH_SETTINGS, routing_balance=0.5)
    assert chat(client, "auto", headers=HEADERS).status_code == 200
    embedding, call = events(data_root)
    assert (embedding["call_type"], embedding["provider_id"], embedding["model_id"], embedding["prompt_tokens"],
            embedding["session_id"], embedding["alias"]) == ("embedding", "local", KALM.model_id, 1, "s1", None)
    assert (call["call_type"], call["alias"], call["routed_alias"], call["route_reason"]) == \
        ("chat", "auto", "cloud-model", "scored")


def test_kalm_without_usage_is_not_recorded(client: TestClient, data_root: Path, mock: respx.MockRouter) -> None:
    configure(client, **BOTH_SETTINGS, routing_balance=0.5)
    mock["kalm"].respond(json={"object": "list", "data": [
        {"object": "embedding", "index": 0, "embedding": [0.1] * 896}]})
    assert chat(client, "auto").status_code == 200
    assert [r["call_type"] for r in events(data_root)] == ["chat"]


def test_local_and_cloud_at_one_address_are_told_apart(data_root: Path) -> None:
    config = {**CONFIG, "cloud_providers": [{**CONFIG["cloud_providers"][0], "base_url": LOCAL_URL}]}
    with upstream_mock() as mock:
        mock.post(f"{LOCAL_URL}/chat/completions").respond(json=COMPLETION)
        with app(data_root, config) as c:
            wait_for_kalm(c)
            configure(c, **BOTH_SETTINGS)
            assert chat(c).status_code == 200 and chat(c, "cloud-model").status_code == 200
    assert [r["provider_id"] for r in events(data_root)] == ["local", "minimax"]


def test_stop_settles_a_cancelled_call_before_the_ledger_closes(data_root: Path, mock: respx.MockRouter) -> None:
    reached = threading.Event()

    async def hang(_request: httpx.Request) -> httpx.Response:
        reached.set()
        await asyncio.sleep(3600)
        raise AssertionError("unreachable")

    mock["local_chat"].side_effect = hang
    with app(data_root, timeouts=SLOW) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(chat, c)
            assert reached.wait(10)
            c.app.state.service.request_stop()  # type: ignore[attr-defined]
            assert pending.result(10).status_code == 503
        usage_store = c.app.state.usage_store  # type: ignore[attr-defined]
    [row] = events(data_root)
    assert (row["outcome"], row["tokens_source"]) == ("cancelled", "counted")
    assert not usage_store.enabled  # closed with the app: a late settle is rejected


@pytest.mark.parametrize("damage", ["garbage", "version"])
def test_unusable_ledger_disables_recording_but_not_the_service(data_root: Path, mock: respx.MockRouter,
                                                                damage: str,
                                                                caplog: pytest.LogCaptureFixture) -> None:
    ledger_file = data_root / USAGE_DB
    if damage == "garbage":
        data_root.mkdir(parents=True)
        ledger_file.write_bytes(b"not a database" * 100)
    else:
        with app(data_root):
            pass
        conn = sqlite3.connect(ledger_file)
        conn.execute("PRAGMA user_version=99")
        conn.close()
    before = ledger_file.read_bytes()
    with caplog.at_level(logging.WARNING), app(data_root) as c:
        assert c.get(f"{P}/health").status_code == 200
        configure(c, **LOCAL_SETTINGS)
        assert chat(c).status_code == 200
    assert "usage_ledger.disabled" in caplog.text
    assert ledger_file.read_bytes() == before


def test_locked_ledger_does_not_fail_the_call(client: TestClient, data_root: Path,
                                              caplog: pytest.LogCaptureFixture) -> None:
    configure(client, **LOCAL_SETTINGS)
    other = sqlite3.connect(data_root / USAGE_DB, isolation_level=None)
    other.execute("BEGIN EXCLUSIVE")
    try:
        began = time.monotonic()
        with caplog.at_level(logging.WARNING):
            assert chat(client).status_code == 200
        assert time.monotonic() - began < 5
    finally:
        other.execute("ROLLBACK")
        other.close()
    assert "usage.record_failed" in caplog.text
    assert events(data_root) == []
    assert chat(client).status_code == 200 and len(events(data_root)) == 1


def test_count_beyond_sqlite_integer_does_not_fail_the_call(client: TestClient, data_root: Path,
                                                            mock: respx.MockRouter,
                                                            caplog: pytest.LogCaptureFixture) -> None:
    configure(client, **LOCAL_SETTINGS)
    oversized = {**COMPLETION, "usage": {**COMPLETION["usage"], "prompt_tokens": 10**20}}
    mock["local_chat"].respond(json=oversized)
    with caplog.at_level(logging.WARNING):
        response = chat(client)
    assert (response.status_code, response.json()) == (200, oversized)
    assert "usage.record_failed" in caplog.text and "OverflowError" in caplog.text
    assert events(data_root) == []
    mock["local_chat"].respond(json=COMPLETION)
    assert chat(client).status_code == 200 and len(events(data_root)) == 1


@pytest.mark.parametrize(("method", "path"), [
    ("GET", f"{P}/usage"), ("GET", f"{P}/usage/summary"), ("POST", f"{P}/usage/query"),
    ("GET", f"{P}/users/{OWNER}/usage"), ("POST", f"{P}/users/{OWNER}/usage/query"),
])
def test_usage_is_not_queryable(client: TestClient, method: str, path: str) -> None:
    assert client.request(method, path).status_code in (404, 405)
