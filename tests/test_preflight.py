import os

import pytest

from agent_dispatch import preflight
from agent_dispatch.preflight import read_brief


def test_nested_utf8_snapshot_preserves_exact_bytes(tmp_path):
    folder = tmp_path / "docs"
    folder.mkdir()
    original = "任务书\r\n背景\n"
    brief = folder / "input.txt"
    brief.write_bytes(original.encode())
    text = read_brief(tmp_path, "./docs/input.txt")
    brief.write_text("edited", encoding="utf-8")
    assert text == original


@pytest.mark.parametrize(
    "path",
    ["", ".", "input/", "/input", "../private", "dir/../input", "C:/private", r"..\x", "a\0b"],
)
def test_invalid_paths_fail_before_reading(tmp_path, path):
    with pytest.raises(ValueError, match="^invalid_brief_path$"):
        read_brief(tmp_path, path)


@pytest.mark.parametrize("raw", [b"", b" \r\n", b"secret\x00", b"secret\xff"])
def test_invalid_text_is_not_echoed(tmp_path, raw):
    (tmp_path / "private").write_bytes(raw)
    with pytest.raises(ValueError, match="^invalid_brief_text$"):
        read_brief(tmp_path, "private")


def test_limit_is_enforced_in_bytes(tmp_path):
    brief = tmp_path / "brief"
    raw = "字".encode() * 21845 + b"!"
    brief.write_bytes(raw)
    assert read_brief(tmp_path, "brief").encode() == raw
    brief.write_bytes(raw + b"!")
    with pytest.raises(ValueError, match="^brief_too_large$"):
        read_brief(tmp_path, "brief")


def test_root_intermediate_and_final_links_are_refused(tmp_path):
    root = tmp_path / "work"
    root.mkdir()
    (tmp_path / "secret").write_bytes(b"outside")
    (tmp_path / "linked").symlink_to(root, target_is_directory=True)
    (root / "up").symlink_to(tmp_path, target_is_directory=True)
    (root / "file").symlink_to(tmp_path / "secret")
    (root / "brief").write_bytes(b"inside")
    for workspace, name in [(tmp_path / "linked", "brief"), (root, "up/secret"), (root, "file")]:
        with pytest.raises(ValueError, match="^brief_unavailable$"):
            read_brief(workspace, name)


def test_missing_file_directory_and_fifo_are_not_read(tmp_path):
    (tmp_path / "folder").mkdir()
    names = ("no-file", "folder")
    if os.name == "posix":
        os.mkfifo(tmp_path / "pipe")
        names += ("pipe",)
    for name in names:
        with pytest.raises(ValueError, match="^brief_unavailable$"):
            read_brief(tmp_path, name)


def test_hard_link_to_private_data_is_rejected(tmp_path):
    private = tmp_path / "private"
    private.write_bytes(b"outside")
    root = tmp_path / "work"
    root.mkdir()
    (root / "brief").hardlink_to(private)
    with pytest.raises(ValueError, match="^brief_unavailable$"):
        read_brief(root, "brief")


@pytest.mark.skipif(os.name == "nt", reason="POSIX dir_fd snapshot")
def test_final_link_substitution_after_stat_cannot_redirect_read(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    root.mkdir()
    brief = root / "brief"
    brief.write_bytes(b"initial")
    other = tmp_path / "secret"
    other.write_bytes(b"outside")
    original = os.open

    def swap(path, flags, *args, **kwargs):
        if path == "brief":
            brief.unlink()
            brief.symlink_to(other)
        return original(path, flags, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "open", swap)
        with pytest.raises(ValueError, match="^brief_unavailable$"):
            read_brief(root, "brief")
    assert brief.is_symlink()


@pytest.mark.skipif(os.name == "nt", reason="POSIX dir_fd snapshot")
def test_another_regular_file_substituted_between_stat_and_open(tmp_path, monkeypatch):
    brief = tmp_path / "brief"
    brief.write_bytes(b"initial")
    replacement = tmp_path / "replacement"
    replacement.write_bytes(b"substitute")
    original = os.open

    def swap(path, flags, *args, **kwargs):
        if path == "brief":
            replacement.replace(brief)
        return original(path, flags, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, "open", swap)
        with pytest.raises(ValueError, match="^brief_changed$"):
            read_brief(tmp_path, "brief")


@pytest.mark.parametrize(
    ("replacement", "reason"),
    [(b"changed length", "brief_changed"), (b"a" * 65537, "brief_too_large")],
)
def test_read_is_bounded_even_when_file_grows(tmp_path, monkeypatch, replacement, reason):
    brief = tmp_path / "brief"
    brief.write_bytes(b"initial")
    original = os.fstat

    def grow(fd):
        before = original(fd)
        if before.st_size == 7:
            brief.write_bytes(replacement)
        return before

    with monkeypatch.context() as patch:
        patch.setattr(os, "fstat", grow)
        with pytest.raises(ValueError, match=f"^{reason}$"):
            read_brief(tmp_path, "brief")


@pytest.mark.skipif(os.name == "nt", reason="Windows uses snapshot fallback")
def test_platform_without_directory_descriptors_fails_closed(tmp_path, monkeypatch):
    monkeypatch.setattr(preflight, "_HAS_SAFE_OPEN", False)
    with pytest.raises(ValueError, match="^unsupported_platform$"):
        read_brief(tmp_path, "brief")


def test_windows_snapshot_reads_regular_file_and_rejects_links(tmp_path):
    sub = tmp_path / "nested"
    sub.mkdir()
    doc = sub / "brief.txt"
    doc.write_text("hello windows", encoding="utf-8")
    assert (
        preflight._snapshot_windows(tmp_path, ("nested", "brief.txt"), "brief") == b"hello windows"
    )

    outside = tmp_path.parent / f"outside-{tmp_path.name}.txt"
    outside.write_text("secret", encoding="utf-8")
    try:
        link = sub / "link.txt"
        link.symlink_to(outside)
        with pytest.raises(ValueError, match="^brief_unavailable$"):
            preflight._snapshot_windows(tmp_path, ("nested", "link.txt"), "brief")
    finally:
        outside.unlink(missing_ok=True)
