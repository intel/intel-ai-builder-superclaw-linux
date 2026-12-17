# SPDX-License-Identifier: Apache-2.0
"""Single-user startup, store and read-only views."""
from __future__ import annotations

import os
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Iterator

import httpx
import pytest
from fastapi.testclient import TestClient

from llmrouter_manager.app import build_instance_app
from llmrouter_manager.storage.store import FILE_NAME, FORMAT_VERSION, InstanceStore, StoreFormatError

from .support import downgrade_model_settings

P = "/llm-router/v1"
INITIAL_SETTINGS = {"local": None, "cloud": None, "routing_balance": 0.7}


@pytest.fixture
def data_root(tmp_path: Path) -> Path:
    # Not created in advance: a fresh deployment starts from a missing directory.
    return tmp_path / "home" / "lrm"


@pytest.fixture
def client(data_root: Path) -> Iterator[TestClient]:
    with TestClient(build_instance_app(data_root)) as c:
        yield c


def _set_saved_local(data_root: Path, model_id: str) -> None:
    conn = sqlite3.connect(data_root / FILE_NAME)
    with conn:
        conn.execute("UPDATE model_settings SET local_model_id=?, revision=revision+1 WHERE state='saved'",
                     (model_id,))
    conn.close()


def _set_format_version(data_root: Path, version: int) -> None:
    conn = sqlite3.connect(data_root / FILE_NAME)
    conn.execute(f"PRAGMA user_version={version}")
    conn.close()


# Fresh start without upstreams

def test_fresh_directory_initializes_with_nothing_configured(client: TestClient, data_root: Path) -> None:
    assert client.get(f"{P}/health").json() == {"status": "ok"}
    assert client.get(f"{P}/model-settings").json() == {
        "saved": INITIAL_SETTINGS, "effective": INITIAL_SETTINGS, "pending": False,
        "aliases": [
            {"alias": "local-model", "status": "model_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "cloud-model", "status": "model_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "auto", "status": "auto_route_not_configured", "context": None, "reasoning_effort": None, "reasoning_efforts": None},
        ],
    }
    assert client.get(f"{P}/model-info").json() == {
        "contract_version": 1, "saved_revision": 0, "effective_revision": 0, "pending": False, "aliases": [
            {"alias": "local-model", "status": "model_not_configured", "model": None, "window": None, "vision": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "cloud-model", "status": "model_not_configured", "model": None, "window": None, "vision": None, "reasoning_effort": None, "reasoning_efforts": None},
            {"alias": "auto", "status": "auto_route_not_configured", "model": None, "window": None, "vision": None, "reasoning_effort": None, "reasoning_efforts": None},
        ]}
    models = client.get("/v1/models").json()
    assert [m["id"] for m in models["data"]] == ["local-model", "cloud-model", "auto"]


def test_old_edge_routes_are_not_exposed(client: TestClient) -> None:
    assert client.get(f"{P}/edge").status_code == 404
    assert client.get(f"{P}/edge/models").status_code == 404
    assert client.put(f"{P}/edge", json={"base_url": "http://local.test/v1"}).status_code == 404
    assert client.delete(f"{P}/edge").status_code == 404


def test_store_files_are_owner_only(client: TestClient, data_root: Path) -> None:
    assert stat.S_IMODE(data_root.stat().st_mode) == 0o700
    for path in data_root.iterdir():
        assert stat.S_IMODE(path.stat().st_mode) == 0o600, path.name


@pytest.mark.parametrize("path", ["/v1/models", f"{P}/model-info", f"{P}/model-settings", f"{P}/health"])
def test_identity_headers_are_ignored(client: TestClient, path: str) -> None:
    headers = {"Authorization": "Bearer not-a-key", "X-Superclaw-User-Id": "alice"}
    assert client.get(path, headers=headers).status_code == 200


@pytest.mark.parametrize("path", ["/v1/models", f"{P}/model-info", f"{P}/model-settings", f"{P}/health"])
def test_query_parameters_are_rejected(client: TestClient, path: str) -> None:
    response = client.get(path, params={"userid": "alice"})
    assert response.status_code == 400
    assert response.json() == {"error": {"code": "invalid_request", "message": "Query parameters are not supported"}}


