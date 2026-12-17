# SPDX-License-Identifier: Apache-2.0
"""The auto-routing parts below the chat route: routing text, KaLM embedding validation, session bounds and the
latent-factor scorer. test_chat covers auto through the data plane."""
from __future__ import annotations

import hashlib
import math
import pickle
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from llmrouter_manager.chat.sessions import SessionStates
from llmrouter_manager.config.declared_model import DeclaredModel
from llmrouter_manager.errors import RouterError
from llmrouter_manager.routing.auto import routing_text
from llmrouter_manager.routing.embedding import parse_embedding, truncate_for
from llmrouter_manager.routing.scorer import (
    DEFAULT_ARTEFACT_DIR,
    LatentFactorScorer,
    LocalMapping,
    ScorerLoader,
    ScorerUnavailable,
    ScoringFailed,
)

DIMS = 4
KALM = DeclaredModel("kalm", "embedding", 512, "org/kalm", DIMS)


def test_routing_text_drops_system_and_keeps_tool_calls() -> None:
    messages = [
        {"role": "system", "content": "boilerplate"},
        {"role": "user", "content": [{"type": "text", "text": "find"}, {"type": "image_url"}]},
        {"role": "assistant", "content": None,
         "tool_calls": [{"function": {"name": "grep", "arguments": '{"q": "x"}'}}]},
        {"role": "tool", "content": "result"},
    ]
    assert routing_text(messages) == 'find\ntool_call: grep {"q": "x"}\nresult'
    assert routing_text("bad") == ""


def test_routing_text_drops_the_send_date_that_starts_a_user_message() -> None:
    messages = [
        {"role": "user", "content": "[Sent on Fri Nov 27 2026]\nbook a table"},
        {"role": "user", "content": [{"type": "text", "text": "[Sent on Sat Nov 28 2026]"}, {"type": "image_url"},
                                     {"type": "text", "text": "what is this"}]},
        {"role": "user", "content": "quote: [Sent on Sun Nov 29 2026]\n"},
        {"role": "assistant", "content": "[Sent on Mon Nov 30 2026]\nok"},
    ]
    assert routing_text(messages) == (
        "book a table\nwhat is this\nquote: [Sent on Sun Nov 29 2026]\n\n[Sent on Mon Nov 30 2026]\nok"
    )


def test_truncation_keeps_the_most_recent_text() -> None:
    model = DeclaredModel("kalm", "embedding", 8, "org/kalm", DIMS)
    assert truncate_for(model, "0123456789abc") == "56789abc"
    assert truncate_for(model, "short") == "short"


def _embedding(vector: list[Any]) -> dict[str, Any]:
    return {"data": [{"object": "embedding", "index": 0, "embedding": vector}]}


@pytest.mark.parametrize(("payload", "reason"), [
    (_embedding([0.1] * (DIMS - 1)), "embedding_dimension_mismatch"),
    (_embedding(["0.1"] * DIMS), "embedding_invalid"),
    (_embedding([True] * DIMS), "embedding_invalid"),
    (_embedding([0.0, 0.0, 0.0, math.nan]), "embedding_invalid"),
    (_embedding([0.0, 0.0, 0.0, math.inf]), "embedding_invalid"),
    ({"data": [_embedding([0.1] * DIMS)["data"][0]] * 2}, "embedding_invalid"),
    ({"data": [{"index": 1, "embedding": [0.1] * DIMS}]}, "embedding_invalid"),
    ({"data": [{"embedding": [0.1] * DIMS}]}, "embedding_invalid"),
    ({"data": [{"index": False, "embedding": [0.1] * DIMS}]}, "embedding_invalid"),
    ({"error": "x"}, "embedding_invalid"),
], ids=["wrong_dims", "non_numeric", "boolean", "nan", "inf", "wrong_count", "wrong_index", "missing_index",
        "boolean_index", "no_data"])
def test_invalid_embeddings_are_rejected_before_scoring(payload: dict[str, Any], reason: str) -> None:
    with pytest.raises(RouterError, match=reason) as raised:
        parse_embedding(payload, KALM)
    assert raised.value.code == "auto_route_failed"


def test_session_store_bounds_entries() -> None:
    states = SessionStates(max_sessions=2)
    for i in range(3):
        states.record(f"s{i}", "local-model")
    assert states.get("s0") is None and states.get("s2") is not None


class IdentityPca:
    n_features_in_ = 3

    def transform(self, x: np.ndarray) -> np.ndarray:
        return x


