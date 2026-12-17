# SPDX-License-Identifier: Apache-2.0
"""Image input tokens for admission, estimated from pixel size rather than the encoded bytes.

A vision model charges an image by its pixels: Qwen3-VL-family servers bill one token per 32x32 pixel patch
plus three markers, measured on 256x256 to 4000x3000 images. A model billed more densely (Qwen2.5-VL uses a
28-pixel grid) is under-counted, and the upstream's own overflow then takes the existing compaction path.
An image whose size cannot be read counts a flat 4096 tokens, above Qwen3-VL's bill for the largest image
OpenCode sends (3972 for 2000x2000).
"""
from __future__ import annotations

import base64
import binascii
import math
import struct
from typing import Any

IMAGE_PART_TYPES = frozenset({"image", "image_url", "input_image"})
# Every type the shared counter (``chat/tokens.py``) charges as a fixed-size modality part.
MEDIA_PART_TYPES = IMAGE_PART_TYPES | {"audio", "input_audio"}

_PATCH = 32
_MARKERS = 3
# Enough decoded bytes to reach a JPEG frame header behind a full 64 KiB EXIF segment.
_HEADER_BASE64_CHARS = 87_384


def _tokens(width: int, height: int) -> int:
    return math.ceil(width / _PATCH) * math.ceil(height / _PATCH) + _MARKERS


UNKNOWN_IMAGE_TOKENS = 4096


def _part_type(part: Any) -> str | None:
    kind = part.get("type") if isinstance(part, dict) else None
    return kind.strip().lower() if isinstance(kind, str) else None


def is_image_part(part: Any) -> bool:
    return _part_type(part) in IMAGE_PART_TYPES


def has_media_part(messages: Any) -> bool:
    return isinstance(messages, list) and any(
        _part_type(part) in MEDIA_PART_TYPES
        for message in messages if isinstance(message, dict) and isinstance(message.get("content"), list)
        for part in message["content"])


def _inline_data(part: dict[str, Any]) -> str | None:
    """The base64 payload of an inline image in the OpenAI (``image_url`` / ``input_image``) or Anthropic
    (``image.source``) shape; None for a remote URL or an unknown shape."""
    value: Any = part.get("image_url")
    if isinstance(value, dict):
        value = value.get("url")
    if isinstance(value, str):
        head, sep, data = value.partition(",")
        return data if sep and head.startswith("data:") and head.endswith(";base64") else None
    source = part.get("source")
    if isinstance(source, dict) and source.get("type") == "base64" and isinstance(source.get("data"), str):
        return str(source["data"])
    return None


def _jpeg_size(data: bytes) -> tuple[int, int] | None:
    i = 2
    while i + 9 <= len(data):
        if data[i] != 0xFF:
            return None
        marker = data[i + 1]
        if marker == 0xFF:
            i += 1
            continue
        if marker in (0x01, *range(0xD0, 0xD8)):
            i += 2
            continue
        (length,) = struct.unpack(">H", data[i + 2:i + 4])
        # SOF0-SOF15 carry the frame size; DHT (C4), JPG (C8) and DAC (CC) share the range but do not.
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack(">HH", data[i + 5:i + 9])
            return width, height
        i += 2 + length
    return None


def _webp_size(data: bytes) -> tuple[int, int] | None:
    chunk = data[12:16]
    if chunk == b"VP8X" and len(data) >= 30:
        return int.from_bytes(data[24:27], "little") + 1, int.from_bytes(data[27:30], "little") + 1
    if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
        bits = int.from_bytes(data[21:25], "little")
        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        width, height = struct.unpack("<HH", data[26:30])
        return width & 0x3FFF, height & 0x3FFF
    return None


def image_size(data: bytes) -> tuple[int, int] | None:
    """Pixel size from the header of a PNG, JPEG, GIF or WebP file; None for anything else."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR" and len(data) >= 24:
        width, height = struct.unpack(">II", data[16:24])
    elif data[:6] in (b"GIF87a", b"GIF89a") and len(data) >= 10:
        width, height = struct.unpack("<HH", data[6:10])
    elif data[:3] == b"\xff\xd8\xff":
        size = _jpeg_size(data)
        if size is None:
            return None
        width, height = size
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        size = _webp_size(data)
        if size is None:
            return None
        width, height = size
    else:
        return None
    return (width, height) if width > 0 and height > 0 else None


def image_part_tokens(part: dict[str, Any]) -> int:
    data = _inline_data(part)
    if data is None:
        return UNKNOWN_IMAGE_TOKENS
    head = data[:_HEADER_BASE64_CHARS]
    try:
        decoded = base64.b64decode(head[:len(head) - len(head) % 4])
    except (binascii.Error, ValueError):
        return UNKNOWN_IMAGE_TOKENS
    size = image_size(decoded)
    return UNKNOWN_IMAGE_TOKENS if size is None else _tokens(*size)
