"""Offline paired accounting. No dispatch, real credentials or production inputs."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Queue, digest
from agent_dispatch.trials import evaluate


@pytest.fixture
def data():
    return json.loads((Path(__file__).resolve().parents[1] / "examples/trial.json").read_bytes())


def assess(data, path=None):
    return evaluate(data, db=path, plan=False)


def schedule(data):
    return evaluate(data, db=None, plan=True)


def batch(data, n):
    template = data["cases"][-1]
    data["cases"] = [data["cases"][0]]
    for i in range(n):
        data["cases"].append(
            {**template, "id": f"example-{i}", "brief_sha256": digest(str(i)), "arms": []}
        )
    for p, case in zip(schedule(data)["plan"], data["cases"][1:], strict=True):
        for arm in p["order"]:
            outcome = deepcopy(next(r for r in template["arms"] if r["arm"] == arm))
            outcome["contract_sha256"] = p["contract_sha256"]
            outcome["costs"][0]["id"] = case["id"] + arm
            case["arms"].append(outcome)
    return data


def arm(case, name="C"):
    return next(r for r in case["arms"] if r["arm"] == name)


def test_rotation_exclusion_and_all_twenty_cases(data):
    data["cohort"] = "real"
    batch(data, 20)
    result = assess(data)
    assert [r["order"] for r in result["plan"][:4]] == ["ABC", "BCA", "CAB", "ABC"]
    assert result["excluded"] == {"non_replayable": 1}
    assert result["completed"] == 20 and result["decision"] == "review_pilot"
    assert result["arms"]["C"]["metrics"]["main"]["total"] == 1100
    assert result["pairs"]["C-A"]["joint_pass"] == 20
    assert result["pairs"]["C-A"]["totals_delta"]["main"] == -900
    assert result["relative_main_reduction"] == pytest.approx(0.45)
    assert result["savings_verified"] is False


def test_failures_fully_charged_and_severe_stop(data):
    batch(data, 3)
    target = arm(data["cases"][1])
    target.update(accepted=False, attempts=2, takeover=True, repaired=True)
    target["costs"].append(
        {"id": "redo", "values": {"main": 20, "cash_micros.CNY": 9, "pool.demo": 1}}
    )
    arm(data["cases"][2])["errors"] = ["outside_scope"]
    result = assess(data)
    assert result["decision"] == "stop_and_review" and result["stop_capabilities"] == ["count"]
    assert result["regressions"] == ["example-0", "example-1"]
    c = result["arms"]["C"]
    assert c["accepted"] == 1 and c["failed"] == 2 and c["takeovers"] == c["repairs"] == 1
    assert c["attempts"] == 4
    assert c["metrics"]["main"]["per_accepted"] == 185
    assert c["metrics"]["cash_micros.CNY"]["total"] == 7509
    assert result["pairs"]["C-A"]["totals_delta"]["main"] == -45


def test_missing_values_and_zero_deliveries_never_generate_savings(data):
    batch(data, 2)
    for case in data["cases"][1:]:
        arm(case)["accepted"] = False
    arm(data["cases"][-1])["costs"][0]["values"].pop("main")
    r = assess(data)
    m = r["arms"]["C"]["metrics"]["main"]
    assert m["total"] is m["per_accepted"] is None
    assert m["known_total"] == 55 and m["missing_ratio"] == 0.5
    assert r["arms"]["C"]["metrics"]["elapsed_ms"]["per_accepted"] is None
    assert r["pairs"]["C-A"]["totals_delta"]["main"] is None
    assert r["relative_main_reduction"] is None


def test_unknown_budget_and_non_real_labels(data):
    for source in ("synthetic", "replay", "real"):
        data["cohort"] = source
        batch(data, 20)
        arm(data["cases"][-1])["within_budget"] = None
        result = assess(data)
        assert result["decision"] != "review_pilot"
        assert result["savings_verified"] is False


def test_exact_dedup_only_within_arm(data):
    case = data["cases"][-1]
    values = arm(case)["costs"]
    values.append(deepcopy(values[0]))
    result = assess(data)
    assert result["arms"]["C"]["duplicates_removed"] == 1
    assert result["arms"]["C"]["metrics"]["pool.demo"]["total"] == 1
    values[1]["values"]["main"] = 42
    with pytest.raises(ValueError, match="trial_request_conflict"):
        assess(data)
    values.pop()
    arm(case, "A")["costs"] = values
    with pytest.raises(ValueError, match="trial_request_conflict"):
        assess(data)


@pytest.mark.parametrize(
    "field,value",
    [
        ("contract_sha256", "a" * 64),
        ("arm", "B"),
        ("errors", ["unknown"]),
        ("accepted", 1),
        ("takeover", "no"),
        ("attempts", 0),
        ("elapsed_ms", False),
        ("human_ms", -1),
        ("costs", [{"id": "other", "values": {"main": 1.2}}]),
        ("costs", [{"id": "other", "values": {"unexpected": 2}}]),
        ("effect", "real"),
        ("extra", "private-free-text"),
    ],
)
def test_strict_evidence_schema(data, field, value):
    arm(data["cases"][-1])[field] = value
    with pytest.raises(ValueError, match="trial_"):
        assess(data)


def test_contract_and_order_frozen(data):
    data["cases"][-1]["baseline"] = "changed"
    with pytest.raises(ValueError, match="trial_contract"):
        assess(data)
    data["cases"][-1]["arms"] = []
    assert schedule(data)["completed"] == 0
    with pytest.raises(ValueError, match="trial_incomplete"):
        assess(data)


def test_link_queue_c_readonly_no_private_fields_or_cost_inference(tmp_path, data):
    q = Queue(tmp_path / "q")
    case = data["cases"][-1]
    task = q.submit(
        Job("sample", "first\nsecond", "count", "local-count", "local", expected_sha256=digest("2"))
    )
    c = arm(case)
    c["task_id"] = task
    del c["attempts"], c["accepted"]
    c["costs"] = []
    with pytest.raises(ValueError, match="trial_unsettled"):
        assess(data, q.path)
    q.finish(q.claim(task, None, timeout=2), Execution("2"), 20)
    old = q.path.read_bytes()
    result = assess(data, q.path)
    assert old == q.path.read_bytes()
    assert result["arms"]["C"]["accepted"] == 1
    assert result["arms"]["C"]["metrics"]["main"]["total"] is None
    assert result["queue_evidence"][0]["executor_tokens"] == 0
    assert "first" not in json.dumps(result).replace("first_pass", "") and task not in str(result)
    c["task_id"] = q.submit(Job("other", "different", "count", "local-count", "local"))
    with pytest.raises(ValueError, match="trial_contract"):
        assess(data, q.path)


def test_cli_report_and_invalid_file(tmp_path, capsys, data):
    file = tmp_path / "trial"
    db = tmp_path / "missing"
    file.write_text(json.dumps(data))
    for op in ["plan", "report"]:
        assert main(["--db", str(db), "trial", op, str(file)]) == 0
        assert json.loads(capsys.readouterr().out)["cohort"] == "synthetic"
        assert not db.exists()
    file.write_text('{"schema":"private","schema":"private"}')
    assert main(["--db", str(db), "trial", "plan", str(file)]) == 2
    assert "private" not in capsys.readouterr().err


def test_currency_or_pool_unit_changes_require_new_contract(data):
    data["pools"]["demo"] = "tokens"
    with pytest.raises(ValueError, match="trial_contract"):
        assess(data)


def test_same_case_under_different_alias_cannot_inflate_sample_count(data):
    another = deepcopy(data["cases"][-1])
    another.update(id="same", arms=[])
    data["cases"].append(another)
    with pytest.raises(ValueError, match="trial_duplicate"):
        schedule(data)


def test_partial_request_records_keep_known_subtotals_and_freeze_cost_conclusion(data):
    c = arm(data["cases"][-1])
    c["costs"].append({"id": "extra", "values": {"cash_micros.CNY": 500}})
    result = assess(data)
    metrics = result["arms"]["C"]["metrics"]
    assert metrics["main"]["known_total"] == 55 and metrics["main"]["total"] is None
    assert metrics["cash_micros.CNY"]["total"] == 3000 and result["relative_main_reduction"] is None


def test_cli_record_only_appends_in_authorized_order_without_overwrite(tmp_path, capsys, data):
    original = tmp_path / "original"
    output = tmp_path / "new"
    row = tmp_path / "row"
    outcomes = data["cases"][-1]["arms"]
    data["cases"][-1]["arms"] = []
    original.write_text(json.dumps(data))
    command = [
        "trial",
        "record",
        str(original),
        "--case",
        "example-01",
        "--arm",
        str(row),
        "--output",
        str(output),
    ]
    row.write_text(json.dumps(outcomes[1]))
    assert main(command) == 2
    assert "trial_order" in capsys.readouterr().err and not output.exists()
    row.write_text(json.dumps(outcomes[0]))
    assert main(command) == 0
    assert json.loads(output.read_bytes())["cases"][-1]["arms"] == [outcomes[0]]
    assert json.loads(original.read_bytes()) == data
    assert main(command) == 2
    assert "output_exists" in capsys.readouterr().err


@pytest.mark.parametrize(
    "failure,decision",
    [
        ("budget", "over_budget"),
        ("missing", "incomplete_evidence"),
        ("threshold", "target_missed"),
        ("manual", "no_improvement_vs_manual"),
    ],
)
def test_real_trial_challenge_requires_complete_cost_and_improvement(data, failure, decision):
    data["cohort"] = "real"
    batch(data, 20)
    for case in data["cases"][1:]:
        c = arm(case)
        if failure == "budget":
            c["within_budget"] = False
        elif failure == "missing":
            c["elapsed_ms"] = None
        elif failure == "threshold":
            c["costs"][0]["values"]["main"] = 61
        else:
            b = arm(case, "B")
            b["costs"][0]["values"]["main"] = 54
            b["elapsed_ms"] = 600
    assert assess(data)["decision"] == decision


def test_trial_report_excludes_probe_jobs_even_if_accepted(tmp_path, data):
    q = Queue(tmp_path / "q")
    case = data["cases"][-1]
    task = q.submit(
        Job(
            "probe-a", "first\nsecond", "count", "local-count", "local", expected_sha256=digest("2")
        ),
        decision={"probe": True},
    )
    q.finish(q.claim(task, None, timeout=2), Execution("2"), 20)
    c = arm(case)
    c["task_id"] = task
    del c["attempts"], c["accepted"]
    assert q.inspect(task)["state"] == "accepted"
    with pytest.raises(ValueError, match="trial_probe"):
        assess(data, q.path)


def test_real_trial_exact_threshold_is_inclusive(data):
    # 1,164 / 1,940 = 60%. Rounding each per-delivery average first loses this tie.
    data["cohort"] = "real"
    batch(data, 20)
    for i, case in enumerate(data["cases"][1:]):
        arm(case, "A")["costs"][0]["values"]["main"] = 97
        arm(case)["costs"][0]["values"]["main"] = 59 if i < 4 else 58
    result = assess(data)
    assert result["decision"] == "review_pilot"
    assert result["relative_main_reduction"] == 0.4


def test_real_trial_threshold_uses_unrounded_totals(data):
    data["cohort"] = "real"
    batch(data, 20)
    for i, case in enumerate(data["cases"][1:]):
        arm(case, "A")["costs"][0]["values"]["main"] = 5 * 10**15
        arm(case)["costs"][0]["values"]["main"] = 3 * 10**15 + int(i == 0)
    assert assess(data)["decision"] == "target_missed"
