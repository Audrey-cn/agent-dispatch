"""One-command deterministic onboarding for any local desktop or CLI agent."""

import importlib.resources
import os
import stat
import sys
from pathlib import Path
from typing import Any

from . import __version__, access, mirage_setup, verification
from .local_tools import LOCAL_TYPES

_SKILL_TARGETS = (
    (".claude", "skills/agent-dispatch"),
    (".codex", "skills/agent-dispatch"),
    (".agents", "skills/agent-dispatch"),
    (".config/opencode", "skills/agent-dispatch"),
)


def _home() -> Path:
    override = os.environ.get("AGENT_DISPATCH_CONNECT_HOME")
    if override:
        path = Path(override)
        if not path.is_absolute():
            raise ValueError("invalid_connect_home")
        return path
    return Path.home()


def detect_agent(explicit: str = "") -> str:
    """Best-effort self-reported host label, strictly limited to verification.AGENTS."""
    if explicit:
        if explicit not in verification.AGENTS:
            raise ValueError("dispatch_verification_agent_invalid")
        return explicit
    env = os.environ
    if env.get("CLAUDECODE") or env.get("CLAUDE_CODE_ENTRYPOINT"):
        return "claude"
    if env.get("CODEX_CI") or env.get("CODEX_SANDBOX") or env.get("CODEX_THREAD_ID"):
        return "codex"
    if env.get("ANTIGRAVITY_AGENT") or env.get("AGY_SESSION_ID"):
        return "antigravity"
    if env.get("OPENCODE") or env.get("OPENCODE_CLIENT"):
        return "opencode"
    if env.get("GEMINI_CLI"):
        return "gemini"
    if env.get("HERMES_SESSION") or env.get("HERMES_HOME"):
        return "hermes"
    return ""


def _trusted_user_dir(path: Path) -> bool:
    try:
        info = path.lstat()
    except OSError:
        return False
    if not stat.S_ISDIR(info.st_mode):
        return False
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o002):
        return False
    return True


def _resolved_cli(data_dir: Path) -> str:
    name = "agent-dispatch.exe" if os.name == "nt" else "agent-dispatch"
    managed = data_dir / "bin" / name
    if managed.exists() and not managed.is_dir():
        return str(managed)
    if getattr(sys, "frozen", False):
        return str(Path(sys.executable).resolve())
    argv0 = Path(sys.argv[0]) if sys.argv else None
    if argv0 and argv0.is_absolute() and argv0.exists():
        return str(argv0)
    return "agent-dispatch"


def _skill_markdown(cli_path: str, project_dir: Path) -> str:
    base = (
        importlib.resources.files("agent_dispatch")
        .joinpath("skills", "agent-dispatch", "SKILL.md")
        .read_text(encoding="utf-8")
    )
    marker = "\n# Agent Dispatch\n"
    header = (
        f"\n> 本机已接入路径：CLI `{cli_path}`，默认调度项目 `{project_dir}`。\n"
        "> 5 大固定专长岗位（按任务性质显式指定 `--type`）：\n"
        "> - `docs`：文档、摘要、翻译与结构化提取（兼容 `summarize` / `extract` / `draft`）\n"
        "> - `frontend`：前端页面设计、CSS 样式、组件审美与交互动效\n"
        "> - `code`：后端逻辑、前后端联调、Bug 修复、补丁与单元测试（兼容 `patch`）\n"
        "> - `review`：代码审查、方案比选、安全/并发边界核查与独立验收\n"
        "> - `vision`：截图、界面与图片识别分析（仅限多模态 API，需用 `--workspace <dir> --brief <file> --image <rel_path>`，勿同时传 stdin）\n"
        f"> 文本示例：`'{cli_path}' --project '{project_dir}' status` 或 "
        f"`printf '任务正文' | '{cli_path}' --project '{project_dir}' ask --type code --preview`。\n"
        f"> 读图示例：`'{cli_path}' --project '{project_dir}' ask --type vision "
        "--workspace <dir> --brief brief.txt --image shot.png --preview`。\n"
        f'> 验收读取：`ask` 返回 `state: "review"` 表示候选已就绪，用 '
        f"`'{cli_path}' --project '{project_dir}' inspect <task_id> --show-artifact` 查看产出并独立核验。\n"
        "> 收到 `dispatch_disabled` 或其他错误码时立刻停止并回报原因，严禁搜寻其他目录或修改配置文件。\n"
    )
    if marker in base:
        return base.replace(marker, marker + header, 1)
    return base.rstrip() + "\n" + header


