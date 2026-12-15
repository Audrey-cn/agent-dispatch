"""Only private temporary journals and deterministic, in-process queue fixtures."""

import argparse
import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import pytest

from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Queue, digest
from agent_dispatch.study import add_study_commands, study_command
from agent_dispatch.trials import evaluate

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/study.json"


def case(name="demo"):
    return {
        "id": name,
        "capability": "count",
        "baseline": "v1",
        "brief_sha256": digest(name + "\nsecond"),
        "acceptance_sha256": digest("2"),
        "permissions_sha256": digest("local-only"),
        "arms": [],
    }


def arm(status, task=None, **changes):
    target = status["next"]
    return {
        "arm": target["arm"],
        "contract_sha256": target["contract_sha256"],
        "errors": [],
        "takeover": False,
        "repaired": False,
        "effect": "none",
        "within_budget": None,
        "elapsed_ms": None,
        "human_ms": None,
        "costs": [],
        **({"task_id": task} if task else {"accepted": True, "attempts": 1}),
        **changes,
    }


class Pilot:
    def __init__(self, root):
        self.parser = argparse.ArgumentParser()
        add_study_commands(self.parser.add_subparsers(dest="command", required=True))
        self.path = root / "study.sqlite3"
        self.queue = root / "jobs.sqlite3"

    def __call__(self, action, *args, db=None):
        command = ["study", action, str(self.path)]
        for arg in args:
            if isinstance(arg, dict):
                source = self.path.with_name(uuid4().hex + ".json")
                source.write_text(json.dumps(arg))
                arg = source
            command.append(str(arg))
        parsed = self.parser.parse_args(command)
        parsed.db = db or self.queue
        data, success = study_command(parsed)
        assert success
        return data

    def job(self, status, *, ok=True, expect=True, settle=True, key=None, brief=None):
        q = Queue(self.queue)
        target = status["next"]
        task = q.submit(
            Job(
                key or target["submission_key"],
                brief or (target["case"] + "\nsecond"),
                "count",
                "local-count",
                "local",
                expected_sha256=digest("2") if expect else None,
            )
        )
        if settle:
            q.finish(q.claim(task, None, timeout=2), Execution("2" if ok else "3"), 20)
        return task

    def record(self, status, **changes):
        target = status["next"]
        task = None
        if target["arm"] == "C":
            task = self.job(status, ok=changes.pop("ok", True))
        return self("record", target["case"], arm(status, task, **changes))

    def resume(self, status):
        return self(
            "review", "--resume", status["paused"]["review_sha256"], "--reason", "scope-reviewed"
        )


@pytest.fixture
def pilot(tmp_path):
    p = Pilot(tmp_path)
    result = p("init", EXAMPLE)
    assert result["completed"] == 0 and result["b_mode"] == "host_directed"
    return p


@pytest.fixture
def ready(pilot):
    return pilot.record(pilot.record(pilot("add", case())))


def test_cli_new_study_private_no_provisioning(tmp_path, capsys):
    path = tmp_path / "pilot.sqlite3"
    queue = tmp_path / "absent.sqlite3"
    base = ["--db", str(queue), "study"]
    assert main([*base, "init", str(path), str(EXAMPLE)]) == 0
    first = json.loads(capsys.readouterr().out)
    assert main([*base, "status", str(path)]) == 0
    assert first == json.loads(capsys.readouterr().out)
    assert first["next"] is None and first["cohort"] == "synthetic"
    assert main([*base, "init", str(path), str(EXAMPLE)]) == 2
    assert not queue.exists()
    if os.name == "posix":
        assert path.stat().st_mode & 0o077 == 0
    assert study_command(argparse.Namespace(command="trial")) is None


