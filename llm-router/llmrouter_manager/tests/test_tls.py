# SPDX-License-Identifier: Apache-2.0
"""The upstream client uses the deployment CA and standard proxy environment."""
from __future__ import annotations

import asyncio
import datetime
import ipaddress
import json
import logging
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Iterator

import httpx
import pytest

from llmrouter_manager.upstreams.tls import CA_FILE_ENV, UpstreamTlsError, make_upstream_client

from .support import CONFIG, app, embedding_body, wait_for_kalm

pytest.importorskip("cryptography")
from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives import hashes, serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec  # noqa: E402
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID  # noqa: E402


def _name(common_name: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])


def _write_pki(directory: Path) -> tuple[Path, Path, Path]:
    """A self-signed CA and a 127.0.0.1 server certificate it issued."""
    now = datetime.datetime.now(datetime.timezone.utc)
    valid = (now - datetime.timedelta(minutes=1), now + datetime.timedelta(hours=1))
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca = (x509.CertificateBuilder().subject_name(_name("test sandbox CA")).issuer_name(_name("test sandbox CA"))
          .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(valid[0]).not_valid_after(valid[1])
          .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
          .add_extension(x509.KeyUsage(digital_signature=False, content_commitment=False, key_encipherment=False,
                                       data_encipherment=False, key_agreement=False, key_cert_sign=True,
                                       crl_sign=True, encipher_only=False, decipher_only=False), critical=True)
          .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
          .sign(ca_key, hashes.SHA256()))
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (x509.CertificateBuilder().subject_name(_name("127.0.0.1")).issuer_name(ca.subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(valid[0]).not_valid_after(valid[1])
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
                           critical=False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
            .sign(ca_key, hashes.SHA256()))
    ca_file, cert_file, key_file = directory / "ca.pem", directory / "server.pem", directory / "server.key"
    ca_file.write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    return ca_file, cert_file, key_file


class _Models(BaseHTTPRequestHandler):
    def _json(self, body: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 - http.server naming
        self._json(b'{"data": []}')

    def do_POST(self) -> None:  # noqa: N802 - http.server naming
        """The local's KaLM embedding, which the startup probe calls."""
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self._json(json.dumps(embedding_body()).encode())

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - base signature
        pass


@pytest.fixture
def upstream(tmp_path: Path) -> Iterator[tuple[str, Path]]:
    """An HTTPS upstream whose certificate only the test CA vouches for."""
    ca_file, cert_file, key_file = _write_pki(tmp_path)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Models)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert_file, key_file)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"https://127.0.0.1:{server.server_address[1]}/v1/models", ca_file
    finally:
        server.shutdown()
        server.server_close()


async def _get(url: str, environ: dict[str, str]) -> httpx.Response:
    async with make_upstream_client(environ) as client:
        return await client.get(url)


def test_injected_ca_is_trusted(upstream: tuple[str, Path]) -> None:
    url, ca_file = upstream
    response = asyncio.run(_get(url, {CA_FILE_ENV: str(ca_file)}))
    assert response.status_code == 200 and response.json() == {"data": []}


def test_handshake_fails_without_the_injected_ca(upstream: tuple[str, Path]) -> None:
    url, _ = upstream
    with pytest.raises(httpx.ConnectError):
        asyncio.run(_get(url, {}))


def test_unloadable_ca_bundle_fails_startup(tmp_path: Path) -> None:
    bad = tmp_path / "bad.pem"
    bad.write_text("not a certificate")
    for value in (str(bad), str(tmp_path / "missing.pem")):
        with pytest.raises(UpstreamTlsError, match=CA_FILE_ENV) as info:
            make_upstream_client({CA_FILE_ENV: value})
        assert str(tmp_path) not in str(info.value)


@pytest.fixture
def proxy() -> Iterator[tuple[str, list[str]]]:
    calls: list[str] = []

    class Proxy(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server naming
            calls.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"data": []}')

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - base signature
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", calls
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_http_upstream_uses_environment_proxy(proxy: tuple[str, list[str]], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("http_proxy", proxy[0])
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    url = "http://upstream.example.invalid/v1/models"
    response = asyncio.run(_get(url, {}))
    assert response.status_code == 200 and proxy[1] == [url]


def test_no_proxy_keeps_loopback_direct(upstream: tuple[str, Path], proxy: tuple[str, list[str]],
                                      monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("https_proxy", proxy[0])
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    response = asyncio.run(_get(upstream[0], {CA_FILE_ENV: str(upstream[1])}))
    assert response.status_code == 200 and proxy[1] == []


# The local upstream's startup KaLM probe is the service's first upstream HTTPS call.

def _local_at(url: str) -> dict[str, Any]:
    base = url.rsplit("/models", 1)[0]
    return {**CONFIG, "local": {**CONFIG["local"], "base_url": base}, "cloud_providers": []}


@pytest.mark.parametrize(("trusted", "status"), [(True, "available"), (False, "unavailable")])
def test_service_reaches_an_https_upstream_only_with_the_injected_ca(
        upstream: tuple[str, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch, trusted: bool,
        status: str) -> None:
    url, ca_file = upstream
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    if trusted:
        monkeypatch.setenv(CA_FILE_ENV, str(ca_file))
    else:
        monkeypatch.delenv(CA_FILE_ENV, raising=False)
    with app(tmp_path / "lrm", _local_at(url)) as c:
        assert wait_for_kalm(c) == status


def test_service_refuses_to_start_with_an_unloadable_ca_bundle(tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
                                                               caplog: pytest.LogCaptureFixture) -> None:
    bad = tmp_path / "bad.pem"
    bad.write_text("not a certificate")
    monkeypatch.setenv(CA_FILE_ENV, str(bad))
    data_root = tmp_path / "lrm"
    with caplog.at_level(logging.ERROR), pytest.raises(RuntimeError, match="TLS"):
        with app(data_root):
            pass
    assert CA_FILE_ENV in caplog.text and str(tmp_path) not in caplog.text
    assert not data_root.exists()  # failed before any store was opened
