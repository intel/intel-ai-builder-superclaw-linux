# SPDX-License-Identifier: Apache-2.0
"""The single-user upstream client.

HTTPX uses the deployment's standard proxy environment. The upstream TLS trust store comes from the
deployment-injected CA bundle when present; otherwise the default trust store applies.
"""
from __future__ import annotations

import os
import ssl
from collections.abc import Mapping

import httpx

CA_FILE_ENV = "SSL_CERT_FILE"
CA_DIR_ENV = "SSL_CERT_DIR"


class UpstreamTlsError(RuntimeError):
    """The configured CA bundle cannot be loaded; startup fails rather than silently trusting another store."""


def upstream_ssl_context(environ: Mapping[str, str] | None = None) -> ssl.SSLContext:
    env = os.environ if environ is None else environ
    cafile = env.get(CA_FILE_ENV) or None
    capath = env.get(CA_DIR_ENV) or None
    if cafile is None and capath is None:
        return httpx.create_ssl_context(trust_env=False)
    try:
        # The bundle replaces the default store, matching OpenSSL's own handling of these variables.
        return ssl.create_default_context(cafile=cafile, capath=capath)
    except (OSError, ssl.SSLError) as exc:
        source = CA_FILE_ENV if cafile is not None else CA_DIR_ENV
        raise UpstreamTlsError(f"The CA bundle from {source} cannot be loaded ({type(exc).__name__})") from None


def make_upstream_client(environ: Mapping[str, str] | None = None) -> httpx.AsyncClient:
    return httpx.AsyncClient(trust_env=True, follow_redirects=False, verify=upstream_ssl_context(environ))
