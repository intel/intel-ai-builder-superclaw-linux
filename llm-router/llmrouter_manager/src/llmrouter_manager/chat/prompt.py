# SPDX-License-Identifier: Apache-2.0
"""What the chat route does to a prompt before forwarding it: the generation limit, the prompt count with images
charged by pixel size, and the replacement of earlier images that do not fit."""
from __future__ import annotations

from typing import Any

from ..errors import RouterError
from ..routing.resolve import MAX_OUTPUT, SAFETY
from . import context_policy as policy
from .image_tokens import has_media_part, image_part_tokens, is_image_part
from .tokens import is_declared_family, request_token_len


def generation_limit(body: dict[str, Any]) -> tuple[str, int]:
    fields = [name for name in ("max_tokens", "max_completion_tokens") if name in body]
    if len(fields) > 1:
        raise RouterError("invalid_request", "Specify only one generation token limit", 400)
    field = fields[0] if fields else "max_tokens"
    requested = body.get(field, MAX_OUTPUT)
    if isinstance(requested, bool) or not isinstance(requested, int) or requested <= 0:
        raise RouterError("invalid_request", f"{field} must be a positive integer", 400)
    return field, min(requested, MAX_OUTPUT)


def cap_output_tokens(body: dict[str, Any], context: int, prompt_tokens: int) -> None:
    """Keep the input reserve independent; bound generation by the final physical model's headroom."""
    field, cap = generation_limit(body)
    remaining = context - SAFETY - prompt_tokens
    # Called after admission has considered compaction/escalation. Do not manufacture a one-token
    # completion or restore the full allowance when the final physical window is exhausted.
    if remaining <= 1:
        raise RouterError("context_compaction_exhausted",
                        "The selected model has insufficient output space after context recovery", 400)
    body[field] = min(cap, remaining)


def count_prompt(body: dict[str, Any], estimate: int | None, reach: int,
                  tokenizer: str | None = None) -> int:
    # The shared fast path treats serialized messages / 6 as a token lower bound and skips tokenization
    # when it exceeds every window. That is not a lower bound for structured content: inline image/audio
    # bytes are counted as modality tokens, not as the literal data URL. Keep the fast path for plain text.
    messages = body.get("messages", [])
    family = tokenizer if is_declared_family(tokenizer) else None
    if family is not None or any(
            isinstance(message, dict) and isinstance(message.get("content"), list) for message in messages):
        counted = count_structured(body, family)
        # OpenCode's estimate counts inline media bytes as text, so it is no bound once media is present.
        if has_media_part(messages):
            return counted
        floor = policy.cheap_floor(body)
        return max(counted, estimate if estimate is not None and estimate >= floor else 0)
    return policy.count_prompt(body, estimate, reach)


def count_structured(body: dict[str, Any], family: str | None) -> int:
    """The shared counter with each image part charged by its pixel size instead of a fixed constant."""
    images: list[dict[str, Any]] = []
    messages: list[Any] = []
    for message in body.get("messages", []):
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, list) and any(is_image_part(part) for part in content):
            images.extend(part for part in content if is_image_part(part))
            message = {**message, "content": [part for part in content if not is_image_part(part)]}
        messages.append(message)
    if not images:
        return request_token_len(body, family)
    return request_token_len({**body, "messages": messages}, family) + sum(map(image_part_tokens, images))


_REMOVED_IMAGE = "[An earlier image was removed to save context; read its file again if you need it.]"
# OpenCode moves a tool result's images into a synthetic user message that starts with this text.
_TOOL_MEDIA_PREFIX = "Attached media from tool result"


def has_image(message: Any) -> bool:
    content = message.get("content") if isinstance(message, dict) else None
    return isinstance(content, list) and any(is_image_part(part) for part in content)


def _current_turn_start(messages: list[Any]) -> int:
    """Index of the last user message the user wrote, skipping OpenCode's tool-media messages; 0 if none."""
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, list) and any(
                isinstance(part, dict) and isinstance(part.get("text"), str)
                and part["text"].startswith(_TOOL_MEDIA_PREFIX) for part in content):
            continue
        return index
    return 0


def _note_tokens(family: str | None) -> int:
    """What one ``_REMOVED_IMAGE`` part adds to a prompt; the counter sums content parts independently."""
    def tokens(content: list[Any]) -> int:
        return request_token_len({"messages": [{"role": "user", "content": content}]}, family)
    return tokens([{"type": "text", "text": _REMOVED_IMAGE}]) - tokens([])


def trim_earlier_images(body: dict[str, Any], family: str | None, usable: int, tokens: int) -> tuple[int, int]:
    """Replaces images before the current turn with a note, oldest first, until the prompt fits ``usable``.
    ``tokens`` is the prompt's ``count_structured`` count; since the counter sums parts independently, swapping
    an image for a note changes it by exactly their difference, so the prompt is never counted again.
    Mutates ``body["messages"]`` (a copy of the caller's list) and returns (prompt tokens, images removed)."""
    messages = list(body.get("messages", []))
    body["messages"] = messages
    note = _note_tokens(family)
    removed = 0
    for index in range(_current_turn_start(messages)):
        if tokens <= usable:
            break
        message = messages[index]
        if not has_image(message):
            continue
        content = list(message["content"])
        for position, part in enumerate(content):
            if tokens <= usable:
                break
            if is_image_part(part):
                content[position] = {"type": "text", "text": _REMOVED_IMAGE}
                tokens += note - image_part_tokens(part)
                removed += 1
        messages[index] = {**message, "content": content}
    return tokens, removed


def current_images_exceed(body: dict[str, Any], family: str | None, usable: int) -> bool:
    """True when the user's current message carries images and the system prompt, tools and that message alone do
    not fit. An overflow compaction replays only that message; the turn's tool calls and results after it go into
    the summary, so they never count here."""
    messages = body.get("messages", [])
    start = _current_turn_start(messages)
    if start >= len(messages) or not has_image(messages[start]):
        return False
    kept = [m for m in messages[:start] if isinstance(m, dict) and m.get("role") == "system"] + [messages[start]]
    return count_structured({**body, "messages": kept}, family) > usable
