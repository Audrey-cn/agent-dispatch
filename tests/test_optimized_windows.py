"""Only optimized claimants reserve headroom. No provider calls or user queues."""

import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest

from agent_dispatch import windows
from agent_dispatch.cascade import cascade
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest

TEXT = "Extract value from 样本"
CHARGE = 128 + len(TEXT.encode()) + 256


@pytest.fixture
def lab(tmp_path, monkeypatch, capfd):
    root = tmp_path / "lab"
    monkeypatch.setenv("WINDOWS_FIXTURE_TOKEN", "synthetic")
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    assert (
        main(
            [
                "--project",
                str(root),
                "init",
                "--type",
                "extract",
                "--model",
                "demo",
                "--prefix",
                "worker",
                "--pool",
                "shared",
                "--provider",
                "deepseek",
                "--key-env",
                "WINDOWS_FIXTURE_TOKEN",
                "--max-parallel",
                "4",
                "--max-tokens",
                "128",
                "--max-attempts",
                "30",
            ]
        )
        == 0
    ), capfd.readouterr()
    q = Queue(root / "jobs.sqlite3")
    project = load_project(root)
    now = [100.0]
    calls = []
    replies = []
    monkeypatch.setattr(time, "time", lambda: now[0])

    def generate(endpoint, model, key, prompt, **kwargs):
        calls.append(prompt)
        value = replies.pop(0) if replies else "done"
        if callable(value):
            value = value()
        if isinstance(value, Execution):
            return value
        return Execution(value, model=model, usage={"total_tokens": 33})

    monkeypatch.setattr("agent_dispatch.worker.run_api", generate)

    def run(key, *, retry=False, optimized=True):
        stages = {"worker": {"route": "worker-01", "type": "extract"}}
        if retry:
            stages["repair"] = stages["worker"]
        data = dict(
            schema="agent-dispatch.cascade/v1",
            replayable=True,
            id=key,
            stages=stages,
            budget=dict(max_attempts=len(stages), max_output_tokens=256),
            parts=[dict(id="result", text=TEXT, expected_sha256=digest("done"))],
        )
        approved = cascade(project, q, data)["plan_sha256"]
        return cascade(project, q, data, approved=approved, execute=True, optimized=optimized)

    def observe(*, reset=None, observed=None, **limits):
        with q._connect(write=True) as db:
            windows.bind(
                db,
                dict(pool="shared", source="manual", ttl=60, units={k: k for k in limits}),
                now[0],
            )
            readings = {k: windows.reading(k, str(n), reset) for k, n in limits.items()}
            return windows.record(db, "shared", readings, observed or now[0], now[0])

    return SimpleNamespace(**locals())


@pytest.mark.parametrize(
    "limits", [{"requests": 1}, {"tokens": CHARGE}, {"requests": 3, "tokens": CHARGE}]
)
def test_distinct_intents_compete_for_one_observation(lab, limits):
    lab.observe(**limits)
    assert lab.q.optimized_capacity("shared", CHARGE) == 1
    running, release = Event(), Event()

    def wait():
        running.set()
        assert release.wait(10)
        return "done"

    lab.replies.append(wait)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(lab.run, "one")
        try:
            assert running.wait(10)
            # Refresh may not have included the in-flight reservation.
            lab.now[0] = 101
            lab.observe(**limits)
            second = lab.run("two")
            assert second["state"] == "blocked"
            assert second["blocked_by"] == windows.OPTIMIZED_LIMIT
            assert second["cost"]["attempts"] == 0
            assert lab.q.optimized_capacity("shared", CHARGE) == 0
        finally:
            release.set()
        assert first.result()["state"] == "accepted"
    assert lab.run("two")["state"] == "blocked"
    assert lab.calls == [TEXT]
    lab.now[0] = 102
    lab.observe(**limits)
    assert lab.run("two")["state"] == "accepted"
    assert lab.run("two")["state"] == "accepted"
    assert lab.calls == [TEXT, TEXT]


