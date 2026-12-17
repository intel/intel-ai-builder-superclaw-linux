# SPDX-License-Identifier: Apache-2.0
"""Probe which reasoning efforts a model accepts when saved and encode an effort in upstream requests.

``model_default`` sends no reasoning parameter and is always available. ``low`` / ``medium`` / ``high`` go as
``reasoning_effort``. ``off`` goes in the first off encoding the model accepted at save. An effort counts as available
when the upstream answered a request carrying it; that does not prove the model reasons any differently.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Mapping

import httpx

from ..errors import RouterError
from ..serving.log import LOGGER
from ..storage.store import EFFORTS
from ..upstreams.connection import UpstreamTimeouts
from ..upstreams.openai_compatible import UpstreamRejected
from ..upstreams.registry import Upstream
from ..upstreams.shapes import ModelShape
from ..upstreams.wire import OPENAI_COMPATIBLE, Wire
from .resolve import LOCAL_UPSTREAM_ID

_log = logging.getLogger(LOGGER)

# Room for a thinking budget: LiteLLM turns Claude's `high` into a 4096-token budget and the upstream requires
# max_tokens above it, without LiteLLM lowering the budget on the reasoning_effort path. Every usable window has a
# max_output above this (context > OUTPUT_RESERVE + SAFETY), so the probe never asks for more than the model allows.
PROBE_OUTPUT_TOKENS = 8192
LEVELS = ("low", "medium", "high")
# How each effort other than `model_default` is sent: "effort" for reasoning_effort, otherwise an off encoding name.
EFFORT = "effort"
OFF_EFFORT_NONE = "effort_none"
OFF_ENABLE_THINKING_FALSE = "enable_thinking_false"


def _off_encodings(upstream_: Upstream, wire: Wire) -> tuple[str, ...]:
    """Off encodings in the order they are tried. ``chat_template_kwargs`` reaches the upstream only on the Chat
    Completions passthrough, and only a local inference service toggles thinking through its template: a cloud
    provider that does not know it accepts the request and ignores it, so off would look available while the
    model keeps reasoning. Cloud upstreams therefore try only ``reasoning_effort: "none"``."""
    if upstream_.upstream_id == LOCAL_UPSTREAM_ID and wire is OPENAI_COMPATIBLE:
        return (OFF_ENABLE_THINKING_FALSE, OFF_EFFORT_NONE)
    return (OFF_EFFORT_NONE,)


def apply_effort(body: dict[str, Any], effort: str, support: Mapping[str, str]) -> None:
    """Write ``effort`` into a forwarded Chat Completions body; the caller checked it is available."""
    body.pop("reasoning_effort", None)
    if effort == "model_default":
        return
    encoding = support[effort]
    if encoding == EFFORT:
        body["reasoning_effort"] = effort
    elif encoding == OFF_EFFORT_NONE:
        body["reasoning_effort"] = "none"
    elif encoding == OFF_ENABLE_THINKING_FALSE:
        kwargs = body.get("chat_template_kwargs")
        body["chat_template_kwargs"] = {**(kwargs if isinstance(kwargs, dict) else {}), "enable_thinking": False}
    else:  # a record this build does not know: refuse rather than send something else
        raise RouterError("invalid_request", f"The selected model does not support reasoning effort {effort}", 400)


def _probe_body(model_id: str) -> dict[str, Any]:
    return {"model": model_id, "messages": [{"role": "user", "content": "."}], "stream": False,
            "max_tokens": PROBE_OUTPUT_TOKENS}


ACCEPTED, REFUSED, INCONCLUSIVE = "accepted", "refused", "inconclusive"
# What a probe's error says about the parameter. Only a provider that rejects the request as invalid (400 or 422)
# refuses it, as for the shape probes; any other 4xx (402 credit, 409, ...), a timeout, 429, 5xx, auth failure or
# unusable answer says nothing about it.
_REFUSAL_STATUSES = frozenset((400, 422))


async def _probe(client: httpx.AsyncClient, upstream_: Upstream, timeouts: UpstreamTimeouts, wire: Wire,
                 shape: ModelShape | None, body: dict[str, Any], seconds: float) -> str:
    if shape is not None:
        shape.adapt(body)
    try:
        content = await asyncio.wait_for(wire.complete(client, upstream_.connection(), timeouts, body), seconds)
    except TimeoutError:
        return INCONCLUSIVE
    except RouterError as exc:
        refused = isinstance(exc, UpstreamRejected) and exc.upstream_status in _REFUSAL_STATUSES
        return REFUSED if refused else INCONCLUSIVE
    return ACCEPTED if isinstance(json.loads(content).get("choices"), list) else INCONCLUSIVE


async def probe_efforts(client: httpx.AsyncClient, upstream_: Upstream, timeouts: UpstreamTimeouts, model_id: str,
                        shape: ModelShape | None) -> dict[str, str]:
    """The efforts other than `model_default` the model accepts, mapped to how each is sent. Never fails the save:
    an effort whose probe was refused or inconclusive is unavailable, and saving the model again probes it again.

    The local service often has one slot, so its probes go one at a time and stop at the first inconclusive effort
    (the rest would wait on the same busy or slow server); the second off encoding is still tried after an
    inconclusive first one, since a server may fail only the first. A cloud upstream's probes run concurrently. Either way
    one model's effort probes take at most two ``model_probe``: the concurrent ones by construction (``off`` has at
    most two attempts), the serial ones by a shared deadline."""
    started = time.monotonic()
    deadline = started + 2 * timeouts.model_probe
    wire: Wire = upstream_.wire if shape is None else shape.transport(upstream_)
    serial = upstream_.upstream_id == LOCAL_UPSTREAM_ID
    support: dict[str, str] = {}
    inconclusive: list[str] = []
    supports = getattr(wire, "supports_reasoning_effort", None)
    if supports is not None and not supports(model_id):
        reason = "not_forwarded"
    else:
        reason = "probed"
        stopped = False

        async def attempt(body: dict[str, Any], resume: bool = False) -> tuple[str, bool]:
            """The outcome and whether the probe was sent. ``resume`` sends it even after an inconclusive probe;
            only off's later encodings use it, right after off's own inconclusive one."""
            nonlocal stopped
            seconds = min(timeouts.model_probe, deadline - time.monotonic()) if serial else timeouts.model_probe
            if (stopped and not resume) or seconds <= 0:
                return INCONCLUSIVE, False
            outcome = await _probe(client, upstream_, timeouts, wire, shape, body, seconds)
            stopped = serial and outcome == INCONCLUSIVE
            return outcome, True

        async def level(effort: str) -> tuple[str, str]:
            body = _probe_body(model_id)
            body["reasoning_effort"] = effort
            return effort, (await attempt(body))[0]

        async def off() -> tuple[str, str]:
            """The first accepted off encoding; else inconclusive if any attempt was, else refused."""
            outcome, resume = REFUSED, False
            for encoding in _off_encodings(upstream_, wire):
                body = _probe_body(model_id)
                apply_effort(body, "off", {"off": encoding})
                # Every encoding obeys a stop set before off began; after off's own inconclusive probe, the next
                # encoding is still sent, since a server may fail only one of them.
                result, sent = await attempt(body, resume=resume)
                if result == ACCEPTED:
                    return encoding, ACCEPTED
                if result == INCONCLUSIVE:
                    outcome = INCONCLUSIVE
                resume = sent and result == INCONCLUSIVE
            return "", outcome

        if serial:
            results = [await level(effort) for effort in LEVELS]
            encoding, off_outcome = await off()
        else:
            results, (encoding, off_outcome) = await asyncio.gather(
                asyncio.gather(*(level(e) for e in LEVELS)), off())
        support = {effort: EFFORT for effort, outcome in results if outcome == ACCEPTED}
        if off_outcome == ACCEPTED:
            support["off"] = encoding
        outcomes = {**dict(results), "off": off_outcome}
        inconclusive = [e for e in EFFORTS if outcomes.get(e) == INCONCLUSIVE]
    available = [e for e in EFFORTS if e == "model_default" or e in support]
    _log.info("model.reasoning_detected upstream_id=%s model=%s efforts=%s off=%s inconclusive=%s reason=%s "
              "duration_ms=%d", upstream_.upstream_id, model_id, ",".join(available), support.get("off", "none"),
              ",".join(inconclusive) or "none", reason, (time.monotonic() - started) * 1000)
    if inconclusive:
        _log.warning("model.reasoning_inconclusive upstream_id=%s model=%s efforts=%s", upstream_.upstream_id,
                     model_id, ",".join(inconclusive))
    return support
