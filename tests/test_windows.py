"""Operator window gates, using private SQLite files and synthetic adapter inputs."""

import json
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from agent_dispatch import balance, plan_usage, window_commands
from agent_dispatch.cli import _parser, main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest
from agent_dispatch.registry import load_registry, register
from agent_dispatch.selection import Selection

MANUAL = (
    "bind demo --account work --source manual --ttl 80 --window 5h=percent --window week=requests"
)
OBSERVE = "observe demo --account work --remaining 5h=2.01 --remaining week=17"
PLAN = "bind demo --account work --source minimax-cn --ttl 90 --key-env FICTIONAL_TOKEN"
REFRESH = "refresh demo --account work --key-env FICTIONAL_TOKEN"
LIMITS = Pool(2, 10)


@pytest.fixture
def clock(monkeypatch):
    instant = [100.0]
    monkeypatch.setattr(time, "time", lambda: instant[0])
    return instant


@pytest.fixture
def cli(tmp_path, capsys, monkeypatch, clock):
    def no_network(*args, **kwargs):
        pytest.fail("unexpected network access")

    monkeypatch.setattr(balance, "_request", no_network)
    monkeypatch.setattr(plan_usage, "_request", no_network)
    monkeypatch.setenv("FICTIONAL_TOKEN", "fake-secret-only")

    def run(command, code=0, *extra):
        assert main(["--db", str(tmp_path / "q.db"), "windows", *command.split(), *extra]) == code
        out, err = capsys.readouterr()
        assert "fake-secret-only" not in out + err and "FICTIONAL_TOKEN" not in out + err
        return json.loads(err if code == 2 else out)

    return run


def test_preview_and_rebind(cli, tmp_path):
    assert cli(MANUAL + " --preview")["preview"]
    assert not (tmp_path / "q.db").exists()
    assert cli("show demo") == {"pool": "demo", "configured": False, "reason": None}
    assert cli(OBSERVE, 2)["error"] == "windows_not_configured"
    before = cli(MANUAL)
    assert before["reason"] == "window_unknown"
    assert cli(OBSERVE + " --preview")["reason"] is None
    assert cli("show demo") == before
    assert cli(OBSERVE.replace("work", "other"), 2)["error"] == "window_binding_conflict"
    opened = cli(OBSERVE)
    assert opened["reason"] is None
    assert cli(MANUAL) == opened
    for config in (
        PLAN,
        MANUAL.replace("work", "other"),
        MANUAL.replace("80", "260"),
        MANUAL.replace("requests", "tokens"),
        REFRESH,
    ):
        assert cli(config, 2)["error"] == "window_binding_conflict"
    assert cli("show demo") == opened
    assert cli("show other")["configured"] is False


@pytest.mark.parametrize(
    "request_text",
    [
        MANUAL.replace("5h=", "week="),
        MANUAL.replace("percent", "dollars"),
        MANUAL.replace("80", "0"),
        MANUAL.replace("work", ".."),
        MANUAL + " --currency USD",
        MANUAL.split("--window")[0],
        PLAN + " --window 5h=percent",
        PLAN.replace("FICTIONAL_TOKEN", "HOME"),
        PLAN.split("--key-env")[0],
        "bind demo --source deepseek --account work --ttl 100",
    ],
)
def test_invalid_policy(cli, request_text):
    assert cli(request_text, 2)["error"]
    assert not cli("show demo")["configured"]


@pytest.mark.parametrize(
    "bad",
    [
        OBSERVE.split(" --remaining week")[0],
        OBSERVE + " --remaining week=2",
        OBSERVE.replace("17", "1.0"),
        OBSERVE.replace("17", "-1"),
        OBSERVE.replace("2.01", "101"),
        OBSERVE.replace("2.01", "NaN"),
        OBSERVE.replace("2.01", "1e9"),
        OBSERVE + " --observed-at inf",
        OBSERVE + " --observed-at 101",
        OBSERVE + " --reset-at 5h=100",
        OBSERVE + " --reset-at week=nonsense",
        OBSERVE + " --reset-at none=101",
        OBSERVE + " --reset-at 5h=nan",
    ],
)
def test_reject_invalid_or_partial_updates(cli, bad):
    cli(MANUAL)
    before = cli(OBSERVE + " --observed-at 99")
    assert cli(bad, 2)["error"] in {"invalid_window_time", "invalid_window"}
    assert cli("show demo") == before


