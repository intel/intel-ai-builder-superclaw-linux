# SPDX-License-Identifier: Apache-2.0
"""Combine deployment upstreams with upstreams and keys stored through the API.

Deployment cloud providers are read-only. An API-configured local upstream overrides the deployment default.
"""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Any, Literal, Mapping, cast

import httpx
from contracts.lrm_instance_cloud_catalog_view import LrmInstanceCloudCatalogView
from contracts.lrm_instance_cloud_providers_view import LrmInstanceCloudProvidersView
from contracts.lrm_instance_local_view import LrmInstanceLocalView
from contracts.lrm_instance_upstream_models import LrmInstanceUpstreamModels

from ..config.deployment import EMPTY_DEPLOYMENT, DefaultChatModel, DeploymentConfig, UpstreamConfig, UpstreamType
from ..config.provider_catalog import BY_ID as CATALOG_BY_ID
from ..config.provider_catalog import CATALOG
from ..errors import RouterError
from ..routing.kalm import KALM
from ..routing.resolve import LOCAL_UPSTREAM_ID, OUTPUT_RESERVE, SAFETY, ModelRef, Window
from ..serving.log import LOGGER
from ..storage.credentials import CredentialBinding, StoredCredential, unavailable
from ..storage.store import OWNER, InstanceStore, StoredUpstream, address_digest
from .bedrock import bedrock_region
from .connection import UpstreamConnection, UpstreamTimeouts
from .wire import Wire, wire_for

Manager = Literal["deployment", "user"]

_log = logging.getLogger(LOGGER)


@dataclass(frozen=True)
class Upstream:
    config: UpstreamConfig
    # Read from the deployment's environment variable at startup (a phase 2 placeholder seam).
    deployment_key: str | None = field(default=None, repr=False)
    managed_by: Manager = "deployment"
    # Written through the API; used only when the deployment provides no key.
    stored_key: str | None = field(default=None, repr=False)
    credential_unavailable: bool = False

    @property
    def upstream_id(self) -> str:
        return self.config.upstream_id

    @property
    def key_managed_by_deployment(self) -> bool:
        return self.config.api_key_env is not None

    def key_status(self) -> str:
        if self.key_managed_by_deployment:
            return "managed_by_deployment"
        if self.credential_unavailable:
            return "unavailable"
        return "not_configured" if self.stored_key is None else "configured"

    def connection(self) -> UpstreamConnection:
        if self.credential_unavailable and not self.key_managed_by_deployment:
            raise unavailable()
        key = self.deployment_key if self.key_managed_by_deployment else self.stored_key
        if self.config.type == "bedrock_converse":
            bedrock_region(self.config.base_url)  # ValueError, as for an invalid address
        return UpstreamConnection(self.upstream_id, self.config.base_url, key)

    @property
    def wire(self) -> Wire:
        return wire_for(self.config.type)

    def _is_kalm(self, model_id: str) -> bool:
        return self.upstream_id == LOCAL_UPSTREAM_ID and model_id == KALM.model_id

    def window(self, model_id: str) -> Window | None:
        """Per-model declaration first, then the upstream default for chat models it does not list (§2.5)."""
        if self._is_kalm(model_id):
            return None
        declared = self.config.models.get(model_id)
        if declared is not None:
            if declared.kind != "chat":
                return None
            context, tokenizer = declared.context, declared.tokenizer
        elif self.config.default_chat_model is not None:
            context, tokenizer = self.config.default_chat_model.context, self.config.default_chat_model.tokenizer
        else:
            return None
        usable = context - OUTPUT_RESERVE - SAFETY
        return None if usable <= 0 else Window(self.upstream_id, model_id, tokenizer, context, usable, self.managed_by)

    def catalog_entry(self, model_id: str) -> dict[str, object]:
        if self._is_kalm(model_id):
            return {"model_id": model_id, "kind": "embedding", "context": None, "selectable": False}
        declared = self.config.models.get(model_id)
        default = self.config.default_chat_model
        context = declared.context if declared is not None else default.context if default is not None else None
        return {
            "model_id": model_id,
            "kind": None if declared is None else declared.kind,
            "context": context,
            "selectable": self.window(model_id) is not None,
        }


