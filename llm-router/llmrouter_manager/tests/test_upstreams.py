# SPDX-License-Identifier: Apache-2.0
"""Deployment-defined upstreams, read-only views and live catalogs."""
from __future__ import annotations

import copy
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlunsplit

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from llmrouter_manager.app import build_instance_app
from llmrouter_manager.config.deployment import (
    DeploymentConfigError,
    deployment_from_env,
    load_deployment_config,
    load_upstream_sources,
    parse_deployment_config,
)
from llmrouter_manager.routing.kalm import KALM
from llmrouter_manager.routing.resolve import LOCAL_UPSTREAM_ID, ModelRef
from llmrouter_manager.storage.store import FILE_NAME
from llmrouter_manager.upstreams.registry import UpstreamRegistry

P = "/llm-router/v1"
LOCAL_URL = "http://local.test/v1"
CLOUD_URL = "https://cloud.test/v1"
OTHER_URL = "https://other.test/v1"
SECRET = "sk-test-secret-value"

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
        {"provider_id": "minimax", "type": "openai_compatible", "base_url": CLOUD_URL, "display_name": "MiniMax",
         "api_key_env": "LRM_TEST_MINIMAX_KEY",
         "models": {"big": {"kind": "chat", "context": 524288, "tokenizer": "org/big"},
                    "tiny": {"kind": "chat", "context": 4096, "tokenizer": "org/tiny"}},
         "default_chat_model": {"context": 196608, "tokenizer": "unknown"}},
        {"provider_id": "other", "type": "openai_compatible", "base_url": OTHER_URL, "models": {}},
    ],
}
ENV = {"LRM_TEST_MINIMAX_KEY": SECRET}


def _registry(config: dict[str, Any] = CONFIG, env: dict[str, str] = ENV) -> UpstreamRegistry:
    return UpstreamRegistry.from_config(parse_deployment_config(config), env)


def _models_body(*ids: str) -> dict[str, Any]:
    return {"object": "list", "data": [{"id": i, "object": "model", "owned_by": "x"} for i in ids]}


# Parsing and validation

def test_valid_configuration_defines_local_and_cloud_in_order() -> None:
    config = parse_deployment_config(CONFIG)
    assert config.local is not None and config.local.upstream_id == LOCAL_UPSTREAM_ID
    assert [c.upstream_id for c in config.cloud_providers] == ["minimax", "other"]
    assert config.cloud_providers[0].default_chat_model is not None
    assert parse_deployment_config({"schema_version": 2}).local is None


def _with(path: list[Any], value: Any) -> dict[str, Any]:
    config = copy.deepcopy(CONFIG)
    target: Any = config
    for part in path[:-1]:
        target = target[part]
    target[path[-1]] = value
    return config


@pytest.mark.parametrize(("config", "location"), [
    (_with(["cloud_providers", 1, "provider_id"], "minimax"), "cloud_providers.1.provider_id"),
    (_with(["cloud_providers", 1, "provider_id"], "local"), "cloud_providers.1.provider_id"),
    (_with(["local", "embedding_model"], "emb"), "local: unknown field"),
    (_with(["local", "models", KALM.model_id], {"kind": "embedding", "context": 8192, "dimensions": 896,
                                               "tokenizer": "org/kalm"}), "local.models[2]: the routing embedding"),
    (_with(["cloud_providers", 1, "type"], "litellm"), "cloud_providers.1.type"),
    (_with(["cloud_providers", 1, "api_key_file"], "/run/key"), "cloud_providers.1: unknown field"),
    (_with(["local", "models", "qwen", "context"], 0), "local.models[0]."),
    (_with(["cloud_providers", 1, "api_key_env"], "NOT-A-NAME"), "cloud_providers.1.api_key_env"),
    (_with(["local", "base_url"], "ftp://local.test"), "local.base_url"),
    (_with(["schema_version"], 1), "schema_version"),
])
def test_invalid_configuration_is_rejected_with_its_location(config: dict[str, Any], location: str) -> None:
    with pytest.raises(DeploymentConfigError) as error:
        parse_deployment_config(config)
    assert str(error.value).startswith(location)


def test_development_example_is_valid() -> None:
    example = Path(__file__).resolve().parents[1] / "dev" / "deployment-config" / "example.json"
    registry = UpstreamRegistry.from_config(load_deployment_config(example), {})
    assert registry.local is not None and [u.upstream_id for u in registry.cloud] == ["minimax"]