def test_twenty_rotations_recompute_and_unknown_costs(pilot, tmp_path):
    skipped = pilot("add", {"id": "private", "excluded": "privacy"})
    assert skipped["excluded"] == {"privacy": 1}
    assert pilot("report")["report"] is None
    for i in range(20):
        result = pilot("add", case(f"demo-{i}"))
        order = ("ABC", "BCA", "CAB")[i % 3]
        for letter in order:
            assert result["next"]["arm"] == letter
            result = pilot.record(result, costs=[{"id": f"r{i}{letter}", "values": {"main": None}}])
        assert result["completed"] == i + 1
    with pytest.raises(ValueError, match="trial_size"):
        pilot("add", case("overflow"))
    result = pilot("report")
    assert result["completed"] == result["target"] == 20
    assert result["b_mode"] == "host_directed" and not result["savings_verified"]
    report = result["report"]
    assert report["decision"] == "non_live_only"
    assert report["relative_main_reduction"] is None
    assert len(report["queue_evidence"]) == 20
    assert all(r["criterion_matched"] and r["attempts"] == 1 for r in report["queue_evidence"])
    for summary in report["arms"].values():
        assert summary["accepted"] == 20 and summary["budget_unknown"] == 20
        assert all(m["total"] is None for m in summary["metrics"].values())
    exported = tmp_path / "snapshot.json"
    assert pilot("export", exported)["saved"]
    assert evaluate(json.loads(exported.read_bytes()), db=pilot.queue, plan=False) == report
    with pytest.raises(ValueError, match="output_exists"):
        pilot("export", exported)


def test_no_backfill_reorder_or_contract_change(pilot):
    with pytest.raises(ValueError, match="study_empty_arms_required"):
        pilot("add", {**case(), "arms": [{}]})
    result = pilot("add", case())
    with pytest.raises(ValueError, match="study_incomplete"):
        pilot("add", {"id": "demo", "excluded": "contract_changed"})
    with pytest.raises(ValueError, match="study_wrong_case"):
        pilot("record", "other", arm(result))
    with pytest.raises(ValueError, match="trial_order"):
        pilot.record(result, arm="B")
    with pytest.raises(ValueError, match="trial_contract"):
        pilot.record(result, contract_sha256=digest("changed"))
    assert pilot("status") == result
    changed = pilot.record(result, accepted=False, attempts=2, repaired=True)
    assert changed["next"]["arm"] == "B"
    with pytest.raises(ValueError, match="trial_order"):
        pilot.record(result)
    assert pilot("status") == changed


def test_competing_writers_cannot_double_register(pilot):
    result = pilot("add", case())

    def submit(_):
        try:
            return pilot.record(result)["next"]["arm"]
        except ValueError as error:
            return str(error)

    with ThreadPoolExecutor(max_workers=6) as workers:
        outcomes = list(workers.map(submit, range(6)))
    assert sorted(outcomes) == ["B"] + ["trial_order"] * 5
    assert pilot("status")["plan"][0]["recorded"] == 1


def test_c_requires_same_authorized_queue_fresh_key_and_final_evidence(pilot, ready, tmp_path):
    with pytest.raises(ValueError, match="study_task_required"):
        pilot("record", "demo", arm(ready))
    other = tmp_path / "other.sqlite3"
    with pytest.raises(ValueError, match="study_wrong_queue"):
        pilot("record", "demo", arm(ready, "a" * 32), db=other)
    assert not other.exists()
    with pytest.raises(ValueError, match="trial_queue_required"):
        pilot("record", "demo", arm(ready, "a" * 32))
    assert not pilot.queue.exists()
    prior = pilot.job(ready, key="different")
    with pytest.raises(ValueError, match="study_wrong_submission"):
        pilot("record", "demo", arm(ready, prior))
    wrong = pilot.job(ready, key="different-input", brief="wrong")
    with pytest.raises(ValueError, match="trial_contract"):
        pilot("record", "demo", arm(ready, wrong))
    open_job = pilot.job(ready, settle=False)
    with pytest.raises(ValueError, match="trial_unsettled"):
        pilot("record", "demo", arm(ready, open_job))
    assert pilot("status") == ready
    task = pilot.job(ready)
    assert task == open_job
    assert pilot("record", "demo", arm(ready, task))["completed"] == 1
    with closing(sqlite3.connect(pilot.queue)) as db, db:
        db.execute("UPDATE jobs SET artifact_sha256=? WHERE task_id=?", (digest("changed"), task))
    with pytest.raises(ValueError, match="study_evidence_changed"):
        pilot("report")
    with pytest.raises(ValueError, match="study_evidence_changed"):
        pilot("add", case("second"))


