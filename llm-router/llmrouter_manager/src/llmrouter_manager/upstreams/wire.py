# SPDX-License-Identifier: Apache-2.0
"""The last hop to an upstream, by its wire protocol (lrm-instance.ts ``type``). LRM's data plane stays OpenAI Chat
Completions; a wire takes a prepared Chat Completions body and returns a Chat Completions JSON object or SSE byte stream
with the semantics of ``upstreams/openai_compatible.py``: the first-token and idle timeouts, the §4.5 errors, upstream error
bodies never relayed, usage on the final stream chunk."""
from __future__ import annotations

from typing import Any, AsyncGenerator, Callable, Protocol

import httpx

from . import openai_compatible as upstream
from .connection import UpstreamConnection, UpstreamTimeouts

# Sent with every save-time model probe: a model that cannot take tools cannot serve the agent.
PROBE_TOOL: dict[str, Any] = {"type": "function", "function": {
    "name": "probe", "description": "Unused.", "parameters": {"type": "object", "properties": {}}}}


class Wire(Protocol):
    async def complete(self, client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                       body: dict[str, Any]) -> bytes: ...

    async def open_stream(self, client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                          body: dict[str, Any], on_failure: Callable[[], None] | None = None,
                          ) -> AsyncGenerator[bytes, None]: ...

    async def probe_chat_model(self, client: httpx.AsyncClient, conn: UpstreamConnection,
                               timeouts: UpstreamTimeouts, model_id: str) -> None: ...

    async def list_models(self, client: httpx.AsyncClient, conn: UpstreamConnection,
                          timeouts: UpstreamTimeouts) -> list[str]: ...


class OpenAICompatibleWire:
    """Byte passthrough over httpx; the local-model upstream always uses it."""

    async def complete(self, client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                       body: dict[str, Any]) -> bytes:
        return await upstream.complete(client, conn, timeouts, body)

    async def open_stream(self, client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                          body: dict[str, Any], on_failure: Callable[[], None] | None = None,
                          ) -> AsyncGenerator[bytes, None]:
        return await upstream.open_stream(client, conn, timeouts, body, on_failure=on_failure)

    async def probe_chat_model(self, client: httpx.AsyncClient, conn: UpstreamConnection,
                               timeouts: UpstreamTimeouts, model_id: str) -> None:
        await upstream.probe_chat_model(client, conn, timeouts, model_id)

    async def list_models(self, client: httpx.AsyncClient, conn: UpstreamConnection,
                          timeouts: UpstreamTimeouts) -> list[str]:
        return await upstream.list_models(client, conn, timeouts)


OPENAI_COMPATIBLE = OpenAICompatibleWire()


def wire_for(type_: str) -> Wire:
    """The transport of an upstream type; an ``openai_compatible`` model may still use Responses (protocols.py)."""
    if type_ in ("openai_compatible", "openai_chat"):
        return OPENAI_COMPATIBLE
    # Imported on first use: LiteLLM is large and only these protocols need it.
    from .litellm_wire import BEDROCK_CONVERSE, OPENAI_RESPONSES
    if type_ == "openai_responses":
        return OPENAI_RESPONSES
    if type_ == "bedrock_converse":
        return BEDROCK_CONVERSE
    raise ValueError(f"Unknown upstream type {type_}")
