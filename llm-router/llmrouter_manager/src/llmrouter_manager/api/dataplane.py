# SPDX-License-Identifier: Apache-2.0
"""Data-plane routes without identity: chat completions, the alias list and model information.

Chat completions read the effective settings, take the upstream connection of the selected model, key session state
by the fixed owner and record usage in ``usage.sqlite3`` by ``upstream_id`` (§2.7).
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
import uuid
from dataclasses import replace
from typing import Any
from urllib.parse import quote

from contracts.lrm_instance_error import LrmInstanceError
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from ..chat import context_policy as policy
from ..chat.context_policy import Admission, AdmissionRequest
from ..chat.prompt import (
    cap_output_tokens,
    count_prompt,
    current_images_exceed,
    generation_limit,
    has_image,
    trim_earlier_images,
)
from ..chat.sessions import (MESSAGE_HEADER, SESSION_HEADER, TURN_HEADER, SessionStates, message_id, session_id,
                             turn_id)
from ..chat.stream_progress import guard_stream
from ..chat.tokens import is_declared_family
from ..chat.tool_repair import repair_completion
from ..chat.tool_schema import inline_tool_schemas
from ..chat.usage_tap import StreamUsage
from ..errors import RouterError
from ..routing.auto import AutoRouter
from ..routing.embedding import EmbeddingResult
from ..routing.kalm import AUTO_ROUTE_UNAVAILABLE_STATUS, KalmProbe, auto_route_reason, auto_route_unavailable
from ..routing.reasoning import apply_effort
from ..routing.resolve import ALIASES, AUTO, LOCAL, LOCAL_UPSTREAM_ID, ResolvedRequest, model_info, resolve
from ..routing.scorer import Route, ScorerLoader
from ..serving.conditions import ConditionLog
from ..serving.lifecycle import LOCAL_QUEUE_ROUTE
from ..serving.log import LOGGER
from ..storage import ledger
from ..storage.ledger import Outcome, Tokens, UsageEvent
from ..storage.store import EFFORTS, OWNER
from ..upstreams import openai_compatible as upstream
from ..upstreams.connection import UpstreamTimeouts
from ..upstreams.local_slots import LocalSlot, LocalSlots, QueueKey
from ..upstreams.registry import UpstreamDirectory
from ..upstreams.shapes import ModelShapes
from .deps import client, store, usage_store

_AUTO_FAILURES = ("auto_route_unavailable", "auto_route_failed")
# The provider answered and refused this request's content: a client fault, not an upstream failure.
_REQUEST_REJECTED = ("upstream_rejected",)
# Logged for a request whose client left while it waited for a local slot; the client never receives it.
_CLIENT_CLOSED_REQUEST = 499


class _ClientLeft(Exception):
    """The client closed the connection while its request waited for a local slot."""


async def _client_left(request: Request) -> None:
    # The body is read, so the next message is the disconnect; the server sends it when the client closes.
    while (await request.receive())["type"] != "http.disconnect":
        pass


async def _local_slot(request: Request, slots: LocalSlots, key: QueueKey | None, turn: str | None) -> LocalSlot:
    """A local slot, waited for only while the client stays connected. An agent's cancel closes the connection, and
    the wait ends as a cancelled wait does: a keyed ticket stays away for the retry until the grace passes."""
    acquiring = asyncio.ensure_future(slots.acquire(key, turn))
    leaving = asyncio.ensure_future(_client_left(request))
    try:
        await asyncio.wait((acquiring, leaving), return_when=asyncio.FIRST_COMPLETED)
    except asyncio.CancelledError:
        leaving.cancel()
        if acquiring.done() and not acquiring.cancelled() and acquiring.exception() is None:
            acquiring.result().release()  # granted as the request was cancelled: pass the slot on
        else:
            acquiring.cancel()
        raise
    if acquiring.done():
        leaving.cancel()
        return acquiring.result()
    if leaving.exception() is not None:
        return await acquiring  # the disconnect cannot be watched; wait as without the watch
    acquiring.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        # A slot granted in the same moment is passed on by the cancelled acquire itself.
        await acquiring
    raise _ClientLeft

_log = logging.getLogger(f"{LOGGER}.chat")


class LocalLabelReport:
    """Logs, whenever the scored local model changes, which trained label stands in for it. An unmatched
    model leaves every trained local label in play, so auto scores local as the strongest of them."""

    def __init__(self, scorer: ScorerLoader | None) -> None:
        self._scorer = scorer
        self._last: str | None = None

    def observe(self, model_id: str) -> None:
        if self._scorer is None or model_id == self._last:
            return
        self._last = model_id
        label = self._scorer.get().map_local(model_id).label  # loaded: a scored route just used it
        if label is None:
            _log.warning("auto.local_label_unmapped local_model=%s scored_as=best_trained_local", model_id)
        else:
            _log.info("auto.local_label_mapped local_model=%s label=%s", model_id, label)


def _headers(resolved: ResolvedRequest, admission: Admission) -> dict[str, str]:
    return {
        "x-lrm-physical-model": quote(resolved.model.model_id, safe="/:@+"),
        "x-lrm-context-window": str(resolved.window.usable),
        "x-lrm-config-revision": str(resolved.config_revision),
        "x-lrm-routed-alias": resolved.routed_alias,
        "x-lrm-prompt-tokens": str(admission.prompt_tokens),
    }


def _compaction_signal(resolved: ResolvedRequest, admission: Admission) -> JSONResponse:
    """The 400 OpenCode classifies as a context overflow (``error.code``), so it compacts and retries."""
    body = LrmInstanceError.model_validate({"error": {
        "code": "context_length_exceeded",
        "message": f"The prompt exceeds the context window of the selected model ({admission.usable} tokens). "
                   "Compact and retry.",
    }})
    return JSONResponse(body.model_dump(mode="json"), status_code=400, headers=_headers(resolved, admission))


_IMAGE_UNSUPPORTED_MESSAGE = ("The selected model does not support image input; choose a model that can view images, "
                              "or ask without images")


def register_dataplane_routes(app: FastAPI, directory: UpstreamDirectory, kalm: KalmProbe,
                              timeouts: UpstreamTimeouts, auto_router: AutoRouter, sessions: SessionStates,
                              shapes: ModelShapes, local_slots: LocalSlots, scorer: ScorerLoader | None = None) -> None:
    auto_condition = ConditionLog(_log, "auto.route_failed", "auto.route_recovered", "reason")
    upstream_condition = ConditionLog(_log, "chat.upstream_failed", "chat.upstream_recovered", "model")
    local_label = LocalLabelReport(scorer)

    @app.post("/v1/chat/completions")
    async def chat_completions(request: Request) -> Response:
        started = time.monotonic()
        # One snapshot per request: a later save, apply or upstream change does not affect it (§2.2, §2.3).
        upstreams = directory.current
        state = await run_in_threadpool(store(request).settings)
        try:
            body: Any = json.loads(await request.body())
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise RouterError("invalid_request", "The request body must be a JSON object", 400) from None
        if not isinstance(body, dict):
            raise RouterError("invalid_request", "The request body must be a JSON object", 400)
        alias = body.get("model")
        if alias not in ALIASES:
            raise RouterError("invalid_request", f"model must be one of {', '.join(ALIASES)}", 400)
        session = session_id(request.headers.getlist(SESSION_HEADER))
        message = message_id(request.headers.getlist(MESSAGE_HEADER))
        turn = turn_id(request.headers.getlist(TURN_HEADER))
        # The alias stands in for the model until resolution, so request errors come before settings errors.
        forwarded = upstream.prepare_chat_body(body, alias)
        if isinstance(forwarded.get("tools"), list):
            forwarded["tools"] = inline_tool_schemas(forwarded["tools"])
        generation_limit(forwarded)
        requested_effort = forwarded.pop("reasoning_effort", None)
        if requested_effort is not None and requested_effort not in EFFORTS:
            raise RouterError("invalid_request", f"reasoning_effort must be one of {', '.join(EFFORTS)}", 400)
        resolution = resolve(state, upstreams, alias)
        resolved = resolution.request
        # Whatever the balance, auto needs the KaLM probe to have passed; a request during the startup probe waits
        # for it rather than failing (§2.4).
        if resolved.routed_alias == AUTO and not await kalm.settled():
            auto_condition.failed(AUTO, "auto_route_unavailable", "kalm_probe_failed")
            raise auto_route_unavailable("the KaLM probe failed")
        # Fail before tokenization/embedding if a reachable model has an unreadable stored credential.
        for window in resolution.windows.values():
            target = upstreams.get(window.upstream_id)
            assert target is not None  # resolve() already checked every reachable provider
            target.connection()
        usage = usage_store(request)

        route: Route = "local" if alias == LOCAL else "cloud"
        route_reason = "explicit"
        routing_ms = 0
        if resolved.routed_alias == AUTO:
            local = upstreams.local
            assert local is not None

            async def record_embedding(result: EmbeddingResult) -> None:
                tokens = ledger.embedding_tokens(result.prompt_tokens, result.total_tokens)
                if tokens is None:
                    return  # No usage reported: nothing to record.
                await run_in_threadpool(usage.record, UsageEvent(
                    uuid.uuid4().hex, OWNER, "embedding", session, message, local.upstream_id, result.model_id,
                    resolved.config_revision, "completed", tokens, result.duration_ms))

            assert resolution.local is not None  # auto readiness requires both models
            local_model_id = resolution.local.model_id
            route_reason = "scored" if 0.0 < resolution.routing_balance < 1.0 else "balance"
            routing_started = time.monotonic()
            try:
                route = (await auto_router.decide(client(request), local.connection(), timeouts,
                                                  resolution.routing_balance, local_model_id, forwarded["messages"],
                                                  on_embedding=record_embedding)).route
            except RouterError as exc:
                if exc.code in _AUTO_FAILURES:
                    auto_condition.failed(AUTO, exc.code, auto_route_reason(exc))
                # The shared router reports unusable routing artefacts as a 503; here they are, like a failed
                # probe, a deployment fault that a retry does not fix.
                if exc.code != "auto_route_unavailable":
                    raise
                raise RouterError(exc.code, str(exc), AUTO_ROUTE_UNAVAILABLE_STATUS) from None
            routing_ms = int((time.monotonic() - routing_started) * 1000)
            auto_condition.cleared(AUTO)
            if route_reason == "scored":
                local_label.observe(local_model_id)

        compaction = policy.is_compaction_request(request.headers.getlist(policy.AGENT_HEADER))
        admission_request = AdmissionRequest(alias, route, resolution.windows, compaction)
        estimate = policy.runtime_estimate(request.headers.getlist(policy.ESTIMATE_HEADER))
        tokens = await run_in_threadpool(count_prompt, forwarded, estimate, admission_request.reach(),
                                        resolution.windows[route].tokenizer)
        tokenizer = resolution.windows[route].tokenizer
        family = tokenizer if is_declared_family(tokenizer) else None
        usable = resolution.windows[route].usable
        if tokens > usable and not compaction and any(has_image(m) for m in forwarded["messages"]):
            before = tokens
            # With media present, count_prompt returned exactly the structured count the trim adjusts.
            tokens, removed = await run_in_threadpool(trim_earlier_images, forwarded, family, usable, tokens)
            if removed:
                _log.info("context.images_trimmed session_id=%s alias=%s route=%s removed=%d prompt_tokens_before=%d "
                          "prompt_tokens=%d usable=%d", session or "-", alias, route, removed, before, tokens, usable)
        admission = sessions.update(session, lambda s: policy.decide(s, admission_request, tokens))
        if resolved.routed_alias == AUTO:
            resolved = resolved.with_route(admission.route)
            if admission.route != route:
                # The context policy can escalate an initially local auto request; report the prompt count with
                # the tokenizer of the route that serves it.
                final_tokens = await run_in_threadpool(count_prompt, forwarded, estimate, admission_request.reach(),
                                                      resolution.windows[admission.route].tokenizer)
                admission = replace(admission, prompt_tokens=final_tokens)
        forwarded["model"] = resolved.model.model_id
        # The effort follows the model that serves the request: the requested one, else that role's default.
        role = "local" if resolved.routed_alias == LOCAL else "cloud"
        effort = requested_effort if requested_effort is not None else state.effective.effort(role)
        if effort not in state.effective.efforts(role):
            raise RouterError("invalid_request", f"The selected model does not support reasoning effort {effort}", 400)
        apply_effort(forwarded, effort, state.effective.support(role))
        # One ledger record per call, after routing and admission; a message may span several calls.
        request_id = uuid.uuid4().hex
        # usage_request_id is this call's ledger row, distinct from the request log's own request_id.
        _log.debug("chat.routed usage_request_id=%s session_id=%s message_id=%s alias=%s route=%s route_reason=%s "
                   "decision=%s model=%s prompt_tokens=%d routing_ms=%d reasoning_effort=%s", request_id,
                   session or "-", message or "-", alias, admission.route, route_reason, admission.decision,
                   resolved.model.model_id, admission.prompt_tokens, routing_ms, effort)
        if admission.decision != "proceed":
            _log.info("context.admission_decided usage_request_id=%s session_id=%s alias=%s decision=%s "
                      "initial_route=%s route=%s prompt_tokens=%d usable=%d", request_id, session or "-", alias,
                      admission.decision, route, admission.route, admission.prompt_tokens, admission.usable)

        def chat_event(outcome: Outcome, tokens: Tokens | None) -> UsageEvent:
            # The ledger's provider_id column holds the upstream_id, so local and cloud stay apart at one address.
            return UsageEvent(request_id, OWNER, "chat", session, message, resolved.model.upstream_id,
                              resolved.model.model_id, resolved.config_revision, outcome, tokens,
                              int((time.monotonic() - started) * 1000), alias, resolved.routed_alias,
                              route_reason, admission.decision)

        def settle(outcome: Outcome, reported: Any) -> None:
            """Synchronous so that a cancelled request settles in its own cleanup, before the ledger closes.
            Without usage, a completed call is not recorded (QA-32); any other call records the admission
            count of its prompt, ignoring usage a failed or cancelled stream may have carried."""
            tokens = ledger.chat_tokens(reported) if outcome == "completed" else None
            if tokens is None:
                if outcome == "completed":
                    return
                tokens = Tokens("counted", admission.prompt_tokens)
            usage.record(chat_event(outcome, tokens))

        async def refuse_if_current_images_exceed() -> None:
            """A compaction replays the current message, so it cannot help when that message's images do not fit."""
            final_tokenizer = resolution.windows[admission.route].tokenizer
            final_family = final_tokenizer if is_declared_family(final_tokenizer) else None
            if await run_in_threadpool(current_images_exceed, forwarded, final_family, admission.usable):
                _log.info("context.images_exceed_window usage_request_id=%s session_id=%s route=%s prompt_tokens=%d "
                          "usable=%d", request_id, session or "-", admission.route, admission.prompt_tokens,
                          admission.usable)
                raise RouterError("context_compaction_exhausted",
                                "The current message and its images do not fit in the context of the selected model, "
                                "even after compacting the conversation", 400)

        if admission.decision == "compact":
            await run_in_threadpool(usage.record, chat_event("not_sent", None))
            await refuse_if_current_images_exceed()
            return _compaction_signal(resolved, admission)
        try:
            cap_output_tokens(forwarded, resolution.windows[admission.route].context, admission.prompt_tokens)
        except RouterError:
            _log.info("context.output_exhausted usage_request_id=%s session_id=%s route=%s prompt_tokens=%d "
                      "context=%d", request_id, session or "-", admission.route, admission.prompt_tokens,
                      resolution.windows[admission.route].context)
            await run_in_threadpool(usage.record, chat_event("not_sent", None))
            raise
        if session is not None:
            sessions.record(session, resolved.routed_alias)
        selected = upstreams.get(resolved.model.upstream_id)
        assert selected is not None  # resolve() rejects a model whose upstream is not configured
        conn = selected.connection()

        slot: LocalSlot | None = None
        waiting = False
        stream_open = False

        def settle_stream(outcome: Outcome, reported: Any) -> None:
            """An opened stream can still fail during relay, so its upstream condition follows how it ended."""
            settle(outcome, reported)
            if slot is not None:
                slot.release()
            if outcome == "completed":
                upstream_condition.cleared(resolved.model.upstream_id)
            elif outcome == "failed":
                upstream_condition.failed(resolved.model.upstream_id, "stream_failed", resolved.model.model_id)

        stream = StreamUsage(settle_stream) if forwarded.get("stream") else None
        try:
            wire = selected.wire
            if resolved.model.upstream_id != LOCAL_UPSTREAM_ID:
                # Known from the model's save; after a restart the first request probes it once.
                shape = await shapes.get(client(request), selected, timeouts, resolved.model.model_id)
                shape.adapt(forwarded)
                wire = shape.transport(selected)
            else:
                # The local model service takes a bounded number of requests at once; the rest wait here, before
                # the first-token timeout starts, and a stream holds its slot until it ends.
                # A retry of the same call carries the same session, message and agent, so it keeps its place;
                # the turn header lets a delegated agent's calls wait in the order of the turn they belong to.
                agent = request.headers.get(policy.AGENT_HEADER, "")[:64]
                waiting = True
                slot = await _local_slot(request, local_slots, (session, message, agent) if session and message else None,
                                         turn)
                waiting = False
            if stream is not None:
                chunks = await wire.open_stream(client(request), conn, timeouts, forwarded, on_failure=stream.failed)
                stream_open = True
            else:
                content = await wire.complete(client(request), conn, timeouts, forwarded)
        except asyncio.CancelledError:
            if waiting:
                usage.record(chat_event("not_sent", None))  # never reached the upstream
            else:
                settle("cancelled", None)
            raise
        except _ClientLeft:
            # The agent cancelled the call while it waited: nothing was sent, and no one reads the response.
            await run_in_threadpool(usage.record, chat_event("not_sent", None))
            _log.info("local.queue_client_left usage_request_id=%s session_id=%s", request_id, session or "-")
            return Response(status_code=_CLIENT_CLOSED_REQUEST)
        except upstream.ContextOverflow:
            await run_in_threadpool(settle, "failed", None)
            # Checked first, so an overflow that compaction cannot fix does not spend the reactive budget.
            await refuse_if_current_images_exceed()
            # The provider's own count is authoritative; a separate reactive budget bounds these compactions.
            signalled = sessions.update(session, policy.charge_upstream_overflow)
            _log.info("context.upstream_overflow usage_request_id=%s session_id=%s upstream_id=%s model=%s "
                      "prompt_tokens=%d compaction_signalled=%s", request_id, session or "-",
                      resolved.model.upstream_id, resolved.model.model_id, admission.prompt_tokens, signalled)
            if signalled:
                return _compaction_signal(resolved, admission)
            raise RouterError("context_compaction_exhausted",
                            "The prompt still exceeds the model's context window after compaction", 400) from None
        except Exception as exc:
            if isinstance(exc, RouterError) and exc.code == "local_model_busy":
                # Refused while queued: nothing was sent, and the upstream is not at fault.
                await run_in_threadpool(usage.record, chat_event("not_sent", None))
                raise
            failure = exc
            if isinstance(exc, upstream.ImageInputUnsupported):
                failure = exc.fallback
                if any(has_image(message) for message in forwarded.get("messages", [])):
                    # A request this model cannot take, not an upstream fault: no condition, and a 400 that the
                    # agent does not retry even when the provider answered 500.
                    _log.info("chat.image_input_unsupported usage_request_id=%s session_id=%s upstream_id=%s model=%s",
                              request_id, session or "-", resolved.model.upstream_id, resolved.model.model_id)
                    failure = RouterError("upstream_rejected", _IMAGE_UNSUPPORTED_MESSAGE, 400)
            code = failure.code if isinstance(failure, RouterError) else type(failure).__name__
            if code not in _REQUEST_REJECTED:
                upstream_condition.failed(resolved.model.upstream_id, code, resolved.model.model_id)
            await run_in_threadpool(settle, "failed", None)
            if failure is exc:
                raise
            raise failure from None
        finally:
            # A stream keeps its slot until it ends; every other path is done with the upstream here.
            if slot is not None and not stream_open:
                slot.release()
        sessions.update(session, lambda s: policy.upstream_accepted(s, compaction))
        if stream is not None:
            return StreamingResponse(stream.relay(guard_stream(chunks, timeouts.stream_idle, stream.failed,
                                                               request_id, resolved.model.upstream_id)), media_type="text/event-stream",
                                     headers={**_headers(resolved, admission), "Cache-Control": "no-cache"},
                                     background=None if slot is None else BackgroundTask(slot.release))
        upstream_condition.cleared(resolved.model.upstream_id)
        # complete() returns a JSON object.
        completed = json.loads(content)
        await run_in_threadpool(settle, "completed", completed.get("usage"))
        if resolved.routed_alias == LOCAL and isinstance(forwarded.get("tools"), list):
            content = repair_completion(content, forwarded["tools"], completed)
        return Response(content, media_type="application/json", headers=_headers(resolved, admission))

    @app.get("/v1/models")
    def models() -> JSONResponse:
        return JSONResponse({"object": "list", "data": [
            {"id": alias, "object": "model", "created": 0, "owned_by": "llmrouter"} for alias in ALIASES
        ]})

    @app.get(LOCAL_QUEUE_ROUTE)
    async def get_local_queue() -> JSONResponse:
        # On the event loop, which owns the queue: reading it also drops expired places.
        return JSONResponse(local_slots.view().model_dump(mode="json"))

    @app.get("/llm-router/v1/model-info")
    def get_model_info(request: Request) -> JSONResponse:
        return JSONResponse(model_info(store(request).settings(), directory.current)
                            .model_dump(mode="json"))