def test_window_can_shrink_after_admission_before_claim(lab, monkeypatch):
    lab.observe(tokens=CHARGE)
    lab.q.set_quota(
        "shared", remaining=5, reserve=0, source="manual", observed_at=100, valid_until=200
    )
    original = lab.q.claim

    def refresh(*args, **kwargs):
        lab.now[0] = 101
        lab.observe(tokens=CHARGE - 1)
        return original(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(lab.q, "claim", refresh)
        assert lab.run("pending")["blocked_by"] == windows.OPTIMIZED_LIMIT
    assert lab.q.quota("shared")["charged"] == 0
    assert not lab.calls
    # A resume must honor the pin even if this caller omits the optimizer flag.
    assert lab.run("pending", optimized=False)["state"] == "blocked"
    lab.now[0] = 102
    lab.observe(tokens=CHARGE)
    assert lab.run("pending")["state"] == "accepted"
    assert lab.q.quota("shared")["charged"] == 1


@pytest.mark.parametrize(
    "t, reset, reason",
    [
        (160, None, "window_expired"),
        (120, 120, "window_reset_due"),
        (99, None, "window_future"),
    ],
)
def test_expiry_returns_first_stage_cost_and_resumes_only_the_repair(lab, t, reset, reason):
    lab.observe(reset=reset, tokens=CHARGE * 2)

    def fail():
        lab.now[0] = t
        return "rejected"

    lab.replies.append(fail)
    blocked = lab.run("retry", retry=True)
    assert blocked["state"] == "blocked" and blocked["blocked_by"] == reason
    assert blocked["cost"]["total_tokens"] == 33
    lab.now[0] = 161
    lab.observe(tokens=CHARGE)
    final = lab.run("retry", retry=True)
    assert final["state"] == "accepted" and final["cost"]["total_tokens"] == 66
    assert len(lab.calls) == 2 and "digest_mismatch" in lab.calls[-1]


def test_ordinary_calls_do_not_adopt_the_optimizer_limit(lab):
    lab.observe(tokens=CHARGE - 1)
    lab.replies.append(Execution("done", model="demo"))
    assert lab.run("ordinary", optimized=False)["state"] == "accepted"
    # Even if the new job were tiny, unknown shared spend needs a fresh reading.
    assert lab.q.optimized_capacity("shared", 1) == 0
    lab.now[0] = 101
    lab.observe(tokens=CHARGE + 32)
    assert lab.run("ordinary2", optimized=False)["state"] == "accepted"
    assert lab.run("optimized")["blocked_by"] == windows.OPTIMIZED_LIMIT
    assert lab.run("ordinary3", optimized=False)["state"] == "accepted"


def test_measured_overrun_and_delayed_observation(lab):
    lab.observe(tokens=2 * CHARGE)
    lab.now[0] = 104
    lab.replies.append(Execution("done", model="demo", usage={"total_tokens": CHARGE + 1}))
    assert lab.run("first")["state"] == "accepted"
    lab.now[0] = 105
    lab.observe(tokens=2 * CHARGE, observed=103)
    assert lab.q.optimized_capacity("shared", CHARGE) == 0
    assert lab.run("other")["state"] == "blocked"
    assert lab.calls == [TEXT]


def test_capacity_handles_full_width_counts_and_nonconvertible_units(lab):
    assert lab.q.optimized_capacity("shared", CHARGE) == 3
    lab.observe(requests="9" * 32, tokens="9" * 32)
    assert lab.q.optimized_capacity("shared", CHARGE) == 3
    with pytest.raises(ValueError, match="invalid_window_cost"):
        lab.q.optimized_capacity("shared", True)


def test_nonconvertible_unit_is_not_a_token_balance(lab):
    lab.observe(percent=99)
    assert lab.q.optimized_capacity("shared", CHARGE) == 0
    assert lab.run("deny")["blocked_by"] == windows.OPTIMIZED_LIMIT
    assert not lab.calls


def test_optimized_preview_and_run_consult_same_reservations(lab):
    from agent_dispatch.optimizer import optimize

    for n in range(5):
        assert lab.run(f"seed-{n}", optimized=False)["state"] == "accepted"
    lab.now[0] = 110
    lab.observe(tokens=CHARGE)
    policy = dict(
        schema="agent-dispatch.optimize/v1",
        allow_external=True,
        effect="read_only",
        solo_tokens=1200,
        context_tokens=8192,
        max_wait_ms=30000,
        max_output_tokens=128,
        max_attempts=1,
    )

    def ask(key, plan=None):
        return optimize(
            lab.project,
            lab.q,
            policy,
            key=key,
            kind="extract",
            text=TEXT,
            expected_sha256=digest("done"),
            contract=None,
            preview=plan is None,
            approved=plan,
        )

    preview = ask("once")
    assert preview["delegate"] and len(lab.calls) == 5
    assert ask("once", preview["plan_sha256"])["state"] == "accepted"
    assert ask("once", preview["plan_sha256"])["state"] == "accepted"
    assert ask("next")["state"] == "retain_main" and len(lab.calls) == 6
    lab.now[0] = 111
    lab.observe(tokens=CHARGE)
    assert ask("next")["delegate"] and len(lab.calls) == 6


@pytest.mark.parametrize("invalid", ["[1]", "not-json"])
def test_malformed_shared_receipt_cannot_create_headroom(lab, invalid):
    lab.observe(tokens=3 * CHARGE)
    assert lab.run("first")["state"] == "accepted"
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE attempts SET observation=?", (invalid,))
    assert lab.q.optimized_capacity("shared", CHARGE) == 0


def test_changed_pending_reservation_fails_closed(lab):
    lab.observe(tokens=1)
    assert lab.run("untouched")["state"] == "blocked"
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE optimized_window_costs_v1 SET token_charge=1")
    with pytest.raises(ValueError, match="optimized_evidence_changed"):
        lab.run("untouched")
    assert not lab.calls
