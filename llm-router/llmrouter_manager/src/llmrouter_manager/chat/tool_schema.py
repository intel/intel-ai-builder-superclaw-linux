# SPDX-License-Identifier: Apache-2.0
"""Inline local ``$ref``s in tool parameter schemas before a request is forwarded.

Some serving stacks turn a model's native tool-call text (for example XML with one ``<item>`` element per array element)
back into JSON by reading the parameter schema, and do not follow ``$ref``. A parameter reached only through a reference
then loses its type: arrays come back as ``{"item": ...}`` objects and objects as JSON strings. Inlining gives such
parsers the types they need. Only schema positions are rewritten; data values (``const``, ``enum``, ``default``,
``examples``) are kept verbatim. The schema is forwarded unchanged whenever inlining could change what it accepts or
would make the request much larger: a recursive, non-local or unresolvable reference, a reference under a keyword this
module does not know, a validation keyword beside a reference that the definition also sets, or an expansion beyond
``MAX_GROWTH`` times the serialized size.
"""
from __future__ import annotations

import json
import logging
from typing import Any

from ..serving.log import LOGGER

_log = logging.getLogger(f"{LOGGER}.chat")

MAX_GROWTH = 4
_DEFINITIONS = frozenset({"$defs", "definitions"})
_SCHEMA = frozenset({"items", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties",
                     "contains", "propertyNames", "not", "if", "then", "else"})
_SCHEMA_LIST = frozenset({"anyOf", "oneOf", "allOf", "prefixItems"})
_SCHEMA_MAP = frozenset({"properties", "patternProperties", "dependentSchemas"}) | _DEFINITIONS
_DATA = frozenset({"const", "enum", "default", "examples"})
# Keywords that describe rather than validate: one beside a reference may replace the definition's.
_ANNOTATIONS = frozenset({"title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
                          "$comment"})


class _Unchanged(Exception):
    """The schema is forwarded as it is; the message is the reason."""


def inline_tool_schemas(tools: list[Any]) -> list[Any]:
    """Return ``tools`` with local references inlined in each function's ``parameters``; the input is not modified."""
    return [_inline_tool(tool) for tool in tools]


def _inline_tool(tool: Any) -> Any:
    function = tool.get("function") if isinstance(tool, dict) else None
    if not isinstance(function, dict):
        return tool
    parameters = function.get("parameters")
    if not isinstance(parameters, dict) or "$ref" not in json.dumps(parameters):
        return tool
    try:
        inlined = _inline(parameters)
    except _Unchanged as reason:
        _log.debug("tool_schema.inline_skipped tool=%s reason=%s", function.get("name"), reason)
        return tool
    if inlined is None:
        return tool
    return {**tool, "function": {**function, "parameters": inlined}}


def _contains_ref(node: Any) -> bool:
    if isinstance(node, list):
        return any(_contains_ref(item) for item in node)
    if isinstance(node, dict):
        return isinstance(node.get("$ref"), str) or any(_contains_ref(value) for value in node.values())
    return False


def _inline(root: dict[str, Any]) -> dict[str, Any] | None:
    """The inlined schema, or None when it has no reference at a schema position."""
    limit = MAX_GROWTH * len(json.dumps(root, ensure_ascii=False))
    budget = limit  # every node costs at least one serialized character, so this stops a blow-up early
    resolved = 0

    def resolve(ref: str) -> Any:
        if not ref.startswith("#/"):
            raise _Unchanged("non_local_ref")
        node: Any = root
        for part in ref[2:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            if isinstance(node, dict) and part in node:
                node = node[part]
            elif isinstance(node, list) and part.isdigit() and int(part) < len(node):
                node = node[int(part)]
            else:
                raise _Unchanged("unresolved_ref")
        return node

    def schema(node: Any, expanding: frozenset[str]) -> Any:
        nonlocal budget, resolved
        budget -= 1
        if budget < 0:
            raise _Unchanged("too_large")
        if not isinstance(node, dict):
            return node  # a boolean schema
        ref = node.get("$ref")
        rest = {key: keyword(key, value, expanding) for key, value in node.items() if key != "$ref"}
        if not isinstance(ref, str):
            return rest
        if ref in expanding:
            raise _Unchanged("recursive_ref")
        target = schema(resolve(ref), expanding | {ref})
        if not isinstance(target, dict):
            raise _Unchanged("unresolved_ref")
        if any(key in target and target[key] != value and key not in _ANNOTATIONS for key, value in rest.items()):
            raise _Unchanged("conflicting_sibling")
        resolved += 1
        return {**target, **rest}

    def keyword(key: str, value: Any, expanding: frozenset[str]) -> Any:
        if key in _SCHEMA_MAP and isinstance(value, dict):
            return {name: schema(sub, expanding) for name, sub in value.items()}
        if (key in _SCHEMA_LIST or key == "items") and isinstance(value, list):
            return [schema(sub, expanding) for sub in value]
        if key in _SCHEMA:
            return schema(value, expanding)
        if key not in _DATA and _contains_ref(value):
            raise _Unchanged("ref_in_unknown_keyword")
        return value

    inlined = schema({key: value for key, value in root.items() if key not in _DEFINITIONS}, frozenset())
    if not resolved:
        return None
    if len(json.dumps(inlined, ensure_ascii=False)) > limit:
        raise _Unchanged("too_large")
    return inlined
