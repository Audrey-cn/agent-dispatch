"""Per-attempt CLI state and fixed arguments for trusted headless clients."""

import json
import os
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from .environment import credential_value
from .http_api import validate_api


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
                # install directory in addition to the system path.
                "PATH": os.path.dirname(executable) + os.pathsep + os.defpath,
            },
        )
