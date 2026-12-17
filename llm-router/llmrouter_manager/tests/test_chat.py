# SPDX-License-Identifier: Apache-2.0
"""Data plane: aliases, SSE, auto with KaLM, context policy and stop."""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from typing import Any, AsyncIterator, Iterator

import httpx
import pytest
import respx
from contracts.lrm_correlation_headers import LrmCorrelationHeaders
from contracts.lrm_routing_headers import LrmRoutingHeaders
from fastapi.testclient import TestClient

from llmrouter_manager.app import build_instance_app
from llmrouter_manager.chat import tokens
from llmrouter_manager.chat.prompt import cap_output_tokens, count_prompt
from llmrouter_manager.chat.tokens import request_token_len
from llmrouter_manager.errors import RouterError
from llmrouter_manager.routing.kalm import KALM
from llmrouter_manager.routing.scorer import LocalMapping, ScorerLoader, ScorerUnavailable
from llmrouter_manager.upstreams.local_slots import LocalSlots

from .support import (
    BOTH_SETTINGS,
    CLOUD_URL,
    COMPLETION,
    CONFIG,
    LOCAL_SETTINGS,
    LOCAL_URL,
    SLOW,
    FakeScorer,
    P,
    app,
    chat,
    configure,
    embedding_body,
    error_code,
    registry,
    sent,
    upstream_mock,
    wait_for_kalm,
)

LOCAL_USABLE = 32768 - 8192 - 1024
CLOUD_USABLE = 524288 - 8192 - 1024
SESSION = {"superclaw-session": "s1"}
EVENTS = (b'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t1","function":'
          b'{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n'
          b'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":1}"}}]}}]}\n\n'
          b'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n'
          b"data: [DONE]\n\n")
EVENT = b'data: {"choices":[{"index":0,"delta":{"content":"he"}}]}\n\n'


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        router.post(f"{LOCAL_URL}/chat/completions", name="local_chat").respond(json=COMPLETION)
        router.post(f"{CLOUD_URL}/chat/completions", name="cloud_chat").respond(json=COMPLETION)
        yield router


@pytest.fixture
def scorer() -> FakeScorer:
    return FakeScorer()


@pytest.fixture
def client(tmp_path: Path, mock: respx.MockRouter, scorer: FakeScorer) -> Iterator[TestClient]:
    with app(tmp_path / "lrm", scorer=scorer) as c:
        assert wait_for_kalm(c) == "available"
        configure(c, **BOTH_SETTINGS)
        yield c


def _estimate(tokens: int) -> dict[str, str]:
    return {**SESSION, "x-opencode-next-request-estimate": str(tokens)}


def _opencode_estimate(messages: list[dict[str, Any]]) -> dict[str, str]:
    # OpenCode estimates the serialized messages as text, inline base64 included.
    return _estimate(len(json.dumps(messages)) // 4)


# Explicit aliases and SSE

def test_explicit_aliases_reach_their_upstream_with_the_physical_model(client: TestClient,
                                                                       mock: respx.MockRouter) -> None:
    local = chat(client, "local-model", user="dropped", temperature=0.2)
    assert local.status_code == 200 and local.json() == COMPLETION
    assert sent(mock["local_chat"]) == [{"model": "qwen", "messages": [{"role": "user", "content": "hi"}],
                                        "temperature": 0.2,
                                        "max_tokens": 32768 - 1024 - int(local.headers["x-lrm-prompt-tokens"])}]
    assert local.headers["x-lrm-physical-model"] == "qwen"
    assert local.headers["x-lrm-routed-alias"] == "local-model"
    assert local.headers["x-lrm-context-window"] == str(LOCAL_USABLE)
    assert local.headers["x-lrm-config-revision"] == "1"
    assert int(local.headers["x-lrm-prompt-tokens"]) > 0
    LrmRoutingHeaders.model_validate(dict(local.headers))
    cloud = chat(client, "cloud-model")
    assert cloud.status_code == 200 and sent(mock["cloud_chat"])[0]["model"] == "big"
    assert cloud.headers["x-lrm-context-window"] == str(CLOUD_USABLE)
    assert mock["local_chat"].call_count == 1


def test_context_window_header_matches_model_info(client: TestClient, mock: respx.MockRouter) -> None:
    configure(client, routing_balance=1)
    windows = {a["alias"]: a["window"]["usable"] for a in client.get(f"{P}/model-info").json()["aliases"]}
    for alias, usable in windows.items():
        assert chat(client, alias).headers["x-lrm-context-window"] == str(usable)


@pytest.mark.parametrize(("context", "prompt", "requested", "expected"), [
    (65536, 20900, 32768, 32768),
    (65536, 50000, 32768, 14512),
    (65536, 56320, 32768, 8192),
    (16384, 7168, 32768, 8192),
    (65536, 50000, 2000, 2000),
    (196608, 20900, 65536, 32768),
    (65536, 64510, 32768, 2),
    (65536, 64412, 32768, 100),
])
@pytest.mark.parametrize("field", ["max_tokens", "max_completion_tokens"])
def test_generation_cap_uses_headroom_without_raising_a_smaller_request(
        context: int, prompt: int, requested: int, expected: int, field: str) -> None:
    body = {field: requested}
    cap_output_tokens(body, context, prompt)
    assert body == {field: expected}


@pytest.mark.parametrize("value", [None, True, 0, -1, 1.5, "32768"])
def test_invalid_generation_limit_is_rejected(value: Any) -> None:
    with pytest.raises(RouterError, match="positive integer"):
        cap_output_tokens({"max_tokens": value}, 65536, 500)


def test_conflicting_generation_limits_are_rejected() -> None:
    with pytest.raises(RouterError, match="only one"):
        cap_output_tokens({"max_tokens": 8192, "max_completion_tokens": 32768}, 65536, 500)


@pytest.mark.parametrize(("alias", "balance", "route"), [
    ("local-model", 1, "local"), ("cloud-model", 0, "cloud"),
    ("auto", 0, "local"), ("auto", 1, "cloud"),
])
@pytest.mark.parametrize("stream", [False, True])
def test_generation_cap_follows_final_route_and_streaming(
        client: TestClient, mock: respx.MockRouter, alias: str, balance: int, route: str, stream: bool) -> None:
    configure(client, routing_balance=balance)
    if stream:
        mock[f"{route}_chat"].return_value = httpx.Response(200, content=EVENTS)
    response = chat(client, alias, max_tokens=32768, stream=stream,
                    headers={"x-opencode-next-request-estimate": "20000"})
    assert response.status_code == 200
    assert sent(mock[f"{route}_chat"])[0]["max_tokens"] == (11744 if route == "local" else 32768)
    assert response.headers["x-lrm-routed-alias"] == f"{route}-model"
    windows = {a["alias"]: a["window"] for a in client.get(f"{P}/model-info").json()["aliases"]}
    assert windows["auto"]["context"] == 32768
    assert {alias: w["max_output"] for alias, w in windows.items()} == {
        "local-model": 31744, "cloud-model": 32768, "auto": 31744}
    assert windows["local-model"]["output_reserve"] == windows["cloud-model"]["output_reserve"] == 8192


def test_missing_generation_limit_defaults_to_32k_on_cloud(client: TestClient, mock: respx.MockRouter) -> None:
    assert chat(client, "cloud-model").status_code == 200
    assert sent(mock["cloud_chat"])[0]["max_tokens"] == 32768


def test_invalid_generation_limit_surfaces_as_a_request_error_without_upstream_chat(
        client: TestClient, mock: respx.MockRouter) -> None:
    response = chat(client, max_tokens=False)
    assert (response.status_code, error_code(response)) == (400, "invalid_request")
    assert not mock["local_chat"].called


@pytest.mark.parametrize("alias", ["local-model", "cloud-model", "auto"])
@pytest.mark.parametrize("limit", [
    {"max_tokens": False}, {"max_completion_tokens": None},
    {"max_tokens": 8192, "max_completion_tokens": 32768},
])
def test_invalid_limit_precedes_routing_and_does_not_spend_compactions(
        client: TestClient, mock: respx.MockRouter, alias: str, limit: dict[str, Any]) -> None:
    configure(client, routing_balance=0.5)
    embeddings = mock["kalm"].call_count
    headers = _estimate(600000)
    for _ in range(3):
        response = chat(client, alias, headers=headers, **limit)
        assert (response.status_code, error_code(response)) == (400, "invalid_request")
    assert mock["kalm"].call_count == embeddings
    assert not mock["local_chat"].called and not mock["cloud_chat"].called
    for _ in range(2):
        response = chat(client, alias, headers=headers, max_tokens=8192)
        assert (response.status_code, error_code(response)) == (400, "context_length_exceeded")
    assert not mock["local_chat"].called and not mock["cloud_chat"].called
    response = chat(client, alias, headers=headers, max_tokens=8192)
    assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")
    assert not mock["local_chat"].called and not mock["cloud_chat"].called


def test_invalid_limit_precedes_missing_model_settings(tmp_path: Path, mock: respx.MockRouter) -> None:
    with app(tmp_path / "lrm") as c:
        response = chat(c, max_tokens=0)
        assert (response.status_code, error_code(response)) == (400, "invalid_request")


@pytest.mark.parametrize(("family", "text", "expected"), [
    ("mock-bytes", "a" * 45000, 45004), ("cl100k_base", "\u6c49" * 20000, 40004),
])
@pytest.mark.parametrize("alias", ["local-model", "cloud-model", "auto"])
@pytest.mark.parametrize("stream", [False, True])
def test_generation_headroom_uses_the_physical_tokenizer(
        tmp_path: Path, mock: respx.MockRouter, family: str, text: str, expected: int,
        alias: str, stream: bool) -> None:
    config = deepcopy(CONFIG)
    for model in (config["local"]["models"]["qwen"],
                  config["cloud_providers"][0]["models"]["big"]):
        model.update(context=65536, tokenizer=family)
    route = "local" if alias == "local-model" else "cloud"
    if stream:
        mock[f"{route}_chat"].return_value = httpx.Response(200, content=EVENTS)
    with app(tmp_path / "lrm", config=config) as c:
        assert wait_for_kalm(c) == "available"
        configure(c, **BOTH_SETTINGS, routing_balance=1)
        response = chat(c, alias, messages=[{"role": "user", "content": text}],
                        max_completion_tokens=32768, stream=stream)
        assert response.status_code == 200
        assert int(response.headers["x-lrm-prompt-tokens"]) == expected
        forwarded = sent(mock[f"{route}_chat"])[0]
        assert forwarded["max_completion_tokens"] == 65536 - 1024 - expected
        assert "max_tokens" not in forwarded


def test_auto_escalation_recounts_with_the_cloud_tokenizer(tmp_path: Path, mock: respx.MockRouter) -> None:
    config = deepcopy(CONFIG)
    config["cloud_providers"][0]["models"]["big"].update(context=65536, tokenizer="mock-bytes")
    with app(tmp_path / "lrm", config=config) as c:
        assert wait_for_kalm(c) == "available"
        configure(c, **BOTH_SETTINGS, routing_balance=0)
        assert chat(c, "auto", headers=SESSION).status_code == 200
        response = chat(c, "auto", messages=[{"role": "user", "content": "a" * 45000}],
                        headers=_estimate(30000), max_tokens=32768)
        assert response.status_code == 200
        assert response.headers["x-lrm-routed-alias"] == "cloud-model"
        assert int(response.headers["x-lrm-prompt-tokens"]) == 45004
        assert sent(mock["cloud_chat"])[0]["max_tokens"] == 19508


def test_unknown_tokenizer_keeps_existing_counting_and_plausible_estimates() -> None:
    body = {"messages": [{"role": "user", "content": "\u6c49" * 100}]}
    baseline = count_prompt(body, None, 65536)
    assert count_prompt(body, None, 65536, "org/model") == baseline
    assert count_prompt(body, 2000, 65536, "mock-bytes") == 2000
    assert count_prompt(body, 1, 65536, "mock-bytes") == request_token_len(body, "mock-bytes")


def test_sse_is_relayed_unchanged_with_usage_requested(client: TestClient, mock: respx.MockRouter) -> None:
    mock["local_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"},
                                                    content=EVENTS)
    response = chat(client, stream=True)
    assert response.status_code == 200 and response.content == EVENTS
    assert response.headers["content-type"].startswith("text/event-stream")
    assert sent(mock["local_chat"])[0]["stream_options"] == {"include_usage": True}


