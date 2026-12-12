"""Offline controls for the same exact JSON comparison used on live tasks."""

import json
from pathlib import Path

import pytest

from agent_dispatch.acceptance import SCHEMA
from agent_dispatch.cli import main
from agent_dispatch.contract_tests import SUITE


def test_reference_corpus_is_offline(tmp_path, capsys):
    path = Path(__file__).resolve().parents[1] / "examples" / "contract-cases.json"
    project = tmp_path / "never"
    assert main(["--project", str(project), "check-acceptance", "--suite", str(path)]) == 0
    result = json.loads(capsys.readouterr().out)
    assert not project.exists()
    assert (
        result["suite_sha256"] == "b1ebcb70ad7772091461a12fc3852dbae34f26268179c466cfe8eb00befb6396"
    )
    assert result["passed_cases"] == len(result["cases"]) == 20
    assert result["review_only_cases"] == 15
    assert all(r["passed"] and r["positive"] == r["negative"] == 1 for r in result["cases"])


def test_check_contract_can_detect_both_error_types(tmp_path, capsys):
    def put(name, value):
        path = tmp_path / name
        path.write_text(json.dumps(value))
        return str(path)

    contract = put("rule", {"schema": SCHEMA, "checks": [{"path": ["k"], "equals": False}]})
    ok = put("ok", {"k": False})
    wrong = put("wrong", {"k": 0})
    extra = put("extra", {"k": False, "private": "not-for-report"})
    cmd = ["check-acceptance", "--contract", contract, "--positive", ok]
    assert main([*cmd, "--negative", wrong]) == 0
    capsys.readouterr()
    assert main([*cmd, "--positive", wrong, "--negative", extra]) == 1
    output = capsys.readouterr().out
    assert "not-for-report" not in output
    row = json.loads(output)["cases"][0]
    assert not row["complete"]
    assert [(f["reason"], f["sample"]) for f in row["failures"]] == [
        ("false_negative", 2),
        ("false_positive", 1),
    ]
    for args in (cmd, [*cmd, "--negative", ok], [*cmd, "--negative", wrong, "--negative", wrong]):
        assert main(args) == 2
        assert json.loads(capsys.readouterr().err) == {"error": "invalid_contract_suite"}


@pytest.mark.parametrize(
    "raw",
    [
        b'{"k":1,"k":2}',
        b"1.0",
        b"NaN",
        b"null trailing",
        b'"\xff"',
        b'"\\ud800"',
        b"[" * 125 + b"]" * 125,
        b"[" * 1100 + b"]" * 1100,
        b" " * 65536 + b"1",
    ],
)
def test_bad_control_cannot_pass_as_rejection(tmp_path, capsys, raw):
    for name, data in (
        ("ok", b"true"),
        ("bad", raw),
        ("rule", json.dumps({"schema": SCHEMA, "checks": [{"path": [], "equals": True}]}).encode()),
    ):
        (tmp_path / name).write_bytes(data)
    assert (
        main(
            [
                "check-acceptance",
                "--contract",
                str(tmp_path / "rule"),
                "--positive",
                str(tmp_path / "ok"),
                "--negative",
                str(tmp_path / "bad"),
            ]
        )
        == 2
    )
    assert json.loads(capsys.readouterr().err) == {"error": "invalid_contract_suite"}


@pytest.mark.parametrize(
    "change",
    [
        {"id": 7},
        {"positive": []},
        {"negative": [1] * 17},
        {"negative": [False]},
        {"checks": []},
        {"checks": [{"path": [-1], "equals": 1}]},
        {"private": "do-not-echo"},
    ],
)
def test_invalid_suites(tmp_path, capsys, change):
    item = {
        "id": "demo",
        "checks": [{"path": [], "equals": False}],
        "positive": [False],
        "negative": [0],
    }
    path = tmp_path / "inputs"
    for cases in ([], [{**item, **change}], [item, item]):
        path.write_text(json.dumps({"schema": SUITE, "cases": cases}))
        assert main(["check-acceptance", "--suite", str(path)]) == 2
        assert json.loads(capsys.readouterr().err) == {"error": "invalid_contract_suite"}
