# SPDX-License-Identifier: Apache-2.0
"""Latent-factor scoring over shared, read-only artefacts; every per-request input is an argument.

Mirrors the legacy ``LatentFactorRouter`` scoring and configured-local gating, without its mutable
``_perf_weight``/``_capability_scales`` or process-global local-model lookup. ``router_model_map.json``
classifies each trained label as local or cloud.
"""
from __future__ import annotations

import hashlib
import io
import json
import pickle
import sys
import threading
import types
import warnings
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Mapping, Sequence

import numpy as np

Route = Literal["local", "cloud"]

_ARTEFACTS = "latent_factor_artefacts.pkl"
_PCA = "pca_model.pkl"
# Pin the sizes and SHA-256 digests from the reviewed Git LFS pointers, not the configurable directory.
_APPROVED_ARTEFACTS = {
    _ARTEFACTS: (56_037_292, "74712e33f1db1634c0b8fab5e993c00e61656387dced30ee91c5ae03f3e05514"),
    _PCA: (5_107_295, "28f4e805538422f9dc22cb4f8039e4686bf9d601602694d2c7a4f9614c6a660e"),
}
_LABEL_MAP = "router_model_map.json"
_LFS_POINTER = b"version https://git-lfs.github.com/spec/"
_PACKAGE = Path(__file__).resolve().parent.parent
DEFAULT_ARTEFACT_DIR = _PACKAGE / "data"
_POOL_METADATA = _PACKAGE / "routing" / "auto_router" / "latentfactorrouter" / "pool_metadata.json"
_ROUTE_BY_ALIAS: Mapping[str, Route] = {"local-model": "local", "cloud-model": "cloud"}


class ScorerUnavailable(Exception):
    """The artefacts cannot be used; carries a short reason code safe for responses."""


class ScoringFailed(Exception):
    """A single scoring call failed; carries a short reason code safe for responses."""


# Commented-out blocks marked "Legacy (Windows single-instance)" come from the old LatentFactorRouter and are
# not part of llmrouter_arch_2.0: size-based local mapping with capability discount (``resolve_user_local``,
# never called there either) and cloud-label exclusion (``_EXCLUDED_CLOUD_MODELS``, an empty list).


@dataclass(frozen=True)
class LocalMapping:
    """The trained label standing in for the user's local model; None leaves every local label in play."""
    label: str | None
    # Legacy (Windows single-instance): capability discount from resolve_user_local.
    # scale: float = 1.0


# Legacy (Windows single-instance): size/family facts for resolve_user_local.
# @dataclass(frozen=True)
# class LocalLabel:
#     label: str
#     size_b: float
#     family: str


