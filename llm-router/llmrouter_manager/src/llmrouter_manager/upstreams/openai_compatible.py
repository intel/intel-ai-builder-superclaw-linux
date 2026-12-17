# SPDX-License-Identifier: Apache-2.0
"""OpenAI-compatible passthrough to one upstream. Upstream error bodies are never relayed."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from typing import Any, AsyncGenerator, AsyncIterator, Callable, Mapping

import httpx
from contracts.lrm_instance_error import LrmInstanceError

from ..errors import RouterError
from ..serving.log import LOGGER
from .connection import UpstreamConnection, UpstreamTimeouts

_log = logging.getLogger(f"{LOGGER}.upstream")

# Forwarded request fields; anything else, including `user`, is dropped.
CHAT_FIELDS = frozenset({
    "messages", "stream", "tools", "tool_choice", "parallel_tool_calls", "response_format",
    "temperature", "top_p", "top_k", "min_p", "seed", "stop",
    "max_tokens", "max_completion_tokens", "frequency_penalty", "presence_penalty", "repetition_penalty",
    "logprobs", "top_logprobs", "reasoning_effort", "chat_template_kwargs",
})


def prepare_chat_body(body: Mapping[str, Any], model_id: str) -> dict[str, Any]:
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        raise RouterError("invalid_request", "messages must be a non-empty array", 400)
    stream = body.get("stream", False)
    if not isinstance(stream, bool):
        raise RouterError("invalid_request", "stream must be a boolean", 400)
    forwarded = {key: value for key, value in body.items() if key in CHAT_FIELDS}
    forwarded["model"] = model_id
    if stream:
        # Usage on the final chunk is needed for accounting whatever the client asked for.
        forwarded["stream_options"] = {"include_usage": True}
    return forwarded


def status_error(status: int) -> RouterError:
    if status in (401, 403):
        return RouterError("upstream_auth", "The model provider rejected the router's credentials", 502)
    if status == 429:
        return RouterError("upstream_rate_limited", "The model provider is rate limiting requests", 429)
    if status == 404:
        return RouterError("upstream_model_unavailable", "The model provider does not serve this model", 502)
    if status == 408:
        return RouterError("upstream_timeout", "The model provider timed out", 504)
    if 400 <= status < 500:
        return UpstreamRejected(status)
    return RouterError("upstream_unavailable", "The model provider failed to handle the request", 502)


class UpstreamRejected(RouterError):
    """A 4xx the router has no specific code for; ``upstream_status`` is the provider's status, never relayed."""

    def __init__(self, upstream_status: int) -> None:
        super().__init__("upstream_rejected", "The model provider rejected the request", 400)
        self.upstream_status = upstream_status


class ContextOverflow(RouterError):
    """The provider refused the prompt as longer than its window; the caller may turn it into a compaction
    signal. Otherwise it reads as an ordinary rejection."""

    def __init__(self) -> None:
        super().__init__("upstream_rejected", "The model provider rejected the request as too long", 400)


# OpenAI/LiteLLM (`context_length_exceeded`, `ContextWindowExceededError`), vLLM ("maximum context length")
# and llama.cpp (`exceed_context_size_error`) overflow markers. Matched only, never relayed.
_OVERFLOW_MARKERS = ("context_length_exceeded", "contextwindowexceedederror", "maximum context length",
                     "exceed_context_size_error")
# Whole phrases a provider uses when the model takes no image input: vLLM through LiteLLM ("... is not a
# multimodal model"), llama.cpp without mmproj ("image input is not supported", sent as a 500), OpenRouter when no
# endpoint of the model takes images (a 404), and the common "does not support image input" / "does not support
# vision" wordings. A bare "image" is not enough: an invalid or
# oversized image is a different failure. Matched only, never relayed.
_IMAGE_UNSUPPORTED_MARKERS = ("is not a multimodal model", "image input is not supported",
                              "does not support image input", "does not support images",
                              "does not support vision", "no endpoints found that support image input")
_ERROR_BODY_LIMIT = 64 * 1024


class ImageInputUnsupported(RouterError):
    """The provider said the model takes no image input. It keeps the code, message and status of ``fallback``,
    the error its status alone maps to, so a caller that does not look for it sees no change."""

    def __init__(self, fallback: RouterError) -> None:
        super().__init__(fallback.code, str(fallback), fallback.status)
        self.fallback = fallback


def response_error(status: int, body: bytes) -> RouterError:
    if status == 413:
        return ContextOverflow()
    text = body[:_ERROR_BODY_LIMIT].decode("utf-8", "replace").lower()
    if status == 400 and any(marker in text for marker in _OVERFLOW_MARKERS):
        return ContextOverflow()
    error = status_error(status)
    if (status in (400, 404) or status >= 500) and any(marker in text for marker in _IMAGE_UNSUPPORTED_MARKERS):
        return ImageInputUnsupported(error)
    return error


