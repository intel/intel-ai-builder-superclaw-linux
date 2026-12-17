# SPDX-License-Identifier: Apache-2.0
"""Ledger tables; the caller owns the connection and transactions.

``usage_events`` has one row per model call. ``user_usage`` aggregates the calls by call type and actual
upstream/model, and ``platform_usage`` keeps the same lifetime total. A call is committed once, in one transaction;
a request_id already in ``usage_events`` or ``orphan_requests`` is never counted again. Every call is recorded under
the fixed owner (``userid``); ``orphan_requests`` is no longer written.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Literal

CallType = Literal["chat", "embedding"]
Outcome = Literal["completed", "cancelled", "failed", "not_sent"]
TokensSource = Literal["upstream", "counted"]

_AGGREGATE_COLUMNS = """
    requests INTEGER NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    counted_requests INTEGER NOT NULL,
    counted_prompt_tokens INTEGER NOT NULL,
"""

SCHEMA = f"""
CREATE TABLE usage_events (
    seq INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    userid TEXT NOT NULL,
    call_type TEXT NOT NULL CHECK(call_type IN ('chat', 'embedding')),
    session_id TEXT,
    message_id TEXT,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    config_revision INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('completed', 'cancelled', 'failed', 'not_sent')),
    tokens_source TEXT CHECK(tokens_source IN ('upstream', 'counted')),
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    duration_ms INTEGER NOT NULL,
    alias TEXT,
    routed_alias TEXT,
    route_reason TEXT,
    window_check TEXT,
    CHECK((tokens_source IS NULL) = (prompt_tokens IS NULL))
);
CREATE INDEX usage_events_by_session ON usage_events(userid, session_id);
CREATE INDEX usage_events_by_message ON usage_events(userid, message_id);
CREATE TABLE user_usage (
    userid TEXT NOT NULL,
    call_type TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,{_AGGREGATE_COLUMNS}
    PRIMARY KEY (userid, call_type, provider_id, model_id)
) WITHOUT ROWID;
CREATE TABLE platform_usage (
    call_type TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,{_AGGREGATE_COLUMNS}
    PRIMARY KEY (call_type, provider_id, model_id)
) WITHOUT ROWID;
CREATE TABLE orphan_requests (
    request_id TEXT PRIMARY KEY
) WITHOUT ROWID;
"""

_EVENT_COLUMNS = ("request_id", "userid", "call_type", "session_id", "message_id", "provider_id", "model_id",
                  "config_revision", "outcome", "tokens_source", "prompt_tokens", "completion_tokens",
                  "total_tokens", "duration_ms", "alias", "routed_alias", "route_reason", "window_check")
_TOTAL_COLUMNS = ("requests", "prompt_tokens", "completion_tokens", "total_tokens", "counted_requests",
                  "counted_prompt_tokens")


def verify(conn: sqlite3.Connection) -> None:
    """Fail on a database whose ledger tables lack a required column."""
    conn.execute(f"SELECT seq, {', '.join(_EVENT_COLUMNS)} FROM usage_events LIMIT 0")
    for table, key in (("user_usage", "userid, call_type"), ("platform_usage", "call_type")):
        conn.execute(f"SELECT {key}, provider_id, model_id, {', '.join(_TOTAL_COLUMNS)} FROM {table} LIMIT 0")
    conn.execute("SELECT request_id FROM orphan_requests LIMIT 0")


@dataclass(frozen=True)
class Tokens:
    """``upstream``: the provider's usage. ``counted``: the router's admission count of the prompt, for a call
    that ended without usage; its completion is unknown, never zero."""
    source: TokensSource
    prompt: int
    completion: int | None = None
    total: int | None = None


def _count(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def chat_tokens(usage: object) -> Tokens | None:
    """A chat response's usage object; None when absent or missing the prompt or completion count."""
    if not isinstance(usage, dict):
        return None
    prompt, completion = _count(usage.get("prompt_tokens")), _count(usage.get("completion_tokens"))
    if prompt is None or completion is None:
        return None
    total = _count(usage.get("total_tokens"))
    return Tokens("upstream", prompt, completion, prompt + completion if total is None else total)


def embedding_tokens(prompt: int | None, total: int | None) -> Tokens | None:
    """An embedding call's usage; None if the upstream does not report a prompt count."""
    if prompt is None:
        return None
    return Tokens("upstream", prompt, None, prompt if total is None else total)


@dataclass(frozen=True)
class UsageEvent:
    request_id: str
    userid: str
    call_type: CallType
    session_id: str | None
    message_id: str | None
    provider_id: str
    model_id: str
    config_revision: int
    outcome: Outcome
    # None when nothing reached the provider (``not_sent``): the event is kept, no total changes.
    tokens: Tokens | None
    duration_ms: int
    # Chat only: requested alias, serving role, how the role was chosen and the context window check.
    alias: str | None = None
    routed_alias: str | None = None
    route_reason: str | None = None
    window_check: str | None = None


def _upsert(table: str, key: tuple[str, ...]) -> str:
    columns = (*key, *_TOTAL_COLUMNS)
    updates = ", ".join(f"{c}={c}+excluded.{c}" for c in _TOTAL_COLUMNS)
    return (f"INSERT INTO {table}({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))}) "
            f"ON CONFLICT({', '.join(key)}) DO UPDATE SET {updates}")


_UPSERT_USER = _upsert("user_usage", ("userid", "call_type", "provider_id", "model_id"))
_UPSERT_PLATFORM = _upsert("platform_usage", ("call_type", "provider_id", "model_id"))
_INSERT_EVENT = (f"INSERT INTO usage_events({', '.join(_EVENT_COLUMNS)}) "
                 f"VALUES ({', '.join('?' * len(_EVENT_COLUMNS))})")
_RECORDED = ("SELECT 1 FROM usage_events WHERE request_id=? "
             "UNION ALL SELECT 1 FROM orphan_requests WHERE request_id=?")


def record(conn: sqlite3.Connection, event: UsageEvent) -> bool:
    """Inside the caller's write transaction. False when this request_id is already recorded; the totals then stay
    as they are."""
    if conn.execute(_RECORDED, (event.request_id, event.request_id)).fetchone() is not None:
        return False
    tokens = event.tokens
    conn.execute(_INSERT_EVENT, (
        event.request_id, event.userid, event.call_type, event.session_id, event.message_id,
        event.provider_id, event.model_id, event.config_revision, event.outcome,
        tokens.source if tokens else None, tokens.prompt if tokens else None,
        tokens.completion if tokens else None, tokens.total if tokens else None, event.duration_ms,
        event.alias, event.routed_alias, event.route_reason, event.window_check))
    if tokens is None:
        return True
    if tokens.source == "upstream":
        increment = (1, tokens.prompt, tokens.completion or 0, tokens.total or 0, 0, 0)
    else:
        increment = (0, 0, 0, 0, 1, tokens.prompt)
    key = (event.call_type, event.provider_id, event.model_id)
    conn.execute(_UPSERT_USER, (event.userid, *key, *increment))
    conn.execute(_UPSERT_PLATFORM, (*key, *increment))
    return True
