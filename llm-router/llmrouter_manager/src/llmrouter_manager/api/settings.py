# SPDX-License-Identifier: Apache-2.0
"""Model settings routes: view, save after probing and apply. Like every management route they take no identity;
Runtime checks its service token and forwards them (§4.4)."""
from __future__ import annotations

import asyncio
import logging
import time

from contracts.lrm_instance_model_settings_update import LrmInstanceModelSettingsUpdate
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from ..errors import RouterError
from ..routing.kalm import KalmProbe
from ..routing.reasoning import probe_efforts
from ..routing.resolve import LOCAL_UPSTREAM_ID, model_info, settings_view
from ..serving.log import LOGGER
from ..storage.store import CloudModel, ModelSettings
from ..upstreams.connection import UpstreamTimeouts
from ..upstreams.registry import Upstream, UpstreamDirectory
from ..upstreams.shapes import ModelShapes
from ..upstreams.vision import probe_vision
from .deps import P, client, store

_log = logging.getLogger(LOGGER)

# Runtime's remaining wait (LRM_DEADLINE_HEADER in shared/contracts/src/lrm-instance.ts), in milliseconds.
DEADLINE_HEADER = "x-lrm-deadline-ms"
# A positive decimal integer of at most this many digits (over 31 years); anything else is a malformed request.
_DEADLINE_DIGITS = 12


def _invalid_update() -> RouterError:
    return RouterError("invalid_request", "The update does not match the model settings contract", 422)


def _deadline(request: Request) -> float | None:
    """The event-loop time the caller stops waiting, from DEADLINE_HEADER; None when the header is absent."""
    value = request.headers.get(DEADLINE_HEADER)
    if value is None:
        return None
    if not (value.isascii() and value.isdigit() and len(value) <= _DEADLINE_DIGITS and int(value) > 0):
        raise RouterError("invalid_request", f"{DEADLINE_HEADER} must be a positive integer of milliseconds", 422)
    return asyncio.get_running_loop().time() + int(value) / 1000


def _expired(deadline: float | None) -> bool:
    return deadline is not None and asyncio.get_running_loop().time() >= deadline


def _probe_timeout(changes: set[str], started: float) -> RouterError:
    _log.warning("model_settings.probe_timed_out fields=%s duration_ms=%d", ",".join(sorted(changes)),
                 (time.monotonic() - started) * 1000)
    return RouterError("model_probe_timeout", "Probing the submitted models did not finish before the caller's "
                       "deadline; the settings are unchanged. Retry, or save one model at a time", 504)


def _selectable(role: str, upstream: Upstream | None, model_id: str) -> Upstream:
    """Checked in order: upstream configured (424), not an embedding model (422), window known (422)."""
    if upstream is None:
        raise RouterError("provider_not_configured",
                        f"The {role} model's upstream is not configured", 424)
    if upstream.catalog_entry(model_id)["kind"] == "embedding":
        raise RouterError("model_not_selectable", f"The {role} model is an embedding model", 422)
    if upstream.window(model_id) is None:
        raise RouterError("context_window_required",
                        f"The {role} model has no declared context window and its upstream no default", 422)
    return upstream


