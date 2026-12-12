"""Validate positive and negative controls with the same verifier as live jobs."""

import argparse
import hashlib
from pathlib import Path
from typing import Any

from .acceptance import SCHEMA, _json, compile_contract, summary, verify
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json, read_regular
from .routing import identifier

SUITE = "agent-dispatch.contract-suite/v1"
_LIMIT = 1024 * 1024
_INVALID = "invalid_contract_suite"


def add_contract_tests(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    parser = commands.add_parser("check-acceptance", help="离线验证验收规则能否通过正例、拒绝反例")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--suite", type=Path, help="包含规则和正反例的 v1 测试集")
    source.add_argument("--contract", type=Path, help="待测的 v1 验收规则")
    for flag, label in (("positive", "应通过"), ("negative", "应拒绝")):
        parser.add_argument(
            "--" + flag, type=Path, action="append", help=f"{label}的 JSON 文件，可重复"
        )


def _read(path: Path, limit: int = MAX_BRIEF_BYTES) -> Any:
    return _json(read_regular(path, limit, _INVALID).decode())


def _inputs(args: argparse.Namespace) -> Any:
    if args.suite:
        if args.positive or args.negative:
            raise ValueError
        return _read(args.suite, _LIMIT)
    contract = compile_contract(read_regular(args.contract, MAX_BRIEF_BYTES, _INVALID))
    case: dict[str, Any] = {"id": "single", "checks": _json(contract)["checks"]}
    for name, paths in (("positive", args.positive), ("negative", args.negative)):
        if not paths or len(paths) > 16:
            raise ValueError
        case[name] = [_read(path) for path in paths]
    return {"schema": SUITE, "cases": [case]}


def _case(item: dict[str, Any], index: int) -> dict[str, Any]:
    contract = compile_contract(encode_json({"schema": SCHEMA, "checks": item["checks"]}))
    info = summary(contract)
    seen: set[bytes] = set()
    failures = []
    for name in ("positive", "negative"):
        samples = item[name]
        if not isinstance(samples, list) or not 1 <= len(samples) <= 16:
            raise ValueError
        for n, value in enumerate(samples, 1):
            raw = encode_json(value)
            if raw in seen or len(raw) > MAX_BRIEF_BYTES:
                raise ValueError
            seen.add(raw)
            result = verify(contract, raw.decode())
            if any(f["reason"] == "invalid_json" for f in result["failed"]):
                raise ValueError
            if result["passed"] != (name == "positive"):
                failures.append(
                    {
                        "sample": n,
                        "reason": "false_negative" if name == "positive" else "false_positive",
                        "failed": result["failed"],
                    }
                )
    return {
        "case": index,
        "contract_sha256": info["sha256"],
        "complete": info["complete"],
        "positive": len(item["positive"]),
        "negative": len(item["negative"]),
        "passed": not failures,
        "failures": failures,
    }


def _check_depth(value: Any, depth: int = 0) -> None:
    # JSON recursion limits differ across Python releases. Bound the canonical
    # suite in both input modes, including the envelope surrounding the examples.
    if isinstance(value, (list, dict)):
        if depth >= 128:
            raise ValueError
        for item in value.values() if isinstance(value, dict) else value:
            _check_depth(item, depth + 1)


def check_suite(suite: Any) -> dict[str, Any]:
    if (
        not isinstance(suite, dict)
        or suite.keys() != {"schema", "cases"}
        or suite["schema"] != SUITE
        or not isinstance(suite["cases"], list)
        or not 1 <= len(suite["cases"]) <= 64
    ):
        raise ValueError
    _check_depth(suite)
    encoded = encode_json(suite)
    if len(encoded) > _LIMIT:
        raise ValueError
    rows = []
    seen = set()
    for i, item in enumerate(suite["cases"], 1):
        if (
            not isinstance(item, dict)
            or item.keys() != {"id", "checks", "positive", "negative"}
            or not identifier(item["id"])
            or item["id"] in seen
        ):
            raise ValueError
        seen.add(item["id"])
        rows.append(_case(item, i))
    return {
        "schema": "agent-dispatch.contract-test-report/v1",
        "suite_sha256": hashlib.sha256(encoded).hexdigest(),
        "passed": all(row["passed"] for row in rows),
        "passed_cases": sum(row["passed"] for row in rows),
        "review_only_cases": sum(not row["complete"] for row in rows),
        "cases": rows,
    }


def contract_test_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "check-acceptance":
        return None
    try:
        result = check_suite(_inputs(args))
    except (ValueError, RecursionError, OverflowError):
        raise ValueError(_INVALID) from None
    return result, result["passed"]
