"""One-command deterministic onboarding for any local desktop or CLI agent."""

import importlib.resources
import os
import shlex
import stat
import sys
import tempfile
import unicodedata
from contextlib import suppress
from pathlib import Path
from typing import Any

from . import __version__, access, mirage_setup, verification
from .local_tools import LOCAL_TYPES

_ROLES = (
    ("docs", ("docs", "summarize", "extract", "draft"), "文档、摘要、翻译与结构化提取"),
    ("frontend", ("frontend",), "前端页面设计、CSS 样式、组件审美与交互动效"),
    ("code", ("code", "patch"), "后端逻辑、前后端联调、Bug 修复、补丁与单元测试"),
    ("review", ("review",), "代码审查、方案比选、安全/并发边界核查与独立验收"),
    ("vision", ("vision",), "截图、界面与图片识别分析（仅限多模态 API）"),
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
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o022):
        return False
    return True


def _host_config_dir(env_name: str, default: Path) -> Path:
    override = os.environ.get(env_name)
    if not override:
        return default
    path = Path(override)
    if not path.is_absolute() or any(
        unicodedata.category(c) in {"Cc", "Cf", "Zl", "Zp"} for c in override
    ):
        raise ValueError("invalid_connect_config_dir")
    return path


def _skill_targets(home: Path) -> list[tuple[Path, str]]:
    claude = _host_config_dir("CLAUDE_CONFIG_DIR", home / ".claude")
    codex = _host_config_dir("CODEX_HOME", home / ".codex")
    return [
        (claude, "skills/agent-dispatch"),
        (codex, "skills/agent-dispatch"),
        (home / ".agents", "skills/agent-dispatch"),
        (home / ".config/opencode", "skills/agent-dispatch"),
    ]


def _is_windows() -> bool:
    return os.name == "nt"


def _quote_path(value: str, *, windows: bool) -> str:
    if any(unicodedata.category(c) in {"Cc", "Cf", "Zl", "Zp"} for c in value) or (
        windows and any("‘" <= c <= "‟" for c in value)
    ):
        raise ValueError("invalid_connect_path")
    if windows:
        return "'" + value.replace("'", "''") + "'"
    return shlex.quote(value)


def _command(cli_argv: list[str], args: list[str], *, windows: bool) -> str:
    quoted = _quote_path(cli_argv[0], windows=windows)
    head = [quoted, *cli_argv[1:], *args]
    return ("& " if windows else "") + " ".join(head)


def _resolve_cli(data_dir: Path, *, windows: bool | None = None) -> list[str]:
    windows = _is_windows() if windows is None else windows
    names = ("agent-dispatch.cmd", "agent-dispatch.exe") if windows else ("agent-dispatch",)
    for name in names:
        managed = data_dir / "bin" / name
        if managed.exists() and not managed.is_dir():
            return [str(managed)]
    if getattr(sys, "frozen", False):
        executable = str(Path(sys.executable).resolve())
        if Path(executable).name.lower().startswith("agent-dispatch"):
            return [executable]
        return [executable, "--cli"]
    argv0 = Path(sys.argv[0]) if sys.argv else None
    if argv0 and argv0.is_absolute() and argv0.exists():
        return [str(argv0)]
    return ["agent-dispatch"]


def _skill_context(
    project_dir: Path,
) -> tuple[dict[str, Any] | None, str | None, list[str], list[dict[str, Any]]]:
    if not (project_dir / "agent.json").exists():
        return None, None, list(LOCAL_TYPES), []
    try:
        project, _, pin = mirage_setup.bound_project(str(project_dir), None)
    except (OSError, ValueError):
        return None, None, list(LOCAL_TYPES), []
    capabilities = [*LOCAL_TYPES, *sorted(project.grants)]
    routes: list[dict[str, Any]] = []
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
    project_info = {"root": str(project.root), "pin": pin, "adaptive": project.adaptive}
    return project_info, pin, capabilities, routes


