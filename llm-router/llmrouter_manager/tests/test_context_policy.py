# SPDX-License-Identifier: Apache-2.0
"""Context policy through the data plane: compaction budgets, auto escalation and upstream overflow. test_chat
covers the basic compaction signal, image admission and the output allowance."""
from __future__ import annotations

from pathlib import Path
from typing import Any, Iterator

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.chat import context_policy as policy

from .support import (
    BOTH_SETTINGS,
    CLOUD_URL,
    COMPLETION,
    LOCAL_URL,
    app,
    chat,
    configure,
    error_code,
    sent,
    upstream_mock,
    wait_for_kalm,
)

LOCAL_USABLE = 32768 - 8192 - 1024
CLOUD_USABLE = 524288 - 8192 - 1024
OVERFLOW = {"error": {"message": "This model's maximum context length is 32768 tokens",
                      "type": "invalid_request_error", "code": "context_length_exceeded"}}


@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with upstream_mock() as router:
        router.post(f"{LOCAL_URL}/chat/completions", name="local_chat").respond(json=COMPLETION)
        router.post(f"{CLOUD_URL}/chat/completions", name="cloud_chat").respond(json=COMPLETION)
        yield router


@pytest.fixture
def client(tmp_path: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    with app(tmp_path / "lrm") as c:
        assert wait_for_kalm(c) == "available"
        # Balance 0 keeps auto on local without scoring, so only the context policy moves it to cloud.
        configure(c, **BOTH_SETTINGS, routing_balance=0)
        yield c


def ask(c: TestClient, alias: str = "local-model", *, estimate: int | None = None, agent: str | None = None,
        session: str | None = "s1", **body: Any) -> httpx.Response:
    headers = {}
    if session is not None:
        headers["superclaw-session"] = session
    if estimate is not None:
        headers["x-opencode-next-request-estimate"] = str(estimate)
    if agent is not None:
        headers["superclaw-agent"] = agent
    return chat(c, alias, headers=headers, **body)


def is_signal(response: httpx.Response) -> bool:
    return response.status_code == 400 and error_code(response) == "context_length_exceeded"


def test_runtime_estimate_raises_but_never_lowers_the_count() -> None:
    body = {"messages": [{"role": "user", "content": "x" * 6000}]}
    floor = policy.cheap_floor(body)
    exact = policy.count_prompt(body, None, 10**6)
    assert policy.count_prompt(body, floor - 1, 10**6) == exact
    assert policy.count_prompt(body, 50_000, 10**6) == 50_000
    assert policy.runtime_estimate(["12x"]) is None and policy.runtime_estimate(["1", "2"]) is None


def test_floor_over_every_window_skips_exact_counting(monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(_body: Any) -> int:
        raise AssertionError("exact counting should be skipped")

    monkeypatch.setattr(policy, "request_token_len", fail)
    body = {"messages": [{"role": "user", "content": "x" * 600_000}]}
    assert policy.count_prompt(body, None, LOCAL_USABLE) == policy.cheap_floor(body) > LOCAL_USABLE


def test_back_under_window_refunds_but_the_compaction_agent_does_not(client: TestClient) -> None:
    assert is_signal(ask(client, estimate=LOCAL_USABLE + 1))
    # The compaction agent's own request is small and must not refund the budget it is spending.
    assert ask(client, agent="compaction").status_code == 200
    assert is_signal(ask(client, estimate=LOCAL_USABLE + 1))
    assert ask(client, estimate=LOCAL_USABLE + 1).status_code == 200  # both compactions spent
    # Back under the window on the original agent's request: compaction worked, so the budget refills.
    assert ask(client, agent="build").status_code == 200
    assert is_signal(ask(client, estimate=LOCAL_USABLE + 1))


def test_a_model_change_resets_the_budget(client: TestClient, mock: respx.MockRouter) -> None:
    for _ in range(2):
        assert is_signal(ask(client, "cloud-model", estimate=CLOUD_USABLE + 1))
    configure(client, cloud={"provider_id": "minimax", "model_id": "other-big"})
    assert is_signal(ask(client, "cloud-model", estimate=CLOUD_USABLE + 1))
    assert not mock["cloud_chat"].called


def test_the_cloud_model_only_compacts(client: TestClient, mock: respx.MockRouter) -> None:
    assert is_signal(ask(client, "cloud-model", estimate=CLOUD_USABLE + 1))
    assert ask(client, "cloud-model", estimate=CLOUD_USABLE - 1).status_code == 200
    assert [body["model"] for body in sent(mock["cloud_chat"])] == ["big"]
    assert not mock["local_chat"].called


def test_auto_on_local_compacts_then_escalates(client: TestClient, mock: respx.MockRouter) -> None:
    assert is_signal(ask(client, "auto", estimate=LOCAL_USABLE + 1))
    assert is_signal(ask(client, "auto", estimate=LOCAL_USABLE + 1))
    response = ask(client, "auto", estimate=LOCAL_USABLE + 1)
    assert response.status_code == 200 and response.headers["x-lrm-routed-alias"] == "cloud-model"
    assert not mock["local_chat"].called and mock["cloud_chat"].call_count == 1


def test_auto_without_a_fresh_read_compacts_first(client: TestClient, mock: respx.MockRouter) -> None:
    assert ask(client, "auto", estimate=LOCAL_USABLE - 1_000).status_code == 200
    assert is_signal(ask(client, "auto", estimate=LOCAL_USABLE + 1_000))
    assert mock["local_chat"].call_count == 1 and not mock["cloud_chat"].called


def test_after_a_fresh_read_auto_stays_on_cloud(client: TestClient, mock: respx.MockRouter) -> None:
    assert ask(client, "auto", estimate=5_000).status_code == 200
    jump = ask(client, "auto", estimate=5_000 + policy.FRESH_READ_JUMP_TOKENS + LOCAL_USABLE)
    assert jump.headers["x-lrm-routed-alias"] == "cloud-model"
    # The read is still resident, so a request just over the local window stays on cloud.
    assert ask(client, "auto", estimate=LOCAL_USABLE + 2).headers["x-lrm-routed-alias"] == "cloud-model"
    assert mock["local_chat"].call_count == 1 and mock["cloud_chat"].call_count == 2


def test_an_escalated_request_rechecks_the_cloud_window(client: TestClient, mock: respx.MockRouter) -> None:
    assert ask(client, "auto", estimate=1_000).status_code == 200
    response = ask(client, "auto", estimate=CLOUD_USABLE + 1)
    assert is_signal(response) and response.headers["x-lrm-physical-model"] == "big"
    assert mock["local_chat"].call_count == 1 and not mock["cloud_chat"].called


@pytest.mark.parametrize(("status", "payload"), [
    (400, OVERFLOW), (413, {"error": "too large"}), (400, {"error": {"type": "exceed_context_size_error"}}),
])
def test_an_upstream_overflow_becomes_a_compaction_signal(client: TestClient, mock: respx.MockRouter, status: int,
                                                          payload: dict[str, Any]) -> None:
    mock["local_chat"].return_value = httpx.Response(status, json=payload)
    response = ask(client)
    assert is_signal(response) and "maximum context length" not in response.text


def test_a_streamed_upstream_overflow_becomes_a_compaction_signal(client: TestClient, mock: respx.MockRouter) -> None:
    mock["local_chat"].return_value = httpx.Response(400, json=OVERFLOW)
    assert is_signal(ask(client, stream=True))


def test_an_upstream_overflow_budget_refills_after_a_success(client: TestClient, mock: respx.MockRouter) -> None:
    mock["local_chat"].return_value = httpx.Response(400, json=OVERFLOW)
    for _ in range(2):
        assert is_signal(ask(client))
    assert error_code(ask(client)) == "context_compaction_exhausted"
    mock["local_chat"].return_value = httpx.Response(200, json=COMPLETION)
    assert ask(client).status_code == 200
    mock["local_chat"].return_value = httpx.Response(400, json=OVERFLOW)
    assert is_signal(ask(client))


def test_other_upstream_rejections_are_unchanged(client: TestClient, mock: respx.MockRouter) -> None:
    mock["local_chat"].return_value = httpx.Response(400, json={"error": {"message": "bad tool schema"}})
    assert error_code(ask(client)) == "upstream_rejected"
