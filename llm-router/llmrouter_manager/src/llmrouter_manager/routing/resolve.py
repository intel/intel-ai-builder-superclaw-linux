# SPDX-License-Identifier: Apache-2.0
"""Aliases, models and windows under the effective settings (§2.4, §2.5): the types one chat request is resolved to,
``model-info``, the settings view and the resolution itself."""
from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Literal, Mapping, Protocol

from contracts.lrm_instance_internal_model_info import LrmInstanceInternalModelInfo
from contracts.lrm_instance_model_settings_view import LrmInstanceModelSettingsView

from ..errors import RouterError
from ..storage.store import ModelSettings, SettingsState
from .scorer import Route

# Router policy; not part of the deployment configuration.
OUTPUT_RESERVE = 8192
SAFETY = 1024

LOCAL = "local-model"
CLOUD = "cloud-model"
AUTO = "auto"
ALIASES = (LOCAL, CLOUD, AUTO)


@dataclass(frozen=True)
class ModelRef:
    upstream_id: str
    model_id: str


@dataclass(frozen=True)
class Window:
    upstream_id: str
    model_id: str
    tokenizer: str
    context: int
    usable: int
    source: Literal["deployment", "user"]


@dataclass(frozen=True)
class ResolvedRequest:
    """Everything a forwarded request uses, fixed when the request is admitted.

    For auto, ``routed_alias`` stays ``auto`` until ``with_route`` applies the per-request decision.
    """
    config_revision: int
    model: ModelRef
    window: Window
    routed_alias: str
    candidates: tuple[ModelRef, ModelRef] | None = None

    def with_route(self, route: Literal["local", "cloud"]) -> ResolvedRequest:
        """Auto keeps reporting its advertised window (the smaller usable window) so OpenCode's
        compaction threshold does not change with each decision; the selected model fits within it."""
        assert self.candidates is not None  # only resolve() for auto sets candidates
        local, cloud = self.candidates
        return replace(self, model=local if route == "local" else cloud,
                       routed_alias=LOCAL if route == "local" else CLOUD, candidates=None)


LOCAL_UPSTREAM_ID = "local"
MAX_OUTPUT = 32768


def max_output(context: int) -> int:
    """Largest generation request for a window, independent of the input reserve and clear of the safety margin."""
    return min(MAX_OUTPUT, context - SAFETY)


@dataclass(frozen=True)
class AliasState:
    alias: str
    status: str
    model: ModelRef | None
    window: Window | None


class Upstreams(Protocol):
    """The configured upstreams as resolution sees them."""

    def has(self, upstream_id: str) -> bool: ...

    def window(self, ref: ModelRef) -> Window | None: ...


def _role_state(alias: str, ref: ModelRef | None, upstreams: Upstreams) -> AliasState:
    if ref is None:
        return AliasState(alias, "model_not_configured", None, None)
    if not upstreams.has(ref.upstream_id):
        return AliasState(alias, "upstream_not_configured", ref, None)
    window = upstreams.window(ref)
    return AliasState(alias, "context_window_unknown" if window is None else "ready", ref, window)


def alias_states(settings: ModelSettings, upstreams: Upstreams) -> dict[str, AliasState]:
    """auto is configured once both models are; the KaLM probe is checked per request (§2.4)."""
    local_ref = None if settings.local_model_id is None else ModelRef(LOCAL_UPSTREAM_ID, settings.local_model_id)
    cloud_ref = None if settings.cloud is None else ModelRef(settings.cloud.provider_id, settings.cloud.model_id)
    local = _role_state(LOCAL, local_ref, upstreams)
    cloud = _role_state(CLOUD, cloud_ref, upstreams)
    if local.model is None or cloud.model is None:
        auto = AliasState(AUTO, "auto_route_not_configured", None, None)
    elif local.window is None or cloud.window is None:
        auto = AliasState(AUTO, cloud.status if local.status == "ready" else local.status, None, None)
    else:
        # auto reports the smaller usable window so OpenCode's compaction threshold does not change with each
        # routing decision; ties report local.
        slot = local if local.window.usable <= cloud.window.usable else cloud
        auto = AliasState(AUTO, "ready", slot.model, slot.window)
    return {LOCAL: local, CLOUD: cloud, AUTO: auto}