class UpstreamRegistry:
    def __init__(self, local: Upstream | None, cloud: tuple[Upstream, ...],
                 default_local: Upstream | None = None) -> None:
        self.local = local
        self.cloud = cloud
        # The deployment's local-model upstream; an API-defined local overrides it while it exists (§2.2).
        self.default_local = default_local
        self._by_id = {u.upstream_id: u for u in ((local,) if local else ()) + cloud}

    @classmethod
    def from_config(cls, config: DeploymentConfig, env: Mapping[str, str]) -> UpstreamRegistry:
        """Raise ValueError naming the upstream; the message carries neither a key nor the configured variable name."""
        def build(upstream: UpstreamConfig) -> Upstream:
            key = None
            if upstream.api_key_env is not None:
                key = env.get(upstream.api_key_env) or None
                if key is None:
                    # The name is not echoed: a key pasted into api_key_env by mistake would otherwise reach stderr.
                    raise ValueError(f"upstream {upstream.upstream_id}: the environment variable named by "
                                     "api_key_env is not set or empty")
            built = Upstream(upstream, key)
            try:
                built.connection()
            except ValueError:
                raise ValueError(f"upstream {upstream.upstream_id}: invalid base_url or key") from None
            return built

        local = None if config.local is None else build(config.local)
        return cls(local, tuple(build(c) for c in config.cloud_providers), local)

    def with_stored(self, stored: list[StoredUpstream], keys: Mapping[str, StoredCredential]) -> UpstreamRegistry:
        """This (deployment) registry with the API-defined upstreams appended and the stored keys applied to every
        upstream whose key the deployment does not provide and whose authenticated binding matches. A record for an
        API-defined upstream never supplies a deployment-defined upstream, even at the same address. An API-defined
        local overrides the deployment's local; an API-defined cloud provider is shadowed by a deployment one."""

        def keyed(upstream: Upstream) -> Upstream:
            if upstream.key_managed_by_deployment:
                return upstream
            record = keys.get(upstream.upstream_id)
            binding = CredentialBinding(OWNER, upstream.upstream_id, upstream.managed_by, upstream.config.type,
                                        address_digest(upstream.config.base_url))
            if record is None or record.binding != binding:
                return upstream
            return replace(upstream, stored_key=record.api_key, credential_unavailable=record.api_key is None)

        default_local = local = None if self.local is None else keyed(self.local)
        cloud = [keyed(u) for u in self.cloud]
        for s in stored:
            if s.upstream_id != LOCAL_UPSTREAM_ID and s.upstream_id in self._by_id:
                # The deployment gained this ID after it was added through the API; the deployment wins.
                _log.warning("upstream.shadowed upstream_id=%s by=deployment", s.upstream_id)
                continue
            upstream = keyed(Upstream(user_upstream_config(s), managed_by="user"))
            if s.upstream_id == LOCAL_UPSTREAM_ID:
                local = upstream
            else:
                cloud.append(upstream)
        return UpstreamRegistry(local, tuple(cloud), default_local)

    def get(self, upstream_id: str) -> Upstream | None:
        return self._by_id.get(upstream_id)

    def require_local(self) -> Upstream:
        if self.local is None:
            raise RouterError("upstream_not_found", "No local-model upstream is configured", 404)
        return self.local

    def require_cloud(self, provider_id: str) -> Upstream:
        """A cloud provider path never reaches the local-model upstream (§2.2)."""
        upstream = None if provider_id == LOCAL_UPSTREAM_ID else self.get(provider_id)
        if upstream is None:
            raise RouterError("upstream_not_found", "No such cloud provider", 404)
        return upstream

    # resolve.Upstreams
    def has(self, upstream_id: str) -> bool:
        return upstream_id in self._by_id

    def window(self, ref: ModelRef) -> Window | None:
        upstream = self.get(ref.upstream_id)
        return None if upstream is None else upstream.window(ref.model_id)

    def local_view(self, kalm_available: bool) -> LrmInstanceLocalView:
        local = self.require_local()
        default = self.default_local
        window = local.config.default_chat_model
        return LrmInstanceLocalView.model_validate({
            "managed_by": local.managed_by,
            "base_url": local.config.base_url, "key_status": local.key_status(),
            "default_context": None if window is None else window.context,
            "routing_embedding_status": "available" if kalm_available else "unavailable",
            "default": None if default is None else
            {"base_url": default.config.base_url, "key_status": default.key_status()},
        })

    def cloud_view(self) -> LrmInstanceCloudProvidersView:
        return LrmInstanceCloudProvidersView.model_validate(
            {"providers": [provider_view(u) for u in self.cloud]})

    def catalog_view(self) -> LrmInstanceCloudCatalogView:
        return LrmInstanceCloudCatalogView.model_validate({"entries": [
            {"catalog_id": e.catalog_id, "display_name": e.display_name, "type": e.type, "base_url": e.base_url,
             "configured": self.has(e.catalog_id)} for e in CATALOG]})


