"""Synthetic starter packs and single-use Ed25519 test keys. No external connections."""

import base64
import hashlib
import json
import os
import subprocess
import sys
from dataclasses import FrozenInstanceError
from pathlib import Path
from unittest.mock import Mock

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from agent_dispatch import pack_release
from agent_dispatch.pack_release import (
    MAX_RELEASE_BYTES,
    public_key,
    sign_release,
    validate_key,
    verify_release,
)
from agent_dispatch.packs import starter_pack
from agent_dispatch.preflight import MAX_CONTEXT_BYTES

DAY = 86400
ISSUED = 100
EXPIRES = 200
SCRIPT = Path(__file__).resolve().parents[1] / "integrations/sign_pack.py"


@pytest.fixture
def signer():
    return Ed25519PrivateKey.generate()


def starter(**changes):
    doc = {**starter_pack(), **changes}
    return (json.dumps(doc, indent=2, ensure_ascii=False) + "\r\n").encode()


def publish(signer, raw=None):
    return sign_release(
        starter() if raw is None else raw,
        signer.private_bytes_raw(),
        issued=ISSUED,
        expires=EXPIRES,
    )


def public(signer):
    return signer.public_key().public_bytes_raw().hex()


def canonical(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode("ascii")


def independently_signed(signer, payload, **changes):
    # Construct future or malformed envelopes without using the production encoder.
    data = {
        "schema": "agent-dispatch.stable/v1",
        "issued": ISSUED,
        "expires": EXPIRES,
        "sha256": hashlib.sha256(payload).hexdigest(),
        "payload": base64.b64encode(payload).decode(),
        **changes,
    }
    return canonical({**data, "signature": signer.sign(canonical(data)).hex()})


def test_signature_domain_and_payload_bytes(signer):
    raw = starter(extensions={"ignored": "opaque\n字节"})
    release = publish(signer, raw)
    assert release == independently_signed(signer, raw)
    assert public(signer) == public_key(signer.private_bytes_raw())
    got = verify_release(release, public(signer), now=ISSUED)
    assert got.payload == raw
    assert got.issued == ISSUED and got.expires == EXPIRES
    assert got.pack.id == "starter" and got.pack.sha256 == hashlib.sha256(raw).hexdigest()
    assert "opaque" not in repr(got)
    with pytest.raises(FrozenInstanceError):
        got.issued = 1
    # Whitespace and key order of the outer object do not affect the signed content.
    pretty = json.dumps(json.loads(release), indent=2).encode()
    assert verify_release(pretty, public(signer), now=EXPIRES - 1) == got
    assert verify_release(pretty, public(signer), now=None) == got


@pytest.mark.parametrize(
    "key", [None, 1, b"a" * 64, "a" * 63, "a" * 65, "A" * 64, "g" * 64, "a" * 63 + "\n"]
)
def test_public_pin_is_exact_lowercase_hex(key):
    with pytest.raises(ValueError, match="^invalid_update_key$"):
        validate_key(key)


@pytest.mark.parametrize("secret", [None, b"", b"0" * 31, b"a" * 33, "a" * 32, b"1" * 64])
def test_private_key_is_raw_seed_only(secret):
    with pytest.raises(ValueError, match="^invalid_signing_key$"):
        sign_release(starter(), secret, issued=ISSUED, expires=EXPIRES)


@pytest.mark.parametrize(
    "issued,expires",
    [
        (False, 1),
        (0, True),
        (-1, 10),
        (0, 0),
        (2, 1),
        (1, 1 + 31 * DAY + 1),
        (0, 2**64),
        ("100", 200),
        (None, 1),
    ],
)
def test_invalid_validity_windows_rejected_even_for_history(signer, issued, expires):
    with pytest.raises(ValueError, match="^invalid_release_window$"):
        sign_release(starter(), signer.private_bytes_raw(), issued=issued, expires=expires)
    raw = independently_signed(signer, starter(), issued=issued, expires=expires)
    with pytest.raises(ValueError, match="^invalid_release_window$"):
        verify_release(raw, public(signer), now=None)


def test_time_boundaries_and_largest_allowed_payload(signer):
    pack = starter().ljust(MAX_CONTEXT_BYTES)
    release = sign_release(pack, signer.private_bytes_raw(), issued=0, expires=31 * DAY)
    assert len(release) <= MAX_RELEASE_BYTES
    assert verify_release(release, public(signer), now=0).payload == pack
    for now, reason in [
        (ISSUED - 1, "release_not_yet_valid"),
        (EXPIRES, "release_expired"),
        (EXPIRES + 1, "release_expired"),
        (-1, "invalid_release_window"),
        (True, "invalid_release_window"),
        (ISSUED + 0.1, "invalid_release_window"),
    ]:
        with pytest.raises(ValueError, match=f"^{reason}$"):
            verify_release(publish(signer), public(signer), now=now)
    large = independently_signed(signer, pack + b" ")
    with pytest.raises(ValueError, match="^invalid_release$"):
        verify_release(large, public(signer), now=None)


def test_untrusted_fields_and_noncanonical_base64_rejected(signer):
    raw = publish(signer)
    doc = json.loads(raw)
    malformed = [
        {"schema": "agent-dispatch.stable/v2"},
        {"url": "https://private.invalid"},
        {"key": public(signer)},
        {"algorithm": "none"},
        {"issued": float(ISSUED)},
        {"expires": float("nan")},
        {"signature": "A" * 128},
        {"signature": "a" * 127},
        {"sha256": "a" * 65},
        {"payload": []},
        {"payload": "中文"},
        {"payload": ""},
        {"payload": "a==="},
        {"payload": "Zg==\n"},
        {"payload": "Zh=="},  # nonzero padding bits
    ]
    for changes in malformed:
        with pytest.raises(ValueError, match="^invalid_release$"):
            verify_release(json.dumps({**doc, **changes}).encode(), public(signer), now=None)
    for data in (
        raw[1:],
        raw + b"\xff",
        raw.decode(),
        None,
        b"",
        b"[]",
        b'{"issued":100,' + raw[1:],
        b"[" * 5000 + b"]" * 5000,
        raw.ljust(MAX_RELEASE_BYTES + 1),
        canonical({k: v for k, v in doc.items() if k != "signature"}),
    ):
        with pytest.raises(ValueError, match="^invalid_release$"):
            verify_release(data, public(signer), now=None)


def test_no_pack_processing_before_signature_and_hash(signer, monkeypatch):
    raw = publish(signer)
    doc = json.loads(raw)
    monkeypatch.setattr(pack_release, "parse_pack", lambda *_: pytest.fail("untrusted pack parsed"))
    changed = starter(revision=3)
    for edits in [
        {"issued": ISSUED - 1},
        {"expires": EXPIRES + 1},
        {"sha256": hashlib.sha256(changed).hexdigest()},
        {"signature": "0" * 128},
        {
            "payload": base64.b64encode(changed).decode(),
            "sha256": hashlib.sha256(changed).hexdigest(),
        },
    ]:
        with pytest.raises(ValueError, match="^release_signature_invalid$"):
            verify_release(canonical({**doc, **edits}), public(signer), now=None)
    with pytest.raises(ValueError, match="^release_signature_invalid$"):
        verify_release(raw, public(Ed25519PrivateKey.generate()), now=ISSUED)
    wrong_hash = independently_signed(signer, starter(), sha256="0" * 64)
    with pytest.raises(ValueError, match="^release_checksum_mismatch$"):
        verify_release(wrong_hash, public(signer), now=None)


def test_sign_and_verify_require_known_pack_identity_and_capabilities(signer):
    for payload, code in [
        (starter(id="different"), "release_identity_mismatch"),
        (starter(requires=["future.v2"]), "unsupported_pack_requirements"),
        (
            starter(
                entries=[
                    {"kind": "future", "id": "maybe", "version": 3, "required": True, "data": {}}
                ]
            ),
            "unsupported_required_entry",
        ),
        (b'{"id":"private","id":"starter"}', "invalid_pack"),
    ]:
        with pytest.raises(ValueError, match=f"^{code}$"):
            publish(signer, payload)
        with pytest.raises(ValueError, match=f"^{code}$"):
            verify_release(independently_signed(signer, payload), public(signer), now=ISSUED)
    with pytest.raises(ValueError, match="^invalid_pack$"):
        publish(signer, "invalid")
    future = starter(
        entries=[{"kind": "future", "id": "maybe", "version": 3, "required": False, "data": {}}]
    )
    release = verify_release(publish(signer, future), public(signer), now=ISSUED)
    assert release.payload == future and release.pack.skipped[0]["reason"] == "unsupported_feature"


def test_missing_extra_is_lazy_and_never_skips_verification(signer, monkeypatch):
    raw = publish(signer)
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.asymmetric.ed25519", None)
    validate_key(public(signer))
    with pytest.raises(ValueError, match="^updates_extra_required$"):
        verify_release(raw, public(signer), now=None)
    with pytest.raises(ValueError, match="^updates_extra_required$"):
        publish(signer)
    code = (
        "import sys; import agent_dispatch.pack_release; "
        "assert not any(k.startswith('cryptography') for k in sys.modules)"
    )
    subprocess.run([sys.executable, "-c", code], timeout=10, check=True)


def test_crypto_backend_failures_hide_private_data(signer, monkeypatch):
    secret = signer.private_bytes_raw()
    private = Mock()
    monkeypatch.setattr(pack_release, "_crypto", lambda: (private, None))
    backend_error = RuntimeError(secret.hex())
    private.from_private_bytes.side_effect = backend_error
    with pytest.raises(ValueError, match="^invalid_signing_key$"):
        public_key(secret)
    private.from_private_bytes.side_effect = None
    key = private.from_private_bytes.return_value
    key.public_key.side_effect = key.sign.side_effect = backend_error
    with pytest.raises(ValueError, match="^invalid_signing_key$"):
        public_key(secret)
    with pytest.raises(ValueError, match="^release_signing_failed$"):
        publish(signer)


def test_signing_cli_argument_errors_do_not_echo_values():
    result = subprocess.run(
        [sys.executable, str(SCRIPT), "pack", "--expires", "private-input"],
        timeout=10,
        capture_output=True,
    )
    assert result.returncode == 2 and not result.stdout
    assert json.loads(result.stderr) == {"error": "invalid_sign_arguments"}


@pytest.mark.skipif(os.name != "posix", reason="POSIX signing-key permissions")
def test_offline_tool_requires_private_key_and_creates_new_file_only(signer, tmp_path):
    pack = tmp_path / "pack.json"
    pack.write_bytes(starter())
    private = tmp_path / "private-key"
    secret = signer.private_bytes_raw()
    output = tmp_path / "release"
    args = [
        sys.executable,
        str(SCRIPT),
        str(pack),
        "--expires",
        str(EXPIRES),
        "--issued",
        str(ISSUED),
        "--output",
        str(output),
        "--key-file",
    ]

    def invoke(path, error=None):
        run = subprocess.run([*args, str(path)], timeout=10, capture_output=True)
        for value in (
            secret,
            secret.hex().encode(),
            base64.b64encode(secret),
            str(private).encode(),
        ):
            assert value not in run.stderr + run.stdout
        if error:
            assert run.returncode == 2 and not run.stdout
            assert json.loads(run.stderr) == {"error": error}
            return
        assert run.returncode == 0 and not run.stderr
        return json.loads(run.stdout)

    fd = os.open(private, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(secret)
    private.chmod(0o644)
    invoke(private, "invalid_signing_key_file")
    private.chmod(0o400)
    linked = tmp_path / "link"
    linked.symlink_to(private)
    invoke(linked, "invalid_signing_key_file")
    pipe = tmp_path / "pipe"
    os.mkfifo(pipe)
    invoke(pipe, "invalid_signing_key_file")
    invoke(pack, "invalid_signing_key_file")
    invoke(tmp_path / "missing", "invalid_signing_key_file")
    assert not output.exists()
    result = invoke(private)
    assert result["public_key"] == public(signer)
    assert result["public_key_sha256"] == hashlib.sha256(bytes.fromhex(public(signer))).hexdigest()
    old = output.read_bytes()
    assert old == publish(signer)
    assert result["pack_sha256"] == verify_release(old, public(signer), now=ISSUED).pack.sha256
    assert private.read_bytes() == secret and not output.stat().st_mode & 0o077
    pack.write_bytes(starter(revision=2))
    invoke(private, "output_exists")
    assert output.read_bytes() == old