class LatentFactorScorer:
    def __init__(self, pca: Any, model: Any, labels: Sequence[str], routes: Mapping[str, Route],
                 local_labels: Sequence[str] = ()) -> None:
        # Legacy (Windows single-instance) parameters:
        #     excluded_clouds: Sequence[str] = (), capability_alpha: float = 0.3, cross_family_scale: float = 0.9
        self._pca = pca
        self._model = model
        self.labels = tuple(labels)
        if any(label not in routes for label in self.labels):
            raise ScorerUnavailable("router_label_unmapped")
        self._routes = dict(routes)
        self._locals = tuple(label for label in local_labels if label in self.labels)
        # Legacy (Windows single-instance):
        # self._excluded_clouds = frozenset(label.casefold() for label in excluded_clouds)
        # self._alpha = capability_alpha
        # self._cross_family_scale = cross_family_scale
        self.input_dimensions = int(pca.n_features_in_)

    @classmethod
    def load(cls, artefact_dir: Path = DEFAULT_ARTEFACT_DIR,
             pool_metadata: Path = _POOL_METADATA) -> LatentFactorScorer:
        """Load once at startup or first use; the result is shared read-only by all users."""
        paths = [artefact_dir / name for name in (_ARTEFACTS, _PCA, _LABEL_MAP)]
        if not all(p.is_file() for p in paths):
            raise ScorerUnavailable("router_artefacts_missing")
        try:
            # Deserialize the verified snapshots; reopening a path could load different bytes.
            bundle_bytes = _verified_artefact(paths[0])
            pca_bytes = _verified_artefact(paths[1])

            import joblib

            _install_pickle_aliases()
            bundle = pickle.load(io.BytesIO(bundle_bytes))
            with warnings.catch_warnings():
                # Minor scikit-learn version drift on the shipped PCA is expected and harmless.
                warnings.simplefilter("ignore")
                pca = joblib.load(io.BytesIO(pca_bytes))
            label_map = json.loads(paths[2].read_text(encoding="utf-8"))
            routes: dict[str, Route] = {label: _ROUTE_BY_ALIAS[alias] for label, alias in label_map.items() if alias in _ROUTE_BY_ALIAS}
            meta = json.loads(pool_metadata.read_text(encoding="utf-8"))
            local_labels = [str(e["label"]) for e in meta.get("locals", [])]
            # Legacy (Windows single-instance):
            # caps = meta.get("capability_scaling") or {}
            # locals_ = [LocalLabel(str(e["label"]), float(e["size_b"]), str(e["family"]).casefold())
            #            for e in meta.get("locals", [])]
            # excluded_clouds = meta.get("excluded_clouds", [])
            # capability_alpha = float(caps.get("alpha", 0.3))
            # cross_family_scale = float(caps.get("cross_family_scale", 0.9))
            return cls(pca, bundle["latent_model"], list(bundle["available_models"]), routes, local_labels)
        except ScorerUnavailable:
            raise
        except Exception:  # noqa: BLE001 - any unreadable artefact is the same operator-facing failure
            raise ScorerUnavailable("router_artefacts_invalid") from None

    def map_local(self, model_id: str) -> LocalMapping:
        """Legacy ``_match_local_alias``: case-insensitive exact match, then the longest prefix either way.
        No match leaves every local label in play."""
        wanted = model_id.casefold()
        for label in self._locals:
            if label.casefold() == wanted:
                return LocalMapping(label)
        prefixed = [label for label in self._locals
                    if wanted.startswith(label.casefold()) or label.casefold().startswith(wanted)]
        return LocalMapping(max(prefixed, key=len) if prefixed else None)

    # Legacy (Windows single-instance) resolve_user_local: the size-nearest trained label (ties go to the
    # larger), discounted below the pool and across families. Needs LocalLabel and LocalMapping.scale.
    # def map_local_by_size(self, size_b: float, family: str | None = None) -> LocalMapping:
    #     if not self._locals:
    #         return LocalMapping(None)
    #     entry = min(self._locals.values(), key=lambda e: (abs(e.size_b - size_b), -e.size_b))
    #     scale = 1.0
    #     if size_b < min(e.size_b for e in self._locals.values()):
    #         scale = min(1.0, max(size_b / entry.size_b, 1e-6) ** self._alpha)
    #     if family is not None and family.casefold() != entry.family:
    #         scale *= self._cross_family_scale
    #     return LocalMapping(entry.label, scale)

    def score(self, vector: Sequence[float], balance: float, local: LocalMapping) -> tuple[Route, str]:
        """``balance`` is the user's performance weight: 1 favours quality, 0 favours cost."""
        try:
            raw = np.asarray(vector, dtype=np.float32).reshape(1, -1)
            if raw.shape[1] != self.input_dimensions:
                raise ScoringFailed("embedding_dimension_mismatch")
            perf, cost = self._model.predict(self._pca.transform(raw))
            perf = np.array(perf, dtype=np.float64)
            cost = np.asarray(cost, dtype=np.float64)
            if perf.shape != (1, len(self.labels)) or cost.shape != perf.shape:
                raise ScoringFailed("router_predict_failed")
            # Legacy (Windows single-instance) capability discount:
            # if local.label is not None and local.scale < 1.0:
            #     perf[:, self.labels.index(local.label)] *= local.scale
            excluded = np.array([self._excluded(label, local) for label in self.labels], dtype=bool)
            if excluded.all():
                excluded[:] = False
            included = ~excluded
            p_max = perf[:, included].max(axis=1, keepdims=True) + 1e-12
            c_max = cost[:, included].max(axis=1, keepdims=True) + 1e-12
            scores = (balance * perf / p_max - (1.0 - balance) * cost / c_max)[0]
            scores[excluded] = -np.inf
            if not np.isfinite(scores[included]).any():
                raise ScoringFailed("router_predict_failed")
            label = self.labels[int(np.argmax(scores))]
        except ScoringFailed:
            raise
        except Exception:  # noqa: BLE001 - numeric failures inside PCA/predict
            raise ScoringFailed("router_predict_failed") from None
        return self._routes[label], label

    def _excluded(self, label: str, local: LocalMapping) -> bool:
        """Legacy ``_configured_excluded_models``: local labels other than the user's."""
        # Legacy (Windows single-instance) cloud-label exclusion:
        # if label.casefold() in self._excluded_clouds:
        #     return True
        return local.label is not None and label in self._locals and label != local.label


class ScorerLoader:
    """Loads the shared scorer at most once; a failed load stays failed until restart."""

    def __init__(self, load: Any) -> None:
        self._load = load
        self._lock = threading.Lock()
        self._result: LatentFactorScorer | ScorerUnavailable | None = None

    def get(self) -> LatentFactorScorer:
        with self._lock:
            result = self._result
            if result is None:
                try:
                    result = self._load()
                except ScorerUnavailable as exc:
                    result = exc
                except Exception:  # noqa: BLE001
                    result = ScorerUnavailable("router_artefacts_invalid")
                self._result = result
            if isinstance(result, ScorerUnavailable):
                raise result
            return result


def _verified_artefact(path: Path) -> bytes:
    size, digest = _APPROVED_ARTEFACTS[path.name]
    with path.open("rb") as f:
        data = f.read(size + 1)
    if data.startswith(_LFS_POINTER):
        raise ScorerUnavailable("router_artefacts_lfs_pointer")
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise ScorerUnavailable("router_artefacts_unverified")
    return data


def _install_pickle_aliases() -> None:
    """The shipped artefact pickles name the model class by legacy module paths."""
    from .auto_router import latentfactorrouter as package
    from .auto_router.latentfactorrouter import latent_factor_model as module

    sys.modules.setdefault("latentfactorrouter", package)
    sys.modules.setdefault("latentfactorrouter.latent_factor_model", module)
    sys.modules.setdefault("custom_routers", types.ModuleType("custom_routers"))
    sys.modules.setdefault("custom_routers.latentfactorrouter", package)
    sys.modules.setdefault("custom_routers.latentfactorrouter.latent_factor_model", module)
