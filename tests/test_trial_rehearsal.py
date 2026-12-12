"""Exercise synthetic A/B/C trial links and refusal paths against a real temporary queue."""

import json
import runpy
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest

from agent_dispatch.queue import Queue, digest
from agent_dispatch.trials import evaluate

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "trial_rehearsal.py"


@pytest.fixture(scope="module")
def injected(tmp_path_factory):
    rehearse = runpy.run_path(str(SCRIPT))["rehearse"]
    # This module-scoped rehearsal runs before per-test home isolation.
    root = tmp_path_factory.mktemp("trial-injected")
    with pytest.MonkeyPatch.context() as env:
        env.setenv("MIRAGE_DATA_DIR", str(root / "mirage-data"))
        return rehearse(root, inject=True)


def test_trial_cli_reports_no_unmeasured_savings(tmp_path):
    output = tmp_path / "report.json"
    result = subprocess.run(
        [sys.executable, "-I", str(SCRIPT), "--output", str(output)],
        cwd=tmp_path,
        capture_output=True,
        timeout=110,
    )
    assert result.returncode == 0, (result.stdout, result.stderr)
    short = json.loads(result.stdout)
    report = json.loads(output.read_bytes())
    assert short["completed"] == short["linked_c"] == 20
    assert short["accepted"] == short["attempts"] == {"A": 20, "B": 20, "C": 20}
    assert report["cohort"] == "synthetic" and report["decision"] == "non_live_only"
    assert report["relative_main_reduction"] is None and not report["savings_verified"]
    assert len({p["contract_sha256"] for p in report["plan"]}) == 20
    assert Counter(p["order"] for p in report["plan"]) == {"ABC": 7, "BCA": 7, "CAB": 6}
    for arm in report["arms"].values():
        assert arm["budget_unknown"] == 20
        for key, metric in arm["metrics"].items():
            if key == "elapsed_ms":
                assert metric["total"] is not None and metric["missing_ratio"] == 0
            else:
                assert metric["total"] is metric["known_total"] is metric["per_accepted"] is None
                assert metric["missing_ratio"] == 1
    assert all(
        s not in output.read_text()
        for s in ("task_id", "local-stress-only", "import json", str(tmp_path))
    )


def test_queue_proves_failures_and_retry_counts(injected):
    report, trial, db = injected
    assert report["cohort"] == "synthetic" and report["decision"] == "review_regressions"
    assert len(report["regressions"]) == 3
    assert {r["case"] for r in report["queue_evidence"] if r["state"] == "failed"} == set(
        report["regressions"]
    )
    assert all(p["joint_pass"] == 17 for p in report["pairs"].values())
    assert report["arms"]["C"]["attempts"] == 22
    assert report["arms"]["C"]["accepted"] == 17
    assert report["arms"]["C"]["first_pass"] == 16
    rows = json.loads(trial.read_bytes())["cases"]
    assert len({c["brief_sha256"] for c in rows}) == 20
    q = Queue(db)
    tasks = set()
    for c, plan, item in zip(rows, report["plan"], report["queue_evidence"], strict=True):
        assert c["id"] == item["case"] == plan["id"]
        assert "".join(r["arm"] for r in c["arms"]) == plan["order"]
        assert all(r["contract_sha256"] == plan["contract_sha256"] for r in c["arms"])
        link = next(row for row in c["arms"] if row["arm"] == "C")
        assert "accepted" not in link and "attempts" not in link
        task_id = link["task_id"]
        tasks.add(task_id)
        task = q.get_job(task_id)
        result = q.inspect(task_id)
        assert digest(task.brief) == c["brief_sha256"]
        assert digest(task.acceptance) == c["acceptance_sha256"]
        assert result["state"] == item["state"] and item["criterion_matched"]
        assert len(result["attempts"]) == item["attempts"]
        assert item["executor_tokens"] is None and item["known_executor_tokens"] is None
        assert item["measured_attempts"] == 0
    assert len(tasks) == 20 and q.pools()[0]["reserved_total"] == 22 and q.pools()[0]["held"] == 0
    assert not any(task in json.dumps(report) for task in tasks)


@pytest.mark.parametrize(
    "reason",
    [
        "trial_queue_required",
        "trial_incomplete",
        "trial_order",
        "trial_contract",
        "trial_task_conflict",
    ],
)
def test_rehearsal_rejects_missing_or_swapped_trial_data(injected, reason):
    _, trial, db = injected
    data = json.loads(trial.read_bytes())
    rows = data["cases"]
    c0 = rows[0]["arms"][2]
    c1 = rows[1]["arms"][1]
    assert c0["arm"] == c1["arm"] == "C"
    if reason == "trial_queue_required":
        db = None
    elif reason == "trial_incomplete":
        rows[0]["arms"].pop()
    elif reason == "trial_order":
        rows[0]["arms"].reverse()
    elif reason == "trial_contract":
        c0["task_id"], c1["task_id"] = c1["task_id"], c0["task_id"]
    elif reason == "trial_task_conflict":
        c1["task_id"] = c0["task_id"]
    with pytest.raises(ValueError, match=reason):
        evaluate(data, db=db, plan=False)