async def _error_body(chunks: AsyncIterator[bytes], seconds: float) -> bytes:
    """Up to the limit of a streamed error body; an unreadable body classifies by status alone."""
    out = b""

    async def read() -> None:
        nonlocal out
        async for chunk in chunks:
            out += chunk
            if len(out) >= _ERROR_BODY_LIMIT:
                return

    try:
        await asyncio.wait_for(read(), seconds)
    except (httpx.HTTPError, TimeoutError):
        pass
    return out


def transport_error(exc: BaseException, upstream_id: str) -> RouterError:
    """A connect timeout (TCP, proxy tunnel or TLS handshake) means the request never reached the provider, so it reads
    as unreachable, which a client may retry, not as the provider timing out on a request it received."""
    _log.info("upstream.transport_failed upstream_id=%s error_type=%s", upstream_id, type(exc).__name__)
    if isinstance(exc, (httpx.TimeoutException, TimeoutError)) and not isinstance(exc, httpx.ConnectTimeout):
        return RouterError("upstream_timeout", "The model provider timed out", 504)
    return RouterError("upstream_unavailable", "The model provider could not be reached", 502)


def _invalid_response() -> RouterError:
    return RouterError("upstream_invalid_response", "The model provider returned an invalid response", 502)


def _request_timeout(timeouts: UpstreamTimeouts, read: float | None) -> httpx.Timeout:
    return httpx.Timeout(connect=timeouts.connect, read=read, write=timeouts.connect, pool=timeouts.connect)


async def _call(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                method: str, path: str, body: dict[str, Any] | None = None) -> httpx.Response:
    try:
        response = await client.request(method, conn.url(path), json=body, headers=conn.headers(),
                                        timeout=_request_timeout(timeouts, timeouts.first_token))
    except httpx.HTTPError as exc:
        raise transport_error(exc, conn.upstream_id) from None
    if not response.is_success:
        raise response_error(response.status_code, response.content)
    return response


async def complete(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                   body: dict[str, Any]) -> bytes:
    """Non-streaming chat; returns the upstream JSON object unchanged."""
    response = await _call(client, conn, timeouts, "POST", "/chat/completions", body)
    try:
        parsed = response.json()
    except ValueError:
        raise _invalid_response() from None
    if not isinstance(parsed, dict):
        raise _invalid_response()
    return response.content


async def probe_chat_model(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                           model_id: str, body: dict[str, Any] | None = None) -> None:
    """A minimal non-streaming chat proving the provider serves model_id now; raises the upstream error. ``body``
    replaces the default minimal request. model_probe bounds the whole call: httpx read timeouts restart with every
    received chunk."""
    if body is None:
        body = {"model": model_id, "messages": [{"role": "user", "content": "."}], "max_tokens": 1, "stream": False}
    try:
        response = await asyncio.wait_for(complete(client, conn, timeouts, body), timeouts.model_probe)
    except TimeoutError:
        raise transport_error(TimeoutError(), conn.upstream_id) from None
    if not isinstance(json.loads(response).get("choices"), list):
        raise _invalid_response()


async def open_stream(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                      body: dict[str, Any], on_failure: Callable[[], None] | None = None,
                      ) -> AsyncGenerator[bytes, None]:
    """Wait for the first body chunk within first_token so that early failures still get an HTTP status.
    ``on_failure`` learns of a mid-stream failure, which otherwise ends the stream like a completion."""
    deadline = time.monotonic() + timeouts.first_token
    request = client.build_request("POST", conn.url("/chat/completions"), json=body,
                                   headers={**conn.headers(), "Accept": "text/event-stream"},
                                   timeout=_request_timeout(timeouts, None))
    try:
        response = await asyncio.wait_for(client.send(request, stream=True), timeouts.first_token)
    except (httpx.HTTPError, TimeoutError) as exc:
        raise transport_error(exc, conn.upstream_id) from None
    try:
        if not response.is_success:
            error = await _error_body(response.aiter_bytes(), max(deadline - time.monotonic(), 0.001))
            raise response_error(response.status_code, error)
        chunks = response.aiter_bytes()
        first = await asyncio.wait_for(chunks.__anext__(), max(deadline - time.monotonic(), 0.001))
    except BaseException as exc:
        await response.aclose()
        if isinstance(exc, StopAsyncIteration):
            raise _invalid_response() from None
        if isinstance(exc, (httpx.HTTPError, TimeoutError)):
            raise transport_error(exc, conn.upstream_id) from None
        raise
    return _relay(response, chunks, first, timeouts.stream_idle, on_failure, conn.upstream_id)


_EVENT_END = re.compile(rb"\r\n\r\n|\n\n")
_ERROR_TYPE = re.compile(r"[A-Za-z0-9_.-]{1,64}")