def test_latch_multiple_resets_even_after_clock_rollback(cli, clock):
    cli(MANUAL)
    saved = cli(OBSERVE + " --reset-at 5h=111 --reset-at week=130")
    assert saved["valid_until"] == 180 and saved["recheck_at"] == 111
    assert cli(OBSERVE, 2)["error"] == "stale_window_observation"
    clock[0] = 111
    assert cli("show demo")["reason"] == "window_reset_due"
    clock[0] = 134
    assert cli("show demo")["minimum_observed_at"] == 130
    clock[0] = 110
    assert cli("show demo")["reason"] == "window_reset_due"
    assert cli(OBSERVE, 2)["error"] == "stale_window_observation"
    clock[0] = 145
    assert cli(OBSERVE + " --observed-at 129", 2)["error"] == "stale_window_observation"
    assert cli(OBSERVE + " --observed-at 130")["reason"] is None
    clock[0] = 210
    assert cli("show demo")["reason"] == "window_expired"
    clock[0] = 200
    assert cli("show demo")["reason"] == "window_expired"
    clock[0] = 211
    assert cli(OBSERVE)["reason"] is None
    clock[0] = 204
    assert cli("show demo")["reason"] == "window_future"
    clock[0] = 212
    assert cli("show demo")["reason"] == "window_future"
    assert cli(OBSERVE)["reason"] is None


def test_each_window_gates_claim_but_never_credits_local_budget(cli, tmp_path, clock):
    queue = Queue(tmp_path / "q.db")
    task = queue.submit(
        Job(
            key="sample",
            brief="local",
            capability="read",
            route="test",
            kind="cli",
            pool="demo",
            binding_hash="c" * 64,
        )
    )
    cli(MANUAL)
    before = queue.set_quota(
        "demo",
        remaining=2,
        reserve=1,
        source="manual",
        observed_at=90,
        valid_until=200,
        reset_at=None,
    )
    assert before["available"] == 1
    for cmd, expected in [
        (OBSERVE.replace("2.01", "unknown"), "window_unknown"),
        (OBSERVE.replace("17", "0"), "window_exhausted"),
    ]:
        clock[0] += 1
        assert cli(cmd)["reason"] == expected
        with pytest.raises(ValueError, match=expected):
            queue.claim(task, LIMITS, timeout=5)
        assert queue.pool_status("other", LIMITS)["reason"] is None
        assert queue.quota("demo") == before
    clock[0] += 1
    assert cli(OBSERVE)["reason"] is None
    queue.claim(task, LIMITS, timeout=5)
    assert queue.pool_status("demo", LIMITS)["reason"] == "quota_reserve"
    assert cli("show demo")["windows"]["week"]["remaining"] == "17"


def _subscription(**changes):
    row = {
        "model_name": "general",
        "current_interval_status": 1,
        "current_interval_used_percent": "99.99999999%",
        "end_time": 140000,
        "current_weekly_status": 1,
        "current_weekly_used_percent": "60%",
        "weekly_end_time": 700000,
    }
    return json.dumps(
        {"base_resp": {"status_code": 0}, "model_remains": [{**row, **changes}]}
    ).encode()


def test_minimax_uses_both_windows_and_no_implicit_query(cli, monkeypatch, clock, tmp_path):
    cli(PLAN)
    assert (
        cli(REFRESH.replace("FICTIONAL_TOKEN", "ANOTHER"), 2)["error"] == "window_binding_conflict"
    )
    assert cli(OBSERVE, 2)["error"] == "window_binding_conflict"
    assert cli("show demo")["reason"] == "window_unknown"
    responses = iter(
        [
            _subscription(current_weekly_status=3),
            _subscription(current_weekly_status=2),
            _subscription(current_weekly_status=None),
            _subscription(weekly_end_time=None),
            _subscription(current_interval_used_percent="100%"),
            Execution(error="auth_error"),
            _subscription(),
        ]
    )
    monkeypatch.setattr(plan_usage, "_request", lambda *a, **kw: next(responses))
    first = cli(REFRESH)
    assert first["recheck_at"] == 140 and first["reason"] is None
    assert first["scope"] == "subscription"
    assert first["windows"]["weekly"]["status"] == "unlimited"
    assert first["windows"]["5h"]["remaining"] == "0.00000001"
    for reason in ("window_exhausted", "window_unknown", "window_unknown", "window_exhausted"):
        clock[0] += 1
        assert cli(REFRESH)["reason"] == reason
    clock[0] += 1
    failure = cli(REFRESH, 1)
    assert failure["error"] == "auth_error" and failure["reason"] == "window_unknown"
    assert failure["observed_at"] is None and cli("show demo") == failure
    clock[0] += 1
    assert cli(REFRESH)["reason"] is None
    clock[0] = 140
    assert cli("show demo")["reason"] == "window_reset_due"
    assert b"fake-secret-only" not in (tmp_path / "q.db").read_bytes()


