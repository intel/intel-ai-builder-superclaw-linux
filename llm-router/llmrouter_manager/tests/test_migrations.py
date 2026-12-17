# SPDX-License-Identifier: Apache-2.0
"""Forward migration of a store captured with the real baseline implementation."""
from __future__ import annotations

import logging
import shutil
import sqlite3
from pathlib import Path
from typing import Callable

import pytest

from llmrouter_manager.storage import store as module
from llmrouter_manager.storage.credentials import CredentialCipher
from llmrouter_manager.storage.store import InstanceStore, StoreFormatError

FIXTURES = Path(__file__).parent / "fixtures"


def baseline(tmp_path: Path, name: str = "format-5.sqlite3") -> Path:
    root = tmp_path / "lrm"
    root.mkdir()
    shutil.copyfile(FIXTURES / name, root / module.FILE_NAME)
    return root


def cipher_for(tmp_path: Path, root: Path) -> CredentialCipher:
    master = tmp_path / "test-master.key"
    shutil.copyfile(FIXTURES / "test-master.key", master)
    master.chmod(0o600)
    return CredentialCipher.from_file(master, (root,))


def test_real_baseline_preserves_settings_and_decrypts_keys_once(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    root = baseline(tmp_path)
    master = tmp_path / "test-master.key"
    shutil.copyfile(FIXTURES / "test-master.key", master)
    master.chmod(0o600)
    cipher = CredentialCipher.from_file(master, (root,))
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        settings = conn.execute("SELECT * FROM model_settings").fetchall()
        credentials = conn.execute("SELECT * FROM credentials").fetchall()
    caplog.set_level(logging.INFO)
    for _ in range(2):
        store = InstanceStore(root, cipher)
        upstreams, keys = store.upstreams()
        assert {u.upstream_id: u.default_context for u in upstreams} == {
            "cloud": 1048576, "explicit": 65536, "local": 196608}
        assert all(key.api_key == "upgrade-fixture-test-key" for key in keys.values())
        assert store.settings().saved.cloud == module.CloudModel("cloud", "fixture")
        store.close()
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 8
        migrated_settings = conn.execute("SELECT * FROM model_settings").fetchall()
        # 6 to 7 adds two vision columns, 7 to 8 two efforts and two effort records.
        assert [row[:-6] for row in migrated_settings] == settings
        assert all(row[-6:] == (None, None, "model_default", "model_default", None, None) for row in migrated_settings)
        assert conn.execute("SELECT * FROM credentials").fetchall() == credentials
    assert caplog.text.count("migration.finished") == 1
    assert "steps=3" in caplog.text
    assert "upgrade-fixture-test-key" not in caplog.text


def test_real_format_7_keeps_settings_and_starts_every_model_at_default_effort(tmp_path: Path) -> None:
    root = baseline(tmp_path, "format-7.sqlite3")
    cipher = cipher_for(tmp_path, root)
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        before = conn.execute("SELECT * FROM model_settings ORDER BY state").fetchall()
    store = InstanceStore(root, cipher)
    try:
        state = store.settings()
        # Startup applies the pending saved copy, as it does for a current store.
        assert state.saved.cloud == state.effective.cloud == module.CloudModel("cloud", "fixture-next")
        assert (state.effective.local_vision, state.effective.cloud_vision) == (True, None)
        assert (state.saved_revision, state.effective_revision, state.pending) == (2, 2, False)
        for copy in (state.saved, state.effective):
            assert (copy.local_effort, copy.cloud_effort) == ("model_default", "model_default")
            assert copy.efforts("local") == copy.efforts("cloud") == ["model_default"]
        _, keys = store.upstreams()
        assert {name: key.api_key for name, key in keys.items()} == {
            "cloud": "upgrade-fixture-test-key", "local": "upgrade-fixture-test-key"}
    finally:
        store.close()
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        rows = conn.execute("SELECT * FROM model_settings ORDER BY state").fetchall()
    # The saved row is unchanged apart from the added columns; the effective row is its applied copy.
    saved_before = next(r for r in before if r[1] == "saved")
    saved_after = next(r for r in rows if r[1] == "saved")
    assert saved_after[:-4] == saved_before
    assert saved_after[-4:] == ("model_default", "model_default", None, None)


def test_migrated_and_new_stores_share_one_schema_and_keep_efforts_across_restart(tmp_path: Path) -> None:
    root = baseline(tmp_path, "format-7.sqlite3")
    InstanceStore(root).close()
    fresh = tmp_path / "fresh"
    InstanceStore(fresh).close()

    def schema(path: Path) -> list[tuple[str, str, int, object]]:
        with sqlite3.connect(path / module.FILE_NAME) as conn:
            return [(r[1], r[2], r[3], r[4]) for r in conn.execute("PRAGMA table_info(model_settings)")]

    assert schema(root) == schema(fresh)
    store = InstanceStore(fresh)
    try:
        store.save(module.ModelSettings("q", module.CloudModel("c", "m"), 0.5, None, None, "off", "high",
                                        {"off": "enable_thinking_false"}, {"low": "effort", "high": "effort"}))
        store.apply()
    finally:
        store.close()
    store = InstanceStore(fresh)
    try:
        effective = store.settings().effective
        assert (effective.local_effort, effective.cloud_effort) == ("off", "high")
        assert effective.efforts("local") == ["model_default", "off"]
        assert effective.efforts("cloud") == ["model_default", "low", "high"]
        assert effective.support("local") == {"off": "enable_thinking_false"}
    finally:
        store.close()


def _missing_table(conn: sqlite3.Connection) -> None:
    conn.execute("SELECT * FROM sensitive_test_content")


def _write_refused(conn: sqlite3.Connection) -> None:
    # A real non-schema SQLite failure (SQLITE_READONLY), standing in for a lock, a full disk or an I/O error.
    conn.execute("PRAGMA query_only=ON")
    conn.execute("UPDATE upstreams SET display_name='sensitive-test-content'")


def _unexpected(conn: sqlite3.Connection) -> None:
    raise RuntimeError("sensitive-test-content")


@pytest.mark.parametrize(("failure", "reason"), [(_missing_table, "unsupported_format"),
                                                 (_write_refused, "migration_failed"), (_unexpected, None)])
def test_second_step_failure_rolls_back_the_whole_chain(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                                                       caplog: pytest.LogCaptureFixture,
                                                       failure: Callable[[sqlite3.Connection], None],
                                                       reason: str | None) -> None:
    root = baseline(tmp_path)
    def fail(conn: sqlite3.Connection) -> dict[str, int]:
        conn.execute("CREATE TABLE rolled_back (id INTEGER)")
        failure(conn)
        return {}

    monkeypatch.setattr(module, "_MIGRATIONS", {5: module._raise_default_cloud_windows, 6: fail,
                                                7: module._add_reasoning_effort})
    caplog.set_level(logging.INFO)
    with pytest.raises(StoreFormatError if reason else RuntimeError) as error:
        InstanceStore(root)
    if reason:
        assert (error.value.reason, error.value.from_version) == (reason, 5)
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 5
        assert conn.execute("SELECT default_context FROM upstreams WHERE upstream_id='cloud'").fetchone()[0] == 196608
        assert conn.execute("SELECT name FROM sqlite_master WHERE name='rolled_back'").fetchone() is None
    assert "migration.failed" in caplog.text
    assert "migration.finished" not in caplog.text
    assert "sensitive-test-content" not in caplog.text


@pytest.mark.parametrize(("version", "reason"), [(9, "data_newer_than_image"), (4, "unsupported_format"),
                                                (0, "unsupported_format")])
def test_refused_versions_preserve_data(tmp_path: Path, version: int, reason: str) -> None:
    root = baseline(tmp_path)
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        conn.execute(f"PRAGMA user_version={version}")
        before = conn.execute("SELECT * FROM upstreams").fetchall()
    with pytest.raises(StoreFormatError) as error:
        InstanceStore(root)
    assert (error.value.reason, error.value.from_version) == (reason, version)
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == version
        assert conn.execute("SELECT * FROM upstreams").fetchall() == before


def test_missing_chain_refuses_before_changing_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = baseline(tmp_path)
    monkeypatch.setattr(module, "_MIGRATIONS", {})
    with pytest.raises(StoreFormatError, match="unsupported_format"):
        InstanceStore(root)
    with sqlite3.connect(root / module.FILE_NAME) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 5
