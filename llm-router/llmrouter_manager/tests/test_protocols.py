# SPDX-License-Identifier: Apache-2.0
"""How a cloud model is called, detected when it is saved (upstreams/shapes.py): the output-token field, whether
streams take stream_options, Chat Completions or Responses, and the type inferred from the provider's address."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Callable

import httpx
import pytest
import respx

from llmrouter_manager.upstreams.connection import UpstreamTimeouts

from .support import P, app, chat, configure, error_code, sent

EMPTY: dict[str, Any] = {"schema_version": 2}
URL = "https://acme.test/v1"
KEY = "sk-acme-1"
TIMEOUTS = UpstreamTimeouts(connect=1.0, first_token=10.0, stream_idle=5.0, model_probe=10.0)
COMPLETION = {"id": "c1", "object": "chat.completion", "created": 0, "model": "m", "choices": [
    {"index": 0, "message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4}}
EVENTS = b'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
RESPONSE = {"id": "r1", "object": "response", "created_at": 0, "status": "completed", "model": "m",
            "output": [{"type": "message", "id": "m1", "role": "assistant", "status": "completed",
                        "content": [{"type": "output_text", "text": "hi", "annotations": []}]}],
            "usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}}

pytestmark = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux store behavior")

Rule = Callable[[dict[str, Any]], int]


def _upstream(mock: respx.MockRouter, reject: Rule) -> respx.Route:
    """A Chat Completions upstream answering 200 unless ``reject`` returns a status for the request body."""
    mock.get(f"{URL}/models").respond(json={"object": "list", "data": [{"id": "m"}]})

    def answer(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        status = reject(body)
        if status:
            return httpx.Response(status, json={"error": {"message": "nope"}})
        if body.get("stream"):
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=EVENTS)
        return httpx.Response(200, json=COMPLETION)

    return mock.post(f"{URL}/chat/completions", name="chat").mock(side_effect=answer)


def _add(c: Any, **body: Any) -> dict[str, Any]:
    response = c.put(f"{P}/cloud/providers/acme", json={"base_url": URL, "api_key": KEY, **body})
    assert response.status_code == 201, response.text
    return dict(response.json())


def _effort_probe(body: dict[str, Any]) -> bool:
    """A reasoning effort probe: one "." message and no tools (Chat Completions or Responses)."""
    first = (body.get("messages") or body.get("input") or [{}])[0]
    content = first.get("content") if isinstance(first, dict) else None
    text = content if isinstance(content, str) else (content[0].get("text") if isinstance(content, list) and content else None)
    return text == "." and not body.get("tools")


def _real(route: respx.Route) -> list[dict[str, Any]]:
    """Requests that are not save probes (model probes carry the probe tool; effort probes are a bare ".")."""
    return [b for b in sent(route) if not _effort_probe(b) and
            not any(t.get("function", {}).get("name") == "probe" for t in b.get("tools", []))]


def test_a_model_refusing_max_tokens_gets_max_completion_tokens(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        route = _upstream(mock, lambda body: 400 if "max_tokens" in body else 0)
        assert _add(c)["type"] == "openai_compatible"
        configure(c, cloud={"provider_id": "acme", "model_id": "m"})
        assert chat(c, "cloud-model", max_tokens=100).status_code == 200
        assert chat(c, "cloud-model").status_code == 200  # no limit given: LRM's own cap
        assert [("max_tokens" in b, b.get("max_completion_tokens")) for b in _real(route)] == \
            [(False, 100), (False, 32768)]


def test_a_model_refusing_max_tokens_gets_effort_probes_with_max_completion_tokens(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        route = _upstream(mock, lambda body: 400 if "max_tokens" in body else 0)
        _add(c)
        view = configure(c, cloud={"provider_id": "acme", "model_id": "m"})
        cloud = next(a for a in view["aliases"] if a["alias"] == "cloud-model")
        assert cloud["reasoning_efforts"] == ["model_default", "off", "low", "medium", "high"]
        efforts = [b for b in sent(route) if _effort_probe(b)]
        assert efforts and all(b["max_completion_tokens"] == 8192 and "max_tokens" not in b for b in efforts)


def test_a_stream_refusing_stream_options_streams_without_it(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        route = _upstream(mock, lambda body: 400 if "stream_options" in body else 0)
        _add(c)
        configure(c, cloud={"provider_id": "acme", "model_id": "m"})
        response = chat(c, "cloud-model", stream=True)
        assert response.status_code == 200 and response.content == EVENTS
        assert "stream_options" not in _real(route)[-1]


def test_a_model_refusing_tools_on_chat_completions_uses_responses(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        route = _upstream(mock, lambda body: 400 if "tools" in body else 0)
        responses = mock.post(f"{URL}/responses", name="responses").respond(json=RESPONSE)
        _add(c)
        configure(c, cloud={"provider_id": "acme", "model_id": "m"})
        assert chat(c, "cloud-model").json()["choices"][0]["message"]["content"] == "hi"
        assert _real(route) == []
        probe, vision, real = [b for b in sent(responses) if not _effort_probe(b)]
        assert probe["tools"][0]["name"] == "probe"  # the Responses probe also proves tools are taken
        assert [part["type"] for part in vision["input"][0]["content"]] == ["input_text", "input_image"]
        assert real["input"][0]["content"][0]["text"] == "hi"


@pytest.mark.parametrize("status", [401, 402, 409, 429])
def test_only_a_refusal_tries_another_shape(tmp_path: Path, status: int) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        route = _upstream(mock, lambda body: 0)
        _add(c)
        route.side_effect = None
        route.return_value = httpx.Response(status)
        responses = mock.post(f"{URL}/responses").respond(json=RESPONSE)
        response = c.patch(f"{P}/model-settings", json={"cloud": {"provider_id": "acme", "model_id": "m"}})
        assert (response.status_code, error_code(response)) == (424, "model_probe_failed")
        assert route.call_count == 1 and not responses.called


def test_a_fixed_chat_type_never_falls_back_to_responses(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        _upstream(mock, lambda body: 400 if "tools" in body else 0)
        responses = mock.post(f"{URL}/responses").respond(json=RESPONSE)
        assert _add(c, type="openai_chat")["type"] == "openai_chat"
        response = c.patch(f"{P}/model-settings", json={"cloud": {"provider_id": "acme", "model_id": "m"}})
        assert (response.status_code, error_code(response)) == (424, "model_probe_failed")
        assert not responses.called


def test_after_a_restart_the_first_request_probes_the_model_once(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=False) as mock:
        route = _upstream(mock, lambda body: 400 if "max_tokens" in body else 0)
        with app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
            _add(c)
            configure(c, cloud={"provider_id": "acme", "model_id": "m"})
        # The image-input and effort probes run only when the model is saved; only shape probes carry the probe tool.
        def shape_probes() -> int:
            return sum(any(t.get("function", {}).get("name") == "probe" for t in b.get("tools", [])) and
                       not isinstance(b["messages"][0]["content"], list) for b in sent(route))
        probes = shape_probes()
        with app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
            for _ in range(2):
                assert chat(c, "cloud-model", max_tokens=10).status_code == 200
        assert shape_probes() == 2 * probes
        assert all("max_tokens" not in b for b in _real(route))


def test_the_type_follows_the_address_and_a_type_change_keeps_the_key(tmp_path: Path) -> None:
    runtime = "https://bedrock-runtime.us-west-2.amazonaws.com"
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", EMPTY, timeouts=TIMEOUTS) as c:
        mock.get("https://bedrock.us-west-2.amazonaws.com/inference-profiles").respond(
            json={"inferenceProfileSummaries": []})
        mock.get("https://bedrock.us-west-2.amazonaws.com/foundation-models").respond(json={"modelSummaries": []})
        bedrock = c.put(f"{P}/cloud/providers/aws", json={"base_url": runtime, "api_key": KEY})
        assert bedrock.status_code == 201 and bedrock.json()["type"] == "bedrock_converse"
        _upstream(mock, lambda body: 0)
        _add(c)
        changed = c.put(f"{P}/cloud/providers/acme", json={"type": "openai_responses", "base_url": URL})
        assert changed.status_code == 200
        assert (changed.json()["type"], changed.json()["key_status"]) == ("openai_responses", "configured")
        # An edit that names no type keeps the type set through the API.
        edited = c.put(f"{P}/cloud/providers/acme", json={"base_url": URL, "display_name": "Acme"})
        assert (edited.json()["type"], edited.json()["key_status"]) == ("openai_responses", "configured")
