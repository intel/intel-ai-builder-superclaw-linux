# SPDX-License-Identifier: Apache-2.0
"""Upstreams and keys written through the API, and the built-in provider catalog."""
from __future__ import annotations

import json
import logging
import sqlite3
import sys
from pathlib import Path
from typing import Any

import pytest
import respx

from llmrouter_manager.storage.store import FILE_NAME, FORMAT_VERSION

from .support import (
    CLOUD_URL,
    COMPLETION,
    CONFIG,
    LOCAL_URL,
    OTHER_URL,
    P,
    downgrade_model_settings,
    app,
    chat,
    configure,
    embedding_body,
    error_code,
    save,
)

EMPTY: dict[str, Any] = {"schema_version": 2}
KEY = "sk-user-secret-1"
NEW_KEY = "sk-user-secret-2"
DEPLOY_KEY = "sk-deployment-secret"
ALT_URL = "https://alt.test/v1"
DEEPSEEK_URL = "https://api.deepseek.com"  # the catalog's address

pytestmark = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux store behavior")


def _models(*ids: str) -> dict[str, Any]:
    return {"object": "list", "data": [{"id": i, "object": "model"} for i in ids]}


def _mock() -> respx.MockRouter:
    router = respx.mock(assert_all_called=False)
    router.post(f"{LOCAL_URL}/embeddings", name="kalm").respond(json=embedding_body())
    for name, url in (("local", LOCAL_URL), ("cloud", CLOUD_URL), ("other", OTHER_URL), ("alt", ALT_URL)):
        router.get(f"{url}/models", name=f"{name}_models").respond(json=_models("qwen", "big"))
        if name != "local":
            router.post(f"{url}/embeddings").respond(404)  # no KaLM when the local is moved here
        router.post(f"{url}/chat/completions", name=f"{name}_chat").respond(json=COMPLETION)
    return router


def _auth(route: respx.Route) -> str | None:
    return route.calls.last.request.headers.get("authorization")


def test_add_upstreams_and_switch_between_local_and_cloud(tmp_path: Path) -> None:
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        local = c.put(f"{P}/local", json={"base_url": LOCAL_URL})
        assert local.status_code == 201
        assert local.json() == {"managed_by": "user", "default_context": 65536,
                               "base_url": LOCAL_URL, "key_status": "not_configured", "routing_embedding_status": "available",
                               "default": None}
        cloud = c.put(f"{P}/cloud/providers/acme", json={
            "type": "openai_compatible", "base_url": CLOUD_URL, "display_name": "Acme", "api_key": KEY})
        assert cloud.status_code == 201
        assert cloud.json() == {"provider_id": "acme", "type": "openai_compatible", "default_context": 1048576,
                                "managed_by": "user", "display_name": "Acme", "base_url": CLOUD_URL,
                                "key_status": "configured", "catalog_id": None}
        assert _auth(mock["cloud_models"]) == f"Bearer {KEY}"  # the probe used the candidate key
        assert KEY not in local.text + cloud.text + c.get(f"{P}/cloud/providers").text

        catalog = c.get(f"{P}/cloud/providers/acme/models").json()["models"]
        assert {"model_id": "big", "kind": None, "context": 1048576, "selectable": True} in catalog

        configure(c, local={"model_id": "qwen"}, cloud={"provider_id": "acme", "model_id": "big"})
        windows = {a["alias"]: a["window"] for a in c.get(f"{P}/model-info").json()["aliases"]}
        assert (windows["local-model"]["context"], windows["local-model"]["usable"]) == (65536, 56320)
        assert (windows["cloud-model"]["context"], windows["cloud-model"]["usable"]) == (1048576, 1039360)
        assert chat(c, "local-model").status_code == 200 and _auth(mock["local_chat"]) is None
        assert chat(c, "cloud-model").status_code == 200 and _auth(mock["cloud_chat"]) == f"Bearer {KEY}"

        assert c.put(f"{P}/cloud/providers/alt", json={"type": "openai_compatible", "base_url": ALT_URL}) \
            .status_code == 201
        configure(c, cloud={"provider_id": "alt", "model_id": "big"})
        before = mock["alt_chat"].call_count  # the settings probe also calls it
        assert chat(c, "cloud-model").status_code == 200 and mock["alt_chat"].call_count == before + 1
        assert [p["provider_id"] for p in c.get(f"{P}/cloud/providers").json()["providers"]] == ["acme", "alt"]


