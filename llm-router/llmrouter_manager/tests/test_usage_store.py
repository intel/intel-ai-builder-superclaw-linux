# SPDX-License-Identifier: Apache-2.0
"""The single-user ledger in its own ``usage.sqlite3``."""
from __future__ import annotations

import logging
import sqlite3
import sys
import uuid
from pathlib import Path
from typing import Iterator

import pytest

from llmrouter_manager.storage.ledger import CallType, Outcome, Tokens, UsageEvent
from llmrouter_manager.storage.store import OWNER
from llmrouter_manager.storage.usage_store import SCHEMA_VERSION, USAGE_DB, UsageStore

UPSTREAM = Tokens("upstream", 120, 30, 150)
COUNTED = Tokens("counted", 120)


def event(outcome: Outcome = "completed", tokens: Tokens | None = UPSTREAM, *, request_id: str | None = None,
          provider_id: str = "cloud-1", call_type: CallType = "chat") -> UsageEvent:
    return UsageEvent(request_id or uuid.uuid4().hex, OWNER, call_type, "ses-1", "msg-1", provider_id,
                      "org/model", 3, outcome, tokens, 42, "auto", "cloud", "scored", "fits")


def rows(path: Path, sql: str) -> list[tuple[object, ...]]:
    conn = sqlite3.connect(path)
    try:
        return conn.execute(sql).fetchall()
    finally:
        conn.close()


@pytest.fixture
def db(tmp_path: Path) -> Path:
    return tmp_path / "lrm" / USAGE_DB


@pytest.fixture
def store(db: Path) -> Iterator[UsageStore]:
    s = UsageStore(db.parent)
    yield s
    s.close()


def test_fresh_directory_creates_versioned_ledger(store: UsageStore, db: Path) -> None:
    assert store.enabled
    assert store.path == db and db.name == "usage.sqlite3"
    assert rows(db, "PRAGMA user_version") == [(SCHEMA_VERSION,)]
    tables = {r[0] for r in rows(db, "SELECT name FROM sqlite_master WHERE type='table'")}
    assert tables == {"usage_events", "user_usage", "platform_usage", "orphan_requests"}


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permissions")
def test_ledger_file_is_owner_only(store: UsageStore, db: Path) -> None:
    assert db.stat().st_mode & 0o777 == 0o600


def test_recording_rules_follow_the_ledger(store: UsageStore, db: Path) -> None:
    assert store.record(event("completed", UPSTREAM))
    assert store.record(event("cancelled", COUNTED))
    assert store.record(event("failed", COUNTED))
    assert store.record(event("not_sent", None))
    assert store.record(event("completed", Tokens("upstream", 8, None, 8), provider_id="local-1",
                              call_type="embedding"))
    outcomes = rows(db, "SELECT outcome, tokens_source, prompt_tokens, completion_tokens, userid "
                        "FROM usage_events ORDER BY seq")
    assert outcomes == [("completed", "upstream", 120, 30, OWNER), ("cancelled", "counted", 120, None, OWNER),
                        ("failed", "counted", 120, None, OWNER), ("not_sent", None, None, None, OWNER),
                        ("completed", "upstream", 8, None, OWNER)]
    chat = rows(db, "SELECT requests, prompt_tokens, completion_tokens, counted_requests, counted_prompt_tokens "
                    "FROM user_usage WHERE call_type='chat'")
    assert chat == [(1, 120, 30, 2, 240)]
    # Single-user: the personal and platform totals agree, and no call is ever orphaned.
    totals = "SELECT call_type, provider_id, model_id, requests, prompt_tokens FROM {} ORDER BY call_type"
    assert rows(db, totals.format("user_usage")) == rows(db, totals.format("platform_usage")) == \
        [("chat", "cloud-1", "org/model", 1, 120), ("embedding", "local-1", "org/model", 1, 8)]
    assert rows(db, "SELECT COUNT(*) FROM orphan_requests") == [(0,)]