def test_url_and_key_variables_define_upstreams_without_a_file() -> None:
    env = {"LRM_CLOUD_BASE_URL": CLOUD_URL, "LRM_CLOUD_API_KEY": SECRET, "LRM_LOCAL_BASE_URL": LOCAL_URL,
           "LRM_LOCAL_API_KEY": ""}
    registry = UpstreamRegistry.from_config(load_upstream_sources(None, env), env)
    assert registry.local is not None and registry.local.key_status() == "not_configured"
    assert registry.window(ModelRef(LOCAL_UPSTREAM_ID, KALM.model_id)) is None  # built in, never a chat model
    [cloud] = registry.cloud
    assert (cloud.upstream_id, cloud.key_status(), cloud.connection().api_key) == \
        ("cloud", "managed_by_deployment", SECRET)
    for ref, context in ((ModelRef("cloud", "any-model"), 1048576),
                         (ModelRef(LOCAL_UPSTREAM_ID, "any-model"), 65536)):
        window = registry.window(ref)
        assert window is not None and (window.context, window.tokenizer) == (context, "unknown")
        assert window.usable == context - 8192 - 1024
    assert deployment_from_env({}) == parse_deployment_config({"schema_version": 2})
    cloud_only = deployment_from_env({"LRM_CLOUD_BASE_URL": CLOUD_URL})
    assert cloud_only.local is None and cloud_only.cloud_providers[0].api_key_env is None


@pytest.mark.parametrize(("env", "message"), [
    ({"LRM_CLOUD_API_KEY": SECRET}, "LRM_CLOUD_API_KEY is set without LRM_CLOUD_BASE_URL"),
    ({"LRM_LOCAL_API_KEY": SECRET}, "LRM_LOCAL_API_KEY is set without LRM_LOCAL_BASE_URL"),
    ({"LRM_CLOUD_BASE_URL": "not a url"}, "LRM_CLOUD_BASE_URL: invalid URL"),
    ({"LRM_LOCAL_BASE_URL": "ftp://local.test"}, "LRM_LOCAL_BASE_URL: invalid URL"),
])
def test_invalid_variables_are_rejected_by_name(env: dict[str, str], message: str) -> None:
    with pytest.raises(DeploymentConfigError) as error:
        load_upstream_sources(None, env)
    assert str(error.value) == message


@pytest.mark.parametrize("name", ["LRM_EDGE_BASE_URL", "LRM_EDGE_API_KEY"])
def test_old_edge_variables_are_rejected_instead_of_ignored(name: str) -> None:
    with pytest.raises(DeploymentConfigError, match=name):
        load_upstream_sources(None, {name: SECRET})


def test_file_and_variables_are_never_combined(tmp_path: Path) -> None:
    path = tmp_path / "deployment.json"
    path.write_text(json.dumps(CONFIG))
    with pytest.raises(DeploymentConfigError, match="cannot be combined with LRM_LOCAL_API_KEY$"):
        load_upstream_sources(path, {"LRM_LOCAL_API_KEY": SECRET, "LRM_CLOUD_BASE_URL": ""})
    assert load_upstream_sources(path, {"LRM_CLOUD_BASE_URL": ""}) == load_deployment_config(path)


def test_file_errors_do_not_echo_content(tmp_path: Path) -> None:
    path = tmp_path / "deployment.json"
    path.write_text('{"schema_version": 2, "schema_version": 2}')
    with pytest.raises(DeploymentConfigError, match="duplicate key"):
        load_deployment_config(path)
    path.write_text(f'{{"api": "{SECRET}"')
    with pytest.raises(DeploymentConfigError) as error:
        load_deployment_config(path)
    assert SECRET not in str(error.value)
    with pytest.raises(DeploymentConfigError, match="cannot read"):
        load_deployment_config(tmp_path / "absent.json")


MARKER = "sk_MARKER_" + secrets.token_hex(8)


