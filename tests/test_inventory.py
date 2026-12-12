"""Metadata discovery stays inside isolated synthetic profiles."""

import os
from pathlib import Path

import pytest

from agent_dispatch import inventory
from agent_dispatch.inventory import scan_agent, source_files

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX profile discovery")


@pytest.fixture(autouse=True)
def home(monkeypatch, tmp_path):
    folder = tmp_path.resolve() / "synthetic-home"
    folder.mkdir()
    monkeypatch.setenv("HOME", str(folder))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    return folder


def create(root, relative, text="文"):
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


@pytest.mark.parametrize(
    "client,folder,config,instructions",
    [
        ("codex", ".codex", "config.toml", "AGENTS.md"),
        ("claude", ".claude", "settings.json", "CLAUDE.md"),
    ],
)
def test_discovery_never_opens_files_or_leaks_paths(
    client, folder, config, instructions, home, monkeypatch
):
    root = home / folder
    other = home / ".agents"
    create(root, config, "sensitive settings")
    create(root, instructions)
    create(root, "skills/private-z/SKILL.md")
    create(root, "skills/private-a/SKILL.md")
    create(root, "skills/private-a/scripts/secret")
    create(root, "skills/private-a/nested/SKILL.md")
    create(root, "skills/.system/internal/SKILL.md")
    create(root, "skills/.hidden/SKILL.md")
    create(root, "skills/without-instructions/readme.md")
    create(root, "skills/README")
    create(root, "sessions/private.jsonl")
    create(root, "auth.json")
    create(other, "skills/private-a/SKILL.md")
    create(other, instructions, "ignored")

    def reject(*args, **kwargs):
        pytest.fail("scanning opened a file")

    original = os.open

    def only_directories(name, flags, *args, **kwargs):
        assert flags & os.O_DIRECTORY and flags & os.O_NOFOLLOW
        return original(name, flags, *args, **kwargs)

    expected = [
        (root, instructions),
        (root, "skills/private-a/SKILL.md"),
        (root, "skills/private-z/SKILL.md"),
    ]
    if client == "codex":
        expected.append((other, "skills/private-a/SKILL.md"))
    with monkeypatch.context() as patch:
        patch.setattr(os, "open", only_directories)
        patch.setattr(Path, "open", reject)
        patch.setattr("builtins.open", reject)
        metadata = scan_agent(client)
        selected = source_files(client)
    assert metadata == {
        "supported": True,
        "config_found": True,
        "instructions_found": True,
        "skill_count": len(expected) - 1,
        "source_bytes": len(expected) * 3,
        "error": None,
    }
    assert expected == selected


def test_overrides_and_shared_roots_are_deduplicated(home, monkeypatch):
    primary = home / ".agents"
    create(primary, "skills/only/SKILL.md")
    create(home, ".codex/AGENTS.md")
    create(home, ".claude/CLAUDE.md")
    for client, variable in (("codex", "CODEX_HOME"), ("claude", "CLAUDE_CONFIG_DIR")):
        monkeypatch.setenv(variable, str(primary))
        assert source_files(client) == [(primary, "skills/only/SKILL.md")]
        assert scan_agent(client)["skill_count"] == 1
        assert not scan_agent(client)["instructions_found"]


def test_empty_and_only_configuration(home):
    assert scan_agent("codex") == {
        "supported": True,
        "config_found": False,
        "instructions_found": False,
        "source_bytes": 0,
        "skill_count": 0,
        "error": None,
    }
    assert source_files("claude") == []
    create(home, ".claude/settings.json", "not inspected")
    assert scan_agent("claude")["config_found"]
    assert source_files("claude") == []


def assert_failure(client, reason):
    metadata = scan_agent(client)
    assert metadata["error"] == reason
    assert metadata["source_bytes"] == metadata["skill_count"] == 0
    assert not metadata["instructions_found"] and not metadata["config_found"]
    with pytest.raises(ValueError, match=f"^{reason}$"):
        source_files(client)


def test_unsupported_platform_and_client(monkeypatch):
    assert_failure("generic", "unsupported_client")
    assert not scan_agent("generic")["supported"]
    monkeypatch.setattr(inventory, "_CAN_SCAN", False)
    assert_failure("claude", "unsupported_platform")
    assert not scan_agent("claude")["supported"]


@pytest.mark.parametrize(
    "relative",
    [
        ".codex",
        ".codex/skills",
        ".codex/skills/private",
        ".codex/skills/private/SKILL.md",
        ".codex/config.toml",
        ".codex/AGENTS.md",
        ".agents",
        ".agents/skills/private/SKILL.md",
    ],
)
def test_no_linked_sources_or_partial_inventories(home, relative):
    link = home / relative
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(home / "outside")
    if relative.startswith(".agents"):
        create(home, ".codex/AGENTS.md")
    assert_failure("codex", "inventory_unavailable")


