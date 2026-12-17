# SPDX-License-Identifier: Apache-2.0
from typing import Any

from pydantic import BaseModel, ValidationInfo


class RuntimeTurnRequestBase(BaseModel):
    """Preserve omission by default in JSON without changing the model schema."""

    def model_dump(self, *, mode: str = "python", **kwargs: Any) -> dict[str, Any]:
        if mode == "json":
            kwargs.setdefault("exclude_unset", True)
        return super().model_dump(mode=mode, **kwargs)

    def model_dump_json(self, **kwargs: Any) -> str:
        kwargs.setdefault("exclude_unset", True)
        return super().model_dump_json(**kwargs)


def reject_explicit_null(value: object, info: ValidationInfo) -> object:
    """An omitted field may default to None without admitting JSON null on the wire."""
    if value is None:
        raise ValueError(f"Omit {info.field_name} instead of sending null")
    return value
