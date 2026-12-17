# SPDX-License-Identifier: Apache-2.0
"""Reasoning effort probes, saved defaults, and upstream request encoding."""
from __future__ import annotations

from pathlib import Path
from typing import Any, Callable, Iterator

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.routing import reasoning

from .support import (
    BOTH_SETTINGS,
    CLOUD_URL,
    COMPLETION,
    LOCAL_URL,
    P,
    FakeScorer,
    app,
    chat,
    configure,
    error_code,
    save,
    sent,
    upstream_mock,
    wait_for_kalm,
)

Accept = Callable[[dict[str, Any]], bool]


def _effort_upstream(mock: respx.MockRouter, name: str, accept: Accept) -> None:
    """Answer the reasoning effort probes of ``name`` ("local" or "cloud") with 200 when ``accept`` holds. A shape
    probe that falls through to this route (it carries the probe tool) is answered 200."""
    def answer(request: httpx.Request) -> httpx.Response:
        import json
        body = json.loads(request.content)
        if body.get("tools"):
            return httpx.Response(200, json={"choices": []})
        return httpx.Response(200, json=COMPLETION) if accept(body) else httpx.Response(
            400, json={"error": {"message": "unsupported parameter"}})
    mock[f"{name}_effort_probe"].side_effect = answer


def _efforts(view: dict[str, Any], alias: str) -> tuple[Any, Any]:
    item = next(a for a in view["aliases"] if a["alias"] == alias)
    return item["reasoning_effort"], item["reasoning_efforts"]


def _probes(mock: respx.MockRouter, name: str) -> list[dict[str, Any]]:
    return [b for b in sent(mock[f"{name}_effort_probe"]) if not b.get("tools")]


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        yield router


