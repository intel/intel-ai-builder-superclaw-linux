# SPDX-License-Identifier: Apache-2.0
"""Request lifecycle: stop handling, unhandled-error containment and request logs.

Normal stop (§2.7): new requests get 503 ``service_stopping``; in-flight requests are cancelled, and their own
cleanup (closing upstream responses, settling usage) runs before the lifespan closes the stores.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from urllib.parse import unquote

from contracts.lrm_instance_error import LrmInstanceError
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .log import LOGGER

_log = logging.getLogger(f"{LOGGER}.requests")
_SSE = b"text/event-stream"
# Read by Runtime every second while a turn runs; a completed answer is not logged, so the poll does not flood the log.
LOCAL_QUEUE_ROUTE = "/llm-router/v1/local-queue"
_STOPPING_MESSAGE = "The router is stopping; retry after it restarts"


def error_body(code: str, message: str) -> bytes:
    return json.dumps(LrmInstanceError.model_validate({"error": {"code": code, "message": message}})
                      .model_dump(mode="json")).encode()


class ServiceState:
    """In-flight request tasks and the stop flag. ``request_stop`` may be called from a signal handler."""

    def __init__(self) -> None:
        self.stopping = False
        self._cancelled = False
        self._tasks: set[asyncio.Task[None]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def request_stop(self) -> None:
        # The flag takes effect at once; cancelling tasks must run inside the loop, not in a signal handler.
        self.stopping = True
        if self._loop is not None and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._stop)

    def _stop(self) -> None:
        self.stopping = True
        # A second cancel would interrupt the cleanup the first one started.
        if self._cancelled:
            return
        self._cancelled = True
        if self._tasks:
            _log.info("stopping: cancelling %d in-flight request(s)", len(self._tasks))
        for task in self._tasks:
            task.cancel()

    def track(self, task: asyncio.Task[None]) -> None:
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def drain(self, timeout: float) -> None:
        """Stop, then wait for the cancelled requests to finish their cleanup."""
        self._stop()
        pending = set(self._tasks)
        if pending:
            _, still = await asyncio.wait(pending, timeout=timeout)
            if still:
                _log.warning("stopping: %d request(s) did not finish cleanup in time", len(still))


@dataclass
class _Response:
    status: int | None = None
    sse: bool = False
    complete: bool = False
    tail: bytes = b""
    headers: dict[bytes, bytes] = field(default_factory=dict)


class ServiceMiddleware:
    def __init__(self, app: ASGIApp, service: ServiceState) -> None:
        self.app = app
        self.service = service

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = time.monotonic()
        request_id = uuid.uuid4().hex
        response = _Response()
        if self.service.stopping:
            await _send_json(send, response, 503, error_body("service_stopping", _STOPPING_MESSAGE))
            _log_request(scope, request_id, response, "rejected_stopping", started)
            return

        async def recording_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                response.status = message["status"]
                response.headers = {k.lower(): v for k, v in message.get("headers", [])}
                response.sse = response.headers.get(b"content-type", b"").startswith(_SSE)
            elif message["type"] == "http.response.body":
                body = message.get("body", b"")
                if body:
                    response.tail = (response.tail + body)[-4:]
                response.complete = not message.get("more_body", False)
            await send(message)

        task = asyncio.ensure_future(self.app(scope, receive, recording_send))
        self.service.track(task)
        outcome = "completed"
        failure: BaseException | None = None
        try:
            await task
        except asyncio.CancelledError as exc:
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise
            if self.service.stopping:
                outcome = "stopped"
                await _finish(send, response, "service_stopping", _STOPPING_MESSAGE, 503)
            else:
                # Not our stop and not the server cancelling us: a cancellation leaked out of the handler.
                failure = exc
        except Exception as exc:
            failure = exc
        if failure is not None:
            outcome = "internal_error"
            _log.error("request_id=%s unhandled exception", request_id, exc_info=failure)
            await _finish(send, response, "internal_error", "The router failed to handle the request", 500)
        _log_request(scope, request_id, response, outcome, started)


async def _send_json(send: Send, response: _Response, status: int, body: bytes) -> None:
    response.status = status
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})
    response.complete = True


async def _finish(send: Send, response: _Response, code: str, message: str, status: int) -> None:
    """Error response if nothing was sent; for an interrupted SSE stream, one error event at an event boundary
    (including before the first event, as for an upstream mid-stream failure), then end the body."""
    if response.complete:
        return
    if response.status is None:
        await _send_json(send, response, status, error_body(code, message))
        return
    event = b""
    if response.sse and (not response.tail or response.tail.endswith((b"\n\n", b"\r\n\r\n"))):
        event = b"data: " + error_body(code, message) + b"\n\n"
    await send({"type": "http.response.body", "body": event})
    response.complete = True


def _log_request(scope: Scope, request_id: str, response: _Response, outcome: str, started: float) -> None:
    route = scope.get("route")
    path = getattr(route, "path", None) or "unmatched"
    if path == LOCAL_QUEUE_ROUTE and outcome == "completed" and response.status == 200:
        return
    alias = response.headers.get(b"x-lrm-routed-alias", b"-").decode("latin-1")
    model = unquote(response.headers.get(b"x-lrm-physical-model", b"-").decode("latin-1"))
    _log.info("request_id=%s method=%s route=%s status=%s alias=%s model=%s outcome=%s duration_ms=%d",
              request_id, scope.get("method"), path, response.status, alias, model, outcome,
              (time.monotonic() - started) * 1000)
