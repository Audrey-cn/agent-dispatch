import json
import os
import sys
from dataclasses import replace
from pathlib import Path

import pytest

from agent_dispatch.cli import main
from agent_dispatch.ledger import task_ledger
from agent_dispatch.queue import Queue, digest
from agent_dispatch.worker import prepare_job, read_binding, run_job

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"


def _json(name):
    return json.loads((EXAMPLES / name).read_bytes())


@pytest.fixture
def bound(tmp_path):
    if os.name != "posix":
        pytest.skip("POSIX CLI bindings")

    def build(source, **overrides):
        config = _json("cli.binding.json")
        config.update(argv=[sys.executable, "-I", "-c", source], **overrides)
        path = tmp_path / "binding.json"
        path.write_text(json.dumps(config))
        return read_binding(path)

    return build


def request(tmp_path, binding, **kwargs):
    (tmp_path / "brief.txt").write_text("hello")
    options = dict(
        workspace=tmp_path,
        brief="brief.txt",
        key="submit-1",
        profile=_json("profile.json"),
        capability="summarize",
        pool="demo-pool",
        route_id="mock-cli",
        binding=binding,
    )
    return prepare_job(**{**options, **kwargs})


def test_local_snapshot_is_idempotent_and_input_is_private(tmp_path, capsys):
    db = str(tmp_path / "db")
    src = tmp_path / "source"
    src.write_text("one\n\n  two\n")
    args = [
        "--db",
        db,
        "submit",
        "--workspace",
        str(tmp_path),
        "--brief",
        "source",
        "--key",
        "orders",
    ]
    assert main(args) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["state"] == "pending" and "one" not in json.dumps(data)
    task = data["task_id"]
    src.write_text("changed")
    assert main(args) == 2 and "key_conflict" in capsys.readouterr().err
    src.unlink()
    assert main(["--db", db, "run", task]) == 0
    assert "artifact" not in json.loads(capsys.readouterr().out)
    assert main(["--db", db, "inspect", task, "--show-artifact"]) == 0
    assert json.loads(capsys.readouterr().out)["artifact"] == "2"
    assert main(["--db", db, "list"]) == 0
    assert json.loads(capsys.readouterr().out)["tasks"][0]["state"] == "accepted"
    assert main(["--db", db, "run", task]) == 2
    assert "not_pending" in capsys.readouterr().err


def test_bound_cli_changed_executable_rejected_before_reservation(tmp_path, bound):
    store = Queue(tmp_path / "db")
    original = bound("import sys; print(sys.stdin.read())")
    task = store.submit(request(tmp_path, original))
    with pytest.raises(ValueError, match="binding_mismatch"):
        run_job(store, task, bound("print('replacement')"))
    assert store.pools() == []
    run_job(store, task, original)
    record = store.inspect(task, show_artifact=True)
    assert record["artifact"] == "hello\n"
    assert record["state"] == "review"
    store.review(task, record["artifact_sha256"], accept=False)
    assert store.inspect(task, show_artifact=True)["artifact"] is None


@pytest.mark.parametrize(
    "overrides",
    [
        {"pool": None},
        {"pool": "other"},
        {"route_id": "mock-api"},
        {"binding": None},
        {"expected_sha256": "not-a-digest"},
        {"retry_on_reject": "false"},
    ],
)
def test_no_implicit_permission(tmp_path, bound, overrides):
    binding = bound("pass")
    with pytest.raises(ValueError):
        request(tmp_path, **{"binding": binding, **overrides})


def test_one_bounded_retry_with_verified_output(tmp_path, bound):
    binding = bound(
        "from pathlib import Path; import sys; p=Path(sys.argv[1]); "
        "print('answer' if p.exists() else ''); p.touch()",  # Marker is test fixture state only
    )

    binding = replace(binding, argv=(*binding.argv, str(tmp_path / "marker")))
    store = Queue(tmp_path / "db")
    task = store.submit(
        request(tmp_path, binding, retry_on_reject=True, expected_sha256=digest("answer\n"))
    )
    run_job(store, task, binding)
    record = store.inspect(task)
    assert record["state"] == "accepted"
    assert [a["reason"] for a in record["attempts"]] == ["missing_artifact", "verified"]
    assert store.pools()[0]["reserved_total"] == 2
    assert [a["status"] for a in task_ledger(record)["attempts"]] == ["failed", "completed"]


@pytest.mark.parametrize(
    ("code", "retry", "cap", "attempts", "reason"),
    [
        ("pass", False, 3, 1, "missing_artifact"),
        ("pass", True, 3, 2, "missing_artifact"),
        ("print('wrong')", True, 3, 2, "digest_mismatch"),
        ("pass", True, 1, 1, "missing_artifact"),
        ("raise SystemExit(77)", True, 3, 1, "permission_required"),
    ],
)
def test_rejection_budget(tmp_path, bound, code, retry, cap, attempts, reason):
    binding = bound(code, max_attempts=cap)
    store = Queue(tmp_path / "db")
    task = store.submit(
        request(tmp_path, binding, retry_on_reject=retry, expected_sha256=digest("right"))
    )
    run_job(store, task, binding)
    snapshot = store.inspect(task)
    assert snapshot["state"] == "failed"
    assert len(snapshot["attempts"]) == attempts
    assert snapshot["attempts"][-1]["reason"] == reason
    assert store.pools()[0]["held"] == 0


def test_no_replay_on_uncertain_output(tmp_path, bound):
    binding = bound("import time; time.sleep(5)", timeout=0.2)
    store = Queue(tmp_path / "db")
    task = store.submit(request(tmp_path, binding, retry_on_reject=True))
    run_job(store, task, binding)
    assert store.inspect(task)["state"] == "uncertain"
    assert store.pools()[0]["reserved_total"] == 1


def test_cli_echoed_env_never_reaches_db_or_inspect(tmp_path, bound, monkeypatch):
    marker = "fixture-sensitive-do-not-store"
    monkeypatch.setenv("DISPATCH_TEST_KEY", marker)
    binding = bound(
        "import os; print(os.environ['DISPATCH_TEST_KEY'])",
        env_names=["DISPATCH_TEST_KEY"],
    )
    store = Queue(tmp_path / "db")
    task = store.submit(request(tmp_path, binding, retry_on_reject=True))
    run_job(store, task, binding)
    record = store.inspect(task, show_artifact=True)
    assert marker.encode() not in store.path.read_bytes()
    assert marker not in json.dumps(record)
    assert record["state"] == "uncertain" and record["artifact"] is None
    assert record["attempts"][0]["reason"] == "invalid_output"
    assert len(record["attempts"]) == 1


def test_doctor_only_checks_presence(tmp_path, monkeypatch, capsys):
    binary = tmp_path / ("codex.exe" if os.name == "nt" else "codex")
    binary.write_text("#!/bin/sh\nexit 99\n")
    binary.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("EXAMPLE_DISPATCH_TOKEN", raising=False)
    args = ["doctor", "--binding", str(EXAMPLES / "api.binding.json")]
    assert main(args) == 1
    info = json.loads(capsys.readouterr().out)
    assert info["path_matches"] == ["codex"]
    assert info["preflight"] == "missing_credential"
    monkeypatch.setenv("EXAMPLE_DISPATCH_TOKEN", "fixture-token")
    assert main(args) == 0
    output = capsys.readouterr().out
    assert "fixture-token" not in output
    assert json.loads(output)["preflight"] == "ready"
    assert not (tmp_path / ".agent-dispatch").exists()
