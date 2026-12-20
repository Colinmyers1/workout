"""AES-256-GCM encryption helpers matching `lib/crypto.ts` byte-for-byte.

Wire format:
- Key: 32 bytes from `GARMIN_TOKEN_ENCRYPTION_KEY` (44-char base64 or 64-char hex)
- IV: 12-byte nonce (base64-encoded in `iv`)
- Plaintext: compact UTF-8 JSON (`separators=(",", ":")`)
- Ciphertext: raw AES-256-GCM ciphertext bytes WITHOUT the trailing tag (base64)
- Auth tag: 16-byte GCM tag (base64-encoded in `authTag`)
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import re
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

KEY_BYTES = 32
IV_BYTES = 12
AUTH_TAG_BYTES = 16
MAX_CIPHERTEXT_BYTES = 65536
_MAX_CIPHERTEXT_B64_CHARS = ((MAX_CIPHERTEXT_BYTES + 2) // 3) * 4
_HEX_KEY_RE = re.compile(r"^[0-9a-fA-F]{64}$")


def parse_encryption_key(key_override: str | None = None) -> bytes:
    """Decode GARMIN_TOKEN_ENCRYPTION_KEY (64-char hex or base64) into 32 bytes."""
    raw = (
        key_override
        if key_override is not None
        else os.environ.get("GARMIN_TOKEN_ENCRYPTION_KEY", "")
    ).strip()
    if not raw:
        raise ValueError("GARMIN_TOKEN_ENCRYPTION_KEY is not configured")

    if _HEX_KEY_RE.match(raw):
        key = bytes.fromhex(raw)
    else:
        try:
            key = base64.b64decode(raw, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError(
                "GARMIN_TOKEN_ENCRYPTION_KEY must be valid base64 or 64-char hex"
            ) from exc

    if len(key) != KEY_BYTES:
        raise ValueError(
            f"GARMIN_TOKEN_ENCRYPTION_KEY must decode to {KEY_BYTES} bytes (got {len(key)})"
        )
    if not any(key):
        raise ValueError("GARMIN_TOKEN_ENCRYPTION_KEY must not be all zeros")
    return key


def _decode_b64_strict(value: str, field_name: str, *, max_chars: int | None = None) -> bytes:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{field_name} must be a non-empty base64 string")
    if max_chars is not None and len(value) > max_chars:
        raise ValueError(f"{field_name} exceeds maximum allowed size")
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"{field_name} is not valid base64") from exc


def encrypt_json(
    value: Any,
    key_override: str | None = None,
    iv_override: bytes | str | None = None,
) -> dict[str, str]:
    """Encrypt a JSON-serializable value using AES-256-GCM.

    Returns `{ "encryptedTokens": b64, "iv": b64, "authTag": b64 }` matching
    the Garmin sidecar wire format.
    """
    key = parse_encryption_key(key_override)

    if iv_override is None:
        iv = os.urandom(IV_BYTES)
    elif isinstance(iv_override, str):
        iv = _decode_b64_strict(iv_override, "iv", max_chars=32)
    else:
        iv = bytes(iv_override)

    if len(iv) != IV_BYTES:
        raise ValueError(f"AES-256-GCM IV must be {IV_BYTES} bytes (got {len(iv)})")

    plaintext = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode(
        "utf-8"
    )
    sealed = AESGCM(key).encrypt(iv, plaintext, None)
    ciphertext = sealed[:-AUTH_TAG_BYTES]
    auth_tag = sealed[-AUTH_TAG_BYTES:]

    return {
        "encryptedTokens": base64.b64encode(ciphertext).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
        "authTag": base64.b64encode(auth_tag).decode("ascii"),
    }


def encrypt_rotated_payload(
    value: Any,
    key_override: str | None = None,
    iv_override: bytes | str | None = None,
) -> dict[str, str]:
    """Encrypt a value using `lib/crypto.ts`'s `EncryptedPayload` field names.

    `lib/garmin-client.ts` reads `rotatedEncryptedTokens.{ciphertext,iv,authTag}`.
    """
    encrypted = encrypt_json(value, key_override=key_override, iv_override=iv_override)
    return {
        "ciphertext": encrypted["encryptedTokens"],
        "iv": encrypted["iv"],
        "authTag": encrypted["authTag"],
    }


def decrypt_json(
    payload: dict[str, Any],
    key_override: str | None = None,
) -> Any:
    """Decrypt an AES-256-GCM payload from either `{encryptedTokens, iv, authTag}`
    or `{ciphertext, iv, authTag}` format and return the parsed JSON value.
    """
    key = parse_encryption_key(key_override)

    ciphertext_b64 = payload.get("encryptedTokens")
    if ciphertext_b64 is None:
        ciphertext_b64 = payload.get("ciphertext")
    iv_b64 = payload.get("iv")
    auth_tag_b64 = payload.get("authTag")

    ciphertext = _decode_b64_strict(
        ciphertext_b64, "encryptedTokens", max_chars=_MAX_CIPHERTEXT_B64_CHARS
    )
    if len(ciphertext) > MAX_CIPHERTEXT_BYTES:
        raise ValueError(
            f"Ciphertext exceeds maximum allowed size of {MAX_CIPHERTEXT_BYTES} bytes"
        )
    iv = _decode_b64_strict(iv_b64, "iv", max_chars=32)
    auth_tag = _decode_b64_strict(auth_tag_b64, "authTag", max_chars=32)

    if len(iv) != IV_BYTES:
        raise ValueError(f"AES-256-GCM IV must be {IV_BYTES} bytes (got {len(iv)})")
    if len(auth_tag) != AUTH_TAG_BYTES:
        raise ValueError(
            f"AES-256-GCM authTag must be {AUTH_TAG_BYTES} bytes (got {len(auth_tag)})"
        )

    try:
        plaintext = AESGCM(key).decrypt(iv, ciphertext + auth_tag, None)
    except InvalidTag as exc:
        raise ValueError("AES-256-GCM authentication failed") from exc

    return json.loads(plaintext.decode("utf-8"))


def validate_encrypted_fields(encrypted_tokens: str, iv: str, auth_tag: str) -> None:
    """Validate base64 encoding, size cap, and GCM nonce/tag lengths without decrypting."""
    ciphertext = _decode_b64_strict(
        encrypted_tokens, "encryptedTokens", max_chars=_MAX_CIPHERTEXT_B64_CHARS
    )
    if len(ciphertext) > MAX_CIPHERTEXT_BYTES:
        raise ValueError(
            f"Ciphertext exceeds maximum allowed size of {MAX_CIPHERTEXT_BYTES} bytes"
        )
    iv_bytes = _decode_b64_strict(iv, "iv", max_chars=32)
    tag_bytes = _decode_b64_strict(auth_tag, "authTag", max_chars=32)

    if len(iv_bytes) != IV_BYTES:
        raise ValueError(f"AES-256-GCM IV must be {IV_BYTES} bytes (got {len(iv_bytes)})")
    if len(tag_bytes) != AUTH_TAG_BYTES:
        raise ValueError(
            f"AES-256-GCM authTag must be {AUTH_TAG_BYTES} bytes (got {len(tag_bytes)})"
        )
