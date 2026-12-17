# SPDX-License-Identifier: Apache-2.0
"""One routing query through KaLM, validated before it reaches PCA."""
from __future__ import annotations

import math
import time
from dataclasses import dataclass, replace
from typing import Any

import httpx

from ..config.declared_model import DeclaredModel
from ..errors import RouterError
from ..upstreams import openai_compatible as upstream
from ..upstreams.connection import UpstreamConnection, UpstreamTimeouts


@dataclass(frozen=True)
class EmbeddingResult:
    model_id: str
    vector: tuple[float, ...]
    # Upstream-reported usage, kept apart from chat usage and recorded as an embedding call.
    prompt_tokens: int | None
    total_tokens: int | None
    duration_ms: int = 0


def route_failed(reason: str) -> RouterError:
    return RouterError("auto_route_failed", f"Auto routing failed: {reason}", 502)


def truncate_for(model: DeclaredModel, text: str) -> str:
    """Keep the most recent text. A token covers at least one character for the declared tokenizers,
    so a character cap at the declared context keeps the input within the model's window."""
    return text[-model.context:] if len(text) > model.context else text


def parse_embedding(payload: Any, model: DeclaredModel) -> EmbeddingResult:
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list) or len(payload["data"]) != 1:
        raise route_failed("embedding_invalid")
    item = payload["data"][0]
    index = item.get("index") if isinstance(item, dict) else None
    if not isinstance(index, int) or isinstance(index, bool) or index != 0:
        raise route_failed("embedding_invalid")
    raw = item.get("embedding")
    if not isinstance(raw, list) or len(raw) != model.dimensions:
        raise route_failed("embedding_dimension_mismatch")
    # bool is an int subclass; a JSON true/false is not a coordinate.
    if not all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in raw):
        raise route_failed("embedding_invalid")
    usage = payload.get("usage")
    usage = usage if isinstance(usage, dict) else {}

    def count(name: str) -> int | None:
        value = usage.get(name)
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None

    return EmbeddingResult(model.model_id, tuple(float(x) for x in raw), count("prompt_tokens"), count("total_tokens"))


async def embed_query(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts,
                      model: DeclaredModel, text: str) -> EmbeddingResult:
    started = time.monotonic()
    try:
        payload = await upstream.embeddings(client, conn, timeouts, model.model_id, truncate_for(model, text))
    except RouterError as exc:
        reason = "embedder_timeout" if exc.code == "upstream_timeout" else "embedder_unavailable"
        raise route_failed(reason) from None
    return replace(parse_embedding(payload, model), duration_ms=int((time.monotonic() - started) * 1000))
