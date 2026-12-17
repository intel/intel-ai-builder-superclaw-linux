# SPDX-License-Identifier: Apache-2.0
"""Probe image input support when the model is saved.

Right after the model answered its text probe, it gets one request with a small inline PNG and the probe tool, sent
the way agent requests go (the model's detected shape and wire):

- an answer means the model takes images;
- an error body that says the model takes no images (``ImageInputUnsupported``) means it does not;
- anything else, including other refusals, leaves it unknown, and the alias keeps declaring image input as before.
  A model that takes images may still refuse this particular request (its size, the tool, the output limit), and
  wrongly calling it text-only would silently drop every image, while unknown only falls back to the earlier
  behaviour.

The result never fails the save. Upstream error text is never logged.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import struct
import time
import zlib
from typing import Any

import httpx

from ..errors import RouterError
from ..serving.log import LOGGER
from . import openai_compatible as upstream
from .connection import UpstreamTimeouts
from .registry import Upstream
from .shapes import ModelShape
from .wire import PROBE_TOOL, Wire

_log = logging.getLogger(LOGGER)

def _png(size: int) -> bytes:
    """A solid ``size`` x ``size`` RGB PNG; large enough for vision encoders with a minimum patch grid."""
    row = b"\x00" + b"\x80\x80\x80" * size

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(row * size))
            + chunk(b"IEND", b""))


PROBE_IMAGE_URL = "data:image/png;base64," + base64.b64encode(_png(64)).decode()


async def probe_vision(client: httpx.AsyncClient, upstream_: Upstream, timeouts: UpstreamTimeouts, model_id: str,
                       shape: ModelShape | None) -> bool | None:
    """True or False when the upstream showed it, None when unknown; ``shape`` is None for the local model."""
    body: dict[str, Any] = {"model": model_id, "max_tokens": 1, "stream": False, "tools": [PROBE_TOOL],
                            "messages": [{"role": "user", "content": [
                                {"type": "text", "text": "."},
                                {"type": "image_url", "image_url": {"url": PROBE_IMAGE_URL}}]}]}
    wire: Wire = upstream_.wire
    if shape is not None:
        shape.adapt(body)
        wire = shape.transport(upstream_)
    started = time.monotonic()
    reason = "answered"
    try:
        content = await asyncio.wait_for(wire.complete(client, upstream_.connection(), timeouts, body),
                                         timeouts.model_probe)
        vision: bool | None = isinstance(json.loads(content).get("choices"), list)
        if not vision:
            reason, vision = "invalid_response", None
    except TimeoutError:
        reason, vision = "upstream_timeout", None
    except RouterError as exc:
        unsupported = isinstance(exc, upstream.ImageInputUnsupported)
        reason, vision = ("image_input_unsupported" if unsupported else exc.code), (False if unsupported else None)
    _log.info("model.vision_detected upstream_id=%s model=%s vision=%s reason=%s duration_ms=%d",
              upstream_.upstream_id, model_id, "unknown" if vision is None else str(vision).lower(), reason,
              (time.monotonic() - started) * 1000)
    return vision