@pytest.mark.parametrize(("alias", "route"), [("local-model", "local_chat"), ("cloud-model", "cloud_chat")])
def test_nonprogressing_tool_stream_times_out_once_and_a_followup_recovers(
        client: TestClient, mock: respx.MockRouter, alias: str, route: str, caplog: pytest.LogCaptureFixture) -> None:
    class KeepAlive(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield (b'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"pending",'
                   b'"function":{"name":"write","arguments":""}}]},"finish_reason":null}]}\n\n')
            deadline = time.monotonic() + 1
            while time.monotonic() < deadline:
                await asyncio.sleep(0.02)
                yield b": heartbeat\n\n"
            yield b"data: [DONE]\n\n"

        async def aclose(self) -> None:
            self.closed = True

    stream = KeepAlive()
    before = mock[route].call_count
    mock[route].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)
    started = time.monotonic()
    response = chat(client, alias, stream=True)
    elapsed = time.monotonic() - started
    assert response.status_code == 200
    assert response.content.count(b'"code": "upstream_timeout"') == 1
    assert b'"arguments":""' in response.content
    assert 0.3 <= elapsed < 3
    assert stream.closed and mock[route].call_count == before + 1
    [stalled] = _events(caplog, "chat.stream_stalled")
    assert "phase=tool_input argument_bytes=0 idle_ms=500" in stalled
    assert any("code=stream_failed" in line for line in _events(caplog, "chat.upstream_failed"))
    mock[route].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"}, content=EVENTS)
    assert chat(client, alias, stream=True).content == EVENTS
    assert mock[route].call_count == before + 2


def test_local_nonstream_tool_args_are_repaired_without_retry(client: TestClient,
                                                               mock: respx.MockRouter) -> None:
    tools = [{"type": "function", "function": {"name": "read", "parameters": {
        "type": "object", "properties": {"limit": {"type": "integer"}}, "required": ["limit"],
    }}}]
    messages = [{"role": "system", "content": "Keep the original instructions"},
                {"role": "user", "content": "Read a file"}]
    malformed = {"choices": [{"index": 0, "message": {"role": "assistant", "content": None, "tool_calls": [
        {"id": "call1", "type": "function", "function": {"name": "read", "arguments": '{"limit":"2",}'}}
    ]}, "finish_reason": "tool_calls"}], "usage": COMPLETION["usage"]}
    mock["local_chat"].return_value = httpx.Response(200, json=malformed)

    response = chat(client, messages=messages, tools=tools)

    assert response.status_code == 200
    call = response.json()["choices"][0]["message"]["tool_calls"][0]
    assert json.loads(call["function"]["arguments"]) == {"limit": 2}
    assert len(sent(mock["local_chat"])) == 1
    assert sent(mock["local_chat"])[0]["messages"] == messages
    configure(client, routing_balance=0)
    auto = chat(client, "auto", messages=messages, tools=tools)
    assert auto.status_code == 200
    assert json.loads(auto.json()["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"]) == {"limit": 2}
    assert len(sent(mock["local_chat"])) == 2  # one request per completion, including auto-local


def test_cloud_and_streamed_tool_calls_remain_unchanged(client: TestClient, mock: respx.MockRouter) -> None:
    tools = [{"type": "function", "function": {"name": "read", "parameters": {
        "type": "object", "properties": {"limit": {"type": "integer"}},
    }}}]
    malformed = {"choices": [{"message": {"role": "assistant", "tool_calls": [
        {"id": "call1", "type": "function", "function": {"name": "read", "arguments": '{"limit":"2",}'}}
    ]}}]}
    mock["cloud_chat"].return_value = httpx.Response(200, json=malformed)
    assert chat(client, "cloud-model", tools=tools).json() == malformed
    streamed = b'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{bad"}}]}}]}\n\n'
    mock["local_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"},
                                                    content=streamed)
    assert chat(client, tools=tools, stream=True).content == streamed


def test_unknown_tool_call_is_not_invented_or_retried(client: TestClient, mock: respx.MockRouter) -> None:
    tools = [{"type": "function", "function": {"name": "read", "parameters": {
        "type": "object", "properties": {"limit": {"type": "integer"}},
    }}}]
    unknown = {"choices": [{"message": {"role": "assistant", "tool_calls": [
        {"id": "call1", "type": "function", "function": {"name": "unknown", "arguments": '{"limit":"2",}'}}
    ]}}]}
    mock["local_chat"].return_value = httpx.Response(200, json=unknown)
    response = chat(client, tools=tools)
    assert response.json() == unknown
    assert len(sent(mock["local_chat"])) == 1


def test_truncated_tool_call_is_not_completed_by_guessing_json(client: TestClient, mock: respx.MockRouter) -> None:
    tools = [{"type": "function", "function": {"name": "write", "parameters": {
        "type": "object", "properties": {"content": {"type": "string"}},
    }}}]
    truncated = {"choices": [{"message": {"role": "assistant", "tool_calls": [
        {"id": "call1", "type": "function", "function": {"name": "write", "arguments": '{"content":"partial"'}}
    ]}, "finish_reason": "length"}]}
    mock["local_chat"].return_value = httpx.Response(200, json=truncated)
    response = chat(client, tools=tools)
    assert response.content == mock["local_chat"].return_value.content
    assert len(sent(mock["local_chat"])) == 1


