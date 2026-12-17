# SPDX-License-Identifier: Apache-2.0
"""Cloud providers on the wires LiteLLM translates (upstreams/litellm_wire.py): Amazon Bedrock Converse with models
from the Bedrock control plane, and OpenAI Responses. Upstreams are HTTP fakes; LRM's data plane stays Chat
Completions."""
from __future__ import annotations

import binascii
import json
import logging
import struct
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from llmrouter_manager.upstreams.connection import UpstreamTimeouts

from .support import P, app, chat, configure, error_code, sent

EMPTY: dict[str, Any] = {"schema_version": 2}
KEY = "bedrock-api-key-1"
RUNTIME = "https://bedrock-runtime.us-west-2.amazonaws.com"
CONTROL = "https://bedrock.us-west-2.amazonaws.com"
MODEL = "us.openai.gpt-6.1-sol"
CONVERSE = f"{RUNTIME}/model/{MODEL}/converse"
RESPONSES_URL = "https://responses.test/v1"
TOOLS = [{"type": "function", "function": {"name": "get_time", "description": "time",
                                           "parameters": {"type": "object", "properties": {"tz": {"type": "string"}}}}}]
TOOL_TURN = [{"role": "user", "content": "time?"},
             {"role": "assistant", "content": None, "tool_calls": [
                 {"id": "call_1", "type": "function", "function": {"name": "get_time", "arguments": "{\"tz\":\"UTC\"}"}}]},
             {"role": "tool", "tool_call_id": "call_1", "content": "03:00"},
             {"role": "assistant", "content": "It is 03:00."},
             {"role": "user", "content": "and now?"}]

# LiteLLM's first call per request shape loads its translation code, which can exceed support.FAST's 0.5 s.
TIMEOUTS = UpstreamTimeouts(connect=1.0, first_token=10.0, stream_idle=5.0, model_probe=10.0)

pytestmark = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux store behavior")


def _converse(content: list[dict[str, Any]], stop: str = "end_turn") -> dict[str, Any]:
    return {"output": {"message": {"role": "assistant", "content": content}}, "stopReason": stop,
            "usage": {"inputTokens": 7, "outputTokens": 3, "totalTokens": 10}, "metrics": {"latencyMs": 1}}


def _event(event_type: str, payload: dict[str, Any]) -> bytes:
    """One AWS event stream message, as Bedrock's ConverseStream sends it."""
    headers = b""
    for name, value in ((":event-type", event_type), (":content-type", "application/json"),
                        (":message-type", "event")):
        headers += bytes([len(name)]) + name.encode() + b"\x07" + struct.pack(">H", len(value)) + value.encode()
    body = json.dumps(payload).encode()
    prelude = struct.pack(">II", 16 + len(headers) + len(body), len(headers))
    message = prelude + struct.pack(">I", binascii.crc32(prelude)) + headers + body
    return message + struct.pack(">I", binascii.crc32(message))


def _bedrock(mock: respx.MockRouter) -> None:
    mock.get(f"{CONTROL}/inference-profiles", name="profiles").respond(json={"inferenceProfileSummaries": [
        {"inferenceProfileId": MODEL, "status": "ACTIVE"},
        {"inferenceProfileId": "us.retired", "status": "INACTIVE"}]})
    mock.get(f"{CONTROL}/foundation-models", name="foundation").respond(json={"modelSummaries": [
        {"modelId": "zai.glm-5", "modelLifecycle": {"status": "ACTIVE"}, "inferenceTypesSupported": ["ON_DEMAND"]},
        {"modelId": "anthropic.profile-only", "modelLifecycle": {"status": "ACTIVE"},
         "inferenceTypesSupported": ["INFERENCE_PROFILE"]}]})
    mock.post(CONVERSE, name="converse").respond(json=_converse([{"text": "ok"}]))


def _add_bedrock(c: Any) -> None:
    response = c.put(f"{P}/cloud/providers/bedrock",
                     json={"type": "bedrock_converse", "base_url": RUNTIME, "api_key": KEY})
    assert response.status_code == 201, response.text


