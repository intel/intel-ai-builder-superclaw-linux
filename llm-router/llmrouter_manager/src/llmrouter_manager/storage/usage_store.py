# SPDX-License-Identifier: Apache-2.0
"""The single-user usage ledger in its own ``usage.sqlite3``.

Uses ``usage.ledger``: its tables, ``verify`` and ``record`` for the fixed owner.
The ledger is not required storage: a file that cannot be opened, is damaged or carries another schema version
disables recording with a warning, never blocks startup and is never overwritten. A failed write is logged and
does not affect the call. No query methods: the usage routes are not wired in single-user mode.
"""
from __future__ import annotations

import logging
import os
import sqlite3
import threading
from pathlib import Path

from ..serving.log import LOGGER
from . import ledger

USAGE_DB = "usage.sqlite3"
# The ledger's own schema version in this file, independent of ``lrm.sqlite3``.
SCHEMA_VERSION = 1
# A settle runs inside request cleanup, bounded by the 5 s stop drain; a locked write gives up well before.
BUSY_TIMEOUT_S = 1.0

_log = logging.getLogger(f"{LOGGER}.usage")


class _SchemaMismatch(sqlite3.DatabaseError):
    pass


def _create_private(path: Path) -> None:
    """Create the file owner-only so it never exists with umask-derived permissions; keep an existing one."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except FileExistsError:
        return
    os.close(fd)


def _open(path: Path, busy_timeout_s: float) -> sqlite3.Connection:
    _create_private(path)
    conn = sqlite3.connect(path, timeout=busy_timeout_s, isolation_level=None, check_same_thread=False)
    try:
        # Read-only checks first, so an unusable file is left byte-for-byte as found.
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if conn.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise sqlite3.DatabaseError("integrity check failed")
        tables = conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        if version == 0 and not tables:
            conn.executescript(f"BEGIN IMMEDIATE;\n{ledger.SCHEMA}PRAGMA user_version={SCHEMA_VERSION};\nCOMMIT;")
        elif version != SCHEMA_VERSION:
            raise _SchemaMismatch(f"unsupported usage ledger schema version {version}")
        ledger.verify(conn)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
    except BaseException:
        conn.close()
        raise
    return conn


def _reason(exc: BaseException) -> str:
    if isinstance(exc, _SchemaMismatch):
        return "schema_mismatch"
    if isinstance(exc, sqlite3.DatabaseError):
        return "damaged"
    return "unavailable"


class UsageStore:
    """Thread-safe: settles arrive from the threadpool and from request cleanup."""

    def __init__(self, data_dir: Path, *, busy_timeout_s: float = BUSY_TIMEOUT_S) -> None:
        """``data_dir``: the LRM data directory in the home volume (G-41), shared with ``lrm.sqlite3``. The file
        name is fixed here so the ledger never opens another database in that directory."""
        self.path = data_dir / USAGE_DB
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None
        try:
            self._conn = _open(self.path, busy_timeout_s)
        except (OSError, sqlite3.Error) as exc:
            # No path or message: the reason class is enough to act on and carries no deployment detail.
            _log.warning("usage_ledger.disabled reason=%s error=%s", _reason(exc), type(exc).__name__)

    @property
    def enabled(self) -> bool:
        return self._conn is not None

    def record(self, event: ledger.UsageEvent) -> bool:
        """One write transaction; False when disabled, closed, already recorded or the write failed. Never
        raises for a database error or an unstorable count, so the call's answer stays with the caller."""
        with self._lock:
            conn = self._conn
            if conn is None:
                return False
            try:
                conn.execute("BEGIN IMMEDIATE")
                recorded = ledger.record(conn, event)
                conn.execute("COMMIT")
                return recorded
            # OverflowError: a count beyond SQLite's 64-bit INTEGER, which reported usage must not turn into a 500.
            except (sqlite3.Error, OverflowError) as exc:
                _log.warning("usage.record_failed usage_request_id=%s call_type=%s reason=%s",
                             event.request_id, event.call_type, type(exc).__name__)
                return False
            finally:
                if conn.in_transaction:
                    try:
                        conn.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass  # The connection discards the transaction on close; the failure is logged above.

    def close(self) -> None:
        """Later records return False instead of landing after shutdown."""
        with self._lock:
            conn, self._conn = self._conn, None
            if conn is not None:
                conn.close()
