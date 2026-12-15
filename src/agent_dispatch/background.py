"""Run exactly one authorized task in a detached worker, with a post-claim handshake."""

import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
from contextlib import suppress
from dataclasses import asdict
from pathlib import Path
from typing import Any

from . import access
from .inheritance import ContextProfile
from .queue import Claim, Pool, Queue
from .receipt import receipt
from .registry import load_registry, scope
from .selection import Selection
from .sessions import ClientSession
from .worker import Binding, Supervision, check_context, read_binding, run_job

# A worker may need two SQLite lock waits (5 s each) before its claim commits.
_ACK_SECONDS = 15
_MAX_PACKET = 12 * 1024 * 1024


def _credentials(binding: Binding) -> dict[str, str]:
    return {name: os.environ[name] for name in binding.credential_refs}


def _restore(data: dict[str, Any]) -> Binding:
    # A JSON snapshot of the operator binding, never an import, pickle or model message.
    data["limits"] = Pool(**data["limits"])
    data["argv"] = tuple(data["argv"])
    data["env_names"] = tuple(data["env_names"])
    if data["session"]:
        data["session"] = ClientSession(**data["session"])
    if data["context_profile"]:
        ctx = data["context_profile"]
        data["context_profile"] = ContextProfile(
            ctx["mode"], tuple((name, text) for name, text in ctx["documents"])
        )
    if data["supervision"]:
        data["supervision"] = Supervision.parse(
            data["supervision"], data["timeout"], cli=data["kind"] == "cli"
        )
    return Binding(**data)


def _ack(message: str) -> None:
    if sys.stdout.closed:
        return
    # Losing the caller's pipe does not cancel a task that already has a claim.
    with suppress(OSError):
        sys.stdout.buffer.write(message.encode("ascii") + b"\n")
        sys.stdout.buffer.flush()
    with suppress(OSError):
        sys.stdout.close()


class _NotifyingQueue(Queue):
    def claim(
        self,
        task: str,
        limits: Pool | None,
        *,
        timeout: float,
        permit: str | None = None,
        credential_refs: tuple[str, ...] | None = None,
    ) -> Claim:
        claim = super().claim(
            task, limits, timeout=timeout, permit=permit, credential_refs=credential_refs
        )
        _ack("claimed")
        return claim


def _worker() -> int:
    try:
        with sys.stdin.buffer as stream:
            raw = stream.read(_MAX_PACKET + 1)
        if len(raw) > _MAX_PACKET:
            raise ValueError("background_packet_too_large")
        packet = json.loads(raw)
        queue = _NotifyingQueue(Path(packet["db"]))
        task = packet["task"]
        job = queue.get_job(task)
        binding = _restore(packet["binding"]) if packet["binding"] else None
        if packet["registry"]:
            if not binding or not job.pool:
                raise ValueError("unregistered")
            selection = Selection(
                load_registry(Path(packet["registry"])), job.pool, job.capability, scope(binding)
            )
            selection.authorized(job)
        # Only selected credentials are sent. They cannot affect interpreter startup.
        os.environ.update(packet["credentials"])
        run_job(queue, task, binding)
        return 0
    except ValueError as exc:
        message = str(exc)
        _ack(message if re.fullmatch("[a-z_]{1,80}", message) else "background_invalid")
    except (KeyError, TypeError, OSError, sqlite3.Error):
        _ack("background_unavailable")
    return 1


def _launch(payload: bytes) -> None:
    if len(payload) > _MAX_PACKET:
        raise ValueError("background_packet_too_large")
    # Isolated Python excludes cwd, PYTHONPATH and the user's site directory.
    # The detached interpreter has no HOME. Pin the directory, not a stale policy.
    env = {"MIRAGE_DATA_DIR": str(access.directory())}
    flags = 0
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ["SystemRoot"]  # noqa: SIM112
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS
    # A packaged desktop MCP is its own launcher, not a Python interpreter.
    # The same bounded packet and post-claim handshake apply to both paths.
    args = [sys.executable, "-I", "-B", "-m", "agent_dispatch.background"]
    if getattr(sys, "frozen", False):
        args = [sys.executable, "--background"]
        env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    try:
        p = subprocess.Popen(  # noqa: S603
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            env=env,
            start_new_session=os.name == "posix",
            creationflags=flags,
        )
    except OSError:
        raise ValueError("background_unavailable") from None

    ready = threading.Event()
    reply = b""

    def handshake_and_reap() -> None:
        nonlocal reply
        try:
            if p.stdin is None or p.stdout is None:
                raise OSError("missing_background_pipe")
            with p.stdout as ack:
                with p.stdin as packet:
                    packet.write(payload)
                reply = ack.readline(96)
        except OSError:
            pass
        finally:
            ready.set()
            # Reap in long-lived hosts. A short-lived caller can exit at the ack.
            p.wait()

    threading.Thread(target=handshake_and_reap, daemon=True).start()
    if not ready.wait(_ACK_SECONDS) or not re.fullmatch(rb"[a-z_]{1,80}\n", reply):
        # The child may have started. Don't kill it or replay the request.
        raise ValueError("background_unconfirmed")
    if reply != b"claimed\n":
        raise ValueError(reply.strip().decode("ascii"))


def start_authorized(
    queue: Queue, task_id: str, binding: Binding | None, selection: Selection | None = None
) -> dict[str, Any]:
    """Launch after caller-specific scope checks. Acknowledgement means claimed, not accepted."""
    snapshot = queue.inspect(task_id)
    if snapshot["state"] != "pending":
        raise ValueError("not_pending")
    job = queue.get_job(task_id)
    queue.require_access(job)
    if selection is not None:
        if binding is not None:
            raise ValueError("conflicting_selection")
        selection.registry.require_current()
        binding = selection.binding_for(job)
    elif "decision" in snapshot:
        raise ValueError("registry_required")
    if job.kind == "local":
        if binding is not None:
            raise ValueError("unexpected_binding")
    elif (
        binding is None
        or binding.fingerprint != job.binding_hash
        or (binding.kind, binding.route, binding.pool) != (job.kind, job.route, job.pool)
    ):
        raise ValueError("binding_mismatch")
    check_context(binding, job.context)
    if binding:
        binding.preflight()
    packet = {
        "db": str(queue.path),
        "task": task_id,
        "binding": asdict(binding) if binding else None,
        "registry": str(selection.registry.path) if selection else None,
        "credentials": _credentials(binding) if binding else {},
    }
    _launch(json.dumps(packet).encode("ascii"))
    return receipt(queue.inspect(task_id, with_gate=True))


def start_task(
    queue: Queue, task_id: str, *, binding: Path | None = None, registry: Path | None = None
) -> dict[str, Any]:
    """CLI entry point. Resolve only the requested task's pinned executor."""
    if registry is not None:
        if binding is not None:
            raise ValueError("conflicting_selection")
        reg = load_registry(registry)
        job = queue.get_job(task_id)
        ref = reg.entries.get(job.route)
        if not ref or not job.pool:
            raise ValueError("unregistered")
        policy = Selection(reg, job.pool, job.capability, ref.scope)
        return start_authorized(queue, task_id, None, policy)
    return start_authorized(queue, task_id, read_binding(binding) if binding else None)


if __name__ == "__main__":
    raise SystemExit(_worker())
