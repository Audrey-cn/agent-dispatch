"""Per-attempt CLI state and fixed arguments for trusted headless clients."""

import json
import os
import re
import shutil
import stat
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from .environment import credential_value
from .http_api import validate_api


def _trusted_bin_dir(directory: str) -> str | None:
    if not directory or not Path(directory).is_absolute():
        return None
    try:
        info = Path(directory).lstat()
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode):
        return None
    if os.name == "posix" and (info.st_uid not in (0, os.getuid()) or info.st_mode & 0o022):
        return None
    return directory


def _trusted_node_dirs(executable: str) -> list[str]:
    """Locate trusted directories containing `node` for npm-wrapped launchers."""
    found: list[str] = []

    def consider_binary(candidate: str | None) -> None:
        if not candidate or not Path(candidate).is_absolute():
            return
        try:
            resolved = os.path.realpath(candidate)
            info = os.lstat(resolved)
        except OSError:
            return
        if not stat.S_ISREG(info.st_mode) or not (info.st_mode & 0o111):
            return
        if os.name == "posix" and (info.st_uid not in (0, os.getuid()) or info.st_mode & 0o022):
            return
        for path in (str(Path(candidate).parent), str(Path(resolved).parent)):
            trusted = _trusted_bin_dir(path)
            if trusted and trusted not in found:
                found.append(trusted)

    consider_binary(shutil.which("node"))
    # Handle realpath-resolved npm packages like `<prefix>/lib/node_modules/@openai/codex/bin/codex.js`
    # even when launched from macOS GUI apps where PATH is minimal (`/usr/bin:/bin`).
    current = Path(executable).parent
    for _ in range(6):
        consider_binary(str(current / "bin" / "node"))
        parent = current.parent
        if parent == current:
            break
        current = parent
    home = Path.home()
    for fallback in (
        str(home / ".local" / "bin" / "node"),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
    ):
        consider_binary(fallback)
    return found


def _codex_path(executable: str) -> str:
    """Build a minimal trusted PATH so npm/node-wrapped Codex launchers resolve `node`."""
    entries: list[str] = []

    def add(directory: str | None) -> None:
        if directory and directory not in entries:
            entries.append(directory)

    executable_dir = _trusted_bin_dir(str(Path(executable).parent))
    if executable_dir:
        add(executable_dir)
    for directory in _trusted_node_dirs(executable):
        add(directory)
    for part in os.defpath.split(os.pathsep):
        add(part)
    return os.pathsep.join(entries)


@dataclass(frozen=True)
class ClientSession:
    client: str
    base_url: str
    key_env: str
    model: str

    def __post_init__(self) -> None:
        if (
            self.client not in ("codex", "claude")
            or not isinstance(self.base_url, str)
            or self.base_url.endswith("/")
            or not isinstance(self.model, str)
            or self.model.startswith("-")
        ):
            raise ValueError("invalid_session")
        # The CLI takes a base, not a complete request URL. Validate the effective URL.
        suffix = "/responses" if self.client == "codex" else "/v1/messages"
        validate_api(self.base_url + suffix, self.model, self.key_env, 1)
        url = urlsplit(self.base_url)
        if url.scheme == "http" and url.hostname not in ("127.0.0.1", "::1"):
            raise ValueError("invalid_session")

    def credential(self) -> str:
        token = credential_value(self.key_env)
        if not re.fullmatch(r"[!-~]{1,8192}", token):
            raise ValueError("missing_credential")
        return token

    def launch(self, executable: str, token: str) -> tuple[tuple[str, ...], dict[str, str]]:
        """Never accept extra arguments, interactive auth or a user profile for presets."""
        if self.client == "claude":
            return (
                (
                    executable,
                    "-p",
                    "--bare",
                    "--no-session-persistence",
                    "--strict-mcp-config",
                    "--tools",
                    "",
                    "--permission-mode",
                    "dontAsk",
                    "--model",
                    self.model,
                ),
                {
                    "ANTHROPIC_API_KEY": token,
                    "ANTHROPIC_BASE_URL": self.base_url,
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                    "DISABLE_AUTOUPDATER": "1",
                    "DISABLE_TELEMETRY": "1",
                },
            )
        # JSON string escaping is valid for this printable ASCII TOML string.
        provider = (
            'model_providers.dispatch={name="Dispatch",base_url='
            + json.dumps(self.base_url)
            + ',wire_api="responses",env_key="DISPATCH_PROVIDER_KEY",'
            "request_max_retries=0,stream_max_retries=0}"
        )
        return (
            (
                executable,
                "exec",
                "--ephemeral",
                "--ignore-user-config",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "--model",
                self.model,
                "-c",
                'model_provider="dispatch"',
                "-c",
                provider,
                "-c",
                'approval_policy="never"',
                "-c",
                'web_search="disabled"',
                "-c",
                "analytics.enabled=false",
                "--disable",
                "shell_tool",
                "--disable",
                "multi_agent",
                "--disable",
                "plugins",
                "--disable",
                "hooks",
                "--disable",
                "apps",
                "--disable",
                "view_image",
                "--disable",
                "image_generation",
                "--disable",
                "goals",
                "-c",
                "tools.experimental_request_user_input.enabled=false",
                "-",
            ),
            {
                "DISPATCH_PROVIDER_KEY": token,
                # npm's launcher uses /usr/bin/env node. Search only the trusted
                # install/node directories in addition to the system path.
                "PATH": _codex_path(executable),
            },
        )
