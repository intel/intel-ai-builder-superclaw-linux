# SPDX-License-Identifier: Apache-2.0
"""Deployment configuration: the only source of upstreams, read once at startup (§2.2, §4.6)."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Literal, Mapping

from contracts.lrm_deployment_config import LrmDeploymentConfig
from pydantic import ValidationError

from ..routing.kalm import KALM
from ..routing.resolve import LOCAL_UPSTREAM_ID
from .declared_model import DeclaredModel


class DeploymentConfigError(ValueError):
    """The message names the failing location only; it never carries configuration values."""


# The wire protocol to the upstream (lrm-instance.ts); the local-model upstream is always openai_compatible.
UpstreamType = Literal["openai_compatible", "openai_chat", "openai_responses", "bedrock_converse"]


@dataclass(frozen=True)
class DefaultChatModel:
    context: int
    tokenizer: str


@dataclass(frozen=True)
class UpstreamConfig:
    upstream_id: str
    type: UpstreamType
    base_url: str
    display_name: str | None
    api_key_env: str | None
    models: Mapping[str, DeclaredModel]
    default_chat_model: DefaultChatModel | None


@dataclass(frozen=True)
class DeploymentConfig:
    local: UpstreamConfig | None
    cloud_providers: tuple[UpstreamConfig, ...]


EMPTY_DEPLOYMENT = DeploymentConfig(None, ())


def _models(raw: Mapping[str, Any]) -> Mapping[str, DeclaredModel]:
    return MappingProxyType({
        model_id: DeclaredModel(model_id, entry.kind, entry.context, entry.tokenizer, getattr(entry, "dimensions", None))
        for model_id, entry in raw.items()
    })


def _default(raw: Any) -> DefaultChatModel | None:
    return None if raw is None else DefaultChatModel(raw.context, raw.tokenizer)


def _location(error: Any, raw: Any) -> str:
    """Schema field names and positions only: object keys from the file (model IDs, unknown fields) are never shown."""
    loc = list(error["loc"])
    if error["type"] == "extra_forbidden":
        loc = loc[:-1]
    parts: list[str] = []
    node = raw
    for part in loc:
        if parts and parts[-1] == "models" and isinstance(node, dict) and part in node:
            parts[-1] = f"models[{list(node).index(part)}]"
        elif part != "[key]":
            parts.append(str(part))
        node = node.get(part) if isinstance(node, dict) else (
            node[part] if isinstance(node, list) and isinstance(part, int) and part < len(node) else None)
    return ".".join(parts) or "(root)"


def parse_deployment_config(raw: Any) -> DeploymentConfig:
    try:
        # JSON mode: strict validation accepts an enum field's value only from JSON input.
        parsed = LrmDeploymentConfig.model_validate_json(json.dumps(raw), strict=True)
    except ValidationError as exc:
        first = exc.errors(include_input=False, include_url=False)[0]
        message = "unknown field" if first["type"] == "extra_forbidden" else first["msg"]
        raise DeploymentConfigError(f"{_location(first, raw)}: {message}") from None
    local = None
    if parsed.local is not None:
        models = _models(parsed.local.models)
        if KALM.model_id in models:
            raise DeploymentConfigError(f"local.models[{list(models).index(KALM.model_id)}]: "
                                        "the routing embedding model is built in and cannot be declared")
        local = UpstreamConfig(LOCAL_UPSTREAM_ID, "openai_compatible", parsed.local.base_url, None,
                               parsed.local.api_key_env, models, _default(parsed.local.default_chat_model))
    clouds: list[UpstreamConfig] = []
    for index, provider in enumerate(parsed.cloud_providers or []):
        if provider.provider_id == LOCAL_UPSTREAM_ID:
            raise DeploymentConfigError(f"cloud_providers.{index}.provider_id: local is reserved")
        if any(c.upstream_id == provider.provider_id for c in clouds):
            raise DeploymentConfigError(f"cloud_providers.{index}.provider_id: must be unique")
        clouds.append(UpstreamConfig(provider.provider_id, provider.type.value, provider.base_url, provider.display_name,
                                     provider.api_key_env, _models(provider.models),
                                     _default(provider.default_chat_model)))
    return DeploymentConfig(local, tuple(clouds))


def load_deployment_config(path: Path) -> DeploymentConfig:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_reject_duplicates)
    except (OSError, UnicodeDecodeError) as exc:
        raise DeploymentConfigError(f"cannot read the file ({type(exc).__name__})") from None
    except json.JSONDecodeError as exc:
        raise DeploymentConfigError(f"invalid JSON at line {exc.lineno} column {exc.colno}") from None
    return parse_deployment_config(raw)


CLOUD_ENV_PROVIDER_ID = "cloud"


def _variable_names(upstream: str) -> tuple[str, str]:
    """The (URL, key) variable names defining one upstream: LRM_<UPSTREAM>_BASE_URL and LRM_<UPSTREAM>_API_KEY."""
    return f"LRM_{upstream}_BASE_URL", f"LRM_{upstream}_API_KEY"


LOCAL_VARIABLES = _variable_names("LOCAL")
CLOUD_VARIABLES = _variable_names("CLOUD")
UPSTREAM_VARIABLES = LOCAL_VARIABLES + CLOUD_VARIABLES
# Development default windows for environment- and API-defined upstreams (§2.5); not verified values.
LOCAL_DEFAULT_CHAT_MODEL = DefaultChatModel(65536, "unknown")
CLOUD_DEFAULT_CHAT_MODEL = DefaultChatModel(1048576, "unknown")


def _env_upstream(env: Mapping[str, str], base_var: str, key_var: str) -> dict[str, Any] | None:
    base_url = env.get(base_var) or None
    if base_url is None:
        if env.get(key_var):
            raise DeploymentConfigError(f"{key_var} is set without {base_var}")
        return None
    default = LOCAL_DEFAULT_CHAT_MODEL if base_var == LOCAL_VARIABLES[0] else CLOUD_DEFAULT_CHAT_MODEL
    raw: dict[str, Any] = {"base_url": base_url, "models": {},
                           "default_chat_model": {"context": default.context, "tokenizer": default.tokenizer}}
    if env.get(key_var):
        raw["api_key_env"] = key_var
    return raw


def deployment_from_env(env: Mapping[str, str]) -> DeploymentConfig:
    """Upstreams from URL and key variables when no deployment file is given; empty variables count as unset."""
    local = _env_upstream(env, *LOCAL_VARIABLES)
    cloud = _env_upstream(env, *CLOUD_VARIABLES)
    raw: dict[str, Any] = {"schema_version": 2}
    if local is not None:
        raw["local"] = local
    if cloud is not None:
        raw["cloud_providers"] = [{"provider_id": CLOUD_ENV_PROVIDER_ID, "type": "openai_compatible", **cloud}]
    try:
        return parse_deployment_config(raw)
    except DeploymentConfigError as exc:
        variable = (LOCAL_VARIABLES if str(exc).startswith("local.") else CLOUD_VARIABLES)[0]
        raise DeploymentConfigError(f"{variable}: invalid URL") from None


def load_upstream_sources(path: Path | None, env: Mapping[str, str]) -> DeploymentConfig:
    """The deployment file, or else the environment; using both is an error so only one source is ever in effect."""
    legacy = [name for name in ("LRM_EDGE_BASE_URL", "LRM_EDGE_API_KEY") if env.get(name)]
    if legacy:
        raise DeploymentConfigError(f"{', '.join(legacy)} is no longer supported; use LRM_LOCAL_* instead")
    if path is None:
        return deployment_from_env(env)
    conflicting = [name for name in UPSTREAM_VARIABLES if env.get(name)]
    if conflicting:
        raise DeploymentConfigError(f"--deployment-config cannot be combined with {', '.join(conflicting)}")
    try:
        return load_deployment_config(path)
    except DeploymentConfigError as exc:
        raise DeploymentConfigError(f"--deployment-config: {exc}") from None


def _reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise DeploymentConfigError("duplicate key in a JSON object")
        result[key] = value
    return result
