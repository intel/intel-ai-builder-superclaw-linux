# SPDX-License-Identifier: Apache-2.0
"""How each cloud model is called: the wire and the Chat Completions details its upstream accepts (§2.2).

Bedrock is known from its address. For an OpenAI-style provider (``openai_compatible``) the protocol depends on the
model, not the provider: one Bedrock Mantle account serves models that only speak Chat Completions next to ones that need
Responses for tool calling. Saving a model probes it, always with a minimal tool (a model that answers plain chat but
refuses tools would otherwise pass and fail on the agent's first tool call):

1. Chat Completions with ``max_tokens``; on a rejection (400/422), again with ``max_completion_tokens``.
2. If Chat Completions rejects both, Responses.
3. For Chat Completions, one streaming request with ``stream_options``; on a rejection, streams go without it.

Only a 400 or 422 counts as a refusal of the shape; upstream error text is never read (a 400 that refuses the content
of the probe, a single ".", would also count, and then only costs the next probe). Any other failure (key, missing model, rate limit, timeout)
fails the save without trying another shape. Results live in memory, keyed by upstream type, address and model, so a
changed provider is probed afresh; after a restart the first request for a model probes it once. A fixed type
(``openai_chat`` / ``openai_responses``) skips the protocol choice. Real requests are never retried.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Literal

import httpx

from ..errors import RouterError
from ..serving.log import LOGGER
from . import openai_compatible as upstream
from .connection import UpstreamConnection, UpstreamTimeouts
from .registry import Upstream
from .wire import PROBE_TOOL, Wire, wire_for

_log = logging.getLogger(LOGGER)

WireName = Literal["chat", "responses", "converse"]
OutputField = Literal["max_tokens", "max_completion_tokens"]

_PROBE_MESSAGES = [{"role": "user", "content": "."}]


@dataclass(frozen=True)
class ModelShape:
    wire: WireName
    output_field: OutputField = "max_tokens"
    # Whether Chat Completions streams accept ``stream_options`` (usage on the final chunk).
    stream_usage: bool = True

    def transport(self, upstream_: Upstream) -> Wire:
        return wire_for("openai_responses") if self.wire == "responses" else upstream_.wire

    def adapt(self, body: dict[str, Any]) -> None:
        """For Chat Completions: send the output limit as max_completion_tokens when the model refused max_tokens
        (otherwise the client's field goes as before), and drop stream_options when streams refuse it."""
        if self.wire != "chat":
            return
        if self.output_field == "max_completion_tokens" and "max_tokens" in body:
            body["max_completion_tokens"] = body.pop("max_tokens")
        if not self.stream_usage:
            body.pop("stream_options", None)


# A provider refuses a request shape it does not accept with 400 or 422. Other 4xx (402 credit, 409, ...) and a
# context overflow say nothing about the shape and fail the save as they are.
_SHAPE_REFUSALS = frozenset((400, 422))


def _rejected(exc: RouterError) -> bool:
    return isinstance(exc, upstream.UpstreamRejected) and exc.upstream_status in _SHAPE_REFUSALS


async def _chat(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts, model_id: str,
                field: OutputField, stream: bool) -> None:
    body: dict[str, Any] = {"model": model_id, "messages": _PROBE_MESSAGES, "tools": [PROBE_TOOL], field: 1,
                            "stream": stream}
    if not stream:
        await upstream.probe_chat_model(client, conn, timeouts, model_id, body)
        return
    body["stream_options"] = {"include_usage": True}

    async def first_chunk() -> None:
        chunks = await upstream.open_stream(client, conn, timeouts, body)
        await chunks.aclose()

    try:
        await asyncio.wait_for(first_chunk(), timeouts.model_probe)
    except TimeoutError:
        raise RouterError("upstream_timeout", "The model provider timed out", 504) from None


async def _detect_chat(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                       model_id: str) -> ModelShape | None:
    """The Chat Completions shape, or None when Chat Completions rejects the request in both field names."""
    for field in ("max_tokens", "max_completion_tokens"):
        try:
            await _chat(client, conn, timeouts, model_id, field, stream=False)
        except RouterError as exc:
            if _rejected(exc):
                continue
            raise
        try:
            await _chat(client, conn, timeouts, model_id, field, stream=True)
            return ModelShape("chat", field)
        except RouterError as exc:
            if not _rejected(exc):
                raise
            return ModelShape("chat", field, stream_usage=False)
    return None


async def detect(client: httpx.AsyncClient, upstream_: Upstream, timeouts: UpstreamTimeouts,
                 model_id: str) -> ModelShape:
    """Probe model_id as described above; raises the last upstream error when no shape works."""
    conn = upstream_.connection()
    type_ = upstream_.config.type
    if type_ == "bedrock_converse":
        await upstream_.wire.probe_chat_model(client, conn, timeouts, model_id)
        return ModelShape("converse")
    if type_ == "openai_responses":
        await upstream_.wire.probe_chat_model(client, conn, timeouts, model_id)
        return ModelShape("responses")
    shape = await _detect_chat(client, conn, timeouts, model_id)
    if shape is not None:
        return shape
    if type_ == "openai_chat":
        raise RouterError("upstream_rejected", "The model provider rejected the request", 400)
    await wire_for("openai_responses").probe_chat_model(client, conn, timeouts, model_id)
    return ModelShape("responses")


class ModelShapes:
    """Detected shapes of the cloud models in use, in memory."""

    def __init__(self) -> None:
        self._known: dict[tuple[str, str, str, str], ModelShape] = {}
        self._locks: dict[tuple[str, str, str, str], asyncio.Lock] = {}

    @staticmethod
    def _key(upstream_: Upstream, model_id: str) -> tuple[str, str, str, str]:
        return upstream_.upstream_id, upstream_.config.type, upstream_.config.base_url, model_id

    async def probe(self, client: httpx.AsyncClient, upstream_: Upstream, timeouts: UpstreamTimeouts,
                    model_id: str) -> ModelShape:
        """Probe afresh (a model save) and remember the result."""
        key = self._key(upstream_, model_id)
        started = time.monotonic()
        shape = await detect(client, upstream_, timeouts, model_id)
        if self._known.get(key) != shape:
            _log.info("model.shape_detected upstream_id=%s model=%s wire=%s output_field=%s stream_usage=%s "
                      "duration_ms=%d", upstream_.upstream_id, model_id, shape.wire, shape.output_field,
                      shape.stream_usage, (time.monotonic() - started) * 1000)
        self._known[key] = shape
        return shape

    async def get(self, client: httpx.AsyncClient, upstream_: Upstream, timeouts: UpstreamTimeouts,
                  model_id: str) -> ModelShape:
        """The known shape, probing once when none is known (after a restart); concurrent requests share the probe."""
        key = self._key(upstream_, model_id)
        known = self._known.get(key)
        if known is not None:
            return known
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            known = self._known.get(key)
            if known is not None:
                return known
            return await self.probe(client, upstream_, timeouts, model_id)
