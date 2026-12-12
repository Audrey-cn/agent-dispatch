"""Independent queue receipts, private directed work and real optimizer with a synthetic model."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch import acceptance, delivery
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.optimizer import optimize
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.queue import Job, Queue, digest

POLICY = json.loads((Path(__file__).parents[1] / "examples" / "optimize.json").read_text())
TEXT = "Extract the result 17 from a public example."
GOOD = '{"answer":17}'
CHECK = acceptance.compile_contract(
    encode_json(dict(schema=acceptance.SCHEMA, checks=[{"path": [], "equals": {"answer": 17}}]))
)


@pytest.fixture
def lab(tmp_path, monkeypatch, capfd):
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("DEMO_KEY", "demo-value")
    root = tmp_path / "project"
    assert (
        main(
            [
                "--project",
                str(root),
                "init",
                "--type",
                "extract",
                "--endpoint",
                "https://service.invalid/v1/chat/completions",
                "--model",
                "fixture",
                "--max-tokens",
                "256",
                "--max-attempts",
                "200",
                "--prefix",
                "sample",
                "--pool",
                "pool",
                "--key-env",
                "DEMO_KEY",
            ]
        )
        == 0
    )
    capfd.readouterr()
    p = load_project(root)
    b = p.registry.resolve("sample-01")
    qs = {k: Queue(tmp_path / (k + ".sqlite3")) for k in "abc"}
    paths = {k: q.path for k, q in qs.items()}
    responses = []

    def model(*args, **kwargs):
        body, cost = responses.pop(0)
        return Execution(
            body, model=b.model, usage={"total_tokens": cost} if cost is not None else None
        )

    monkeypatch.setattr("agent_dispatch.worker.run_api", model)

    def direct(
        alias,
        key,
        tokens=140,
        *,
        text=TEXT,
        contract=CHECK,
        first=None,
        body=GOOD,
        missing_model=False,
        decision=None,
        manual=False,
        kind="api",
        metered=True,
        truncated=False,
        model_id=None,
        repair_json=False,
    ):
        q = qs[alias]
        job = Job(
            key,
            text,
            "extract",
            b.route,
            kind,
            pool=b.pool,
            binding_hash=b.fingerprint,
            requested_model=model_id or b.model,
            acceptance=contract,
            retry_on_reject=first is not None,
            repair_json=repair_json,
        )
        task = q.submit(job, decision=decision)
        for content in [body] if first is None else [first, body]:
            claim = q.claim(task, b.limits, timeout=5, credential_refs=b.credential_refs)
            usage = {"total_tokens": tokens} if tokens is not None else None
            if kind == "cli" and metered:
                usage.update(
                    messages_v1=1,
                    prompt_tokens=tokens - 20,
                    cached_tokens=5,
                    cache_creation_input_tokens=7,
                    completion_tokens=20,
                )
            q.finish(
                claim,
                Execution(
                    content,
                    model=None if missing_model else (model_id or b.model),
                    usage=usage,
                    exit_code=0 if kind == "cli" else None,
                    reported_success=not truncated,
                    error="truncated" if truncated else None,
                    http_status=200,
                ),
                10_000_000,
            )
        if manual:
            q.review(task, digest(body), accept=True)
        return dict(queue=alias, key=key)

    def auto(key, answers=None, *, text=TEXT, retry=False):
        responses.extend(answers or [(GOOD, 100)])
        policy = POLICY | ({"min_first_pass_bps": 5000} if retry else {})
        r = optimize(
            p,
            qs["c"],
            policy,
            key=key,
            kind="extract",
            text=text,
            contract=CHECK,
            expected_sha256=None,
            retry=retry,
            preview=False,
            approved=None,
        )
        assert not responses
        return r

    for n in range(5):
        direct("c", f"warm-{n}", 100, text=f"Extract sample {n}")

    def case(name="case-1", *, retained=False):
        return dict(
            id=name,
            A=dict(queue="a", key=name, host="script"),
            B=dict(queue="b", key=name, host="script"),
            C=dict(queue="c", host="script", **({"retained": True} if retained else {"key": name})),
        )

    def report(*rows):
        return delivery.compare(dict(schema=delivery.SCHEMA, cases=list(rows)), paths)

    return SimpleNamespace(
        project=p,
        responses=responses,
        qs=qs,
        paths=paths,
        direct=direct,
        auto=auto,
        case=case,
        report=report,
    )


def test_full_replay_is_read_only_and_uses_no_forecast_estimates(lab, tmp_path, capfd):
    x = lab.case()
    lab.direct("a", x["id"], 500)
    lab.direct("b", x["id"], 180)
    r = lab.auto(x["id"])
    assert r["state"] == "accepted"
    x["C"]["host"] = dict(
        coordination=[lab.direct("a", "follow", 10)], acceptance=[lab.direct("a", "verify", 20)]
    )
    path = tmp_path / "data.json"
    path.write_bytes(encode_json(dict(schema=delivery.SCHEMA, cases=[x])))
    before = {k: p.read_bytes() for k, p in lab.paths.items()}
    args = ["delivery", str(path)]
    for alias, db in lab.paths.items():
        args.extend(["--queue", f"{alias}={db}"])
    capfd.readouterr()
    assert main(args) == 0
    stdout, err = capfd.readouterr()
    assert not err
    result = json.loads(stdout)
    assert lab.report(x) == result
    assert all(p.read_bytes() == before[k] for k, p in lab.paths.items())
    assert not any(
        t in stdout for t in ("demo-value", "Extract the result", "answer", str(tmp_path))
    )
    row = result["cases"][0]
    assert row["A"]["total_tokens"] == 500 and row["B"]["total_tokens"] == 180
    assert row["C"]["executor_tokens"] == 100 and row["C"]["total_tokens"] == 130
    assert row["C"]["first_pass"] and row["C"]["attempts"] == 3
    assert row["C"]["elapsed_ns"] >= 20_000_000
    totals = result["totals"]
    assert totals["C"]["accepted"] == totals["C"]["first_pass"] == 1
    assert totals["C_vs_A"] == dict(comparable=True, total_tokens_delta=-370, reduction_ratio=0.74)
    assert totals["C_vs_B"]["total_tokens_delta"] == -50
    assert result["human_ms"] is result["measured_cost"] is None
    assert (
        main(
            [
                "--db",
                str(lab.paths["c"]),
                "forecast",
                r["plan_sha256"],
                "--coordination-tokens",
                "10",
                "--acceptance-tokens",
                "20",
            ]
        )
        == 0
    )
    assert lab.report(x) == result
    x["C"]["host"] = "script"
    with pytest.raises(ValueError, match="delivery_host_conflict"):
        lab.report(x)


def test_automatic_repair_and_host_redo_are_distinct(lab):
    for n in range(5):
        lab.direct("c", f"quality-{n}", 100, first="wrong")
    x = lab.case()
    lab.direct("a", x["id"], 250, kind="cli")
    lab.direct("b", x["id"], 125, body="wrong")
    x["B"]["redo"] = lab.direct("a", "rebuild", 300)
    lab.auto(x["id"], answers=[("wrong", 71), (GOOD, 90)], retry=True)
    row = lab.report(x)["cases"][0]
    assert row["B"]["accepted"] and not row["B"]["first_pass"]
    assert row["B"]["host_redo"] and row["B"]["redo_tokens"] == 300
    assert row["B"]["failed_tokens"] == 125 and row["B"]["total_tokens"] == 425
    assert row["C"]["accepted"] and not row["C"]["first_pass"]
    assert row["C"]["repairs"] == 1 and row["C"]["failed_tokens"] == 71
    assert row["C"]["total_tokens"] == 161 and row["C"]["executor_attempts"] == 2
    assert row["C_vs_B"]["total_tokens_delta"] == -264


def test_case_totals_keep_missing_costs_and_failures(lab):
    x, y = lab.case(), lab.case("case-2")
    for i, r in enumerate([x, y]):
        text = TEXT + str(i)
        lab.direct("a", r["id"], 500, text=text)
        lab.direct("b", r["id"], 130, text=text, first="wrong" if i else None)
        lab.auto(r["id"], answers=[("wrong", 40)] if i else [(GOOD, 110)], text=text)
    totals = lab.report(x, y)["totals"]
    assert totals["C"]["first_pass"] == totals["C"]["accepted"] == 1
    assert totals["C"]["failed_tokens"] == 40
    assert totals["C"]["total_tokens"] == 150
    assert totals["C_vs_A"]["total_tokens_delta"] is None
    assert totals["B"]["repairs"] == 1 and totals["B"]["total_tokens"] == 390
    y["C"]["redo"] = lab.direct("a", "redo", 215, text=TEXT + "1")
    y["C"]["host"] = {"coordination": []}
    r = lab.report(x, y)
    assert r["cases"][1]["C"]["accepted"] and r["cases"][1]["C"]["host_redo"]
    assert r["totals"]["C"]["known_tokens"] == 365
    assert r["totals"]["C"]["total_tokens"] is None
    y["C"]["host"]["acceptance"] = []
    assert lab.report(x, y)["totals"]["C_vs_A"]["total_tokens_delta"] == -635


def test_retention_never_looks_like_automatic_delivery(lab):
    x = lab.case(retained=True)
    lab.direct("a", x["id"], 0)
    lab.direct("b", x["id"], 320)
    r = lab.report(x)["cases"][0]
    assert not r["C"]["accepted"] and r["C"]["total_tokens"] is None
    assert r["C"]["attempts"] == 0 and r["C"]["elapsed_ns"] is None
    assert not r["C_vs_B"]["comparable"]
    x["C"]["redo"] = lab.direct("a", "retained-rebuild", 220)
    r = lab.report(x)["cases"][0]
    assert r["C"]["accepted"] and r["C"]["total_tokens"] == 220
    assert not r["C"]["first_pass"] and not r["C"]["assignment_verified"]
    assert not r["C_vs_B"]["comparable"]


def test_unknown_and_zero_readings_are_different(lab):
    x = lab.case()
    lab.direct("a", x["id"], 0)
    lab.direct("b", x["id"], None)
    lab.auto(x["id"])
    r = lab.report(x)["totals"]
    assert r["A"]["total_tokens"] == 0 and r["B"]["total_tokens"] is None
    assert r["C_vs_A"]["total_tokens_delta"] == 100 and r["C_vs_A"]["reduction_ratio"] is None
    assert r["C_vs_B"]["reduction_ratio"] is None
    del x["C"]["host"]
    r = lab.report(x)["cases"][0]
    assert r["C"]["coordination_tokens"] is r["C"]["acceptance_tokens"] is None
    assert r["C"]["total_tokens"] is r["C_vs_A"]["total_tokens_delta"] is None


def test_automatic_job_missing_usage_never_counts_as_free(lab):
    x = lab.case()
    for alias in "ab":
        lab.direct(alias, x["id"])
    lab.auto(x["id"], answers=[(GOOD, None)])
    r = lab.report(x)["totals"]
    assert r["C"]["accepted"] == 1 and r["C"]["metered_attempts"] == 0
    assert r["C"]["known_tokens"] is r["C"]["total_tokens"] is None
    assert r["C_vs_A"]["total_tokens_delta"] is None


@pytest.mark.parametrize(
    "change",
    [
        {"text": "different"},
        {"contract": None},
        {
            "contract": acceptance.compile_contract(
                encode_json(
                    dict(schema=acceptance.SCHEMA, checks=[{"path": [], "equals": {"answer": 18}}])
                )
            )
        },
    ],
)
def test_same_question_and_same_full_check_required(lab, change):
    x = lab.case(retained=True)
    lab.direct("a", x["id"])
    lab.direct("b", x["id"], manual=change.get("contract", "") is None, **change)
    with pytest.raises(ValueError, match="delivery_case_mismatch"):
        lab.report(x)


def test_manual_review_cannot_prove_a_pass(lab):
    x = lab.case(retained=True)
    for k in "ab":
        lab.direct(k, x["id"], contract=None, manual=True)
    r = lab.report(x)["cases"][0]
    assert r["A"]["total_tokens"] == 140
    assert not r["A"]["accepted"] and not r["A"]["comparable"]


def test_unknown_identity_and_non_pinned_selection_cannot_prove_gain(lab):
    x = lab.case()
    lab.direct("a", x["id"], missing_model=True)
    lab.direct("b", x["id"], decision={"candidates": [{}, {}], "pinned": False})
    lab.auto(x["id"])
    r = lab.report(x)["cases"][0]
    assert not r["A"]["models_verified"] and not r["B"]["assignment_verified"]
    assert r["C_vs_A"]["reduction_ratio"] is None and r["C_vs_B"]["reduction_ratio"] is None


@pytest.mark.parametrize(
    "change",
    [
        "UPDATE jobs SET artifact='other' WHERE submit_key LIKE 'cs-%'",
        "UPDATE attempts SET observation=json_set(observation,'$.usage.total_tokens',1)",
        "UPDATE cascade_steps SET spec_sha='0'",
        "UPDATE cascade_steps SET part='other'",
        "UPDATE forecasts_v1 SET checksum='invalid'",
        "UPDATE optimized_plans_v1 SET checksum='invalid'",
        "DELETE FROM cascade_steps",
    ],
)
def test_changed_automatic_evidence_fails_closed(lab, change):
    x = lab.case()
    for alias in "ab":
        lab.direct(alias, x["id"])
    lab.auto(x["id"])
    with lab.qs["c"]._connect(write=True) as db:
        db.execute(change)
    with pytest.raises(ValueError, match="changed|corrupt"):
        lab.report(x)


def test_ordinary_task_cannot_pose_as_optimization_or_hide_a_chain(lab):
    x = lab.case()
    for alias in "abc":
        lab.direct(alias, x["id"])
    with pytest.raises(ValueError, match="delivery_optimized_required"):
        lab.report(x)
    lab.auto("actual")
    with lab.qs["c"]._connect() as db:
        key = db.execute("SELECT submit_key FROM jobs WHERE submit_key LIKE 'cs-%'").fetchone()[0]
    x["C"]["key"] = "actual"
    x["B"] = dict(queue="c", key=key, host="script")
    with pytest.raises(ValueError, match="delivery_requires_whole_chain"):
        lab.report(x)


def test_no_double_counting_across_roles_copies_and_cases(lab, tmp_path):
    x = lab.case(retained=True)
    ref = lab.direct("a", x["id"])
    lab.direct("b", x["id"])
    x["B"]["host"] = dict(coordination=[ref])
    with pytest.raises(ValueError, match="delivery_duplicate"):
        lab.report(x)
    del x["B"]["host"]
    with pytest.raises(ValueError, match="delivery_duplicate"):
        lab.report(x, dict(x, id="other"))
    copied = tmp_path / "cloned.db"
    with copied.open("wb") as stream:
        stream.write(lab.paths["a"].read_bytes())
    copied.chmod(0o600)
    lab.paths["copy"] = copied
    x["C"]["redo"] = dict(ref, queue="copy")
    with pytest.raises(ValueError, match="delivery_duplicate"):
        lab.report(x)


def test_redo_must_be_distinct_and_follow_rejected_work(lab):
    x = lab.case(retained=True)
    for alias in "ab":
        lab.direct(alias, x["id"])
    x["B"]["redo"] = lab.direct("a", "redo")
    with pytest.raises(ValueError, match="delivery_invalid_redo"):
        lab.report(x)
    x["B"]["key"] = "failure"
    lab.direct("b", "failure", body="bad")
    x["B"]["redo"] = lab.direct("a", "another", text="different")
    with pytest.raises(ValueError, match="delivery_case_mismatch"):
        lab.report(x)


@pytest.mark.parametrize(
    "spec",
    [
        {"queue": "../private", "key": "test"},
        {"queue": "a", "key": "test", "path": "x"},
        {"queue": "a", "key": "test", "host": {"coordination_tokens": 0}},
        {"queue": "a", "key": "test", "host": {"coordination": "0"}},
        {
            "queue": "a",
            "key": "test",
            "host": {"acceptance": [{"queue": "a", "key": "test", "url": "x"}]},
        },
        {"queue": "a", "key": "test", "retained": True},
        {"queue": "a", "key": "test", "host": 0},
    ],
)
def test_manifest_cannot_supply_paths_or_freeform_token_counts(lab, spec):
    x = lab.case()
    lab.direct("a", "test")
    x["A"] = spec
    with pytest.raises(ValueError, match="invalid_delivery|delivery_unknown_queue"):
        lab.report(x)


def test_no_creation_or_reuse_of_probe(lab, tmp_path):
    x = lab.case(retained=True)
    lab.direct("a", x["id"], decision={"probe": True})
    with pytest.raises(ValueError, match="delivery_probe"):
        lab.report(x)
    lab.paths["a"] = tmp_path / "unknown.db"
    with pytest.raises(ValueError, match="queue_not_found"):
        lab.report(x)
    assert not lab.paths["a"].exists()


@pytest.mark.parametrize(
    "flags,code",
    [
        (["--queue", "default=any"], "invalid_delivery_queue"),
        (["--queue", "a=x", "--queue", "a=y"], "invalid_delivery_queue"),
        (["--queue", "a="], "invalid_delivery_queue"),
        (["--queue", "./path=x"], "invalid_delivery_queue"),
        ([], "invalid_delivery"),
    ],
)
def test_cli_schema_errors(tmp_path, capfd, flags, code):
    f = tmp_path / "case.json"
    f.write_text('{"schema":"a","schema":"b"}')
    assert main(["delivery", str(f), *flags]) == 2
    assert json.loads(capfd.readouterr().err) == {"error": code}


def test_each_automated_node_of_one_workflow_has_separate_intent(lab):
    from agent_dispatch.workflow import workflow

    first = dict(id="one", type="extract", text=TEXT, acceptance=json.loads(CHECK))
    second = dict(first, id="two", needs=["one"], text=TEXT + " Again.")
    data = dict(
        id="release",
        schema="agent-dispatch.workflow/v1",
        policy=POLICY,
        nodes=[first, second],
        budget=dict(max_attempts=2, max_output_tokens=512),
    )
    q = lab.qs["c"]
    preview = workflow(lab.project, q, data)
    lab.responses.extend([(GOOD, 111), (GOOD, 112)])
    outcome = workflow(lab.project, q, data, approved=preview["plan_sha256"], execute=True)
    assert outcome["state"] == "accepted"
    cases = []
    for node, spec in zip(outcome["nodes"], data["nodes"], strict=True):
        row = lab.case(node["id"])
        row["C"]["key"] = node["key"]
        for arm in "ab":
            lab.direct(arm, node["id"], text=spec["text"])
        cases.append(row)
    r = lab.report(*cases)
    assert r["totals"]["C"]["total_tokens"] == outcome["cost"]["total_tokens"] == 223
    assert r["totals"]["C"]["first_pass"] == 2


@pytest.mark.parametrize("unverified", ["missing_token_mark", "review", "failed", "no_model"])
def test_unknown_cli_and_failed_host_tasks_cannot_support_savings(lab, unverified):
    x = lab.case()
    lab.direct("a", x["id"])
    lab.direct("b", x["id"])
    lab.auto(x["id"])
    ref = lab.direct(
        "a",
        "auxiliary",
        60,
        body="wrong" if unverified == "failed" else GOOD,
        manual=unverified == "review",
        contract=None if unverified == "review" else CHECK,
        kind="cli",
        metered=unverified != "missing_token_mark",
        missing_model=unverified == "no_model",
    )
    x["C"]["host"] = dict(coordination=[], acceptance=[ref])
    r = lab.report(x)["cases"][0]
    assert not r["C_vs_A"]["comparable"] and not r["C_vs_B"]["comparable"]
    assert r["C"]["total_tokens"] == (None if unverified == "missing_token_mark" else 160)
    assert r["C"]["acceptance_attempts"] == 1
    if unverified == "failed":
        assert r["C"]["failed_tokens"] == 60 and not r["C"]["host_checks_passed"]


def test_zero_attempt_cannot_be_reused_as_host_overhead(lab):
    x = lab.case(retained=True)
    ref = lab.direct("a", x["id"], 0)
    lab.direct("b", x["id"])
    x["A"]["host"] = {"coordination": [ref], "acceptance": []}
    with pytest.raises(ValueError, match="delivery_duplicate"):
        lab.report(x)


def test_failed_managed_process_still_accounts_for_upstream_meter(lab):
    x = lab.case()
    lab.direct("a", x["id"])
    lab.direct("b", x["id"], 188, kind="cli", truncated=True, body=None)
    lab.auto(x["id"])
    row = lab.report(x)["cases"][0]
    assert row["B"]["total_tokens"] == row["B"]["failed_tokens"] == 188
    assert not row["B"]["accepted"] and row["C_vs_B"]["total_tokens_delta"] is None


@pytest.fixture
def savings(lab, tmp_path, capfd):
    def read(*rows, human=False, error=False):
        path = tmp_path / "savings.json"
        path.write_bytes(encode_json(dict(schema=delivery.SCHEMA, cases=list(rows))))
        args = ["savings", "--manifest", str(path)]
        if not human:
            args.append("--json")
        for k, p in lab.paths.items():
            args.extend(["--queue", f"{k}={p}"])
        before = {k: p.read_bytes() for k, p in lab.paths.items()}
        capfd.readouterr()
        status = main(args)
        out, err = capfd.readouterr()
        assert status == (2 if error else 0), err
        assert all(p.read_bytes() == before[k] for k, p in lab.paths.items())
        assert all(
            value not in out + err for value in (TEXT, GOOD, "case-1", "fixture", str(tmp_path))
        )
        if error:
            assert not out
            return json.loads(err)["error"]
        assert not err
        return out if human else json.loads(out)

    return read


def test_savings_uses_actual_model_across_roles(lab, savings):
    x = lab.case()
    lab.direct("a", x["id"], 500, model_id="main-mode")
    lab.direct("b", x["id"], 130)
    lab.auto(x["id"])
    x["C"]["host"] = dict(
        coordination=[lab.direct("a", "supervise", 10, model_id="main-mode")],
        acceptance=[lab.direct("a", "check", 20, model_id="main-mode")],
    )
    r = savings(x)
    assert r["mode"] == "comparison" and r["case_count"] == 1
    t = r["comparison"]
    assert t["A"]["main_model_tokens"] == 500 and t["C"]["main_model_tokens"] == 30
    assert t["C_vs_A"]["main_model_tokens_delta"] == -470
    assert t["C_vs_A"]["main_model_reduction_ratio"] == 0.94
    assert t["C_vs_A"]["total_tokens_delta"] == -370
    assert t["C_vs_A"]["reduction_ratio"] == 0.74
    assert t["C_vs_B"]["main_model_tokens_delta"] == 30
    assert t["C_vs_B"]["main_model_reduction_ratio"] is None
    assert t["C_vs_B"]["total_tokens_delta"] == 0
    summary = savings(x, human=True)
    assert "少用 370" in summary and "少用 470" in summary
    assert "多用 30" in summary and "持平" in summary


def test_savings_same_model_and_local_repair_are_not_free(lab, savings):
    x = lab.case()
    lab.direct("a", x["id"], 100, body='{"answer":17,}', repair_json=True)
    lab.direct("b", x["id"], 80)
    lab.auto(x["id"])
    t = savings(x)["comparison"]
    assert t["A"]["first_pass"] == 0 and t["A"]["accepted"] == t["A"]["json_repairs"] == 1
    assert t["C"]["main_model_tokens"] == 100
    assert t["C_vs_A"]["main_model_tokens_delta"] == 0
    assert t["C_vs_B"]["main_model_tokens_delta"] == 20
    assert t["C_vs_B"]["main_model_reduction_ratio"] == -0.25


@pytest.mark.parametrize("missing", ["retained", "host", "meter", "approval", "model"])
def test_savings_missing_evidence_never_borrows_comparable_cases(lab, savings, missing):
    x = lab.case()
    y = lab.case("two", retained=missing == "retained")
    for row in (x, y):
        lab.direct("a", row["id"], 500)
        lab.direct("b", row["id"], 180)
    lab.auto(x["id"])
    if missing == "retained":
        y["C"]["redo"] = lab.direct("a", "redo", 1)
    else:
        status = (
            [("wrong", 10)]
            if missing == "approval"
            else [(GOOD, None)]
            if missing == "meter"
            else None
        )
        lab.auto(y["id"], status)
    if missing == "host":
        del y["C"]["host"]
    elif missing == "model":
        y["C"]["host"] = {
            "coordination": [lab.direct("a", "aux", 25, missing_model=True)],
            "acceptance": [],
        }
    totals = savings(x, y)["comparison"]
    assert not totals["C_vs_A"]["comparable"]
    for key in (
        "total_tokens_delta",
        "reduction_ratio",
        "main_model_tokens_delta",
        "main_model_reduction_ratio",
    ):
        assert totals["C_vs_A"][key] is totals["C_vs_B"][key] is None
    assert "节省未知" in savings(x, y, human=True)


def test_savings_delegates_manifest_errors_to_delivery(lab, savings):
    x = lab.case()
    lab.direct("a", x["id"], 400, text="something else")
    lab.direct("b", x["id"], 150)
    lab.auto(x["id"])
    assert savings(x, error=True) == "delivery_case_mismatch"