def _install_skills(home: Path, cli_path: str, project_dir: Path) -> list[str]:
    if not _trusted_user_dir(home):
        return []
    content = _skill_markdown(cli_path, project_dir).encode("utf-8")
    installed: list[str] = []
    targets: list[Path] = []
    for anchor, rel in _SKILL_TARGETS:
        anchor_dir = home / anchor
        if _trusted_user_dir(anchor_dir):
            targets.append(anchor_dir / rel)
    if not targets:
        fallback = home / ".agents"
        if not fallback.exists() and not fallback.is_symlink():
            fallback.mkdir(mode=0o700, parents=True, exist_ok=True)
        if _trusted_user_dir(fallback):
            targets.append(fallback / "skills" / "agent-dispatch")
    for target_dir in targets:
        try:
            target_dir.mkdir(mode=0o755, parents=True, exist_ok=True)
            if not _trusted_user_dir(target_dir):
                continue
            skill_file = target_dir / "SKILL.md"
            if skill_file.is_symlink():
                continue
            tmp = target_dir / ".SKILL.md.tmp"
            if tmp.is_symlink():
                continue
            tmp.write_bytes(content)
            if os.name == "posix":
                os.chmod(tmp, 0o644)
            os.replace(tmp, skill_file)
            installed.append(str(skill_file))
        except OSError:
            continue
    return installed


def _align_cli_link(home: Path, data_dir: Path) -> bool:
    if os.name != "posix":
        return False
    managed = data_dir / "bin" / "agent-dispatch"
    try:
        info = managed.stat()
    except OSError:
        return False
    if not stat.S_ISREG(info.st_mode) or not (info.st_mode & 0o111):
        return False
    local_bin = home / ".local" / "bin"
    if not _trusted_user_dir(local_bin):
        return False
    dest = local_bin / "agent-dispatch"
    try:
        if dest.is_symlink():
            current = os.readlink(dest)
            if current == str(managed):
                return True
            if "agent-dispatch" not in current and "mirage-dispatch" not in current:
                return False
            tmp = local_bin / f".agent-dispatch.{os.getpid()}.tmp"
            tmp.unlink(missing_ok=True)
            os.symlink(str(managed), tmp)
            os.replace(tmp, dest)
            return True
        if dest.exists():
            # Never overwrite an operator-managed regular executable.
            return False
        os.symlink(str(managed), dest)
        return True
    except OSError:
        return False


def connect(
    *,
    code: str | None = None,
    agent: str = "",
    install_skills: bool = True,
    align_cli: bool = True,
) -> dict[str, Any]:
    """Deterministically align CLI, install user skills, verify handshake and report capabilities."""
    data_dir = access.directory()
    home = _home()
    resolved_agent = detect_agent(agent)
    policy = access.status()
    project_dir = data_dir / "dispatch-project"

    project_info: dict[str, Any] | None = None
    project_pin: str | None = None
    capabilities: list[str] = list(LOCAL_TYPES)
    routes: list[dict[str, Any]] = []
    if (project_dir / "agent.json").exists():
        try:
            project, _, pin = mirage_setup.bound_project(str(project_dir), None)
            project_pin = pin
            capabilities = [*LOCAL_TYPES, *sorted(project.grants)]
            if project.registry:
                for route_id, row in project.registry.routes.items():
                    if not row.get("enabled"):
                        continue
                    try:
                        binding = project.registry.resolve(route_id)
                        routes.append(
                            {
                                "route": route_id,
                                "kind": binding.kind,
                                "pool": binding.pool,
                                "model": binding.model,
                                "capabilities": list(row["capabilities"]),
                            }
                        )
                    except (OSError, ValueError):
                        continue
            project_info = {
                "root": str(project.root),
                "pin": pin,
                "adaptive": project.adaptive,
            }
        except (OSError, ValueError):
            project_info = None

    verified = False
    verification_receipt: dict[str, Any] | None = None
    if code is not None:
        verification_receipt = verification.verify(
            code, resolved_agent, source="cli", project_pin=project_pin
        )
        verified = bool(verification_receipt.get("verified"))
        policy = access.status()

    cli_path = _resolved_cli(data_dir)
    cli_linked = _align_cli_link(home, data_dir) if align_cli else False
    skills_installed = _install_skills(home, cli_path, project_dir) if install_skills else []

    external = [cap for cap in capabilities if cap not in LOCAL_TYPES]
    example_type = next((c for c in external if c != "vision"), "json")
    usage = (
        f"printf '任务内容' | '{cli_path}' --project '{project_dir}' "
        f"ask --type {example_type} --preview"
        if project_info
        else f"printf '{{\"b\":2,\"a\":1}}' | '{cli_path}' ask --type json --key check-1"
    )
    return {
        "connected": True,
        "verified": verified,
        "allowed": bool(policy["enabled"]),
        "access": policy,
        "version": __version__,
        "agent": resolved_agent,
        "cli": cli_path,
        "cli_linked": cli_linked,
        "project": project_info["root"] if project_info else None,
        "adaptive": project_info["adaptive"] if project_info else False,
        "capabilities": capabilities,
        "external": external,
        "routes": routes,
        "skills_installed": skills_installed,
        "usage": usage,
    }
