"""Read-only bridge from paired research evidence to a specific starter pack."""

import re
from pathlib import Path
from typing import Any

from .pack_store import read_pack
from .packs import _decode, parse_pack


def review_pack(evidence: object, pack_path: Path, *, plan_sha256: str) -> dict[str, Any]:
    """Read a local candidate once, including any existing archive integrity checks."""
    return review_pack_bytes(evidence, read_pack(pack_path), plan_sha256=plan_sha256)


def review_pack_bytes(evidence: object, payload: bytes, *, plan_sha256: str) -> dict[str, Any]:
    """Recompute before manual review. A signer must reuse this exact immutable payload."""
    if type(plan_sha256) is not str or not re.fullmatch("[0-9a-f]{64}", plan_sha256):
        raise ValueError("invalid_review_plan")
    if type(payload) is not bytes:
        raise ValueError("invalid_pack")
    pack = parse_pack(payload)
    if pack.id != "starter":
        raise ValueError("release_identity_mismatch")
    # Normal imports intentionally preserve opaque extensions and skip optional
    # entries. A release review must cover everything being sent to clients.
    doc = _decode(payload)
    if pack.skipped or doc.get("extensions") or any(e.get("extensions") for e in doc["entries"]):
        raise ValueError("unsupported_review_pack")
    try:
        from feedback_lab.review import verify_review
    except ImportError:
        raise ValueError("feedback_lab_required") from None
    result = verify_review(evidence, pack.sha256, expected_plan_sha256=plan_sha256)
    # A separately installed evaluator must speak the exact release-review
    # protocol understood by this host. Never use a newer decision as approval.
    if (
        not isinstance(result, dict)
        or result.get("schema") != "feedback-lab.review/v1"
        or result.get("decision") != "eligible_for_review"
        or result.get("candidate_sha256") != pack.sha256
        or result.get("plan_sha256") != plan_sha256
        or type(result.get("evidence_sha256")) is not str
        or not re.fullmatch("[0-9a-f]{64}", result["evidence_sha256"])
    ):
        raise ValueError("invalid_review_receipt")
    return {
        "schema": "agent-dispatch.release-review/v1",
        "decision": result["decision"],
        "pack_sha256": pack.sha256,
        "revision": pack.revision,
        "plan_sha256": result["plan_sha256"],
        "evidence_sha256": result["evidence_sha256"],
        "signed": False,
        "activated": False,
    }
