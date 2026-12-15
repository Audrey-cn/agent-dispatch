"""Independent API grants, synthetic receipts and one private database per test."""

import json
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest

from agent_dispatch import http_api
from agent_dispatch.cascade import cascade, compact
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.worker import run_job

RULE = {"schema": "agent-dispatch.acceptance/v1", "checks": [{"path": [], "equals": {"k": True}}]}
ONE = {"id": "first", "text": "request-one", "acceptance": RULE}
TWO = {"id": "second", "text": "request-two", "expected_sha256": digest("two-secret")}
GOOD = '{"k":true}'
BAD = "previous-answer-do-not-forward"
USAGE = {"total_tokens": 15, "prompt_tokens": 10, "completion_tokens": 5}


@pytest.fixture
def lab(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "config"))

    def cli(*args, code=0):
        status = main(["--project", "lab", *args])
        out, err = capfd.readouterr()
        assert status == code, (out, err)
        assert "test-credential" not in out + err and BAD not in out + err
        return json.loads(err if code == 2 else out)

    roles = {}
    for n, name in enumerate(["worker", "repair", "lead"]):
        env = "FIXTURE_" + name.upper()
        monkeypatch.setenv(env, "test-credential-" + name)
        cli(
            "init",
            *(["--add"] if n else []),
            "--type",
            name,
            "--model",
            name,
            "--prefix",
            name,
            "--key-env",
            env,
            "--max-attempts",
            "24",
            "--max-tokens",
            "128",
            "--provider",
            "deepseek",
            "--pool",
            "lead" if name == "lead" else "other",
        )
        roles[name] = {"type": name, "route": name + "-01"}
    path = Path("plan.json")
    project = load_project(Path("lab"))
    q = Queue(Path("lab/jobs.sqlite3"))
    calls = []
    results = []

    def request(endpoint, model, env, prompt, **kwargs):
        calls.append((model, prompt))
        assert kwargs["max_tokens"] == 128
        r = results.pop(0)
        if callable(r):
            return r(model)
        if isinstance(r, Execution):
            return r
        return Execution(artifact=r, model=model, usage=USAGE)

    monkeypatch.setattr("agent_dispatch.worker.run_api", request)

    def write(parts=None, stages=None, **budget):
        data = dict(
            schema="agent-dispatch.cascade/v1",
            id="trial",
            replayable=True,
            parts=parts if parts is not None else [ONE],
            stages=stages if stages is not None else roles,
            budget={"max_attempts": 9, "max_output_tokens": 1152, **budget},
        )
        path.write_bytes(encode_json(data))
        return data

    write()

    def show(**args):
        return cascade(project, q, path, **args)

    def run(sha=None, **args):
        return show(approved=sha or show()["plan_sha256"], execute=True, **args)

    return SimpleNamespace(**locals())


def test_mixed_completion_only_passes_one_failed_part(lab):
    s = lab
    s.write([ONE, TWO])
    sha = s.show()["plan_sha256"]
    assert not s.q.recent()
    assert s.show(approved=sha)["state"] == "preview"
    s.results.extend([BAD, "two-secret", '{"k":1}', GOOD])
    step = s.run(sha, steps=2)
    assert step["next"] == {"stage": "repair", "route": "repair-01", "part": "first"}
    assert step["accepted"] == 1 and len(compact(step)["attention"]) == 1
    with pytest.raises(ValueError, match="part_unavailable"):
        s.show(approved=sha, part="first")
    assert s.show(approved=sha, part="second")["untrusted_artifact"] == "two-secret"
    final = s.run(sha)
    assert final["state"] == "accepted" and s.run(sha) == final
    assert [model for model, _ in s.calls] == ["worker", "worker", "repair", "lead"]
    for _, prompt in s.calls[2:]:
        assert "request-one" in prompt and "check_failed" in prompt
        assert all(secret not in prompt for secret in ("request-two", "two-secret", BAD, GOOD))
    assert not any(
        x in json.dumps(final) for x in (BAD, "request-one", "two-secret", "fixture-key")
    )
    assert not compact(final)["attention"]
    assert compact(final)["token_summary"] == (
        "验收 2/2，派工 60 Token，主模型 15，未通过 30，返工 15，接管 15"
    )
    assert len(encode_json(compact(final))) < len(encode_json(final)) // 2
    cost = final["cost"]
    assert cost["total_tokens"] == 60 and cost["failed_cost"]["total_tokens"] == 30
    assert cost["takeover_cost"]["attempts"] == 1
    assert cost["by_pool"]["lead"]["attempts"] == 1
    report = s.cli("tokens", "--cascade", "trial", "--json")
    assert report["total_tokens"] == 60 and report["metered_attempts"] == 4
    assert report["by_stage"]["takeover"]["total_tokens"] == 15
    assert report["by_stage"]["repair"]["total_tokens"] == 15
    assert report["by_outcome"]["failed"]["total_tokens"] == 30
    assert report["by_stage"]["worker"]["total_tokens"] == 30
    assert s.show(approved=sha, part="first")["untrusted_artifact"] == GOOD


