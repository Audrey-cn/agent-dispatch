"""Private paths and reserved environment names shared by transports."""

import os
from pathlib import Path

# Never merge these locations from an operator's interactive environment.
_PRIVATE = {
    "HOME": "home",
    "TMPDIR": "tmp",
    "XDG_CONFIG_HOME": "config",
    "XDG_CACHE_HOME": "cache",
    "XDG_DATA_HOME": "data",
    "XDG_STATE_HOME": "state",
    "XDG_RUNTIME_DIR": "runtime",
    "CODEX_HOME": "codex",
    "CLAUDE_CONFIG_DIR": "claude",
    "HERMES_HOME": "hermes",
    "GEMINI_CLI_HOME": "gemini",
}
RESERVED = frozenset(_PRIVATE) | {
    "PYTHONUTF8",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TMP",
    "TEMP",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_DIRS",
    "CODEX_SQLITE_HOME",
    "CODEX_THREAD_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CONFIG_DIR",
    "PI_CODING_AGENT_DIR",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG",
    "OPENCODE_DATA_DIR",
}


def private_env(root: Path) -> dict[str, str]:
    env = {"PATH": os.defpath, "PYTHONUTF8": "1"}
    for key, relative in _PRIVATE.items():
        directory = root / relative
        directory.mkdir(mode=0o700)
        env[key] = str(directory)
    return env
