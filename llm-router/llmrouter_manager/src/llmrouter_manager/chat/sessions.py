# SPDX-License-Identifier: Apache-2.0
"""In-memory session state keyed by the session header; not recovered across restarts.

A session ID only correlates requests. State never lets auto skip the per-request routing decision; it carries the
context policy's compaction budgets.
"""
from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, replace
from typing import Callable, TypeVar

from ..errors import RouterError

SESSION_HEADER = "superclaw-session"
# The agent-context plugin supplies these headers to correlate turns.
MESSAGE_HEADER = "x-opencode-message-id"
# The root session turn a request belongs to, the same for the calls of the agents the turn delegates to.
TURN_HEADER = "x-opencode-turn-id"
_SESSION_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$")

T = TypeVar("T")


@dataclass
class SessionState:
    last_route: str | None = None
    requests: int = 0
    touched: float = 0.0
    # Context policy (chat/context_policy.py). ``window_key`` is the reachable models and usable windows
    # the budgets were charged against; a change resets them.
    window_key: tuple[tuple[str, int], ...] | None = None
    compactions: int = 0
    upstream_overflows: int = 0
    prev_tokens: int | None = None
    blob_resident: bool = False


def session_id(raw: list[str]) -> str | None:
    return _correlation_id(raw, "session")


def message_id(raw: list[str]) -> str | None:
    """The originating OpenCode message, kept with the request's usage for turn queries (A12)."""
    return _correlation_id(raw, "message")


def turn_id(raw: list[str]) -> str | None:
    """The root session turn, which orders the request in the local model queue."""
    return _correlation_id(raw, "turn")


def _correlation_id(raw: list[str], name: str) -> str | None:
    if not raw:
        return None
    if len(raw) > 1 or not _SESSION_ID.fullmatch(raw[0]):
        raise RouterError("invalid_request", f"The {name} header is malformed", 400)
    return raw[0]


class SessionStates:
    def __init__(self, max_sessions: int = 10_000, idle_seconds: float = 24 * 3600.0) -> None:
        self._max = max_sessions
        self._idle = idle_seconds
        self._lock = threading.Lock()
        self._states: OrderedDict[str, SessionState] = OrderedDict()

    def update(self, session: str | None, change: Callable[[SessionState | None], T]) -> T:
        """Apply ``change`` atomically to a copy of the session's state and keep the copy. ``change`` receives None
        without a session."""
        if session is None:
            return change(None)
        now = time.monotonic()
        with self._lock:
            self._expire(now)
            existing = self._states.get(session)
            state = replace(existing) if existing is not None else SessionState()
            result = change(state)
            state.touched = now
            self._states.pop(session, None)
            self._states[session] = state
            while len(self._states) > self._max:
                self._states.popitem(last=False)
            return result

    def record(self, session: str, route: str) -> None:
        def note(state: SessionState | None) -> None:
            assert state is not None  # session is not None
            state.last_route = route
            state.requests += 1

        self.update(session, note)

    def get(self, session: str) -> SessionState | None:
        with self._lock:
            state = self._states.get(session)
            return replace(state) if state is not None else None

    def _expire(self, now: float) -> None:
        while self._states:
            key, state = next(iter(self._states.items()))
            if now - state.touched <= self._idle:
                return
            del self._states[key]
