"""Local formatting repairs preserve the original evidence and the user's acceptance policy."""

import io
import json
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch import acceptance
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.json_repair import is_repaired, repair
from agent_dispatch.ledger import task_ledger
from agent_dispatch.queue import Job, Pool, Queue, digest
from agent_dispatch.receipt import receipt


def contract(value, path=None):
    return acceptance.compile_contract(
        json.dumps(
            {"schema": acceptance.SCHEMA, "checks": [{"path": path or [], "equals": value}]}
        ).encode()
    )


VALUE = {"private_field": True}
GOOD = json.dumps(VALUE)
FENCED = f"```json\n{GOOD}\n```"
JOB = Job(
    "id",
    "extract fields",
    "extract",
    "sample",
    "api",
    "demo",
    "a" * 64,
    requested_model="fixture",
    acceptance=contract(VALUE),
    repair_json=True,
)


def response(content=FENCED, **kwargs):
    base = Execution(content, reported_success=True, model="fixture", usage={"total_tokens": 29})
    return replace(base, **kwargs)


@pytest.mark.parametrize("header", ["```json", "```JSON", "```"])
@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_remove_one_complete_fence_only(header, newline):
    body = f" \t{header}{newline}{GOOD}{newline}```{newline}"
    result = repair(JOB.acceptance, body)
    assert result.artifact == GOOD
    assert result.evidence == {
        "operations": ["remove_fence"],
        "original_sha256": digest(body),
        "repaired_sha256": digest(GOOD),
    }


def test_preserve_commas_in_nested_strings_and_escapes():
    expected = {"key,}": ['with ,] and ",}', "x\\", None]}
    encoded = json.dumps(expected)
    raw = "```json\n" + encoded[:-2] + ",],}\n```"
    fixed = repair(contract(expected), raw)
    assert fixed.artifact == encoded and fixed.verification["passed"]
    assert fixed.evidence["operations"] == [
        "remove_fence",
        "remove_trailing_comma",
        "remove_trailing_comma",
    ]


def test_limits_apply_to_number_of_edits_and_original_bytes():
    assert repair(contract([[1]] * 8), "[" + ",".join(["[1,]"] * 8) + "]")
    assert repair(contract([[1]] * 9), "[" + ",".join(["[1,]"] * 9) + "]") is None
    assert repair(JOB.acceptance, " " * (64 * 1024) + FENCED) is None


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("{,}", {}),
        ("[ , ]", []),
        ("[1,,]", [1]),
        ("[1,,,]", [1]),
        ('{"n":,}', {"n": 0}),
        ('{"n":1,"n":2,}', {"n": 2}),
        ('{"n":1.0,}', {"n": 1}),
        ('{"n":1,}', {"n": True}),
        ('{"n":true,}', {"n": 1}),
        ('{"n":1,}', {"n": 2}),
        ('{"n":1', {"n": 1}),
        ('{"n":1,', {"n": 1}),
        ('{"n":1,} extra', {"n": 1}),
        ("Here is your answer:\n" + FENCED, VALUE),
        (FENCED + "\n" + FENCED, VALUE),
        ("```python\n" + GOOD + "\n```", VALUE),
        ("```json\n" + GOOD, VALUE),
        (FENCED + "\nmore", VALUE),
        ("```json\n" + FENCED + "\n```", VALUE),
        ("```json\n{}\n!\n```", {}),
        ('{"x":"abc,}', {"x": "abc"}),
        ('{"n":0,}\n{"n":0}', {"n": 0}),
        ("{'x':1,}", {"x": 1}),
        ("[1/*comment*/,]", [1]),
        (GOOD, VALUE),
    ],
)
def test_refuse_ambiguous_or_nonmatching_text(raw, expected):
    assert repair(contract(expected), raw) is None


@pytest.mark.parametrize(
    "kwargs",
    [
        {"repair_json": 1},
        {"kind": "cli"},
        {"origin": "mcp"},
        {"acceptance": None},
        {"acceptance": contract(True, ["private_field"])},
        {"capability": "vision"},
    ],
)
def test_require_explicit_api_policy_and_complete_contract(kwargs):
    with pytest.raises(ValueError, match="invalid_json_repair_policy"):
        replace(JOB, **kwargs)


def finish(q, job=JOB, obs=None):
    task = q.submit(job)
    claim = q.claim(task, Pool(1, 3), timeout=5)
    again = q.finish(claim, obs or response(), 23)
    return task, again


def test_opt_in_is_part_of_idempotency_without_changing_old_spec(tmp_path):
    old = replace(JOB, repair_json=False)
    assert "repair_json" not in json.loads(old.serialize())
    q = Queue(tmp_path / "db")
    task, again = finish(q, old)
    assert not again
    assert q.submit(old) == task
    assert q.inspect(task)["state"] == "failed"
    assert not is_repaired(q.inspect(task)["attempts"][0]["observation"])
    with pytest.raises(ValueError, match="key_conflict"):
        q.submit(JOB)