@pytest.mark.parametrize(("alias", "route"), [("local-model", "local_chat"), ("cloud-model", "cloud_chat")])
def test_local_refs_in_tool_schemas_are_inlined_before_forwarding(client: TestClient, mock: respx.MockRouter,
                                                                   alias: str, route: str) -> None:
    search = {"type": "object", "properties": {
        "scopes": {"type": "array", "items": {"type": "string"}},
        "filters": {"anyOf": [{"$ref": "#/$defs/Filters"}, {"type": "null"}], "default": None},
        "marker": {"const": {"$ref": "#/$defs/Range"}},
    }, "$defs": {"Filters": {"type": "object", "description": "Filters", "properties": {
        "member_ids": {"type": "array", "items": {"type": "string"}},
        "range": {"$ref": "#/$defs/Range", "description": "Date range"},
    }}, "Range": {"type": "object", "description": "Range", "properties": {"from": {"type": "string"}}}}}
    tree = {"type": "object", "properties": {"root": {"$ref": "#/$defs/Node"}}, "$defs": {"Node": {
        "type": "object", "properties": {"children": {"type": "array", "items": {"$ref": "#/$defs/Node"}}}}}}
    remote = {"type": "object", "properties": {"x": {"$ref": "https://example.com/schema.json"}}}
    doubling = {"type": "object", "properties": {"x": {"$ref": "#/$defs/D8"}}, "$defs": {"D0": {"type": "string"}, **{
        f"D{n}": {"type": "object", "properties": {"a": {"$ref": f"#/$defs/D{n - 1}"}, "b": {"$ref": f"#/$defs/D{n - 1}"}}}
        for n in range(1, 9)}}}
    required = {"type": "object", "properties": {"x": {"$ref": "#/$defs/A", "required": ["b"]}}, "$defs": {
        "A": {"type": "object", "required": ["a"], "properties": {"a": {"type": "string"}, "b": {"type": "string"}}}}}
    repeated = {"type": "object", "properties": {f"p{n}": {"$ref": "#/$defs/Long"} for n in range(12)},
                "$defs": {"Long": {"type": "string", "description": "d" * 800}}}
    plain = {"type": "object", "properties": {"limit": {"type": "integer"}}}
    tools = [{"type": "function", "function": {"name": name, "parameters": parameters}}
             for name, parameters in (("search", search), ("tree", tree), ("remote", remote), ("doubling", doubling),
                                      ("required", required), ("repeated", repeated), ("read", plain))]

    assert chat(client, alias, tools=deepcopy(tools)).status_code == 200

    forwarded = sent(mock[route])[-1]["tools"]
    assert forwarded[0]["function"]["parameters"] == {"type": "object", "properties": {
        "scopes": {"type": "array", "items": {"type": "string"}},
        "filters": {"anyOf": [{"type": "object", "description": "Filters", "properties": {
            "member_ids": {"type": "array", "items": {"type": "string"}},
            "range": {"type": "object", "description": "Date range", "properties": {"from": {"type": "string"}}},
        }}, {"type": "null"}], "default": None},
        "marker": {"const": {"$ref": "#/$defs/Range"}},
    }}
    assert forwarded[1:] == tools[1:]


@pytest.mark.parametrize("alias", ["local-model", "auto"])
def test_local_route_forwards_system_messages_unchanged(tmp_path: Path, mock: respx.MockRouter, alias: str) -> None:
    config = deepcopy(CONFIG)
    config["local"]["models"]["qwen3.5-4b-awq"] = config["local"]["models"].pop("qwen")
    messages = [{"role": "system", "content": "Agent prompt"}, {"role": "user", "content": "Task"},
                {"role": "system", "content": "Late note"}]
    with app(tmp_path / "lrm", config=config) as c:
        assert wait_for_kalm(c) == "available"
        configure(c, local={"model_id": "qwen3.5-4b-awq"}, cloud=BOTH_SETTINGS["cloud"], routing_balance=0)
        assert chat(c, alias, messages=messages).status_code == 200
        assert sent(mock["local_chat"])[0]["messages"] == messages


@pytest.mark.parametrize(("body", "headers"), [
    ({"model": "gpt-4"}, None), ({"model": "local-model", "messages": []}, None),
    ({"model": "local-model", "messages": [{"role": "user", "content": "x"}], "stream": "yes"}, None),
    *[({"model": "local-model", "messages": [{"role": "user", "content": "x"}]}, {field.alias: "bad id!"})
      for field in LrmCorrelationHeaders.model_fields.values() if field.alias != "superclaw-agent"],
])
def test_malformed_requests_are_400_without_upstream_calls(client: TestClient, mock: respx.MockRouter,
                                                           body: dict[str, Any], headers: Any) -> None:
    response = client.post("/v1/chat/completions", json=body, headers=headers)
    assert (response.status_code, error_code(response)) == (400, "invalid_request")
    assert not mock["local_chat"].called


def test_request_errors_come_before_settings_errors(tmp_path: Path, mock: respx.MockRouter) -> None:
    with app(tmp_path / "lrm") as c:
        response = chat(c, messages=[])
        assert (response.status_code, error_code(response)) == (400, "invalid_request")
        response = chat(c)
        assert (response.status_code, error_code(response)) == (424, "model_not_configured")
        configure(c, **LOCAL_SETTINGS)
        response = chat(c, "auto")
        assert (response.status_code, error_code(response)) == (424, "auto_route_not_configured")


_UPSTREAM_DETAIL = "/srv/litellm/secret.py Traceback sk-leak"


@pytest.mark.parametrize(("failure", "status", "code"), [
    (httpx.Response(401, text=_UPSTREAM_DETAIL), 502, "upstream_auth"),
    (httpx.Response(403, text=_UPSTREAM_DETAIL), 502, "upstream_auth"),
    (httpx.Response(429, text=_UPSTREAM_DETAIL), 429, "upstream_rate_limited"),
    (httpx.Response(404, text=_UPSTREAM_DETAIL), 502, "upstream_model_unavailable"),
    (httpx.Response(400, text=_UPSTREAM_DETAIL), 400, "upstream_rejected"),
    (httpx.Response(500, text=_UPSTREAM_DETAIL), 502, "upstream_unavailable"),
    (httpx.Response(503, text=_UPSTREAM_DETAIL), 502, "upstream_unavailable"),
    (httpx.ReadTimeout("slow"), 504, "upstream_timeout"), (httpx.ConnectTimeout("slow"), 502, "upstream_unavailable"),
    (httpx.ConnectError("refused"), 502, "upstream_unavailable"),
])
def test_upstream_failures_map_to_contract_errors_for_both_modes(
        client: TestClient, mock: respx.MockRouter, failure: Any, status: int, code: str) -> None:
    if isinstance(failure, Exception):
        mock["local_chat"].side_effect = failure
    else:
        mock["local_chat"].return_value = failure
    for stream in (False, True):
        response = chat(client, stream=stream)
        assert (response.status_code, error_code(response)) == (status, code)
        assert "secret" not in response.text and "sk-leak" not in response.text


@pytest.mark.parametrize("failure", [
    httpx.Response(200, content=b"not json"), httpx.Response(200, content=b"[1, 2]"),
    httpx.Response(200, headers={"content-type": "text/event-stream"}, content=b""),
], ids=["not_json", "not_an_object", "empty_stream"])
def test_an_invalid_success_body_is_an_upstream_error(client: TestClient, mock: respx.MockRouter,
                                                      failure: httpx.Response) -> None:
    mock["local_chat"].return_value = failure
    response = chat(client, stream=failure.headers.get("content-type") == "text/event-stream")
    assert (response.status_code, error_code(response)) == (502, "upstream_invalid_response")


# Automatic routing

@pytest.mark.parametrize(("balance", "target", "scored"), [(0, "local", False), (1, "cloud", False),
                                                           (0.3, "local", True), (0.5, "cloud", True)])
def test_auto_routes_by_balance_and_scores_only_between(client: TestClient, mock: respx.MockRouter,
                                                        scorer: FakeScorer, balance: float, target: str,
                                                        scored: bool) -> None:
    configure(client, routing_balance=balance)
    embeddings = mock["kalm"].call_count
    response = chat(client, "auto", messages=[{"role": "system", "content": "sys"},
                                              {"role": "user", "content": "route me"}])
    assert response.status_code == 200
    assert response.headers["x-lrm-routed-alias"] == f"{target}-model"
    assert response.headers["x-lrm-physical-model"] == ("qwen" if target == "local" else "big")
    assert response.headers["x-lrm-context-window"] == str(LOCAL_USABLE)  # auto's fixed, smaller window
    assert mock[f"{'local' if target == 'local' else 'cloud'}_chat"].call_count == 1
    assert mock["kalm"].call_count - embeddings == (1 if scored else 0)
    if scored:
        assert sent(mock["kalm"])[-1] == {"model": KALM.model_id, "input": ["route me"]}
        assert [(b, m.label) for b, m in scorer.calls] == [(balance, "label:qwen")]
    else:
        assert not scorer.calls


@pytest.mark.parametrize("balance", [0, 0.5, 1])
@pytest.mark.parametrize("kalm", [httpx.Response(404), httpx.Response(200, json=embedding_body(768))])
def test_auto_is_refused_after_a_failed_kalm_probe_whatever_the_balance(
        tmp_path: Path, mock: respx.MockRouter, balance: float, kalm: httpx.Response) -> None:
    mock["kalm"].return_value = kalm
    with app(tmp_path / "lrm") as c:
        assert wait_for_kalm(c) == "unavailable"
        configure(c, **BOTH_SETTINGS, routing_balance=balance)
        before = len(mock.calls)
        response = chat(c, "auto")
        # 424, not a 5xx: OpenCode retries 5xx, and only fixing the local upstream helps (§2.4).
        assert (response.status_code, error_code(response)) == (424, "auto_route_unavailable")
        assert "503" not in response.text and "service unavailable" not in response.text.lower()
        assert len(mock.calls) == before
        # model-info reports configuration, so Runtime gives OpenCode auto whatever the probe's outcome.
        assert c.get(f"{P}/model-info").json()["aliases"][2]["status"] == "ready"
        assert chat(c, "local-model").status_code == 200 and chat(c, "cloud-model").status_code == 200