def test_c_manual_requires_explicit_pinned_criterion(pilot, ready):
    task = pilot.job(ready, expect=False)
    row = arm(ready, task)
    with pytest.raises(ValueError, match="study_manual_required"):
        pilot("record", "demo", row)
    with pytest.raises(ValueError, match="study_manual_required"):
        pilot("record", "demo", row, "--manual-criterion", digest("other"))
    pilot("record", "demo", row, "--manual-criterion", digest("2"))
    assert pilot("report")["report"]["queue_evidence"][0]["criterion_matched"] is False


def test_immediate_pause_repeated_incident_and_failure_accounting(pilot):
    first = pilot("add", case())
    stopped = pilot.record(first, errors=["outside_scope"], attempts=2, repaired=True)
    assert stopped["paused"]["causes"] == ["outside_scope"]
    assert stopped["next"] is None
    assert pilot("report")["report"] is None
    with pytest.raises(ValueError, match="study_paused"):
        pilot("record", "demo", arm(first))
    with pytest.raises(ValueError, match="study_review_required"):
        pilot("review", "--resume", "stale", "--reason", "checked")
    resumed = pilot.resume(stopped)
    assert resumed["next"]["arm"] == "B"
    rejected = pilot.record(pilot.record(resumed), ok=False)
    assert rejected["paused"]["causes"] == ["regression"]
    with pytest.raises(ValueError, match="study_paused"):
        pilot("add", case("next"))
    with pytest.raises(ValueError, match="study_review_required"):
        pilot.resume(stopped)
    final = pilot.resume(rejected)
    assert len(final["reviews"]) == 2 and final["paused"] is None
    assert pilot("add", case("next"))["next"]["arm"] == "B"
    report = pilot("report")
    assert report["admitted"] == 2 and report["completed"] == 1
    assert report["report"]["decision"] == "stop_and_review"
    assert report["report"]["arms"]["A"]["attempts"] == 2
    assert report["report"]["arms"]["A"]["failed"] == 1
    assert report["report"]["arms"]["C"]["failed"] == 1
    assert report["report"]["regressions"] == ["demo"]


def test_regression_before_final_arm_bca_and_cab(pilot, ready):
    pilot.record(ready)
    second = pilot.record(pilot("add", case("second")))
    stopped = pilot.record(second, ok=False)
    assert stopped["paused"]["arm"] == "C"
    continued = pilot.record(pilot.resume(stopped))
    assert continued["paused"] is None
    third = pilot.record(pilot("add", case("third")), ok=False)
    assert third["next"]["arm"] == "A" and third["paused"] is None
    stopped = pilot.record(third)
    assert stopped["paused"]["arm"] == "A"
    pilot.record(pilot.resume(stopped))
    assert pilot("report")["report"]["regressions"] == ["second", "third"]


@pytest.mark.parametrize(
    "override",
    [
        {"cohort": "mixed"},
        {"b_mode": "manual"},
        {"cases": []},
        {"db": "external.sqlite3"},
        {"currencies": ["CNY", "CNY"]},
        {"main_unit": 2},
    ],
)
def test_invalid_settings_never_create_file(tmp_path, override):
    p = Pilot(tmp_path)
    with pytest.raises(ValueError):
        p("init", {**json.loads(EXAMPLE.read_bytes()), **override})
    assert not p.path.exists()


def test_no_unrelated_database_opened_and_journal_corruption(pilot, tmp_path):
    other = tmp_path / "other.sqlite3"
    Queue(other)
    before = other.read_bytes()
    path = pilot.path
    pilot.path = other
    with pytest.raises(ValueError, match="study_wrong_database"):
        pilot("add", case())
    assert before == other.read_bytes()
    pilot.path = path
    with closing(sqlite3.connect(path)) as conn, conn:
        with pytest.raises(sqlite3.IntegrityError, match="study_immutable"):
            conn.execute("DELETE FROM entries")
        conn.execute("DROP TRIGGER no_UPDATE")
        conn.execute("UPDATE entries SET payload=x'00'")
    with pytest.raises(ValueError, match="study_corrupt"):
        pilot("status")


