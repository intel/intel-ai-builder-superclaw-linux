# SPDX-License-Identifier: Apache-2.0
"""Model classes for loading routing pickles."""

from typing import Any

__all__ = ["LatentFactorModel", "LatentFactorModelWithCV", "ResidualBoostedLatentFactorModel"]


def __getattr__(name: str) -> Any:
    if name not in __all__:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    from . import latent_factor_model

    value = getattr(latent_factor_model, name)
    globals()[name] = value
    return value