@pytest.fixture
def client(tmp_path: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    with app(tmp_path / "lrm") as c:
        wait_for_kalm(c)
        yield c


# --- save -----------------------------------------------------------------------------------------------------


def test_accepted_efforts_are_reported_in_order(client: TestClient, mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "cloud", lambda b: b.get("reasoning_effort") in ("low", "high"))
    view = configure(client, cloud={"provider_id": "minimax", "model_id": "big"})
    assert _efforts(view, "cloud-model") == ("model_default", ["model_default", "low", "high"])
    assert _efforts(view, "auto") == (None, None)
    info = client.get(f"{P}/model-info").json()
    cloud = next(a for a in info["aliases"] if a["alias"] == "cloud-model")
    assert (cloud["reasoning_effort"], cloud["reasoning_efforts"]) == ("model_default", ["model_default", "low", "high"])


def test_local_tries_enable_thinking_first_and_cloud_tries_only_effort_none(
        client: TestClient, mock: respx.MockRouter) -> None:
    def off_only(body: dict[str, Any]) -> bool:
        return body.get("chat_template_kwargs") == {"enable_thinking": False} or body.get("reasoning_effort") == "none"

    def ignores_template_kwargs(body: dict[str, Any]) -> bool:
        # A cloud provider that accepts and ignores chat_template_kwargs but refuses reasoning_effort "none".
        return body.get("reasoning_effort") != "none"

    _effort_upstream(mock, "local", off_only)
    _effort_upstream(mock, "cloud", ignores_template_kwargs)
    configure(client, **BOTH_SETTINGS)
    local_off = [b for b in _probes(mock, "local") if "reasoning_effort" not in b or b["reasoning_effort"] == "none"]
    cloud_off = [b for b in _probes(mock, "cloud") if "reasoning_effort" not in b or b["reasoning_effort"] == "none"]
    # The first accepted encoding wins: one off request for local; cloud never sends chat_template_kwargs.
    assert [("chat_template_kwargs" in b, b.get("reasoning_effort")) for b in local_off] == [(True, None)]
    assert [("chat_template_kwargs" in b, b.get("reasoning_effort")) for b in cloud_off] == [(False, "none")]
    state = client.app.state.store.settings().effective  # type: ignore[attr-defined]
    assert state.support("local") == {"off": "enable_thinking_false"}
    assert "off" not in state.support("cloud")
    assert state.efforts("cloud") == ["model_default", "low", "medium", "high"]


def test_unsupported_effort_is_refused_and_nothing_changes(client: TestClient, mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "local", lambda b: b.get("reasoning_effort") == "low")
    before = client.get(f"{P}/model-settings").json()
    response = client.patch(f"{P}/model-settings", json={"local": {"model_id": "qwen", "reasoning_effort": "high"}})
    assert (response.status_code, error_code(response)) == (422, "reasoning_effort_unsupported")
    assert client.get(f"{P}/model-settings").json() == before
    assert client.get(f"{P}/model-info").json()["saved_revision"] == 0
    saved = save(client, local={"model_id": "qwen", "reasoning_effort": "low"})
    assert saved["saved"]["local"] == {"model_id": "qwen", "reasoning_effort": "low"}


@pytest.mark.parametrize("failure", ["timeout", "server_error", "rate_limited"])
def test_an_inconclusive_cloud_probe_leaves_only_that_effort_unavailable_and_the_save_succeeds(
        client: TestClient, mock: respx.MockRouter, failure: str, caplog: pytest.LogCaptureFixture) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        import json
        body = json.loads(request.content)
        if body.get("tools"):
            return httpx.Response(200, json={"choices": []})
        if body.get("reasoning_effort") == "medium":
            if failure == "timeout":
                raise httpx.ReadTimeout("slow", request=request)
            return httpx.Response(503 if failure == "server_error" else 429)
        return httpx.Response(200, json=COMPLETION)
    mock["cloud_effort_probe"].side_effect = answer
    view = configure(client, cloud={"provider_id": "minimax", "model_id": "big"})
    assert _efforts(view, "cloud-model") == ("model_default", ["model_default", "off", "low", "high"])
    # Logged as inconclusive, not as refused, so an operator knows saving again may find it.
    assert any(r.getMessage().startswith("model.reasoning_inconclusive") and "efforts=medium" in r.getMessage()
               for r in caplog.records)


def test_local_probes_run_one_at_a_time_and_stop_at_the_first_inconclusive_one(
        client: TestClient, mock: respx.MockRouter) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        import json
        body = json.loads(request.content)
        return httpx.Response(503) if body.get("reasoning_effort") == "medium" else httpx.Response(200, json=COMPLETION)
    mock["local_effort_probe"].side_effect = answer
    view = configure(client, local={"model_id": "qwen"})
    # low, then medium (inconclusive); high and off are not sent to the busy server.
    assert [b.get("reasoning_effort") for b in _probes(mock, "local")] == ["low", "medium"]
    assert _efforts(view, "local-model") == ("model_default", ["model_default", "low"])


def test_a_refused_off_encoding_falls_through_but_an_inconclusive_one_is_not_a_refusal(
        client: TestClient, mock: respx.MockRouter, caplog: pytest.LogCaptureFixture) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        import json
        body = json.loads(request.content)
        if "chat_template_kwargs" in body:
            return httpx.Response(400, json={"error": {"message": "unsupported parameter"}})
        if body.get("reasoning_effort") == "none":
            return httpx.Response(503)
        return httpx.Response(200, json=COMPLETION)
    mock["local_effort_probe"].side_effect = answer
    view = configure(client, local={"model_id": "qwen"})
    assert _efforts(view, "local-model") == ("model_default", ["model_default", "low", "medium", "high"])
    assert any(r.getMessage().startswith("model.reasoning_inconclusive") and "efforts=off" in r.getMessage()
               for r in caplog.records)


def test_local_off_tries_its_second_encoding_after_an_inconclusive_first(
        client: TestClient, mock: respx.MockRouter) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        import json
        body = json.loads(request.content)
        if "chat_template_kwargs" in body:
            return httpx.Response(503)  # a server that fails only the template switch
        return httpx.Response(200, json=COMPLETION)
    mock["local_effort_probe"].side_effect = answer
    view = configure(client, local={"model_id": "qwen", "reasoning_effort": "off"})
    off = [b for b in _probes(mock, "local") if "chat_template_kwargs" in b or b.get("reasoning_effort") == "none"]
    assert [("chat_template_kwargs" in b, b.get("reasoning_effort")) for b in off] == [(True, None), (False, "none")]
    assert _efforts(view, "local-model") == ("off", ["model_default", "off", "low", "medium", "high"])
    state = client.app.state.store.settings().effective  # type: ignore[attr-defined]
    assert state.support("local")["off"] == "effort_none"


@pytest.mark.parametrize("status", [402, 409])
def test_a_4xx_other_than_400_or_422_does_not_refuse_an_effort(
        client: TestClient, mock: respx.MockRouter, status: int, caplog: pytest.LogCaptureFixture) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        import json
        body = json.loads(request.content)
        if body.get("tools"):
            return httpx.Response(200, json={"choices": []})
        if body.get("reasoning_effort") == "high":
            return httpx.Response(status, json={"error": {"message": "not about the parameter"}})
        return httpx.Response(200, json=COMPLETION)
    mock["cloud_effort_probe"].side_effect = answer
    view = configure(client, cloud={"provider_id": "minimax", "model_id": "big"})
    assert _efforts(view, "cloud-model") == ("model_default", ["model_default", "off", "low", "medium"])
    assert any(r.getMessage().startswith("model.reasoning_inconclusive") and "efforts=high" in r.getMessage()
               for r in caplog.records)


def test_effort_probes_use_a_thinking_budget_sized_output_limit(client: TestClient, mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "local", lambda b: True)
    _effort_upstream(mock, "cloud", lambda b: True)
    configure(client, **BOTH_SETTINGS)
    bodies = _probes(mock, "local") + _probes(mock, "cloud")
    assert len(bodies) == 8  # three levels and one off attempt per model, the first off encoding accepted
    assert {b["max_tokens"] for b in bodies} == {reasoning.PROBE_OUTPUT_TOKENS} == {8192}
    assert all("tools" not in b and b["stream"] is False for b in bodies)


def test_balance_only_keeps_efforts_and_clearing_a_model_drops_them(client: TestClient, mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "local", lambda b: True)
    configure(client, local={"model_id": "qwen", "reasoning_effort": "high"})
    probes = len(_probes(mock, "local"))
    view = configure(client, routing_balance=0.3)
    assert len(_probes(mock, "local")) == probes
    assert _efforts(view, "local-model") == ("high", ["model_default", "off", "low", "medium", "high"])
    view = configure(client, local=None)
    assert _efforts(view, "local-model") == (None, None)
    assert client.get(f"{P}/model-settings").json()["saved"]["local"] is None
    state = client.app.state.store.settings().saved  # type: ignore[attr-defined]
    assert (state.local_effort, state.local_support) == ("model_default", None)


def test_litellm_wire_without_reasoning_effort_offers_only_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from llmrouter_manager.upstreams import litellm_wire

    calls: list[str] = []
    monkeypatch.setattr(litellm_wire.LiteLLMWire, "supports_reasoning_effort", lambda self, model_id: calls.append(model_id) or False)
    monkeypatch.setattr(litellm_wire.LiteLLMWire, "complete", _never)
    runtime = "https://bedrock-runtime.us-west-2.amazonaws.com"
    with respx.mock(assert_all_called=False) as mock, app(tmp_path / "lrm", {"schema_version": 2}) as c:
        mock.get("https://bedrock.us-west-2.amazonaws.com/inference-profiles").respond(json={"inferenceProfileSummaries": []})
        mock.get("https://bedrock.us-west-2.amazonaws.com/foundation-models").respond(json={"modelSummaries": []})
        assert c.put(f"{P}/cloud/providers/aws", json={"base_url": runtime, "api_key": "k" * 20,
                                                        "default_context": 131072}).status_code == 201
        monkeypatch.setattr(litellm_wire.LiteLLMWire, "probe_chat_model", _answered)
        monkeypatch.setattr(litellm_wire.LiteLLMWire, "complete", _vision_answer)
        view = configure(c, cloud={"provider_id": "aws", "model_id": "mistral.mistral-large"})
    assert calls == ["mistral.mistral-large"]
    assert _efforts(view, "cloud-model") == ("model_default", ["model_default"])


async def _never(*args: Any, **kwargs: Any) -> bytes:
    raise AssertionError("no effort probe is sent when LiteLLM drops reasoning_effort")


async def _answered(*args: Any, **kwargs: Any) -> None:
    return None


async def _vision_answer(self: Any, client: Any, conn: Any, timeouts: Any, body: dict[str, Any]) -> bytes:
    # Only the image-input probe reaches complete(); an effort probe would carry reasoning_effort.
    assert "reasoning_effort" not in body and "chat_template_kwargs" not in body
    return b'{"choices": []}'


def test_litellm_reports_reasoning_effort_support_per_model() -> None:
    from llmrouter_manager.upstreams.litellm_wire import BEDROCK_CONVERSE

    assert BEDROCK_CONVERSE.supports_reasoning_effort("openai.gpt-oss-120b-1:0") is True
    assert BEDROCK_CONVERSE.supports_reasoning_effort("us.anthropic.claude-haiku-4-5-20251001-v1:0") is True
    assert BEDROCK_CONVERSE.supports_reasoning_effort("mistral.mistral-large-3-675b-instruct") is False


# --- data plane -------------------------------------------------------------------------------------------------


def _chat_route(mock: respx.MockRouter, url: str, name: str) -> respx.Route:
    return mock.route(method="POST", url=f"{url}/chat/completions", json__messages__0__content="hi",
                      name=name).respond(json=COMPLETION)


def test_requests_without_an_effort_use_the_serving_models_default(client: TestClient, mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "local", lambda b: True)
    _effort_upstream(mock, "cloud", lambda b: True)
    configure(client, local={"model_id": "qwen", "reasoning_effort": "low"},
              cloud={"provider_id": "minimax", "model_id": "big", "reasoning_effort": "high"})
    local = _chat_route(mock, LOCAL_URL, "local_chat")
    cloud = _chat_route(mock, CLOUD_URL, "cloud_chat")
    assert chat(client, "local-model").status_code == 200
    assert chat(client, "cloud-model").status_code == 200
    assert sent(local)[-1]["reasoning_effort"] == "low"
    assert sent(cloud)[-1]["reasoning_effort"] == "high"


@pytest.mark.parametrize(("balance", "route", "effort"), [(0.2, "local", "low"), (0.9, "cloud", "high")])
def test_auto_uses_the_default_of_the_model_it_routes_to(tmp_path: Path, mock: respx.MockRouter,
                                                         balance: float, route: str, effort: str) -> None:
    _effort_upstream(mock, "local", lambda b: True)
    _effort_upstream(mock, "cloud", lambda b: True)
    with app(tmp_path / "lrm", scorer=FakeScorer()) as c:
        wait_for_kalm(c)
        configure(c, local={"model_id": "qwen", "reasoning_effort": "low"},
                  cloud={"provider_id": "minimax", "model_id": "big", "reasoning_effort": "high"},
                  routing_balance=balance)
        local = _chat_route(mock, LOCAL_URL, "local_chat")
        cloud = _chat_route(mock, CLOUD_URL, "cloud_chat")
        response = chat(c, "auto")
        assert response.status_code == 200, response.text
        assert response.headers["x-lrm-routed-alias"] == f"{route}-model"
        target = local if route == "local" else cloud
        assert sent(target)[-1]["reasoning_effort"] == effort


def test_default_drops_and_off_sends_the_saved_encoding(client: TestClient, mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "local", lambda b: "chat_template_kwargs" in b or "reasoning_effort" in b)
    configure(client, local={"model_id": "qwen"})
    local = _chat_route(mock, LOCAL_URL, "local_chat")
    assert chat(client, reasoning_effort="model_default").status_code == 200
    assert "reasoning_effort" not in sent(local)[-1]
    assert chat(client, reasoning_effort="off", chat_template_kwargs={"foo": 1}).status_code == 200
    assert sent(local)[-1]["chat_template_kwargs"] == {"foo": 1, "enable_thinking": False}
    assert "reasoning_effort" not in sent(local)[-1]
    assert chat(client, reasoning_effort="medium").status_code == 200
    assert sent(local)[-1]["reasoning_effort"] == "medium"


def test_unavailable_and_invalid_efforts_are_refused_before_the_upstream(client: TestClient,
                                                                       mock: respx.MockRouter) -> None:
    _effort_upstream(mock, "local", lambda b: b.get("reasoning_effort") == "low")
    configure(client, local={"model_id": "qwen"})
    local = _chat_route(mock, LOCAL_URL, "local_chat")
    for effort in ("high", "xhigh", 3):
        response = chat(client, reasoning_effort=effort)
        assert (response.status_code, error_code(response)) == (400, "invalid_request"), effort
    assert not local.called


def test_apply_effort_writes_each_encoding() -> None:
    body: dict[str, Any] = {"reasoning_effort": "high", "chat_template_kwargs": {"x": 1}}
    reasoning.apply_effort(body, "model_default", {})
    assert body == {"chat_template_kwargs": {"x": 1}}
    reasoning.apply_effort(body, "off", {"off": reasoning.OFF_EFFORT_NONE})
    assert body["reasoning_effort"] == "none"
    body = {}
    reasoning.apply_effort(body, "low", {"low": reasoning.EFFORT})
    assert body == {"reasoning_effort": "low"}
