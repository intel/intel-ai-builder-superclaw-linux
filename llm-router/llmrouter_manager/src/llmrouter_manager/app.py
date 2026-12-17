# SPDX-License-Identifier: Apache-2.0
"""Single-user HTTP application: no identity on any route; loopback binding is the entry point's job."""
from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator, Mapping

import httpx
from contracts.lrm_instance_error import LrmInstanceError
from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from .api.dataplane import register_dataplane_routes
from .api.settings import register_settings_routes
from .api.upstreams import register_upstream_routes
from .chat.sessions import SessionStates
from .errors import RouterError
from .routing.auto import AutoRouter
from .routing.kalm import KALM, KalmProbe
from .routing.scorer import ScorerLoader
from .serving.lifecycle import ServiceMiddleware, ServiceState
from .serving.log import LOGGER
from .storage.credentials import CredentialCipher
from .storage.store import InstanceStore, StoreFormatError
from .storage.usage_store import UsageStore
from .upstreams.connection import UpstreamTimeouts
from .upstreams.local_slots import LocalSlots
from .upstreams.registry import EMPTY_REGISTRY, ModelCatalogQueries, UpstreamDirectory, UpstreamRegistry
from .upstreams.shapes import ModelShapes
from .upstreams.tls import UpstreamTlsError, make_upstream_client

# Cancelled requests finish their cleanup in well under this; it only bounds a stuck one.
STOP_DRAIN_TIMEOUT_S = 5.0

_log = logging.getLogger(LOGGER)


def _error(code: str, message: str, status: int, headers: Mapping[str, str] | None = None) -> JSONResponse:
    body = LrmInstanceError.model_validate({"error": {"code": code, "message": message}})
    return JSONResponse(body.model_dump(mode="json"), status_code=status, headers=headers)


def _reject_query(request: Request) -> None:
    if request.query_params:
        raise RouterError("invalid_request", "Query parameters are not supported", 400)


def _open_store(data_root: Path, cipher: CredentialCipher | None) -> InstanceStore:
    # Logged here: the sanitized traceback uvicorn prints carries no exception message.
    try:
        return InstanceStore(data_root, cipher)
    except StoreFormatError as exc:
        _log.error("store.open_failed reason=%s from_version=%s; see the user guide, Upgrades and data versions", exc.reason, exc.from_version)
    except (OSError, sqlite3.Error) as exc:
        _log.error("store.open_failed reason=%s data=unchanged", type(exc).__name__)
    raise RuntimeError("LRM store initialization failed")


def _open_upstream_client() -> httpx.AsyncClient:
    try:
        return make_upstream_client()
    except UpstreamTlsError as exc:
        # The message names the variable, never the path.
        _log.error("upstream_tls.init_failed detail=%r", str(exc))
    raise RuntimeError("LRM upstream TLS initialization failed")


def build_instance_app(data_root: Path, upstreams: UpstreamRegistry = EMPTY_REGISTRY,
                       timeouts: UpstreamTimeouts | None = None, scorer: ScorerLoader | None = None,
                       master_key_file: Path | None = None, local_slots: LocalSlots | None = None) -> FastAPI:
    """``upstreams`` are the deployment's; those added through the API come from the store at startup. ``scorer`` is
    the auto-routing model; None leaves auto able to serve only balance 0 or 1."""
    service = ServiceState()
    timeouts = timeouts or UpstreamTimeouts()
    local_slots = local_slots or LocalSlots()
    kalm = KalmProbe()
    directory = UpstreamDirectory(upstreams)
    catalogs = ModelCatalogQueries()
    # KaLM is the only routing embedder; the local-model upstream serves it (§2.4).
    auto_router = AutoRouter(KALM, scorer)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        started = time.monotonic()
        forbidden_roots = (data_root,) + tuple(Path(value) for name in ("SUPERCLAW_HOME", "SUPERCLAW_WORKSPACE")
                                               if (value := os.environ.get(name)))
        try:
            cipher = None if master_key_file is None else CredentialCipher.from_file(master_key_file, forbidden_roots)
        except ValueError as exc:
            # A fixed diagnostic from the key loader, no paths or file contents.
            _log.error("master_key.load_failed detail=%r", str(exc))
            raise RuntimeError("LRM master key initialization failed") from None
        # First, so an invalid deployment CA stops startup before opening the store.
        app.state.upstream_client = _open_upstream_client()
        app.state.store = _open_store(data_root, cipher)
        # Not required storage: an unusable ledger disables recording and never blocks startup (§2.7).
        app.state.usage_store = UsageStore(data_root)
        directory.reload(app.state.store)
        # An unreachable local upstream must not delay readiness; an auto request waits for the probe instead.
        kalm.start(app.state.upstream_client, timeouts, directory.current.local)
        service.bind(asyncio.get_running_loop())
        current = directory.current
        _log.info("lrm.ready local_configured=%s cloud_providers=%d usage_ledger=%s duration_ms=%d",
                  current.local is not None, len(current.cloud), app.state.usage_store.enabled,
                  (time.monotonic() - started) * 1000)
        try:
            yield
        finally:
            stopping = time.monotonic()
            # Cancelled requests settle and clean up before the stores close; a later write then fails or is
            # rejected instead of landing. An auto request awaiting the probe then reads it as failed.
            await kalm.close()
            await service.drain(STOP_DRAIN_TIMEOUT_S)
            await catalogs.close()
            await app.state.upstream_client.aclose()
            app.state.usage_store.close()
            app.state.store.close()
            _log.info("lrm.stopped duration_ms=%d", (time.monotonic() - stopping) * 1000)

    app = FastAPI(title="LLMRouter instance", lifespan=lifespan, dependencies=[Depends(_reject_query)],
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(ServiceMiddleware, service=service)
    app.state.service = service
    app.state.kalm = kalm

    @app.exception_handler(RouterError)
    async def user_error(_request: Request, exc: RouterError) -> JSONResponse:
        return _error(exc.code, str(exc), exc.status, exc.headers)

    @app.exception_handler(sqlite3.Error)
    async def storage_error(_request: Request, _exc: sqlite3.Error) -> JSONResponse:
        return _error("storage_unavailable", "The LRM store operation failed", 503)

    @app.get("/llm-router/v1/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    shapes = ModelShapes()
    register_dataplane_routes(app, directory, kalm, timeouts, auto_router, SessionStates(), shapes, local_slots, scorer)
    register_settings_routes(app, directory, timeouts, kalm, shapes)
    register_upstream_routes(app, directory, timeouts, kalm, catalogs)
    return app
