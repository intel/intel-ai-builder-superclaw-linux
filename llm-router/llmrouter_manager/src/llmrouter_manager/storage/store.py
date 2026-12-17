# SPDX-License-Identifier: Apache-2.0
"""``lrm.sqlite3`` stores saved and effective model settings, API-configured upstreams, and their encrypted keys.

The file carries a format version. Formats 5, 6 and 7 are upgraded in place (cloud windows still at the former default
raised to 1M; image input of the saved models unknown; reasoning effort `model_default` with no probed efforts); older
versions refuse startup rather than silently retaining the former ``edge`` upstream ID. Rows carry a
fixed owner, kept from the table layout; the owner never appears in an API.

Keys are AES-256-GCM encrypted in the same transaction as provider changes. The master key is never stored here.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping

from ..errors import RouterError
from ..serving.log import LOGGER
from .credentials import CREDENTIAL_FORMAT, CredentialBinding, CredentialCipher, StoredCredential, address_digest

FILE_NAME = "lrm.sqlite3"
FORMAT_VERSION = 8
MIN_FORMAT_VERSION = 5
OWNER = "instance"
DEFAULT_ROUTING_BALANCE = 0.7
# Reasoning efforts in contract order (LrmReasoningEffort); `model_default` sends no reasoning parameter.
EFFORTS = ("model_default", "off", "low", "medium", "high")
_EFFORT_CHECK = "IN (" + ", ".join(f"'{e}'" for e in EFFORTS) + ")"

_log = logging.getLogger(LOGGER)

_SAVED = "saved"
_EFFECTIVE = "effective"
_CREDENTIALS_SCHEMA = """
CREATE TABLE credentials (
    owner TEXT NOT NULL,
    upstream_id TEXT NOT NULL,
    base_url_digest TEXT NOT NULL,
    managed_by TEXT NOT NULL CHECK(managed_by IN ('deployment', 'user')),
    protocol TEXT NOT NULL,
    format INTEGER NOT NULL,
    key_id TEXT NOT NULL,
    nonce BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    PRIMARY KEY (owner, upstream_id)
);
"""


_SCHEMA = f"""
CREATE TABLE model_settings (
    owner TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('{_SAVED}', '{_EFFECTIVE}')),
    revision INTEGER NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991),
    local_model_id TEXT,
    cloud_provider_id TEXT,
    cloud_model_id TEXT,
    routing_balance REAL NOT NULL DEFAULT {DEFAULT_ROUTING_BALANCE} CHECK(routing_balance BETWEEN 0 AND 1),
    local_vision INTEGER CHECK(local_vision IN (0, 1)),
    cloud_vision INTEGER CHECK(cloud_vision IN (0, 1)),
    local_reasoning_effort TEXT NOT NULL DEFAULT 'model_default' CHECK(local_reasoning_effort {_EFFORT_CHECK}),
    cloud_reasoning_effort TEXT NOT NULL DEFAULT 'model_default' CHECK(cloud_reasoning_effort {_EFFORT_CHECK}),
    local_reasoning_support TEXT,
    cloud_reasoning_support TEXT,
    PRIMARY KEY (owner, state),
    CHECK((cloud_provider_id IS NULL) = (cloud_model_id IS NULL))
);
INSERT INTO model_settings(owner, state) VALUES ('{OWNER}', '{_SAVED}'), ('{OWNER}', '{_EFFECTIVE}');
CREATE TABLE upstreams (
    owner TEXT NOT NULL,
    upstream_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    type TEXT NOT NULL,
    base_url TEXT NOT NULL,
    display_name TEXT,
    default_context INTEGER NOT NULL CHECK(default_context > 0),
    default_tokenizer TEXT NOT NULL,
    PRIMARY KEY (owner, upstream_id)
);
{_CREDENTIALS_SCHEMA}
"""


class StoreFormatError(Exception):
    """This build cannot read the store. Preserve it for diagnosis or a compatible newer image."""

    def __init__(self, reason: str, from_version: int | None = None) -> None:
        self.reason = reason
        self.from_version = from_version
        super().__init__(f"LRM store {reason}")


def _raise_default_cloud_windows(conn: sqlite3.Connection) -> dict[str, int]:
    """5 to 6: cloud providers still at the former 192K default take the 1M default (§2.5); declared windows stay.
    The values are fixed here rather than read from the current default, which later versions may change."""
    changed = conn.execute("UPDATE upstreams SET default_context=? WHERE upstream_id != 'local' AND default_context=?",
                           (1048576, 196608)).rowcount
    return {"cloud_upstreams": changed}


def _add_model_vision(conn: sqlite3.Connection) -> dict[str, int]:
    """6 to 7: whether each saved model takes image input; NULL (unknown) keeps the earlier behaviour until a save."""
    conn.execute("ALTER TABLE model_settings ADD COLUMN local_vision INTEGER CHECK(local_vision IN (0, 1))")
    conn.execute("ALTER TABLE model_settings ADD COLUMN cloud_vision INTEGER CHECK(cloud_vision IN (0, 1))")
    return {}


def _add_reasoning_effort(conn: sqlite3.Connection) -> dict[str, int]:
    """7 to 8: each saved model's default reasoning effort ('model_default') and the efforts it accepted (NULL: not probed,
    so only 'model_default' until the model is saved again). The effort list is fixed here, not read from EFFORTS."""
    check = "IN ('model_default', 'off', 'low', 'medium', 'high')"
    for role in ("local", "cloud"):
        conn.execute(f"ALTER TABLE model_settings ADD COLUMN {role}_reasoning_effort TEXT NOT NULL DEFAULT 'model_default' "
                     f"CHECK({role}_reasoning_effort {check})")
    for role in ("local", "cloud"):
        conn.execute(f"ALTER TABLE model_settings ADD COLUMN {role}_reasoning_support TEXT")
    return {}


# Immutable published forward steps, keyed by source version. The complete chain commits once.
_MIGRATIONS: dict[int, Callable[[sqlite3.Connection], dict[str, int]]] = {
    5: _raise_default_cloud_windows, 6: _add_model_vision, 7: _add_reasoning_effort}


@dataclass(frozen=True)
class CloudModel:
    provider_id: str
    model_id: str


@dataclass(frozen=True)
class ModelSettings:
    local_model_id: str | None
    cloud: CloudModel | None
    routing_balance: float
    # Whether each model takes image input, from its save-time probe; None is unknown. Not part of the view.
    local_vision: bool | None = None
    cloud_vision: bool | None = None
    # Default reasoning effort of each model, one of EFFORTS.
    local_effort: str = "model_default"
    cloud_effort: str = "model_default"
    # Efforts other than `model_default` each model accepted at save, mapped to how each is sent ("effort" or an off
    # encoding name); None when not probed. Not part of the view.
    local_support: Mapping[str, str] | None = None
    cloud_support: Mapping[str, str] | None = None

    def view(self) -> dict[str, Any]:
        return {
            "local": None if self.local_model_id is None else
            {"model_id": self.local_model_id, "reasoning_effort": self.local_effort},
            "cloud": None if self.cloud is None else
            {"provider_id": self.cloud.provider_id, "model_id": self.cloud.model_id,
             "reasoning_effort": self.cloud_effort},
            "routing_balance": self.routing_balance,
        }

    def efforts(self, role: str) -> list[str]:
        """The efforts available to ``role`` ("local" or "cloud"), in EFFORTS order, always with `model_default`."""
        support = self.local_support if role == "local" else self.cloud_support
        return [e for e in EFFORTS if e == "model_default" or (support is not None and e in support)]

    def effort(self, role: str) -> str:
        return self.local_effort if role == "local" else self.cloud_effort

    def support(self, role: str) -> Mapping[str, str]:
        support = self.local_support if role == "local" else self.cloud_support
        return {} if support is None else support


@dataclass(frozen=True)
class SettingsState:
    saved: ModelSettings
    effective: ModelSettings
    saved_revision: int
    effective_revision: int

    @property
    def pending(self) -> bool:
        return self.saved != self.effective


@dataclass(frozen=True)
class StoredUpstream:
    """An upstream added through the API; ``upstream_id`` ``local`` is the local-model upstream."""
    upstream_id: str
    type: str
    base_url: str
    display_name: str | None
    default_context: int
    default_tokenizer: str


def _prepare_files(path: Path) -> None:
    """Owner-only directory and database file; a failure aborts startup rather than exposing the store."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    # Created here so the file never exists with umask-derived permissions; -wal/-shm inherit its mode.
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
    for sidecar in (path.with_name(path.name + "-wal"), path.with_name(path.name + "-shm")):
        if sidecar.exists():
            os.chmod(sidecar, 0o600, follow_symlinks=False)


