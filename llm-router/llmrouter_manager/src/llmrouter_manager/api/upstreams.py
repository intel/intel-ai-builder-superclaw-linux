# SPDX-License-Identifier: Apache-2.0
"""Upstream routes: the local-model upstream, cloud providers, the provider catalog, live model lists and keys.

Cloud providers the deployment defines stay read-only (409). Under other IDs, the API can add a catalog provider at
its catalog address or a custom provider at the address in the request. The deployment's local upstream is a default: the API
may override it, and deleting the override restores the default; an override never uses the default's key. Every write
that sets an address or a key first calls ``GET {base_url}/models`` with the candidate values and changes nothing if
that fails.
Changes apply from the next upstream call; a request keeps the snapshot it started with (§2.2).
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import replace
from enum import Enum
from typing import TypeVar

from contracts.lrm_instance_cloud_provider_update import (
    LrmInstanceCatalogProviderUpdate,
    LrmInstanceCloudProviderUpdate,
)
from contracts.lrm_instance_cloud_provider_view import LrmInstanceCloudProviderView
from contracts.lrm_instance_credential_update import LrmInstanceCredentialUpdate
from contracts.lrm_instance_local_update import LrmInstanceLocalUpdate
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, RootModel, ValidationError
from starlette.concurrency import run_in_threadpool

from ..config.deployment import CLOUD_DEFAULT_CHAT_MODEL, LOCAL_DEFAULT_CHAT_MODEL
from ..config.provider_catalog import BY_ID as CATALOG_BY_ID
from ..errors import RouterError
from ..routing.kalm import KalmProbe
from ..routing.resolve import LOCAL_UPSTREAM_ID
from ..serving.log import LOGGER
from ..storage.store import StoredUpstream
from ..upstreams.bedrock import bedrock_region
from ..upstreams.connection import UpstreamTimeouts
from ..upstreams.registry import ModelCatalogQueries, Upstream, UpstreamDirectory, provider_view, user_upstream_config
from .deps import P, client, reprobe_kalm, store

_PROVIDER_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_M = TypeVar("_M", bound=BaseModel)

_log = logging.getLogger(LOGGER)


def _decode(raw: bytes) -> object:
    try:
        return json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise RouterError("invalid_request", "The request body does not match the contract", 422) from None


def _parse(body: object, model: type[_M]) -> _M:
    try:
        # JSON mode: strict validation accepts an enum field's value only from JSON input.
        parsed = model.model_validate_json(json.dumps(body), strict=True)
    except ValidationError:
        raise RouterError("invalid_request", "The request body does not match the contract", 422) from None
    # The generated models admit an explicit null for optional fields; the contract does not. A union contract
    # parses into a root model wrapping the matched shape.
    fields = parsed.root if isinstance(parsed, RootModel) else parsed
    if any(getattr(fields, name) is None for name in fields.model_fields_set):
        raise RouterError("invalid_request", "The request body does not match the contract", 422)
    return parsed


def _parse_upstream(body: object, model: type[_M]) -> _M:
    # JSON Schema integers include 65536.0 and 6.5536e4. Normalize this numeric field only;
    # strict validation still rejects strings, booleans, fractions and out-of-range values.
    if isinstance(body, dict):
        context = body.get("default_context")
        if isinstance(context, float) and context.is_integer():
            body["default_context"] = int(context)
    return _parse(body, model)


def _custom_type(declared: Enum | None, base_url: str, existing: Upstream | None) -> str:
    """The declared type, else what the address says: a Bedrock runtime address is Converse, any other address is
    OpenAI-style with its protocol detected per model (protocols.py). An update that names no type keeps the
    provider's type while the address stays of the same kind, so a type set through the API survives an edit."""
    if declared is not None:
        return str(declared.value)
    try:
        bedrock_region(base_url)
        inferred = "bedrock_converse"
    except ValueError:
        inferred = "openai_compatible"
    current = None if existing is None or existing.managed_by != "user" else existing.config.type
    if current is not None and (current == "bedrock_converse") == (inferred == "bedrock_converse"):
        return current
    return inferred


def _managed_by_deployment() -> RouterError:
    return RouterError("upstream_managed_by_deployment", "The deployment defines this upstream", 409)


def _not_found() -> RouterError:
    return RouterError("upstream_not_found", "No such upstream", 404)


def _stored(upstream_id: str, type_: str, base_url: str, display_name: str | None,
            default_context: int | None) -> StoredUpstream:
    """Without a declared default window, every chat model takes the development default (§2.5)."""
    fallback = LOCAL_DEFAULT_CHAT_MODEL if upstream_id == LOCAL_UPSTREAM_ID else CLOUD_DEFAULT_CHAT_MODEL
    context = fallback.context if default_context is None else default_context
    return StoredUpstream(upstream_id, type_, base_url, display_name, context, "unknown")