def test_partial_export_and_timeline(pilot, tmp_path):
    status = pilot("add", case())
    registered = status["plan"][0]["registered_at"]
    assert status["next_action"] == "record"
    status = pilot.record(status, accepted=False)
    info = status["plan"][0]
    assert info["registered_at"] == registered
    assert set(info["recorded_at"]) == {"A"}
    path = tmp_path / "partial.json"
    pilot("export", path)
    trial = json.loads(path.read_bytes())
    assert not trial["cases"][0]["arms"][0]["accepted"]
    assert evaluate(trial, db=None, plan=True)["plan"][0]["recorded"] == 1
    assert pilot("report")["report"] is None


def test_duplicate_fields_private_files_and_sidecars(pilot, tmp_path):
    with pytest.raises(ValueError, match="trial_empty"):
        pilot("export", tmp_path / "empty.json")
    source = tmp_path / "duplicate.json"
    source.write_text('{"id":"first","id":"last","excluded":"other"}')
    with pytest.raises(ValueError, match="study_invalid"):
        pilot("add", source)
    pilot("add", case())
    for path in (pilot.path, pilot.queue):
        sidecar = Path(str(path) + "-journal")
        with pytest.raises(ValueError, match="study_wrong_database"):
            pilot("export", sidecar)
        assert not sidecar.exists()
    if os.name == "posix":
        pilot.path.chmod(0o644)
        with pytest.raises(ValueError, match="study_unsafe_path"):
            pilot("status")


def test_no_substitution_for_verified_artifact(pilot, ready):
    task = pilot.job(ready)
    with pytest.raises(ValueError, match="study_unexpected_manual"):
        pilot("record", "demo", arm(ready, task), "--manual-criterion", digest("2"))
    with closing(sqlite3.connect(pilot.queue)) as conn, conn:
        conn.execute("UPDATE jobs SET artifact='corrupt' WHERE task_id=?", (task,))
    with pytest.raises(ValueError, match="study_evidence_changed"):
        pilot("record", "demo", arm(ready, task))
    assert pilot("status") == ready


def test_diagnose_keeps_failed_costs_unknown_and_never_exposes_task_ids(pilot):
    pilot("add", {"id": "private", "excluded": "privacy"})
    first = pilot("add", case("do-not-echo"))
    initial = pilot("diagnose")
    assert initial["by_capability"] == [] and initial["pending"] == 1
    assert initial["decision"] is None
    after = pilot.record(first, elapsed_ms=7, accepted=False, attempts=2, repaired=True)
    after = pilot.record(after, elapsed_ms=9)
    failed = pilot.record(after, ok=False, elapsed_ms=23)
    output = pilot("diagnose")
    assert output["cohort"] == "synthetic" and not output["savings_verified"]
    assert output["paused"] and output["excluded"] == {"privacy": 1}
    assert output["journal_sha256"] == failed["journal_sha256"]
    assert "do-not-echo" not in json.dumps(output)
    (cap,) = output["by_capability"]
    assert cap["linked_c"] == cap["pinned_c"] == 1
    assert cap["pass_patterns"] == {"B": 1} and cap["regression_ordinals"] == [1]
    assert cap["arms"]["A"]["failed_attempts"] == 2
    assert cap["arms"]["C"]["failed_costs"]["elapsed_ms"] == 23
    assert cap["arms"]["C"]["failed_costs"]["main"] is None
    assert cap["pairs"]["C-B"]["joint_pass"] == 0
    assert pilot("status") == failed
    pilot.resume(failed)
    s = pilot("add", case("two"))
    s = pilot.record(s, elapsed_ms=10)
    s = pilot.record(s, elapsed_ms=14)
    pilot.record(s, elapsed_ms=12)
    report = pilot("diagnose")
    (row,) = report["by_capability"]
    assert row["pass_patterns"] == {"B": 1, "ABC": 1}
    assert row["pairs"]["C-B"]["totals_delta"]["elapsed_ms"] == 4
    assert row["arms"]["C"]["metrics"]["elapsed_ms"]["total"] == 37
    assert report["reviews"] == 1 and not report["paused"]


def test_diagnose_rechecks_pinned_receipt_even_when_incomplete(pilot, ready):
    task = pilot.job(ready)
    pilot("record", "demo", arm(ready, task))
    with closing(sqlite3.connect(pilot.queue)) as conn, conn:
        conn.execute("UPDATE jobs SET artifact='corrupt' WHERE task_id=?", (task,))
    with pytest.raises(ValueError, match="study_evidence_changed"):
        pilot("diagnose")