def test_bedrock_lists_control_plane_models_and_answers_tool_calls(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        _add_bedrock(c)
        # The runtime serves no model list: the add probe and the catalog read the control plane with the key.
        assert mock["profiles"].calls.last.request.headers["authorization"] == f"Bearer {KEY}"
        models = c.get(f"{P}/cloud/providers/bedrock/models").json()["models"]
        assert [m["model_id"] for m in models] == [MODEL, "zai.glm-5"]

        configure(c, cloud={"provider_id": "bedrock", "model_id": MODEL})
        mock["converse"].respond(json=_converse(
            [{"toolUse": {"toolUseId": "t1", "name": "get_time", "input": {"tz": "UTC"}}}], "tool_use"))
        response = chat(c, "cloud-model", tools=TOOLS, max_tokens=500)
        assert response.status_code == 200
        choice = response.json()["choices"][0]
        assert choice["finish_reason"] == "tool_calls"
        assert choice["message"]["tool_calls"][0]["function"]["name"] == "get_time"
        assert json.loads(choice["message"]["tool_calls"][0]["function"]["arguments"]) == {"tz": "UTC"}
        request = mock["converse"].calls.last.request
        assert request.headers["authorization"] == f"Bearer {KEY}"
        body = sent(mock["converse"])[-1]
        assert body["inferenceConfig"]["maxTokens"] == 500
        assert body["toolConfig"]["tools"][0]["toolSpec"]["name"] == "get_time"


def test_bedrock_catalog_entry_is_added_with_only_a_key(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        added = c.put(f"{P}/cloud/providers/amazon-bedrock-us-west-2", json={"api_key": KEY})
        assert added.status_code == 201, added.text
        assert (added.json()["type"], added.json()["base_url"], added.json()["catalog_id"]) == (
            "bedrock_converse", RUNTIME, "amazon-bedrock-us-west-2")
        assert mock["profiles"].calls.last.request.headers["authorization"] == f"Bearer {KEY}"

        configure(c, cloud={"provider_id": "amazon-bedrock-us-west-2", "model_id": MODEL})
        assert chat(c, "cloud-model").status_code == 200
        assert mock["converse"].calls.last.request.headers["authorization"] == f"Bearer {KEY}"


def test_bedrock_stream_relays_chat_chunks_with_usage(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        _add_bedrock(c)
        configure(c, cloud={"provider_id": "bedrock", "model_id": MODEL})
        events = b"".join([
            _event("messageStart", {"role": "assistant"}),
            _event("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "hel"}}),
            _event("contentBlockDelta", {"contentBlockIndex": 0, "delta": {"text": "lo"}}),
            _event("contentBlockStop", {"contentBlockIndex": 0}),
            _event("messageStop", {"stopReason": "end_turn"}),
            _event("metadata", {"usage": {"inputTokens": 7, "outputTokens": 2, "totalTokens": 9},
                                "metrics": {"latencyMs": 1}}),
        ])
        mock.post(f"{RUNTIME}/model/{MODEL}/converse-stream").respond(
            content=events, headers={"content-type": "application/vnd.amazon.eventstream"})
        with c.stream("POST", "/v1/chat/completions", json={
                "model": "cloud-model", "stream": True, "messages": [{"role": "user", "content": "hi"}]}) as r:
            assert r.status_code == 200
            lines = [line for line in r.iter_lines() if line.startswith("data: ")]
        assert lines[-1] == "data: [DONE]"
        chunks = [json.loads(line[6:]) for line in lines[:-1]]
        text = "".join(ch["choices"][0]["delta"].get("content") or "" for ch in chunks if ch.get("choices"))
        assert text == "hello"
        assert [ch["usage"]["completion_tokens"] for ch in chunks if ch.get("usage")][-1] == 2


def test_bedrock_never_drops_tools_for_a_model_litellm_does_not_know(tmp_path: Path) -> None:
    unknown = "vendor.new-model-v1"
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        mock["profiles"].respond(json={"inferenceProfileSummaries": [{"inferenceProfileId": unknown,
                                                                       "status": "ACTIVE"}]})
        route = mock.post(f"{RUNTIME}/model/{unknown}/converse").respond(json=_converse([{"text": "ok"}]))
        _add_bedrock(c)
        configure(c, cloud={"provider_id": "bedrock", "model_id": unknown})
        assert chat(c, "cloud-model", tools=TOOLS, tool_choice="auto").status_code == 200
        assert sent(route)[-1]["toolConfig"]["tools"][0]["toolSpec"]["name"] == "get_time"


@pytest.mark.parametrize(("status", "code", "http"), [(400, "upstream_rejected", 400), (403, "upstream_auth", 502)])
def test_bedrock_errors_map_to_router_codes_without_upstream_text(tmp_path: Path, status: int, code: str,
                                                                  http: int) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        _add_bedrock(c)
        configure(c, cloud={"provider_id": "bedrock", "model_id": MODEL})
        mock["converse"].respond(status, json={"message": "secret upstream detail"})
        response = chat(c, "cloud-model")
        assert (response.status_code, error_code(response)) == (http, code)
        assert "secret upstream detail" not in response.text


@pytest.mark.parametrize(("failure", "http", "code"), [
    (httpx.ConnectTimeout("slow"), 502, "upstream_unavailable"),
    (httpx.ReadTimeout("slow"), 504, "upstream_timeout"),
    (httpx.ConnectError("refused"), 502, "upstream_unavailable"),
])
def test_bedrock_catalog_transport_failures_map_to_router_codes_and_are_logged(
        tmp_path: Path, caplog: pytest.LogCaptureFixture, failure: Exception, http: int, code: str) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        _add_bedrock(c)
        mock["profiles"].mock(side_effect=failure)
        caplog.set_level(logging.INFO)
        response = c.get(f"{P}/cloud/providers/bedrock/models")
        assert (response.status_code, error_code(response)) == (http, code)
        assert f"upstream.transport_failed upstream_id=bedrock error_type={type(failure).__name__}" in caplog.text


@pytest.mark.parametrize(("failure", "http", "code"), [
    (httpx.ConnectTimeout("slow"), 502, "upstream_unavailable"),
    (httpx.ReadTimeout("slow"), 504, "upstream_timeout"),
])
def test_bedrock_chat_connect_timeout_is_unreachable_not_a_provider_timeout(
        tmp_path: Path, failure: Exception, http: int, code: str) -> None:
    # OpenCode does not retry upstream_timeout; a connect timeout never reached the provider, so a retry is safe.
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        _add_bedrock(c)
        configure(c, cloud={"provider_id": "bedrock", "model_id": MODEL})
        mock["converse"].mock(side_effect=failure)
        response = chat(c, "cloud-model")
        assert (response.status_code, error_code(response)) == (http, code)
        assert mock["converse"].calls.last.request.extensions["timeout"]["connect"] == TIMEOUTS.connect


def test_bedrock_requires_a_runtime_address_and_a_key(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _bedrock(mock)
        wrong = c.put(f"{P}/cloud/providers/bedrock",
                      json={"type": "bedrock_converse", "base_url": "https://bedrock.example.com", "api_key": KEY})
        assert (wrong.status_code, error_code(wrong)) == (422, "invalid_request")
        mock["profiles"].respond(403)
        rejected = c.put(f"{P}/cloud/providers/bedrock",
                         json={"type": "bedrock_converse", "base_url": RUNTIME, "api_key": "wrong"})
        assert (rejected.status_code, error_code(rejected)) == (424, "upstream_probe_failed")
        assert c.get(f"{P}/cloud/providers").json()["providers"] == []


def test_responses_provider_sends_text_history_as_strings(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        mock.get(f"{RESPONSES_URL}/models").respond(json={"object": "list", "data": [{"id": "gpt-x"}]})
        route = mock.post(f"{RESPONSES_URL}/responses", name="responses").respond(json={
            "id": "r1", "object": "response", "created_at": 0, "status": "completed", "model": "gpt-x",
            "output": [{"type": "message", "id": "m1", "role": "assistant", "status": "completed",
                        "content": [{"type": "output_text", "text": "it is 03:00", "annotations": []}]}],
            "usage": {"input_tokens": 9, "output_tokens": 4, "total_tokens": 13}})
        added = c.put(f"{P}/cloud/providers/acme",
                      json={"type": "openai_responses", "base_url": RESPONSES_URL, "api_key": KEY})
        assert added.status_code == 201, added.text
        configure(c, cloud={"provider_id": "acme", "model_id": "gpt-x"})
        response = chat(c, "cloud-model", messages=TOOL_TURN, tools=TOOLS, max_tokens=300)
        assert response.status_code == 200
        assert response.json()["choices"][0]["message"]["content"] == "it is 03:00"
        assert response.json()["usage"]["completion_tokens"] == 4
        body = sent(route)[-1]
        assert body["max_output_tokens"] == 300
        assert route.calls.last.request.headers["authorization"] == f"Bearer {KEY}"
        # Some Responses servers accept only strings here; LiteLLM sends lists of text parts by default.
        outputs = [item for item in body["input"] if item.get("type") == "function_call_output"]
        assert outputs == [{"type": "function_call_output", "call_id": "call_1", "output": "03:00"}]
        assistant = [item for item in body["input"] if item.get("role") == "assistant"]
        assert assistant == [{"type": "message", "role": "assistant", "content": "It is 03:00."}]


@pytest.mark.parametrize(("failure", "code"), [
    ({"type": "error", "code": "context_length_exceeded", "message": "SECRET", "param": None, "sequence_number": 3},
     "upstream_rejected"),
    ({"type": "response.failed", "sequence_number": 3, "response": {
        "id": "r1", "object": "response", "created_at": 0, "status": "failed", "model": "gpt-x", "output": [],
        "error": {"code": "server_error", "message": "SECRET"}}}, "upstream_unavailable"),
])
def test_responses_stream_error_event_ends_the_stream_without_upstream_text(tmp_path: Path, failure: dict[str, Any],
                                                                            code: str) -> None:
    response = {"id": "r1", "object": "response", "created_at": 0, "status": "in_progress", "model": "gpt-x",
                "output": []}
    events = [
        {"type": "response.created", "sequence_number": 0, "response": response},
        {"type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": {
            "type": "message", "id": "m1", "role": "assistant", "status": "in_progress", "content": []}},
        {"type": "response.output_text.delta", "sequence_number": 2, "item_id": "m1", "output_index": 0,
         "content_index": 0, "delta": "he"},
        failure,
    ]
    stream = b"".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode() for e in events)
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        mock.get(f"{RESPONSES_URL}/models").respond(json={"object": "list", "data": [{"id": "gpt-x"}]})
        added = c.put(f"{P}/cloud/providers/acme",
                      json={"type": "openai_responses", "base_url": RESPONSES_URL, "api_key": KEY})
        assert added.status_code == 201, added.text
        mock.post(f"{RESPONSES_URL}/responses", json__stream=False).respond(json={
            **response, "status": "completed", "output": [
                {"type": "message", "id": "m1", "role": "assistant", "status": "completed",
                 "content": [{"type": "output_text", "text": "ok", "annotations": []}]}]})
        mock.post(f"{RESPONSES_URL}/responses", json__stream=True).respond(
            content=stream, headers={"content-type": "text/event-stream"})
        configure(c, cloud={"provider_id": "acme", "model_id": "gpt-x"})
        with c.stream("POST", "/v1/chat/completions", json={
                "model": "cloud-model", "stream": True, "messages": [{"role": "user", "content": "hi"}]}) as r:
            assert r.status_code == 200
            body = r.read()
    *chunks, last = [line for line in body.split(b"\n\n") if line]
    assert json.loads(chunks[0][6:])["choices"][0]["delta"]["content"] == "he"
    assert json.loads(last[6:])["error"]["code"] == code
    assert b"SECRET" not in body
