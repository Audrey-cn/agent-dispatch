"""Single-use, trusted POSIX CLI transport. Private directories are not an OS sandbox."""

import math
import os
import re
import selectors
import signal
import subprocess
import tempfile
import time
from collections.abc import Callable
from contextlib import suppress

from .execution import Execution

_MAX_STDOUT = 64 * 1024
_POLL_SECONDS = 0.05


def validate_cli(argv: tuple[str, ...], env_names: tuple[str, ...] = ()) -> None:
    """Check the static binding without looking up files or credentials."""
    if (
        not isinstance(argv, tuple)
        or not argv
        or any(not isinstance(arg, str) or "\x00" in arg for arg in argv)
        or not os.path.isabs(argv[0])
        or not isinstance(env_names, tuple)
        or any(
            not isinstance(name, str)
            or name in {"HOME", "TMPDIR", "PYTHONUTF8"}
            or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
            for name in env_names
        )
        or len(set(env_names)) != len(env_names)
    ):
        raise ValueError("invalid_command")


def _stop_group(pid: int) -> None:
    # The leader may already be gone while a descendant still holds the pipe.
    with suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)


def _collect(
    process: subprocess.Popen[bytes], deadline: float, cancelled: Callable[[], bool]
) -> Execution:
    assert process.stdout is not None
    output = bytearray()
    stopped = False
    error = None
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                if cancelled():
                    error = "cancelled"
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    error = "timeout"
                    break

                if not stopped and process.poll() is not None:
                    _stop_group(process.pid)
                    stopped = True
                wait = min(remaining, _POLL_SECONDS)
                if not selector.get_map():
                    if stopped:
                        break
                    # A program can close stdout and keep waiting for input.
                    time.sleep(wait)
                elif selector.select(wait):
                    data = os.read(process.stdout.fileno(), _MAX_STDOUT + 1 - len(output))
                    if not data:
                        selector.unregister(process.stdout)
                    output.extend(data)
                    if len(output) > _MAX_STDOUT:
                        error = "output_limit"
                        break
    finally:
        if not stopped:
            _stop_group(process.pid)
        process.stdout.close()
        process.wait(timeout=1)

    code = process.returncode
    if error:
        return Execution(error=error, exit_code=code)
    if code != 0:
        reason = "permission_required" if code == 77 else "nonzero_exit"
        return Execution(error=reason, exit_code=code, reported_success=False)
    try:
        text = output.decode("utf-8")
    except UnicodeDecodeError:
        return Execution(error="invalid_output", exit_code=0, reported_success=True)
    return Execution(artifact=text if text.strip() else None, exit_code=0, reported_success=True)


def run_cli(
    argv: tuple[str, ...],
    prompt: str,
    *,
    timeout: float,
    cancelled: Callable[[], bool],
    env_names: tuple[str, ...] = (),
) -> Execution:
    """Run a configured executable once. Prompt and stderr never enter argv or logs."""
    if os.name != "posix":
        return Execution(error="unsupported_platform")
    try:
        validate_cli(argv, env_names)
    except ValueError:
        return Execution(error="invalid_command")
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
        return Execution(error="invalid_command")
    deadline = time.monotonic() + timeout
    if cancelled():
        return Execution(error="cancelled")

    with tempfile.TemporaryDirectory(prefix="agent-dispatch-") as home:
        env = {"HOME": home, "TMPDIR": home, "PATH": os.defpath, "PYTHONUTF8": "1"}
        for name in env_names:
            value = os.environ.get(name)
            if not value:
                return Execution(error="missing_environment")
            env[name] = value

        # Preload anonymous stdin so a child that never reads cannot block the supervisor.
        with tempfile.TemporaryFile(dir=home) as stdin:
            stdin.write(prompt.encode("utf-8"))
            stdin.seek(0)
            if cancelled():
                return Execution(error="cancelled")
            if time.monotonic() >= deadline:
                return Execution(error="timeout")
            try:
                process = subprocess.Popen(
                    argv,
                    stdin=stdin,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    env=env,
                    cwd=home,
                    start_new_session=True,
                    shell=False,
                )
            except (OSError, ValueError):
                return Execution(error="spawn_failed")
            try:
                result = _collect(process, deadline, cancelled)
                # Explicitly passed variables may hold credentials. Do not persist literal echoes.
                if result.artifact and any(env[name] in result.artifact for name in env_names):
                    return Execution(
                        error="invalid_output",
                        exit_code=result.exit_code,
                        reported_success=result.reported_success,
                    )
                return result
            except (OSError, subprocess.TimeoutExpired):
                return Execution(error="execution_error")
