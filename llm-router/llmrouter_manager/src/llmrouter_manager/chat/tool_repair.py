# SPDX-License-Identifier: Apache-2.0
"""Conservative, single-user local tool-argument repair without another model request."""
from __future__ import annotations

import json
import re
from typing import Any

_INTEGER = re.compile(r"^[+-]?[0-9]+$")


_SMART_QUOTE_MAP = str.maketrans(
    {
        "“": '"',
        "”": '"',
        "‘": "'",
        "’": "'",
        "„": '"',
        "‚": "'",
    }
)


def _coerce_smart_quotes(s: str) -> str:
    return s.translate(_SMART_QUOTE_MAP)


def _strip_trailing_commas(s: str) -> str:
    return re.sub(r",\s*([}\]])", r"\1", s)


def _try_close_brackets(s: str) -> str | None:
    """Best-effort: if the string is short by closing brackets, append
    them. Returns the patched string or None if no patch attempted."""
    open_curly = s.count("{")
    close_curly = s.count("}")
    open_square = s.count("[")
    close_square = s.count("]")
    if open_curly == close_curly and open_square == close_square:
        return None
    patched = s
    if patched.rstrip().endswith(","):
        patched = patched.rstrip().rstrip(",")
    if open_square > close_square:
        # Strip any trailing partial string (unterminated "..." at the end).
        patched = re.sub(r',\s*"[^"]*$', "", patched)
        patched += "]" * (open_square - close_square)
    if open_curly > close_curly:
        patched += "}" * (open_curly - close_curly)
    return patched


def _repair_json_args(raw: str) -> tuple[str, bool]:
    """Return ``(repaired, repaired_changed)``. Apply smart-quote
    normalisation, trailing-comma removal, and best-effort bracket
    completion. Validation is the caller's responsibility — this only
    cleans common shapes."""
    if not isinstance(raw, str) or not raw:
        return raw, False
    repaired = raw
    if any(ch in repaired for ch in "“”‘’„‚"):
        repaired = _coerce_smart_quotes(repaired)
    if "," in repaired:
        repaired = _strip_trailing_commas(repaired)
    patched = _try_close_brackets(repaired)
    if patched is not None:
        repaired = patched
    return repaired, repaired != raw


def _parse_or_repair_args(raw: str) -> tuple[Any, bool, str | None]:
    """Try ``json.loads`` on raw. On failure, run :func:`_repair_json_args`
    and try again. Returns ``(parsed_or_None, was_repaired, error_or_None)``."""
    if not isinstance(raw, str):
        return None, False, "arguments not a string"
    try:
        return json.loads(raw), False, None
    except json.JSONDecodeError:
        pass
    repaired, changed = _repair_json_args(raw)
    if not changed:
        return None, False, "arguments not parseable, no repair applied"
    try:
        return json.loads(repaired), True, None
    except json.JSONDecodeError as exc:
        return None, True, f"arguments still not parseable after repair: {exc}"


def _properties(tools: list[Any]) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for tool in tools:
        if not isinstance(tool, dict) or not isinstance(tool.get("function"), dict):
            continue
        function = tool["function"]
        parameters = function.get("parameters")
        if not isinstance(function.get("name"), str) or not isinstance(parameters, dict):
            continue
        properties = parameters.get("properties")
        if isinstance(properties, dict):
            result[function["name"]] = properties
    return result


def _coerce_integers(args: dict[str, Any], properties: dict[str, Any]) -> bool:
    changed = False
    for key, value in args.items():
        spec = properties.get(key)
        if not isinstance(spec, dict) or spec.get("type") not in ("integer", "number"):
            continue
        if isinstance(value, str) and len(value.strip()) <= 20 and _INTEGER.fullmatch(value.strip()):
            args[key] = int(value.strip())
            changed = True
        elif isinstance(value, float) and value.is_integer():
            args[key] = int(value)
            changed = True
    return changed


def repair_completion(content: bytes, tools: list[Any], result: dict[str, Any]) -> bytes:
    """Repair known tools' JSON arguments only; leave unrepairable responses unchanged.

    Do not invent calls, remove calls, modify request messages or retry. A byte-identical response is returned
    when no repair was possible, preserving the normal upstream passthrough behavior.
    """
    properties = _properties(tools)
    if not properties:
        return content
    if not isinstance(result.get("choices"), list):
        return content
    changed = False
    for choice in result["choices"]:
        # A length stop means arguments may be truncated, not merely malformed. Never make a partial
        # file write or other side-effecting call executable by guessing its missing JSON suffix.
        if not isinstance(choice, dict) or choice.get("finish_reason") == "length" \
                or not isinstance(choice.get("message"), dict):
            continue
        calls = choice["message"].get("tool_calls")
        if not isinstance(calls, list):
            continue
        for call in calls:
            if not isinstance(call, dict) or not isinstance(call.get("function"), dict):
                continue
            function = call["function"]
            name = function.get("name")
            spec = properties.get(name) if isinstance(name, str) else None
            if spec is None:
                continue
            raw = function.get("arguments")
            parsed, repaired, error = _parse_or_repair_args(raw)
            if error is not None or not isinstance(parsed, dict):
                continue
            coerced = _coerce_integers(parsed, spec)
            if repaired or coerced:
                function["arguments"] = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
                changed = True
    return json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8") if changed else content
