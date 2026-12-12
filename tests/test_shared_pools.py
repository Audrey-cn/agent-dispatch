"""Private queue fixtures. Never open a network connection or the caller's registry."""

import json
import os
import sqlite3
import sys
import time
from pathlib import Path

import pytest

from agent_dispatch import balance, batch, http_api, windows
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.worker import run_job


@pytest.fixture
def host(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    calls = []

    def execute(endpoint, model, env, prompt, **kwargs):
        calls.append(prompt)
        return Execution("ok", model=model)

    monkeypatch.setattr("agent_dispatch.worker.run_api", execute)
    monkeypatch.setattr(
        "agent_dispatch.window_commands.read_balance", lambda *a: pytest.fail("unexpected request")
    )

    def call(*args, code=0):
        rc = main(["--project", "app", *map(str, args)])
        out, err = capfd.readouterr()
        assert rc == code, (args, out, err)
        if args[0] == "pool-guard":
            assert all(s not in out + err for s in ("fixture-", "DEMO_", "sample-alias"))
        return json.loads(err if rc == 2 else out)

    def add(name, pool="common", value=None, provider="deepseek", extra=()):
        env = "DEMO_" + name.upper()
        monkeypatch.setenv(env, value or "fixture-" + name)
        call(
            "init",
            *(["--add"] if Path("app").exists() else []),
            "--provider",
            provider,
            "--prefix",
            name,
            "--type",
            name,
            "--model",
            name + "-one",
            "--pool",
            pool,
            "--key-env",
            env,
            "--max-attempts",
            "3",
            *extra,
        )
        return load_project(Path("app"))

    add("alpha")
    return call, add, Queue(Path("app/jobs.sqlite3")), calls


def bind(call, pool="common", account="sample-alias"):
    args = ("pool-guard", "bind", pool, "--account", account)
    preview = call(*args)
    result = call(*args, "--if-plan", preview["plan_sha256"])
    assert result == dict(preview, applied=True)
    return result


def prepare(project, queue, route, key=None):
    policy = project.policy(route, route + "-01")
    task = policy.submit(queue, key=key or route, text=route, expected_sha256=digest("ok"))
    return task, policy.binding_for(queue.get_job(task))


def test_confirmed_keys_compete_for_one_real_reservation(host):
    call, add, q, calls = host
    project = add("beta")
    assert call("pool-guard", "audit")["pools"][0]["distinct_credentials"] == 2
    plan = bind(call)
    assert plan["distinct_credentials"] == 2 and plan["changed"]
    assert not bind(call)["changed"]
    assert call("pool-guard", "audit")["pools"][0]["confirmed"]
    task, a = prepare(project, q, "alpha")
    other, b = prepare(project, q, "beta")
    with pytest.raises(ValueError, match="identity_check_required"):
        q.claim(task, a.limits, timeout=2)
    claim = q.claim(task, a.limits, timeout=2, credential_refs=a.credential_refs)
    with pytest.raises(ValueError, match="pool_busy"):
        run_job(q, other, b)
    q.finish(claim, Execution("ok", model=a.model), 1)
    run_job(q, other, b)
    assert calls == ["beta"]
    assert q.pool_status("common", a.limits)["reserved_total"] == 2
    with q._connect(write=True) as db:
        assert db.execute("SELECT permit FROM guard_state").fetchone()[0] is None
        with pytest.raises(sqlite3.IntegrityError, match="identity_check_required"):
            db.execute(
                "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline,claim_version) "
                "VALUES ('legacy',?,'common','running',1,2,5)",
                (other,),
            )
    raw = Path("app/jobs.sqlite3").read_bytes()
    assert all(v not in raw for v in (b"DEMO_", b"fixture-", b"sample-alias"))


def test_unconfirmed_cross_pool_alias_is_reported_but_never_auto_merged(host):
    call, add, q, calls = host
    add("beta", "elsewhere", "fixture-alpha")
    report = call("pool-guard", "audit", code=1)
    assert report["repeated_across_pools"] == [["common", "elsewhere"]]
    assert not any(g["confirmed"] for g in report["pools"])
    bad = call("pool-guard", "bind", "common", "--account", "team", code=2)
    assert bad["error"] == "credential_pool_conflict"


def test_later_additions_do_not_inherit_authority_or_escape_protection(host, monkeypatch):
    call, add, q, calls = host
    bind(call)
    add("beta")
    project = add("gamma", "elsewhere")
    assert (
        call("pool-guard", "bind", "elsewhere", "--account", "sample-alias", code=2)["error"]
        == "pool_account_conflict"
    )
    assert project.registry.status(q, "beta-01")[0]["reason"] == "pool_binding_unconfirmed"
    task, b = prepare(project, q, "gamma")
    monkeypatch.setenv("DEMO_GAMMA", "fixture-alpha")
    assert project.registry.status(q, "gamma-01")[0]["reason"] == "credential_pool_conflict"
    with pytest.raises(ValueError, match="credential_pool_conflict"):
        run_job(q, task, b)
    assert not calls and q.pool_status("elsewhere", b.limits)["reserved_total"] == 0


def test_drift_blocks_approval_pending_dispatch_and_rotation(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta")
    args = ("pool-guard", "bind", "common", "--account", "sample-alias")
    previous = call(*args)
    monkeypatch.setenv("DEMO_ALPHA", "fixture-new")
    assert (
        call(*args, "--if-plan", previous["plan_sha256"], code=2)["error"] == "stale_pool_identity"
    )
    bind(call)
    task, b = prepare(project, q, "alpha")
    monkeypatch.delenv("DEMO_ALPHA")
    assert (
        call("pool-guard", "audit", code=1)["pools"][0]["routes"][0]["state"]
        == "pool_identity_unavailable"
    )
    monkeypatch.setenv("DEMO_ALPHA", "fixture-third")
    assert project.registry.status(q, "alpha-01")[0]["reason"] == "pool_identity_changed"
    with pytest.raises(ValueError, match="pool_identity_changed"):
        run_job(q, task, b)
    assert call(*args, code=2)["error"] == "pool_identity_unsettled"
    q.cancel(task)
    assert not calls
    bind(call)
    run_job(q, *prepare(project, q, "alpha", "fresh"))
    assert calls == ["alpha"]


def test_reader_lost_between_registration_and_refresh(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta")
    bind(call)
    path = project.registry.entries["alpha-01"].path
    args = ("common", "--account", "sample-alias", "--binding", path)
    call("windows", "bind", *args, "--source", "deepseek", "--currency", "CNY", "--ttl", "120")
    monkeypatch.setenv("DEMO_ALPHA", "fixture-wrong")
    report = call("windows", "refresh", *args, code=1)
    assert report["error"] == "pool_reader_unconfirmed"
    assert report["reason"] == "window_unknown"


def test_rotation_keeps_charges_and_requires_fresh_quota_and_window(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta")
    args = ("common", "--account", "sample-alias")
    call(
        "windows", "bind", *args, "--source", "manual", "--window", "week=requests", "--ttl", "120"
    )
    call("windows", "observe", *args, "--remaining", "week=2")
    now = time.time()
    q.set_quota(
        "common", remaining=2, reserve=0, source="manual", observed_at=now - 1, valid_until=now + 60
    )
    task, b = prepare(project, q, "beta")
    run_job(q, task, b)
    result = bind(call)
    assert result["recheck_quota"] and result["recheck_windows"]
    assert call("windows", "show", "common")["reason"] == "window_unknown"
    assert q.quota("common")["reason"] == "quota_unknown"
    assert q.pool_status("common", b.limits)["reserved_total"] == 1
    with q._connect() as db:
        assert db.execute("SELECT charged FROM quota_snapshots").fetchone()[0] == 1


def test_retired_key_cannot_be_reassigned_to_another_pool(host, monkeypatch):
    call, add, q, calls = host
    bind(call)
    monkeypatch.setenv("DEMO_ALPHA", "fixture-rotated")
    assert bind(call)["rotated_credentials"] == 1
    project = add("beta", "elsewhere", "fixture-alpha")
    assert project.registry.status(q, "beta-01")[0]["reason"] == "credential_pool_conflict"
    assert (
        call("pool-guard", "bind", "elsewhere", "--account", "other", code=2)["error"]
        == "credential_pool_conflict"
    )


def test_window_identity_checks_match_preview_and_apply(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta", "elsewhere")
    bind(call)
    args = ("windows", "bind", "elsewhere", "--ttl", "60")
    monkeypatch.setenv("DEMO_BETA", "fixture-alpha")
    for flags in (("--preview",), ()):
        manual = call(
            *args,
            "--account",
            "sample-alias",
            "--source",
            "manual",
            "--window",
            "daily=percent",
            *flags,
            code=2,
        )
        assert manual["error"] == "window_binding_conflict"
        remote = call(
            *args,
            "--account",
            "other",
            "--source",
            "deepseek",
            "--currency",
            "CNY",
            "--binding",
            project.registry.entries["beta-01"].path,
            *flags,
            code=2,
        )
        assert remote["error"] == "credential_pool_conflict"
    assert not call("windows", "show", "elsewhere")["configured"]


def test_key_specific_window_does_not_cover_multiple_credentials(host):
    call, add, q, calls = host
    project = add("beta", provider="openrouter")
    path = project.registry.entries["beta-01"].path
    args = (
        "windows",
        "bind",
        "common",
        "--account",
        "sample-alias",
        "--ttl",
        "120",
        "--source",
        "openrouter",
        "--binding",
        path,
    )
    bind(call)
    assert call(*args, code=2)["error"] == "key_window_not_shared"
    assert not call("windows", "show", "common")["configured"]


def test_both_old_and_new_hosts_reject_observations_before_confirmation(host):
    call, add, q, calls = host
    before = time.time() - 1
    bind(call)
    data = dict(
        remaining=2, reserve=0, source="manual", observed_at=before, valid_until=before + 60
    )
    with pytest.raises(ValueError, match="stale_quota"):
        q.set_quota("common", **data)
    with q._connect(write=True) as db:
        with pytest.raises(sqlite3.IntegrityError, match="stale_quota"):
            db.execute(
                "INSERT OR REPLACE INTO quota_snapshots "
                "(pool,remaining,reserve,source,observed_at,valid_until,charged) "
                "VALUES ('common',2,0,'manual',?,?,0)",
                (before, before + 60),
            )
    data["observed_at"] = time.time()
    assert q.set_quota("common", **data)["reason"] is None
    assert not bind(call)["changed"]
    assert q.quota("common")["available"] == 2


def test_changed_key_only_blocks_that_batch_branch(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta")
    bind(call)
    path = Path("batch.json")
    tasks = [
        dict(id=name, type=name, text=name, expected_sha256=digest("ok"))
        for name in ("alpha", "beta")
    ]
    path.write_text(json.dumps(dict(schema=batch.SCHEMA, id="demo", tasks=tasks)))
    plan = batch.plan_batch(project, q, path)["plan_sha256"]
    batch.plan_batch(project, q, path, plan)
    monkeypatch.setenv("DEMO_ALPHA", "fixture-rotated")
    result = batch.run_batch(project, q, path, plan, workers=2, wait_seconds=0)
    assert result["accepted"] == 1 and calls == ["beta"]
    pending = result["tasks"][0]
    assert pending["blocked_by"] == "pool_identity_changed"
    assert pending["attempts"] == 0 and pending["next_action"] == "check_executor"
    monkeypatch.setenv("DEMO_ALPHA", "fixture-alpha")
    assert batch.run_batch(project, q, path, plan, workers=2, wait_seconds=0)["accepted"] == 2
    assert calls == ["beta", "alpha"]


def test_narrowed_probe_uses_original_binding_and_rechecks_key(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta")
    bind(call)

    def answer(endpoint, model, env, prompt, **kwargs):
        calls.append(prompt)
        return Execution("15", model=model)

    monkeypatch.setattr("agent_dispatch.worker.run_api", answer)
    args = ("probe", project.registry.path, "--route", "alpha-01", "--execute")
    assert call(*args)["reason"] == "verified"
    monkeypatch.setenv("DEMO_ALPHA", "fixture-beta")
    assert call(*args, code=1)["reason"] == "pool_identity_changed"
    assert len(calls) == 1


def rotate_after_claim(q, monkeypatch):
    original = q.claim

    def race(*args, **kwargs):
        claim = original(*args, **kwargs)
        monkeypatch.setenv("DEMO_BETA", "fixture-alpha")
        return claim

    monkeypatch.setattr(q, "claim", race)


@pytest.mark.parametrize("stream", [False, True])
def test_transport_uses_approved_key_if_environment_changes_after_claim(host, monkeypatch, stream):
    call, add, q, calls = host
    project = add(
        "beta",
        "second",
        extra=("--progress-timeout", "8", "--reasoning-limit", "32") if stream else (),
    )
    bind(call)
    bind(call, "second", "second-alias")
    task, b = prepare(project, q, "beta")

    def request(endpoint, secret, **kwargs):
        calls.append((secret, "stream" in kwargs))
        return Execution("ok", model=b.model)

    monkeypatch.setattr("agent_dispatch.worker.run_api", http_api.run_api)
    monkeypatch.setattr("agent_dispatch.http_api._request", request)
    monkeypatch.setattr("agent_dispatch.streaming._request", request)
    rotate_after_claim(q, monkeypatch)
    run_job(q, task, b)
    assert calls == [("fixture-beta", stream)]
    assert q.inspect(task)["state"] == "accepted"
    assert project.registry.status(q, "beta-01")[0]["reason"] == "pool_identity_changed"


@pytest.mark.skipif(os.name != "posix", reason="POSIX CLI transport")
def test_managed_cli_env_uses_only_original_approved_key(host, monkeypatch, tmp_path):
    call, add, q, calls = host
    binary = tmp_path / "fake-cli"
    binary.write_text(
        f"#!{sys.executable}\nimport os,sys\nsys.stdout.write('ok' if os.environ.get('DISPATCH_PROVIDER_KEY')=='fixture-beta' else 'wrong')"
    )
    binary.chmod(0o700)
    monkeypatch.setattr("shutil.which", lambda name: str(binary))
    monkeypatch.setenv("DEMO_BETA", "fixture-beta")
    call(
        "init",
        "--add",
        "--client",
        "codex",
        "--base-url",
        "https://example.invalid/v1",
        "--prefix",
        "beta",
        "--type",
        "beta",
        "--model",
        "sample",
        "--pool",
        "second",
        "--key-env",
        "DEMO_BETA",
        "--max-attempts",
        "3",
    )
    project = load_project(Path("app"))
    bind(call)
    bind(call, "second", "second-alias")
    task, b = prepare(project, q, "beta")
    rotate_after_claim(q, monkeypatch)
    run_job(q, task, b)
    assert q.inspect(task)["state"] == "accepted"


def test_reader_uses_snapshot_but_invalidates_result_after_credential_rotation(host, monkeypatch):
    call, add, q, calls = host
    project = add("beta", "second")
    bind(call)
    bind(call, "second", "second-alias")
    path = project.registry.entries["beta-01"].path
    args = ("second", "--account", "second-alias", "--binding", path)
    call("windows", "bind", *args, "--source", "deepseek", "--currency", "CNY", "--ttl", "120")
    original = windows.start_refresh

    def race(*args, **kwargs):
        generation = original(*args, **kwargs)
        monkeypatch.setenv("DEMO_BETA", "fixture-alpha")
        return generation

    def request(endpoint, secret, **kwargs):
        calls.append(secret)
        return b'{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"5","granted_balance":"0","topped_up_balance":"5"}]}'

    monkeypatch.setattr("agent_dispatch.window_commands.read_balance", balance.read_balance)
    monkeypatch.setattr("agent_dispatch.balance._request", request)
    monkeypatch.setattr(windows, "start_refresh", race)
    report = call("windows", "refresh", *args, code=1)
    assert calls == ["fixture-beta"]
    assert report["error"] == "pool_reader_unconfirmed" and report["reason"] == "window_unknown"
