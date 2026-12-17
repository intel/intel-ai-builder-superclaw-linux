# SPDX-License-Identifier: Apache-2.0
"""Encrypted credential lifecycle through real SQLite and the single-user HTTP API."""
from __future__ import annotations

import base64
import secrets
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

import pytest
from fastapi.testclient import TestClient

from llmrouter_manager.app import build_instance_app
from llmrouter_manager.storage.credentials import CredentialCipher
from llmrouter_manager.storage.store import FILE_NAME, InstanceStore, StoredUpstream, StoreFormatError

from .support import CLOUD_URL, CONFIG, FAST, OTHER_URL, P, app, chat, configure, error_code, registry, wait_for_kalm
from .test_upstream_admin import EMPTY, KEY, NEW_KEY, _auth, _mock


def master(path: Path) -> Path:
    path.write_bytes(base64.b64encode(secrets.token_bytes(32)))
    path.chmod(0o600)
    return path


@contextmanager
def database(root: Path) -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(root / FILE_NAME)
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def test_keys_are_ciphertext_in_database_wal_and_views(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        response = c.put(P + "/cloud/providers/cloud", json={"type": "openai_compatible",
                                                             "base_url": CLOUD_URL, "api_key": KEY})
        assert response.status_code == 201
        assert KEY not in response.text + c.get(P + "/cloud/providers").text
        with database(root) as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(credentials)")}
            assert "api_key" not in columns
            key_id, nonce, ciphertext = conn.execute("SELECT key_id, nonce, ciphertext FROM credentials").fetchone()
            assert len(key_id) == 16 and len(nonce) == 12 and len(ciphertext) == len(KEY) + 16
        for path in root.iterdir():
            assert KEY.encode() not in path.read_bytes()
        original = ciphertext
        assert c.put(P + "/credentials/cloud", json={"api_key": KEY}).status_code == 204
        with database(root) as conn:
            assert conn.execute("SELECT ciphertext FROM credentials").fetchone()[0] != original
    with _mock() as mock, app(root, EMPTY) as c:
        assert c.get(P + "/cloud/providers/cloud/models").status_code == 200
        assert _auth(mock["cloud_models"]) == f"Bearer {KEY}"


def test_missing_master_refuses_key_writes_without_probing(tmp_path: Path) -> None:
    with _mock() as mock, TestClient(build_instance_app(tmp_path / "lrm", registry(CONFIG), FAST)) as c:
        wait_for_kalm(c)
        count = len(mock.calls)
        response = c.put(P + "/credentials/other", json={"api_key": KEY})
        assert (response.status_code, error_code(response)) == (424, "credentials_unavailable")
        response = c.put(P + "/cloud/providers/new", json={"type": "openai_compatible",
                                                           "base_url": CLOUD_URL, "api_key": KEY})
        assert (response.status_code, error_code(response)) == (424, "credentials_unavailable")
        assert len(mock.calls) == count
        assert c.get(P + "/health").status_code == 200
        assert c.get(P + "/cloud/providers/other/models").status_code == 200  # keyless remains valid


@pytest.mark.parametrize("fault", ["missing", "wrong", "tampered", "swapped"])
def test_unreadable_credentials_never_become_anonymous(tmp_path: Path, fault: str) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        for provider in ("one", "two"):
            assert c.put(P + f"/cloud/providers/{provider}", json={"type": "openai_compatible",
                "base_url": CLOUD_URL, "api_key": KEY}).status_code == 201
        configure(c, cloud={"provider_id": "one", "model_id": "big"})
    key_file = tmp_path / "master.key"
    if fault == "wrong":
        master(key_file)
    elif fault in ("tampered", "swapped"):
        with database(root) as conn:
            if fault == "tampered":
                conn.execute("UPDATE credentials SET ciphertext=? WHERE upstream_id='one'", (b"corrupted",))
            else:
                conn.execute("UPDATE credentials SET nonce=(SELECT nonce FROM credentials WHERE upstream_id='two'), "
                             "ciphertext=(SELECT ciphertext FROM credentials WHERE upstream_id='two') "
                             "WHERE upstream_id='one'")
    with _mock() as mock, TestClient(build_instance_app(root, registry(EMPTY), FAST,
                                    master_key_file=None if fault == "missing" else key_file)) as c:
        assert c.get(P + "/health").status_code == 200
        assert c.get(P + "/cloud/providers").json()["providers"][0]["key_status"] == "unavailable"
        for response in (
            c.get(P + "/cloud/providers/one/models"),
            c.patch(P + "/model-settings", json={"cloud": {"provider_id": "one", "model_id": "big"}}),
            chat(c, "cloud-model"),
            c.put(P + "/cloud/providers/one", json={"type": "openai_compatible", "base_url": CLOUD_URL}),
        ):
            assert (response.status_code, error_code(response)) == (424, "credentials_unavailable")
        assert not mock.calls
        if fault != "missing":
            assert c.put(P + "/credentials/one", json={"api_key": NEW_KEY}).status_code == 204
            assert chat(c, "cloud-model").status_code == 200
            assert _auth(mock["cloud_chat"]) == f"Bearer {NEW_KEY}"
            if fault == "wrong":
                assert c.get(P + "/cloud/providers").json()["providers"][1]["key_status"] == "unavailable"
        assert c.delete(P + "/credentials/one").status_code == 204
        assert c.get(P + "/cloud/providers/one/models").status_code == 200
        assert _auth(mock["cloud_models"]) is None


def test_failed_rotation_keeps_old_ciphertext_and_working_key(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock() as mock, app(root, CONFIG) as c:
        assert c.put(P + "/credentials/other", json={"api_key": KEY}).status_code == 204
        with database(root) as conn:
            original = conn.execute("SELECT ciphertext FROM credentials").fetchone()[0]
        mock["other_models"].respond(401)
        assert c.put(P + "/credentials/other", json={"api_key": NEW_KEY}).status_code == 424
        with database(root) as conn:
            assert conn.execute("SELECT ciphertext FROM credentials").fetchone()[0] == original
        mock["other_models"].respond(json={"data": []})
        assert c.get(P + "/cloud/providers/other/models").status_code == 200
        assert _auth(mock["other_models"]) == f"Bearer {KEY}"
        assert c.put(P + "/credentials/other", json={"api_key": NEW_KEY}).status_code == 204
        assert c.get(P + "/cloud/providers/other/models").status_code == 200
        assert _auth(mock["other_models"]) == f"Bearer {NEW_KEY}"


def test_shadowed_provider_can_receive_a_new_deployment_bound_key(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, EMPTY) as c:
        assert c.put(P + "/cloud/providers/other", json={"type": "openai_compatible",
            "base_url": OTHER_URL, "api_key": KEY}).status_code == 201
    with _mock() as mock, app(root, CONFIG) as c:
        # Same ID and address, different definition source: the old credential must not be inherited.
        assert c.get(P + "/cloud/providers").json()["providers"][1]["key_status"] == "not_configured"
        assert c.put(P + "/credentials/other", json={"api_key": NEW_KEY}).status_code == 204
        assert c.get(P + "/cloud/providers/other/models").status_code == 200
        assert _auth(mock["other_models"]) == f"Bearer {NEW_KEY}"
    with _mock() as mock, app(root, EMPTY) as c:
        c.get(P + "/cloud/providers/other/models")
        assert _auth(mock["other_models"]) is None  # deployment-bound key does not flow back to API source


def test_provider_and_credential_transaction_rolls_back_together(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    cipher = CredentialCipher.from_file(master(tmp_path / "master.key"), (root,))
    store = InstanceStore(root, cipher)
    try:
        with database(root) as conn:
            conn.execute("CREATE TRIGGER reject_key BEFORE INSERT ON credentials BEGIN SELECT RAISE(ABORT, 'test'); END")
        with pytest.raises(sqlite3.IntegrityError):
            store.put_upstream(StoredUpstream("cloud", "openai_compatible", CLOUD_URL, None, 196608, "unknown"), KEY)
        assert store.upstreams() == ([], {})
    finally:
        store.close()


@pytest.mark.parametrize("location", ["data", "home", "workspace"])
def test_master_must_be_outside_persistent_mounts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                                                location: str) -> None:
    root = tmp_path / "home" / "lrm"
    roots = {"data": root, "home": root.parent, "workspace": tmp_path / "workspace"}
    for path in roots.values():
        path.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("SUPERCLAW_HOME", str(root.parent))
    monkeypatch.setenv("SUPERCLAW_WORKSPACE", str(roots["workspace"]))
    key_file = master(roots[location] / "master.key")
    with pytest.raises(RuntimeError, match="master key initialization failed"):
        with TestClient(build_instance_app(root, master_key_file=key_file)):
            pass
    assert not (root / FILE_NAME).exists()


@pytest.mark.parametrize("fault", ["missing", "invalid", "permissions"])
def test_explicit_bad_master_file_refuses_startup_without_echoing_content(tmp_path: Path, fault: str,
                                                                       caplog: pytest.LogCaptureFixture) -> None:
    key_file = tmp_path / "master.key"
    if fault != "missing":
        key_file.write_text(KEY)
        key_file.chmod(0o644 if fault == "permissions" else 0o600)
    with pytest.raises(RuntimeError):
        with TestClient(build_instance_app(tmp_path / "lrm", master_key_file=key_file)):
            pass
    assert KEY not in caplog.text


def test_unknown_credential_format_is_not_silently_discarded(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    with _mock(), app(root, CONFIG) as c:
        c.put(P + "/credentials/other", json={"api_key": KEY})
    with database(root) as conn:
        conn.execute("UPDATE credentials SET format=999")
    with pytest.raises(StoreFormatError):
        InstanceStore(root)


def test_legacy_store_is_rejected_without_changing_credentials(tmp_path: Path) -> None:
    root = tmp_path / "lrm"
    InstanceStore(root).close()
    with database(root) as conn:
        conn.execute("DROP TABLE credentials")
        conn.execute("CREATE TABLE credentials (owner TEXT, upstream_id TEXT, api_key TEXT)")
        conn.execute("INSERT INTO credentials VALUES ('instance', 'cloud', ?)", (KEY,))
        conn.execute("DELETE FROM model_settings")
        conn.execute("PRAGMA user_version=2")
    with pytest.raises(StoreFormatError):
        InstanceStore(root)
    with database(root) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 2
        assert conn.execute("SELECT api_key FROM credentials").fetchone()[0] == KEY
