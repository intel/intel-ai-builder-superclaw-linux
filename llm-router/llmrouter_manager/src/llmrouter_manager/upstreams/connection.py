# SPDX-License-Identifier: Apache-2.0
"""The connection LRM calls one upstream with, and the upstream timeouts."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Mapping
from urllib.parse import urlsplit

_BASE_URL = re.compile(r"^https?://[^\s]+$")
_API_KEY = re.compile(r"^[\x21-\x7e]{1,4096}$")


@dataclass(frozen=True)
class UpstreamConnection:
    upstream_id: str
    base_url: str
    api_key: str | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        """Raise ValueError for an address or key that cannot be sent; the message names neither."""
        url = urlsplit(self.base_url)
        if not _BASE_URL.fullmatch(self.base_url) or not url.hostname or url.username is not None \
                or url.password is not None or url.query or url.fragment:
            raise ValueError("Invalid upstream address")
        if self.api_key is not None and not _API_KEY.fullmatch(self.api_key):
            raise ValueError("Invalid upstream key")

    def url(self, path: str) -> str:
        return self.base_url.rstrip("/") + path

    def headers(self) -> dict[str, str]:
        """Bearer only when a key is configured; never a placeholder."""
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.api_key is not None:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers


@dataclass(frozen=True)
class UpstreamTimeouts:
    """Seconds. first_token bounds a non-streaming response and a stream's first chunk; model_probe bounds a
    save-time probe; model_catalog bounds a `/models` call."""
    connect: float = 10.0
    first_token: float = 300.0
    stream_idle: float = 120.0
    model_probe: float = 30.0
    model_catalog: float = 15.0

    def __post_init__(self) -> None:
        for value in (self.connect, self.first_token, self.stream_idle, self.model_probe, self.model_catalog):
            if not math.isfinite(value) or value <= 0:
                raise ValueError("Invalid LRM upstream timeout configuration")

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> UpstreamTimeouts:
        names = {"connect": "LRM_UPSTREAM_CONNECT_TIMEOUT_S",
                 "first_token": "LRM_UPSTREAM_FIRST_TOKEN_TIMEOUT_S",
                 "stream_idle": "LRM_UPSTREAM_STREAM_IDLE_TIMEOUT_S",
                 "model_probe": "LRM_MODEL_PROBE_TIMEOUT_S",
                 "model_catalog": "LRM_MODEL_CATALOG_TIMEOUT_S"}
        values: dict[str, float] = {}
        for attr, name in names.items():
            raw = env.get(name)
            if raw:
                try:
                    values[attr] = float(raw)
                except ValueError:
                    raise ValueError("Invalid LRM upstream timeout configuration") from None
        return cls(**values)