@pytest.mark.parametrize("context", [65536, 131072, 196608])
def test_explicit_local_window_survives_restart(tmp_path: Path, context: int) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        response = c.put(f"{P}/local", json={"base_url": LOCAL_URL,
                         "default_context": context})
        assert response.status_code == 201
        configure(c, local={"model_id": "qwen"})
    with _mock(), app(root, EMPTY) as c:
        window = c.get(f"{P}/model-info").json()["aliases"][0]["window"]
        assert (window["context"], window["tokenizer"], window["usable"]) == \
            (context, "unknown", context - 8192 - 1024)


def test_format_5_store_raises_cloud_windows_at_the_former_default_to_1m_once(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        c.put(f"{P}/local", json={"base_url": LOCAL_URL, "default_context": 196608})
        c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": CLOUD_URL,
                                                   "api_key": KEY, "default_context": 196608})
        c.put(f"{P}/cloud/providers/alt", json={"type": "openai_compatible", "base_url": ALT_URL,
                                                  "default_context": 65536})
    conn = sqlite3.connect(root / FILE_NAME)
    downgrade_model_settings(conn, 5)
    conn.close()
    with _mock() as mock, app(root, EMPTY) as c:
        windows = {p["provider_id"]: p["default_context"] for p in c.get(f"{P}/cloud/providers").json()["providers"]}
        assert windows == {"acme": 1048576, "alt": 65536}  # a declared window stays
        assert c.get(f"{P}/local").json()["default_context"] == 196608
        c.get(f"{P}/cloud/providers/acme/models")
        assert _auth(mock["cloud_models"]) == f"Bearer {KEY}"  # the stored key still applies
        c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": CLOUD_URL,
                                                   "default_context": 196608})
    conn = sqlite3.connect(root / FILE_NAME)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == FORMAT_VERSION
    conn.close()
    with _mock(), app(root, EMPTY) as c:  # migrated once: a window set afterwards survives a restart
        assert c.get(f"{P}/cloud/providers").json()["providers"][0]["default_context"] == 196608


@pytest.mark.parametrize(("path", "body", "default"), [
    ("/local", {"base_url": LOCAL_URL}, 65536),
    ("/cloud/providers/acme", {"type": "openai_compatible", "base_url": CLOUD_URL}, 1048576),
    ("/cloud/providers/deepseek", {}, 1048576),
])
def test_default_context_readback_bounds_and_put_reset(
        tmp_path: Path, path: str, body: dict[str, Any], default: int) -> None:
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        mock.get(f"{DEEPSEEK_URL}/models").respond(json=_models("big"))
        # A window without usable input is saved, as for the deployment; its models are not selectable (§2.5).
        created = c.put(f"{P}{path}", json={**body, "default_context": 9216, "api_key": KEY})
        assert created.status_code == 201
        assert created.json()["default_context"] == 9216
        read_path = "/local" if path == "/local" else "/cloud/providers"
        before = c.get(f"{P}{read_path}").json()
        view = before if path == "/local" else before["providers"][0]
        assert view == created.json()
        models = c.get(f"{P}{path}/models").json()["models"]
        assert models and all(m["context"] == 9216 and not m["selectable"] for m in models)
        calls = len(mock.calls)
        for invalid in [0, 0.0, -1, 9216.5, None, "65536", True, 9007199254740992,
                        9007199254740992.0]:
            rejected = c.put(f"{P}{path}", json={**body, "default_context": invalid})
            assert (rejected.status_code, error_code(rejected)) == (422, "invalid_request")
            assert c.get(f"{P}{read_path}").json() == before
        assert len(mock.calls) == calls  # validation precedes probes and key writes
        for encoded, context in [("1.0", 1), ("9.217e3", 9217), ("131072", 131072),
                                 ("9007199254740991.0", 9007199254740991)]:
            # Keep the numeric spelling on the wire: json.dumps would erase exponent notation.
            payload = json.dumps({**body, "api_key": KEY})[:-1] + f', "default_context": {encoded}}}'
            updated = c.put(f"{P}{path}", content=payload, headers={"content-type": "application/json"})
            assert updated.status_code == 200
            assert updated.json()["default_context"] == context
        reset = c.put(f"{P}{path}", json=body)
        assert reset.status_code == 200
        assert reset.json()["default_context"] == default
        assert reset.json()["key_status"] == "configured"


@pytest.mark.parametrize("body", [{"type": "openai_compatible"}, {"base_url": CLOUD_URL}])
def test_catalog_provider_rejects_either_custom_field(tmp_path: Path, body: dict[str, str]) -> None:
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        response = c.put(f"{P}/cloud/providers/deepseek", json=body)
        assert (response.status_code, error_code(response)) == (409, "catalog_provider_reserved")
        assert not mock.calls


