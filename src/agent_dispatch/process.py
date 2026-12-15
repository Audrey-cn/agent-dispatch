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
from dataclasses import replace
from pathlib import Path

from .cli_events import MAX_OUTPUT_BYTES, CliEvents
from .environment import RESERVED, credential_value, private_env
from .execution import Execution
from .sessions import ClientSession

_READ_SIZE = 16 * 1024
_POLL_SECONDS = 0.05


def validate_cli(argv: tuple[str, ...], env_names: tuple[str, ...] = ()) -> None:
    """Check the static binding without looking up files or credentials."""
    if (
        not isinstance(argv, tuple)
        or not argv
        or any(not isinstance(arg, str) or "\x00" in arg for arg in argv)
        or not Path(argv[0]).is_absolute()
        or not isinstance(env_names, tuple)
        or any(
            not isinstance(name, str)
            or name.upper() in RESERVED
            or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
            for name in env_names
        )
        or len(set(env_names)) != len(env_names)
    ):
        raise ValueError("invalid_command")


def _stop_group(process: subprocess.Popen[bytes]) -> None:
    # The leader may already be gone while a descendant still holds the pipe.
    with suppress(ProcessLookupError):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except PermissionError:
            # Darwin can report EPERM while an exiting child is still a zombie.
            # Reap it and retry against remaining group members. A real denial
            # must still surface as an execution error.
            process.wait(timeout=0.1)
            os.killpg(process.pid, signal.SIGKILL)


def _collect(
    process: subprocess.Popen[bytes],
    deadline: float,
    cancelled: Callable[[], bool],
    events: CliEvents | None = None,
) -> Execution:
    if process.stdout is None:
        raise ValueError("process_io_unavailable")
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
                due = events.deadline(deadline) if events else deadline
                remaining = due - time.monotonic()
                if remaining <= 0:
                    error = "progress_timeout" if due < deadline else "timeout"
                    break

                if not stopped and process.poll() is not None:
                    _stop_group(process)
                    stopped = True
                wait = min(remaining, _POLL_SECONDS)
                if not selector.get_map():
                    if stopped:
                        break
                    # A program can close stdout and keep waiting for input.
                    time.sleep(wait)
                elif selector.select(wait):
                    size = _READ_SIZE if events else MAX_OUTPUT_BYTES + 1 - len(output)
                    data = os.read(process.stdout.fileno(), size)
                    if not data:
                        selector.unregister(process.stdout)
                    elif events:
                        now = time.monotonic()
                        if now >= due:
                            error = "progress_timeout" if due < deadline else "timeout"
                        else:
                            error = events.feed(data, now)
                    else:
                        output.extend(data)
                        if len(output) > MAX_OUTPUT_BYTES:
                            error = "output_limit"
                    if error:
                        break
    finally:
        try:
            if not stopped:
                _stop_group(process)
        finally:
            process.stdout.close()
            process.wait(timeout=1)

    code = process.returncode
    if events:
        return events.finish(code, error)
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
    session: ClientSession | None = None,
    progress_timeout: float | None = None,
    reasoning_limit: int | None = None,
    require_tool_receipt: bool = False,
) -> Execution:
    """Run a configured executable once. Prompt and stderr never enter argv or logs."""
    if os.name != "posix":
        return Execution(error="unsupported_platform")
    try:
        validate_cli(argv, env_names)
        if session is not None and (len(argv) != 1 or env_names):
            return Execution(error="invalid_command")
    except ValueError:
        return Execution(error="invalid_command")
    if type(timeout) not in (int, float) or not 0 < timeout < math.inf:
        return Execution(error="invalid_command")
    started = time.monotonic()
    try:
        deadline = started + timeout
    except OverflowError:
        return Execution(error="invalid_command")
    events = None
    if type(require_tool_receipt) is not bool or (
        require_tool_receipt and (progress_timeout is None or reasoning_limit is None)
    ):
        return Execution(error="invalid_command")
    if progress_timeout is not None or reasoning_limit is not None:
        if (
            session is not None
            or (
                progress_timeout is not None
                and (
                    type(progress_timeout) not in (int, float)
                    or not 0 < progress_timeout <= timeout
                )
            )
            or (
                reasoning_limit is not None
                and (type(reasoning_limit) is not int or not 1 <= reasoning_limit <= 1_000_000)
            )
        ):
            return Execution(error="invalid_command")
        events = CliEvents(started, progress_timeout, reasoning_limit)
    if cancelled():
        return Execution(error="cancelled")

    with tempfile.TemporaryDirectory(prefix="agent-dispatch-") as root:
        work = Path(root) / "work"
        work.mkdir(mode=0o700)
        env = private_env(Path(root))
        secrets = []
        if session:
            try:
                token = session.credential()
            except ValueError:
                return Execution(error="missing_environment")
            argv, extra = session.launch(argv[0], token)
            env.update(extra)
            secrets.append(token)
        for name in env_names:
            value = credential_value(name)
            if not value:
                return Execution(error="missing_environment")
            env[name] = value
            secrets.append(value)

        # Preload anonymous stdin so a child that never reads cannot block the supervisor.
        with tempfile.TemporaryFile(dir=root) as stdin:
            stdin.write(prompt.encode("utf-8"))
            stdin.seek(0)
            if cancelled():
                return Execution(error="cancelled")
            due = events.deadline(deadline) if events else deadline
            if time.monotonic() >= due:
                return Execution(error="progress_timeout" if due < deadline else "timeout")
            try:
                process = subprocess.Popen(  # noqa: S603
                    argv,
                    stdin=stdin,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    env=env,
                    cwd=work,
                    start_new_session=True,
                    shell=False,
                )
            except (OSError, ValueError):
                return Execution(error="spawn_failed")
            try:
                result = _collect(process, deadline, cancelled, events)
                # Explicitly passed variables may hold credentials. Do not persist literal echoes.
                if result.artifact and any(secret in result.artifact for secret in secrets):
                    return replace(result, artifact=None, error="invalid_output")
                if require_tool_receipt and not result.error and result.tool_receipt != "ok":
                    return replace(result, artifact=None, error="missing_tool_receipt")
                return result
            except (OSError, subprocess.TimeoutExpired):
                return Execution(error="execution_error")
