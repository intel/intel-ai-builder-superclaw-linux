# SPDX-License-Identifier: Apache-2.0
"""Model settings: probe then save, apply, startup apply and removed upstreams."""
from __future__ import annotations

import asyncio
import copy
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Iterator

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.routing.kalm import KALM

from .support import (
    BOTH_SETTINGS,
    CLOUD_SETTINGS,
    CLOUD_URL,
    COMPLETION,
    CONFIG,
    LOCAL_SETTINGS,
    LOCAL_URL,
    P,
    app,
    chat,
    configure,
    embedding_body,
    error_code,
    save,
    sent,
    upstream_mock,
    wait_for_kalm,
)

INITIAL = {"local": None, "cloud": None, "routing_balance": 0.7}
PROBE = {"messages": [{"role": "user", "content": "."}], "max_tokens": 1, "stream": False}
TOOL = {"type": "function", "function": {"name": "probe", "description": "Unused.",
                                         "parameters": {"type": "object", "properties": {}}}}
# A cloud model is probed with a tool, then once streaming (upstreams/shapes.py).
CLOUD_PROBES = [{**PROBE, "tools": [TOOL]}, {**PROBE, "tools": [TOOL], "stream": True,
                                              "stream_options": {"include_usage": True}}]


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        yield router


@pytest.fixture
def client(tmp_path: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    with app(tmp_path / "lrm") as c:
        wait_for_kalm(c)
        yield c


def _settings(c: TestClient) -> dict[str, Any]:
    return dict(c.get(f"{P}/model-settings").json())


def _probe_calls(mock: respx.MockRouter) -> list[tuple[str, dict[str, Any]]]:
    return [(name, body) for name in ("local_probe", "cloud_probe", "other_probe") for body in sent(mock[name])]


# Probe, then save

def test_selecting_local_and_cloud_probes_both_then_saves(client: TestClient, mock: respx.MockRouter) -> None:
    order: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        order.append(request.url.host)
        return httpx.Response(200, json={"choices": []})

    mock["local_probe"].side_effect = mock["cloud_probe"].side_effect = answer
    state = save(client, local={"model_id": "qwen"}, cloud={"provider_id": "minimax", "model_id": "big"})
    assert state == {
        "pending": True, "effective": INITIAL,
        "saved": {"local": {"model_id": "qwen", "reasoning_effort": "model_default"}, "cloud": {"provider_id": "minimax", "model_id": "big", "reasoning_effort": "model_default"},
                  "routing_balance": 0.7},
        "aliases": [
            {"alias": "local-model", "status": "model_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "cloud-model", "status": "model_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "auto", "status": "auto_route_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
        ],
    }
    assert order == ["local.test", "cloud.test", "cloud.test"]  # local first
    assert sent(mock["local_probe"]) == [{"model": "qwen", **PROBE}]
    assert sent(mock["cloud_probe"]) == [{"model": "big", **body} for body in CLOUD_PROBES]


def test_partial_updates_keep_other_fields_and_saving_the_same_value_probes_again(
        client: TestClient, mock: respx.MockRouter) -> None:
    save(client, **BOTH_SETTINGS)
    state = save(client, local={"model_id": "qwen"})
    assert state["saved"]["cloud"] == {**CLOUD_SETTINGS["cloud"], "reasoning_effort": "model_default"}
    assert client.get(f"{P}/model-info").json()["saved_revision"] == 2
    assert mock["local_probe"].call_count == 2
    state = save(client, cloud=None)
    assert state["saved"] == {"local": {"model_id": "qwen", "reasoning_effort": "model_default"}, "cloud": None, "routing_balance": 0.7}


def test_public_aliases_use_effective_settings_and_saved_is_a_patch_body(
        client: TestClient, mock: respx.MockRouter) -> None:
    configure(client, **BOTH_SETTINGS)
    calls = len(mock.calls)
    view = _settings(client)
    assert view["aliases"] == [
        {"alias": "local-model", "status": "ready", "context": 32768, "reasoning_effort": "model_default", "reasoning_efforts": ["model_default"]},
        {"alias": "cloud-model", "status": "ready", "context": 524288, "reasoning_effort": "model_default", "reasoning_efforts": ["model_default"]},
        {"alias": "auto", "status": "ready", "context": 32768, "reasoning_effort": None, "reasoning_efforts": None},
    ]
    assert len(mock.calls) == calls
    assert save(client, **view["saved"]) == view
    assert mock["local_probe"].call_count == 2 and mock["cloud_probe"].call_count == 2 * len(CLOUD_PROBES)
    pending = save(client, local=None)
    assert pending["pending"] and pending["aliases"] == view["aliases"]
    info = client.post(f"{P}/model-settings/apply").json()
    after = _settings(client)
    assert after["aliases"] == [
        {"alias": "local-model", "status": "model_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
        {"alias": "cloud-model", "status": "ready", "context": 524288, "reasoning_effort": "model_default", "reasoning_efforts": ["model_default"]},
        {"alias": "auto", "status": "auto_route_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
    ]
    assert info["contract_version"] == 1 and (info["saved_revision"], info["effective_revision"]) == (3, 2)


def test_patch_response_keeps_one_snapshot_when_apply_finishes_during_embedding_probe(
        client: TestClient, mock: respx.MockRouter) -> None:
    entered, release = threading.Event(), threading.Event()

    async def hold_probe(_request: httpx.Request) -> httpx.Response:
        entered.set()
        await asyncio.to_thread(release.wait, 5)
        return httpx.Response(200, json=embedding_body())

    mock["kalm"].side_effect = hold_probe
    with ThreadPoolExecutor(max_workers=1) as pool:
        saving = pool.submit(save, client, **LOCAL_SETTINGS)
        try:
            assert entered.wait(5)
            applied = client.post(f"{P}/model-settings/apply").json()
            assert applied["aliases"][0]["status"] == "ready"
        finally:
            release.set()
        response = saving.result(timeout=5)
    assert response["pending"] is True and response["effective"] == INITIAL
    assert response["aliases"][0] == {"alias": "local-model", "status": "model_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None}
    current = _settings(client)
    assert current["pending"] is False and current["aliases"][0]["context"] == 32768


@pytest.mark.parametrize(("failing", "role"), [("local_probe", "local"), ("cloud_probe", "cloud")])
@pytest.mark.parametrize("failure", [httpx.Response(500), httpx.Response(200, json={"no": "choices"}),
                                     httpx.ConnectError("refused")])
def test_failed_probe_leaves_settings_unchanged(client: TestClient, mock: respx.MockRouter, failing: str,
                                                role: str, failure: Any) -> None:
    before = _settings(client)
    if isinstance(failure, Exception):
        mock[failing].side_effect = failure
    else:
        mock[failing].return_value = failure
    response = client.patch(f"{P}/model-settings", json={**BOTH_SETTINGS, "routing_balance": 0.2})
    assert response.status_code == 424 and error_code(response) == "model_probe_failed"
    assert f"The {role} model" in response.json()["error"]["message"]
    assert _settings(client) == before


def test_probes_that_each_succeed_but_overrun_the_callers_deadline_save_nothing(
        client: TestClient, mock: respx.MockRouter, caplog: pytest.LogCaptureFixture) -> None:
    async def slow(_request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.15)
        return httpx.Response(200, json={"choices": []})

    # Every probe answers within model_probe; only their sum passes the deadline the caller sent.
    mock["local_probe"].side_effect = mock["cloud_probe"].side_effect = slow
    before = _settings(client)
    response = client.patch(f"{P}/model-settings", json=BOTH_SETTINGS, headers={"x-lrm-deadline-ms": "250"})
    assert (response.status_code, error_code(response)) == (504, "model_probe_timeout")
    assert "the settings are unchanged" in response.json()["error"]["message"]
    assert any(r.getMessage().startswith("model_settings.probe_timed_out") for r in caplog.records)
    # Nothing lands later either: the probes were cancelled with the request.
    time.sleep(0.5)
    assert _settings(client) == before
    assert client.get(f"{P}/model-info").json()["saved_revision"] == 0
    mock["local_probe"].side_effect = mock["cloud_probe"].side_effect = None
    ok = client.patch(f"{P}/model-settings", json=BOTH_SETTINGS, headers={"x-lrm-deadline-ms": "10000"})
    assert ok.status_code == 200 and ok.json()["saved"]["local"]["model_id"] == "qwen"


@pytest.mark.parametrize("value", ["0", "-5", "1.5", "abc", "", "1" * 13])
def test_a_malformed_deadline_is_refused_before_any_probe(client: TestClient, mock: respx.MockRouter,
                                                          value: str) -> None:
    calls = len(mock.calls)
    response = client.patch(f"{P}/model-settings", json=LOCAL_SETTINGS, headers={"x-lrm-deadline-ms": value})
    assert (response.status_code, error_code(response)) == (422, "invalid_request")
    assert len(mock.calls) == calls


def test_balance_and_clearing_need_no_upstream(client: TestClient, mock: respx.MockRouter) -> None:
    calls = len(mock.calls)
    assert save(client, routing_balance=0)["saved"]["routing_balance"] == 0
    assert save(client, local=None, cloud=None, routing_balance=1)["saved"] == \
        {"local": None, "cloud": None, "routing_balance": 1}
    assert len(mock.calls) == calls


@pytest.mark.parametrize(("changes", "status", "code"), [
    ({"local": {"model_id": "emb"}}, 422, "model_not_selectable"),
    ({"local": {"model_id": KALM.model_id}}, 422, "model_not_selectable"),
    ({"local": {"model_id": "unlisted"}}, 422, "context_window_required"),  # local has no default window
    ({"cloud": {"provider_id": "minimax", "model_id": "tiny"}}, 422, "context_window_required"),
    ({"cloud": {"provider_id": "other", "model_id": "any"}}, 422, "context_window_required"),
    ({"cloud": {"provider_id": "absent", "model_id": "big"}}, 424, "provider_not_configured"),
    ({"cloud": {"provider_id": "local", "model_id": "qwen"}}, 424, "provider_not_configured"),
    # An invalid cloud choice fails the whole update, valid local included.
    ({"local": {"model_id": "qwen"}, "cloud": {"provider_id": "absent", "model_id": "big"}}, 424,
     "provider_not_configured"),
])
def test_unselectable_models_are_refused_before_any_probe(client: TestClient, mock: respx.MockRouter,
                                                          changes: dict[str, Any], status: int, code: str) -> None:
    response = client.patch(f"{P}/model-settings", json=changes)
    assert (response.status_code, error_code(response)) == (status, code)
    assert not _probe_calls(mock)
    assert client.get(f"{P}/model-info").json()["saved_revision"] == 0


def test_without_local_local_cannot_be_selected(tmp_path: Path, mock: respx.MockRouter) -> None:
    config = {k: v for k, v in CONFIG.items() if k != "local"}
    with app(tmp_path / "lrm", config) as c:
        response = c.patch(f"{P}/model-settings", json=LOCAL_SETTINGS)
    assert (response.status_code, error_code(response)) == (424, "provider_not_configured")


@pytest.mark.parametrize("body", [
    {}, {"routing_balance": None}, {"routing_balance": 1.5}, {"routing_balance": "0.5"}, {"cloud_model_id": "big"},
    {"local_model_id": "qwen"}, {"local": {"model_id": ""}}, {"local": {}}, {"local": "qwen"},
    {"cloud": {"provider_id": "minimax"}}, {"local": {"model_id": "qwen"}, "owner": "x"},
    ["local_model_id"], "qwen", None,
])
def test_malformed_update_is_422(client: TestClient, body: Any) -> None:
    response = client.patch(f"{P}/model-settings", json=body)
    assert (response.status_code, error_code(response)) == (422, "invalid_request")


def test_undeclared_model_takes_the_upstream_default_window(client: TestClient) -> None:
    configure(client, cloud={"provider_id": "minimax", "model_id": "unlisted"})
    cloud = client.get(f"{P}/model-info").json()["aliases"][1]
    assert cloud["status"] == "ready"
    assert (cloud["window"]["context"], cloud["window"]["tokenizer"]) == (196608, "unknown")


@pytest.mark.parametrize("answer, vision", [
    (httpx.Response(200, json={"choices": []}), True),
    (httpx.Response(400, json={"error": {"message": "/models/m/ is not a multimodal model"}}), False),
    # OpenRouter, when no endpoint of the model takes images.
    (httpx.Response(404, json={"error": {"message": "No endpoints found that support image input"}}), False),
    (httpx.Response(500, json={"error": {"message": "image input is not supported"}}), False),
    # A refusal that does not say so may be about this probe; calling the model text-only would drop every image.
    (httpx.Response(400, json={"error": {"message": "image too small"}}), None),
    (httpx.Response(404), None),
    (httpx.Response(500), None),
    (httpx.Response(429), None),
    (httpx.Response(200, content=b"<html>"), None),
])
def test_saving_a_model_probes_its_image_input_and_model_info_reports_it_once_effective(
        client: TestClient, mock: respx.MockRouter, answer: httpx.Response, vision: bool | None) -> None:
    mock["cloud_vision_probe"].return_value = answer
    save(client, **BOTH_SETTINGS)  # the result never fails the save
    assert [a["vision"] for a in client.get(f"{P}/model-info").json()["aliases"]] == [None, None, None]
    info = client.post(f"{P}/model-settings/apply").json()
    # auto stays unknown: its two models may differ.
    assert [a["vision"] for a in info["aliases"]] == [True, vision, None]
    probe = sent(mock["cloud_vision_probe"])[0]
    assert probe["model"] == "big" and probe["messages"][0]["content"][1]["image_url"]["url"].startswith(
        "data:image/png;base64,")
    # Saving another field keeps the result.
    configure(client, routing_balance=0.3)
    assert [a["vision"] for a in client.get(f"{P}/model-info").json()["aliases"]] == [True, vision, None]


def test_setting_local_probes_kalm_again_without_affecting_the_save(
        tmp_path: Path, mock: respx.MockRouter) -> None:
    mock["kalm"].return_value = httpx.Response(404)
    with app(tmp_path / "lrm") as c:
        assert wait_for_kalm(c) == "unavailable"
        save(c, routing_balance=0.3)
        save(c, cloud=CLOUD_SETTINGS["cloud"])
        assert mock["kalm"].call_count == 1  # neither balance nor cloud probes KaLM
        assert save(c, **LOCAL_SETTINGS)["saved"]["local"] == {"model_id": "qwen", "reasoning_effort": "model_default"}  # saved although KaLM fails
        assert mock["kalm"].call_count == 2 and wait_for_kalm(c) == "unavailable"
        mock["kalm"].return_value = httpx.Response(200, json=embedding_body())  # the local came up late
        save(c, **LOCAL_SETTINGS)
        assert c.get(f"{P}/local").json()["routing_embedding_status"] == "available"


def test_a_slow_startup_probe_cannot_overwrite_the_settings_probe(tmp_path: Path, mock: respx.MockRouter) -> None:
    async def slow(_request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.5)
        return httpx.Response(404)

    mock["kalm"].side_effect = slow
    with app(tmp_path / "lrm") as c:
        mock["kalm"].side_effect = None
        mock["kalm"].return_value = httpx.Response(200, json=embedding_body())
        save(c, **LOCAL_SETTINGS)
        assert wait_for_kalm(c) == "available"


# Apply saved settings

def test_requests_use_the_effective_settings_until_apply(client: TestClient, mock: respx.MockRouter) -> None:
    local = mock.post(f"{LOCAL_URL}/chat/completions").respond(json=COMPLETION)
    save(client, **LOCAL_SETTINGS)
    response = chat(client)
    assert (response.status_code, error_code(response)) == (424, "model_not_configured")
    assert not local.called
    state = client.post(f"{P}/model-settings/apply").json()
    assert state["pending"] is False and state == client.get(f"{P}/model-info").json()
    assert "saved" not in state and "effective" not in state
    assert (state["saved_revision"], state["effective_revision"]) == (1, 1)
    response = chat(client)
    assert response.status_code == 200 and response.headers["x-lrm-config-revision"] == "1"
    assert sent(local)[-1]["model"] == "qwen"


def test_last_save_wins_and_apply_is_idempotent(client: TestClient, mock: respx.MockRouter) -> None:
    save(client, routing_balance=0.1)
    save(client, routing_balance=0.9)
    first = client.post(f"{P}/model-settings/apply").json()
    assert _settings(client)["effective"]["routing_balance"] == 0.9 and first["effective_revision"] == 1
    second = client.post(f"{P}/model-settings/apply")
    assert second.status_code == 200 and second.json() == first
    assert client.get(f"{P}/model-info").json()["pending"] is False


def test_saving_the_effective_values_again_is_not_pending(client: TestClient) -> None:
    configure(client, routing_balance=0.4)
    state = save(client, routing_balance=0.4)
    assert state["pending"] is False
    info = client.get(f"{P}/model-info").json()
    assert (info["saved_revision"], info["effective_revision"]) == (2, 1)


def test_a_request_in_flight_keeps_its_snapshot_across_apply(client: TestClient, mock: respx.MockRouter) -> None:
    configure(client, **BOTH_SETTINGS)
    save(client, local=None)

    def apply_then_answer(_request: httpx.Request) -> httpx.Response:
        client.app.state.store.apply()  # type: ignore[attr-defined]  # Runtime applies while the call waits
        return httpx.Response(200, json=COMPLETION)

    local = mock.post(f"{LOCAL_URL}/chat/completions").mock(side_effect=apply_then_answer)
    response = chat(client)
    assert response.status_code == 200
    assert response.headers["x-lrm-config-revision"] == "1" and sent(local)[0]["model"] == "qwen"
    after = chat(client)
    assert (after.status_code, error_code(after)) == (424, "model_not_configured")
    assert client.get(f"{P}/model-info").json()["effective_revision"] == 2


def test_apply_storage_failure_is_503(client: TestClient) -> None:
    client.app.state.store.close()  # type: ignore[attr-defined]
    response = client.post(f"{P}/model-settings/apply")
    assert (response.status_code, error_code(response)) == (503, "storage_unavailable")


# Restart

def test_saved_settings_become_effective_on_restart(tmp_path: Path, mock: respx.MockRouter) -> None:
    with app(tmp_path / "lrm") as c:
        configure(c, routing_balance=0.2)
        save(c, **BOTH_SETTINGS)
    for _ in range(2):  # a second restart has nothing pending and changes nothing
        with app(tmp_path / "lrm") as c:
            state = _settings(c)
            assert state["pending"] is False and state["effective"] == state["saved"]
            assert state["saved"]["local"] == {"model_id": "qwen", "reasoning_effort": "model_default"} and state["saved"]["routing_balance"] == 0.2
            info = c.get(f"{P}/model-info").json()
            assert (info["saved_revision"], info["effective_revision"]) == (2, 2)


def test_removed_upstream_is_reported_and_never_replaced(tmp_path: Path, mock: respx.MockRouter) -> None:
    with app(tmp_path / "lrm") as c:
        configure(c, **BOTH_SETTINGS)
    config = copy.deepcopy(CONFIG)
    config["cloud_providers"] = config["cloud_providers"][1:]
    cloud_chat = mock.post(f"{CLOUD_URL}/chat/completions").respond(json=COMPLETION)
    local_chat = mock.post(f"{LOCAL_URL}/chat/completions").respond(json=COMPLETION)
    with app(tmp_path / "lrm", config) as c:
        wait_for_kalm(c)
        statuses = [a["status"] for a in c.get(f"{P}/model-info").json()["aliases"]]
        assert statuses == ["ready", "upstream_not_configured", "upstream_not_configured"]
        public = c.get(f"{P}/model-settings").json()["aliases"]
        assert [a["status"] for a in public] == statuses
        assert [a["context"] for a in public] == [32768, None, None]
        for alias in ("cloud-model", "auto"):
            response = chat(c, alias)
            assert (response.status_code, error_code(response)) == (424, "provider_not_configured")
        assert c.get(f"{P}/model-settings").json()["effective"]["cloud"] == {**CLOUD_SETTINGS["cloud"], "reasoning_effort": "model_default"}
    assert not cloud_chat.called and not local_chat.called


def test_model_gone_from_the_local_is_an_upstream_error_without_fallback(
        client: TestClient, mock: respx.MockRouter) -> None:
    configure(client, **BOTH_SETTINGS)
    mock.post(f"{LOCAL_URL}/chat/completions").respond(404)
    cloud_chat = mock.post(f"{CLOUD_URL}/chat/completions").respond(json=COMPLETION)
    response = chat(client)
    assert (response.status_code, error_code(response)) == (502, "upstream_model_unavailable")
    assert not cloud_chat.called


@pytest.mark.parametrize("default_context", [None, 9216])
def test_public_aliases_report_unknown_windows_from_deployment_without_rejecting_startup(
        tmp_path: Path, mock: respx.MockRouter, default_context: int | None) -> None:
    with app(tmp_path / "lrm") as c:
        configure(c, **BOTH_SETTINGS)
    config = copy.deepcopy(CONFIG)
    config["local"]["models"] = {}
    if default_context is not None:
        config["local"]["default_chat_model"] = {"context": default_context, "tokenizer": "unknown"}
    with app(tmp_path / "lrm", config) as c:
        wait_for_kalm(c)
        calls = len(mock.calls)
        view = _settings(c)
        assert view["pending"] is False and view["saved"]["local"] == {"model_id": "qwen", "reasoning_effort": "model_default"}
        assert view["aliases"] == [
            {"alias": "local-model", "status": "context_window_unknown", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "cloud-model", "status": "ready", "context": 524288, "reasoning_effort": "model_default", "reasoning_efforts": ["model_default"]},
            {"alias": "auto", "status": "context_window_unknown", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
        ]
        assert c.get(f"{P}/local").json()["default_context"] == default_context
        assert len(mock.calls) == calls
