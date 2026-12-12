"""Run only the fixed local reference driver, never a submitted program."""

import hashlib
import json
import runpy
import subprocess
import sys
from itertools import product
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch.acceptance import compile_contract, verify
from agent_dispatch.private_files import encode_json

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "engineering_delivery.py"
delivery = SimpleNamespace(**runpy.run_path(str(SCRIPT)))
BUNDLE = "5fe202cb9ec283c4709f41740e312b62e96918044a9226ba719800a8bdcdb5af"


def payload():
    return {
        row["id"]: json.dumps(row["acceptance"]["checks"][0]["equals"], indent=2)
        for row in delivery.parts()
    }


def run(path, *args, data=b"", rc=0):
    result = subprocess.run(
        [sys.executable, "-I", str(path), *args],
        input=data,
        capture_output=True,
        timeout=12,
    )
    assert result.returncode == rc, result.stderr
    assert not (result.stdout if rc else result.stderr)
    return json.loads(result.stderr if rc else result.stdout)


@pytest.fixture(scope="module")
def app(tmp_path_factory):
    root = tmp_path_factory.mktemp("delivery") / "app"
    reference = run(SCRIPT, "reference", root)
    assert reference["verify_mode"] == "local_reference"
    assert reference["bundle_sha256"] == BUNDLE
    return root


def test_frozen_inputs_and_independent_contracts():
    plan = run(SCRIPT, "plan")
    parts = plan["parts"]
    assert [p["id"] for p in parts] == ["fields", "metrics", "actions", "vectors"]
    assert hashlib.sha256(encode_json(parts)).hexdigest() == delivery.PARTS_SHA256
    assert plan["parts_sha256"] == delivery.PARTS_SHA256
    assert plan["bundle_sha256"] == BUNDLE
    for part, (key, raw) in product(parts, payload().items()):
        contract = compile_contract(encode_json(part["acceptance"]))
        checked = verify(contract, raw)
        assert checked["complete"] and checked["passed"] == (part["id"] == key)
    parts[0]["text"] = ""
    assert delivery.parts()[0]["text"]


def test_assembled_modules_match_the_reference_without_execution(app, tmp_path):
    supplied = tmp_path / "modules"
    supplied.mkdir()
    for key, raw in payload().items():
        (supplied / (key + ".json")).write_text(raw)
    out = tmp_path / "ready"
    built = run(SCRIPT, "assemble", supplied, out)
    assert built["bundle_sha256"] == BUNDLE
    assert built["verify_mode"] == "accepted_modules"
    assert not built["candidate_code_executed"]
    checked = run(SCRIPT, "verify", out)
    assert checked["verify_mode"] == "offline_recheck"
    assert checked["files_sha256"] == built["files_sha256"]
    assert len(built["files_sha256"]) == 7
    for path in app.iterdir():
        assert (out / path.name).read_bytes() == path.read_bytes()
    assert run(SCRIPT, "assemble", supplied, out, rc=2) == {"error": "output_exists"}
    assert delivery.verify_bundle(out)["bundle_sha256"] == BUNDLE


@pytest.mark.parametrize(
    "key, bad",
    [
        ("fields", '{"tasks":[1,1000000,0]}'),
        ("metrics", '["first","tasks",100,"floor"]'),
        ("vectors", '[["never", 1.0, 2]]'),
        ("actions", '{"below":"hold","below":"review"}'),
        ("vectors", "[NaN]"),
        ("actions", "Markdown\n{}\n"),
        ("metrics", "untrusted text"),
        ("actions", " " * 65537),
        ("fields", None),
    ],
)
def test_no_partial_deliveries(key, bad, tmp_path):
    root = tmp_path / "absent"
    with pytest.raises(ValueError, match="rejected_module_" + key):
        delivery.assemble({**payload(), key: bad}, root)
    assert not root.exists()


def test_no_coercion_and_no_backup_completion(tmp_path):
    rows = payload()
    root = tmp_path / "absent"
    typed = rows["fields"].replace("false", "0")
    with pytest.raises(ValueError, match="rejected_module_fields"):
        delivery.assemble(dict(rows, fields=typed), root)
    with pytest.raises(ValueError, match="invalid_module_set"):
        delivery.assemble({**rows, "../file": "invalid"}, root)
    del rows["fields"]
    with pytest.raises(ValueError, match="invalid_module_set"):
        delivery.assemble(rows, root)
    assert not root.exists()