def provider_view(upstream: Upstream) -> dict[str, Any]:
    window = upstream.config.default_chat_model
    return {"provider_id": upstream.upstream_id, "type": upstream.config.type, "managed_by": upstream.managed_by,
            "display_name": upstream.config.display_name, "base_url": upstream.config.base_url,
            "key_status": upstream.key_status(),
            "default_context": None if window is None else window.context,
            "catalog_id": upstream.upstream_id if upstream.upstream_id in CATALOG_BY_ID else None}


def user_upstream_config(stored: StoredUpstream) -> UpstreamConfig:
    """API-defined upstreams declare no models; every chat model they serve takes the stored default window."""
    return UpstreamConfig(stored.upstream_id, cast(UpstreamType, stored.type), stored.base_url,
                          stored.display_name, None, MappingProxyType({}),
                          DefaultChatModel(stored.default_context, stored.default_tokenizer))


EMPTY_REGISTRY = UpstreamRegistry.from_config(EMPTY_DEPLOYMENT, {})


class UpstreamDirectory:
    """The registry in effect. Each change replaces it whole, so a request keeps the snapshot it started with and a
    changed upstream or key applies from the next upstream call (§2.2)."""

    def __init__(self, deployment: UpstreamRegistry) -> None:
        self.deployment = deployment
        self.current = deployment

    def reload(self, store: InstanceStore) -> UpstreamRegistry:
        stored, keys = store.upstreams()
        self.current = self.deployment.with_stored(stored, keys)
        return self.current


class ModelCatalogQueries:
    """Share only in-flight reads; registry identity isolates changes to addresses and credentials."""

    def __init__(self) -> None:
        self._pending: dict[tuple[UpstreamRegistry, str], asyncio.Task[LrmInstanceUpstreamModels]] = {}

    async def get(self, client: httpx.AsyncClient, timeouts: UpstreamTimeouts,
                  registry: UpstreamRegistry, upstream: Upstream) -> LrmInstanceUpstreamModels:
        key = (registry, upstream.upstream_id)
        task = self._pending.get(key)
        if task is None or task.done():
            task = asyncio.create_task(upstream_models(client, timeouts, upstream))
            self._pending[key] = task

            def finished(done: asyncio.Task[LrmInstanceUpstreamModels]) -> None:
                if self._pending.get(key) is done:
                    del self._pending[key]
                if not done.cancelled():
                    # All HTTP waiters may have disconnected before the lookup failed.
                    done.exception()

            task.add_done_callback(finished)
        return await asyncio.shield(task)

    async def close(self) -> None:
        tasks = tuple(self._pending.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def upstream_models(client: httpx.AsyncClient, timeouts: UpstreamTimeouts,
                          upstream: Upstream) -> LrmInstanceUpstreamModels:
    """The live model list of the upstream's protocol; upstream failures raise the §4.5 errors."""
    ids = await upstream.wire.list_models(client, upstream.connection(), timeouts)
    return LrmInstanceUpstreamModels.model_validate({
        "models": [upstream.catalog_entry(model_id) for model_id in ids],
    })