def test_repaired_once_no_replay_no_usage_discount_no_private_text(tmp_path):
    q = Queue(tmp_path / "db")
    task, again = finish(q, replace(JOB, retry_on_reject=True))
    assert not again and q.pools()[0]["reserved_total"] == 1
    snapshot = Queue(q.path).inspect(task)
    assert snapshot["state"] == "accepted" and snapshot["artifact_sha256"] == digest(GOOD)
    assert snapshot["events"][-1]["reason"] == "verified"
    assert q.inspect(task, show_artifact=True)["artifact"] == GOOD
    with q._connect() as db:
        assert db.execute("SELECT original FROM json_repair_sources_v1").fetchone()[0] == FENCED
        assert db.execute("PRAGMA user_version").fetchone()[0] == 5
    handoff = receipt(snapshot)
    assert (
        handoff["repair_json"] is True
        and handoff["attempts"] == 1
        and handoff["total_tokens"] == 29
    )
    assert handoff["evidence"][0]["json_repair"]["original_sha256"] == digest(FENCED)
    for record in (snapshot, handoff, task_ledger(snapshot)):
        assert "private_field" not in json.dumps(record)


@pytest.mark.parametrize(
    "damage",
    [
        "DELETE FROM json_repair_sources_v1",
        "UPDATE json_repair_sources_v1 SET original='unexpected'",
        "UPDATE attempts SET observation=json_remove(observation, '$.json_repair')",
        "UPDATE attempts SET observation=json_set(observation, '$.json_repair.original_sha256','tamper')",
        "UPDATE attempts SET observation=json_set(observation, '$.http_status',500)",
        "UPDATE attempts SET observation=json_remove(observation, '$.http_status')",
        "UPDATE attempts SET observation=json_remove(observation, '$.error')",
        "UPDATE attempts SET observation=json_remove(observation, '$.tool_receipt')",
        "UPDATE jobs SET artifact='{}'",
    ],
)
def test_refuse_changed_private_evidence(tmp_path, damage):
    q = Queue(tmp_path / "db")
    task, _ = finish(q)
    with q._connect(write=True) as db:
        db.execute(damage)
    with pytest.raises(ValueError, match="invalid_json_repair_evidence"):
        q.inspect(task, show_artifact=True)


@pytest.mark.parametrize(
    "changes",
    [
        {"model": "different"},
        {"model": None},
        {"tool_receipt": "ok"},
        {"reported_success": False},
        {"error": "truncated"},
        {"error": "network_error"},
        {"http_status": 429},
        {"http_status": 200.0},
    ],
)
def test_never_promote_ambiguous_observation(tmp_path, changes):
    q = Queue(tmp_path / "db")
    task, _ = finish(q, obs=response(**changes))
    snapshot = q.inspect(task, show_artifact=True)
    assert snapshot["state"] in {"failed", "uncertain"}
    assert not is_repaired(snapshot["attempts"][0]["observation"])
    assert snapshot["artifact"] is None


def test_valid_input_is_direct_success(tmp_path):
    q = Queue(tmp_path / "db")
    task, _ = finish(q, obs=response(GOOD))
    record = q.inspect(task)
    assert record["state"] == "accepted"
    assert not is_repaired(record["attempts"][0]["observation"])


def test_unfixable_json_follows_the_original_retry_policy(tmp_path):
    q = Queue(tmp_path / "db")
    task, again = finish(q, replace(JOB, retry_on_reject=True), response('{"private_field":1,}'))
    assert again
    claim = q.claim(task, Pool(1, 3), timeout=5)
    assert "invalid_json" in claim.correction and "private_field" not in claim.correction
    assert not q.finish(claim, response(), 17)
    summary = receipt(q.inspect(task))
    assert summary["total_tokens"] == 58
    assert [x["reason"] for x in summary["evidence"]] == ["check_failed", "verified"]
    assert is_repaired(summary["evidence"][1])


@pytest.fixture()
def call(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EXAMPLE_KEY", "fixture-secret")
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "conf"))
    Path("checks").write_text(JOB.acceptance)

    def run(*args, code=0):
        monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(b"extract fields")))
        actual = main(["--project", "app", *args])
        out, err = capfd.readouterr()
        assert actual == code, err + out
        assert "fixture-secret" not in out + err
        return json.loads(err.strip().splitlines()[-1] if code == 2 else out)

    run(
        "init",
        "--endpoint",
        "https://example.invalid/v1/chat/completions",
        "--model",
        "fixture",
        "--key-env",
        "EXAMPLE_KEY",
        "--type",
        "extract",
        "--pool",
        "demo",
    )
    return run


