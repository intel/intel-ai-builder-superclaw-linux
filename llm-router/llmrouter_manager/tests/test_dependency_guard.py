# SPDX-License-Identifier: Apache-2.0
"""The instance entry and the auto-routing scorer load no training, model-hub, privacy or search dependency.

The check runs in a fresh interpreter so modules imported by other tests do not mask a dependency. It covers the
eager entry graph and the scorer's lazy load of the shipped artefacts.
"""
from __future__ import annotations

import json
import subprocess
import sys

import pytest

from llmrouter_manager.routing.scorer import DEFAULT_ARTEFACT_DIR

FORBIDDEN = (
    "torch",
    "llmrouter",
    "huggingface_hub",
    "protection_service",
    "file_protection",
    "text_protection",
    "tavily",
)

TRAINING_MODULES = (
    "llmrouter_manager.routing.auto_router.common.http_client",
    "llmrouter_manager.routing.auto_router.common.embedding_cache",
    "llmrouter_manager.routing.auto_router.latentfactorrouter.router",
    "llmrouter_manager.routing.auto_router.latentfactorrouter.trainer",
    "llmrouter_manager.routing.auto_router.latentfactorrouter.latent_factor_updater",
)

_PROBE = """
import json, sys
import llmrouter_manager.__main__
from llmrouter_manager.routing.scorer import LatentFactorScorer
LatentFactorScorer.load()
print(json.dumps(sorted(sys.modules)))
"""


def _shipped_artefacts_present() -> bool:
    path = DEFAULT_ARTEFACT_DIR / "latent_factor_artefacts.pkl"
    return path.is_file() and not path.read_bytes()[:20].startswith(b"version https://git")


@pytest.mark.skipif(not _shipped_artefacts_present(), reason="trained artefacts not fetched (Git LFS)")
def test_the_entry_and_scorer_load_no_training_hub_privacy_or_search_module() -> None:
    out = subprocess.run([sys.executable, "-c", _PROBE], capture_output=True, text=True, check=True, timeout=120)
    loaded = json.loads(out.stdout.strip().splitlines()[-1])
    assert "llmrouter_manager.routing.auto_router.latentfactorrouter.latent_factor_model" in loaded
    offending = sorted(m for m in loaded if m.split(".")[0] in FORBIDDEN or m in TRAINING_MODULES)
    assert offending == []
