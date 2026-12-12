"""One strict JSON request on stdin, one verdict on stdout. No file or network access."""

import argparse
import json
import sys
from typing import NoReturn

from .review import evaluate, verify_review


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise ValueError("invalid_arguments")


def _fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate_field")
    return result


def _read() -> object:
    limit = 1024 * 1024
    try:
        data = sys.stdin.buffer.read(limit + 1)
        if not data or len(data) > limit:
            raise ValueError
        return json.loads(data.decode("utf-8"), object_pairs_hook=_fields)
    except (ValueError, RecursionError, OSError):
        raise ValueError("invalid_evaluation") from None


def main() -> int:
    parser = _Parser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("evaluate")
    verify = actions.add_parser("verify", allow_abbrev=False)
    verify.add_argument("--candidate-sha256", required=True)
    verify.add_argument("--plan-sha256", required=True)
    try:
        args = parser.parse_args()
        evidence = _read()
        result = (
            evaluate(evidence)
            if args.action == "evaluate"
            else verify_review(
                evidence, args.candidate_sha256, expected_plan_sha256=args.plan_sha256
            )
        )
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0 if result["decision"] == "eligible_for_review" else 1


if __name__ == "__main__":
    raise SystemExit(main())
