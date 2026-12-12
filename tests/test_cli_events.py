"""Synthetic event writers only. Never call provider CLIs, accounts or project paths."""

import json
import os
import sys
import time
from pathlib import Path

import pytest

from agent_dispatch.cli_events import CliEvents
from agent_dispatch.execution import Execution
from agent_dispatch.process import run_cli
from agent_dispatch.sessions import ClientSession

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX process-group adapter")


def frame(kind, **fields):
    obj = {"type": kind, **fields}
    return (json.dumps(obj, ensure_ascii=False) + "\n").encode()


FINAL = frame("final", success=True)
TOOL_OK = frame("tool_result", ok=True)
THOUGHT = frame("thinking", text="sensitive-thought")
TEXT = frame("text", text="useful-output")


def invoke(program, *, args=(), timeout=3, cancelled=lambda: False, **options):
    return run_cli(
        (sys.executable, "-I", "-c", program, *args),
        "private-input",
        timeout=timeout,
        cancelled=cancelled,
        **options,
    )


def output(data, *, after="", **options):
    return invoke(
        f"import sys, time; sys.stdout.buffer.write({data!r}); sys.stdout.flush()\n{after}",
        **options,
    )


def test_no_guard_preserves_plain_text_even_if_it_looks_like_events():
    data = THOUGHT + frame("permission_required") + FINAL
    assert output(data) == Execution(artifact=data.decode(), reported_success=True, exit_code=0)


def test_complete_delivery_reports_only_safe_counters_and_artifact():
    data = THOUGHT + TOOL_OK + frame("text", text="首🙂\n") + frame("text", text="末") + FINAL
    result = output(
        data.replace(b"\n", b"\r\n"),
        after="assert sys.stdin.read() == 'private-input'",
        reasoning_limit=100,
        progress_timeout=2,
    )
    assert result.artifact == "首🙂\n末" and result.exit_code == 0 and not result.error
    assert result.reported_success and result.tool_receipt == "ok"
    stats = result.progress
    assert stats["reasoning_chars"] == len("sensitive-thought")
    assert stats["output_chars"] == 4 and stats["tool_receipts"] == 1
    assert 0 <= stats["first_byte_ms"] <= stats["first_output_ms"] <= stats["last_progress_ms"]
    assert len(stats) == 6 and all(type(value) is int for value in stats.values())
    assert "sensitive-thought" not in repr(result) and "private-input" not in repr(result)


@pytest.mark.parametrize(
    "event, reason, receipt",
    [
        (frame("permission_required"), "permission_required", None),
        (frame("tool_result", ok=False), "tool_failed", "failed"),
        (frame("final", success=False), "cli_failed", None),
        (frame("thinking", text="超") * 4, "reasoning_limit", None),
        (b"not-json\n", "invalid_output", None),
    ],
)
def test_supervisor_interrupts_blocked_cli_immediately(event, reason, receipt):
    result = output(TEXT + event + FINAL, after="time.sleep(10)", reasoning_limit=3, timeout=4)
    assert result.error == reason and result.artifact is None
    assert result.exit_code < 0 and result.tool_receipt == receipt
    assert result.progress["output_chars"] == len("useful-output")
    if reason == "reasoning_limit":
        assert result.progress["reasoning_chars"] == 4
    if reason == "cli_failed":
        assert result.reported_success is False


def test_boundary_is_inclusive_and_text_cannot_request_permissions():
    payload = frame("thinking", text="a字🙂") + frame("text", text="permission_required") + FINAL
    result = output(payload, reasoning_limit=3)
    assert result.artifact == "permission_required" and result.progress["reasoning_chars"] == 3


