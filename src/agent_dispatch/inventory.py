"""Inspect known user instruction and skill locations without opening any files."""

import os
import stat
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from pathlib import Path

_CLIENTS = {
    "codex": ("CODEX_HOME", ".codex", "config.toml", "AGENTS.md"),
    "claude": ("CLAUDE_CONFIG_DIR", ".claude", "settings.json", "CLAUDE.md"),
}
_MAX_ENTRIES = 512
_CAN_SCAN = (
    os.open in os.supports_dir_fd
    and os.stat in os.supports_dir_fd
    and os.stat in os.supports_follow_symlinks
    and os.scandir in os.supports_fd
    and hasattr(os, "O_DIRECTORY")
    and hasattr(os, "O_NOFOLLOW")
)


@dataclass
class _Inventory:
    config_found: bool = False
    instructions_found: bool = False
    source_bytes: int = 0
    linked_instruction: bool = False
    files: dict[tuple[int, int], tuple[Path, str]] = field(default_factory=dict)

    def add(self, root: Path, relative: str, info: os.stat_result) -> None:
        identity = info.st_dev, info.st_ino
        if identity not in self.files:
            self.files[identity] = root, relative
            self.source_bytes += info.st_size


@contextmanager
def _directory(path: Path, parent: int | None = None) -> Iterator[int | None]:
    """Walk from / or an open parent. A missing optional location is normal."""
    with ExitStack() as stack:
        for part in path.parts:
            try:
                parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            except FileNotFoundError:
                yield None
                return
            stack.callback(os.close, parent)
        yield parent


def _regular(parent: int, name: str) -> os.stat_result | None:
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("inventory_unavailable")
    return info


def _instruction(
    home: Path, root: Path, directory: int, name: str
) -> tuple[Path, str, os.stat_result] | None:
    """Allow one shared instruction file under HOME, never a link to a skill tree."""
    try:
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISLNK(info.st_mode):
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("inventory_unavailable")
        return root, name, info
    # Resolve a single literal link. Check each target directory without
    # following links. The eventual content read is anchored at HOME too.
    link = Path(os.readlink(name, dir_fd=directory))
    # Only leading parent hops are safe to normalize. A later ".." could
    # otherwise hide an intermediate directory symlink.
    seen_child = False
    for component in link.parts:
        if component == ".." and seen_child:
            raise ValueError("inventory_unavailable")
        if component != "..":
            seen_child = True
    target = Path(os.path.normpath(root / link))
    if (
        not home.is_absolute()
        or home == Path("/")
        or ".." in home.parts
        or not target.is_relative_to(home)
        or target.name not in ("AGENTS.md", "AGENTS.override.md", "CLAUDE.md")
        or len(target.parts) > 128
        or not str(target).isprintable()
        or "\\" in str(target)
    ):
        raise ValueError("inventory_unavailable")
    with _directory(target.parent) as parent:
        if parent is not None and (target_info := _regular(parent, target.name)):
            return home, str(target.relative_to(home)), target_info
    raise ValueError("inventory_unavailable")


def _skills(result: _Inventory, root: Path, directory: int) -> None:
    names = []
    with os.scandir(directory) as entries:
        for index, entry in enumerate(entries):
            if index >= _MAX_ENTRIES:
                raise ValueError("inventory_limit")
            if entry.name.startswith("."):
                continue
            if entry.is_symlink():
                raise ValueError("inventory_unavailable")
            if entry.is_dir(follow_symlinks=False):
                names.append(entry.name)
    for name in sorted(names):
        with _directory(Path(name), directory) as folder:
            if folder is None or not name.isprintable() or "\\" in name:
                raise ValueError("inventory_unavailable")
            if info := _regular(folder, "SKILL.md"):
                result.add(root, f"skills/{name}/SKILL.md", info)


def _inventory(client: str) -> _Inventory:
    if client not in _CLIENTS:
        raise ValueError("unsupported_client")
    if not _CAN_SCAN:
        raise ValueError("unsupported_platform")
    variable, default, config, instructions = _CLIENTS[client]
    home = Path(os.environ.get("HOME", ""))
    override = os.environ.get(variable)
    primary = Path(override) if override else home / default
    roots = [primary]
    if client == "codex" and primary != home / ".agents":
        roots.append(home / ".agents")

    result = _Inventory()
    for root in roots:
        if not root.is_absolute() or ".." in root.parts or len(root.parts) > 128:
            raise ValueError("inventory_unavailable")
        with _directory(root) as directory:
            if directory is None:
                continue
            if root == primary:
                result.config_found = _regular(directory, config) is not None
                selected = (
                    _instruction(home, root, directory, "AGENTS.override.md")
                    if client == "codex"
                    else None
                )
                if not selected or not selected[2].st_size:
                    selected = _instruction(home, root, directory, instructions)
                if selected:
                    result.add(*selected)
                    result.instructions_found = True
                    result.linked_instruction = selected[0] != root or "/" in selected[1]
            with _directory(Path("skills"), directory) as skills:
                if skills is not None:
                    _skills(result, root, skills)
    return result


def _checked(client: str) -> _Inventory:
    try:
        return _inventory(client)
    except (OSError, UnicodeError):
        raise ValueError("inventory_unavailable") from None


def scan_agent(client: str) -> dict[str, object]:
    """Expose only aggregate metadata. Never report a partial inventory as complete."""
    error = None
    try:
        result = _checked(client)
    except ValueError as exc:
        result = _Inventory()
        error = str(exc)
    return {
        "supported": client in _CLIENTS and _CAN_SCAN,
        "config_found": result.config_found,
        "instructions_found": result.instructions_found,
        "skill_count": len(result.files) - int(result.instructions_found),
        "source_bytes": result.source_bytes,
        **({"linked_instruction": True} if result.linked_instruction else {}),
        "error": error,
    }


def source_files(client: str) -> list[tuple[Path, str]]:
    """For explicit inheritance only. Callers must still open each input via read_context."""
    return list(_checked(client).files.values())