def test_request_id_is_recorded_once(store: UsageStore, db: Path) -> None:
    assert store.record(event(request_id="r1"))
    assert not store.record(event(request_id="r1"))
    assert rows(db, "SELECT requests, prompt_tokens FROM platform_usage") == [(1, 120)]


def test_local_and_cloud_at_one_address_stay_distinct(store: UsageStore, db: Path) -> None:
    store.record(event(provider_id="local-1"))
    store.record(event(provider_id="cloud-1"))
    assert rows(db, "SELECT provider_id FROM user_usage ORDER BY provider_id") == [("cloud-1",), ("local-1",)]


def test_deleted_file_starts_a_new_ledger(db: Path) -> None:
    UsageStore(db.parent).close()
    db.unlink()
    store = UsageStore(db.parent)
    assert store.enabled and store.record(event())
    store.close()


@pytest.mark.parametrize(("content", "reason"), [
    (b"not a database, just bytes" * 200, "damaged"),
    (None, "schema_mismatch"),
])
def test_unusable_file_disables_recording_and_is_kept(db: Path, content: bytes | None, reason: str,
                                                      caplog: pytest.LogCaptureFixture) -> None:
    if content is None:
        UsageStore(db.parent).close()
        conn = sqlite3.connect(db)
        conn.execute(f"PRAGMA user_version={SCHEMA_VERSION + 1}")
        conn.close()
    else:
        db.parent.mkdir(parents=True)
        db.write_bytes(content)
    before = db.read_bytes()
    with caplog.at_level(logging.WARNING):
        store = UsageStore(db.parent)
    assert not store.enabled
    assert not store.record(event())
    store.close()
    assert db.read_bytes() == before
    assert f"usage_ledger.disabled reason={reason}" in caplog.text
    assert str(db.parent) not in caplog.text


def test_a_foreign_database_is_not_adopted(db: Path) -> None:
    """Even a database of another schema renamed to the ledger file is refused, not migrated or written."""
    db.parent.mkdir(parents=True)
    conn = sqlite3.connect(db)
    conn.executescript("CREATE TABLE users (userid TEXT); PRAGMA user_version=2;")
    conn.close()
    store = UsageStore(db.parent)
    assert not store.enabled
    store.close()


def test_ledger_ignores_other_databases_in_the_directory(db: Path) -> None:
    db.parent.mkdir(parents=True)
    users = db.parent / "users.sqlite3"
    conn = sqlite3.connect(users)
    conn.executescript("CREATE TABLE users (userid TEXT); PRAGMA user_version=2;")
    conn.close()
    before = users.read_bytes()
    store = UsageStore(db.parent)
    assert store.enabled and store.record(event())
    store.close()
    assert users.read_bytes() == before
    assert rows(db, "SELECT COUNT(*) FROM usage_events") == [(1,)]


def test_missing_ledger_table_disables_recording(db: Path) -> None:
    UsageStore(db.parent).close()
    conn = sqlite3.connect(db)
    conn.execute("DROP TABLE orphan_requests")
    conn.close()
    store = UsageStore(db.parent)
    assert not store.enabled
    store.close()


def test_locked_database_skips_the_record_and_stays_enabled(db: Path, caplog: pytest.LogCaptureFixture) -> None:
    store = UsageStore(db.parent, busy_timeout_s=0.05)
    other = sqlite3.connect(db, isolation_level=None)
    other.execute("BEGIN EXCLUSIVE")
    with caplog.at_level(logging.WARNING):
        assert not store.record(event(request_id="r1"))
    assert "usage.record_failed usage_request_id=r1 call_type=chat reason=OperationalError" in caplog.text
    other.execute("ROLLBACK")
    other.close()
    assert store.enabled and store.record(event(request_id="r2"))
    assert rows(db, "SELECT request_id FROM usage_events") == [("r2",)]
    store.close()


def test_record_after_close_is_rejected(db: Path) -> None:
    store = UsageStore(db.parent)
    store.close()
    assert not store.record(event())
    assert rows(db, "SELECT COUNT(*) FROM usage_events") == [(0,)]
