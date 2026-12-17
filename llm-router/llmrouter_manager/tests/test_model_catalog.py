# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.responses import Response
from fastapi.routing import APIRoute

from llmrouter_manager.app import build_instance_app

from .support import CLOUD_URL, FAST, LOCAL_URL, P, registry

pytestmark = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux store behavior")


@pytest.mark.parametrize("path,url", [("local/models", LOCAL_URL), ("cloud/providers/minimax/models", CLOUD_URL)])
@pytest.mark.parametrize("status", [200, 403])
async def test_overlapping_catalog_requests_share_only_inflight_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, path: str, url: str, status: int,
) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def upstream(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        if str(request.url) != f"{url}/models":
            return httpx.Response(404)
        calls += 1
        call = calls
        entered.set()
        await release.wait()
        if call == 1:
            return httpx.Response(status, json={"data": [{"id": "first"}]})
        return httpx.Response(200, json={"data": [{"id": "next"}]})

    monkeypatch.setattr("llmrouter_manager.app._open_upstream_client",
                        lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream)))
    app = build_instance_app(tmp_path, registry(), FAST)
    name = "get_local_models" if path.startswith("local/") else "get_cloud_models"
    route = next(r for r in app.routes if isinstance(r, APIRoute) and r.name == name)
    handler = route.dependant.call
    assert handler is not None
    second_entered = asyncio.Event()
    requests = 0

    async def observe_handler(**kwargs: Any) -> Response:
        nonlocal requests
        requests += 1
        if requests == 2:
            second_entered.set()
        return await handler(**kwargs)

    monkeypatch.setattr(route.dependant, "call", observe_handler)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://lrm.test",
    ) as client:
        first = asyncio.create_task(client.get(f"{P}/{path}"))
        await asyncio.wait_for(entered.wait(), 2)
        second = asyncio.create_task(client.get(f"{P}/{path}"))
        try:
            await asyncio.wait_for(second_entered.wait(), 2)
        finally:
            release.set()
            one, two = await asyncio.gather(first, second)
        assert calls == 1
        assert one.status_code == two.status_code == (200 if status == 200 else 502)
        assert one.json() == two.json()
        if status == 403:
            assert one.json()["error"]["code"] == "upstream_auth"
        else:
            assert one.json()["models"][0]["model_id"] == "first"
        fresh = await client.get(f"{P}/{path}")
        assert fresh.status_code == 200
        assert fresh.json()["models"][0]["model_id"] == "next"
        assert calls == 2


async def test_catalog_waiter_cancellation_and_configuration_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, release = asyncio.Event(), asyncio.Event()
    old_calls = 0
    new_url = "http://new-local.test/v1"

    async def upstream(request: httpx.Request) -> httpx.Response:
        nonlocal old_calls
        if str(request.url) == f"{LOCAL_URL}/models":
            old_calls += 1
            entered.set()
            await release.wait()
            model_id = "old-local"
        elif str(request.url) == f"{new_url}/models":
            model_id = "new-local"
        elif str(request.url) == f"{CLOUD_URL}/models":
            model_id = "cloud"
        else:
            return httpx.Response(404)
        return httpx.Response(200, json={"data": [{"id": model_id}]})

    monkeypatch.setattr("llmrouter_manager.app._open_upstream_client",
                        lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream)))
    app = build_instance_app(tmp_path, registry(), FAST)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://lrm.test",
    ) as client:
        path = f"{P}/local/models"
        first = asyncio.create_task(client.get(path))
        await asyncio.wait_for(entered.wait(), 2)
        second = asyncio.create_task(client.get(path))
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        try:
            cloud = await asyncio.wait_for(client.get(f"{P}/cloud/providers/minimax/models"), 2)
            assert cloud.json()["models"][0]["model_id"] == "cloud"
            update = await client.put(f"{P}/local", json={"base_url": new_url})
            assert update.status_code in (200, 201), update.text
            fresh = await asyncio.wait_for(client.get(path), 2)
            assert fresh.json()["models"][0]["model_id"] == "new-local"
            assert not second.done()
        finally:
            release.set()
            old = await second
        assert old.json()["models"][0]["model_id"] == "old-local"
        assert old_calls == 1


async def test_shutdown_cancels_catalog_work_after_the_http_waiter_leaves(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, cancelled = asyncio.Event(), asyncio.Event()

    async def upstream(request: httpx.Request) -> httpx.Response:
        if str(request.url) != f"{CLOUD_URL}/models":
            return httpx.Response(404)
        entered.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()
        raise AssertionError("The blocked lookup must be cancelled")

    monkeypatch.setattr("llmrouter_manager.app._open_upstream_client",
                        lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream)))
    app = build_instance_app(tmp_path, registry(), FAST)
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://lrm.test",
    ) as client:
        request = asyncio.create_task(client.get(f"{P}/cloud/providers/minimax/models"))
        await asyncio.wait_for(entered.wait(), 2)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        assert not cancelled.is_set()
    assert cancelled.is_set()
