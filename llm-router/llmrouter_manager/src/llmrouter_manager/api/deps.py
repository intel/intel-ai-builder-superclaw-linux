# SPDX-License-Identifier: Apache-2.0
"""What every route reads from the application state, and the management path prefix."""
from __future__ import annotations

from typing import cast

import httpx
from fastapi import Request

from ..routing.kalm import KalmProbe
from ..storage.store import InstanceStore
from ..storage.usage_store import UsageStore
from ..upstreams.connection import UpstreamTimeouts
from ..upstreams.registry import Upstream

P = "/llm-router/v1"


def store(request: Request) -> InstanceStore:
    return cast(InstanceStore, request.app.state.store)


def usage_store(request: Request) -> UsageStore:
    return cast(UsageStore, request.app.state.usage_store)


def client(request: Request) -> httpx.AsyncClient:
    return cast(httpx.AsyncClient, request.app.state.upstream_client)


async def reprobe_kalm(request: Request, kalm: KalmProbe, timeouts: UpstreamTimeouts, local: Upstream | None) -> None:
    """Probe the local upstream for KaLM again; the probe in flight cannot overwrite the result."""
    await kalm.reprobe(client(request), timeouts, local)
