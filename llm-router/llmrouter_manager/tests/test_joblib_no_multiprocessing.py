"""The router makes no POSIX semaphores through joblib.

joblib probes multiprocessing at import by creating a semaphore, and its loky backend
makes more: files in /dev/shm, shared by every instance on the host. The package sets
``JOBLIB_MULTIPROCESSING=0``, so joblib runs serially and
makes none. Each case runs in a fresh interpreter, because joblib reads the variable once.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="POSIX named semaphores")

# Counts every POSIX semaphore created from here on (joblib's import probe calls the C-level
# ``_multiprocessing.SemLock`` directly, and ``multiprocessing.synchronize`` binds it at its
# own import), then does what the router does with joblib (the latency router's PCA dump and
# load) plus a Parallel call.
_PROBE = """
import io, json, os
import _multiprocessing
made = []
Original = _multiprocessing.SemLock
def counting(*args, **kwargs):
    made.append(1)
    return Original(*args, **kwargs)
counting.SEM_VALUE_MAX = Original.SEM_VALUE_MAX
counting._rebuild = Original._rebuild
_multiprocessing.SemLock = counting
import llmrouter_manager
import joblib
buf = io.BytesIO()
joblib.dump({"components": [1.0, 2.0]}, buf)
buf.seek(0)
joblib.load(buf)
joblib.Parallel(n_jobs=2)(joblib.delayed(abs)(i) for i in range(4))
print(json.dumps({"env": os.environ.get("JOBLIB_MULTIPROCESSING"), "semaphores": len(made)}))
"""


def _run(env_extra: dict[str, str]) -> dict:
    env = {k: v for k, v in os.environ.items() if k != "JOBLIB_MULTIPROCESSING"}
    env.update(env_extra)
    out = subprocess.run([sys.executable, "-c", _PROBE], capture_output=True, text=True, env=env, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_the_router_package_turns_joblib_multiprocessing_off() -> None:
    assert _run({}) == {"env": "0", "semaphores": 0}


def test_an_explicit_setting_wins_and_the_probe_sees_semaphores() -> None:
    """With multiprocessing on, joblib does make semaphores: the probe is not blind."""
    result = _run({"JOBLIB_MULTIPROCESSING": "1"})
    assert result["env"] == "1" and result["semaphores"] > 0