@pytest.mark.parametrize(
    "budget,reason,count",
    [
        ({"max_attempts": 1}, "attempt_limit", 1),
        ({"max_output_tokens": 255}, "output_limit", 1),
        ({"max_lead_attempts": 0}, "lead_limit", 2),
        ({"max_input_bytes": 12}, "input_limit", 1),
        ({"stop_after_tokens": 15}, "token_stop", 1),
        ({"max_input_bytes": 1}, "input_limit", 0),
    ],
)
def test_hard_budgets_and_soft_stop_survive_resume(lab, budget, reason, count):
    s = lab
    s.write(**budget)
    s.results.extend([BAD, BAD, GOOD])
    result = s.run()
    assert result["state"] == "blocked" and result["blocked_by"] == reason
    assert len(s.calls) == result["cost"]["attempts"] == count
    assert s.run() == result and len(s.calls) == count


def test_same_lead_named_worker_still_spends_lead_limit(lab):
    s = lab
    s.write(stages={"worker": s.roles["lead"], "lead": s.roles["lead"]}, max_lead_attempts=1)
    s.results.extend([BAD, GOOD])
    result = s.run()
    assert result["blocked_by"] == "lead_limit"
    assert compact(result)["cost"]["lead_tokens"] == 15
    assert compact(result)["cost"]["takeover_tokens"] == 0
    assert len(s.calls) == 1


@pytest.mark.parametrize(
    "usage", [None, {"completion_tokens": 2}, {"prompt_tokens": 20, "total_tokens": 5}]
)
def test_partial_metering_closes_opt_in_stop(lab, usage):
    s = lab
    s.write(stop_after_tokens=900)
    s.results.append(Execution(artifact=BAD, model="worker", usage=usage))
    r = s.run()
    assert r["blocked_by"] == "usage_unknown" and r["cost"]["total_tokens"] is None
    receipt = compact(r)
    assert "派工 Token 总量未知（0/1 次可计量）" in receipt["token_summary"]
    assert receipt["cost"]["known_tokens"] is receipt["cost"]["failed_tokens"] is None
    assert s.run() == r and len(s.calls) == 1


@pytest.mark.parametrize(
    "response,state",
    [
        (Execution(error="timeout", model="worker"), "reconcile"),
        (Execution(error="network_error"), "reconcile"),
        (Execution(error="rate_limited", model="worker", http_status=429), "review"),
        (Execution(error="permission_required", model="worker"), "review"),
        (Execution(artifact=BAD, model="unapproved"), "review"),
        (Execution(artifact=GOOD), "review"),
        (Execution(artifact=GOOD, model="worker", http_status=401), "review"),
        (Execution(artifact=BAD, model="worker", reported_success=False), "review"),
        (Execution(artifact=BAD, model="worker", tool_receipt="ok"), "review"),
    ],
)
def test_ambiguous_or_conflicting_receipt_never_hands_off(lab, response, state):
    s = lab
    s.results.append(response)
    r = s.run()
    assert r["state"] == state and r["accepted"] == 0
    assert s.run() == r
    if state == "reconcile":
        ev = r["parts"][0]["trace"][0]
        s.q.resolve(ev["task_id"], ev["attempt_id"])
        assert s.run()["state"] == "review"
    assert len(s.calls) == 1


@pytest.mark.parametrize(
    "extra", [{"refusal": "denied"}, {"tool_calls": [{}]}, {"function_call": {"name": "x"}}]
)
def test_truncated_tool_or_refusal_is_not_an_output_retry(extra):
    data = dict(
        choices=[dict(finish_reason="length", message={"content": "", **extra})], model="worker"
    )
    assert http_api._parse(encode_json(data), "not-in-output").error in (
        "invalid_response",
        "unsupported_tool_call",
    )


@pytest.mark.parametrize(
    "first", [Execution(error="truncated", model="worker"), Execution(model="worker")]
)
def test_retryable_empty_or_truncated(lab, first):
    s = lab
    s.results.extend([first, GOOD])
    assert s.run()["state"] == "accepted" and len(s.calls) == 2


@pytest.mark.parametrize(
    "reason",
    ["cli_unavailable", "missing_environment", "unsupported_platform", "free_tier_unconfirmed"],
)
def test_preflight_gate_blocks_cascade_without_calling_model(lab, monkeypatch, reason):
    s = lab

    def fail(_self):
        raise ValueError(reason)

    monkeypatch.setattr("agent_dispatch.worker.Binding.preflight", fail)
    result = s.run()
    assert result["state"] == "blocked" and result["blocked_by"] == reason
    assert len(s.calls) == 0


