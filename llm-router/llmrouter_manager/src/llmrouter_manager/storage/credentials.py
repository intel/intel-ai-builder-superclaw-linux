# SPDX-License-Identifier: Apache-2.0
"""Per-record AES-256-GCM encryption; the stable master key belongs to deployment, never the database."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import stat
from dataclasses import dataclass, field
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..errors import RouterError

CREDENTIAL_FORMAT = 1


def unavailable() -> RouterError:
    return RouterError("credentials_unavailable", "The upstream credential cannot be decrypted; restore the master "
                     "key or set a new credential", 424)


def address_digest(base_url: str) -> str:
    return hashlib.sha256(base_url.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class CredentialBinding:
    owner: str
    upstream_id: str
    managed_by: str
    protocol: str
    base_url_digest: str

    def aad(self) -> bytes:
        return json.dumps(["superclaw-lrm-credential", CREDENTIAL_FORMAT, self.owner, self.upstream_id,
                           self.managed_by, self.protocol, self.base_url_digest],
                          separators=(",", ":")).encode("utf-8")


@dataclass(frozen=True)
class StoredCredential:
    binding: CredentialBinding
    # None means a record exists but cannot be decrypted, not an anonymous upstream.
    api_key: str | None = field(repr=False)


@dataclass(frozen=True)
class CredentialCipher:
    key_id: str
    _cipher: AESGCM = field(repr=False)

    @classmethod
    def from_file(cls, path: Path, forbidden_roots: tuple[Path, ...]) -> CredentialCipher:
        """Only fixed diagnostics escape this loader: paths and key file contents are never printed."""
        try:
            resolved = path.resolve(strict=True)
            if any(resolved.is_relative_to(root.resolve()) for root in forbidden_roots):
                raise ValueError("Master key must be outside the LRM data, home and workspace directories")
            fd = os.open(resolved, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > 128:
                    raise ValueError("Master key must be a regular base64 key file")
                if stat.S_IMODE(info.st_mode) & 0o077:
                    raise ValueError("Master key file must be accessible only to its owner")
                raw = base64.b64decode(source.read(128).strip(), validate=True)
            if len(raw) != 32:
                raise ValueError("Invalid master key length")
            return cls(hashlib.sha256(raw).hexdigest()[:16], AESGCM(raw))
        except (OSError, ValueError, RuntimeError):
            raise ValueError("LRM_SECRET_KEY_FILE must be a readable owner-only file containing a base64-encoded "
                             "32-byte key outside the LRM data, home and workspace directories") from None

    def encrypt(self, binding: CredentialBinding, api_key: str) -> tuple[bytes, bytes]:
        nonce = os.urandom(12)
        return nonce, self._cipher.encrypt(nonce, api_key.encode("utf-8"), binding.aad())

    def decrypt(self, binding: CredentialBinding, key_id: str, nonce: bytes, ciphertext: bytes) -> str | None:
        if key_id != self.key_id:
            return None
        try:
            return self._cipher.decrypt(nonce, ciphertext, binding.aad()).decode("utf-8")
        except (InvalidTag, ValueError, TypeError, UnicodeDecodeError):
            return None
