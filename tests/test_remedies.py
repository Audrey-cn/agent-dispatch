"""Operator-approved, reversible incident responses using a real private SQLite queue."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch import acceptance, remedies
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest
from agent_dispatch.receipt import receipt
from agent_dispatch.registry import load_registry, register
from agent_dispatch.selection import Selection

LIMITS = Pool(4, 30)
BASE = Job(
    "fixture",
    "private brief",
    "extract",
    "primary",
    "api",
    pool="test",
    binding_hash="a" * 64,
    requested_model="sample",
    expected_sha256=digest("ok"),
)
AUTH = Execution(error="auth_error", http_status=401, reported_success=False)
SERVER = Execution(error="http_error", http_status=503, reported_success=False)


@pytest.fixture
def queue(tmp_path):
    return Queue(tmp_path / "jobs.sqlite3")


def finish(queue, obs=AUTH, job=BASE, *, decision=None):
    task = queue.submit(job, decision=decision)
    assert not queue.finish(queue.claim(task, LIMITS, timeout=5), obs, 10)
    return task


def activate(queue, task):
    plan = remedies.preview(queue, task)
    assert plan["applicable"]
    return remedies.apply_patch(queue, task, plan["preview_sha256"])


def test_cli_preview_apply_history_rollback_and_no_secret_echo(tmp_path, capsys):
    args = ["--project", str(tmp_path), "remedy"]

    def cli(*extra, code=0):
        assert main([*args, *extra]) == code
        out, err = capsys.readouterr()
        assert "private brief" not in out + err and "raw upstream" not in out + err
        return json.loads(err if code == 2 else out)

    assert cli("list")["revision"] == 1
    assert cli("preview", "unknown", code=2)["error"] == "queue_required"
    assert not (tmp_path / "jobs.sqlite3").exists()
    q = Queue(tmp_path / "jobs.sqlite3")
    task = finish(q, replace(AUTH, artifact="raw upstream"))
    before = q.inspect(task)
    plan = cli("preview", task)
    assert plan["rule"]["code"] == "auth_error"
    assert plan["binding_sha256"] == BASE.binding_hash
    assert cli("history")["patches"] == []
    assert cli("apply", task, "--if-preview", "garbage", code=2)["error"] == "remedy_preview_stale"
    change = cli("apply", task, "--if-preview", plan["preview_sha256"])
    active = cli("history", "--active")["patches"]
    assert len(active) == 1 and active[0]["status"] == "active"
    assert active[0]["task_id"] == task and active[0]["until"] == plan["until"]
    assert active[0]["patch_id"] == change["patch_id"]
    assert cli("rollback", change["patch_id"])["revoked"]
    assert not cli("history", "--active")["patches"]
    assert cli("history")["patches"][0]["status"] == "revoked"
    assert cli("rollback", change["patch_id"], code=2)["error"] == "remedy_not_active"
    assert cli("preview", task)["reason"] == "attempt_already_used"
    cli("apply", task, "--if-preview", plan["preview_sha256"], code=2)
    cli("history", "--limit", "201", code=2)
    cli("preview", "missing", code=2)
    assert q.inspect(task) == before and q.pools()[0]["reserved_total"] == 1


@pytest.mark.parametrize(
    ("kind", "obs", "duration"),
    [
        ("api", AUTH, 600),
        ("api", replace(AUTH, http_status=403), 600),
        ("api", SERVER, 120),
        ("cli", Execution(error="permission_required", exit_code=77), 300),
        ("cli", Execution(error="spawn_failed"), 300),
    ],
)
def test_pause_uses_failure_time_exact_pool_and_binding_then_expires(queue, kind, obs, duration):
    with patch("time.time", return_value=100):
        job = replace(BASE, kind=kind)
        task = finish(queue, obs, job)
        waiting = queue.submit(replace(job, key="another"))
        plan = remedies.preview(queue, task)
        assert plan["recent_tasks_by_state"] == {"pending": 1, "failed": 1}
    with patch("time.time", return_value=110):
        change = remedies.apply_patch(queue, task, plan["preview_sha256"])
        assert change["until"] == 100 + duration
        q = Queue(queue.path)
        assert not q.pool_status("test", LIMITS, binding_hash="b" * 64)["reason"]
        assert not q.pool_status("other", LIMITS, binding_hash=BASE.binding_hash)["reason"]
        with pytest.raises(ValueError, match="route_cooldown"):
            q.claim(waiting, LIMITS, timeout=3)
        result = receipt(q.inspect(waiting, with_gate=True))
        assert result["blocked_by"] == "route_cooldown" and result["next_action"] == "wait"
        assert result["cooldown_until"] == 100 + duration
        assert not q.inspect(waiting)["attempts"] and q.pools()[0]["reserved_total"] == 1
    with patch("time.time", return_value=100 + duration):
        assert remedies.history(queue)["patches"][0]["status"] == "expired"
        with pytest.raises(ValueError, match="remedy_not_active"):
            remedies.rollback(queue, change["patch_id"])
        assert queue.inspect(waiting)["state"] == "pending"
        queue.finish(queue.claim(waiting, LIMITS, timeout=3), Execution("ok"), 50)
        assert queue.inspect(waiting)["state"] == "accepted"


def test_registry_excludes_only_live_binding_and_preserves_pin(queue, tmp_path, monkeypatch):
    example = Path(__file__).resolve().parents[1] / "examples"
    cfg = json.loads((example / "api.binding.json").read_text())
    monkeypatch.setenv("FIXTURE_REMEDY", "offline")
    route = json.loads((example / "profile.json").read_text())["routes"][1]
    entries, files = [], []
    for n, name in enumerate(("primary", "fallback", "unapproved")):
        pool = "test" if n < 2 else "outside"
        path = tmp_path / name
        path.write_text(
            json.dumps(
                dict(
                    cfg,
                    route=name,
                    pool=pool,
                    key_env="FIXTURE_REMEDY",
                    max_parallel=4,
                    max_attempts=30,
                )
            )
        )
        entries.append(dict(route, id=name, pool=pool, priority=n))
        files.append(path)
    profile = tmp_path / "profile"
    profile.write_text(json.dumps(dict(version=1, routes=entries)))
    registry = tmp_path / "registry"
    register(profile, files, registry)
    policy = Selection(load_registry(registry), "test", "summarize")
    task = policy.submit(queue, key="request", text="fixture")
    assert queue.get_job(task).route == "primary"
    queue.finish(queue.claim(task, LIMITS, timeout=5), AUTH, 10)
    change = activate(queue, task)
    plan, _ = policy.choose(queue)
    assert plan["selected"] == "fallback"
    assert {c["id"]: c["reason"] for c in plan["excluded"]} == {
        "primary": "route_cooldown",
        "unapproved": "other_pool",
    }
    assert replace(policy, route="primary").choose(queue)[1] is None
    assert policy.submit(queue, key="request", text="fixture") == task
    assert queue.get_job(task).route == "primary"
    remedies.rollback(queue, change["patch_id"])
    assert policy.choose(queue)[0]["selected"] == "primary"


def test_revoke_does_not_override_automatic_health_or_budget(queue):
    with patch("time.time", return_value=50):
        finish(queue, SERVER)
        change = activate(queue, finish(queue, SERVER, replace(BASE, key="next")))

        def gate():
            return queue.pool_status("test", LIMITS, binding_hash=BASE.binding_hash)

        assert gate()["cooldown_until"] == 170
        remedies.rollback(queue, change["patch_id"])
        assert gate()["cooldown_until"] == 80
        assert gate()["reason"] == "route_cooldown"
        queue.set_quota(
            "test", remaining=0, reserve=0, source="test", observed_at=50, valid_until=500
        )
        assert gate()["reason"] == "quota_reserve"
        assert gate()["reserved_total"] == 2


def test_in_flight_authorized_retry_waits_with_no_new_reservation(queue):
    task = queue.submit(replace(BASE, key="later", retry_on_reject=True))
    running = queue.claim(task, LIMITS, timeout=5)
    change = activate(queue, finish(queue))
    assert queue.finish(running, Execution("bad"), 10) is False
    assert queue.inspect(task, with_gate=True)["blocked_by"] == "route_cooldown"
    assert queue.inspect(task)["state"] == "pending"
    assert queue.pools()[0]["reserved_total"] == 2
    remedies.rollback(queue, change["patch_id"])
    assert queue.inspect(task)["state"] == "pending"
    assert queue.pools()[0]["reserved_total"] == 2


def test_concurrent_apply_is_single_use_even_after_rollback(queue):
    task = finish(queue)
    pin = remedies.preview(queue, task)["preview_sha256"]

    def submit(_):
        try:
            return remedies.apply_patch(Queue(queue.path), task, pin)["patch_id"]
        except ValueError as exc:
            return str(exc)

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(submit, range(8)))
    assert outcomes.count("remedy_preview_stale") == 7
    [record] = remedies.history(queue)["patches"]
    remedies.rollback(queue, record["patch_id"])
    assert submit(0) == "remedy_preview_stale"


def test_preview_rechecked_for_evidence_age_and_catalog(queue, monkeypatch):
    with patch("time.time", return_value=100):
        task = finish(queue)
        pin = remedies.preview(queue, task)["preview_sha256"]
        with monkeypatch.context() as ctx:
            ctx.setattr(remedies, "_CATALOG", 2)
            with pytest.raises(ValueError, match="remedy_preview_stale"):
                remedies.apply_patch(queue, task, pin)
        changed = queue.submit(replace(BASE, key="neighbor"))
        with pytest.raises(ValueError, match="remedy_preview_stale"):
            remedies.apply_patch(queue, task, pin)
        next_pin = remedies.preview(queue, task)["preview_sha256"]
        assert pin != next_pin
        queue.finish(queue.claim(changed, LIMITS, timeout=10), Execution("ok"), 10)
        assert remedies.preview(queue, task)["reason"] == "superseded_or_outside_sample"
        with pytest.raises(ValueError, match="remedy_preview_stale"):
            remedies.apply_patch(queue, task, next_pin)
    with patch("time.time", return_value=700):
        assert remedies.preview(queue, task)["reason"] == "outside_remedy_window"
        with pytest.raises(ValueError, match="remedy_preview_stale"):
            remedies.apply_patch(queue, task, pin)
    assert not remedies.history(queue)["patches"]


@pytest.mark.parametrize(
    ("kind", "obs"),
    [
        ("api", Execution("auth_error")),
        ("api", Execution(error="permission_required")),
        ("api", Execution(error="auth_error")),
        ("api", replace(AUTH, http_status=503)),
        ("api", replace(AUTH, reported_success=True)),
        ("api", replace(AUTH, model="unapproved")),
        ("api", replace(SERVER, http_status=404)),
        ("api", Execution(error="rate_limited", http_status=429)),
        ("api", Execution(error="untrusted-code")),
        ("cli", AUTH),
        ("cli", Execution(error="permission_required", tool_receipt="ok")),
    ],
)
def test_wrong_status_executor_or_untrusted_text_cannot_trigger_patch(queue, kind, obs):
    task = finish(queue, obs, replace(BASE, kind=kind))
    plan = remedies.preview(queue, task)
    assert not plan["applicable"] and "preview_sha256" not in plan
    assert "untrusted-code" not in repr(plan)
    with pytest.raises(ValueError, match="remedy_preview_stale"):
        remedies.apply_patch(queue, task, "f" * 64)


def test_reconciled_cancelled_and_probe_dont_become_fresh_failure_evidence(queue):
    task = finish(queue, Execution(error="timeout"))
    assert remedies.preview(queue, task)["reason"] == "reconcile_first"
    queue.resolve(task, queue.inspect(task)["attempts"][0]["attempt_id"])
    assert not remedies.preview(queue, task)["applicable"]
    cancelled = queue.submit(replace(BASE, key="cancelled"))
    queue.cancel(cancelled)
    probe = finish(
        queue,
        job=replace(BASE, key="probe"),
        decision={"probe": True, "registered_sha256": BASE.binding_hash},
    )
    for other in [cancelled, probe]:
        assert not remedies.preview(queue, other)["applicable"]
    assert not remedies.history(queue)["patches"]


def test_successful_probe_supersedes_same_registered_binding(queue):
    task = finish(queue)
    other = replace(BASE, key="probe", binding_hash="f" * 64)
    finish(
        queue,
        Execution("ok"),
        other,
        decision={"probe": True, "registered_sha256": BASE.binding_hash},
    )
    assert remedies.preview(queue, task)["reason"] == "superseded_or_outside_sample"


def test_old_worker_evidence_does_not_enable_new_rule(queue):
    task = finish(queue)
    with queue._connect(write=True) as db:
        db.execute("UPDATE attempts SET claim_version=4 WHERE task_id=?", (task,))
    assert remedies.preview(queue, task)["reason"] == "no_matching_rule"


@pytest.mark.parametrize("complete", [True, False])
def test_recheck_original_contract_never_approves_or_replays(queue, tmp_path, capsys, complete):
    checks = [{"path": ["total"], "equals": 2}]
    if complete:
        checks.append({"path": [], "equals": {"total": 2}})
    contract = acceptance.compile_contract(
        json.dumps(dict(schema=acceptance.SCHEMA, checks=checks)).encode()
    )
    task = finish(
        queue, Execution('{"total":1}'), replace(BASE, expected_sha256=None, acceptance=contract)
    )
    before = queue.inspect(task)
    plan = remedies.preview(queue, task)
    assert plan["recheck_available"] and not plan["applicable"]
    file = tmp_path / "candidate"
    args = ["--db", str(queue.path), "remedy", "recheck", task, "--candidate", str(file)]
    file.write_text('{"total":true,"text":"private proposed output"}')
    assert main(args) == 1
    out = capsys.readouterr().out
    assert "private proposed output" not in out and "private brief" not in out
    assert json.loads(out)["verification"]["failed"][0] == {"check": 1, "reason": "value_mismatch"}
    file.write_text('{"total":2}')
    assert main(args) == 0
    corrected = json.loads(capsys.readouterr().out)
    assert corrected["verification"]["passed"]
    assert corrected["review_required"] is not complete
    assert corrected["state"] == "failed" and corrected["offline_only"]
    assert queue.inspect(task) == before and queue.pools()[0]["reserved_total"] == 1


def test_recheck_hash_is_byte_exact_and_candidate_is_never_executed(queue, tmp_path):
    task = finish(queue, Execution())
    file = tmp_path / "candidate"
    file.write_bytes(b"ok\n")
    assert not remedies.recheck(queue, task, file)["verification"]["passed"]
    file.write_bytes(b"ok")
    assert remedies.recheck(queue, task, file)["verification"]["passed"]
    marker = tmp_path / "marker"
    file.write_text(f"from pathlib import Path\nPath({str(marker)!r}).touch()")
    assert not remedies.recheck(queue, task, file)["verification"]["passed"]
    assert not marker.exists()
    for invalid in (b"\x00", b"\xff", b"", b"a" * 65537):
        file.write_bytes(invalid)
        with pytest.raises(ValueError, match="invalid_candidate"):
            remedies.recheck(queue, task, file)
    if os.name == "posix":
        file.unlink()
        file.symlink_to(queue.path)
        with pytest.raises(ValueError, match="invalid_candidate"):
            remedies.recheck(queue, task, file)
    unrelated = finish(queue, job=replace(BASE, key="unrelated"))
    with pytest.raises(ValueError, match="recheck_unavailable"):
        remedies.recheck(queue, unrelated, file)


@pytest.mark.skipif(os.name != "posix", reason="The isolated CLI harness requires POSIX")
def test_real_local_cli_permission_exit_is_quarantined_and_released(queue):
    import sys

    from agent_dispatch.worker import Binding, run_job

    program = "import sys\nif sys.stdin.read()=='blocked': sys.exit(77)\nsys.stdout.write('ok')"
    binding = Binding(
        "primary",
        "cli",
        "test",
        LIMITS,
        5,
        "sample",
        argv=(sys.executable, "-I", "-S", "-c", program),
    )
    job = replace(BASE, kind="cli", binding_hash=binding.fingerprint, brief="blocked")
    failed = queue.submit(job)
    waiting = queue.submit(replace(job, key="independent", brief="separate"))
    run_job(queue, failed, binding)
    result = queue.inspect(failed)
    assert result["attempts"][0]["observation"]["exit_code"] == 77
    assert result["attempts"][0]["reason"] == "permission_required"
    change = activate(queue, failed)
    with pytest.raises(ValueError, match="route_cooldown"):
        run_job(queue, waiting, binding)
    assert not queue.inspect(waiting)["attempts"]
    remedies.rollback(queue, change["patch_id"])
    run_job(queue, waiting, binding)
    assert queue.inspect(waiting)["state"] == "accepted"
    assert queue.inspect(failed) == result
    assert queue.pools()[0]["reserved_total"] == 2


def test_pinned_preview_never_transfers_between_tasks_or_other_bindings(queue):
    first = finish(queue)
    second = finish(queue, job=replace(BASE, key="second", binding_hash="b" * 64))
    first_pin = remedies.preview(queue, first)["preview_sha256"]
    with pytest.raises(ValueError, match="remedy_preview_stale"):
        remedies.apply_patch(queue, second, first_pin)
    remedies.apply_patch(queue, first, first_pin)
    assert remedies.preview(queue, second)["applicable"]
    probe = queue.submit(
        replace(BASE, key="probe", binding_hash="c" * 64),
        decision={"probe": True, "registered_sha256": BASE.binding_hash},
    )
    with pytest.raises(ValueError, match="route_cooldown"):
        queue.claim(probe, LIMITS, timeout=5)
    assert queue.pools()[0]["reserved_total"] == 2


def test_late_incident_cannot_stack_a_second_pause_or_extend_the_window(queue):
    with patch("time.time", return_value=100):
        task = queue.submit(replace(BASE, key="concurrent"))
        held = queue.claim(task, LIMITS, timeout=10)
        active = activate(queue, finish(queue))
    with patch("time.time", return_value=105):
        queue.finish(held, AUTH, 50)
        assert remedies.preview(queue, task)["reason"] == "already_paused"
        assert remedies.history(queue, active=True)["patches"][0]["until"] == active["until"]
        assert (
            queue.pool_status("test", LIMITS, binding_hash=BASE.binding_hash)["cooldown_until"]
            == 700
        )


def test_guide_pins_existing_remedy_never_replays_and_preserves_failures(queue, capsys, tmp_path):
    def cli(task, *extra, code=0):
        assert main(["--db", str(queue.path), "remedy", "guide", task, *extra]) == code
        out, err = capsys.readouterr()
        assert "private brief" not in out + err and "untrusted" not in out + err
        return json.loads(err if code == 2 else out)

    pending = queue.submit(BASE)
    assert cli(pending)["action"] == "refresh_receipt"
    queue.finish(queue.claim(pending, LIMITS, timeout=1), AUTH, 50)
    result = cli(pending)
    assert result["action"] == "check_credentials"
    assert (
        result["pause_preview"]["preview_sha256"]
        == remedies.preview(queue, pending)["preview_sha256"]
    )
    assert remedies.history(queue, limit=10, active=True)["patches"] == []
    rejected = finish(queue, Execution("untrusted"), replace(BASE, key="wrong"))
    fix = tmp_path / "answer"
    fix.write_bytes(b"untrusted")
    check = cli(rejected, "--candidate", str(fix), code=1)
    assert not check["candidate"]["verification"]["passed"]
    fix.write_bytes(b"ok")
    original = queue.path.read_bytes()
    check = cli(rejected, "--candidate", str(fix))
    assert check["action"] == "offline_recheck" and check["candidate"]["verification"]["passed"]
    assert check["state"] == "failed" and queue.path.read_bytes() == original
    unknown = finish(queue, Execution(error="reasoning_limit"), replace(BASE, key="stall"))
    guide = cli(unknown)
    assert guide["category"] == "stall" and guide["action"] == "reconcile"
    assert receipt(queue.inspect(unknown))["recovery"]["action"] == "reconcile"
    assert cli(unknown, "--candidate", str(fix), code=2)["error"] == "recheck_unavailable"
    assert queue.inspect(unknown)["state"] == "uncertain"