def test_failed_probe_changes_nothing(tmp_path: Path) -> None:
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        mock["cloud_models"].respond(401)
        response = c.put(f"{P}/cloud/providers/acme",
                         json={"type": "openai_compatible", "base_url": CLOUD_URL, "api_key": KEY})
        assert response.status_code == 424 and error_code(response) == "upstream_probe_failed"
        assert c.get(f"{P}/cloud/providers").json()["providers"] == []
        mock["local_models"].respond(500)
        assert error_code(c.put(f"{P}/local", json={"base_url": LOCAL_URL})) == "upstream_probe_failed"
        assert error_code(c.get(f"{P}/local")) == "upstream_not_found"


def test_changes_survive_a_restart_and_omitted_key_is_kept(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": CLOUD_URL,
                                                   "api_key": KEY})
        changed = c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": CLOUD_URL,
                                                             "display_name": "Renamed"})
        assert changed.status_code == 200 and changed.json()["key_status"] == "configured"
        configure(c, cloud={"provider_id": "acme", "model_id": "big"})
    with _mock() as mock, app(root, EMPTY) as c:
        assert c.get(f"{P}/cloud/providers").json()["providers"][0]["base_url"] == CLOUD_URL
        assert chat(c, "cloud-model").status_code == 200 and _auth(mock["cloud_chat"]) == f"Bearer {KEY}"


@pytest.mark.parametrize(("path", "body"), [
    ("/cloud/providers/acme", {"type": "openai_compatible"}),
    ("/local", {}),
])
def test_stored_key_is_never_sent_to_a_changed_address(tmp_path: Path, path: str, body: dict[str, Any]) -> None:
    upstream_id = "local" if path == "/local" else "acme"
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        assert c.put(f"{P}{path}", json={**body, "base_url": CLOUD_URL, "api_key": KEY}).status_code == 201
        moved = c.put(f"{P}{path}", json={**body, "base_url": ALT_URL})
        assert moved.status_code == 409 and error_code(moved) == "api_key_required"
        assert not mock["alt_models"].called  # not even probed with the old key

        assert c.put(f"{P}{path}", json={**body, "base_url": ALT_URL, "api_key": NEW_KEY}).status_code == 200
        assert _auth(mock["alt_models"]) == f"Bearer {NEW_KEY}"

        assert c.delete(f"{P}/credentials/{upstream_id}").status_code == 204
        assert c.put(f"{P}{path}", json={**body, "base_url": CLOUD_URL}).status_code == 200
        assert _auth(mock["cloud_models"]) is None