def _probe_after(delay: float, response: httpx.Response) -> Any:
    async def respond(_request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(delay)
        return response
    return respond


@pytest.mark.parametrize(("kalm", "expected"), [
    (httpx.Response(200, json=embedding_body()), 200), (httpx.Response(404), 424),
])
def test_auto_during_the_startup_probe_waits_for_its_outcome(
        tmp_path: Path, mock: respx.MockRouter, kalm: httpx.Response, expected: int) -> None:
    with app(tmp_path / "lrm") as c:
        configure(c, **BOTH_SETTINGS, routing_balance=0)
    mock["kalm"].reset()
    mock["kalm"].side_effect = _probe_after(0.3, kalm)
    with app(tmp_path / "lrm") as c:
        assert c.app.state.kalm.probing  # type: ignore[attr-defined]
        response = chat(c, "auto")
        assert response.status_code == expected
        assert not c.app.state.kalm.probing  # type: ignore[attr-defined]
    assert mock["kalm"].call_count == 1  # the startup probe only; balance 0 embeds nothing
    assert mock["local_chat"].call_count == (1 if expected == 200 else 0)


@pytest.mark.parametrize(("failure", "code"), [
    (httpx.Response(500), "auto_route_failed"), (httpx.ReadTimeout("slow"), "auto_route_failed"),
    (httpx.Response(200, json=embedding_body(768)), "auto_route_failed"),
])
def test_kalm_failure_at_request_time_sends_no_chat(client: TestClient, mock: respx.MockRouter,
                                                    failure: Any, code: str) -> None:
    configure(client, routing_balance=0.5)
    if isinstance(failure, Exception):
        mock["kalm"].side_effect = failure
    else:
        mock["kalm"].return_value = failure
    response = chat(client, "auto")
    assert (response.status_code, error_code(response)) == (502, code)
    assert not mock["local_chat"].called and not mock["cloud_chat"].called
    assert client.get(f"{P}/local").json()["routing_embedding_status"] == "available"  # no re-probe on the request path


def test_unusable_routing_artefacts_leave_only_the_end_balances(tmp_path: Path, mock: respx.MockRouter) -> None:
    def broken() -> FakeScorer:
        raise ScorerUnavailable("router_artefacts_missing")

    with TestClient(build_instance_app(tmp_path / "lrm", registry(), scorer=ScorerLoader(broken))) as c:
        wait_for_kalm(c)
        configure(c, **BOTH_SETTINGS, routing_balance=0.5)
        response = chat(c, "auto")
        assert (response.status_code, error_code(response)) == (424, "auto_route_unavailable")
        configure(c, routing_balance=0)
        assert chat(c, "auto").status_code == 200


def test_auto_needs_a_message_to_route_on(client: TestClient) -> None:
    configure(client, routing_balance=0.5)
    response = chat(client, "auto", messages=[{"role": "system", "content": "only system"}])
    assert (response.status_code, error_code(response)) == (400, "invalid_request")


# --- logging -----------------------------------------------------------------------------------------------

def _events(caplog: pytest.LogCaptureFixture, event: str) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.getMessage().startswith(event + " ")]


def test_scored_auto_logs_its_decision_without_content(client: TestClient, caplog: pytest.LogCaptureFixture) -> None:
    configure(client, routing_balance=0.3)
    caplog.set_level(logging.DEBUG, logger="llmrouter_manager")
    response = chat(client, "auto", headers={**SESSION, "x-opencode-message-id": "m1"},
                    messages=[{"role": "user", "content": "secret prompt text"}])
    assert response.status_code == 200
    [routed] = _events(caplog, "chat.routed")
    assert "session_id=s1 message_id=m1 alias=auto route=local route_reason=scored decision=proceed model=qwen" \
        in routed
    assert "secret prompt text" not in caplog.text