@pytest.mark.parametrize("relative", ["CLAUDE.md", "skills/foo/SKILL.md", "settings.json"])
@pytest.mark.parametrize("kind", ["fifo", "hardlink", "directory"])
def test_non_regular_or_multiple_link_files_fail_closed(home, relative, kind):
    target = home / ".claude" / relative
    target.parent.mkdir(parents=True)
    if kind == "fifo":
        os.mkfifo(target)
    elif kind == "directory":
        target.mkdir()
    else:
        target.hardlink_to(create(home, "secret"))
    assert_failure("claude", "inventory_unavailable")


def test_reject_symlink_ancestors_and_invalid_roots(home, monkeypatch):
    (home / "linked").symlink_to(home, target_is_directory=True)
    for override in [home / "linked" / "profile", home / ".." / "profile", "relative"]:
        monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(override))
        assert_failure("claude", "inventory_unavailable")
    monkeypatch.delenv("HOME")
    assert_failure("codex", "inventory_unavailable")


def test_reject_unsafe_skill_folder_name(home):
    create(home, ".claude/skills/line\nbreak/SKILL.md")
    assert_failure("claude", "inventory_unavailable")


def test_reject_truncated_scan_even_if_extra_entries_are_hidden(home, monkeypatch):
    monkeypatch.setattr(inventory, "_MAX_ENTRIES", 2)
    create(home, ".codex/AGENTS.md")
    create(home, ".codex/skills/first/SKILL.md")
    create(home, ".codex/skills/second/SKILL.md")
    assert scan_agent("codex")["skill_count"] == 2
    create(home, ".codex/skills/.hidden")
    assert_failure("codex", "inventory_limit")


def test_skill_directory_replaced_after_discovery(home, monkeypatch):
    path = create(home, ".codex/skills/first/SKILL.md")
    original = os.open

    def swap(name, flags, **kwargs):
        if name == "first" and not path.parent.is_symlink():
            path.parent.rename(home / "other")
            path.parent.symlink_to(home / "other", target_is_directory=True)
        return original(name, flags, **kwargs)

    monkeypatch.setattr(os, "open", swap)
    assert_failure("codex", "inventory_unavailable")
    assert path.parent.is_symlink()


@pytest.mark.parametrize(
    "override,selected",
    [("override", "AGENTS.override.md"), ("   ", "AGENTS.override.md"), ("", "AGENTS.md")],
)
def test_codex_override_prefers_only_nonempty_file_by_size(home, override, selected):
    root = home / ".codex"
    create(root, "AGENTS.md", "base")
    create(root, "AGENTS.override.md", override)
    assert source_files("codex") == [(root, selected)]
    info = scan_agent("codex")
    assert info["instructions_found"] and info["skill_count"] == 0
    assert info["source_bytes"] == len(override or "base")


def test_linked_override_does_not_silently_fall_back(home):
    create(home, ".codex/AGENTS.md")
    (home / ".codex/AGENTS.override.md").symlink_to(home / "outside")
    assert_failure("codex", "inventory_unavailable")


@pytest.mark.parametrize("absolute", [True, False])
def test_shared_instruction_link_under_home(home, absolute):
    source = create(home, "shared-notes/AGENTS.md", "guide")
    link = home / ".claude/CLAUDE.md"
    link.parent.mkdir()
    link.symlink_to(source if absolute else "../shared-notes/AGENTS.md")
    assert source_files("claude") == [(home, "shared-notes/AGENTS.md")]
    report = scan_agent("claude")
    assert report["linked_instruction"] and report["source_bytes"] == 5
    assert "shared-notes" not in repr(report)


@pytest.mark.parametrize("kind", ["chain", "outside", "folder_link", "other", "missing"])
def test_unsafe_global_links_block_inheritance(home, kind):
    target = create(home, "shared/AGENTS.md")
    if kind == "chain":
        (home / "CLAUDE.md").symlink_to(target)
        target = home / "CLAUDE.md"
    elif kind == "outside":
        target = create(home.parent, "AGENTS.md")
    elif kind == "folder_link":
        (home / "team").symlink_to(home / "shared", target_is_directory=True)
        target = home / "team/AGENTS.md"
    elif kind == "other":
        target = create(home, "shared/account.json")
    else:
        target.unlink()
    link = home / ".claude/CLAUDE.md"
    link.parent.mkdir()
    link.symlink_to(target)
    assert_failure("claude", "inventory_unavailable")
