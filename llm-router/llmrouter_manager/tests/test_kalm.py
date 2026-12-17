# SPDX-License-Identifier: Apache-2.0
"""The KaLM probe in flight as an auto request sees it (§2.4): L0, with a scripted probe."""
from __future__ import annotations

import asyncio
from typing import Any, cast

import httpx
import pytest

from llmrouter_manager.routing import kalm as kalm_module
from llmrouter_manager.routing.kalm import KalmProbe
from llmrouter_manager.upstreams.connection import UpstreamTimeouts
from llmrouter_manager.upstreams.registry import Upstream


class ScriptedProbe(KalmProbe):
    """Each probe waits for its own release and then records the outcome it was given."""

    def __init__(self) -> None:
        super().__init__()
        self.releases: list[asyncio.Future[bool]] = []

    async def probe(self, client: httpx.AsyncClient, timeouts: UpstreamTimeouts, local: Upstream | None) -> bool:
        release: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        self.releases.append(release)
        self.available = await release
        return self.available


_CLIENT = cast(httpx.AsyncClient, None)
_TIMEOUTS = UpstreamTimeouts()


async def _started(kalm: ScriptedProbe, count: int) -> None:
    while len(kalm.releases) < count:
        await asyncio.sleep(0)


async def test_settled_waits_for_the_probe_in_flight() -> None:
    kalm = ScriptedProbe()
    kalm.start(_CLIENT, _TIMEOUTS, None)
    waiter = asyncio.create_task(kalm.settled())
    await _started(kalm, 1)
    assert kalm.probing and not waiter.done()
    kalm.releases[0].set_result(True)
    assert await waiter is True and not kalm.probing


async def test_a_replaced_probe_is_followed_to_its_successor() -> None:
    kalm = ScriptedProbe()
    kalm.start(_CLIENT, _TIMEOUTS, None)
    waiter = asyncio.create_task(kalm.settled())
    await _started(kalm, 1)
    reprobe = asyncio.create_task(kalm.reprobe(_CLIENT, _TIMEOUTS, None))
    await _started(kalm, 2)
    assert not waiter.done()  # the startup probe's cancellation is not this request's
    kalm.releases[1].set_result(False)
    assert await waiter is False and await reprobe is False


async def test_a_cancelled_caller_leaves_the_probe_running() -> None:
    kalm = ScriptedProbe()
    kalm.start(_CLIENT, _TIMEOUTS, None)
    waiter = asyncio.create_task(kalm.settled())
    await _started(kalm, 1)
    waiter.cancel()
    await asyncio.gather(waiter, return_exceptions=True)
    assert waiter.cancelled() and kalm.probing
    kalm.releases[0].set_result(True)
    assert await kalm.settled() is True


async def test_close_settles_a_waiting_request_as_unavailable() -> None:
    kalm = ScriptedProbe()
    kalm.start(_CLIENT, _TIMEOUTS, None)
    waiter = asyncio.create_task(kalm.settled())
    await _started(kalm, 1)
    await kalm.close()
    assert await waiter is False and not kalm.probing


async def test_close_forgets_an_earlier_pass() -> None:
    kalm = ScriptedProbe()
    kalm.start(_CLIENT, _TIMEOUTS, None)
    await _started(kalm, 1)
    kalm.releases[0].set_result(True)
    assert await kalm.settled() is True
    await kalm.close()
    assert kalm.available is False


async def test_an_unexpected_probe_error_is_a_failed_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    async def broken(*_args: Any) -> None:
        raise RuntimeError("not a RouterError")

    monkeypatch.setattr(kalm_module, "embed_query", broken)
    local = cast(Upstream, type("Local", (), {"connection": lambda self: None})())
    kalm = KalmProbe()
    kalm.available = True
    assert await kalm.reprobe(_CLIENT, _TIMEOUTS, local) is False and kalm.available is False