def test_repeated_auto_failure_is_logged_once_until_it_recovers(client: TestClient, mock: respx.MockRouter,
                                                                caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    configure(client, routing_balance=0.5)
    mock["kalm"].return_value = httpx.Response(500)
    for _ in range(3):
        assert chat(client, "auto").status_code == 502
    mock["kalm"].return_value = httpx.Response(200, json=embedding_body())
    for _ in range(2):
        assert chat(client, "auto").status_code == 200
    assert _events(caplog, "auto.route_failed") == [
        "auto.route_failed key=auto code=auto_route_failed reason=embedder_unavailable"]
    assert _events(caplog, "auto.route_recovered") == ["auto.route_recovered key=auto"]


def test_unmapped_local_model_is_warned_once(tmp_path: Path, mock: respx.MockRouter,
                                             caplog: pytest.LogCaptureFixture) -> None:
    class UnmappedScorer(FakeScorer):
        def map_local(self, model_id: str) -> LocalMapping:
            return LocalMapping(None)

    with app(tmp_path / "lrm", scorer=UnmappedScorer()) as c:
        wait_for_kalm(c)
        configure(c, **BOTH_SETTINGS, routing_balance=0.3)
        for _ in range(2):
            assert chat(c, "auto").status_code == 200
    assert _events(caplog, "auto.local_label_unmapped") == [
        "auto.local_label_unmapped local_model=qwen scored_as=best_trained_local"]


def test_compaction_decision_is_logged(client: TestClient, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    assert chat(client, headers=_estimate(LOCAL_USABLE + 1)).status_code == 400
    [decided] = _events(caplog, "context.admission_decided")
    assert f"decision=compact initial_route=local route=local prompt_tokens={LOCAL_USABLE + 1} usable={LOCAL_USABLE}" \
        in decided


def test_repeated_upstream_failure_is_logged_once_until_it_recovers(client: TestClient, mock: respx.MockRouter,
                                                                    caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    mock["local_chat"].return_value = httpx.Response(500)
    for _ in range(2):
        assert chat(client).status_code >= 500
    mock["local_chat"].return_value = httpx.Response(200, json=COMPLETION)
    assert chat(client).status_code == 200
    [failed] = _events(caplog, "chat.upstream_failed")
    assert failed.startswith("chat.upstream_failed key=local code=upstream_") and failed.endswith(" model=qwen")
    assert _events(caplog, "chat.upstream_recovered") == ["chat.upstream_recovered key=local"]


def test_request_rejected_by_the_upstream_is_not_an_upstream_failure(client: TestClient, mock: respx.MockRouter,
                                                                     caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    mock["local_chat"].return_value = httpx.Response(400)
    assert error_code(chat(client)) == "upstream_rejected"
    mock["local_chat"].return_value = httpx.Response(200, json=COMPLETION)
    assert chat(client).status_code == 200
    assert _events(caplog, "chat.upstream_failed") == []
    assert _events(caplog, "chat.upstream_recovered") == []


_CARD = {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}
# Real provider bodies: vLLM through LiteLLM, llama.cpp without mmproj (a 500), and OpenRouter (a 404).
_NOT_MULTIMODAL = httpx.Response(400, json={"error": {"message": "litellm.BadRequestError: OpenAIException - "
                                                      "/models/Qwen3-Coder-Next-FP8/ is not a multimodal model. "
                                                      "Received Model Group=Qwen3-Coder-Next", "code": "400"}})
_NO_MMPROJ = httpx.Response(500, json={"error": {"code": 500, "type": "server_error", "message":
                                                 "image input is not supported - hint: if this is unexpected, "
                                                 "you may need to provide the mmproj"}})
_NO_IMAGE_ENDPOINT = httpx.Response(404, json={"error": {"message": "No endpoints found that support image input",
                                                         "code": 404}})


@pytest.mark.parametrize(("reply", "with_image", "status", "code", "message"), [
    (_NOT_MULTIMODAL, True, 400, "upstream_rejected", "The selected model does not support image input"),
    (_NO_MMPROJ, True, 400, "upstream_rejected", "The selected model does not support image input"),
    (_NO_IMAGE_ENDPOINT, True, 400, "upstream_rejected", "The selected model does not support image input"),
    # Without an image in the request, the same words are no reason to blame images.
    (_NOT_MULTIMODAL, False, 400, "upstream_rejected", "The model provider rejected the request"),
    (_NO_MMPROJ, False, 502, "upstream_unavailable", "The model provider failed to handle the request"),
    # Another rejection of an image request, even one that names the image, keeps the generic message.
    (httpx.Response(400, json={"error": {"message": "Invalid image: could not decode the image data"}}), True, 400,
     "upstream_rejected", "The model provider rejected the request"),
])
def test_a_model_without_image_input_is_named_only_for_requests_with_images(
        client: TestClient, mock: respx.MockRouter, caplog: pytest.LogCaptureFixture, reply: httpx.Response,
        with_image: bool, status: int, code: str, message: str) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    mock["local_chat"].return_value = reply
    content: list[dict[str, Any]] = [{"type": "text", "text": "describe this"}] + ([_CARD] if with_image else [])
    for stream in (False, True):
        response = chat(client, messages=[{"role": "user", "content": content}], stream=stream)
        assert (response.status_code, error_code(response)) == (status, code)
        assert response.json()["error"]["message"].startswith(message)
        assert "multimodal" not in response.text and "mmproj" not in response.text
    # Only the unchanged 5xx is an upstream fault.
    assert bool(_events(caplog, "chat.upstream_failed")) == (code == "upstream_unavailable")


class _BrokenStream(httpx.AsyncByteStream):
    """One event, then the connection breaks."""

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield EVENT
        raise httpx.ReadError("connection reset by peer")


def test_upstream_condition_follows_how_a_stream_ended(client: TestClient, mock: respx.MockRouter,
                                                       caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    mock["local_chat"].return_value = httpx.Response(500)
    assert chat(client, stream=True).status_code >= 500
    # The stream opens, so the upstream answered, but it breaks during relay: not a recovery.
    mock["local_chat"].return_value = None
    mock["local_chat"].side_effect = lambda _request: httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=_BrokenStream())
    broken = chat(client, stream=True)
    assert broken.status_code == 200
    assert broken.content.startswith(EVENT)
    assert json.loads(broken.content[len(EVENT) + 6:]) == {"error": {
        "code": "upstream_unavailable", "message": "The model provider could not be reached"}}
    assert _events(caplog, "chat.upstream_recovered") == []
    mock["local_chat"].side_effect = None
    mock["local_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"},
                                                    content=EVENTS)
    assert chat(client, stream=True).status_code == 200
    assert [line.split(" model=")[0] for line in _events(caplog, "chat.upstream_failed")] == [
        "chat.upstream_failed key=local code=upstream_unavailable",
        "chat.upstream_failed key=local code=stream_failed"]
    assert _events(caplog, "chat.upstream_recovered") == ["chat.upstream_recovered key=local"]


class _PiecesStream(httpx.AsyncByteStream):
    def __init__(self, *pieces: bytes) -> None:
        self._pieces = pieces

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for piece in self._pieces:
            yield piece


@pytest.mark.parametrize(("error", "code", "message", "logged"), [
    ({"error": {"message": "SECRET maximum context length", "type": "invalid_request_error",
                "code": "context_length_exceeded"}},
     "upstream_rejected", "The model provider rejected the request as too long",
     "upstream_status=- upstream_error_type=invalid_request_error"),
    ({"error": {"message": "SECRET", "code": 429}},
     "upstream_rate_limited", "The model provider is rate limiting requests", "upstream_status=429"),
    ({"object": "error", "message": "SECRET", "type": "BadRequestError", "code": 400},
     "upstream_rejected", "The model provider rejected the request", "upstream_status=400"),
    ({"error": "SECRET"}, "upstream_unavailable", "The model provider failed to handle the request", "upstream_status=-"),
])
def test_upstream_error_event_in_a_stream_is_replaced_and_ends_it(
        client: TestClient, mock: respx.MockRouter, caplog: pytest.LogCaptureFixture, error: dict[str, Any],
        code: str, message: str, logged: str) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    event = b"data: " + json.dumps(error).encode() + b"\n\n"
    # The error event arrives split across chunks; what follows it is never relayed.
    mock["local_chat"].return_value = None
    mock["local_chat"].side_effect = lambda _request: httpx.Response(
        200, headers={"content-type": "text/event-stream"},
        stream=_PiecesStream(EVENT, event[:20], event[20:] + EVENT, b"data: [DONE]\n\n"))

    response = chat(client, stream=True)

    assert response.status_code == 200
    assert response.content.startswith(EVENT) and response.content.endswith(b"\n\n")
    assert json.loads(response.content[len(EVENT) + 6:]) == {"error": {"code": code, "message": message}}
    assert b"SECRET" not in response.content and b"[DONE]" not in response.content
    [normalized] = _events(caplog, "upstream.stream_error_replaced")
    assert normalized.startswith(f"upstream.stream_error_replaced upstream_id=local code={code} {logged}")
    assert "SECRET" not in caplog.text
    [failed] = _events(caplog, "chat.upstream_failed")
    assert "code=stream_failed" in failed


def test_auto_failure_reason_that_is_not_a_code_is_not_logged(tmp_path: Path, mock: respx.MockRouter,
                                                              caplog: pytest.LogCaptureFixture) -> None:
    def broken() -> FakeScorer:
        raise ScorerUnavailable("cannot read /srv/router/artefacts.pkl")

    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    with TestClient(build_instance_app(tmp_path / "lrm", registry(), scorer=ScorerLoader(broken))) as c:
        wait_for_kalm(c)
        configure(c, **BOTH_SETTINGS, routing_balance=0.5)
        assert chat(c, "auto").status_code == 424
    assert _events(caplog, "auto.route_failed") == [
        "auto.route_failed key=auto code=auto_route_unavailable reason=unrecognized"]
    assert "/srv/router" not in caplog.text


@pytest.mark.parametrize(("kalm", "expected"), [
    (httpx.Response(200, json=embedding_body()), "kalm.probe_succeeded duration_ms="),
    (httpx.Response(404), "kalm.probe_failed reason=embedder_unavailable auto_available=false duration_ms="),
])
def test_kalm_probe_outcome_is_logged_by_reason_code(tmp_path: Path, mock: respx.MockRouter, kalm: httpx.Response,
                                                     expected: str, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    mock["kalm"].return_value = kalm
    with app(tmp_path / "lrm") as c:
        wait_for_kalm(c)
    [outcome] = _events(caplog, expected.split(" ")[0])
    assert outcome.startswith(expected)


def test_token_counter_load_is_logged_without_its_path(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    counter = tokens._build_counter(tokens._DEFAULT_TOKENIZER_FILE)
    assert counter("hello") > 0
    assert _events(caplog, "token_counter.loaded") == ["token_counter.loaded backend=tokenizers vendored=True"]
    assert "tokenizer.json" not in caplog.text


# Context policy

@pytest.mark.parametrize(("alias", "target", "usable"), [
    ("local-model", "local", LOCAL_USABLE), ("cloud-model", "cloud", CLOUD_USABLE),
    ("auto", "cloud", CLOUD_USABLE),
])
@pytest.mark.parametrize("offset", [-10000, -1, 0, 1, 8190])
def test_output_allowance_uses_selected_total_window(client: TestClient, mock: respx.MockRouter,
                                                    alias: str, target: str, usable: int, offset: int) -> None:
    configure(client, routing_balance=1)
    response = chat(client, alias, max_tokens=32768,
                    headers={"x-opencode-next-request-estimate": str(usable + offset)})
    assert response.status_code == 200
    assert sent(mock[f"{target}_chat"])[-1]["max_tokens"] == 8192 - offset


@pytest.mark.parametrize("field", ["max_tokens", "max_completion_tokens"])
@pytest.mark.parametrize("limit", [1, 512, 4096])
def test_output_allowance_respects_caller_limit(client: TestClient, mock: respx.MockRouter,
                                               field: str, limit: int) -> None:
    response = chat(client, headers=_estimate(LOCAL_USABLE), **{field: limit})
    assert response.status_code == 200
    assert json.loads(mock.calls[-1].request.content)[field] == limit


@pytest.mark.parametrize("field", ["max_tokens", "max_completion_tokens"])
@pytest.mark.parametrize("value", [None, 0, -1, True, 1.5, "512", {}])
def test_invalid_output_limit_is_rejected_before_upstream(client: TestClient, mock: respx.MockRouter,
                                                         field: str, value: Any) -> None:
    response = chat(client, **{field: value})
    assert (response.status_code, error_code(response)) == (400, "invalid_request")
    assert not mock["local_chat"].called


def test_conflicting_output_limit_fields_are_rejected(client: TestClient, mock: respx.MockRouter) -> None:
    response = chat(client, max_tokens=512, max_completion_tokens=1024)
    assert (response.status_code, error_code(response)) == (400, "invalid_request")
    assert not mock["local_chat"].called


@pytest.mark.parametrize("remaining", [1, 0, -1])
def test_output_exhaustion_stops_after_existing_compaction_budget(client: TestClient,
                                                                 mock: respx.MockRouter, remaining: int) -> None:
    headers = _estimate(32768 - 1024 - remaining)
    for _ in range(2):
        response = chat(client, headers=headers, max_tokens=8192)
        assert (response.status_code, error_code(response)) == (400, "context_length_exceeded")
    for _ in range(2):
        response = chat(client, headers=headers, max_tokens=8192)
        assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")
    assert not mock["local_chat"].called  # no manufactured max_tokens=1 or restored full allowance
    assert chat(client, headers=SESSION, max_tokens=512).status_code == 200  # a smaller request recovers


def test_output_exhaustion_without_session_is_terminal(client: TestClient, mock: respx.MockRouter) -> None:
    response = chat(client, headers={"x-opencode-next-request-estimate": "32768"})
    assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")
    assert not mock["local_chat"].called


def test_output_allowance_is_applied_to_streaming_requests(client: TestClient, mock: respx.MockRouter) -> None:
    mock["cloud_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"}, content=EVENTS)
    response = chat(client, "cloud-model", stream=True, max_completion_tokens=20000,
                    headers={"x-opencode-next-request-estimate": str(CLOUD_USABLE + 100)})
    assert response.status_code == 200 and response.content == EVENTS
    assert sent(mock["cloud_chat"])[-1]["max_completion_tokens"] == 8092

def test_over_window_request_gets_compaction_signals_then_is_forwarded(client: TestClient,
                                                                       mock: respx.MockRouter) -> None:
    assert chat(client, headers=_estimate(LOCAL_USABLE)).status_code == 200  # at the boundary
    for _ in range(2):
        response = chat(client, headers=_estimate(LOCAL_USABLE + 1))
        assert (response.status_code, error_code(response)) == (400, "context_length_exceeded")
        assert response.headers["x-lrm-context-window"] == str(LOCAL_USABLE)
    assert mock["local_chat"].call_count == 1  # compaction signals call nothing
    assert chat(client, headers=_estimate(LOCAL_USABLE + 1)).status_code == 200  # budget spent: upstream decides
    assert mock["local_chat"].call_count == 2


@pytest.mark.parametrize("part", [
    {"type": "image_url", "image_url": {"url": "data:image/png;base64," + "A" * 180_000}},
    {"type": "input_audio", "input_audio": {"data": "A" * 180_000, "format": "wav"}},
])
def test_inline_media_does_not_trigger_false_compaction(client: TestClient, mock: respx.MockRouter,
                                                         part: dict[str, Any]) -> None:
    # The serialized data URL is larger than the local window, and so is OpenCode's estimate of it, but media
    # is not counted as the literal base64 bytes.
    messages = [{"role": "user", "content": [{"type": "text", "text": "describe this"}, part]}]
    response = chat(client, messages=messages, headers=_opencode_estimate(messages))
    assert response.status_code == 200
    assert int(response.headers["x-lrm-prompt-tokens"]) < LOCAL_USABLE
    assert sent(mock["local_chat"])[0]["messages"] == messages


# Large enough that OpenCode's text estimate of the base64 exceeds the local window.
_PADDING = bytes(range(256)) * 470


def _image(data: bytes, mime: str) -> dict[str, Any]:
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64," + base64.b64encode(data).decode()}}


def _png(width: int, height: int) -> bytes:
    return (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
            + _PADDING)


def _jpeg(width: int, height: int) -> bytes:
    exif = b"\xff\xe1" + struct.pack(">H", 30_002) + bytes(30_000)
    huffman = b"\xff\xc4" + struct.pack(">H", 4) + bytes(2)
    frame = b"\xff\xc0" + struct.pack(">HBHHB", 17, 8, height, width, 3) + bytes(9)
    return b"\xff\xd8" + exif + huffman + frame + _PADDING


def _webp(chunk: bytes, body: bytes) -> bytes:
    return b"RIFF" + struct.pack("<I", 0) + b"WEBP" + chunk + struct.pack("<I", len(body)) + body + _PADDING


@pytest.mark.parametrize(("part", "tokens"), [
    (_image(_png(1656, 1276), "image/png"), 2083),
    (_image(_jpeg(4000, 3000), "image/jpeg"), 11753),
    (_image(b"GIF89a" + struct.pack("<HH", 640, 480) + _PADDING, "image/gif"), 303),
    (_image(_webp(b"VP8X", bytes(4) + (1999).to_bytes(3, "little") + (1999).to_bytes(3, "little")), "image/webp"),
     3972),
    (_image(_webp(b"VP8L", b"\x2f" + (999 | 499 << 14).to_bytes(4, "little")), "image/webp"), 515),
    (_image(_webp(b"VP8 ", bytes(3) + b"\x9d\x01\x2a" + struct.pack("<HH", 256, 256)), "image/webp"), 67),
    # No readable size: a flat fallback.
    (_image(b"BM" + _PADDING, "image/bmp"), 4096),
    ({"type": "image_url", "image_url": {"url": "https://example.test/photo.png"}}, 4096),
])
def test_an_image_is_counted_by_its_pixel_size(client: TestClient, part: dict[str, Any], tokens: int) -> None:
    text = {"type": "text", "text": "describe this"}
    without = chat(client, messages=[{"role": "user", "content": [text]}], headers=SESSION)
    messages = [{"role": "user", "content": [text, part]}]
    response = chat(client, messages=messages, headers=_opencode_estimate(messages))
    assert response.status_code == 200
    assert int(response.headers["x-lrm-prompt-tokens"]) == int(without.headers["x-lrm-prompt-tokens"]) + tokens


def test_auto_keeps_an_image_read_on_local(client: TestClient, mock: respx.MockRouter) -> None:
    configure(client, routing_balance=0)
    assert chat(client, "auto", headers=SESSION).headers["x-lrm-routed-alias"] == "local-model"
    messages = [{"role": "user", "content": [{"type": "text", "text": "describe this"},
                                             _image(_png(1656, 1276), "image/png")]}]
    response = chat(client, "auto", messages=messages, headers=_opencode_estimate(messages))
    assert response.status_code == 200 and response.headers["x-lrm-routed-alias"] == "local-model"
    assert mock["cloud_chat"].call_count == 0


def test_earlier_images_are_replaced_oldest_first_until_the_prompt_fits(client: TestClient,
                                                                       mock: respx.MockRouter) -> None:
    # Seven earlier 2000x2000 images (3972 tokens each) exceed the local window; dropping two makes it fit.
    image = _image(_png(2000, 2000), "image/png")
    messages: list[dict[str, Any]] = []
    for index in range(7):
        messages += [{"role": "user", "content": [{"type": "text", "text": f"image {index}"}, image]},
                     {"role": "assistant", "content": f"noted {index}"}]
    messages.append({"role": "user", "content": "compare them"})
    response = chat(client, messages=messages, headers=SESSION)
    assert response.status_code == 200
    assert int(response.headers["x-lrm-prompt-tokens"]) <= LOCAL_USABLE
    forwarded = sent(mock["local_chat"])[0]["messages"]
    kinds = [forwarded[2 * index]["content"][1]["type"] for index in range(7)]
    assert kinds == ["text", "text", "image_url", "image_url", "image_url", "image_url", "image_url"]
    assert "removed to save context" in forwarded[0]["content"][1]["text"]


def test_trimming_counts_the_note_that_replaces_each_image(client: TestClient, mock: respx.MockRouter) -> None:
    # Replacing two earlier images leaves the prompt over the window by less than the two notes' own tokens, so a
    # count that ignores the notes would stop there and send a compaction signal; three must go.
    image = _image(_png(2000, 2000), "image/png")
    note = {"type": "text", "text": "[An earlier image was removed to save context; read its file again if you need it.]"}

    def history(filler: int, replaced: int) -> list[dict[str, Any]]:
        messages: list[dict[str, Any]] = []
        for index in range(7):
            messages += [{"role": "user", "content": [{"type": "text", "text": f"image {index}"},
                                                     note if index < replaced else image]},
                         {"role": "assistant", "content": f"noted {index}"}]
        return messages + [{"role": "user", "content": "compare them" + " x" * filler}]

    def count(filler: int, replaced: int) -> int:
        return count_prompt({"messages": history(filler, replaced)}, None, LOCAL_USABLE)

    # The smallest filler that keeps the prompt over the window with two images replaced.
    low, high = 0, LOCAL_USABLE
    while low < high:
        middle = (low + high) // 2
        low, high = (middle + 1, high) if count(middle, 2) <= LOCAL_USABLE else (low, middle)
    assert count(low, 2) > LOCAL_USABLE >= count(low, 0) - 2 * 3972 and count(low, 3) <= LOCAL_USABLE
    response = chat(client, messages=history(low, 0), headers=SESSION)
    assert response.status_code == 200
    assert int(response.headers["x-lrm-prompt-tokens"]) == count(low, 3)
    forwarded = sent(mock["local_chat"])[0]["messages"]
    assert [forwarded[2 * index]["content"][1]["type"] for index in range(7)] == ["text"] * 3 + ["image_url"] * 4


def test_an_upstream_overflow_with_current_images_that_cannot_fit_is_not_compacted(client: TestClient,
                                                                                   mock: respx.MockRouter) -> None:
    # Earlier compactions spent the session's budget, so an over-window request goes to the upstream. When it
    # refuses the prompt and the current message's images alone exceed the window, compacting cannot help.
    for _ in range(2):
        assert error_code(chat(client, headers=_estimate(LOCAL_USABLE + 1))) == "context_length_exceeded"
    mock["local_chat"].return_value = httpx.Response(400, json={"error": {"code": "context_length_exceeded"}})
    image = _image(_png(2000, 2000), "image/png")
    messages = [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "hi"},
                {"role": "user", "content": [{"type": "text", "text": "describe these"}] + [image] * 6}]
    response = chat(client, messages=messages, headers=SESSION)
    assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")
    assert mock["local_chat"].call_count == 1


def test_images_of_the_current_turn_that_cannot_fit_fail_without_compaction(client: TestClient,
                                                                             mock: respx.MockRouter) -> None:
    # Six 2000x2000 images in the turn itself exceed the window; compacting earlier history cannot help.
    image = _image(_png(2000, 2000), "image/png")
    messages = [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "hi"},
                {"role": "user", "content": [{"type": "text", "text": "describe these"}] + [image] * 6}]
    response = chat(client, messages=messages, headers=SESSION)
    assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")
    assert mock["local_chat"].call_count == 0


_TOOL_READS = [{"role": "assistant", "content": None, "tool_calls": [
    {"id": "c1", "type": "function", "function": {"name": "read", "arguments": "{}"}}]},
               {"role": "tool", "tool_call_id": "c1", "content": "log line " * 12_000}]


@pytest.mark.parametrize(("before", "after"), [
    # Long text history before the image message.
    ([{"role": "user", "content": "x " * 12_000}, {"role": "assistant", "content": "y " * 12_000}], []),
    # Large tool results the turn read after it: an overflow compaction replays only the user's message.
    ([], _TOOL_READS),
])
def test_an_image_that_fits_once_history_is_compacted_gets_a_compaction_signal(
        client: TestClient, mock: respx.MockRouter, before: list[dict[str, Any]], after: list[dict[str, Any]]) -> None:
    image_message = {"role": "user", "content": [{"type": "text", "text": "describe this"},
                                                 _image(_png(2000, 2000), "image/png")]}
    response = chat(client, messages=before + [image_message] + after, headers=SESSION)
    assert (response.status_code, error_code(response)) == (400, "context_length_exceeded")
    assert mock["local_chat"].call_count == 0


def test_without_session_an_over_window_request_is_forwarded(client: TestClient, mock: respx.MockRouter) -> None:
    response = chat(client, headers={"x-opencode-next-request-estimate": str(LOCAL_USABLE + 1)})
    assert response.status_code == 200 and mock["local_chat"].call_count == 1


def test_auto_escalates_a_fresh_read_to_cloud(client: TestClient, mock: respx.MockRouter) -> None:
    configure(client, routing_balance=0)
    assert chat(client, "auto", headers=_estimate(LOCAL_USABLE - 5000)).headers["x-lrm-routed-alias"] == "local-model"
    response = chat(client, "auto", headers=_estimate(LOCAL_USABLE + 10000), max_tokens=20000)
    assert response.status_code == 200 and response.headers["x-lrm-routed-alias"] == "cloud-model"
    assert response.headers["x-lrm-context-window"] == str(LOCAL_USABLE)
    assert sent(mock["cloud_chat"])[0]["model"] == "big"
    assert sent(mock["cloud_chat"])[0]["max_tokens"] == 20000  # preserve the caller limit after cloud escalation


def test_upstream_overflow_compacts_within_its_own_budget(client: TestClient, mock: respx.MockRouter) -> None:
    mock["local_chat"].return_value = httpx.Response(400, json={"error": {"code": "context_length_exceeded"}})
    for _ in range(2):
        response = chat(client, headers=SESSION)
        assert (response.status_code, error_code(response)) == (400, "context_length_exceeded")
    response = chat(client, headers=SESSION)
    assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")
    response = chat(client)
    assert (response.status_code, error_code(response)) == (400, "context_compaction_exhausted")


# Cancellation and stop

class HangingStream(httpx.AsyncByteStream):
    """Sends ``first``, then hangs until closed."""

    def __init__(self, first: bytes) -> None:
        self.first = first
        self.relayed = threading.Event()
        self.closed = threading.Event()

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self.first
        self.relayed.set()
        await asyncio.sleep(3600)

    async def aclose(self) -> None:
        self.closed.set()


@pytest.fixture
def slow_client(tmp_path: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    with app(tmp_path / "lrm", timeouts=SLOW) as c:
        configure(c, **LOCAL_SETTINGS)
        yield c


def _stop_during(c: TestClient, started: threading.Event, **body: Any) -> httpx.Response:
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(chat, c, **body)
        assert started.wait(10)
        began = time.monotonic()
        c.app.state.service.request_stop()  # type: ignore[attr-defined]
        response = pending.result(10)
    assert time.monotonic() - began < 5  # did not wait for the model answer
    return response


def test_stop_cancels_a_waiting_request_and_rejects_new_ones(slow_client: TestClient,
                                                            mock: respx.MockRouter) -> None:
    reached, cancelled = threading.Event(), threading.Event()

    async def hang(_request: httpx.Request) -> httpx.Response:
        reached.set()
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            cancelled.set()
            raise
        raise AssertionError("unreachable")

    mock["local_chat"].side_effect = hang
    response = _stop_during(slow_client, reached)
    assert (response.status_code, error_code(response)) == (503, "service_stopping")
    assert cancelled.wait(5)
    for late in (chat(slow_client), slow_client.get(f"{P}/model-settings")):
        assert (late.status_code, error_code(late)) == (503, "service_stopping")


def test_stop_ends_a_stream_with_an_error_event_and_closes_the_upstream(slow_client: TestClient,
                                                                        mock: respx.MockRouter) -> None:
    body = HangingStream(EVENT)
    mock["local_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)
    response = _stop_during(slow_client, body.relayed, stream=True)
    assert response.status_code == 200 and response.content.startswith(EVENT)
    assert json.loads(response.content[len(EVENT) + len(b"data: "):])["error"]["code"] == "service_stopping"
    assert body.closed.wait(5)


class _FakeEdge(threading.Thread):
    """A real socket so the router's upstream disconnect is observable: answers probes with JSON, then streams one
    SSE event and waits."""

    def __init__(self) -> None:
        super().__init__(daemon=True)
        self.sock = socket.create_server(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.disconnected = threading.Event()

    @staticmethod
    def _read_body(conn: socket.socket) -> bytes:
        data = b""
        while b"\r\n\r\n" not in data:
            data += conn.recv(65536)
        head, body = data.split(b"\r\n\r\n", 1)
        length = next(int(line.split(b":")[1]) for line in head.split(b"\r\n")
                      if line.lower().startswith(b"content-length:"))
        while len(body) < length:
            body += conn.recv(65536)
        return body

    def run(self) -> None:
        while True:
            conn, _ = self.sock.accept()
            if json.loads(self._read_body(conn)).get("stream"):
                break
            answer = b'{"choices":[]}'
            with conn:
                conn.sendall(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n"
                             + f"content-length: {len(answer)}\r\n\r\n".encode() + answer)
        with conn:
            conn.sendall(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n"
                         + f"{len(EVENT):x}\r\n".encode() + EVENT + b"\r\n")
            conn.settimeout(30)
            try:
                while conn.recv(65536):
                    pass
            except OSError:
                pass
            self.disconnected.set()


def _free_port() -> int:
    with socket.create_server(("127.0.0.1", 0)) as s:
        return int(s.getsockname()[1])


def _start_with_fake_edge(tmp_path: Path) -> tuple[_FakeEdge, subprocess.Popen[str], httpx.Client]:
    local = _FakeEdge()
    local.start()
    config = tmp_path / "deployment.json"
    config.write_text(json.dumps({"schema_version": 2, "local": {
        "base_url": f"http://127.0.0.1:{local.port}/v1",
        "models": {"qwen": {"kind": "chat", "context": 32768, "tokenizer": "org/qwen"}}}}))
    port = _free_port()
    env = {k: v for k, v in os.environ.items() if not k.startswith("LRM_")}
    proc = subprocess.Popen([sys.executable, "-m", "llmrouter_manager", "--data-root", str(tmp_path / "lrm"),
                             "--port", str(port), "--deployment-config", str(config)],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    http = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=30, trust_env=False)
    for _ in range(300):
        assert proc.poll() is None, proc.communicate()[1]
        try:
            if http.get(f"{P}/health").status_code == 200:
                break
        except httpx.TransportError:
            time.sleep(0.1)
    assert http.patch(f"{P}/model-settings", json=LOCAL_SETTINGS).status_code == 200
    assert http.post(f"{P}/model-settings/apply").status_code == 200
    return local, proc, http


def _stop(proc: subprocess.Popen[str]) -> str:
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
    try:
        return proc.communicate(timeout=20)[1]
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate()


STREAM = {"model": "local-model", "stream": True, "messages": [{"role": "user", "content": "hi"}]}
linux_only = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux process and signal behavior")


@linux_only
def test_client_disconnect_closes_the_upstream_connection(tmp_path: Path) -> None:
    local, proc, http = _start_with_fake_edge(tmp_path)
    try:
        with http.stream("POST", "/v1/chat/completions", json=STREAM) as stream:
            assert next(stream.iter_raw()) == EVENT
        assert local.disconnected.wait(10)
        assert proc.poll() is None  # the service keeps running
    finally:
        http.close()
        _stop(proc)


@linux_only
def test_sigterm_stops_a_streaming_request_promptly(tmp_path: Path) -> None:
    local, proc, http = _start_with_fake_edge(tmp_path)
    try:
        received = b""
        with http.stream("POST", "/v1/chat/completions", json=STREAM) as stream:
            for chunk in stream.iter_raw():
                received += chunk
                if received == EVENT:
                    proc.send_signal(signal.SIGTERM)
                    began = time.monotonic()
        assert time.monotonic() - began < 10
        assert json.loads(received[len(EVENT) + len(b"data: "):])["error"]["code"] == "service_stopping"
        assert local.disconnected.wait(10)
    finally:
        http.close()
        _stop(proc)
    assert proc.returncode in (0, -signal.SIGTERM)


# Local model slots

def _gated_local(mock: respx.MockRouter) -> tuple[threading.Event, threading.Event, list[int]]:
    """The local chat answers only after ``release`` is set; ``reached`` is set by the first call. The list holds
    the most requests seen in flight at once."""
    reached, release, peak, live = threading.Event(), threading.Event(), [0], [0]

    async def answer(_request: httpx.Request) -> httpx.Response:
        live[0] += 1
        peak[0] = max(peak[0], live[0])
        reached.set()
        try:
            while not release.is_set():
                await asyncio.sleep(0.01)
        finally:
            live[0] -= 1
        return httpx.Response(200, json=COMPLETION)

    mock["local_chat"].side_effect = answer
    return reached, release, peak


@pytest.mark.parametrize(("limit", "expected_peak"), [(1, 1), (2, 2)])
def test_local_requests_run_at_most_the_configured_number_at_once(
        tmp_path: Path, mock: respx.MockRouter, limit: int, expected_peak: int) -> None:
    reached, release, peak = _gated_local(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(limit, 30.0)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(3) as pool:
            pending = [pool.submit(chat, c) for _ in range(3)]
            assert reached.wait(10)
            time.sleep(0.5)  # long enough for any request that was not held back to arrive
            release.set()
            assert [p.result(10).status_code for p in pending] == [200, 200, 200]
    assert peak[0] == expected_peak


def test_a_request_that_waits_too_long_for_the_local_model_is_refused_unsent_and_the_slot_is_freed(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release, _peak = _gated_local(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.3)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(1) as pool:
            holder = pool.submit(chat, c)
            assert reached.wait(10)
            try:
                refused = chat(c)
                assert (refused.status_code, error_code(refused)) == (424, "local_model_busy")
            finally:
                release.set()
            assert holder.result(10).status_code == 200
            assert len(mock["local_chat"].calls) == 1  # the refused request was never sent
        assert chat(c).status_code == 200  # the refused request did not keep a slot


def _call(name: str) -> dict[str, Any]:
    """One logical model call of the agent: its retries carry the same session, message and agent headers."""
    return {"headers": {"superclaw-session": f"ses-{name}", "x-opencode-message-id": f"msg-{name}",
                        "superclaw-agent": "superclaw-default"},
            "messages": [{"role": "user", "content": name}]}


def _served(mock: respx.MockRouter) -> list[str]:
    return [body["messages"][-1]["content"] for body in sent(mock["local_chat"])]


def test_a_retried_local_request_keeps_its_place_ahead_of_later_requests(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release, _peak = _gated_local(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 1.0, 30.0)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(chat, c, **_call("holder"))
            assert reached.wait(10)
            try:
                first = chat(c, **_call("early"))
                assert (first.status_code, error_code(first)) == (503, "local_model_busy")
                assert first.headers["retry-after"] == "1"
                later = pool.submit(chat, c, **_call("later"))
                time.sleep(0.2)  # the later request is waiting before the early one comes back
                retried = pool.submit(chat, c, **_call("early"))
                time.sleep(0.2)
            finally:
                release.set()
            assert [f.result(10).status_code for f in (holder, retried, later)] == [200, 200, 200]
    assert _served(mock) == ["holder", "early", "later"]


def test_a_retried_local_request_is_refused_for_good_when_its_total_queue_time_is_spent(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release, _peak = _gated_local(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.3, 0.5)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(1) as pool:
            holder = pool.submit(chat, c)
            assert reached.wait(10)
            try:
                statuses = [chat(c, **_call("early")).status_code for _ in range(2)]
                final = chat(c, **_call("unkeyed") | {"headers": None})
            finally:
                release.set()
            assert holder.result(10).status_code == 200
    # The first wait leaves time for a retry, the second spends the total; without a key there is one wait only.
    assert (statuses, final.status_code, error_code(final)) == ([503, 424], 424, "local_model_busy")
    assert _served(mock) == ["hi"]


def test_a_request_away_between_retries_does_not_hold_a_free_slot_and_loses_its_place_after_the_grace(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release, _peak = _gated_local(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.5, 30.0, grace=0.2)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(chat, c, **_call("holder"))
            assert reached.wait(10)
            try:
                assert chat(c, **_call("early")).status_code == 503
                time.sleep(0.3)  # longer than the grace: the early request's place is given up
                later = pool.submit(chat, c, **_call("later"))
                time.sleep(0.1)
                retried = pool.submit(chat, c, **_call("early"))
                time.sleep(0.1)
            finally:
                release.set()
            assert [f.result(10).status_code for f in (holder, later, retried)] == [200, 200, 200]
            assert chat(c, **_call("next")).status_code == 200  # a free slot is not held for an absent request
    assert _served(mock) == ["holder", "later", "early", "next"]


def test_a_request_whose_client_leaves_while_waiting_is_not_sent_and_its_retry_keeps_the_place(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    # A real server: only a real connection tells the endpoint that its client has gone.
    import uvicorn

    reached, release, _peak = _gated_local(mock)
    mock.route(host="127.0.0.1").pass_through()
    served_app = app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 30.0, 60.0)).app
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(served_app, host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"

    def call(name: str, timeout: float = 10.0) -> httpx.Response:
        return httpx.post(f"{base}/v1/chat/completions", headers=_call(name)["headers"], timeout=timeout,
                          json={"model": "local-model", "messages": _call(name)["messages"]})

    try:
        deadline = time.monotonic() + 10
        while not server.started and time.monotonic() < deadline:
            time.sleep(0.02)
        with httpx.Client(base_url=base, timeout=10) as c:
            assert c.patch(f"{P}/model-settings", json=LOCAL_SETTINGS).status_code == 200
            assert c.post(f"{P}/model-settings/apply").status_code == 200
        with ThreadPoolExecutor(3) as pool:
            holder = pool.submit(call, "holder")
            assert reached.wait(10)
            try:
                with pytest.raises(httpx.TimeoutException):
                    call("early", timeout=0.5)  # the agent cancels: its connection closes
                time.sleep(0.2)
                later = pool.submit(call, "later")
                time.sleep(0.2)
                retried = pool.submit(call, "early")
                time.sleep(0.2)
            finally:
                release.set()
            assert [f.result(10).status_code for f in (holder, retried, later)] == [200, 200, 200]
    finally:
        server.should_exit = True
        thread.join(10)
    # The request that left was never sent, and its retry came back in its place.
    assert _served(mock) == ["holder", "early", "later"]


def test_a_local_stream_keeps_its_slot_until_it_ends(tmp_path: Path, mock: respx.MockRouter) -> None:
    body = HangingStream(EVENT)
    mock["local_chat"].return_value = httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.3)) as c:
        configure(c, **LOCAL_SETTINGS)
        with ThreadPoolExecutor(1) as pool:
            streaming = pool.submit(chat, c, stream=True)
            assert body.relayed.wait(10)
            refused = chat(c)
            assert (refused.status_code, error_code(refused)) == (424, "local_model_busy")
            c.app.state.service.request_stop()  # type: ignore[attr-defined]
            streaming.result(10)


def test_a_slot_released_from_a_worker_thread_passes_on_in_the_event_loop() -> None:
    # A stream settles in a worker thread. Debug mode makes the loop refuse a change made from another thread; such a
    # change can also leave the granted request asleep for good, so the loop runs in a thread that is waited for.
    slots = LocalSlots(1, 30.0)

    async def run() -> tuple[int, bool]:
        held = await slots.acquire(("ses-a", "msg-a", "build"))
        waiting = asyncio.create_task(slots.acquire(("ses-b", "msg-b", "build")))
        await asyncio.sleep(0)
        await asyncio.to_thread(held.release)
        granted = await asyncio.wait_for(waiting, 1)
        third = asyncio.create_task(slots.acquire(("ses-c", "msg-c", "build")))
        await asyncio.sleep(0.05)
        in_flight, third_waits = slots.view().in_flight, not third.done()
        granted.release()
        (await asyncio.wait_for(third, 1)).release()
        return in_flight, third_waits

    result: list[tuple[int, bool]] = []
    loop_thread = threading.Thread(target=lambda: result.append(asyncio.run(run(), debug=True)), daemon=True)
    loop_thread.start()
    loop_thread.join(10)
    assert result == [(1, True)]


def test_cloud_requests_do_not_wait_for_local_slots(tmp_path: Path, mock: respx.MockRouter) -> None:
    reached, release, _peak = _gated_local(mock)
    with app(tmp_path / "lrm", timeouts=SLOW, local_slots=LocalSlots(1, 0.3)) as c:
        configure(c, **BOTH_SETTINGS)
        with ThreadPoolExecutor(1) as pool:
            holder = pool.submit(chat, c)
            assert reached.wait(10)
            assert chat(c, "cloud-model").status_code == 200
            release.set()
            assert holder.result(10).status_code == 200


@pytest.mark.parametrize("env", [{"LRM_LOCAL_MAX_CONCURRENCY": "0"}, {"LRM_LOCAL_MAX_CONCURRENCY": "x"},
                                 {"LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S": "0"}, {"LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S": "nan"},
                                 {"LRM_LOCAL_QUEUE_TOTAL_WAIT_TIMEOUT_S": "-1"},
                                 {"LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S": "60", "LRM_LOCAL_QUEUE_TOTAL_WAIT_TIMEOUT_S": "301"}])
def test_invalid_local_concurrency_configuration_is_rejected(env: dict[str, str]) -> None:
    with pytest.raises(ValueError, match="local concurrency"):
        LocalSlots.from_env(env)


def test_local_concurrency_defaults_to_one_request() -> None:
    slots = LocalSlots.from_env({})
    assert (slots.limit, slots.queue_wait, slots.total_wait) == (1, 180.0, 900.0)


def test_unset_total_local_queue_wait_follows_a_lowered_wait_per_attempt() -> None:
    slots = LocalSlots.from_env({"LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S": "60"})
    assert (slots.queue_wait, slots.total_wait) == (60.0, 300.0)