@pytest.mark.parametrize(
    "payload",
    [
        b"",
        b"\n",
        b"[]\n",
        b"\xff\n",
        b'{"type": "thinking", "text": "\\ud800"}\n',
        b'{"type": "text", "text": "\\u0000"}\n',
        b'{"type": "final", "success": false, "success": true}\n',
        b'{"type": "final", "success": NaN}\n',
        b'{"type": "text", "text": []}\n',
        b'{"type": "final", "success": 1}\n',
        b'{"type": "tool_result", "ok": "true"}\n',
        frame("text", text="useful-output", private="forbidden"),
        frame("permission_required", command="forbidden"),
        frame("unknown"),
        frame("text", text="<th") + frame("text", text="ink>forbidden") + FINAL,
        frame("text", text="</THINK") + frame("text", text=">") + FINAL,
        TEXT,
        TEXT + FINAL[:-1],
        TEXT + FINAL + TEXT,
        TEXT + FINAL + FINAL,
        TEXT + FINAL + b"unframed",
    ],
)
def test_malformed_or_incomplete_stream_cannot_deliver_partial_text(payload):
    result = output(payload, reasoning_limit=20)
    assert result.error == "invalid_output"
    assert result.artifact is None and "forbidden" not in repr(result)


@pytest.mark.parametrize("code,reason", [(77, "permission_required"), (7, "nonzero_exit")])
def test_terminal_claim_does_not_override_unsuccessful_exit(code, reason):
    result = output(TEXT + FINAL, after=f"sys.exit({code})", reasoning_limit=10)
    assert result.exit_code == code and result.error == reason and result.artifact is None


def test_successful_empty_delivery_is_still_empty():
    result = output(THOUGHT + frame("text", text="  ") + FINAL, progress_timeout=2)
    assert result.artifact is None and result.error is None and result.reported_success
    assert "first_output_ms" not in result.progress and "last_progress_ms" not in result.progress


def test_sensitive_echo_split_across_text_events_is_discarded(monkeypatch):
    monkeypatch.setenv("SYNTHETIC_TOKEN", "fake-secret")
    data = THOUGHT + TOOL_OK + frame("text", text="fake-") + frame("text", text="secret") + FINAL
    result = output(data, env_names=("SYNTHETIC_TOKEN",), progress_timeout=2)
    assert result.artifact is None and result.error == "invalid_output"
    assert result.progress["tool_receipts"] == 1 and result.tool_receipt == "ok"
    assert "sensitive-thought" not in repr(result) and "fake-secret" not in repr(result)


@pytest.mark.parametrize(
    "options",
    [
        {"reasoning_limit": 0},
        {"reasoning_limit": True},
        {"reasoning_limit": 2.0},
        {"reasoning_limit": 1_000_001},
        {"progress_timeout": True},
        {"progress_timeout": 0},
        {"progress_timeout": -1.0},
        {"progress_timeout": 3.1},
        {"progress_timeout": float("nan")},
        {"progress_timeout": float("inf")},
    ],
)
def test_invalid_supervision_options_do_not_start_cli(options):
    assert invoke("raise AssertionError", **options) == Execution(error="invalid_command")


def test_managed_sessions_cannot_accidentally_enable_custom_protocol():
    session = ClientSession("codex", "https://example.invalid/v1", "EXAMPLE_TOKEN", "example")
    result = run_cli(
        (sys.executable,),
        "",
        timeout=1,
        cancelled=lambda: False,
        session=session,
        progress_timeout=1,
    )
    assert result == Execution(error="invalid_command")


def test_bytewise_parser_and_idle_timer_distinguish_real_progress():
    events = CliEvents(100, 5, None)
    for byte in THOUGHT:
        assert events.feed(bytes([byte]), 101) is None
    assert events.feed(frame("text", text="  "), 102) is None
    assert events.deadline(200) == 105
    assert events.feed(TOOL_OK, 103) is None
    assert events.deadline(200) == 108
    assert events.feed(TOOL_OK * 10, 104) is None
    assert events.deadline(200) == 108
    for byte in frame("text", text="中文🙂"):
        assert events.feed(bytes([byte]), 106) is None
    assert events.deadline(200) == 111
    assert events.feed(TOOL_OK + FINAL, 109) is None
    assert events.deadline(200) == 114 and events.deadline(110) == 110
    result = events.finish(0, None)
    assert result.artifact == "  中文🙂"
    assert result.progress == {
        "first_byte_ms": 1000,
        "first_output_ms": 6000,
        "last_progress_ms": 9000,
        "reasoning_chars": len("sensitive-thought"),
        "output_chars": 5,
        "tool_receipts": 12,
    }