def register_upstream_routes(app: FastAPI, directory: UpstreamDirectory, timeouts: UpstreamTimeouts,
                             kalm: KalmProbe, catalogs: ModelCatalogQueries) -> None:
    # Upstream writes commit in arrival order, each probing against the state the previous one left.
    lock = asyncio.Lock()

    async def probe(request: Request, candidate: Upstream) -> None:
        try:
            connection = candidate.connection()
        except ValueError:
            raise RouterError("invalid_request", "The base URL is not a valid upstream address", 422) from None
        try:
            await asyncio.wait_for(candidate.wire.list_models(client(request), connection, timeouts),
                                   timeouts.model_probe)
            return
        except TimeoutError:
            reason = "upstream_timeout"
        except RouterError as exc:
            reason = exc.code
        _log.warning("upstream.probe_failed upstream_id=%s reason=%s", candidate.upstream_id, reason)
        raise RouterError("upstream_probe_failed",
                        "The upstream did not list its models with the given address and key; nothing changed", 424)

    async def put_upstream(request: Request, stored: StoredUpstream, api_key: str | None) -> bool:
        found = directory.current.get(stored.upstream_id)
        # Only an API-defined upstream is updated in place; overriding the deployment's local starts afresh.
        existing = found if found is not None and found.managed_by == "user" else None
        if api_key is not None:
            store(request).require_credential_writer()
        elif existing is not None and existing.credential_unavailable:
            # An unreadable credential must be replaced or explicitly cleared, never treated as anonymous.
            existing.connection()
        kept = existing.stored_key if existing is not None else None
        if api_key is None and kept is not None and existing is not None \
                and existing.config.base_url != stored.base_url:
            # A stored key is never sent to an address it was not written for, not even by the probe.
            raise RouterError("api_key_required",
                            "Changing the address of an upstream with a stored key requires a new api_key, or "
                            "clearing the key first", 409)
        candidate = Upstream(user_upstream_config(stored), managed_by="user",
                             stored_key=api_key if api_key is not None else kept)
        await probe(request, candidate)
        # The credential is bound to the upstream type: a kept key is written again under the new one.
        rebind = api_key is None and kept is not None and existing is not None \
            and existing.config.type != stored.type
        written = kept if rebind else api_key
        if rebind:
            store(request).require_credential_writer()
        added = await run_in_threadpool(store(request).put_upstream, stored, written)
        await run_in_threadpool(directory.reload, store(request))
        _log.info("upstream.saved upstream_id=%s added=%s key_written=%s", stored.upstream_id, added,
                  api_key is not None)
        return added

    @app.get(f"{P}/local")
    def get_local() -> JSONResponse:
        return JSONResponse(directory.current.local_view(kalm.available).model_dump(mode="json"))

    @app.get(f"{P}/local/models")
    async def get_local_models(request: Request) -> JSONResponse:
        registry = directory.current
        view = await catalogs.get(client(request), timeouts, registry, registry.require_local())
        return JSONResponse(view.model_dump(mode="json"))

    @app.get(f"{P}/cloud/providers")
    def get_cloud_providers() -> JSONResponse:
        return JSONResponse(directory.current.cloud_view().model_dump(mode="json"))

    @app.get(f"{P}/cloud/catalog")
    def get_cloud_catalog() -> JSONResponse:
        return JSONResponse(directory.current.catalog_view().model_dump(mode="json"))

    @app.get(f"{P}/cloud/providers/{{provider_id}}/models")
    async def get_cloud_models(request: Request, provider_id: str) -> JSONResponse:
        registry = directory.current
        view = await catalogs.get(client(request), timeouts, registry, registry.require_cloud(provider_id))
        return JSONResponse(view.model_dump(mode="json"))

    @app.put(f"{P}/local")
    async def put_local(request: Request) -> JSONResponse:
        update = _parse_upstream(_decode(await request.body()), LrmInstanceLocalUpdate)
        async with lock:
            stored = _stored(LOCAL_UPSTREAM_ID, "openai_compatible", update.base_url, None, update.default_context)
            added = await put_upstream(request, stored, update.api_key)
            # A new local address is the moment KaLM is probed again (§2.4).
            await reprobe_kalm(request, kalm, timeouts, directory.current.local)
            view = directory.current.local_view(kalm.available)
        return JSONResponse(view.model_dump(mode="json"), status_code=201 if added else 200)

    @app.delete(f"{P}/local")
    async def delete_local(request: Request) -> Response:
        async with lock:
            if not await run_in_threadpool(store(request).delete_upstream, LOCAL_UPSTREAM_ID):
                raise _not_found()
            await run_in_threadpool(directory.reload, store(request))
            _log.info("upstream.deleted upstream_id=%s", LOCAL_UPSTREAM_ID)
            # The deployment default, if any, is the local again.
            await reprobe_kalm(request, kalm, timeouts, directory.current.local)
        return Response(status_code=204)

    @app.put(f"{P}/cloud/providers/{{provider_id}}")
    async def put_cloud_provider(request: Request, provider_id: str) -> JSONResponse:
        if provider_id == LOCAL_UPSTREAM_ID or not _PROVIDER_ID.fullmatch(provider_id):
            raise RouterError("invalid_request", "provider_id must match ^[a-z0-9][a-z0-9_-]{0,63}$ and not be local",
                            422)
        if directory.deployment.get(provider_id) is not None:
            raise _managed_by_deployment()
        body = _decode(await request.body())
        entry = CATALOG_BY_ID.get(provider_id)
        if entry is not None and isinstance(body, dict) and ("type" in body or "base_url" in body):
            raise RouterError("catalog_provider_reserved",
                            "This provider_id takes its type and address from the catalog", 409)
        update = _parse_upstream(body, LrmInstanceCloudProviderUpdate).root
        if entry is not None:
            stored = _stored(provider_id, entry.type, entry.base_url, update.display_name or entry.display_name,
                             update.default_context)
        else:
            if isinstance(update, LrmInstanceCatalogProviderUpdate):
                raise RouterError("invalid_request", "A custom provider requires type and base_url", 422)
            stored = _stored(provider_id, _custom_type(update.type, update.base_url,
                                                       directory.current.get(provider_id)), update.base_url,
                             update.display_name,
                             update.default_context)
        async with lock:
            added = await put_upstream(request, stored, update.api_key)
            upstream = directory.current.get(provider_id)
            assert upstream is not None  # just stored, and the deployment does not shadow it
        view = LrmInstanceCloudProviderView.model_validate(provider_view(upstream))
        return JSONResponse(view.model_dump(mode="json"), status_code=201 if added else 200)

    @app.delete(f"{P}/cloud/providers/{{provider_id}}")
    async def delete_cloud_provider(request: Request, provider_id: str) -> Response:
        if provider_id == LOCAL_UPSTREAM_ID:
            raise _not_found()
        if directory.deployment.get(provider_id) is not None:
            raise _managed_by_deployment()
        async with lock:
            if not await run_in_threadpool(store(request).delete_upstream, provider_id):
                raise _not_found()
            await run_in_threadpool(directory.reload, store(request))
            _log.info("upstream.deleted upstream_id=%s", provider_id)
        return Response(status_code=204)

    def key_target(upstream_id: str) -> Upstream:
        upstream = directory.current.get(upstream_id)
        if upstream is None:
            raise _not_found()
        if upstream.key_managed_by_deployment:
            raise RouterError("key_managed_by_deployment", "The deployment provides this upstream's key", 409)
        return upstream

    @app.put(f"{P}/credentials/{{upstream_id}}")
    async def put_credential(request: Request, upstream_id: str) -> Response:
        update = _parse(_decode(await request.body()), LrmInstanceCredentialUpdate)
        async with lock:
            target = key_target(upstream_id)
            store(request).require_credential_writer()
            await probe(request, replace(target, stored_key=update.api_key, credential_unavailable=False))
            await run_in_threadpool(store(request).put_key, upstream_id, target.config.base_url, update.api_key,
                                    target.managed_by, target.config.type)
            await run_in_threadpool(directory.reload, store(request))
            _log.info("credential.saved upstream_id=%s", upstream_id)
            if upstream_id == LOCAL_UPSTREAM_ID:
                await reprobe_kalm(request, kalm, timeouts, directory.current.local)
        return Response(status_code=204)

    @app.delete(f"{P}/credentials/{{upstream_id}}")
    async def delete_credential(request: Request, upstream_id: str) -> Response:
        async with lock:
            key_target(upstream_id)
            await run_in_threadpool(store(request).delete_key, upstream_id)
            await run_in_threadpool(directory.reload, store(request))
            _log.info("credential.deleted upstream_id=%s", upstream_id)
            if upstream_id == LOCAL_UPSTREAM_ID:
                await reprobe_kalm(request, kalm, timeouts, directory.current.local)
        return Response(status_code=204)