def test_model_info_reads_the_effective_settings(client: TestClient) -> None:
    assert client.patch(f"{P}/model-settings", json={"routing_balance": 0.3}).status_code == 200
    settings = client.get(f"{P}/model-settings").json()
    info = client.get(f"{P}/model-info").json()
    assert settings["saved"]["routing_balance"] == 0.3
    assert settings["effective"] == INITIAL_SETTINGS
    assert settings["pending"] is True and info["saved_revision"] == 1
    assert info["pending"] is True


def test_settings_survive_a_restart(data_root: Path) -> None:
    with TestClient(build_instance_app(data_root)):
        pass
    _set_saved_local(data_root, "qwen")
    for _ in range(2):
        with TestClient(build_instance_app(data_root)) as c:
            assert c.get(f"{P}/model-settings").json()["saved"]["local"] == {"model_id": "qwen", "reasoning_effort": "model_default"}


def test_storage_failure_during_a_request_is_503(client: TestClient) -> None:
    client.app.state.store.close()  # type: ignore[attr-defined]
    response = client.get(f"{P}/model-settings")
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "storage_unavailable"
    assert client.get(f"{P}/health").status_code == 200


# Unsupported store formats and unusable stores refuse startup

def _refuses_start(data_root: Path) -> None:
    with pytest.raises(RuntimeError):
        with TestClient(build_instance_app(data_root)):
            pass


def test_a_format_6_store_gains_unknown_image_input_and_keeps_its_settings(data_root: Path) -> None:
    with TestClient(build_instance_app(data_root)):
        pass
    _set_saved_local(data_root, "qwen")
    conn = sqlite3.connect(data_root / FILE_NAME)
    with conn:
        downgrade_model_settings(conn, 6)
    conn.close()
    with TestClient(build_instance_app(data_root)) as c:
        assert c.get(f"{P}/model-settings").json()["effective"]["local"] == {"model_id": "qwen", "reasoning_effort": "model_default"}
    conn = sqlite3.connect(data_root / FILE_NAME)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == FORMAT_VERSION
    assert conn.execute("SELECT local_vision, cloud_vision FROM model_settings").fetchall() == [(None, None)] * 2
    conn.close()


@pytest.mark.parametrize("version", [0, 2, 3, 4, FORMAT_VERSION + 1])
def test_unsupported_format_version_refuses_startup(data_root: Path, version: int) -> None:
    with TestClient(build_instance_app(data_root)):
        pass
    _set_format_version(data_root, version)
    _refuses_start(data_root)
    conn = sqlite3.connect(data_root / FILE_NAME)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == version  # left for the operator to clear
    conn.close()


def test_format_5_store_without_its_tables_refuses_startup_unchanged(data_root: Path) -> None:
    with TestClient(build_instance_app(data_root)):
        pass
    conn = sqlite3.connect(data_root / FILE_NAME)
    conn.execute("DROP TABLE upstreams")
    conn.execute("PRAGMA user_version=5")
    conn.close()
    with pytest.raises(StoreFormatError):
        InstanceStore(data_root)
    conn = sqlite3.connect(data_root / FILE_NAME)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 5
    conn.close()


def test_corrupt_store_refuses_startup_and_is_not_replaced(data_root: Path) -> None:
    data_root.mkdir(parents=True)
    garbage = b"not a database" * 100
    (data_root / FILE_NAME).write_bytes(garbage)
    _refuses_start(data_root)
    assert (data_root / FILE_NAME).read_bytes() == garbage


def test_unreadable_data_root_refuses_startup(tmp_path: Path) -> None:
    blocker = tmp_path / "file"
    blocker.write_text("")
    _refuses_start(blocker / "lrm")


# --- Real process: loopback binding, startup failure exit and normal stop ---------------------------

