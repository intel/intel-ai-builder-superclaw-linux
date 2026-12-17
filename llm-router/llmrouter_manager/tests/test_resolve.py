# SPDX-License-Identifier: Apache-2.0
"""Alias states under the effective settings, with fake upstreams."""
from __future__ import annotations

from dataclasses import dataclass, field

from llmrouter_manager.routing.resolve import (
    LOCAL_UPSTREAM_ID,
    ModelRef,
    Upstreams,
    Window,
    alias_states,
    model_info,
)
from llmrouter_manager.storage.store import CloudModel, ModelSettings, SettingsState


@dataclass
class FakeUpstreams:
    ids: set[str]
    windows: dict[ModelRef, Window] = field(default_factory=dict)

    def has(self, upstream_id: str) -> bool:
        return upstream_id in self.ids

    def window(self, ref: ModelRef) -> Window | None:
        return self.windows.get(ref)


def _window(upstream_id: str, model_id: str, context: int) -> Window:
    return Window(upstream_id, model_id, "org/tok", context, context - 8192 - 1024, "deployment")


LOCAL = ModelRef(LOCAL_UPSTREAM_ID, "qwen")
CLOUD = ModelRef("openai", "gpt")
BOTH = ModelSettings("qwen", CloudModel("openai", "gpt"), 0.7)


def _statuses(settings: ModelSettings, upstreams: Upstreams) -> list[str]:
    return [s.status for s in alias_states(settings, upstreams).values()]


def test_local_comes_from_local_and_cloud_from_its_provider() -> None:
    upstreams = FakeUpstreams({LOCAL_UPSTREAM_ID, "openai"}, {LOCAL: _window(LOCAL_UPSTREAM_ID, "qwen", 32768),
                                                  CLOUD: _window("openai", "gpt", 131072)})
    states = alias_states(BOTH, upstreams)
    assert [s.status for s in states.values()] == ["ready", "ready", "ready"]
    assert states["local-model"].model == LOCAL and states["cloud-model"].model == CLOUD
    assert states["auto"].model == LOCAL  # the smaller usable window


def test_auto_reports_the_smaller_window_and_local_on_a_tie() -> None:
    upstreams = FakeUpstreams({LOCAL_UPSTREAM_ID, "openai"}, {LOCAL: _window(LOCAL_UPSTREAM_ID, "qwen", 131072),
                                                  CLOUD: _window("openai", "gpt", 32768)})
    assert alias_states(BOTH, upstreams)["auto"].model == CLOUD
    upstreams.windows[CLOUD] = _window("openai", "gpt", 131072)
    assert alias_states(BOTH, upstreams)["auto"].model == LOCAL


def test_missing_upstream_and_unknown_window_are_distinct() -> None:
    upstreams = FakeUpstreams({LOCAL_UPSTREAM_ID}, {LOCAL: _window(LOCAL_UPSTREAM_ID, "qwen", 32768)})
    assert _statuses(BOTH, upstreams) == ["ready", "upstream_not_configured", "upstream_not_configured"]
    upstreams.ids.add("openai")
    assert _statuses(BOTH, upstreams) == ["ready", "context_window_unknown", "context_window_unknown"]
    assert _statuses(BOTH, FakeUpstreams(set())) == ["upstream_not_configured"] * 3


def test_auto_needs_both_models() -> None:
    upstreams = FakeUpstreams({LOCAL_UPSTREAM_ID}, {LOCAL: _window(LOCAL_UPSTREAM_ID, "qwen", 32768)})
    assert _statuses(ModelSettings("qwen", None, 0.7), upstreams) == \
        ["ready", "model_not_configured", "auto_route_not_configured"]


def test_auto_is_configured_without_regard_to_kalm() -> None:
    """KaLM is checked per request, so auto's window is known at startup regardless of the KaLM result."""
    upstreams = FakeUpstreams({LOCAL_UPSTREAM_ID, "openai"}, {LOCAL: _window(LOCAL_UPSTREAM_ID, "qwen", 32768),
                                                  CLOUD: _window("openai", "gpt", 131072)})
    for balance in (0.0, 0.7, 1.0):
        assert _statuses(ModelSettings("qwen", CloudModel("openai", "gpt"), balance), upstreams) == ["ready"] * 3


def test_model_info_uses_the_effective_copy() -> None:
    upstreams = FakeUpstreams({LOCAL_UPSTREAM_ID, "openai"}, {LOCAL: _window(LOCAL_UPSTREAM_ID, "qwen", 32768),
                                                  CLOUD: _window("openai", "gpt", 131072)})
    state = SettingsState(saved=BOTH, effective=ModelSettings(None, None, 0.7), saved_revision=2,
                          effective_revision=1)
    info = model_info(state, upstreams).model_dump(mode="json")
    assert info["pending"] is True and info["effective_revision"] == 1
    assert [a["status"] for a in info["aliases"]] == \
        ["model_not_configured", "model_not_configured", "auto_route_not_configured"]
    ready = model_info(SettingsState(BOTH, BOTH, 2, 2), upstreams).model_dump(mode="json")
    assert ready["pending"] is False
    assert ready["aliases"][0]["window"] == {
        "upstream_id": "local", "model_id": "qwen", "tokenizer": "org/tok", "context": 32768,
        "output_reserve": 8192, "safety": 1024, "usable": 23552, "max_output": 31744, "source": "deployment"}