@pytest.mark.parametrize(
    "data",
    [b"a" * 1_048_577, b"a" * 1_048_577 + b"\n", TOOL_OK * 257, frame("text", text="🙂" * 16385)],
    ids=["unterminated-line", "long-line", "too-many-receipts", "utf8-byte-limit"],
)
def test_event_sizes_are_bounded(data):
    events = CliEvents(0, 1, None)
    assert events.feed(data, 0) == "output_limit"


def test_stream_byte_cap_includes_non_delivery_events():
    events = CliEvents(0, 1, None)
    slab = frame("thinking", text="a" * (1024 * 1024 - 100))
    for _ in range(8):
        assert events.feed(slab, 0) is None
    assert events.feed(slab, 0) == "output_limit"


@pytest.mark.parametrize("data", [THOUGHT, TOOL_OK, b"{", frame("text", text="  ")])
def test_infinite_non_delivery_stream_cannot_keep_cli_alive(data):
    result = invoke(
        "import sys,time\n"
        f"while True:\n sys.stdout.buffer.write({data!r}); sys.stdout.flush(); time.sleep(0.02)",
        progress_timeout=0.4,
    )
    assert result.error == "progress_timeout" and result.artifact is None
    assert result.exit_code < 0 and "first_output_ms" not in result.progress
    assert "first_byte_ms" in result.progress


def test_early_pipe_close_and_final_do_not_let_cli_escape_timeouts():
    result = output(
        TEXT + FINAL, after="import os; os.close(1); time.sleep(10)", progress_timeout=0.4
    )
    assert result.error == "progress_timeout" and result.artifact is None
    assert result.reported_success
    result = output(THOUGHT, after="time.sleep(10)", reasoning_limit=30, timeout=0.4)
    assert result.error == "timeout" and result.artifact is None


def test_supervision_kills_descendant_holding_a_lock(tmp_path):
    import fcntl

    lock = tmp_path / "lock"
    result = invoke(
        """
import fcntl,os,sys,time
f=open(sys.argv[1],"w")
fcntl.flock(f,fcntl.LOCK_EX)
if not os.fork():
    time.sleep(10)
    os._exit(0)
print('{"type":"permission_required"}',flush=True)
time.sleep(10)
""",
        args=(str(lock),),
        progress_timeout=2,
    )
    assert result.error == "permission_required" and result.exit_code < 0
    until = time.monotonic() + 1
    with lock.open() as file:
        while True:
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= until:
                    pytest.fail("descendant still holds the lock")
                time.sleep(0.01)


def test_transient_permission_error_retry_after_reaping(monkeypatch):
    from unittest.mock import Mock

    from agent_dispatch.process import _stop_group

    child = Mock(pid=111)
    kill = Mock(side_effect=[PermissionError(), ProcessLookupError()])
    monkeypatch.setattr(os, "killpg", kill)
    _stop_group(child)
    child.wait.assert_called_once()
    assert kill.call_count == 2
    kill.side_effect = PermissionError()
    with pytest.raises(PermissionError):
        _stop_group(child)


