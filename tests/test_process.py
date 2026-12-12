"""Exercise the stdio adapter with local Python stand-ins, never an installed Agent."""

import json
import os
import sys
import time
from pathlib import Path

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.process import run_cli, validate_cli

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX process-group adapter")


def invoke(source, prompt="", *, timeout=3, cancelled=lambda: False, env_names=(), args=()):
    return run_cli(
        (sys.executable, "-I", "-c", source, *args),
        prompt,
        timeout=timeout,
        cancelled=cancelled,
        env_names=env_names,
    )


def test_input_is_plain_stdin_and_environment_is_scoped(monkeypatch):
    monkeypatch.setenv("AD_ALLOWED", "test-value")
    monkeypatch.setenv("AD_OTHER", "private-value")
    text = "文本 $(echo shell) *\n  "
    result = invoke(
        """
import json, os, sys
print(json.dumps([sys.stdin.read(), sys.argv[1:], os.getcwd(), os.environ['HOME'],
                  os.environ.get('AD_ALLOWED') == 'test-value', os.environ.get('AD_OTHER')]))
""",
        text,
        env_names=("AD_ALLOWED",),
    )
    assert result.reported_success and result.exit_code == 0
    prompt, args, cwd, home, allowed, other = json.loads(result.artifact)
    assert (prompt, args, allowed, other) == (text, [], True, None)
    assert Path(cwd).resolve() != Path(home).resolve()
    assert Path(cwd).resolve().parent == Path(home).resolve().parent
    assert not Path(home).exists()
    assert not Path(cwd).exists()
    assert result.usage is None


def test_large_input_and_output_are_drained_without_deadlock():
    result = invoke(
        """
import sys
sys.stderr.write("warning" * 100000)
sys.stdout.write('a' * 65536)
sys.stdout.flush()
assert len(sys.stdin.read()) == 200000
""",
        "x" * 200000,
    )
    assert result.artifact == "a" * 65536


@pytest.mark.parametrize("code,reason", [(77, "permission_required"), (4, "nonzero_exit")])
def test_failed_process_does_not_echo_sensitive_output(code, reason):
    result = invoke(
        f"import sys; print('secret'); print('secret',file=sys.stderr); sys.exit({code})"
    )
    assert result == Execution(error=reason, exit_code=code, reported_success=False)


def test_exit_zero_with_empty_output_goes_to_independent_verification():
    result = invoke("print('    ')")
    assert result == Execution(artifact=None, exit_code=0, reported_success=True)


def test_bad_utf8_does_not_succeed():
    result = invoke("import sys;sys.stdout.buffer.write(bytes([255]))")
    assert result.error == "invalid_output"
    assert result.artifact is None


def test_reject_overflow_instead_of_accepting_truncated_result():
    result = invoke(
        "import sys,time;sys.stdout.write('x' * 65537);sys.stdout.flush();time.sleep(5)"
    )
    assert result.error == "output_limit"
    assert result.artifact is None


def test_no_implicit_interactive_permission_or_infinite_wait():
    result = invoke("import time;print('permission?',flush=True);time.sleep(10)", timeout=0.2)
    assert result.error == "timeout"
    assert result.artifact is None


def test_deadline_is_checked_after_pipes_close():
    result = invoke("import os,time;os.close(1);time.sleep(10)", timeout=0.2)
    assert result.error == "timeout"


def test_cancellation_and_missing_environment_prevent_spawn(tmp_path, monkeypatch):
    monkeypatch.delenv("AD_MISSING", raising=False)
    marker = tmp_path / "spawned"
    command = "import pathlib,sys; pathlib.Path(sys.argv[1]).touch()"
    assert invoke(command, cancelled=lambda: True, args=(str(marker),)).error == "cancelled"
    assert (
        invoke(command, args=(str(marker),), env_names=("AD_MISSING",)).error
        == "missing_environment"
    )
    assert not marker.exists()


@pytest.mark.parametrize("argv", [(), ("python",), ("./agent",), ("/nope\x00",)])
def test_reject_relative_or_malformed_argv(argv):
    assert run_cli(argv, "", timeout=1, cancelled=lambda: False).error == "invalid_command"


def test_binding_validation_does_not_read_environment_or_start_process(monkeypatch):
    monkeypatch.delenv("AD_OPTIONAL", raising=False)
    validate_cli(("/fake/cli", "--prompt"), ("AD_OPTIONAL", "PATH"))
    for invalid in (("HOME",), ("TMPDIR",), ("bad name",), ("AD_SAME", "AD_SAME")):
        with pytest.raises(ValueError, match="^invalid_command$"):
            validate_cli(("/fake/cli",), invalid)


@pytest.mark.parametrize("timeout", [0, -1, True, float("nan"), float("inf")])
def test_bad_timeout_prevents_spawn(timeout):
    assert invoke("print(0)", timeout=timeout).error == "invalid_command"


def test_launch_error_redacts_path(tmp_path):
    result = run_cli((str(tmp_path / "private"),), "", timeout=1, cancelled=lambda: False)
    assert result == Execution(error="spawn_failed")


@pytest.mark.parametrize("cancel", [True, False])
def test_descendant_holding_stdout_is_terminated_even_after_leader_exit(tmp_path, cancel):
    import fcntl

    ready = tmp_path / "ready"
    lock = tmp_path / "lock"
    # The inherited descriptor is locked until all children holding it exit.
    result = invoke(
        """
import fcntl, os, pathlib, sys, time
lock = open(sys.argv[1], 'w')
fcntl.flock(lock, fcntl.LOCK_EX)
if not os.fork():
    time.sleep(10)
    os._exit(0)
pathlib.Path(sys.argv[2]).touch()
if sys.argv[3] == 'wait':
    time.sleep(10)
print('done', flush=True)
""",
        args=(str(lock), str(ready), "wait" if cancel else "exit"),
        cancelled=lambda: cancel and ready.exists(),
    )
    assert ready.exists()
    if cancel:
        assert result.error == "cancelled"
    else:
        assert result.artifact == "done\n"
    deadline = time.monotonic() + 1
    with lock.open() as file:
        while True:
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > deadline:
                    pytest.fail("a descendant still holds the lock")
                time.sleep(0.01)
