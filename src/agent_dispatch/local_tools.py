"""Small deterministic transformations over the submitted UTF-8 snapshot only."""

import hashlib
import json
from decimal import Decimal

from .execution import Execution
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json

LOCAL_TYPES = ("count", "sha256", "json", "unique-lines")


def _unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError
    return data


def transform(kind: str, brief: str) -> Execution:
    try:
        if kind == "count":
            body = str(sum(bool(line.strip()) for line in brief.splitlines()))
        elif kind == "unique-lines":
            body = "\n".join(dict.fromkeys(brief.splitlines()))
        elif kind == "sha256":
            body = hashlib.sha256(brief.encode()).hexdigest()
        elif kind == "json":
            body = encode_json(json.loads(brief, object_pairs_hook=_unique)).decode()
        else:
            raise ValueError
        if len(body.encode()) > MAX_BRIEF_BYTES:
            return Execution(error="output_limit")
        return Execution(body, reported_success=True)
    except (ValueError, OverflowError, RecursionError):
        return Execution(error="invalid_local_input")


def verified(kind: str, brief: str, body: str) -> bool:
    try:
        if kind == "count":
            return body == str(len([s for s in brief.splitlines() if s.strip()]))
        if kind == "sha256":
            return hashlib.new("sha256", brief.encode()).hexdigest() == body
        if kind == "unique-lines":
            rows = brief.splitlines()
            first: dict[str, int] = {}
            for i, row in enumerate(rows):
                first.setdefault(row, i)
            return body == "\n".join(row for i, row in enumerate(rows) if first[row] == i)
        if kind == "json":
            candidate = json.loads(body, object_pairs_hook=_unique)
            original = json.loads(brief, object_pairs_hook=_unique)
            # Compact sorted encoding must match. Reject silent rounding of decimal literals.
            return encode_json(candidate) == encode_json(original) == body.encode() and json.loads(
                body, parse_float=Decimal
            ) == json.loads(brief, parse_float=Decimal)
    except (ValueError, ArithmeticError, RecursionError):
        return False
    return False
