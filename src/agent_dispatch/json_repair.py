"""Bounded, opt-in JSON formatting fixes. Never synthesize a field or a value."""

import hashlib
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from . import acceptance
from .preflight import MAX_BRIEF_BYTES

_SPACE = " \t\r\n"
_LIMIT = 8
_INVALID = "invalid_json_repair_evidence"


@dataclass(frozen=True)
class Repair:
    artifact: str
    evidence: dict[str, Any]
    verification: dict[str, Any]


def is_repaired(observation: Mapping[str, object] | None) -> bool:
    return observation is not None and isinstance(observation.get("json_repair"), dict)


def _candidate(raw: str) -> tuple[str, list[str]] | None:
    if len(raw.encode()) > MAX_BRIEF_BYTES:
        return None
    result = raw
    operations: list[str] = []
    trimmed = raw.strip(_SPACE)
    if trimmed.startswith("```"):
        header, _, body = trimmed.partition("\n")
        inner, newline, footer = body.rpartition("\n")
        if (
            header.rstrip(" \t\r").lower() not in ("```", "```json")
            or not newline
            or footer != "```"
        ):
            return None
        result = inner.removesuffix("\r")
        operations.append("remove_fence")

    # Locate trailing commas outside strings. Skip JSON whitespace only. Reject
    # [,] and {,} instead of turning a missing element into an empty container.
    quoted = escaped = False
    previous = ""
    removed: list[int] = []
    for index, char in enumerate(result):
        if quoted:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
                previous = char
            continue
        if char in _SPACE:
            continue
        if char == '"':
            quoted = True
        elif char == ",":
            end = index + 1
            while end < len(result) and result[end] in _SPACE:
                end += 1
            if end < len(result) and result[end] in "]}":
                if previous in "[{,:" or len(removed) >= _LIMIT:
                    return None
                removed.append(index)
        previous = char
    if removed:
        for index in reversed(removed):
            result = result[:index] + result[index + 1 :]
        operations.extend(["remove_trailing_comma"] * len(removed))
    return (result, operations) if operations else None


def repair(contract: str, raw: str) -> Repair | None:
    candidate = _candidate(raw)
    if candidate is None:
        return None
    artifact, operations = candidate
    proof = acceptance.verify(contract, artifact)
    if not proof["passed"] or not proof["complete"]:
        return None
    return Repair(
        artifact,
        dict(
            operations=operations,
            original_sha256=hashlib.sha256(raw.encode()).hexdigest(),
            repaired_sha256=hashlib.sha256(artifact.encode()).hexdigest(),
        ),
        proof,
    )


def preserve(db: sqlite3.Connection, attempt_id: str, raw: str) -> None:
    # Never put untrusted text in observations, receipts or reporting views.
    # Keep the source and the accepted artifact in the same transaction.
    db.execute(
        "CREATE TABLE IF NOT EXISTS json_repair_sources_v1("
        "attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), original TEXT NOT NULL)"
    )
    db.execute("INSERT INTO json_repair_sources_v1 VALUES (?,?)", (attempt_id, raw))


def has_source(db: sqlite3.Connection, attempt_id: str) -> bool:
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='json_repair_sources_v1'"
    ).fetchone():
        return False
    return (
        db.execute(
            "SELECT 1 FROM json_repair_sources_v1 WHERE attempt_id=?", (attempt_id,)
        ).fetchone()
        is not None
    )


def validate(
    db: sqlite3.Connection,
    attempt_id: str,
    contract: str,
    artifact: str,
    observation: dict[str, Any],
) -> None:
    """Reproduce the fix from private evidence before exposing the delivered result."""
    try:
        row = db.execute(
            "SELECT original FROM json_repair_sources_v1 WHERE attempt_id=?", (attempt_id,)
        ).fetchone()
    except sqlite3.Error:
        raise ValueError(_INVALID) from None
    fixed = repair(contract, row[0]) if row and isinstance(row[0], str) else None
    if (
        not fixed
        or fixed.artifact != artifact
        or fixed.evidence != observation.get("json_repair")
        or fixed.verification != observation.get("verification")
        or fixed.evidence["repaired_sha256"] != observation.get("artifact_sha256")
    ):
        raise ValueError(_INVALID)