@pytest.mark.parametrize("text", [
    f'{{"schema_version": 2, "{MARKER}": 1, "{MARKER}": 2}}',
    json.dumps(_with(["cloud_providers", 1, MARKER], 1)),
    json.dumps(_with(["cloud_providers", 1, "models"], {MARKER: {"kind": "chat"}})),
    json.dumps(_with(["local", "models", MARKER], {"kind": "embedding", "context": 1, "tokenizer": "t"})),
])
def test_configuration_errors_never_echo_object_keys(tmp_path: Path, text: str) -> None:
    """Field names and model IDs come from the file and may be anything, including a pasted key."""
    path = tmp_path / "deployment.json"
    path.write_text(text)
    with pytest.raises(DeploymentConfigError) as error:
        load_upstream_sources(path, {})
    assert MARKER not in str(error.value)


def test_key_environment_variable_must_be_set_and_is_never_echoed() -> None:
    with pytest.raises(ValueError, match="upstream minimax: the environment variable named by api_key_env"):
        _registry(env={})
    with pytest.raises(ValueError) as error:
        _registry(_with(["cloud_providers", 1, "api_key_env"], MARKER), env=ENV)
    assert MARKER not in str(error.value)
    with pytest.raises(ValueError) as error:
        _registry(env={"LRM_TEST_MINIMAX_KEY": "bad key\n" + SECRET})
    assert SECRET not in str(error.value)


def test_base_url_with_credentials_is_rejected() -> None:
    credential_url = urlunsplit(("https", "user:pw@other.test", "/v1", "", ""))
    with pytest.raises(ValueError, match="upstream other"):
        _registry(_with(["cloud_providers", 1, "base_url"], credential_url))


# --- §2.5 window sources and §4.4 selectable (L0) ------------------------------------------------------

def test_window_comes_from_the_model_then_the_upstream_default() -> None:
    registry = _registry()
    declared = registry.window(ModelRef("minimax", "big"))
    defaulted = registry.window(ModelRef("minimax", "unlisted"))
    assert declared is not None and (declared.context, declared.tokenizer) == (524288, "org/big")
    assert defaulted is not None and (defaulted.context, defaulted.tokenizer, defaulted.source) == \
        (196608, "unknown", "deployment")
    assert defaulted.usable == 196608 - 8192 - 1024
    assert registry.window(ModelRef("minimax", "tiny")) is None  # declared, but nothing usable remains
    assert registry.window(ModelRef(LOCAL_UPSTREAM_ID, "emb")) is None  # embedding
    assert registry.window(ModelRef(LOCAL_UPSTREAM_ID, "unlisted")) is None  # local has no default
    assert registry.window(ModelRef("gone", "big")) is None and not registry.has("gone")


# Views and catalogs over HTTP

@pytest.fixture
def mock() -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        yield router


@pytest.fixture
def client(tmp_path: Path, mock: respx.MockRouter) -> Iterator[TestClient]:
    mock.post(f"{LOCAL_URL}/embeddings").respond(404)  # no KaLM on this local
    with TestClient(build_instance_app(tmp_path / "lrm", _registry())) as c:
        yield c


def test_views_list_deployment_upstreams_and_keep_local_out_of_cloud(client: TestClient) -> None:
    assert client.get(f"{P}/local").json() == {
        "managed_by": "deployment", "base_url": LOCAL_URL, "default_context": None,
        "key_status": "not_configured", "routing_embedding_status": "unavailable",
        "default": {"base_url": LOCAL_URL, "key_status": "not_configured"}}
    assert client.get(f"{P}/cloud/providers").json() == {"providers": [
        {"provider_id": "minimax", "type": "openai_compatible", "managed_by": "deployment", "display_name": "MiniMax", "default_context": 196608,
         "base_url": CLOUD_URL, "key_status": "managed_by_deployment", "catalog_id": "minimax"},
        {"provider_id": "other", "type": "openai_compatible", "managed_by": "deployment", "display_name": None, "default_context": None,
         "base_url": OTHER_URL, "key_status": "not_configured", "catalog_id": None},
    ]}


def test_without_a_deployment_configuration_there_are_no_upstreams(tmp_path: Path) -> None:
    with TestClient(build_instance_app(tmp_path / "lrm")) as c:
        for path in ("/local", "/local/models", "/cloud/providers/minimax/models"):
            response = c.get(f"{P}{path}")
            assert response.status_code == 404 and response.json()["error"]["code"] == "upstream_not_found"
        assert c.get(f"{P}/cloud/providers").json() == {"providers": []}