class InstanceStore:
    def __init__(self, data_root: Path, cipher: CredentialCipher | None = None) -> None:
        path = data_root / FILE_NAME
        _prepare_files(path)
        self._lock = threading.RLock()
        self._closed = False
        self._cipher = cipher
        self._conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        try:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=FULL")
            self._conn.execute("PRAGMA secure_delete=ON")
            if self._conn.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise sqlite3.DatabaseError("LRM store integrity check failed")
            version = self._conn.execute("PRAGMA user_version").fetchone()[0]
            tables = self._conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            if version == 0 and not tables:
                self._conn.executescript(f"BEGIN IMMEDIATE;\n{_SCHEMA}PRAGMA user_version={FORMAT_VERSION};\nCOMMIT;")
            else:
                self._migrate(version)
            if self._conn.execute("SELECT 1 FROM credentials WHERE format != ? LIMIT 1",
                                  (CREDENTIAL_FORMAT,)).fetchone():
                raise StoreFormatError("unsupported_credential_format", FORMAT_VERSION)
            # Saved settings become effective at startup (instance-design.md, model settings and upstream keys); this also
            # checks the required rows exist.
            self.apply()
        except BaseException:
            self._conn.close()
            raise

    def _migrate(self, version: int) -> None:
        """Run the forward steps from ``version`` to the current format; without a path, startup is refused."""
        if version == FORMAT_VERSION:
            return
        started = time.monotonic()
        completed = 0
        try:
            with self._transaction(write=True) as conn:
                version = conn.execute("PRAGMA user_version").fetchone()[0]
                if version == FORMAT_VERSION:
                    return
                if version > FORMAT_VERSION:
                    raise StoreFormatError("data_newer_than_image", version)
                if version < MIN_FORMAT_VERSION or any(v not in _MIGRATIONS for v in range(version, FORMAT_VERSION)):
                    raise StoreFormatError("unsupported_format", version)
                _log.info("migration.started store=lrm from_version=%d to_version=%d steps=0 duration_ms=0",
                          version, FORMAT_VERSION)
                for source in range(version, FORMAT_VERSION):
                    counts = _MIGRATIONS[source](conn)
                    completed += 1
                    _log.info("migration.step_finished store=lrm from_version=%d to_version=%d steps=%d duration_ms=%d %s",
                              source, source + 1, completed, (time.monotonic() - started) * 1000,
                              " ".join(f"{name}={count}" for name, count in counts.items()))
                conn.execute(f"PRAGMA user_version={FORMAT_VERSION}")
            _log.info("migration.finished store=lrm from_version=%d to_version=%d steps=%d duration_ms=%d",
                      version, FORMAT_VERSION, completed, (time.monotonic() - started) * 1000)
        except Exception as exc:
            # Operation boundary: report even an unexpected step failure, without swallowing it or its rollback.
            _log.error("migration.failed store=lrm from_version=%d to_version=%d steps=%d duration_ms=%d error_type=%s",
                       version, FORMAT_VERSION, completed, (time.monotonic() - started) * 1000, type(exc).__name__)
            if isinstance(exc, sqlite3.OperationalError):
                # Only a schema mismatch (missing table or column) is a format problem; locks, a full disk or I/O
                # errors are failures to retry once their cause is fixed.
                schema = getattr(exc, "sqlite_errorname", None) == "SQLITE_ERROR"
                raise StoreFormatError("unsupported_format" if schema else "migration_failed", version) from exc
            raise

    @contextmanager
    def _transaction(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        with self._lock:
            if self._closed:
                raise sqlite3.ProgrammingError("LRM store is closed")
            self._conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            try:
                yield self._conn
                self._conn.execute("COMMIT")
            except BaseException:
                if self._conn.in_transaction:
                    self._conn.execute("ROLLBACK")
                raise

    def settings(self) -> SettingsState:
        with self._transaction() as conn:
            return self._read(conn)

    def save(self, settings: ModelSettings) -> SettingsState:
        """Replace the saved copy; every save counts, even one equal to the current copy."""
        with self._transaction(write=True) as conn:
            self._write(conn, _SAVED, settings)
            return self._read(conn)

    def apply(self) -> SettingsState:
        """Make the saved copy effective in one transaction; a no-op when nothing is pending."""
        with self._transaction(write=True) as conn:
            state = self._read(conn)
            if not state.pending:
                return state
            self._write(conn, _EFFECTIVE, state.saved)
            return self._read(conn)

    def upstreams(self) -> tuple[list[StoredUpstream], dict[str, StoredCredential]]:
        """API-defined upstreams and decrypted credentials (or unavailable records), read in one snapshot."""
        with self._transaction() as conn:
            rows = conn.execute(
                "SELECT upstream_id, type, base_url, display_name, default_context, default_tokenizer "
                "FROM upstreams WHERE owner=? ORDER BY position", (OWNER,)).fetchall()
            keys = conn.execute("SELECT * FROM credentials WHERE owner=?", (OWNER,)).fetchall()
        credentials: dict[str, StoredCredential] = {}
        for row in keys:
            binding = CredentialBinding(OWNER, row["upstream_id"], row["managed_by"], row["protocol"],
                                        row["base_url_digest"])
            key = None if self._cipher is None or row["format"] != CREDENTIAL_FORMAT else self._cipher.decrypt(
                binding, row["key_id"], row["nonce"], row["ciphertext"])
            credentials[binding.upstream_id] = StoredCredential(binding, key)
        return ([StoredUpstream(r["upstream_id"], r["type"], r["base_url"], r["display_name"], r["default_context"],
                                 r["default_tokenizer"]) for r in rows],
                credentials)

    def put_upstream(self, upstream: StoredUpstream, api_key: str | None) -> bool:
        """Add or replace an API-defined upstream, keeping its position; ``api_key`` None keeps the stored key.
        Returns whether it was added."""
        with self._transaction(write=True) as conn:
            row = conn.execute("SELECT position FROM upstreams WHERE owner=? AND upstream_id=?",
                               (OWNER, upstream.upstream_id)).fetchone()
            position = row["position"] if row is not None else conn.execute(
                "SELECT COALESCE(MAX(position), 0) + 1 FROM upstreams WHERE owner=?", (OWNER,)).fetchone()[0]
            conn.execute(
                "INSERT OR REPLACE INTO upstreams(owner, upstream_id, position, type, base_url, display_name, "
                "default_context, default_tokenizer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (OWNER, upstream.upstream_id, position, upstream.type, upstream.base_url, upstream.display_name,
                 upstream.default_context, upstream.default_tokenizer))
            if api_key is not None:
                self._put_key(conn, upstream.upstream_id, upstream.base_url, api_key, "user", upstream.type)
            elif row is None:
                # A key left by an earlier upstream with this ID must not reach the new address.
                conn.execute("DELETE FROM credentials WHERE owner=? AND upstream_id=?", (OWNER, upstream.upstream_id))
            return row is None

    def delete_upstream(self, upstream_id: str) -> bool:
        """Remove an API-defined upstream and its key; model settings that reference it are kept (§2.2)."""
        with self._transaction(write=True) as conn:
            if not conn.execute("DELETE FROM upstreams WHERE owner=? AND upstream_id=?",
                                (OWNER, upstream_id)).rowcount:
                # Without an API-defined upstream, the credential may belong to the deployment default.
                return False
            conn.execute("DELETE FROM credentials WHERE owner=? AND upstream_id=?", (OWNER, upstream_id))
            return True

    def put_key(self, upstream_id: str, base_url: str, api_key: str,
                managed_by: str = "deployment", protocol: str = "openai_compatible") -> None:
        with self._transaction(write=True) as conn:
            self._put_key(conn, upstream_id, base_url, api_key, managed_by, protocol)

    def delete_key(self, upstream_id: str) -> None:
        with self._transaction(write=True) as conn:
            conn.execute("DELETE FROM credentials WHERE owner=? AND upstream_id=?", (OWNER, upstream_id))

    def require_credential_writer(self) -> CredentialCipher:
        if self._cipher is None:
            raise RouterError("credentials_unavailable", "A deployment master key is required to save credentials", 424)
        return self._cipher

    def _put_key(self, conn: sqlite3.Connection, upstream_id: str, base_url: str, api_key: str,
                 managed_by: str, protocol: str) -> None:
        cipher = self.require_credential_writer()
        binding = CredentialBinding(OWNER, upstream_id, managed_by, protocol, address_digest(base_url))
        nonce, ciphertext = cipher.encrypt(binding, api_key)
        conn.execute("INSERT OR REPLACE INTO credentials(owner, upstream_id, base_url_digest, managed_by, protocol, "
                     "format, key_id, nonce, ciphertext) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (OWNER, upstream_id, binding.base_url_digest, managed_by, protocol, CREDENTIAL_FORMAT,
                      cipher.key_id, nonce, ciphertext))

    @staticmethod
    def _write(conn: sqlite3.Connection, copy: str, settings: ModelSettings) -> None:
        cloud = settings.cloud

        def support(value: Mapping[str, str] | None) -> str | None:
            return None if value is None else json.dumps(dict(value), sort_keys=True)

        conn.execute(
            "UPDATE model_settings SET local_model_id=?, cloud_provider_id=?, cloud_model_id=?, routing_balance=?, "
            "local_vision=?, cloud_vision=?, local_reasoning_effort=?, cloud_reasoning_effort=?, "
            "local_reasoning_support=?, cloud_reasoning_support=?, revision=revision+1 WHERE owner=? AND state=?",
            (settings.local_model_id, None if cloud is None else cloud.provider_id,
             None if cloud is None else cloud.model_id, settings.routing_balance, settings.local_vision,
             settings.cloud_vision, settings.local_effort, settings.cloud_effort, support(settings.local_support),
             support(settings.cloud_support), OWNER, copy))

    @staticmethod
    def _read(conn: sqlite3.Connection) -> SettingsState:
        rows = {row["state"]: row for row in conn.execute(
            "SELECT state, revision, local_model_id, cloud_provider_id, cloud_model_id, routing_balance, "
            "local_vision, cloud_vision, local_reasoning_effort, cloud_reasoning_effort, local_reasoning_support, "
            "cloud_reasoning_support FROM model_settings WHERE owner=?", (OWNER,))}
        if set(rows) != {_SAVED, _EFFECTIVE}:
            raise sqlite3.DatabaseError("LRM store is missing the model settings")

        def flag(value: int | None) -> bool | None:
            return None if value is None else bool(value)

        def support(value: str | None) -> dict[str, str] | None:
            if value is None:
                return None
            parsed = json.loads(value)
            if not isinstance(parsed, dict) or not all(
                    isinstance(k, str) and k in EFFORTS and k != "model_default" and isinstance(v, str)
                    for k, v in parsed.items()):
                raise sqlite3.DatabaseError("LRM store has an invalid reasoning effort record")
            return parsed

        def copy(row: sqlite3.Row) -> ModelSettings:
            cloud = None if row["cloud_model_id"] is None else CloudModel(row["cloud_provider_id"], row["cloud_model_id"])
            return ModelSettings(row["local_model_id"], cloud, row["routing_balance"], flag(row["local_vision"]),
                                 flag(row["cloud_vision"]), row["local_reasoning_effort"],
                                 row["cloud_reasoning_effort"], support(row["local_reasoning_support"]),
                                 support(row["cloud_reasoning_support"]))

        return SettingsState(copy(rows[_SAVED]), copy(rows[_EFFECTIVE]),
                             rows[_SAVED]["revision"], rows[_EFFECTIVE]["revision"])

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._conn.close()
                self._closed = True
