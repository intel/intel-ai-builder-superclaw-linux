# SPDX-License-Identifier: Apache-2.0
"""The routing embedding model (KaLM): built in, served by the local-model upstream (§2.4).

The model is fixed rather than configured because the PCA / latent-factor artefacts were trained on its vectors.
The probe runs at startup and when a local model is set; the result lives in memory only. It does not affect
whether auto is configured: an auto request waits for the probe in flight and is refused if the probe failed.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import TYPE_CHECKING

import httpx

from ..config.declared_model import DeclaredModel
from ..errors import RouterError
from ..serving.log import LOGGER
from ..upstreams.connection import UpstreamTimeouts
from .embedding import embed_query

if TYPE_CHECKING:
    from ..upstreams.registry import Upstream

# context is the character cap on routing input (embedding.truncate_for). It stays at the development catalogs' 512
# rather than the model's 8192-token limit: no truncate flag is sent, and llama-server rejects embedding inputs
# longer than its physical batch (512 tokens by default).
KALM = DeclaredModel("KaLM-embedding-v2.5", "embedding", 512,
                     "KaLM-Embedding/KaLM-embedding-multilingual-mini-instruct-v2.5", 896)

_log = logging.getLogger(LOGGER)

# 424 like the other configuration errors: the deployment, not a retry, fixes it. The message must not match the
# transient-failure patterns OpenCode retries on (for example "503" or "service unavailable").
AUTO_ROUTE_UNAVAILABLE_STATUS = 424
_REASON_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")


def auto_route_unavailable(reason: str) -> RouterError:
    return RouterError("auto_route_unavailable", f"Auto routing is unavailable: {reason}", AUTO_ROUTE_UNAVAILABLE_STATUS)


def auto_route_reason(exc: RouterError) -> str:
    """The reason code ending an auto routing error's message (``Auto routing failed: <code>``). The shared modules
    raising these errors carry no structured reason, so anything but a bare code is logged as ``unrecognized``:
    message text that might hold upstream content never reaches the log."""
    tail = str(exc).rsplit(": ", 1)[-1]
    return tail if _REASON_CODE.fullmatch(tail) else "unrecognized"


class KalmProbe:
    """Whether the local-model upstream last answered a KaLM embedding with a usable vector.

    The probe in flight runs as a task, so an auto request waits for its outcome instead of reading the value from
    before it, and a request that is cancelled does not cancel the probe."""

    def __init__(self) -> None:
        self.available = False
        self._task: asyncio.Task[bool] | None = None

    @property
    def probing(self) -> bool:
        return self._task is not None and not self._task.done()

    def start(self, client: httpx.AsyncClient, timeouts: UpstreamTimeouts, local: Upstream | None) -> None:
        """Probe in the background, replacing the probe in flight so that its result cannot overwrite this one."""
        if self._task is not None:
            self._task.cancel()
        self._task = asyncio.create_task(self.probe(client, timeouts, local))

    async def reprobe(self, client: httpx.AsyncClient, timeouts: UpstreamTimeouts, local: Upstream | None) -> bool:
        self.start(client, timeouts, local)
        return await self.settled()

    async def settled(self) -> bool:
        """The outcome once no probe is in flight. A probe replaced while awaited is followed to its successor."""
        while (task := self._task) is not None and not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                if not task.cancelled():
                    raise  # the caller was cancelled, not the probe
        return self.available

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
        self.available = False  # a cancelled probe proves nothing; a request waiting at shutdown reads a failure

    async def probe(self, client: httpx.AsyncClient, timeouts: UpstreamTimeouts, local: Upstream | None) -> bool:
        """One real embedding of a short text, validated like a routing query (count, index, 896 dimensions)."""
        if local is None:
            _log.info("kalm.probe_skipped reason=local_not_configured")
            self.available = False
            return False
        started = time.monotonic()
        try:
            await asyncio.wait_for(embed_query(client, local.connection(), timeouts, KALM, "."), timeouts.model_probe)
        except Exception as exc:  # noqa: BLE001 - an unexpected error is a failed probe, not a failed request
            # An embedding failure is logged by its reason code, any other RouterError by code, anything else by type.
            if isinstance(exc, RouterError):
                reason = auto_route_reason(exc) if exc.code == "auto_route_failed" else exc.code
            else:
                reason = "timeout" if isinstance(exc, TimeoutError) else type(exc).__name__
            _log.warning("kalm.probe_failed reason=%s auto_available=false duration_ms=%d", reason,
                         (time.monotonic() - started) * 1000)
            self.available = False
            return False
        _log.info("kalm.probe_succeeded duration_ms=%d", (time.monotonic() - started) * 1000)
        self.available = True
        return True
