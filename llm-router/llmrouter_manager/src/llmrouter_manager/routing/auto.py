# SPDX-License-Identifier: Apache-2.0
"""Auto routing: every auto request is routed afresh from the request text and the effective balance.

KaLM or algorithm failures are explicit errors (``auto_route_failed``/``auto_route_unavailable``); auto never
silently substitutes a model.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

import httpx
from starlette.concurrency import run_in_threadpool

from ..config.declared_model import DeclaredModel
from ..errors import RouterError
from ..upstreams.connection import UpstreamConnection, UpstreamTimeouts
from .embedding import EmbeddingResult, embed_query, route_failed
from .scorer import Route, ScorerLoader, ScorerUnavailable, ScoringFailed


@dataclass(frozen=True)
class RouteDecision:
    route: Route
    embedding: EmbeddingResult | None = None


# OpenCode starts each user message on minimal/default tiers with its send date; the training input has none.
_SENT_ON = re.compile(r"^\[Sent on [^\]\n]*\](?:\n|$)")


def routing_text(messages: Any) -> str:
    """User, assistant and tool turns including tool calls, without system prompts or user send dates (the training input)."""
    if not isinstance(messages, list):
        return ""
    out: list[str] = []
    for message in messages:
        if not isinstance(message, dict) or message.get("role") == "system":
            continue
        content = message.get("content")
        texts: list[str] = []
        if isinstance(content, str) and content:
            texts = [content]
        elif isinstance(content, list):
            texts = [p["text"] for p in content
                     if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str) and p["text"]]
        if texts and message.get("role") == "user":
            texts[0] = _SENT_ON.sub("", texts[0], count=1)
        out.extend(text for text in texts if text)
        calls = message.get("tool_calls")
        for call in calls if isinstance(calls, list) else []:
            fn = call.get("function") if isinstance(call, dict) else None
            if not isinstance(fn, dict):
                continue
            parts = [str(fn["name"])] if fn.get("name") else []
            args = fn.get("arguments")
            if isinstance(args, str) and args:
                parts.append(args)
            elif args is not None:
                parts.append(str(args))
            if parts:
                out.append("tool_call: " + " ".join(parts))
    return "\n".join(out).strip()


def _unavailable(reason: str) -> RouterError:
    return RouterError("auto_route_unavailable", f"Auto routing is unavailable: {reason}", 503)


class AutoRouter:
    """Routes with ``embedder`` (served by the connection ``decide`` is given) and the trained ``scorer``."""

    def __init__(self, embedder: DeclaredModel, scorer: ScorerLoader | None) -> None:
        self._embedder = embedder
        self._scorer = scorer

    async def decide(self, client: httpx.AsyncClient, embedder_connection: UpstreamConnection,
                     timeouts: UpstreamTimeouts, routing_balance: float, local_model_id: str, messages: Any, *,
                     on_embedding: Callable[[EmbeddingResult], Awaitable[None]] | None = None) -> RouteDecision:
        """Caller has already checked that both local and cloud are configured with known windows.
        ``on_embedding`` receives a successful KaLM call before scoring, so its usage counts even if scoring
        then fails."""
        if routing_balance <= 0.0:
            return RouteDecision("local")
        if routing_balance >= 1.0:
            return RouteDecision("cloud")
        text = routing_text(messages)
        if not text:
            raise RouterError("invalid_request", "auto needs a non-system message to route on", 400)
        embedder = self._embedder
        if self._scorer is None:
            raise _unavailable("scorer_not_configured")
        try:
            scorer = await run_in_threadpool(self._scorer.get)
        except ScorerUnavailable as exc:
            raise _unavailable(str(exc)) from None
        if embedder.dimensions != scorer.input_dimensions:
            raise _unavailable("embedder_dimension_mismatch")
        embedding = await embed_query(client, embedder_connection, timeouts, embedder, text)
        if on_embedding is not None:
            await on_embedding(embedding)
        try:
            route, _ = scorer.score(embedding.vector, routing_balance, scorer.map_local(local_model_id))
        except ScoringFailed as exc:
            raise route_failed(str(exc)) from None
        return RouteDecision(route, embedding)