def test_pending_task_cannot_run_outside_approved_plan(lab, monkeypatch):
    s = lab
    monkeypatch.delenv("FIXTURE_WORKER")
    result = s.run()
    assert result["state"] == "blocked" and result["blocked_by"] == "missing_credential"
    task = result["parts"][0]["trace"][0]["task_id"]
    assert len(s.calls) == 0
    monkeypatch.setenv("FIXTURE_WORKER", "test-credential-restored")
    binding = s.project.registry.resolve("worker-01")
    with pytest.raises(ValueError, match="cascade_required"):
        run_job(s.q, task, binding)
    with s.q._connect(write=True) as db:
        assert not db.execute("SELECT 1 FROM attempts").fetchone()
        with pytest.raises(sqlite3.IntegrityError, match="cascade_required"):
            db.execute(
                "INSERT INTO attempts(attempt_id,task_id,state,started_at,deadline,claim_version) "
                "VALUES ('old',?, 'running',1,2,5)",
                (task,),
            )
    s.results.append(GOOD)
    assert s.run()["state"] == "accepted"
    assert s.q.recent()[0]["task_id"] == task


def test_pool_exhaustion_does_not_redirect_to_lead(lab):
    s = lab
    s.results.extend([BAD, GOOD])
    s.run(steps=1)
    now = time.time()
    s.q.set_quota(
        "other", remaining=0, reserve=0, source="manual", observed_at=now, valid_until=now + 90
    )
    assert s.run()["blocked_by"] == "quota_reserve" and len(s.calls) == 1
    assert not any(p["pool"] == "lead" for p in s.q.pools())


def test_concurrent_hosts_cannot_duplicate_a_call_or_repeat_cancelled(lab):
    s = lab
    start, done = Event(), Event()

    def wait(model):
        start.set()
        assert done.wait(timeout=10)
        return Execution(artifact=GOOD, model=model)

    s.results.append(wait)
    with ThreadPoolExecutor(2) as pool:
        run = pool.submit(s.run)
        assert start.wait(timeout=10)
        pending = s.run()
        assert pending["state"] == "running"
        task = pending["parts"][0]["trace"][0]["task_id"]
        s.q.cancel(task)
        done.set()
        assert run.result()["state"] == "failed"
    assert s.run()["state"] == "failed" and len(s.calls) == 1


@pytest.mark.parametrize(
    "change",
    [
        {"replayable": False},
        {"extra": 1},
        {"parts": []},
        {"parts": [ONE, ONE]},
        {
            "parts": [
                ONE
                | {
                    "acceptance": {
                        "schema": RULE["schema"],
                        "checks": [{"path": ["k"], "equals": True}],
                    }
                }
            ]
        },
        {"parts": [TWO | {"expected_sha256": None}]},
        {"parts": [TWO | {"text": " "}]},
        {"stages": {}},
        {"stages": {"repair": {"type": "worker", "route": "worker-01"}}},
        {"stages": {"worker": {"type": "worker", "route": "lead-01"}}},
        {"budget": {"max_attempts": True, "max_output_tokens": 1024}},
        {"budget": {"max_attempts": 2, "max_output_tokens": 1024, "price": 0}},
    ],
)
def test_strict_declarations(lab, change):
    s = lab
    s.path.write_bytes(encode_json(s.write() | change))
    with pytest.raises(ValueError):
        s.show()
    assert not s.q.recent()


def test_no_execution_without_pin_and_no_cross_project_or_changed_plan(lab):
    s = lab
    p = s.show()["plan_sha256"]
    for kwargs in ({"execute": True}, {"part": "first"}, {"steps": 1}):
        with pytest.raises(ValueError):
            s.show(**kwargs)
    with pytest.raises(ValueError, match="stale_cascade"):
        cascade(s.project, Queue(Path("elsewhere.sqlite3")), s.path, approved=p, execute=True)
    s.write(max_attempts=1)
    with pytest.raises(ValueError, match="stale_cascade"):
        s.run(p)
    assert not s.calls
    s.results.append(GOOD)
    s.run()
    s.write(max_attempts=2)
    with pytest.raises(ValueError, match="cascade_conflict"):
        s.show()


