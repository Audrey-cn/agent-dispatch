import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest


def execute(*args, data):
    env_dir = Path(__file__).resolve().parents[1] / "src"
    cmd = [
        sys.executable,
        "-I",
        "-S",
        "-c",
        "import sys,runpy; sys.path.insert(0,sys.argv.pop(1));runpy.run_module('feedback_lab',run_name='__main__')",
        str(env_dir),
        *args,
    ]
    proc = subprocess.run(cmd, input=data, capture_output=True, timeout=15)
    assert not proc.stderr
    return proc.returncode, json.loads(proc.stdout)


def test_generic_stdio_does_not_need_host():
    sample = (Path(__file__).resolve().parents[1] / "examples/review.json").read_bytes()
    code, result = execute("evaluate", data=sample)
    assert code == 1 and result["decision"] == "insufficient_evidence"
    fixture = json.loads(sample)
    fixture["cohort"] = "holdout"
    fixture["plan"]["independent"] = True
    sample_row = {"passed": True, "usage": 10, "elapsed_ms": 10}
    fixture["pairs"] = [{"baseline": sample_row, "candidate": sample_row}] * fixture["plan"][
        "min_pairs"
    ]
    fixture["safety"] = {"privacy": True, "permissions": True, "effects": True}
    plan = hashlib.sha256(
        json.dumps(fixture["plan"], sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    code, result = execute(
        "verify",
        "--candidate-sha256",
        fixture["candidate_sha256"],
        "--plan-sha256",
        plan,
        data=json.dumps(fixture).encode(),
    )
    assert code == 0 and result["decision"] == "eligible_for_review"
    assert (
        execute(
            "verify",
            "--candidate-sha256",
            "0" * 64,
            "--plan-sha256",
            plan,
            data=json.dumps(fixture).encode(),
        )[0]
        == 2
    )


@pytest.mark.parametrize("data", [b'{"x":"private","x":"private"}', b"\xff", b" " * 1048577])
def test_malformed_or_duplicate_input_is_not_echoed(data):
    assert execute("evaluate", data=data) == (2, {"error": "invalid_evaluation"})