@pytest.mark.parametrize("provider_id", ["local", "absent", "MiniMax"])
def test_unknown_cloud_provider_is_404(client: TestClient, provider_id: str) -> None:
    response = client.get(f"{P}/cloud/providers/{provider_id}/models")
    assert response.status_code == 404
    assert response.json() == {"error": {"code": "upstream_not_found", "message": "No such cloud provider"}}


@pytest.mark.parametrize(("method", "path"), [("PUT", "/cloud/providers/minimax"), ("DELETE", "/cloud/providers/minimax")])
def test_deployment_cloud_providers_cannot_be_changed_through_the_api(
        client: TestClient, mock: respx.MockRouter, method: str, path: str) -> None:
    attacker = mock.get("https://attacker.test/v1/models").respond(json=_models_body("m"))
    response = client.request(method, f"{P}{path}",
                              json={"type": "openai_compatible", "base_url": "https://attacker.test/v1"})
    assert response.status_code == 409 and response.json()["error"]["code"] == "upstream_managed_by_deployment"
    assert not attacker.called


@pytest.mark.parametrize("method", ["PUT", "DELETE"])
def test_deployment_provided_keys_cannot_be_changed_through_the_api(
        client: TestClient, mock: respx.MockRouter, method: str) -> None:
    probe = mock.get(f"{CLOUD_URL}/models").respond(json=_models_body("big"))
    response = client.request(method, f"{P}/credentials/minimax", json={"api_key": "sk-other"})
    assert response.status_code == 409 and response.json()["error"]["code"] == "key_managed_by_deployment"
    assert not probe.called


def test_upstreams_cannot_be_posted(client: TestClient) -> None:
    assert client.post(f"{P}/cloud/providers", json={"base_url": "https://attacker.test/v1"}).status_code == 405


def test_catalog_annotates_live_models_and_sends_the_key_only_when_configured(
        client: TestClient, mock: respx.MockRouter) -> None:
    local = mock.get(f"{LOCAL_URL}/models").respond(json=_models_body(KALM.model_id, "emb", "qwen", "new"))
    cloud = mock.get(f"{CLOUD_URL}/models").respond(json=_models_body("unlisted", "big", "tiny"))
    assert client.get(f"{P}/local/models").json() == {"models": [
        {"model_id": KALM.model_id, "kind": "embedding", "context": None, "selectable": False},
        {"model_id": "emb", "kind": "embedding", "context": 512, "selectable": False},
        {"model_id": "qwen", "kind": "chat", "context": 32768, "selectable": True},
        {"model_id": "new", "kind": None, "context": None, "selectable": False},
    ]}
    assert client.get(f"{P}/cloud/providers/minimax/models").json()["models"] == [
        {"model_id": "unlisted", "kind": None, "context": 196608, "selectable": True},
        {"model_id": "big", "kind": "chat", "context": 524288, "selectable": True},
        {"model_id": "tiny", "kind": "chat", "context": 4096, "selectable": False},
    ]
    assert "authorization" not in local.calls.last.request.headers
    assert cloud.calls.last.request.headers["authorization"] == f"Bearer {SECRET}"


def test_catalog_lists_a_model_id_repeated_by_the_upstream_once(client: TestClient, mock: respx.MockRouter) -> None:
    mock.get(f"{CLOUD_URL}/models").respond(json=_models_body("big", "tiny", "big"))
    models = client.get(f"{P}/cloud/providers/minimax/models").json()["models"]
    assert [m["model_id"] for m in models] == ["big", "tiny"]


@pytest.mark.parametrize(("response", "status", "code"), [
    (httpx.Response(401), 502, "upstream_auth"),
    (httpx.Response(404), 502, "upstream_model_unavailable"),
    (httpx.Response(429), 429, "upstream_rate_limited"),
    (httpx.Response(400, text="bad"), 400, "upstream_rejected"),
    (httpx.Response(503), 502, "upstream_unavailable"),
    (httpx.Response(200, json={"data": "not a list"}), 502, "upstream_invalid_response"),
    (httpx.Response(200, text="not json"), 502, "upstream_invalid_response"),
    (httpx.ConnectError("refused"), 502, "upstream_unavailable"),
    (httpx.ConnectTimeout("slow"), 502, "upstream_unavailable"),
    (httpx.ReadTimeout("slow"), 504, "upstream_timeout"),
])
def test_catalog_failures_map_to_contract_errors(client: TestClient, mock: respx.MockRouter,
                                                 response: Any, status: int, code: str) -> None:
    route = mock.get(f"{OTHER_URL}/models")
    if isinstance(response, Exception):
        route.mock(side_effect=response)
    else:
        route.mock(return_value=response)
    result = client.get(f"{P}/cloud/providers/other/models")
    assert result.status_code == status
    assert result.json()["error"]["code"] == code