def test_malformed_files_are_not_echoed(tmp_path):
    for name, raw in payload().items():
        (tmp_path / (name + ".json")).write_bytes(raw.encode())
    supplied = tmp_path / "fields.json"
    supplied.write_bytes(b"private\xff")
    out = tmp_path / "absent"
    assert run(SCRIPT, "assemble", tmp_path, out, rc=2) == {"error": "invalid_delivery_input"}
    supplied.write_text("private")
    assert run(SCRIPT, "assemble", tmp_path, out, rc=2) == {"error": "rejected_module_fields"}
    assert not out.exists()


def test_verify_rejects_edited_driver_and_extra_files(tmp_path):
    root = tmp_path / "test"
    delivery.assemble(payload(), root)
    file = root / "unexpected"
    file.write_text("extra")
    with pytest.raises(ValueError, match="invalid_module_set"):
        delivery.verify_bundle(root)
    file.unlink()
    (root / "audit.py").write_text("print('must not run')")
    assert run(SCRIPT, "verify", root, rc=2) == {"error": "invalid_bundle"}


def test_reference_driver_refuses_edited_data(tmp_path):
    root = tmp_path / "test"
    run(SCRIPT, "reference", root)
    (root / "metrics.json").write_text('{"constant":1}')
    assert run(root / "audit.py", "--self-test", rc=2) == {"error": "invalid_module"}


def test_isolated_reference_end_to_end(app):
    assert run(app / "audit.py", "--self-test") == {"passed": 3}
    assert run(app / "audit.py", data=(app / "sample.json").read_bytes()) == {
        "first_pass_bps": 8500,
        "accepted_bps": 9500,
        "tokens_per_accepted": 111,
        "action": "review",
        "quality": "below",
        "budget": "within",
    }


@pytest.mark.parametrize("first", [1, 2])
@pytest.mark.parametrize("limit", [4, 5, None])
def test_all_quality_and_budget_combinations(first, limit, app):
    row = dict(tasks=3, first=first, accepted=2, tokens=5, limit=limit, minimum_bps=6666)
    result = run(app / "audit.py", data=encode_json(row))
    assert result["accepted_bps"] == 6666
    assert result["first_pass_bps"] == (3333 if first == 1 else 6666)
    assert result["tokens_per_accepted"] == 3
    expected = (
        "hold" if limit == 4 else "review" if first == 1 else "measure" if limit is None else "keep"
    )
    assert result["action"] == expected


@pytest.mark.parametrize(
    "accepted,tokens,expected",
    [(0, 12, None), (1, None, None), (1, 0, 0), (2, 19, 10)],
)
def test_no_false_zero(accepted, tokens, expected, app):
    row = dict(tasks=3, first=0, accepted=accepted, tokens=tokens, limit=42, minimum_bps=10000)
    result = run(app / "audit.py", data=encode_json(row))
    assert result["tokens_per_accepted"] == expected
    assert result["budget"] == ("unknown" if tokens is None else "within")


@pytest.mark.parametrize(
    "change",
    [
        {"tasks": 0},
        {"tasks": 1_000_001},
        {"tasks": True},
        {"first": 20},
        {"accepted": 21},
        {"accepted": 16},
        {"limit": -1},
        {"minimum_bps": 10_001},
        {"tokens": 2.0},
        {"tokens": 1_000_000_001},
        {"extra": "private"},
    ],
)
def test_invalid_inputs_rejected_without_echo(app, change):
    row = json.loads((app / "sample.json").read_bytes())
    assert run(app / "audit.py", data=encode_json(row | change), rc=2) == {"error": "invalid_input"}


@pytest.mark.parametrize("data", [b"", b"\xff", b" " * 65537, b"[]", b'{"x":1,"x":2}'])
def test_invalid_json_rejected(app, data):
    assert run(app / "audit.py", data=data, rc=2) == {"error": "invalid_input"}


