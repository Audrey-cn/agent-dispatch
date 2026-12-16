"""Inert, exact JSON checks. A subset can reject a candidate but cannot approve it."""

import hashlib
import json
from pathlib import Path
from typing import Any

from .http_api import _unique_fields
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json, read_regular

SCHEMA = "agent-dispatch.acceptance/v1"
_UNSET = object()


def _reject(_: str) -> None:
    raise ValueError


def _json(raw: str) -> Any:
    data = json.loads(
        raw, object_pairs_hook=_unique_fields, parse_float=_reject, parse_constant=_reject
    )
    # Reject isolated surrogate escapes. Compare canonical encodings, so booleans
    # never match integers, even inside a nested array or object.
    encode_json(data)
    return data


def _get(data: Any, path: list[str | int]) -> Any:
    for key in path:
        if type(key) is str and isinstance(data, dict):
            if key not in data:
                return _UNSET
            data = data[key]
        elif type(key) is int and isinstance(data, list):
            if key >= len(data):
                return _UNSET
            data = data[key]
        else:
            return _UNSET
    return data


def compile_contract(raw: bytes) -> str:
    try:
        if len(raw) > MAX_BRIEF_BYTES:
            raise ValueError
        spec = _json(raw.decode())
        if (
            not isinstance(spec, dict)
            or spec.keys() != {"schema", "checks"}
            or spec["schema"] != SCHEMA
            or not isinstance(spec["checks"], list)
            or not 1 <= len(spec["checks"]) <= 64
        ):
            raise ValueError
        paths: dict[tuple[str | int, ...], Any] = {}
        for check in spec["checks"]:
            if not isinstance(check, dict) or check.keys() != {"path", "equals"}:
                raise ValueError
            path = check["path"]
            if (
                not isinstance(path, list)
                or len(path) > 32
                or not all(
                    (type(k) is str and len(k) <= 128)
                    or (type(k) is int and 0 <= k < MAX_BRIEF_BYTES)
                    for k in path
                )
                or tuple(path) in paths
            ):
                raise ValueError
            paths[tuple(path)] = check["equals"]
        # Overlapping checks must agree. A parent cannot be both object and array.
        containers: dict[tuple[str | int, ...], type] = {}
        for path, value in paths.items():
            for i, key in enumerate(path):
                parent = path[:i]
                if containers.setdefault(parent, type(key)) is not type(key):
                    raise ValueError
                if parent in paths:
                    nested = _get(paths[parent], list(path[i:]))
                    if nested is _UNSET or encode_json(nested) != encode_json(value):
                        raise ValueError
        encoded = encode_json(spec)
        if len(encoded) > MAX_BRIEF_BYTES:
            raise ValueError
        return encoded.decode()
    except (RecursionError, ValueError, OverflowError):
        raise ValueError("invalid_acceptance") from None


def read_contract(path: Path | None) -> str | None:
    if path is None:
        return None
    return compile_contract(read_regular(path, MAX_BRIEF_BYTES, "invalid_acceptance"))


def summary(contract: str) -> dict[str, Any]:
    checks = json.loads(contract)["checks"]
    return {
        "schema": SCHEMA,
        "sha256": hashlib.sha256(contract.encode()).hexdigest(),
        "checks": len(checks),
        "complete": any(not c["path"] for c in checks),
    }


def verify(contract: str, artifact: str, *, row_hints: bool = False) -> dict[str, Any]:
    checks = json.loads(contract)["checks"]
    failed = []
    hints: dict[str, Any] = {}
    try:
        if len(artifact.encode()) > MAX_BRIEF_BYTES:
            raise ValueError
        parsed = _json(artifact)
        for n, check in enumerate(checks, 1):
            value = _get(parsed, check["path"])
            if value is _UNSET:
                failed.append({"check": n, "reason": "missing_path"})
            elif encode_json(value) != encode_json(check["equals"]):
                failed.append({"check": n, "reason": "value_mismatch"})
                expected = check["equals"]
                if (
                    row_hints
                    and not check["path"]
                    and isinstance(expected, list)
                    and isinstance(value, list)
                ):
                    # An insertion shifts later rows. Only point to individual
                    # positions if the candidate has the expected cardinality.
                    if len(expected) != len(value):
                        hints["length_mismatch"] = True
                    else:
                        rows = [
                            i
                            for i, (x, y) in enumerate(zip(expected, value, strict=True), 1)
                            if encode_json(x) != encode_json(y)
                        ]
                        hints.update(mismatch_rows=rows[:8], more_rows=len(rows) > 8)
    except (ValueError, RecursionError, OverflowError):
        failed = [{"reason": "invalid_json"}]
        hints = {}
    return {**summary(contract), "passed": not failed, "failed": failed, **hints}


def correction(evidence: str) -> str:
    # Never interpolate assertions, rejected output, tool data, paths or free text.
    failure = json.loads(evidence)["verification"]["failed"][0]
    code = failure["reason"]
    number = failure.get("check")
    if code == "invalid_json":
        return "\n\nCorrection: invalid_json. Return only the requested JSON, without Markdown."
    if code in ("missing_path", "value_mismatch") and type(number) is int and 1 <= number <= 64:
        return f"\n\nCorrection: check {number} failed ({code}). Recheck the original requirements and return only corrected JSON."
    raise ValueError("invalid_retry_evidence")
