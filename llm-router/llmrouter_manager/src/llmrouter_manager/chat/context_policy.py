# SPDX-License-Identifier: Apache-2.0
"""Context policy: count the forwarded prompt and decide, against the selected model's usable window,
whether to forward, ask OpenCode to compact, or (auto only) escalate to cloud.

Order follows the legacy router's context middleware: for an over-window auto request on local, a
fresh read or a still-resident blob escalates; otherwise the session's compaction budget asks for compaction;
a spent budget escalates. Explicit ``local-model`` never escalates. With the budget spent and nowhere larger to
go, the request is forwarded and the upstream decides. Budgets live per session.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Literal, Mapping

from ..routing.resolve import AUTO, Window
from ..routing.scorer import Route
from .sessions import SessionState
from .tokens import request_token_len

AGENT_HEADER = "superclaw-agent"
COMPACTION_AGENT = "compaction"
ESTIMATE_HEADER = "x-opencode-next-request-estimate"

MAX_COMPACTIONS = 2
FRESH_READ_JUMP_TOKENS = 10_000
# A real tokenizer rarely packs more than 6 characters into a token, so serialized messages / 6 is a lower
# bound on the prompt: a runtime estimate below it is implausible and ignored.
_MIN_CHARS_PER_TOKEN = 6
_DECIMAL = re.compile(r"^(0|[1-9][0-9]{0,15})$")

Decision = Literal["proceed", "compact", "escalate", "over_limit_forwarded"]


@dataclass(frozen=True)
class Admission:
    decision: Decision
    route: Route
    prompt_tokens: int
    # The usable window of the model the decision was taken against.
    usable: int


@dataclass(frozen=True)
class AdmissionRequest:
    alias: str
    route: Route
    # Every model the alias may be served by: both for auto, the configured one otherwise.
    windows: Mapping[Route, Window]
    compaction_request: bool

    def usable(self, route: Route) -> int:
        return self.windows[route].usable

    def reach(self) -> int:
        return max(w.usable for w in self.windows.values())

    def window_key(self) -> tuple[tuple[str, int], ...]:
        return tuple((w.model_id, w.usable) for w in self.windows.values())


def runtime_estimate(raw: list[str]) -> int | None:
    return int(raw[0]) if len(raw) == 1 and _DECIMAL.fullmatch(raw[0]) else None


def is_compaction_request(raw: list[str]) -> bool:
    return len(raw) == 1 and raw[0].strip().lower() == COMPACTION_AGENT


def cheap_floor(body: dict[str, Any]) -> int:
    raw = json.dumps(body.get("messages", []), default=str, ensure_ascii=False)
    return len(raw) // _MIN_CHARS_PER_TOKEN


def count_prompt(body: dict[str, Any], estimate: int | None, reach: int) -> int:
    """max(router tokenizer count, plausible runtime estimate). A prompt whose floor already exceeds every
    reachable window is not counted exactly: that costs seconds for megabyte prompts and cannot change the
    outcome."""
    floor = cheap_floor(body)
    counted = floor if floor > reach else request_token_len(body)
    plausible = estimate if estimate is not None and estimate >= floor else 0
    return max(counted, plausible)


def decide(state: SessionState | None, req: AdmissionRequest, tokens: int) -> Admission:
    """Mutates ``state``; None (no session header) has no budget, so it never receives a compaction signal."""
    prev: int | None = None
    if state is not None:
        if state.window_key != req.window_key():
            state.window_key = req.window_key()
            state.compactions = 0
            state.blob_resident = False
        prev = state.prev_tokens
        # The compaction agent's summary request says nothing about the original transcript's size.
        if not req.compaction_request:
            state.prev_tokens = tokens
    budget_left = state is not None and state.compactions < MAX_COMPACTIONS

    def admit(decision: Decision, route: Route) -> Admission:
        return Admission(decision, route, tokens, req.usable(route))

    def compact_or_forward(route: Route) -> Admission:
        if not budget_left:
            return admit("over_limit_forwarded", route)
        assert state is not None  # budget_left implies a session
        state.compactions += 1
        return admit("compact", route)

    def on_cloud() -> Admission:
        return admit("escalate", "cloud") if tokens <= req.usable("cloud") else compact_or_forward("cloud")

    if tokens <= req.usable(req.route):
        if state is not None and not req.compaction_request:
            # Back under the window on the original agent's request: compaction worked, refund it.
            state.compactions = 0
            state.blob_resident = False
        return admit("proceed", req.route)

    if req.alias == AUTO and req.route == "local":
        if state is not None and (state.blob_resident or
                                  (prev is not None and tokens - prev >= FRESH_READ_JUMP_TOKENS)):
            # Compacting a fresh read summarises away the data the task needs; keep it on cloud.
            state.blob_resident = True
            return on_cloud()
        return compact_or_forward("local") if budget_left else on_cloud()

    return compact_or_forward(req.route)


def charge_upstream_overflow(state: SessionState | None) -> bool:
    """A provider refused the prompt as too long: whether the separate reactive budget allows compaction."""
    if state is None or state.upstream_overflows >= MAX_COMPACTIONS:
        return False
    state.upstream_overflows += 1
    return True


def upstream_accepted(state: SessionState | None, compaction_request: bool) -> None:
    """The provider accepted the original agent's request; the reactive budget refills."""
    if state is not None and not compaction_request:
        state.upstream_overflows = 0