@pytest.fixture
def journal(tmp_path, monkeypatch, capsys):
    from agent_dispatch.cascade import cascade
    from agent_dispatch.cli import main
    from agent_dispatch.execution import Execution
    from agent_dispatch.project import load_project
    from agent_dispatch.queue import Queue

    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("DEMO_DELIVERY_KEY", "fixture")
    directory = tmp_path / "project"
    assert (
        main(
            [
                "--project",
                str(directory),
                "init",
                "--provider",
                "deepseek",
                "--type",
                "module",
                "--prefix",
                "engine",
                "--model",
                "sample",
                "--pool",
                "test",
                "--key-env",
                "DEMO_DELIVERY_KEY",
                "--max-tokens",
                "1024",
                "--max-attempts",
                "8",
            ]
        )
        == 0
    )
    capsys.readouterr()
    db = Queue(tmp_path / "original.db")
    project = load_project(directory)
    path = tmp_path / "plan.json"
    out = tmp_path / "delivered"
    plan = {
        "id": "test",
        "schema": "agent-dispatch.cascade/v1",
        "replayable": True,
        "budget": {"max_attempts": 8, "max_output_tokens": 8192},
        "stages": {
            "worker": {"type": "module", "route": "engine-01"},
            "repair": {"type": "module", "route": "engine-01"},
        },
        "parts": delivery.parts(),
    }
    path.write_bytes(encode_json(plan))
    sha = cascade(project, db, path)["plan_sha256"]
    calls = []

    def fake(_endpoint, model, _key, brief, **kwargs):
        key = next(p["id"] for p in plan["parts"] if brief.startswith(p["text"]))
        calls.append(key)
        result = "[]" if len(calls) == 1 else payload()[key]
        return Execution(result, model=model, usage={"total_tokens": 40})

    monkeypatch.setattr("agent_dispatch.worker.run_api", fake)

    def execute(**kwargs):
        return cascade(project, db, path, execute=True, approved=sha, **kwargs)

    return SimpleNamespace(
        args=(project, db, path, sha, out),
        project=project,
        plan=plan,
        path=path,
        directory=directory,
        db=db,
        sha=sha,
        out=out,
        calls=calls,
        execute=execute,
    )


def test_assemble_requires_complete_original_queue(journal):
    j = journal
    with pytest.raises(ValueError, match="delivery_incomplete"):
        delivery.assemble_cascade(*j.args)
    assert j.execute(steps=4)["accepted"] == 3
    with pytest.raises(ValueError, match="delivery_incomplete"):
        delivery.assemble_cascade(*j.args)
    assert not j.out.exists() and len(j.calls) == 4
    report = j.execute()
    assert report["accepted"] == 4 and j.calls == [
        "fields",
        "metrics",
        "actions",
        "vectors",
        "fields",
    ]
    raw = j.db.path.read_bytes()
    app_result = run(
        SCRIPT,
        "cascade",
        j.path,
        j.out,
        "--project",
        j.directory,
        "--db",
        j.db.path,
        "--if-plan",
        j.sha,
    )
    assert j.db.path.read_bytes() == raw
    assert app_result["verify_mode"] == "queue_snapshot"
    assert app_result["bundle_sha256"] == BUNDLE
    assert app_result["contract_sha256"] == report["contract_sha256"]
    assert app_result["artifact_sha256"] == {
        item["id"]: item["artifact_sha256"] for item in report["parts"]
    }
    assert app_result["plan_sha256"] == j.sha
    assert delivery.verify_bundle(j.out)["bundle_sha256"] == BUNDLE


def test_cannot_use_a_copied_queue_or_forged_approval(journal):
    from agent_dispatch.feedback import FeedbackQueue

    j = journal
    assert j.execute()["state"] == "accepted"
    other = j.db.path.with_name("other.db")
    reader = FeedbackQueue(other)
    with pytest.raises(FileNotFoundError):
        delivery.assemble_cascade(j.project, reader, j.path, j.sha, j.out)
    assert not other.exists()
    other.write_bytes(j.db.path.read_bytes())
    with pytest.raises(ValueError, match="stale_cascade_plan"):
        delivery.assemble_cascade(j.project, reader, j.path, j.sha, j.out)
    with pytest.raises(ValueError, match="stale_cascade_plan"):
        delivery.assemble_cascade(j.project, j.db, j.path, "0" * 64, j.out)
    assert not j.out.exists()


def test_cannot_reuse_another_tasks_matching_output(journal):
    from agent_dispatch.cascade import cascade

    j = journal
    j.plan["parts"][0]["text"] += " extra instruction"
    j.path.write_bytes(encode_json(j.plan))
    sha = cascade(j.project, j.db, j.path)["plan_sha256"]
    report = cascade(j.project, j.db, j.path, execute=True, approved=sha)
    assert report["state"] == "accepted"
    with pytest.raises(ValueError, match="wrong_delivery_contract"):
        delivery.assemble_cascade(j.project, j.db, j.path, sha, j.out)
    assert not j.out.exists()


def test_mutated_evidence_cannot_be_packaged(journal):
    j = journal
    assert j.execute()["state"] == "accepted"
    with j.db._connect(write=True) as db:
        db.execute("UPDATE jobs SET artifact = '[]' WHERE state='accepted'")
    with pytest.raises(ValueError, match="cascade_evidence_changed"):
        delivery.assemble_cascade(*j.args)
    assert not j.out.exists() and len(j.calls) == 5
