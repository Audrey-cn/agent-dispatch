"""Complete a user-initiated local Mirage check without running any tasks."""

import hashlib
import json
import ntpath
import os
import re
import secrets
import stat
import time
from pathlib import Path
from typing import Literal

from . import __version__, access
from .private_files import encode_json, read_regular, write_new

# Self-reported labels only, matching Mirage's AgentId. Never inspect the host.
AGENTS = frozenset(
    [
        "antigravity",
        "claude",
        "codex",
        "gemini",
        "opencode",
        "pi",
        "hermes",
        "grokbuild",
        "claude-desktop",
        "openclaw",
        "mcode",
        "kimi",
        "dsh",
        "omp",
        "copilot",
        "copilot-vscode",
        "workbuddy",
        "codebuddy",
        "zcode",
        "qoder",
        "qoder-cn",
        "qoder-desktop",
        "qoder-desktop-cn",
        "workbuddy-global",
    ]
)
_INVALID = "dispatch_verification_invalid"
_TTL = 300_000


def _private(path: Path, *, directory: bool = False) -> None:
    info = path.lstat()
    if not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode):
        raise ValueError(_INVALID)
    if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise ValueError(_INVALID)


def _fingerprint(directory: str, stamp: str, policy: dict[str, object]) -> str:
    fields = [directory, stamp, policy["enabled"], policy["api"], policy["agents"]]
    return hashlib.sha256(encode_json(fields)).hexdigest()


def _windows_scope(directory: str, mtime_ns: int | None, policy: dict[str, object]) -> str:
    # Match Node's win32.resolve on absolute local paths. Use integral FILETIME
    # ticks, never floating seconds, volume IDs or platform-dependent inode widths.
    stamp = str(mtime_ns // 100) if mtime_ns is not None else ""
    return _fingerprint(ntpath.normpath(directory).lower(), stamp, policy)


def _matches(root: Path, policy: dict[str, object], scope: str) -> bool:
    info = (root / "dispatch-access.json").lstat() if policy["configured"] else None
    if os.name == "nt":
        # The suffix is checked by the issuing desktop using its own file ID.
        shared, _, revision = scope.partition(":")
        return bool(re.fullmatch("[0-9a-f]{64}", revision)) and shared == _windows_scope(
            str(root), info.st_mtime_ns if info else None, policy
        )
    stamp = f"{info.st_mtime_ns}:{info.st_ino}" if info else ""
    return scope == _fingerprint(str(root.resolve()), stamp, policy)


def _pending(root: Path, code: str) -> dict[str, object]:
    _private(root, directory=True)
    path = root / "dispatch-verification.json"
    _private(path)
    raw = read_regular(path, 1024, _INVALID)
    data = json.loads(raw.decode("utf-8"))
    if (
        not isinstance(data, dict)
        or data.keys()
        not in ({"code", "createdAt", "scope"}, {"code", "createdAt", "scope", "project"})
        or (
            "project" in data
            and (
                not isinstance(data["project"], str)
                or not re.fullmatch("[0-9a-f]{64}", data["project"])
            )
        )
        or data["code"] != code
        or type(data["createdAt"]) is not int
        or not isinstance(data["scope"], str)
        or raw != encode_json(data)
    ):
        raise ValueError(_INVALID)
    return data


def verify(
    code: str,
    agent: str = "",
    *,
    source: Literal["cli", "mcp"] = "cli",
    project_pin: str | None = None,
) -> dict[str, object]:
    if not isinstance(code, str) or not re.fullmatch("[0-9a-f]{24}", code):
        raise ValueError(_INVALID)
    if not isinstance(agent, str) or (agent and agent not in AGENTS):
        raise ValueError("dispatch_verification_agent_invalid")
    root = access.directory()
    try:
        pending = _pending(root, code)
        # A generic local check cannot attest to a particular operator-approved project.
        requested = pending.get("project")
        if requested is not None and (source not in ("mcp", "cli") or requested != project_pin):
            raise ValueError(_INVALID)
        policy = access.status()
        scope, created = pending["scope"], pending["createdAt"]
        if not isinstance(scope, str) or not isinstance(created, int):
            raise ValueError(_INVALID)
        if not _matches(root, policy, scope):
            raise ValueError(_INVALID)
        now = time.time_ns() // 1_000_000
        if not 0 < created <= now < created + _TTL:
            raise ValueError(_INVALID)
        challenge = hashlib.sha256(code.encode()).hexdigest()
        result = dict(source=source, agent=agent, verifiedAt=now, version=__version__)
        if requested is not None:
            result["project"] = requested
        # Prepare privately and publish a complete response with no overwrite.
        # The code-specific path also isolates late returns after replacement.
        staged = root / f".dispatch-verified-{secrets.token_hex(12)}.tmp"
        write_new(staged, dict(result, challenge=challenge, scope=scope, createdAt=created))
        try:
            if (
                pending != _pending(root, code)
                or not _matches(root, access.status(), scope)
                or not now <= time.time_ns() // 1_000_000 < created + _TTL
            ):
                raise ValueError(_INVALID)
            os.link(staged, root / f"dispatch-verified-{challenge}.json")
        finally:
            staged.unlink()
    except (OSError, ValueError, RecursionError):
        raise ValueError(_INVALID) from None
    return dict(result, verified=True, access=policy)


def dispatch_verify(code: str, agent: str = "") -> dict[str, object]:
    """Return a Mirage one-time local check. Optional agent is a self-reported client ID.
    Never submit work, inspect a project, or change permissions.
    """
    return verify(code, agent, source="mcp")