def register_settings_routes(app: FastAPI, directory: UpstreamDirectory, timeouts: UpstreamTimeouts,
                          kalm: KalmProbe, shapes: ModelShapes) -> None:
    # Updates commit in arrival order: once a retry or a later update returns, none is still in flight.
    settings_lock = asyncio.Lock()

    @app.get(f"{P}/model-settings")
    def get_model_settings(request: Request) -> JSONResponse:
        return JSONResponse(settings_view(store(request).settings(), directory.current).model_dump(mode="json"))

    @app.patch(f"{P}/model-settings")
    async def update_model_settings(request: Request) -> JSONResponse:
        started = time.monotonic()
        deadline = _deadline(request)
        # Read raw so a missing or non-JSON body gets the contract error rather than FastAPI's. JSON-mode strict
        # validation takes enum strings and still refuses numbers given as strings.
        try:
            update = LrmInstanceModelSettingsUpdate.model_validate_json(await request.body(), strict=True).root
        except (UnicodeDecodeError, ValidationError):
            raise _invalid_update() from None
        changes = update.model_fields_set
        # The generated model admits an explicit null balance or effort; the contract does not.
        if "routing_balance" in changes and update.routing_balance is None:
            raise _invalid_update()
        for model in (update.local, update.cloud):
            if model is not None and "reasoning_effort" in model.model_fields_set and model.reasoning_effort is None:
                raise _invalid_update()
        local_id = None if update.local is None else update.local.model_id
        cloud = update.cloud if "cloud" in changes else None
        requested = {role: ("model_default" if m.reasoning_effort is None else m.reasoning_effort.value)
                     for role, m in (("local", update.local), ("cloud", cloud)) if m is not None}
        upstreams = directory.current
        probes: list[tuple[str, Upstream, str]] = []
        if local_id is not None:
            probes.append(("local", _selectable("local", upstreams.local, local_id), local_id))
        if cloud is not None:
            # A cloud setting never reaches the local-model upstream (§2.2).
            provider = None if cloud.provider_id == LOCAL_UPSTREAM_ID else upstreams.get(cloud.provider_id)
            probes.append(("cloud", _selectable("cloud", provider, cloud.model_id), cloud.model_id))

        async with settings_lock:
            # Waiting for an earlier update counts against the deadline too. Every submitted model is probed, even one
            # equal to the saved value; local first (§2.3). Past the deadline the probes are cancelled and nothing is
            # saved, so a caller that stops waiting never sees its update land later.
            vision: dict[str, bool | None] = {}
            support: dict[str, dict[str, str]] = {}
            try:
                async with asyncio.timeout_at(deadline):
                    await _probe_models(request, probes, vision, support)
            except TimeoutError:
                raise _probe_timeout(changes, started) from None
            for role, effort in requested.items():
                if effort != "model_default" and effort not in support[role]:
                    raise RouterError("reasoning_effort_unsupported", f"The {role} model does not accept reasoning "
                                      f"effort {effort}; the settings are unchanged", 422)
            saved = (await run_in_threadpool(store(request).settings)).saved
            # A submitted model takes its probe results, a cleared one ("local": null) drops them, an omitted role
            # keeps what is saved. Only a submitted model is in `requested` and `support`.
            efforts = {role: (requested.get(role, "model_default"), support.get(role)) if role in changes
                       else (saved.effort(role), getattr(saved, f"{role}_support")) for role in ("local", "cloud")}
            settings = ModelSettings(
                local_id if "local" in changes else saved.local_model_id,
                (None if cloud is None else CloudModel(cloud.provider_id, cloud.model_id))
                if "cloud" in changes else saved.cloud,
                update.routing_balance if update.routing_balance is not None else saved.routing_balance,
                vision.get("local") if "local" in changes else saved.local_vision,
                vision.get("cloud") if "cloud" in changes else saved.cloud_vision,
                efforts["local"][0], efforts["cloud"][0], efforts["local"][1], efforts["cloud"][1])
            # The last check before the write. What follows (the write and the answer) fits in the margin Runtime
            # leaves between this deadline and its own (lrm.deadline_margin_ms).
            if _expired(deadline):
                raise _probe_timeout(changes, started)
            state = await run_in_threadpool(store(request).save, settings)
            _log.info("model_settings.saved saved_revision=%d pending=%s fields=%s", state.saved_revision,
                      state.pending, ",".join(sorted(changes)))
            if local_id is not None:
                # A newly set local model is the moment its upstream is probed again (§2.4); the outcome does not
                # affect the save. The settings are saved by now, so past the caller's deadline the answer stops
                # waiting for the probe, which goes on in the background.
                kalm.start(client(request), timeouts, directory.current.local)
                try:
                    async with asyncio.timeout_at(deadline):
                        await kalm.settled()
                except TimeoutError:
                    _log.info("model_settings.kalm_probe_detached duration_ms=%d", (time.monotonic() - started) * 1000)
        return JSONResponse(settings_view(state, directory.current).model_dump(mode="json"))

    async def _probe_models(request: Request, probes: list[tuple[str, Upstream, str]],
                            vision: dict[str, bool | None], support: dict[str, dict[str, str]]) -> None:
        for role, upstream, model_id in probes:
            connection = upstream.connection()  # credentials_unavailable is not a failed model probe
            try:
                shape = None
                if role == "cloud":
                    shape = await shapes.probe(client(request), upstream, timeouts, model_id)
                else:
                    await upstream.wire.probe_chat_model(client(request), connection, timeouts, model_id)
            except RouterError as exc:
                _log.warning("model.probe_failed role=%s upstream_id=%s model=%s reason=%s", role,
                             upstream.upstream_id, model_id, exc.code)
                raise RouterError("model_probe_failed", f"The {role} model did not answer a test request; "
                                "the settings are unchanged", 424) from None
            vision[role] = await probe_vision(client(request), upstream, timeouts, model_id, shape)
            support[role] = await probe_efforts(client(request), upstream, timeouts, model_id, shape)

    @app.post(f"{P}/model-settings/apply")
    def apply_model_settings(request: Request) -> JSONResponse:
        state = store(request).apply()
        _log.info("model_settings.applied effective_revision=%d", state.effective_revision)
        return JSONResponse(model_info(state, directory.current).model_dump(mode="json"))