def _upstream_error(event: bytes) -> dict[str, Any] | None:
    """The error object of an SSE event in which the upstream reports an error (OpenAI's ``{"error": ...}`` or vLLM's
    ``{"object": "error", ...}``), or None for any other event."""
    if b"error" not in event:
        return None
    data = b"\n".join(line[5:].removeprefix(b" ") for line in event.splitlines() if line.startswith(b"data:"))
    try:
        payload = json.loads(data)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get("error") is not None:
        inner = payload["error"]
        return inner if isinstance(inner, dict) else {}
    return payload if payload.get("object") == "error" else None


def _stream_error(error: dict[str, Any], event: bytes, upstream_id: str) -> RouterError:
    """Classified like an error response: an HTTP status the event states, else overflow markers in its text, else an
    upstream failure. Only the code and fixed message of the result are relayed."""
    status = next((value for value in (error.get("status"), error.get("code")) if isinstance(value, int)
                   and not isinstance(value, bool) and 400 <= value <= 599), None)
    classified = response_error(status or 400, event)
    if status is None and not isinstance(classified, ContextOverflow):
        classified = status_error(502)
    error_type = error.get("type")
    _log.info("upstream.stream_error_replaced upstream_id=%s code=%s upstream_status=%s upstream_error_type=%s",
              upstream_id, classified.code, status if status is not None else "-",
              error_type if isinstance(error_type, str) and _ERROR_TYPE.fullmatch(error_type) else "-")
    return classified


def _complete_events(pending: bytes, scanned: int, upstream_id: str) -> tuple[bytes, bytes, RouterError | None]:
    """The complete events of ``pending`` up to any upstream error event, the bytes after them, and that error. The
    first ``scanned`` bytes hold no event end, so the search resumes just before them."""
    start = 0
    for end in _EVENT_END.finditer(pending, max(scanned - 3, 0)):
        event = pending[start:end.end()]
        error = _upstream_error(event)
        if error is not None:
            return pending[:start], b"", _stream_error(error, event, upstream_id)
        start = end.end()
    return pending[:start], pending[start:], None


async def _relay(response: httpx.Response, chunks: AsyncIterator[bytes], first: bytes, idle: float,
                 on_failure: Callable[[], None] | None, upstream_id: str) -> AsyncGenerator[bytes, None]:
    """Pass complete SSE events through unchanged; bytes after the last complete event wait for its end. An upstream
    error event is not relayed: one LRM error event replaces it and ends the stream. A mid-stream failure ends the
    stream with one LRM error event when at an event boundary."""
    pending = b""
    chunk = first
    try:
        while True:
            relayed, pending, error = _complete_events(pending + chunk, len(pending), upstream_id)
            if relayed:
                yield relayed
            if error is not None:
                if on_failure is not None:
                    on_failure()
                yield _error_event(error)
                return
            try:
                chunk = await asyncio.wait_for(chunks.__anext__(), idle)
            except StopAsyncIteration:
                break
            except (httpx.HTTPError, TimeoutError) as exc:
                if on_failure is not None:
                    on_failure()
                yield _error_event(transport_error(exc, upstream_id)) if not pending else pending
                return
        # A last event need not be followed by a blank line.
        if pending:
            last = _upstream_error(pending)
            if last is None:
                yield pending
                return
            if on_failure is not None:
                on_failure()
            yield _error_event(_stream_error(last, pending, upstream_id))
    finally:
        await response.aclose()


def _error_event(error: RouterError) -> bytes:
    body = LrmInstanceError.model_validate({"error": {"code": error.code, "message": str(error)}})
    return b"data: " + json.dumps(body.model_dump(mode="json")).encode() + b"\n\n"


async def embeddings(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                     model_id: str, text: str) -> Any:
    """One-input `/embeddings` call; returns the parsed JSON for the caller to validate."""
    response = await _call(client, conn, timeouts, "POST", "/embeddings", {"model": model_id, "input": [text]})
    try:
        return response.json()
    except ValueError:
        raise _invalid_response() from None


async def list_models(client: httpx.AsyncClient, conn: UpstreamConnection,
                      timeouts: UpstreamTimeouts) -> list[str]:
    """model_catalog bounds the whole call, as for the probe."""
    try:
        response = await asyncio.wait_for(_call(client, conn, timeouts, "GET", "/models"), timeouts.model_catalog)
    except TimeoutError:
        raise transport_error(TimeoutError(), conn.upstream_id) from None
    try:
        data = response.json()["data"]
        ids = [entry["id"] for entry in data]
    except (ValueError, KeyError, TypeError):
        raise _invalid_response() from None
    if not all(isinstance(i, str) and i.strip() and len(i) <= 512 for i in ids):
        raise _invalid_response()
    # Some aggregators (Azure AI Foundry) list one model id several times; it is one model, so keep the first.
    return list(dict.fromkeys(ids))
