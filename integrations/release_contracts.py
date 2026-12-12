"""Rebuild the candidate's portable JSON controls without contacting any provider."""

import json

from agent_dispatch.acceptance import SCHEMA, compile_contract, verify
from agent_dispatch.contract_tests import SUITE, check_suite
from agent_dispatch.private_files import encode_json
from agent_dispatch.task_grade import grade

# Distinguish unknowns, empty work, failed phases, and incompatible wire types.
TRAIN = [
    ("unmeasured", {"measured_tokens": None}, {"measured_tokens": 0}),
    ("no-calls", {"attempts": 0}, {"attempts": False}),
    ("bad-type", {"accepted": True}, {"accepted": 1}),
    ("empty-parts", {"parts": []}, {"parts": {}}),
    ("zero-cost", {"total_tokens": 0}, {}),
]
HOLDOUT = [
    ("reject-hidden", {"state": "failed"}, {"state": "failed", "artifact": "x"}),
    ("count-repair", {"repairs": 1, "attempts": 2}, {"repairs": 1, "attempts": 1}),
    ("unknown-saving", {"savings_verified": False}, {"savings_verified": None}),
]


def spec(row):
    name, positive, negative = row
    return dict(
        id=name,
        checks=[dict(path=[], equals=positive)],
        positive=[positive],
        negative=[negative],
    )


def task(row):
    name, good, bad = row
    text = (
        "Build one JSON verifier fixture. Return just the compact JSON object, starting with { "
        "and ending with }. Keys: id (string), checks (array with one object whose path is [] "
        "and equals is the good object), positive (array of the good object), negative "
        "(array of the bad object). Preserve types. "
        f"ID {name}. Good {encode_json(good).decode()}. Bad {encode_json(bad).decode()}."
    )
    contract = {"schema": SCHEMA, "checks": [{"path": [], "equals": spec(row)}]}
    check = compile_contract(encode_json(contract))
    shape = grade("fixtures", text, contract=check)
    if not shape["eligible"] or shape["complexity"] != "low":
        raise ValueError("fixture_shape_changed")
    return dict(id=name, type="fixtures", text=text, acceptance=contract)


def assemble(bodies, rows=HOLDOUT):
    cases = []
    for row, body in zip(rows, bodies, strict=True):
        check = compile_contract(encode_json(task(row)["acceptance"]))
        if not verify(check, body)["passed"]:
            raise ValueError("invalid_fixture")
        cases.append(json.loads(body))
    suite = dict(schema=SUITE, cases=cases)
    result = check_suite(suite)
    if not result["passed"] or result["review_only_cases"]:
        raise ValueError("fixture_suite_failed")
    return suite, result


def main():
    rows = TRAIN + HOLDOUT
    _, report = assemble([encode_json(spec(row)).decode() for row in rows], rows)
    print(
        json.dumps(
            dict(offline=True, checked=report["passed_cases"], sha256=report["suite_sha256"])
        )
    )


if __name__ == "__main__":
    main()