class TableModel:
    """Performance/cost per label in order [Qwen3.5-4B, Qwen3.5-9B, cloud]."""

    def predict(self, e: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        perf = np.array([[0.5, 0.7, 0.9]]) * (1.0 + 0 * e.sum())
        cost = np.array([[0.1, 0.2, 1.0]])
        return perf, cost


LABELS = ["Qwen3.5-4B", "Qwen3.5-9B", "cloud"]
ROUTES = {"Qwen3.5-4B": "local", "Qwen3.5-9B": "local", "cloud": "cloud"}
POOL = ["Qwen3.5-4B", "Qwen3.5-9B"]


def table_scorer() -> LatentFactorScorer:
    return LatentFactorScorer(IdentityPca(), TableModel(), LABELS, ROUTES, POOL)  # type: ignore[arg-type]


def test_scorer_inputs_are_per_request_not_shared_state() -> None:
    s = table_scorer()
    vec = [0.0, 0.0, 0.0]
    four, nine, ungated = LocalMapping("Qwen3.5-4B"), LocalMapping("Qwen3.5-9B"), LocalMapping(None)
    # Interleaved calls: balance and gating never leak into the next call.
    calls = [(0.6, ungated), (0.6, four), (0.95, nine), (0.75, nine), (0.6, ungated)]
    assert [s.score(vec, b, local) for b, local in calls] == [
        ("local", "Qwen3.5-9B"), ("local", "Qwen3.5-4B"), ("cloud", "cloud"), ("local", "Qwen3.5-9B"),
        ("local", "Qwen3.5-9B")]


def test_scorer_rejects_wrong_dimensions_and_unmapped_labels() -> None:
    with pytest.raises(ScoringFailed, match="embedding_dimension_mismatch"):
        table_scorer().score([0.0, 0.0], 0.5, LocalMapping(None))
    with pytest.raises(ScorerUnavailable, match="router_label_unmapped"):
        LatentFactorScorer(IdentityPca(), TableModel(), LABELS, {"cloud": "cloud"}, POOL)  # type: ignore[arg-type]


@pytest.mark.parametrize(("model_id", "expected"), [
    ("qwen3.5-9b", "Qwen3.5-9B"), ("Qwen3.5-9B-AWQ", "Qwen3.5-9B"), ("qwen3.5-4b-awq", "Qwen3.5-4B"),
    ("QwenPaw-Flash-4B", None),
])
def test_local_model_name_mapping(model_id: str, expected: str | None) -> None:
    assert table_scorer().map_local(model_id) == LocalMapping(expected)


def test_failed_scorer_load_stays_failed() -> None:
    calls = []

    def load() -> Any:
        calls.append(1)
        raise ScorerUnavailable("router_artefacts_missing")

    loader = ScorerLoader(load)
    for _ in range(2):
        with pytest.raises(ScorerUnavailable):
            loader.get()
    assert len(calls) == 1


def test_missing_artefacts_are_unavailable(tmp_path: Path) -> None:
    with pytest.raises(ScorerUnavailable, match="router_artefacts_missing"):
        LatentFactorScorer.load(tmp_path)


@pytest.mark.parametrize("changed", ["latent_factor_artefacts.pkl", "pca_model.pkl"])
@pytest.mark.parametrize(("replacement", "reason"), [
    (b"M" * 64, "router_artefacts_unverified"),
    (b"A" * 65, "router_artefacts_unverified"),
    (b"version https://git-lfs.github.com/spec/v1\n", "router_artefacts_lfs_pointer"),
])
def test_unapproved_artefact_is_rejected_before_deserialization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, changed: str, replacement: bytes, reason: str,
) -> None:
    import joblib

    from llmrouter_manager.routing import scorer

    def unexpected_load(*args: Any, **kwargs: Any) -> None:
        pytest.fail("neither artefact should be deserialized if either fails verification")

    approved = b"A" * 64
    for name in ("latent_factor_artefacts.pkl", "pca_model.pkl"):
        (tmp_path / name).write_bytes(replacement if name == changed else approved)
    (tmp_path / "router_model_map.json").write_text("{}", encoding="utf-8")

    expected = (len(approved), hashlib.sha256(approved).hexdigest())
    monkeypatch.setattr(scorer, "_APPROVED_ARTEFACTS",
                        dict.fromkeys(("latent_factor_artefacts.pkl", "pca_model.pkl"), expected))
    monkeypatch.setattr(pickle, "load", unexpected_load)
    monkeypatch.setattr(joblib, "load", unexpected_load)

    with pytest.raises(ScorerUnavailable, match=f"^{reason}$"):
        LatentFactorScorer.load(tmp_path)


def _shipped_artefacts_present() -> bool:
    path = DEFAULT_ARTEFACT_DIR / "latent_factor_artefacts.pkl"
    return path.is_file() and not path.read_bytes()[:20].startswith(b"version https://git")


@pytest.mark.skipif(not _shipped_artefacts_present(), reason="trained artefacts not fetched (Git LFS)")
def test_shipped_artefacts_load_and_score() -> None:
    s = LatentFactorScorer.load()
    assert s.input_dimensions == 896 and "cloud" in s.labels
    vec = np.random.default_rng(0).normal(size=896).tolist()
    local = s.map_local("qwen3.5-4b-awq")
    assert local.label == "Qwen3.5-4B"
    assert s.score(vec, 0.05, local) == ("local", "Qwen3.5-4B")
    assert s.score(vec, 0.7, local)[0] in ("local", "cloud")
