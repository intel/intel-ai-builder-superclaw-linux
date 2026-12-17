# SPDX-License-Identifier: Apache-2.0
"""Upstreams, fakes and helpers shared by the single-user settings and data-plane tests."""
from __future__ import annotations

import base64
import json
import secrets
import time
from pathlib import Path
from typing import Any, Sequence

import httpx
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.app import build_instance_app
from llmrouter_manager.config.deployment import parse_deployment_config
from llmrouter_manager.routing.scorer import LocalMapping, ScorerLoader
from llmrouter_manager.upstreams.connection import UpstreamTimeouts
from llmrouter_manager.upstreams.local_slots import LocalSlots
from llmrouter_manager.upstreams.registry import UpstreamRegistry

P = "/llm-router/v1"
LOCAL_URL = "http://local.test/v1"
CLOUD_URL = "https://cloud.test/v1"
OTHER_URL = "https://other.test/v1"
CONFIG: dict[str, Any] = {
    "schema_version": 2,
    "local": {
        "base_url": LOCAL_URL,
        "models": {
            "qwen": {"kind": "chat", "context": 32768, "tokenizer": "org/qwen"},
            "emb": {"kind": "embedding", "context": 512, "dimensions": 768, "tokenizer": "org/emb"},
        },
    },
    "cloud_providers": [
        {"provider_id": "minimax", "type": "openai_compatible", "base_url": CLOUD_URL,
         "models": {"big": {"kind": "chat", "context": 524288, "tokenizer": "org/big"},
                    "tiny": {"kind": "chat", "context": 4096, "tokenizer": "org/tiny"}},
         "default_chat_model": {"context": 196608, "tokenizer": "unknown"}},
        {"provider_id": "other", "type": "openai_compatible", "base_url": OTHER_URL, "models": {}},
    ],
}
FAST = UpstreamTimeouts(connect=1.0, first_token=0.5, stream_idle=0.5, model_probe=1.0)
# Long enough that only a stop or a cancellation, never a timeout, ends a hanging upstream call.
SLOW = UpstreamTimeouts(connect=5.0, first_token=60.0, stream_idle=60.0)
COMPLETION = {"id": "c1", "object": "chat.completion", "choices": [
    {"index": 0, "message": {"role": "assistant", "content": "hello"}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4}}
LOCAL_SETTINGS = {"local": {"model_id": "qwen"}}
CLOUD_SETTINGS = {"cloud": {"provider_id": "minimax", "model_id": "big"}}
BOTH_SETTINGS = {**LOCAL_SETTINGS, **CLOUD_SETTINGS}


# Columns each forward step adds to model_settings, newest last; a test reaches format N by dropping the later ones.
_COLUMNS_ADDED = {7: ("local_vision", "cloud_vision"),
                  8: ("local_reasoning_effort", "cloud_reasoning_effort", "local_reasoning_support",
                      "cloud_reasoning_support")}


def downgrade_model_settings(conn: Any, version: int) -> None:
    """Drop the model_settings columns added after ``version`` and set it, as a store of that format has."""
    for added in sorted(_COLUMNS_ADDED, reverse=True):
        if added > version:
            for column in _COLUMNS_ADDED[added]:
                conn.execute(f"ALTER TABLE model_settings DROP COLUMN {column}")
    conn.execute(f"PRAGMA user_version={version}")


def registry(config: dict[str, Any] = CONFIG, env: dict[str, str] | None = None) -> UpstreamRegistry:
    return UpstreamRegistry.from_config(parse_deployment_config(config), env or {})


def embedding_body(dimensions: int = 896) -> dict[str, Any]:
    return {"object": "list", "data": [{"object": "embedding", "index": 0, "embedding": [0.1] * dimensions}],
            "usage": {"prompt_tokens": 1, "total_tokens": 1}}


class FakeScorer:
    """Chooses cloud at balance >= 0.5; records each call."""
    input_dimensions = 896

    def __init__(self) -> None:
        self.calls: list[tuple[float, LocalMapping]] = []

    def map_local(self, model_id: str) -> LocalMapping:
        return LocalMapping(f"label:{model_id}")

    def score(self, vector: Sequence[float], balance: float, local: LocalMapping) -> tuple[str, str]:
        self.calls.append((balance, local))
        return ("cloud", "cloud") if balance >= 0.5 else ("local", "local-label")


def upstream_mock() -> respx.MockRouter:
    """Both upstreams. The local serves KaLM, and model settings probes (the only requests with max_tokens=1) succeed; the
    image-input probe that follows each has its own route, so the models take images unless a test says otherwise.
    The reasoning effort probes (no tools, a larger max_tokens) are refused unless a test sets
    ``<name>_effort_probe``, so a saved model has only `model_default` by default."""
    router = respx.mock(assert_all_called=False)
    router.post(f"{LOCAL_URL}/embeddings", name="kalm").respond(json=embedding_body())
    for name, url in (("local", LOCAL_URL), ("cloud", CLOUD_URL), ("other", OTHER_URL)):
        router.post(f"{url}/chat/completions", json__max_tokens=1, json__messages__0__content__1__type="image_url",
                    name=f"{name}_vision_probe").respond(json={"choices": []})
        router.post(f"{url}/chat/completions", json__max_tokens=1, name=f"{name}_probe").respond(
            json={"choices": []})
        router.route(method="POST", url=f"{url}/chat/completions", json__messages__0__content=".",
                     name=f"{name}_effort_probe").respond(400, json={"error": {"message": "unsupported"}})
    return router


def app(data_root: Path, config: dict[str, Any] = CONFIG, timeouts: UpstreamTimeouts = FAST,
         scorer: FakeScorer | None = None, env: dict[str, str] | None = None,
         local_slots: LocalSlots | None = None) -> TestClient:
    fake = scorer or FakeScorer()
    key_file = data_root.parent / "master.key"
    if not key_file.exists():
        key_file.parent.mkdir(parents=True, exist_ok=True)
        key_file.write_bytes(base64.b64encode(secrets.token_bytes(32)))
        key_file.chmod(0o600)
    return TestClient(build_instance_app(data_root, registry(config, env), timeouts, ScorerLoader(lambda: fake),
                                         master_key_file=key_file, local_slots=local_slots))


def wait_for_kalm(c: TestClient) -> str:
    """The startup probe runs in the background; wait for it to finish."""
    deadline = time.monotonic() + 5
    while c.app.state.kalm.probing and time.monotonic() < deadline:  # type: ignore[attr-defined]
        time.sleep(0.02)
    return str(c.get(f"{P}/local").json()["routing_embedding_status"])


def save(c: TestClient, **changes: Any) -> dict[str, Any]:
    response = c.patch(f"{P}/model-settings", json=changes)
    assert response.status_code == 200, response.text
    return dict(response.json())


def configure(c: TestClient, **changes: Any) -> dict[str, Any]:
    """Save and apply, as Runtime does when the instance is idle."""
    save(c, **changes)
    response = c.post(f"{P}/model-settings/apply")
    assert response.status_code == 200, response.text
    return dict(response.json())


def chat(c: TestClient, alias: str = "local-model", headers: dict[str, str] | None = None,
         **body: Any) -> httpx.Response:
    payload = {"model": alias, "messages": [{"role": "user", "content": "hi"}], **body}
    return c.post("/v1/chat/completions", json=payload, headers=headers)


def error_code(response: httpx.Response) -> str:
    return str(response.json()["error"]["code"])


def sent(route: respx.Route) -> list[dict[str, Any]]:
    return [json.loads(call.request.content) for call in route.calls]