@pytest.mark.parametrize(
    "provider,host,unit,body,reason",
    [
        (
            "deepseek",
            "api.deepseek.com",
            "CNY",
            {
                "is_available": True,
                "balance_infos": [
                    {"currency": "USD", "total_balance": "100"},
                    {"currency": "CNY", "total_balance": "0"},
                ],
            },
            "window_exhausted",
        ),
        (
            "deepseek",
            "api.deepseek.com",
            "USD",
            {"is_available": False, "balance_infos": [{"currency": "USD", "total_balance": "9"}]},
            "window_exhausted",
        ),
        (
            "deepseek",
            "api.deepseek.com",
            "USD",
            {"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "12"}]},
            "window_unknown",
        ),
        (
            "moonshot-cn",
            "api.moonshot.cn",
            "CNY",
            {"code": 0, "status": True, "data": {"available_balance": 1.2}},
            None,
        ),
        (
            "moonshot-intl",
            "api.moonshot.ai",
            "USD",
            {"code": 0, "status": True, "data": {"available_balance": -2.1}},
            "window_exhausted",
        ),
        (
            "openrouter",
            "openrouter.ai/api",
            "USD",
            {"data": {"limit": None, "limit_remaining": None}},
            "window_unknown",
        ),
        (
            "openrouter",
            "openrouter.ai/api",
            "USD",
            {"data": {"limit": 10, "limit_remaining": 1}},
            None,
        ),
    ],
)
def test_balance_reader_is_pinned_before_refresh(
    provider, host, unit, body, reason, tmp_path, cli, monkeypatch
):
    spec = {
        "version": 1,
        "route": "sample",
        "pool": "demo",
        "kind": "api",
        "model": "example",
        "timeout": 5,
        "key_env": "FICTIONAL_TOKEN",
        "max_parallel": 1,
        "max_attempts": 10,
        "max_tokens": 12,
        "endpoint": f"https://{host}/v1/chat/completions",
    }
    path = tmp_path / "binding.json"
    path.write_text(json.dumps(spec))
    bind = f"bind demo --account work --source {provider} --ttl 130"
    if provider == "deepseek":
        bind += f" --currency {unit}"
    assert cli(bind + " --binding", 0, str(path))["units"] == {"balance": unit}
    command = "refresh demo --account work --binding"
    for changes in (
        {"endpoint": "https://example.invalid/chat"},
        {"pool": "other"},
        {"key_env": "DIFFERENT"},
        {"model": "other"},
    ):
        path.write_text(json.dumps({**spec, **changes}))
        assert cli(command, 2, str(path))["error"] == "window_binding_conflict"
    path.write_text(json.dumps(spec))
    monkeypatch.setattr(balance, "_request", lambda *a, **kw: json.dumps(body).encode())
    result = cli(command, 0, str(path))
    assert result["reason"] == reason
    assert result["windows"]["balance"]["unit"] == unit
    assert result["scope"] == ("key" if provider == "openrouter" else "account")
    if provider == "openrouter":
        assert result["windows"]["balance"]["key_unlimited"] is (body["data"]["limit"] is None)
    assert not Queue(tmp_path / "q.db").quota("demo")["configured"]


def test_delayed_refresh_cannot_overwrite_newer_failure(cli, monkeypatch, tmp_path, clock):
    cli(PLAN)
    # Real interleaving. The blocking read must not hold a SQLite writer transaction.
    entered, release = Event(), Event()

    def delayed(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
            return _subscription()
        return Execution(error="network_error")

    monkeypatch.setattr(plan_usage, "_request", delayed)
    args = _parser().parse_args(["--db", str(tmp_path / "q.db"), "windows", *REFRESH.split()])
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(window_commands.window_command, args)
        try:
            assert entered.wait(3)
            assert cli("show demo")["reason"] == "window_refreshing"
            clock[0] += 1
            failure = cli(REFRESH, 1)
        finally:
            release.set()
        with pytest.raises(ValueError, match="stale_window_observation"):
            first.result(timeout=3)
    assert failure["reason"] == "window_unknown"
    assert cli("show demo") == failure


def test_untrusted_or_stale_adapter_output_closes_gate_without_echo(cli, monkeypatch):
    cli(PLAN)
    monkeypatch.setattr(plan_usage, "_request", lambda *a, **kw: _subscription())
    actual = plan_usage.plan_usage("minimax-cn", "FICTIONAL_TOKEN")
    for changes in (
        {"observed_at": 99},
        {"observed_at": 101},
        {"source": "fake-secret-only"},
        {"scope": "account"},
        {"error": "fake-secret-only"},
        {"windows": {}},
    ):
        monkeypatch.setattr(
            window_commands, "plan_usage", lambda *a, _changes=changes: {**actual, **_changes}
        )
        result = cli(REFRESH, 1)
        assert result["reason"] == "window_unknown"
        assert result["error"] == "invalid_response" and result["observed_at"] is None


def test_no_database_write_or_migration_for_previews(cli, tmp_path, clock):
    path = tmp_path / "q.db"
    assert cli(OBSERVE + " --preview", 2)["error"] == "windows_not_configured"
    assert not path.exists()
    cli(MANUAL)
    cli(OBSERVE + " --reset-at 5h=110")
    before = path.read_bytes()
    clock[0] = 120
    assert cli(MANUAL + " --preview")["reason"] == "window_reset_due"
    assert cli(OBSERVE + " --preview")["reason"] is None
    assert cli(PLAN + " --preview", 2)["error"] == "window_binding_conflict"
    assert path.read_bytes() == before
    with sqlite3.connect(path) as db:
        db.execute("DROP TABLE pool_windows")
        db.execute("PRAGMA user_version=2")
    db.close()
    legacy = path.read_bytes()
    assert cli(MANUAL + " --preview")["reason"] == "window_unknown"
    assert cli(OBSERVE + " --preview", 2)["error"] == "windows_not_configured"
    assert path.read_bytes() == legacy


def test_invalid_observation_cannot_undo_a_reset_seen_in_same_transaction(cli, clock):
    cli(MANUAL)
    cli(OBSERVE + " --reset-at week=130")
    clock[0] = 135
    assert cli(OBSERVE + " --observed-at 125", 2)["error"] == "stale_window_observation"
    clock[0] = 115
    assert cli("show demo")["reason"] == "window_reset_due"


@pytest.mark.parametrize("stage", ["before_claim", "before_finish", "before_retry"])
def test_selection_rechecks_window_after_preview_before_each_attempt(cli, clock, tmp_path, stage):
    profile = tmp_path / "profile.json"
    api = tmp_path / "api.json"
    registry = tmp_path / "resources.json"
    profile.write_text(
        json.dumps(
            {
                "version": 1,
                "routes": [
                    {
                        "id": "candidate",
                        "pool": "demo",
                        "kind": "api",
                        "enabled": True,
                        "capabilities": ["read"],
                        "priority": 1,
                    }
                ],
            }
        )
    )
    api.write_text(
        json.dumps(
            {
                "version": 1,
                "route": "candidate",
                "pool": "demo",
                "kind": "api",
                "model": "example",
                "timeout": 5,
                "endpoint": "https://example.invalid/chat",
                "key_env": "FICTIONAL_TOKEN",
                "max_tokens": 10,
                "max_parallel": LIMITS.max_parallel,
                "max_attempts": LIMITS.max_attempts,
            }
        )
    )
    register(profile, [api], registry)
    selection = Selection(load_registry(registry), "demo", "read")
    queue = Queue(tmp_path / "q.db")
    cli(MANUAL)
    assert selection.choose(queue)[1] is None
    cli(OBSERVE)
    assert selection.choose(queue)[1].route == "candidate"
    task = selection.submit(
        queue, key="sample", text="synthetic", retry_on_reject=True, expected_sha256=digest("pass")
    )
    if stage != "before_claim":
        claim = queue.claim(task, LIMITS, timeout=3)
        if stage == "before_retry":
            assert queue.finish(claim, Execution("wrong"), 1)
    clock[0] += 1
    cli(OBSERVE.replace("17", "0"))
    preview, chosen = selection.choose(queue)
    assert chosen is None
    assert preview["excluded"] == [{"id": "candidate", "reason": "window_exhausted"}]
    if stage == "before_finish":
        assert not queue.finish(claim, Execution("wrong"), 1)
    else:
        with pytest.raises(ValueError, match="window_exhausted"):
            queue.claim(task, LIMITS, timeout=3)
    record = queue.inspect(task)
    assert record["state"] == ("pending" if stage == "before_claim" else "failed")
    assert len(record["attempts"]) == (0 if stage == "before_claim" else 1)