def _embedding_body(dimensions: int = 896) -> dict[str, Any]:
    return {"object": "list", "data": [{"object": "embedding", "index": 0, "embedding": [0.1] * dimensions}],
            "usage": {"prompt_tokens": 1, "total_tokens": 1}}


def _kalm_status(c: TestClient) -> str:
    """The startup probe runs in the background; wait for it to finish."""
    deadline = time.monotonic() + 5
    while c.app.state.kalm.probing and time.monotonic() < deadline:  # type: ignore[attr-defined]
        time.sleep(0.02)
    return str(c.get(f"{P}/local").json()["routing_embedding_status"])


def _with_both_models(data_root: Path) -> None:
    with TestClient(build_instance_app(data_root)):
        pass
    conn = sqlite3.connect(data_root / FILE_NAME)
    with conn:
        conn.execute("UPDATE model_settings SET local_model_id='qwen', cloud_provider_id='minimax', "
                     "cloud_model_id='unlisted'")
    conn.close()


def test_model_info_uses_deployment_windows_and_the_default(tmp_path: Path, mock: respx.MockRouter) -> None:
    data_root = tmp_path / "lrm"
    _with_both_models(data_root)
    mock.post(f"{LOCAL_URL}/embeddings").respond(json=_embedding_body())
    with TestClient(build_instance_app(data_root, _registry())) as c:
        assert _kalm_status(c) == "available"
        aliases = c.get(f"{P}/model-info").json()["aliases"]
    assert [a["status"] for a in aliases] == ["ready", "ready", "ready"]
    assert aliases[1]["window"]["context"] == 196608 and aliases[1]["window"]["tokenizer"] == "unknown"
    assert aliases[2]["model"] == {"upstream_id": "local", "model_id": "qwen"}  # the smaller usable window


# --- KaLM: built in, probed on the local at startup (§2.4) -----------------------------------------------

def test_startup_probe_sends_one_kalm_embedding_and_enables_auto(tmp_path: Path, mock: respx.MockRouter) -> None:
    route = mock.post(f"{LOCAL_URL}/embeddings").respond(json=_embedding_body())
    with TestClient(build_instance_app(tmp_path / "lrm", _registry())) as c:
        assert _kalm_status(c) == "available"
    assert route.call_count == 1
    body = json.loads(route.calls.last.request.content)
    assert body["model"] == KALM.model_id and len(body["input"]) == 1
    assert "authorization" not in route.calls.last.request.headers


@pytest.mark.parametrize("response", [
    httpx.Response(404),
    httpx.Response(200, json=_embedding_body(768)),  # not the dimension the routing artefacts were trained on
    httpx.Response(200, json={"data": []}),
    httpx.ConnectError("refused"),
])
def test_failed_probe_leaves_auto_configured_without_stopping_startup(
        tmp_path: Path, mock: respx.MockRouter, response: Any) -> None:
    data_root = tmp_path / "lrm"
    _with_both_models(data_root)
    route = mock.post(f"{LOCAL_URL}/embeddings")
    route.mock(side_effect=response) if isinstance(response, Exception) else route.mock(return_value=response)
    with TestClient(build_instance_app(data_root, _registry())) as c:
        assert c.get(f"{P}/health").status_code == 200
        assert _kalm_status(c) == "unavailable" and route.call_count == 1
        aliases = c.get(f"{P}/model-info").json()["aliases"]
    # model-info reports configuration only; inference decides whether to accept each auto request.
    assert [a["status"] for a in aliases] == ["ready", "ready", "ready"]
    assert aliases[2]["model"] == {"upstream_id": "local", "model_id": "qwen"}


