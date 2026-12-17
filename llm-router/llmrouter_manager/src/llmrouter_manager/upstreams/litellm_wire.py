# SPDX-License-Identifier: Apache-2.0
"""Wires that LiteLLM translates: OpenAI Responses and Amazon Bedrock Converse.

LiteLLM converts the request, the response and the stream; LRM keeps everything else. Its guesses are not relied on: the
protocol is the upstream's declared type, not inferred from the model name; native streaming is declared so that a
model LiteLLM does not know is not answered with a buffered fake stream; retries are off; only the Chat Completions
fields below are passed, so nothing else reaches the provider. Upstream error text is classified, never relayed.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from typing import Any, AsyncGenerator, AsyncIterator, Callable, Literal

import httpx
import openai

# Before the import, and not left to the environment: otherwise LiteLLM fetches its model map from the internet.
os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
import litellm  # noqa: E402

from ..errors import RouterError  # noqa: E402
from ..serving.log import LOGGER  # noqa: E402
from . import openai_compatible as upstream  # noqa: E402
from .bedrock import bedrock_region, list_bedrock_models  # noqa: E402
from .connection import UpstreamConnection, UpstreamTimeouts  # noqa: E402
from .openai_compatible import ContextOverflow, response_error  # noqa: E402
from .tls import upstream_ssl_context  # noqa: E402
from .wire import PROBE_TOOL  # noqa: E402

litellm.suppress_debug_info = True
litellm.turn_off_message_logging = True
# The same egress as the httpx upstream client (tls.py): httpx with the deployment's proxy variables and CA bundle.
litellm.disable_aiohttp_transport = True
litellm.ssl_verify = upstream_ssl_context()
for _name in ("LiteLLM", "LiteLLM Router", "LiteLLM Proxy"):
    logging.getLogger(_name).setLevel(logging.WARNING)


def _text(parts: Any, kind: str) -> str | None:
    if isinstance(parts, list) and parts and all(isinstance(p, dict) and p.get("type") == kind for p in parts):
        return "".join(str(p.get("text", "")) for p in parts)
    return None


def _plain_text_items(items: Any) -> Any:
    """Text-only tool results and assistant messages as plain strings, a form OpenAI's Responses also accepts. LiteLLM
    always sends lists of input_text / output_text parts, which some Responses servers (Bedrock Mantle) reject."""
    if not isinstance(items, list):
        return items
    out = []
    for item in items:
        if isinstance(item, dict) and item.get("type") == "function_call_output":
            text = _text(item.get("output"), "input_text")
            if text is not None:
                item = {**item, "output": text}
        elif isinstance(item, dict) and item.get("type") == "message" and item.get("role") == "assistant":
            text = _text(item.get("content"), "output_text")
            if text is not None:
                item = {**item, "content": text}
        out.append(item)
    return out


def _patch_responses_bridge() -> None:
    from litellm.completion_extras import responses_api_bridge
    handler = responses_api_bridge.transformation_handler
    transform = handler.transform_request

    def transform_request(*args: Any, **kwargs: Any) -> Any:
        data = transform(*args, **kwargs)
        if isinstance(data, dict) and "input" in data:
            data["input"] = _plain_text_items(data["input"])
        return data

    handler.transform_request = transform_request


_patch_responses_bridge()

_log = logging.getLogger(f"{LOGGER}.wire")

Protocol = Literal["openai_responses", "bedrock_converse"]

# Chat Completions fields LiteLLM translates for these wires; the output limit is passed as max_tokens.
_FIELDS = ("messages", "tools", "tool_choice", "parallel_tool_calls", "response_format", "temperature", "top_p",
           "seed", "stop", "frequency_penalty", "presence_penalty", "logprobs", "top_logprobs", "reasoning_effort")
_KEPT = ("tools", "tool_choice")
# Room for a reasoning model to answer at all: with 16 tokens gpt-oss on Responses spends them all on reasoning and
# returns no output item, which LiteLLM reports as a connection error. Only a save probes, so the cost is negligible.
_PROBE_OUTPUT = 256


def _error(exc: BaseException) -> RouterError:
    if isinstance(exc, RouterError):
        return exc
    if isinstance(exc, (TimeoutError, openai.APITimeoutError)):
        # As on the passthrough (openai_compatible.transport_error): a connect timeout never reached the provider.
        if _caused_by(exc, httpx.ConnectTimeout):
            return RouterError("upstream_unavailable", "The model provider could not be reached", 502)
        return RouterError("upstream_timeout", "The model provider timed out", 504)
    if isinstance(exc, litellm.exceptions.ContextWindowExceededError):
        return ContextOverflow()
    status = getattr(exc, "status_code", None)
    if isinstance(exc, openai.APIConnectionError) or not isinstance(status, int):
        return RouterError("upstream_unavailable", "The model provider could not be reached", 502)
    return response_error(status, str(exc).encode())


def _caused_by(exc: BaseException, kind: type[BaseException]) -> bool:
    """LiteLLM wraps the transport error, so look along the exception chain."""
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        if isinstance(current, kind):
            return True
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return False


def _invalid() -> RouterError:
    return RouterError("upstream_invalid_response", "The model provider returned an invalid response", 502)


def _sse(chunk: Any) -> bytes:
    return b"data: " + json.dumps(chunk.model_dump(mode="json", exclude_none=True)).encode() + b"\n\n"


class LiteLLMWire:
    def __init__(self, protocol: Protocol) -> None:
        self.protocol = protocol
        self._declared: set[str] = set()

    def _target(self, conn: UpstreamConnection, model_id: str) -> dict[str, Any]:
        if conn.api_key is None:
            # Without a key LiteLLM would fall back to ambient credentials (environment, AWS profiles).
            raise RouterError("upstream_auth", "The model provider rejected the router's credentials", 502)
        if self.protocol == "bedrock_converse":
            return {"model": f"bedrock/converse/{model_id}", "api_key": conn.api_key,
                    "aws_region_name": bedrock_region(conn.base_url),
                    "aws_bedrock_runtime_endpoint": conn.base_url.rstrip("/")}
        if model_id not in self._declared:
            litellm.register_model({f"openai/{model_id}": {
                "litellm_provider": "openai", "mode": "responses", "supports_native_streaming": True}})
            self._declared.add(model_id)
        return {"model": f"openai/responses/{model_id}", "api_key": conn.api_key, "api_base": conn.base_url}

    def supports_reasoning_effort(self, model_id: str) -> bool:
        """Whether LiteLLM passes ``reasoning_effort`` on for this model; otherwise ``drop_params`` drops it inside LRM
        and the upstream never sees it (see docs/reasoning-effort.md)."""
        if self.protocol == "bedrock_converse":
            model, provider = f"bedrock/converse/{model_id}", "bedrock_converse"
        else:
            model, provider = f"openai/responses/{model_id}", "openai"
        # A model LiteLLM has no row for still gets its provider's parameter list.
        params = litellm.get_supported_openai_params(model=model, custom_llm_provider=provider)
        return "reasoning_effort" in (params or [])

    async def _call(self, conn: UpstreamConnection, timeouts: UpstreamTimeouts, body: dict[str, Any],
                    stream: bool) -> Any:
        kwargs = {name: body[name] for name in _FIELDS if name in body}
        limit = body.get("max_tokens", body.get("max_completion_tokens"))
        if limit is not None:
            kwargs["max_tokens"] = limit
        if stream:
            kwargs["stream_options"] = {"include_usage": True}
        # drop_params may drop what a model's map row does not list, but tools for a model LiteLLM does not know
        # would vanish silently and the agent could never call one; the upstream rejects them instead if it must.
        kept = [name for name in _KEPT if name in kwargs]
        if kept:
            kwargs["allowed_openai_params"] = kept
        started = time.monotonic()
        try:
            return await litellm.acompletion(**self._target(conn, str(body["model"])), **kwargs, stream=stream,
                                             drop_params=True, num_retries=0, max_retries=0,
                                             timeout=httpx.Timeout(timeouts.first_token, connect=timeouts.connect))
        except openai.OpenAIError as exc:
            _log.debug("wire.call_failed protocol=%s upstream_id=%s error_type=%s duration_ms=%d", self.protocol,
                       conn.upstream_id, type(exc).__name__, int((time.monotonic() - started) * 1000))
            raise _error(exc) from None

    async def complete(self, client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                       body: dict[str, Any]) -> bytes:
        try:
            response = await asyncio.wait_for(self._call(conn, timeouts, body, False), timeouts.first_token)
        except TimeoutError:
            raise _error(TimeoutError()) from None
        out = response.model_dump(mode="json", exclude_none=True)
        if not isinstance(out.get("choices"), list):
            raise _invalid()
        return json.dumps(out).encode()

    async def open_stream(self, client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                          body: dict[str, Any], on_failure: Callable[[], None] | None = None,
                          ) -> AsyncGenerator[bytes, None]:
        """As for the passthrough: the first chunk arrives within first_token or the call fails with a status."""
        deadline = time.monotonic() + timeouts.first_token
        try:
            stream = await asyncio.wait_for(self._call(conn, timeouts, body, True), timeouts.first_token)
        except TimeoutError:
            raise _error(TimeoutError()) from None
        chunks: AsyncIterator[Any] = stream.__aiter__()
        try:
            first = await asyncio.wait_for(chunks.__anext__(), max(deadline - time.monotonic(), 0.001))
        except BaseException as exc:
            await _close(stream)
            if isinstance(exc, StopAsyncIteration):
                raise _invalid() from None
            if isinstance(exc, (TimeoutError, openai.OpenAIError)):
                raise _error(exc) from None
            raise
        return self._relay(stream, chunks, first, timeouts.stream_idle, on_failure)

    async def _relay(self, stream: Any, chunks: AsyncIterator[Any], first: Any, idle: float,
                     on_failure: Callable[[], None] | None) -> AsyncGenerator[bytes, None]:
        try:
            yield _sse(first)
            while True:
                try:
                    chunk = await asyncio.wait_for(chunks.__anext__(), idle)
                except StopAsyncIteration:
                    break
                except (TimeoutError, openai.OpenAIError) as exc:
                    if on_failure is not None:
                        on_failure()
                    yield upstream._error_event(_error(exc))
                    return
                yield _sse(chunk)
            yield b"data: [DONE]\n\n"
        finally:
            await _close(stream)

    async def probe_chat_model(self, client: httpx.AsyncClient, conn: UpstreamConnection,
                               timeouts: UpstreamTimeouts, model_id: str) -> None:
        body = {"model": model_id, "messages": [{"role": "user", "content": "."}], "tools": [PROBE_TOOL],
                "max_tokens": _PROBE_OUTPUT}
        try:
            response = await asyncio.wait_for(self._call(conn, timeouts, body, False), timeouts.model_probe)
        except TimeoutError:
            raise _error(TimeoutError()) from None
        if not isinstance(getattr(response, "choices", None), list):
            raise _invalid()

    async def list_models(self, client: httpx.AsyncClient, conn: UpstreamConnection,
                          timeouts: UpstreamTimeouts) -> list[str]:
        if self.protocol == "bedrock_converse":
            return await list_bedrock_models(client, conn, timeouts)
        return await upstream.list_models(client, conn, timeouts)


async def _close(stream: Any) -> None:
    close = getattr(stream, "aclose", None)
    if close is not None:
        try:
            await close()
        except (openai.OpenAIError, httpx.HTTPError):
            pass


OPENAI_RESPONSES = LiteLLMWire("openai_responses")
BEDROCK_CONVERSE = LiteLLMWire("bedrock_converse")