def _skill_markdown(
    cli_argv: list[str],
    project_dir: Path,
    capabilities: list[str],
    routes: list[dict[str, Any]],
    *,
    has_project: bool,
    windows: bool | None = None,
) -> str:
    windows = _is_windows() if windows is None else windows
    project = _quote_path(str(project_dir), windows=windows)
    base = (
        importlib.resources.files("agent_dispatch")
        .joinpath("skills", "agent-dispatch", "SKILL.md")
        .read_text(encoding="utf-8")
    )
    marker = "\n# Agent Dispatch\n"
    external = [cap for cap in capabilities if cap not in LOCAL_TYPES]
    project_args = ["--project", project] if has_project else []
    status_cmd = _command(cli_argv, [*project_args, "status"], windows=windows)
    text_type = next((c for c in external if c != "vision"), "json")
    if has_project:
        ask_args = [*project_args, "ask", "--type", text_type, "--preview"]
    else:
        ask_args = ["ask", "--type", "json", "--key", "check-1"]
    if windows:
        text_example = f"'任务正文' | {_command(cli_argv, ask_args, windows=True)}"
    else:
        text_example = f"printf '任务正文' | {_command(cli_argv, ask_args, windows=False)}"
    lines = [
        f"> 本机已接入路径：CLI `{cli_argv[0]}`"
        + (f"，默认调度项目 `{project_dir}`。" if has_project else "。")
    ]
    if not has_project:
        lines.append(f"> 尚未初始化默认调度项目 `{project_dir}`，未授权任何外部专长。")
    role_lines: list[str] = []
    for role, role_caps, description in _ROLES:
        granted = [c for c in role_caps if c in external]
        if not granted:
            continue
        matched_routes = [
            row["route"] for row in routes if any(cap in row["capabilities"] for cap in role_caps)
        ]
        detail = " / ".join(f"`{c}`" for c in granted)
        if matched_routes:
            detail += "；路由 " + " / ".join(f"`{r}`" for r in matched_routes)
        if role == "vision":
            description += (
                "，需用 `--workspace <dir> --brief <file> --image <rel_path>`，勿同时传 stdin"
            )
        role_lines.append(f"> - `{role}`：{description}（{detail}）")
    if role_lines:
        lines.append("> 当前项目可用专长（按任务性质显式指定 `--type`，只使用下列已授权类型）：")
        lines.extend(role_lines)
    else:
        lines.append(
            "> 当前未授权外部专长，仅可使用本地工具（`count` / `json` / `sha256` / "
            "`unique-lines`）；不要尝试未列出的 `--type`。"
        )
    lines.append(f"> 文本示例：`{status_cmd}` 或 `{text_example}`。")
    if "vision" in external:
        vision_cmd = _command(
            cli_argv,
            [
                *project_args,
                "ask",
                "--type",
                "vision",
                "--workspace",
                "<dir>",
                "--brief",
                "brief.txt",
                "--image",
                "shot.png",
                "--preview",
            ],
            windows=windows,
        )
        lines.append(f"> 读图示例：`{vision_cmd}`。")
    if has_project:
        inspect_cmd = _command(
            cli_argv, [*project_args, "inspect", "<task_id>", "--show-artifact"], windows=windows
        )
        lines.append(
            '> 验收读取：`ask` 返回 `state: "review"` 表示候选已就绪，用 '
            f"`{inspect_cmd}` 查看产出并独立核验。"
        )
    lines.append(
        "> 收到 `dispatch_disabled` 或其他错误码时立刻停止并回报原因，严禁搜寻其他目录或修改配置文件。"
    )
    header = "\n" + "\n".join(lines) + "\n"
    if marker in base:
        return base.replace(marker, marker + header, 1)
    return base.rstrip() + "\n" + header


def _safe_skill_dir(anchor_dir: Path, rel: str) -> Path | None:
    current = anchor_dir
    for part in Path(rel).parts:
        current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError:
            try:
                current.mkdir(mode=0o755)
            except OSError:
                return None
            try:
                info = current.lstat()
            except OSError:
                return None
        except OSError:
            return None
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            return None
        if not _trusted_user_dir(current):
            return None
    return current


def _write_skill(target_dir: Path, content: bytes) -> str | None:
    skill_file = target_dir / "SKILL.md"
    try:
        if skill_file.is_symlink() or (skill_file.exists() and not skill_file.is_file()):
            return None
        fd, tmp = tempfile.mkstemp(prefix=".SKILL.md.", dir=target_dir)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
            if os.name == "posix":
                os.chmod(tmp, 0o644)
            os.replace(tmp, skill_file)
        except BaseException:
            with suppress(OSError):
                os.unlink(tmp)
            raise
    except OSError:
        return None
    return str(skill_file)