def test_without_local_nothing_is_probed(tmp_path: Path, mock: respx.MockRouter) -> None:
    config = {k: v for k, v in CONFIG.items() if k != "local"}
    with TestClient(build_instance_app(tmp_path / "lrm", _registry(config))) as c:
        assert c.get(f"{P}/model-info").status_code == 200
    assert not mock.calls


# --- Real process: configuration errors stop startup before anything listens ---------------------------

def _start(tmp_path: Path, config: Any, env: dict[str, str]) -> subprocess.CompletedProcess[bytes]:
    path = tmp_path / "deployment.json"
    path.write_text(json.dumps(config))
    return subprocess.run([sys.executable, "-m", "llmrouter_manager", "--data-root", str(tmp_path / "lrm"),
                           "--port", "0", "--deployment-config", str(path)],
                          capture_output=True, timeout=60, env=env)


def _base_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if not k.startswith("LRM_")}


def _serve(tmp_path: Path, extra_args: list[str], env: dict[str, str], *paths: str) -> list[Any]:
    """Start the real process, GET each path once it listens, then stop it; the key never reaches its output."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = int(s.getsockname()[1])
    process = subprocess.Popen([sys.executable, "-m", "llmrouter_manager", "--data-root",
                                str(tmp_path / "lrm"), "--port", str(port), *extra_args],
                               env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        deadline = time.monotonic() + 30
        while True:
            assert process.poll() is None, process.communicate()[1].decode()
            try:
                httpx.get(f"http://127.0.0.1:{port}{P}/health")
                break
            except httpx.TransportError:
                assert time.monotonic() < deadline, "LRM did not start"
                time.sleep(0.1)
        bodies = [httpx.get(f"http://127.0.0.1:{port}{P}{path}").json() for path in paths]
    finally:
        process.terminate()
        stdout, stderr = process.communicate(timeout=15)
    assert SECRET.encode() not in stdout + stderr
    return bodies


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux store and process behavior")
def test_process_serves_the_deployment_upstreams(tmp_path: Path) -> None:
    path = tmp_path / "deployment.json"
    path.write_text(json.dumps(CONFIG))
    [providers] = _serve(tmp_path, ["--deployment-config", str(path)], {**_base_env(), **ENV}, "/cloud/providers")
    assert [p["provider_id"] for p in providers["providers"]] == ["minimax", "other"]


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux store and process behavior")
def test_process_serves_upstreams_from_url_and_key_variables(tmp_path: Path) -> None:
    env = {**_base_env(), "LRM_CLOUD_BASE_URL": CLOUD_URL, "LRM_CLOUD_API_KEY": SECRET,
           "LRM_LOCAL_BASE_URL": LOCAL_URL}
    providers, local = _serve(tmp_path, [], env, "/cloud/providers", "/local")
    assert providers["providers"] == [{"provider_id": "cloud", "type": "openai_compatible", "default_context": 1048576,
                                       "managed_by": "deployment", "display_name": None, "base_url": CLOUD_URL,
                                       "key_status": "managed_by_deployment", "catalog_id": None}]
    assert local["base_url"] == LOCAL_URL and local["key_status"] == "not_configured"
    assert local["routing_embedding_status"] == "unavailable"  # local.test does not resolve


def test_process_refuses_both_upstream_sources(tmp_path: Path) -> None:
    result = _start(tmp_path, CONFIG, {**_base_env(), **ENV, "LRM_CLOUD_BASE_URL": CLOUD_URL})
    assert result.returncode != 0
    assert b"--deployment-config cannot be combined with LRM_CLOUD_BASE_URL" in result.stderr
    assert not (tmp_path / "lrm").exists()


def test_process_refuses_an_invalid_configuration_with_a_locatable_hint(tmp_path: Path) -> None:
    result = _start(tmp_path, _with(["cloud_providers", 1, "provider_id"], "local"), {**_base_env(), **ENV})
    assert result.returncode != 0
    assert b"cloud_providers.1.provider_id: local is reserved" in result.stderr
    assert not (tmp_path / "lrm").exists()


def test_process_refuses_a_missing_key_variable_without_echoing_keys(tmp_path: Path) -> None:
    result = _start(tmp_path, CONFIG, {**_base_env(), "OTHER_SECRET": SECRET})
    assert result.returncode != 0
    assert b"upstream minimax: the environment variable named by api_key_env is not set or empty" in result.stderr
    assert SECRET.encode() not in result.stderr + result.stdout