def test_project_preview_dispatch_reconnect_and_policy_conflict(call):
    req = ["ask", "--key", "extract-a", "--type", "extract", "--acceptance", "checks"]
    with patch("agent_dispatch.worker.run_api", return_value=response()) as api:
        assert call(*req, "--repair-json", "--preview")["repair_json"] and not api.called
        result = call(*req, "--repair-json")
        assert result["artifact"] == GOOD and result["attempts"] == 1
        assert call(*req, "--repair-json")["task_id"] == result["task_id"]
        assert call(*req, code=2)["error"] == "key_conflict"
        assert (
            call(*req, "--repair-json", "--optimize", "unused", code=2)["error"]
            == "invalid_json_repair_policy"
        )
        assert api.call_count == 1


def test_submit_registry_and_same_key_do_not_relax_policy(call):
    registry = call("status")["registry"]
    args = [
        "submit",
        "--key",
        "low",
        "--capability",
        "extract",
        "--registry",
        registry,
        "--pool",
        "demo",
        "--stdin",
        "--acceptance",
        "checks",
    ]
    with patch("agent_dispatch.worker.run_api", return_value=response()) as api:
        queued = call(*args, "--repair-json")
        assert queued["repair_json"] and not api.called
        assert call(*args, code=2)["error"] == "key_conflict"
        result = call("run", queued["task_id"], "--registry", registry)
        assert result["state"] == "accepted" and api.call_count == 1
        assert call("receipt", queued["task_id"])["evidence"][0]["json_repair"][
            "original_sha256"
        ] == digest(FENCED)


def test_submit_direct_binding_reads_original_contract_and_rechecks_on_reopen(call):
    cfg = {
        "version": 1,
        "route": "sample",
        "kind": "api",
        "pool": "demo",
        "endpoint": "https://example.invalid/chat/completions",
        "model": "fixture",
        "key_env": "EXAMPLE_KEY",
        "max_parallel": 1,
        "max_attempts": 1,
        "max_tokens": 256,
        "timeout": 2,
    }
    Path("binding.json").write_text(json.dumps(cfg))
    profile = {
        "version": 1,
        "routes": [
            dict(
                id="sample",
                kind="api",
                pool="demo",
                enabled=True,
                priority=0,
                capabilities=["extract"],
            )
        ],
    }
    Path("profile.json").write_text(json.dumps(profile))
    with patch("agent_dispatch.worker.run_api", return_value=response()) as api:
        queued = call(
            "submit",
            "--binding",
            "binding.json",
            "--profile",
            "profile.json",
            "--pool",
            "demo",
            "--capability",
            "extract",
            "--key",
            "direct",
            "--stdin",
            "--repair-json",
            "--acceptance",
            "checks",
        )
        Path("checks").write_text(contract({"private_field": False}))
        task = queued["task_id"]
        result = call("run", task, "--binding", "binding.json")
        assert result["state"] == "accepted" and api.call_count == 1
        assert call("inspect", task, "--show-artifact")["artifact"] == GOOD
        assert "private_field" not in json.dumps(call("inspect", task))


def test_no_contact_on_bad_policy(call):
    with patch("agent_dispatch.worker.run_api") as api:
        for args in ([], ["--expect-sha256", digest(GOOD)], ["--acceptance", "partial"]):
            Path("partial").write_text(contract(True, ["private_field"]))
            rejected = call("ask", "--type", "extract", "--repair-json", *args, code=2)
            assert rejected["error"] == "invalid_json_repair_policy"
        assert not api.called and not call("list")["tasks"]


def test_recovery_excluded_from_history_compares_and_linked_trial_first_pass(tmp_path):
    from agent_dispatch.comparison import compare
    from agent_dispatch.evidence import report
    from agent_dispatch.trials import evaluate

    q = Queue(tmp_path / "db")
    task, _ = finish(q)
    group = report(q)["groups"][0]
    assert group["first_pass"] == 0 and group["accepted"] == 1
    direct, _ = finish(q, replace(JOB, key="ordinary", repair_json=False), response(GOOD))
    with pytest.raises(ValueError, match="comparison_mismatch"):
        compare(q, direct, task)
    direct, _ = finish(q, replace(JOB, key="eligible"), response(GOOD))
    comparison = compare(q, direct, task)
    assert comparison["baseline"]["first_pass"]
    assert comparison["candidate"]["locally_repaired"] and not comparison["candidate"]["first_pass"]
    data = json.loads((Path(__file__).resolve().parents[1] / "examples/trial.json").read_bytes())
    case = data["cases"][-1]
    arms = case.pop("arms")
    case.update(
        arms=[],
        capability=JOB.capability,
        brief_sha256=digest(JOB.brief),
        acceptance_sha256=digest(JOB.acceptance),
    )
    case_hash = evaluate(data, db=None, plan=True)["plan"][0]["contract_sha256"]
    for arm in arms:
        arm["contract_sha256"] = case_hash
        if arm["arm"] == "C":
            arm["task_id"] = task
            del arm["accepted"], arm["attempts"]
            assert arm["repaired"] is False
    case["arms"] = arms
    trial = evaluate(data, db=q.path, plan=False)
    assert trial["arms"]["C"]["first_pass"] == 0
    assert trial["arms"]["C"]["repairs"] == 1
    assert "private_field" not in json.dumps(trial)
    assert trial["queue_evidence"][0]["locally_repaired"] is True