def test_key_of_an_upstream_shadowed_by_the_deployment_is_not_applied(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        c.put(f"{P}/cloud/providers/other", json={"type": "openai_compatible", "base_url": ALT_URL, "api_key": KEY})
    with _mock() as mock, app(root, CONFIG) as c:  # the deployment now defines "other" at OTHER_URL
        provider = c.get(f"{P}/cloud/providers").json()["providers"][1]
        assert (provider["base_url"], provider["managed_by"], provider["key_status"]) == \
            (OTHER_URL, "deployment", "not_configured")
        c.get(f"{P}/cloud/providers/other/models")
        assert _auth(mock["other_models"]) is None


def test_api_local_overrides_the_deployment_default_until_deleted(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    keyed = {**CONFIG, "local": {**CONFIG["local"], "api_key_env": "LOCAL_KEY"}}
    env = {"LOCAL_KEY": DEPLOY_KEY}
    default = {"base_url": LOCAL_URL, "key_status": "managed_by_deployment"}
    with _mock() as mock, app(root, keyed, env=env) as c:
        overridden = c.put(f"{P}/local", json={"base_url": ALT_URL})
        assert overridden.status_code == 201
        assert overridden.json() == {"managed_by": "user", "default_context": 65536,
                                     "base_url": ALT_URL, "key_status": "not_configured",
                                     "routing_embedding_status": "unavailable", "default": default}
        assert _auth(mock["alt_models"]) is None  # the default's key is not inherited
        configure(c, local={"model_id": "qwen"})
        assert chat(c, "local-model").status_code == 200 and _auth(mock["alt_chat"]) is None
    with _mock() as mock, app(root, keyed, env=env) as c:  # the override survives a restart
        assert c.get(f"{P}/local").json()["managed_by"] == "user"
        assert c.delete(f"{P}/local").status_code == 204
        assert c.get(f"{P}/local").json() == {"default_context": None,
                                              "managed_by": "deployment", **default, "routing_embedding_status": "available",
                                              "default": default}
        assert chat(c, "local-model").status_code == 200 and _auth(mock["local_chat"]) == f"Bearer {DEPLOY_KEY}"
        assert error_code(c.delete(f"{P}/local")) == "upstream_not_found"  # no override left to delete


@pytest.mark.parametrize("restored_default", [False, True])
def test_deleting_local_without_an_override_preserves_the_default_key(
        tmp_path: Path, restored_default: bool, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="llmrouter_manager")
    root = tmp_path / "lrm"
    with _mock(), app(root) as c:
        if restored_default:
            assert c.put(f"{P}/local", json={"base_url": ALT_URL, "api_key": KEY}).status_code == 201
            assert c.delete(f"{P}/local").status_code == 204
        assert c.put(f"{P}/credentials/local", json={"api_key": NEW_KEY}).status_code == 204
        response = c.delete(f"{P}/local")
        assert response.status_code == 404 and error_code(response) == "upstream_not_found"
        assert c.get(f"{P}/local").json()["key_status"] == "configured"
        # Key writes are logged by upstream ID only.
        assert "credential.saved upstream_id=local" in caplog.text
        assert KEY not in caplog.text and NEW_KEY not in caplog.text

    with _mock() as mock, app(root) as c:
        assert c.get(f"{P}/local").json()["key_status"] == "configured"
        assert c.get(f"{P}/local/models").status_code == 200
        assert _auth(mock["local_models"]) == f"Bearer {NEW_KEY}"


def test_deployment_address_change_does_not_forward_previous_key(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    original = {"schema_version": 2, "cloud_providers": [
        {"provider_id": "cloud", "type": "openai_compatible", "base_url": CLOUD_URL,
         "models": {}, "default_chat_model": {"context": 196608, "tokenizer": "unknown"}}]}
    moved = {"schema_version": 2, "cloud_providers": [
        {"provider_id": "cloud", "type": "openai_compatible", "base_url": ALT_URL,
         "models": {}, "default_chat_model": {"context": 196608, "tokenizer": "unknown"}}]}
    with _mock(), app(root, original) as c:
        assert c.put(f"{P}/credentials/cloud", json={"api_key": KEY}).status_code == 204
        configure(c, cloud={"provider_id": "cloud", "model_id": "big"})
    with _mock() as mock, app(root, moved) as c:
        assert c.get(f"{P}/cloud/providers").json()["providers"][0]["key_status"] == "not_configured"
        assert chat(c, "cloud-model").status_code == 200
        assert _auth(mock["alt_chat"]) is None
        assert c.put(f"{P}/credentials/cloud", json={"api_key": NEW_KEY}).status_code == 204
        assert chat(c, "cloud-model").status_code == 200
        assert _auth(mock["alt_chat"]) == f"Bearer {NEW_KEY}"
    with _mock() as mock, app(root, moved) as c:
        assert chat(c, "cloud-model").status_code == 200
        assert _auth(mock["alt_chat"]) == f"Bearer {NEW_KEY}"


def test_deleted_provider_does_not_pass_its_key_to_a_new_one(tmp_path: Path) -> None:
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": CLOUD_URL,
                                                   "api_key": KEY})
        configure(c, cloud={"provider_id": "acme", "model_id": "big"})
        assert c.delete(f"{P}/cloud/providers/acme").status_code == 204
        response = chat(c, "cloud-model")
        assert response.status_code == 424 and error_code(response) == "provider_not_configured"
        assert c.delete(f"{P}/cloud/providers/acme").status_code == 404
        readded = c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": ALT_URL})
        assert readded.json()["key_status"] == "not_configured" and _auth(mock["alt_models"]) is None


def test_keys_for_deployment_upstreams(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    with _mock() as mock, app(tmp_path / "lrm", CONFIG) as c:
        assert error_code(c.put(f"{P}/credentials/absent", json={"api_key": KEY})) == "upstream_not_found"

        mock["other_models"].respond(401)
        assert error_code(c.put(f"{P}/credentials/other", json={"api_key": KEY})) == "upstream_probe_failed"
        mock["other_models"].respond(json=_models("big"))
        assert c.put(f"{P}/credentials/other", json={"api_key": NEW_KEY}).status_code == 204
        assert c.get(f"{P}/cloud/providers").json()["providers"][1]["key_status"] == "configured"
        c.get(f"{P}/cloud/providers/other/models")
        assert _auth(mock["other_models"]) == f"Bearer {NEW_KEY}"

        assert c.delete(f"{P}/credentials/other").status_code == 204
        c.get(f"{P}/cloud/providers/other/models")
        assert _auth(mock["other_models"]) is None
        assert c.get(f"{P}/cloud/providers").json()["providers"][1]["key_status"] == "not_configured"
    assert KEY not in caplog.text and NEW_KEY not in caplog.text


def test_catalog_entry_is_added_at_the_catalog_address(tmp_path: Path) -> None:
    with _mock() as mock, app(tmp_path / "lrm", CONFIG) as c:
        deepseek = mock.get(f"{DEEPSEEK_URL}/models").respond(json=_models("deepseek-chat"))
        entries = {e["catalog_id"]: e for e in c.get(f"{P}/cloud/catalog").json()["entries"]}
        assert entries["deepseek"] == {"catalog_id": "deepseek", "display_name": "DeepSeek",
                                       "type": "openai_compatible", "base_url": DEEPSEEK_URL, "configured": False}
        assert entries["minimax"]["configured"] is True  # the deployment defines it

        added = c.put(f"{P}/cloud/providers/deepseek", json={"api_key": KEY})
        assert added.status_code == 201
        assert added.json() == {"provider_id": "deepseek", "type": "openai_compatible", "default_context": 1048576,
                                "managed_by": "user", "display_name": "DeepSeek", "base_url": DEEPSEEK_URL,
                                "key_status": "configured", "catalog_id": "deepseek"}
        assert _auth(deepseek) == f"Bearer {KEY}"
        assert {e["catalog_id"]: e for e in c.get(f"{P}/cloud/catalog").json()["entries"]}["deepseek"]["configured"]

        renamed = c.put(f"{P}/cloud/providers/deepseek", json={"display_name": "Mine"})
        assert renamed.status_code == 200
        assert (renamed.json()["display_name"], renamed.json()["key_status"]) == ("Mine", "configured")
        assert c.get(f"{P}/cloud/providers/deepseek/models").json()["models"] == [
            {"model_id": "deepseek-chat", "kind": None, "context": 1048576, "selectable": True}]

        deployed = c.put(f"{P}/cloud/providers/minimax", json={})
        assert deployed.status_code == 409 and error_code(deployed) == "upstream_managed_by_deployment"


def test_catalog_ids_are_reserved_for_their_entries(tmp_path: Path) -> None:
    with _mock() as mock, app(tmp_path / "lrm", EMPTY) as c:
        custom = c.put(f"{P}/cloud/providers/deepseek", json={"type": "openai_compatible", "base_url": CLOUD_URL})
        assert custom.status_code == 409 and error_code(custom) == "catalog_provider_reserved"
        assert not mock["cloud_models"].called

        unknown = c.put(f"{P}/cloud/providers/acme", json={})
        assert unknown.status_code == 422 and error_code(unknown) == "invalid_request"
        other = c.put(f"{P}/cloud/providers/openai", json={"catalog_id": "deepseek"})
        assert other.status_code == 422 and error_code(other) == "invalid_request"
        assert c.get(f"{P}/cloud/providers").json()["providers"] == []


@pytest.mark.parametrize(("path", "body"), [
    ("/local", {"base_url": LOCAL_URL, "api_key": None}),
    ("/cloud/providers/deepseek", {"api_key": None}),
    ("/cloud/providers/deepseek", {"catalog_id": "deepseek"}),
    ("/local", {"base_url": "ftp://local.test"}),
    ("/cloud/providers/Bad", {"type": "openai_compatible", "base_url": CLOUD_URL}),
    ("/cloud/providers/local", {"type": "openai_compatible", "base_url": CLOUD_URL}),
    ("/credentials/local", {"api_key": "has space"}),
])
def test_invalid_requests_are_rejected(tmp_path: Path, path: str, body: dict[str, Any]) -> None:
    with _mock(), app(tmp_path / "lrm", EMPTY) as c:
        response = c.put(f"{P}{path}", json=body)
        assert response.status_code == 422 and error_code(response) == "invalid_request"


def test_settings_reject_a_model_of_an_unknown_provider(tmp_path: Path) -> None:
    with _mock(), app(tmp_path / "lrm", EMPTY) as c:
        response = c.patch(f"{P}/model-settings", json={"cloud": {"provider_id": "acme", "model_id": "big"}})
        assert response.status_code == 424 and error_code(response) == "provider_not_configured"
        c.put(f"{P}/cloud/providers/acme", json={"type": "openai_compatible", "base_url": CLOUD_URL})
        assert save(c, cloud={"provider_id": "acme", "model_id": "big"})["pending"] is True