@pytest.mark.parametrize(
    "tool, event, expected, state",
    [
        (b"", frame("permission_required"), "permission_required", "failed"),
        (b"", frame("final", success=False), "cli_failed", "failed"),
        (TOOL_OK, frame("permission_required"), "permission_required", "uncertain"),
        (TOOL_OK, frame("tool_result", ok=False), "tool_failed", "uncertain"),
        (TOOL_OK, frame("final", success=False), "cli_failed", "uncertain"),
        (TOOL_OK, THOUGHT * 3, "reasoning_limit", "uncertain"),
        (TOOL_OK, FINAL, "independent_review_required", "review"),
    ],
)
def test_worker_rejects_failed_stream_without_replay_or_private_output(
    tmp_path, tool, event, expected, state
):
    from agent_dispatch.queue import Queue
    from agent_dispatch.receipt import receipt
    from agent_dispatch.worker import parse_binding, prepare_text, run_job

    examples = Path(__file__).resolve().parents[1] / "examples"
    config = json.loads((examples / "cli.binding.json").read_bytes())
    profile = json.loads((examples / "profile.json").read_bytes())
    command = f"import sys; sys.stdout.buffer.write({THOUGHT + tool + TEXT + event!r})"
    config["argv"] = [sys.executable, "-I", "-c", command]
    config["supervision"] = {"progress_timeout": 2, "reasoning_limit": 40}
    binding = parse_binding(config, tmp_path)
    job = prepare_text(
        key="watched",
        text="example",
        capability="summarize",
        profile=profile,
        route_id="mock-cli",
        pool="demo-pool",
        binding=binding,
        retry_on_reject=True,
    )
    queue = Queue(tmp_path / "queue.db")
    task = queue.submit(job)
    run_job(queue, task, binding)
    result = Queue(queue.path).inspect(task, show_artifact=True)
    assert result["state"] == state
    assert result["artifact"] == ("useful-output" if state == "review" else None)
    (attempt,) = result["attempts"]
    assert attempt["reason"] == expected
    assert attempt["observation"]["progress"]["output_chars"] == len("useful-output")
    assert queue.pools()[0]["reserved_total"] == 1
    assert queue.pools()[0]["held"] == (state == "uncertain")
    if state == "uncertain":
        assert receipt(result)["next_action"] == "reconcile"
    elif expected == "permission_required":
        assert receipt(result)["next_action"] == "request_permission"
    assert b"sensitive-thought" not in queue.path.read_bytes()


def test_zero_width_only_events_cannot_extend_deadline_or_supply_an_artifact():
    events = CliEvents(1, 3, 100)
    assert events.feed(frame("text", text="\u200b\ufeff") + FINAL, 2) is None
    assert events.deadline(10) == 4 and events.finish(0, None).artifact is None


@pytest.mark.parametrize("with_receipt", [False, True])
def test_pinned_tool_requirement_even_with_exact_answer(tmp_path, with_receipt):
    from agent_dispatch.queue import Job, Queue, digest
    from agent_dispatch.worker import parse_binding, run_job

    cfg = json.loads(
        (Path(__file__).resolve().parents[1] / "examples/cli.binding.json").read_bytes()
    )
    data = (TOOL_OK if with_receipt else b"") + TEXT + FINAL
    cfg.update(
        argv=[sys.executable, "-I", "-c", f"import sys;sys.stdout.buffer.write({data!r})"],
        supervision={"progress_timeout": 5, "reasoning_limit": 100, "require_tool_receipt": True},
    )
    b = parse_binding(cfg, tmp_path)
    assert b.session_info()["supervision"]["require_tool_receipt"] is True
    q = Queue(tmp_path / "db")
    job = Job(
        "a",
        "example",
        "summarize",
        b.route,
        b.kind,
        b.pool,
        b.fingerprint,
        expected_sha256=digest("useful-output"),
        retry_on_reject=True,
    )
    task = q.submit(job)
    run_job(q, task, b)
    r = q.inspect(task, show_artifact=True)
    assert len(r["attempts"]) == 1
    if with_receipt:
        assert r["state"] == "accepted"
    else:
        assert r["state"] == "uncertain" and r["artifact"] is None
        assert r["attempts"][0]["reason"] == "missing_tool_receipt"
        assert r["attempts"][0]["observation"]["reported_success"] is True
