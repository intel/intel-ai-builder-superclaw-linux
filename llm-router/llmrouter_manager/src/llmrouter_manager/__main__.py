# SPDX-License-Identifier: Apache-2.0
"""Entry point: python -m llmrouter_manager. Runtime starts and supervises it (§2.7)."""
from __future__ import annotations

import argparse
import ctypes
import logging
import os
import signal
import time
from pathlib import Path
from types import FrameType

import uvicorn

from .app import build_instance_app
from .config.deployment import load_upstream_sources
from .routing.scorer import DEFAULT_ARTEFACT_DIR, LatentFactorScorer, ScorerLoader, ScorerUnavailable
from .serving.lifecycle import ServiceState
from .serving.log import LOGGER, log_config
from .upstreams.connection import UpstreamTimeouts
from .upstreams.local_slots import LocalSlots
from .upstreams.registry import UpstreamRegistry

# Loopback only: Runtime is the only external entry and OpenCode calls from inside the instance (§4.1).
HOST = "127.0.0.1"
STOP_GRACE_S = 10
PR_SET_PDEATHSIG = 1  # prctl(2): the signal sent when the thread that created this process exits


class _Server(uvicorn.Server):
    def __init__(self, config: uvicorn.Config, service: ServiceState) -> None:
        super().__init__(config)
        self._service = service

    def handle_exit(self, sig: int, frame: FrameType | None) -> None:
        # uvicorn otherwise waits for open connections, i.e. for model answers, before the lifespan shutdown.
        self._service.request_stop()
        super().handle_exit(sig, frame)


def _load_scorer(artefacts: Path) -> LatentFactorScorer:
    """Loaded on the first scored auto request; the loader keeps a failure until restart."""
    log = logging.getLogger(LOGGER)
    started = time.monotonic()
    try:
        scorer = LatentFactorScorer.load(artefacts)
    except ScorerUnavailable as exc:
        log.error("scorer.load_failed reason=%s duration_ms=%d", exc, (time.monotonic() - started) * 1000)
        raise
    log.info("scorer.loaded labels=%d input_dimensions=%d duration_ms=%d", len(scorer.labels),
             scorer.input_dimensions, (time.monotonic() - started) * 1000)
    return scorer


def _exit_with_parent(parent_pid: int) -> None:
    """Have the kernel SIGKILL this process when the Runtime entry that started it dies.

    A hard-killed entry (SIGKILL, OOM) runs no cleanup. LRM would outlive it and keep the entry's inherited
    stdout/stderr open, and a supervisor that waits for those to close (OpenShell) never sees the entry exit.
    Checking the parent afterwards covers an entry that died before the signal was set. Only a process the
    entry starts directly passes the check: a PyInstaller onefile build runs Python in a child of its
    unpacking bootloader, so it always fails there and needs the onedir layout the image uses.
    """
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0) != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, f"prctl(PR_SET_PDEATHSIG) failed: {os.strerror(errno)}")
    actual = os.getppid()
    if actual != parent_pid:
        logging.getLogger(LOGGER).error("lrm.parent_gone parent_pid=%d ppid=%d", parent_pid, actual)
        raise SystemExit(1)


def run() -> None:
    parser = argparse.ArgumentParser(description="LLMRouter single-user instance service (loopback only)")
    parser.add_argument("--data-root", type=Path, required=True, help="The LRM data directory in the home volume")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--deployment-config", type=Path,
                        help="JSON file defining the local-model upstream and cloud providers; without it, "
                             "LRM_LOCAL_BASE_URL / LRM_CLOUD_BASE_URL (and their _API_KEY) define them")
    parser.add_argument("--router-artefacts", type=Path, default=DEFAULT_ARTEFACT_DIR,
                        help="Directory with the official auto-routing artefacts for this release, verified on first use")
    parser.add_argument("--parent-pid", type=int,
                        help="PID of the process that starts LRM (the Runtime entry); LRM exits when it dies")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535")
    if args.parent_pid is not None and args.parent_pid <= 0:
        parser.error("--parent-pid must be a positive PID")
    try:
        timeouts = UpstreamTimeouts.from_env(os.environ)
        local_slots = LocalSlots.from_env(os.environ)
    except ValueError as exc:
        parser.error(str(exc))
    try:
        deployment = load_upstream_sources(args.deployment_config, os.environ)
        upstreams = UpstreamRegistry.from_config(deployment, os.environ)
    except ValueError as exc:
        parser.error(str(exc))
    artefacts: Path = args.router_artefacts
    scorer = ScorerLoader(lambda: _load_scorer(artefacts))
    key_path = os.environ.get("LRM_SECRET_KEY_FILE")
    app = build_instance_app(args.data_root, upstreams, timeouts, scorer,
                             master_key_file=None if key_path is None else Path(key_path),
                             local_slots=local_slots)
    # Keys provided by the deployment are known now; keys written through the API are not, and are kept out of
    # log text by never being passed to a logger.
    deployment_keys = [u.deployment_key for u in ((upstreams.local,) if upstreams.local else ()) + upstreams.cloud
                       if u.deployment_key]
    config = uvicorn.Config(
        app, host=HOST, port=args.port,
        # Access logs include arbitrary query strings; diagnostics must not echo client input.
        access_log=False,
        log_config=log_config(os.environ, deployment_keys),
        # lifespan="on" makes a store initialization failure terminate startup with a non-zero exit.
        lifespan="on",
        # Requests are cancelled when the stop signal arrives; this only bounds a connection that lingers.
        timeout_graceful_shutdown=STOP_GRACE_S,
    )
    # After uvicorn.Config, which applies the log configuration, so a refusal is logged like any other event.
    if args.parent_pid is not None:
        _exit_with_parent(args.parent_pid)
    server = _Server(config, app.state.service)
    logging.getLogger(LOGGER).info("lrm.starting port=%d", args.port)
    server.run()


if __name__ == "__main__":
    run()
