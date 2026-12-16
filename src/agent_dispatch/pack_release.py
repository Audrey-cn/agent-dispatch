"""Detached trust anchor for a single self-contained stable release of the starter pack."""

import base64
import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from .http_api import _unique_fields
from .packs import Pack, parse_pack
from .preflight import MAX_CONTEXT_BYTES
from .private_files import encode_json

if TYPE_CHECKING:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import (
        Ed25519PrivateKey,
        Ed25519PublicKey,
    )

MAX_RELEASE_BYTES = 2 * 1024 * 1024
SCHEMA = "agent-dispatch.stable/v1"
_FIELDS = {"schema", "issued", "expires", "sha256", "payload", "signature"}
_LIFETIME = 31 * 86400


@dataclass(frozen=True)
class Release:
    pack: Pack = field(repr=False)
    issued: int
    expires: int
    payload: bytes = field(repr=False)


def _crypto() -> tuple[type["Ed25519PrivateKey"], type["Ed25519PublicKey"]]:
    # Import only when signing or verifying, including when reopening a cached file.
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import (
            Ed25519PrivateKey,
            Ed25519PublicKey,
        )
    except (ImportError, OSError):
        raise ValueError("updates_extra_required") from None
    return Ed25519PrivateKey, Ed25519PublicKey


def _hex(value: object, size: int) -> bool:
    return (
        isinstance(value, str)
        and len(value) == size
        and re.fullmatch("[0-9a-f]+", value) is not None
    )


def validate_key(key: str) -> None:
    if not _hex(key, 64):
        raise ValueError("invalid_update_key")


def _window(issued: int, expires: int) -> None:
    if (
        type(issued) is not int
        or type(expires) is not int
        or not 0 <= issued < expires <= 2**63 - 1
        or expires - issued > _LIFETIME
    ):
        raise ValueError("invalid_release_window")


def _starter(raw: bytes) -> Pack:
    if not isinstance(raw, bytes):
        raise ValueError("invalid_pack")
    pack = parse_pack(raw)
    if pack.id != "starter":
        raise ValueError("release_identity_mismatch")
    return pack


def _private(secret: bytes) -> "Ed25519PrivateKey":
    if not isinstance(secret, bytes) or len(secret) != 32:
        raise ValueError("invalid_signing_key")
    private, _ = _crypto()
    try:
        return private.from_private_bytes(secret)
    except Exception:  # noqa: BLE001 - crypto backend error boundary
        raise ValueError("invalid_signing_key") from None


def public_key(secret: bytes) -> str:
    key = _private(secret)
    try:
        return key.public_key().public_bytes_raw().hex()
    except Exception:  # noqa: BLE001 - crypto backend error boundary
        raise ValueError("invalid_signing_key") from None


def sign_release(raw: bytes, secret: bytes, *, issued: int, expires: int) -> bytes:
    """Sign canonical JSON of all fields except signature, including the schema."""
    _window(issued, expires)
    pack = _starter(raw)
    document = {
        "schema": SCHEMA,
        "issued": issued,
        "expires": expires,
        "sha256": pack.sha256,
        "payload": base64.b64encode(raw).decode("ascii"),
    }
    key = _private(secret)
    try:
        signature = key.sign(encode_json(document)).hex()
    except Exception:  # noqa: BLE001 - crypto backend error boundary
        raise ValueError("release_signing_failed") from None
    return encode_json({**document, "signature": signature})


def _reject(_: str) -> None:
    raise ValueError


def verify_release(raw: bytes, key: str, *, now: int | None) -> Release:
    """Use now=None only to reread history. Signatures and structure are always checked."""
    validate_key(key)
    _, public = _crypto()
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_RELEASE_BYTES:
        raise ValueError("invalid_release")
    try:
        document = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_unique_fields,
            parse_float=_reject,
            parse_constant=_reject,
        )
    except (ValueError, RecursionError):
        raise ValueError("invalid_release") from None
    if (
        not isinstance(document, dict)
        or document.keys() != _FIELDS
        or document["schema"] != SCHEMA
        or not _hex(document["sha256"], 64)
        or not _hex(document["signature"], 128)
        or not isinstance(document["payload"], str)
    ):
        raise ValueError("invalid_release")
    issued, expires = document["issued"], document["expires"]
    _window(issued, expires)
    try:
        encoded = document["payload"].encode("ascii")
        payload = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise ValueError("invalid_release") from None
    if not 0 < len(payload) <= MAX_CONTEXT_BYTES or base64.b64encode(payload) != encoded:
        raise ValueError("invalid_release")
    signature = bytes.fromhex(document.pop("signature"))
    try:
        public.from_public_bytes(bytes.fromhex(key)).verify(signature, encode_json(document))
    except Exception:  # noqa: BLE001 - crypto backend error boundary
        raise ValueError("release_signature_invalid") from None
    if document["sha256"] != hashlib.sha256(payload).hexdigest():
        raise ValueError("release_checksum_mismatch")
    if now is not None:
        if type(now) is not int or now < 0:
            raise ValueError("invalid_release_window")
        if now < issued:
            raise ValueError("release_not_yet_valid")
        if now >= expires:
            raise ValueError("release_expired")
    return Release(_starter(payload), issued, expires, payload)