@dataclass(frozen=True)
class Resolution:
    """What one chat request uses, fixed from one effective-settings snapshot."""
    request: ResolvedRequest
    # Every model the alias may be served by: both for auto, the selected one otherwise.
    windows: Mapping[Route, Window]
    routing_balance: float
    # The local model when the alias may be served by it.
    local: ModelRef | None


def _raise_for(state: AliasState) -> None:
    """The chat error for each ``model-info`` status, so both report the same condition (§4.3)."""
    if state.status == "model_not_configured":
        raise RouterError("model_not_configured", f"No model is configured for {state.alias}", 424)
    if state.status == "auto_route_not_configured":
        raise RouterError("auto_route_not_configured", "auto requires both local and cloud models", 424)
    if state.status == "upstream_not_configured":
        raise RouterError("provider_not_configured",
                        f"The upstream of the {state.alias} model is not configured", 424)
    if state.status == "context_window_unknown":
        raise RouterError("context_window_unknown", f"The context window for {state.alias} is unknown", 503)


def resolve(state: SettingsState, upstreams: Upstreams, alias: str) -> Resolution:
    states = alias_states(state.effective, upstreams)
    target = states[alias]
    _raise_for(target)

    def window(s: AliasState) -> Window:
        assert s.window is not None  # every reachable role is "ready"
        return s.window

    local, cloud = states[LOCAL].model, states[CLOUD].model
    model = target.model
    assert model is not None  # status "ready"
    if alias == AUTO:
        assert local is not None and cloud is not None  # auto "ready" requires both
        request = ResolvedRequest(state.effective_revision, model, window(target), AUTO, (local, cloud))
        windows: dict[Route, Window] = {"local": window(states[LOCAL]), "cloud": window(states[CLOUD])}
    else:
        request = ResolvedRequest(state.effective_revision, model, window(target), alias)
        windows = {"local" if alias == LOCAL else "cloud": window(target)}
    return Resolution(request, windows, state.effective.routing_balance, local if alias != CLOUD else None)


def _efforts(settings: ModelSettings, state: AliasState) -> tuple[str | None, list[str] | None]:
    """The default effort and the available efforts of a ready local or cloud alias; none for auto (§ reasoning)."""
    if state.status != "ready" or state.alias == AUTO:
        return None, None
    role = "local" if state.alias == LOCAL else "cloud"
    return settings.effort(role), settings.efforts(role)


def settings_view(state: SettingsState, upstreams: Upstreams) -> LrmInstanceModelSettingsView:
    """Public form data and alias contexts use one settings and one upstream snapshot, without probes."""
    states = alias_states(state.effective, upstreams)

    def alias(s: AliasState) -> dict[str, object]:
        effort, efforts = _efforts(state.effective, s)
        return {"alias": s.alias, "status": s.status, "context": None if s.window is None else s.window.context,
                "reasoning_effort": effort, "reasoning_efforts": efforts}

    return LrmInstanceModelSettingsView.model_validate({
        "saved": state.saved.view(), "effective": state.effective.view(), "pending": state.pending,
        "aliases": [alias(states[a]) for a in ALIASES],
    })


def model_info(state: SettingsState, upstreams: Upstreams) -> LrmInstanceInternalModelInfo:
    def window(w: Window | None) -> dict[str, object] | None:
        if w is None:
            return None
        return {"upstream_id": w.upstream_id, "model_id": w.model_id, "tokenizer": w.tokenizer,
                "context": w.context, "output_reserve": OUTPUT_RESERVE, "safety": SAFETY, "usable": w.usable,
                "max_output": max_output(w.context), "source": w.source}

    states = alias_states(state.effective, upstreams)
    # auto is left unknown: its two models may differ.
    vision = {LOCAL: state.effective.local_vision, CLOUD: state.effective.cloud_vision, AUTO: None}
    return LrmInstanceInternalModelInfo.model_validate({
        "contract_version": 1,
        "saved_revision": state.saved_revision,
        "effective_revision": state.effective_revision,
        "pending": state.pending,
        "aliases": [{
            "alias": s.alias,
            "status": s.status,
            "model": None if s.model is None else {"upstream_id": s.model.upstream_id, "model_id": s.model.model_id},
            "window": window(s.window),
            "vision": vision[s.alias] if s.status == "ready" else None,
            "reasoning_effort": _efforts(state.effective, s)[0],
            "reasoning_efforts": _efforts(state.effective, s)[1],
        } for s in (states[a] for a in ALIASES)],
    })