def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _start(data_root: Path, port: int, *extra: str) -> subprocess.Popen[bytes]:
    return subprocess.Popen([sys.executable, "-m", "llmrouter_manager", "--data-root", str(data_root),
                             "--port", str(port), *extra], stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def _wait_healthy(process: subprocess.Popen[bytes], port: int) -> None:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        assert process.poll() is None, process.communicate()[1].decode()
        try:
            if httpx.get(f"http://127.0.0.1:{port}{P}/health").status_code == 200:
                return
        except httpx.TransportError:
            time.sleep(0.1)
    raise AssertionError("LRM did not become healthy")


def _healthy(port: int) -> bool:
    try:
        return httpx.get(f"http://127.0.0.1:{port}{P}/health").status_code == 200
    except httpx.TransportError:
        return False


def _alive(pid: int) -> bool:
    """Running, not a zombie waiting for init to reap it."""
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


def _listening_addresses(port: int) -> set[str]:
    addresses: set[str] = set()
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        if not os.path.exists(table):
            continue
        with open(table) as f:
            for line in f.readlines()[1:]:
                local, state = line.split()[1], line.split()[3]
                address, hex_port = local.split(":")
                if state == "0A" and int(hex_port, 16) == port:
                    addresses.add(address)
    return addresses


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux process and /proc behavior")
def test_process_listens_on_loopback_only_and_stops_on_sigterm(data_root: Path) -> None:
    port = _free_port()
    process = _start(data_root, port)
    try:
        _wait_healthy(process, port)
        assert _listening_addresses(port) == {"0100007F"}  # 127.0.0.1, IPv4 only
        process.send_signal(signal.SIGTERM)
        # uvicorn re-raises the stop signal after its own clean shutdown.
        assert process.wait(15) in (0, -signal.SIGTERM)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux process behavior")
def test_process_exits_non_zero_with_a_hint_for_an_unsupported_format(data_root: Path) -> None:
    with TestClient(build_instance_app(data_root)):
        pass
    _set_format_version(data_root, FORMAT_VERSION + 1)
    process = _start(data_root, _free_port())
    _, stderr = process.communicate(timeout=30)
    assert process.returncode != 0
    assert "reason=data_newer_than_image" in stderr.decode()
    assert f"from_version={FORMAT_VERSION + 1}" in stderr.decode()
    assert "Clear the LRM data directory" not in stderr.decode()


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux PR_SET_PDEATHSIG")
def test_process_dies_with_the_parent_that_passed_its_pid(data_root: Path) -> None:
    port = _free_port()
    # Stands in for the Runtime entry: starts LRM with its own PID, then waits to be killed without cleanup.
    entry = subprocess.Popen([sys.executable, "-c", (
        "import os, subprocess, sys, time\n"
        "lrm = subprocess.Popen([sys.executable, '-m', 'llmrouter_manager', '--data-root', sys.argv[1],"
        " '--port', sys.argv[2], '--parent-pid', str(os.getpid())])\n"
        "print(lrm.pid, flush=True)\n"
        "time.sleep(120)"), str(data_root), str(port)], stdout=subprocess.PIPE)
    assert entry.stdout is not None
    lrm_pid = int(entry.stdout.readline())
    try:
        deadline = time.monotonic() + 30
        while not _healthy(port):
            assert time.monotonic() < deadline and _alive(lrm_pid), "LRM did not become healthy"
            time.sleep(0.1)
        entry.kill()
        entry.wait()
        deadline = time.monotonic() + 5
        while _alive(lrm_pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not _alive(lrm_pid)
    finally:
        if entry.poll() is None:
            entry.kill()
        if _alive(lrm_pid):
            os.kill(lrm_pid, signal.SIGKILL)


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux process behavior")
def test_process_refuses_to_start_when_the_given_parent_is_not_its_parent(data_root: Path) -> None:
    # The entry died between starting LRM and LRM setting the signal: LRM now has another parent.
    process = _start(data_root, _free_port(), "--parent-pid", str(os.getppid()))
    _, stderr = process.communicate(timeout=30)
    assert process.returncode == 1
    # Logged with the instance log format, and naming the parent it found.
    assert f" ERROR llmrouter_manager lrm.parent_gone parent_pid={os.getppid()} ppid={os.getpid()}\n" in stderr.decode()
