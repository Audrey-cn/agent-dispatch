"""Operator-only onboarding. Nothing in this module starts a CLI or connects to a service."""

import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

from .inheritance import MODES, ContextProfile
from .inventory import scan_agent
from .preflight import MAX_CONTEXT_BYTES
from .worker import parse_binding, read_config


def choices(client: str) -> dict[str, object]:
    report = scan_agent(client)
    modes: dict[str, str] = {}
    if report["supported"]:
        modes["empty"] = MODES["empty"]
        size = report["source_bytes"]
        if not report["error"] and isinstance(size, int) and size <= MAX_CONTEXT_BYTES:
            notice = (
                "全局指令链接到用户目录内的共享指令文件。"
                if report.get("linked_instruction")
                else ""
            )
            modes["inherit"] = notice + MODES["inherit"]
        elif not report["error"]:
            report["error"] = "profile_too_large"
    return {**report, "choices": modes}


def _select(client: str, target: str, report: dict[str, object]) -> str:
    print(f"{client} · {target}", file=sys.stderr)
    if report["error"]:
        print(f"暂不能继承（{report['error']}）。", file=sys.stderr)
    else:
        print(
            f"检测到 {report['skill_count']} 个 Skill，含全局指令共 {report['source_bytes']} 字节。",
            file=sys.stderr,
        )
    print(f"1. {MODES['empty']}（默认）", file=sys.stderr)
    if not report["error"]:
        modes = report["choices"]
        if not isinstance(modes, dict):
            raise ValueError("invalid_context_mode")
        print(f"2. {modes['inherit']}", file=sys.stderr)
    print("请选择模式，回车选 1 > ", file=sys.stderr, end="", flush=True)
    answer = sys.stdin.readline()
    if not answer:
        raise ValueError("choice_required")
    selected = {"": "empty", "1": "empty", "2": "inherit"}.get(answer.strip(), answer.strip())
    if selected not in MODES:
        raise ValueError("invalid_context_mode")
    return selected


def _save(path: Path, data: dict[str, object]) -> None:
    encoded = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise ValueError("output_exists") from None
    with os.fdopen(fd, "wb") as stream:
        stream.write(encoded)


def configure(path: Path, output: Path | None, mode: str | None) -> dict[str, object]:
    data = read_config(path)
    if not isinstance(data, dict) or data.get("kind") != "cli" or "session" not in data:
        raise ValueError("session_binding_required")
    # Switching to empty must work even if an older snapshot is unavailable.
    previous = "preferences" in data
    data.pop("preferences", None)
    data.pop("context", None)
    binding = parse_binding(data, path.parent)
    session = binding.session
    if session is None:
        raise ValueError("session_binding_required")
    client = session.client
    destination = urlsplit(session.base_url).netloc
    info: dict[str, object] = {
        "client": client,
        "destination": destination,
        "route": binding.route,
        "pool": binding.pool,
        "model": binding.model,
        "saved": False,
        "replaces_curated_preferences": previous,
    }
    if output is None and mode is not None:
        raise ValueError("output_required")
    if binding.metered_cli and mode != "empty":
        if mode is not None:
            raise ValueError("invalid_metered_cli")
        # Do not scan or capture personal documents for a binding that forbids them.
        return {
            **info,
            "choices": {"empty": MODES["empty"]},
            "metered_cli": True,
            **({"setup_error": "choice_required"} if output is not None else {}),
        }
    if mode != "empty":
        report = choices(client)
        if mode is None and output is None:
            return {**info, **report}
        if mode is None and not sys.stdin.isatty():
            return {**info, **report, "setup_error": "choice_required"}
        if mode is None:
            target = f"{destination} · 模型 {binding.model} · 额度池 {binding.pool}"
            if previous:
                print("新绑定会用本次选择替换旧的精选偏好，保留原文件。", file=sys.stderr)
            mode = _select(client, target, report)
        if mode == "inherit" and report.get("linked_instruction"):
            info["linked_instruction"] = True
        if mode == "inherit" and report["error"]:
            raise ValueError(str(report["error"]))
    if output is None:
        raise ValueError("output_required")
    if os.name != "posix":
        raise ValueError("unsupported_platform")
    profile = ContextProfile.capture(client, mode)
    data["context"] = profile.declaration(binding.fingerprint)
    _save(output, data)
    return {**info, **profile.info(), "saved": True}
