# SPDX-License-Identifier: Apache-2.0
"""Amazon Bedrock with a Bedrock API key (Bearer). A ``bedrock_converse`` upstream's address is the regional runtime
endpoint; the same region's control plane lists the model and inference profile IDs Converse accepts, since the
runtime serves no model list."""
from __future__ import annotations

import asyncio
import re
from typing import Any, cast

import httpx

from ..errors import RouterError
from .connection import UpstreamConnection, UpstreamTimeouts
from .openai_compatible import status_error, transport_error

_RUNTIME = re.compile(r"https://bedrock-runtime\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com/?")
# A response page with more than this is malformed; real accounts list a few hundred IDs.
_MAX_PAGES = 20


def bedrock_region(base_url: str) -> str:
    """Raise ValueError unless base_url is a regional Bedrock runtime endpoint."""
    match = _RUNTIME.fullmatch(base_url)
    if match is None:
        raise ValueError("Not a Bedrock runtime endpoint")
    return match.group(1)


def _invalid() -> RouterError:
    return RouterError("upstream_invalid_response", "The model provider returned an invalid response", 502)


async def _pages(client: httpx.AsyncClient, conn: UpstreamConnection, timeouts: UpstreamTimeouts, url: str,
                 params: dict[str, str], items: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    token: str | None = None
    for _ in range(_MAX_PAGES):
        query = params if token is None else {**params, "nextToken": token}
        try:
            response = await client.get(url, params=query, headers=conn.headers(),
                                        timeout=httpx.Timeout(timeouts.model_catalog, connect=timeouts.connect))
        except httpx.HTTPError as exc:
            raise transport_error(exc, conn.upstream_id) from None
        if not response.is_success:
            raise status_error(response.status_code)
        try:
            page = response.json()
            entries = page[items]
            token = page.get("nextToken")
        except (ValueError, KeyError, TypeError, AttributeError):
            raise _invalid() from None
        if not isinstance(entries, list) or not all(isinstance(e, dict) for e in entries):
            raise _invalid()
        out.extend(entries)
        if not token:
            return out
    raise _invalid()


async def list_bedrock_models(client: httpx.AsyncClient, conn: UpstreamConnection,
                              timeouts: UpstreamTimeouts) -> list[str]:
    """Active inference profiles, then active foundation models invocable on demand with text output. Listing proves
    the key is accepted, not that every ID may be invoked in this account (the save probe checks that)."""
    control = f"https://bedrock.{bedrock_region(conn.base_url)}.amazonaws.com"

    async def collect() -> list[str]:
        profiles = await _pages(client, conn, timeouts, f"{control}/inference-profiles", {"maxResults": "1000"},
                                "inferenceProfileSummaries")
        models = await _pages(client, conn, timeouts, f"{control}/foundation-models",
                              {"byOutputModality": "TEXT", "byInferenceType": "ON_DEMAND"}, "modelSummaries")
        ids = [p.get("inferenceProfileId") for p in profiles if p.get("status") == "ACTIVE"]
        ids += [m.get("modelId") for m in models
                if (m.get("modelLifecycle") or {}).get("status") == "ACTIVE"
                and "ON_DEMAND" in (m.get("inferenceTypesSupported") or [])]
        if not all(isinstance(i, str) and i.strip() and len(i) <= 512 for i in ids):
            raise _invalid()
        # Every element was checked to be a non-empty str just above.
        return list(dict.fromkeys(cast(list[str], ids)))

    try:
        return await asyncio.wait_for(collect(), timeouts.model_catalog)
    except TimeoutError:
        raise RouterError("upstream_timeout", "The model provider timed out", 504) from None