def _install_skills(
    home: Path,
    cli_argv: list[str],
    project_dir: Path,
    capabilities: list[str],
    routes: list[dict[str, Any]],
    *,
    has_project: bool,
    windows: bool | None = None,
) -> list[str]:
    if not _trusted_user_dir(home):
        return []
    content = _skill_markdown(
        cli_argv,
        project_dir,
        capabilities,
        routes,
        has_project=has_project,
        windows=windows,
    ).encode("utf-8")
    installed: list[str] = []
    targets: list[tuple[Path, str]] = []
    for anchor, rel in _skill_targets(home):
        if _trusted_user_dir(anchor):
            targets.append((anchor, rel))
    if not targets:
        fallback = home / ".agents"
        if not fallback.exists() and not fallback.is_symlink():
            try:
                fallback.mkdir(mode=0o700, parents=True, exist_ok=True)
            except OSError:
                return []
        if _trusted_user_dir(fallback):
            targets.append((fallback, "skills/agent-dispatch"))
    for anchor_dir, rel in targets:
        target_dir = _safe_skill_dir(anchor_dir, rel)
        if target_dir is None:
            continue
        installed_path = _write_skill(target_dir, content)
        if installed_path:
            installed.append(installed_path)
    return installed


def refresh_skills() -> list[str]:
    """Refresh already-installed skills after pool routes or capabilities change."""
    try:
        home = _home()
        data_dir = access.directory()
        if not _trusted_user_dir(home):
            return []
        project_dir = data_dir / "dispatch-project"
        project_info, _, capabilities, routes = _skill_context(project_dir)
        windows = _is_windows()
        cli_argv = _resolve_cli(data_dir, windows=windows)
        content = _skill_markdown(
            cli_argv,
            project_dir,
            capabilities,
            routes,
            has_project=project_info is not None,
            windows=windows,
        ).encode("utf-8")
        refreshed: list[str] = []
        for anchor, rel in _skill_targets(home):
            if not _trusted_user_dir(anchor):
                continue
            current = anchor
            valid = True
            for part in Path(rel).parts:
                current = current / part
                try:
                    info = current.lstat()
                except OSError:
                    valid = False
                    break
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                    valid = False
                    break
            if not valid or not _trusted_user_dir(current):
                continue
            skill_file = current / "SKILL.md"
            try:
                if not skill_file.is_file() or skill_file.is_symlink():
                    continue
            except OSError:
                continue
            updated = _write_skill(current, content)
            if updated:
                refreshed.append(updated)
        return refreshed
    except (OSError, ValueError):
        return []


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
    project_info, project_pin, capabilities, routes = _skill_context(project_dir)

    verified = False
    verification_receipt: dict[str, Any] | None = None
    if code is not None:
        verification_receipt = verification.verify(
            code, resolved_agent, source="cli", project_pin=project_pin
        )
        verified = bool(verification_receipt.get("verified"))
        policy = access.status()

    windows = _is_windows()
    cli_argv = _resolve_cli(data_dir, windows=windows)
    cli_path = cli_argv[0]
    cli_linked = _align_cli_link(home, data_dir) if align_cli else False
    skills_installed = (
        _install_skills(
            home,
            cli_argv,
            project_dir,
            capabilities,
            routes,
            has_project=project_info is not None,
            windows=windows,
        )
        if install_skills
        else []
    )

    external = [cap for cap in capabilities if cap not in LOCAL_TYPES]
    example_type = next((c for c in external if c != "vision"), "json")
    if project_info:
        ask_cmd = _command(
            cli_argv,
            [
                "--project",
                _quote_path(str(project_dir), windows=windows),
                "ask",
                "--type",
                example_type,
                "--preview",
            ],
            windows=windows,
        )
        payload = "任务内容"
    else:
        ask_cmd = _command(cli_argv, ["ask", "--type", "json", "--key", "check-1"], windows=windows)
        payload = '{"b":2,"a":1}'
    usage = f"'{payload}' | {ask_cmd}" if windows else f"printf '{payload}' | {ask_cmd}"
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