def test_receipt_has_constant_bound_for_near_limit_private_answers(tmp_path):
    q = Queue(tmp_path / "db")
    # No variation in receipt size proportional to the length of the private field.
    sizes = []
    for i, size in enumerate((8, 60_000)):
        value = "z" * size
        job = replace(JOB, key=f"case-{i}", acceptance=contract([value]))
        obs = response('```json\n["' + value + '",]\n```')
        task, _ = finish(q, job, obs)
        info = receipt(q.inspect(task))
        assert info["state"] == "accepted"
        text = json.dumps(info, separators=(",", ":"))
        assert value not in text
        sizes.append(len(text.encode()))
    assert max(sizes) < 2048 and abs(sizes[0] - sizes[1]) < 4


def test_old_record_and_unapproved_later_switch_cannot_activate_repair(tmp_path):
    legacy = replace(JOB, repair_json=False)
    spec = json.loads(legacy.serialize())
    assert "repair_json" not in spec and Job(**spec) == legacy
    q = Queue(tmp_path / "db")
    task = q.submit(legacy)
    with pytest.raises(ValueError, match="key_conflict"):
        Queue(q.path).submit(JOB)
    claim = q.claim(task, Pool(1, 3), timeout=5)
    # Even a replaced in-memory claim cannot override the persisted grant.
    q.finish(replace(claim, job=JOB), response(), 10)
    restored = Queue(q.path).inspect(task)
    assert restored["state"] == "failed" and "repair_json" not in restored
    assert not is_repaired(restored["attempts"][0]["observation"])


def test_binding_selection_rechecked_before_repair_or_call(tmp_path):
    from agent_dispatch.worker import parse_binding, run_job

    cfg = {
        "version": 1,
        "route": "sample",
        "kind": "api",
        "pool": "demo",
        "endpoint": "https://example.invalid/chat/completions",
        "model": "fixture",
        "key_env": "EXAMPLE_KEY",
        "max_parallel": 1,
        "max_attempts": 1,
        "max_tokens": 256,
        "timeout": 2,
    }
    binding = parse_binding(cfg, tmp_path)
    q = Queue(tmp_path / "db")
    task = q.submit(replace(JOB, binding_hash=binding.fingerprint))
    alternate = parse_binding(dict(cfg, key_env="OTHER_KEY"), tmp_path)
    with (
        patch("agent_dispatch.worker.run_api") as api,
        pytest.raises(ValueError, match="binding_mismatch"),
    ):
        run_job(q, task, alternate)
    assert not api.called and q.inspect(task)["attempts"] == []


def test_frozen_legacy_v5_wire_shape_and_new_opt_in_are_distinct(tmp_path):
    # Pin the old wire contract independently of dataclasses.asdict and Job.serialize.
    legacy = {
        "key": "same",
        "brief": "提取字段",
        "capability": "extract",
        "route": "sample",
        "kind": "api",
        "pool": "demo",
        "binding_hash": "a" * 64,
        "expected_sha256": None,
        "requested_model": "fixture",
        "retry_on_reject": True,
        "origin": "cli",
        "acceptance": JOB.acceptance,
    }
    old = json.dumps(legacy, sort_keys=True)
    modern = json.dumps({**legacy, "repair_json": True}, sort_keys=True)
    assert Job(**legacy).serialize() == old
    assert Job(**legacy, repair_json=False).serialize() == old
    assert Job(**legacy, repair_json=True).serialize() == modern
    assert digest(old) != digest(modern)
    q = Queue(tmp_path / "db")
    with q._connect(write=True) as db:
        db.execute(
            "INSERT INTO jobs(task_id,submit_key,spec,state,created_at) "
            "VALUES('fixture','same',?,'pending',1)",
            (old,),
        )
    reopened = Queue(q.path)
    assert reopened.submit(Job(**legacy, repair_json=False)) == "fixture"
    assert not reopened.get_job("fixture").repair_json
    with pytest.raises(ValueError, match="key_conflict"):
        reopened.submit(Job(**legacy, repair_json=True))
    with reopened._connect() as db:
        assert db.execute("SELECT spec FROM jobs").fetchone()[0] == old
        assert (
            db.execute("SELECT 1 FROM sqlite_master WHERE name='json_repair_sources_v1'").fetchone()
            is None
        )