@pytest.mark.parametrize("mutation", ["body", "receipt", "spec", "state", "failed-proof"])
def test_recompute_evidence_before_returning_any_data_or_retry(lab, mutation):
    s = lab
    s.results.append(BAD if mutation == "failed-proof" else GOOD)
    s.run(steps=1)
    with s.q._connect(write=True) as db:
        db.execute(
            {
                "body": "UPDATE jobs SET artifact='bad'",
                "receipt": "UPDATE attempts SET observation=json_set(observation,'$.artifact_sha256','bad')",
                "spec": "UPDATE jobs SET spec=json_set(spec,'$.brief','changed')",
                "state": "UPDATE jobs SET state='failed'",
                "failed-proof": "UPDATE attempts SET observation=json_set(observation,'$.verification.sha256','bad')",
            }[mutation]
        )
    with pytest.raises(ValueError, match="cascade_evidence_changed"):
        s.run()
    assert len(s.calls) == 1


def test_cli_minimal_recovery_and_failed_output(lab):
    s = lab
    args = ["cascade", str(s.path)]
    sha = s.cli(*args)["plan_sha256"]
    assert s.cli(*args, "--execute", code=2)["error"] == "cascade_approval_required"
    s.results.extend([BAD, BAD, BAD])
    pin = [*args, "--if-plan", sha]
    for step in (1, 2, 3):
        r = s.cli(*pin, "--steps", "1", "--execute", "--compact", code=1)
        assert r["cost"]["attempts"] == step
    assert r["state"] == "failed" and len(r["attention"]) == 1
    assert s.cli(*pin, "--part", "first", code=2)["error"] == "cascade_part_unavailable"
    assert s.cli(*pin, "--execute", code=1)["state"] == "failed" and len(s.calls) == 3


def test_row_diagnosis_passes_only_bounded_ordinals_into_repair(lab):
    s = lab
    target = [{"private": "independent"}] * 12
    check = {"schema": RULE["schema"], "checks": [{"path": [], "equals": target}]}
    s.write(parts=[ONE | {"acceptance": check}])
    s.results.extend(
        [json.dumps([target[0]] + [{"bad": "do-not-forward"}] * 11), json.dumps(target)]
    )
    first = s.run(steps=1)
    hint = compact(first)["attention"][0]["last"]["check"]
    assert hint == {
        "check": 1,
        "reason": "value_mismatch",
        "rows": list(range(2, 10)),
        "more_rows": True,
    }
    assert "do-not-forward" not in json.dumps(first)
    assert s.run()["state"] == "accepted"
    prompt = s.calls[-1][1]
    assert "2,3,4,5,6,7,8,9" in prompt
    assert all(x not in prompt for x in ("private", "independent", "do-not-forward"))
    assert s.run()["state"] == "accepted" and len(s.calls) == 2


def test_bad_alignment_and_bad_row_numbers(lab):
    s = lab
    check = {"schema": RULE["schema"], "checks": [{"path": [], "equals": [1, 2]}]}
    s.write(parts=[ONE | {"acceptance": check}])
    s.results.extend(["[1]", "[true,2]", "[1,2]"])
    first = s.run(steps=1)
    hint = compact(first)["attention"][0]["last"]["check"]
    assert hint["length_mismatch"] and "rows" not in hint
    second = s.run(steps=1)
    assert compact(second)["attention"][0]["last"]["check"]["rows"] == [1]
    assert "one-based" not in s.calls[1][1]
    with s.q._connect(write=True) as db:
        db.execute(
            "UPDATE attempts SET observation=json_set(observation,'$.verification.mismatch_rows',json_array('bad')) WHERE json_extract(observation,'$.model')='repair'"
        )
    with pytest.raises(ValueError, match="cascade_evidence_changed"):
        s.run()
    assert len(s.calls) == 2


def test_lead_only_cascade_is_not_a_takeover(lab):
    lab.write(stages={"lead": lab.roles["lead"]})
    lab.results.append(GOOD)
    lab.run()
    report = lab.cli("tokens", "--cascade", "trial", "--json")
    assert list(report["by_stage"]) == ["lead"]
    assert report["total_tokens"] == 15


def test_savings_rolls_up_jobs_into_parts_and_counts_failed_claims(lab):
    lab.write([ONE, TWO])
    lab.results.extend([BAD, "two-secret", BAD, GOOD])
    assert lab.run()["state"] == "accepted"
    r = lab.cli("savings", "--json")
    assert r["tasks"] == r["verified"] == 2 and r["first_pass"] == 1
    assert r["failed"] == 0
    assert r["usage"]["attempts"] == 4 and r["usage"]["total_tokens"] == 60
    assert r["usage"]["by_outcome"]["failed"]["total_tokens"] == 30
    assert r["recovery"]["repairs"] == 1 and r["recovery"]["verified_after_retry"] == 0
    assert r["recovery"]["takeovers"] == r["recovery"]["verified_after_takeover"] == 1
    assert "two-secret" not in json.dumps(r)
