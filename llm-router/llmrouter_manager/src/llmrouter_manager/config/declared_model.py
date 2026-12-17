# SPDX-License-Identifier: Apache-2.0
"""Facts the deployment declares about one upstream model, and those of the built-in KaLM."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class DeclaredModel:
    model_id: str
    kind: Literal["chat", "embedding"]
    context: int
    tokenizer: str
    dimensions: int | None = None
