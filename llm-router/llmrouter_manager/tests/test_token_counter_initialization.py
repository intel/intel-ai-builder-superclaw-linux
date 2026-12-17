# SPDX-License-Identifier: Apache-2.0
"""Cold concurrent requests must not load the large vendored tokenizer repeatedly."""
from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Lock
from typing import Callable

from llmrouter_manager.chat import tokens


def test_concurrent_first_use_builds_token_counter_once(monkeypatch) -> None:
    started = Barrier(5)
    builds = 0
    guard = Lock()

    def build(_: str | None) -> Callable[[str], int]:
        nonlocal builds
        with guard:
            builds += 1
        time.sleep(0.05)  # Widen the cold-start race without loading real tokenizer data.
        return len

    monkeypatch.setattr(tokens, "_counter", None)
    monkeypatch.setattr(tokens._token_len, "_tokenizer_file", None, raising=False)
    monkeypatch.setattr(tokens, "_resolve_tokenizer_file", lambda _: "test-tokenizer.json")
    monkeypatch.setattr(tokens, "_build_counter", build)

    def count(_: int) -> int:
        started.wait(timeout=5)
        return tokens._token_len("example")

    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = [pool.submit(count, n) for n in range(5)]
        assert [future.result() for future in futures] == [7] * 5
    assert builds == 1
