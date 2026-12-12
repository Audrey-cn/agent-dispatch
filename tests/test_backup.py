"""Only explicit synthetic policies can be exported or restored, never a live profile."""

import hashlib
import json
import os
import stat
from pathlib import Path

import pytest

from agent_dispatch.backup import export_backup, restore_backup
from agent_dispatch.preferences import render_preferences
from agent_dispatch.routing import plan
from agent_dispatch.worker import read_config

pytestmark = pytest.mark.skipif(os.name != "posix", reason="private POSIX file snapshots")
EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
PROFILE = EXAMPLES / "profile.json"
PRIVATE = "fixture-private-preference"


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False))
    return path


def checksum(archive):
    payload = {k: v for k, v in archive.items() if k != "sha256"}
    body = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode()).hexdigest()


@pytest.fixture
def preferences(tmp_path):
    return write(
        tmp_path / "personal.json",
        {"version": 1, "preferences": [PRIVATE], "skills": ["保留独立证据"]},
    )


def test_policy_only_does_not_collect_neighboring_files_or_environment(
    tmp_path, preferences, monkeypatch
):
    monkeypatch.chdir(tmp_path)
    profile = write(tmp_path / "routes", read_config(PROFILE))
    for name in ("credentials.json", "binding.json", "jobs.db", "quota.json"):
        (tmp_path / name).write_text(PRIVATE)
    monkeypatch.setenv("EXAMPLE_DISPATCH_TOKEN", PRIVATE)
    archive = tmp_path / "policy.json"
    summary = export_backup(profile, archive)
    assert summary["saved"] and summary["route_count"] == 3
    assert not summary["includes_preferences"] and summary["warning"] is None
    assert archive.stat().st_mode & 0o077 == 0
    assert PRIVATE not in archive.read_text()
    assert str(tmp_path) not in archive.read_text()
    data = read_config(archive)
    assert data == {
        "schema": "agent-dispatch.policy-backup/v1",
        "profile": read_config(PROFILE),
        "preferences": None,
        "sha256": checksum(data),
    }
    assert not (tmp_path / ".agent-dispatch").exists()
    preview = restore_backup(archive, profile=profile, preferences=preferences)
    assert preview["preview"] and not preview["restored"]
    assert preview["changes"] == {
        "routes": {"added": [], "omitted": [], "changed": {}},
        "preferences": "omitted",
    }
    dest = tmp_path / "new"
    restored = restore_backup(archive, output=dest)
    assert restored["files"] == ["profile.json"]
    assert [p.name for p in dest.iterdir()] == restored["files"]
    assert PRIVATE in preferences.read_text()


def test_personal_round_trip_with_preview_pin_and_permissions(tmp_path, preferences):
    archive = tmp_path / "policy.json"
    summary = export_backup(PROFILE, archive, preferences=preferences)
    assert "个人资料" in summary["warning"] and "明文" in summary["warning"]
    assert summary["includes_preferences"] and summary["requires_revalidation"]
    before = set(tmp_path.iterdir())
    preview = restore_backup(archive, preferences=preferences)
    assert not preview["restored"] and preview["changes"]["preferences"] == "unchanged"
    assert set(tmp_path.iterdir()) == before
    assert preview["sha256"] == checksum(read_config(archive)) == summary["sha256"]
    directory = tmp_path / "restored"
    result = restore_backup(archive, output=directory, expected_sha256=preview["sha256"])
    assert not result["preview"] and result["restored"]
    assert directory.stat().st_mode & 0o077 == 0
    assert sorted(p.name for p in directory.iterdir()) == ["preferences.json", "profile.json"]
    for file in directory.iterdir():
        assert stat.S_ISREG(file.stat().st_mode) and file.stat().st_mode & 0o077 == 0
    routes = read_config(directory / "profile.json")
    text = read_config(directory / "preferences.json")
    assert routes == read_config(PROFILE)
    assert plan(routes, "summarize")["selected"] == "mock-api"
    assert text == read_config(preferences)
    assert PRIVATE in render_preferences(text)
    for report in (result, summary, preview):
        assert PRIVATE not in repr(report)
        assert str(tmp_path) not in repr(report)


def test_diff_from_current_to_incoming_without_overwriting(tmp_path, preferences):
    archive = tmp_path / "policy.json"
    export_backup(PROFILE, archive, preferences=preferences)
    current = read_config(PROFILE)
    current["routes"][0]["id"] = "only-here"
    current["routes"][1].update(priority=100, enabled=False)
    profile = write(tmp_path / "current.json", current)
    current_pref = EXAMPLES / "preferences.json"
    result = restore_backup(archive, profile=profile, preferences=current_pref)
    assert result["changes"] == {
        "routes": {
            "added": ["local-count"],
            "omitted": ["only-here"],
            "changed": {"mock-api": ["enabled", "priority"]},
        },
        "preferences": "changed",
    }
    assert PRIVATE not in repr(result)
    assert read_config(profile) == current


def test_changed_after_preview_rejected_even_when_internal_checksum_is_recomputed(tmp_path):
    archive = tmp_path / "policy.json"
    export_backup(PROFILE, archive)
    preview = restore_backup(archive)
    data = read_config(archive)
    data["profile"]["routes"][0]["enabled"] = False
    write(archive, data)
    directory = tmp_path / "new"
    with pytest.raises(ValueError, match="^backup_checksum_mismatch$"):
        restore_backup(archive, output=directory)
    data["sha256"] = checksum(data)
    write(archive, data)
    with pytest.raises(ValueError, match="^backup_pin_mismatch$"):
        restore_backup(archive, output=directory, expected_sha256=preview["sha256"])
    assert not directory.exists()


@pytest.mark.parametrize(
    "field", ["argv", "endpoint", "key_env", "max_attempts", "context", "quota"]
)
def test_reject_machine_fields_in_excluded_routes_on_both_paths(tmp_path, field):
    bad = read_config(PROFILE)
    bad["routes"][1].update(enabled=False, **{field: PRIVATE})
    profile = write(tmp_path / "profile", bad)
    archive = tmp_path / "policy"
    with pytest.raises(ValueError, match="^invalid_profile$"):
        export_backup(profile, archive)
    assert not archive.exists()
    export_backup(PROFILE, archive)
    data = read_config(archive)
    data["profile"] = bad
    data["sha256"] = checksum(data)
    write(archive, data)
    with pytest.raises(ValueError, match="^invalid_profile$"):
        restore_backup(archive, output=tmp_path / "new")
    assert not (tmp_path / "new").exists()


@pytest.mark.parametrize(
    "raw",
    [
        b"not JSON",
        b'{"version":1,"version":1}',
        b"\xff",
        b"[" * 10000,
        b" " * (1024 * 1024 + 1),
    ],
)
def test_reject_invalid_archive_files_before_writing(tmp_path, raw):
    archive = tmp_path / "policy"
    archive.write_bytes(raw)
    with pytest.raises(ValueError, match="^invalid_backup_input$"):
        restore_backup(archive, output=tmp_path / "new")
    assert not (tmp_path / "new").exists()


@pytest.mark.parametrize(
    ("fields", "error"),
    [
        ({"schema": "agent-dispatch.policy-backup/v2"}, "unsupported_backup_version"),
        ({"files": {"../test": PRIVATE}}, "invalid_backup"),
        ({"credentials": PRIVATE}, "invalid_backup"),
        (
            {"preferences": {"version": 1, "skills": [], "preferences": [PRIVATE], "hooks": []}},
            "invalid_preferences",
        ),
        ({"profile": {"version": True, "routes": []}}, "invalid_profile"),
    ],
)
def test_reject_untrusted_fields_even_if_checksum_is_valid(tmp_path, fields, error):
    archive = tmp_path / "policy"
    export_backup(PROFILE, archive)
    data = {**read_config(archive), **fields}
    data["sha256"] = checksum(data)
    write(archive, data)
    with pytest.raises(ValueError, match=f"^{error}$"):
        restore_backup(archive, output=tmp_path / "new")
    assert not (tmp_path / "new").exists()


def test_oversized_restored_profile_would_be_unreadable(tmp_path):
    profile = read_config(PROFILE)
    profile["routes"] = [{**profile["routes"][0], "id": f"local-{n}"} for n in range(3600)]
    source = write(tmp_path / "profile", profile)
    assert 256 * 1024 < source.stat().st_size < 1024 * 1024
    with pytest.raises(ValueError, match="invalid_profile"):
        export_backup(source, tmp_path / "new")
    assert not (tmp_path / "new").exists()


def test_invalid_preference_input_does_not_become_a_policy_only_backup(tmp_path):
    source = write(tmp_path / "personal", None)
    archive = tmp_path / "policy"
    with pytest.raises(ValueError, match="invalid_preferences"):
        export_backup(PROFILE, archive, preferences=source)
    assert not archive.exists()


def test_no_overwrite_including_empty_directories_and_symlinks(tmp_path):
    archive = tmp_path / "policy"
    export_backup(PROFILE, archive)
    original = archive.read_bytes()
    with pytest.raises(ValueError, match="^output_exists$"):
        export_backup(PROFILE, archive)
    directory = tmp_path / "existing"
    directory.mkdir()
    link = tmp_path / "symlink"
    link.symlink_to(directory, target_is_directory=True)
    for dest in (archive, directory, link):
        with pytest.raises(ValueError, match="^output_exists$"):
            restore_backup(archive, output=dest)
    assert archive.read_bytes() == original
    assert list(directory.iterdir()) == []
    assert link.is_symlink()


def test_linked_input_is_rejected(tmp_path):
    archive = tmp_path / "policy"
    export_backup(PROFILE, archive)
    link = tmp_path / "symlink"
    link.symlink_to(archive)
    with pytest.raises(ValueError, match="^invalid_backup_input$"):
        restore_backup(link)
    (tmp_path / "hardlink").hardlink_to(archive)
    with pytest.raises(ValueError, match="^invalid_backup_input$"):
        restore_backup(archive)


def test_write_failure_rolls_back_only_new_files(tmp_path, monkeypatch, preferences):
    archive = tmp_path / "policy"
    export_backup(PROFILE, archive, preferences=preferences)
    dest = tmp_path / "new"
    from agent_dispatch import private_files

    original = private_files.write_new

    def fail_last(path, data):
        if path.name == "preferences.json":
            raise OSError("fixture")
        original(path, data)

    monkeypatch.setattr(private_files, "write_new", fail_last)
    with pytest.raises(OSError):
        restore_backup(archive, output=dest)
    assert not dest.exists() and archive.exists()


def test_cli_backup_preview_pin_and_restore_never_touch_queue(tmp_path, preferences, capsys):
    from agent_dispatch.cli import main

    db = tmp_path / "unused.db"
    archive = tmp_path / "backup.json"
    target = tmp_path / "restored"

    def invoke(*args, code=0):
        assert main(["--db", str(db), *map(str, args)]) == code
        out, err = capsys.readouterr()
        assert PRIVATE not in out + err and str(tmp_path) not in out + err
        assert not db.exists()
        assert bool(out) == (code == 0) and bool(err) == (code != 0)
        return json.loads(out if code == 0 else err)

    saved = invoke("backup", PROFILE, "--preferences", preferences, "--output", archive)
    assert saved["saved"] and saved["includes_preferences"]
    preview = invoke(
        "restore", archive, "--profile", PROFILE, "--preferences", EXAMPLES / "preferences.json"
    )
    assert preview["preview"] and preview["changes"]["preferences"] == "changed"
    assert preview["sha256"] == saved["sha256"]
    assert not target.exists()
    restore = ("restore", archive, "--output", target, "--expected-sha256")
    assert invoke(*restore, "0" * 64, code=2)["error"] == "backup_pin_mismatch"
    assert not target.exists()
    assert invoke(*restore, preview["sha256"])["restored"]
    assert read_config(target / "profile.json") == read_config(PROFILE)
    assert read_config(target / "preferences.json") == read_config(preferences)
    assert invoke(*restore, preview["sha256"], code=2)["error"] == "output_exists"


def test_file_write_error_removes_incomplete_new_archive(tmp_path, monkeypatch):
    archive = tmp_path / "incomplete"

    original = os.fdopen

    def fail_open(fd, mode, **kwargs):
        if mode != "wb":
            return original(fd, mode, **kwargs)
        os.close(fd)
        raise OSError("fixture")

    monkeypatch.setattr(os, "fdopen", fail_open)
    with pytest.raises(OSError, match="fixture"):
        export_backup(PROFILE, archive)
    assert not archive.exists()


def _demo_project(root, model="sample", pool="demo", *extra):
    from agent_dispatch.cli import main

    assert (
        main(
            [
                "--project",
                str(root),
                "init",
                "--provider",
                "deepseek",
                "--model",
                model,
                "--model",
                "second",
                "--type",
                "review",
                "--type",
                "draft",
                "--type",
                "extract",
                "--pool",
                pool,
                "--key-env",
                "EXAMPLE_SECRET",
                *extra,
            ]
        )
        == 0
    )


def test_project_migration_keeps_revocations_pins_budget_and_rollback(tmp_path, capsys):
    from agent_dispatch.cli import main
    from agent_dispatch.project import load_project

    source, target, archive = tmp_path / "one", tmp_path / "two", tmp_path / "bundle.json"
    _demo_project(source)
    _demo_project(target)
    capsys.readouterr()

    def call(root, *args, code=0):
        assert main(["--project", str(root), *map(str, args)]) == code
        stdout, stderr = capsys.readouterr()
        assert str(tmp_path) not in stdout + stderr
        return json.loads(stderr if code else stdout)

    call(
        source,
        "init",
        "--add",
        "--adaptive",
        "--map",
        "review=demo:brief:deepseek-02",
        "--revoke",
        "draft",
    )
    call(target, "init", "--add", "--revoke", "extract")
    saved = call(source, "backup", "--project-policy", "--output", archive)
    assert saved["saved"]
    raw = archive.read_text()
    assert all(
        x not in raw
        for x in [
            "sample",
            "second",
            "api.deepseek",
            "EXAMPLE_SECRET",
            str(tmp_path),
            "generation",
            "max_attempts",
        ]
    )
    assert json.loads(raw)["types"]["draft"] is None
    db = target / "jobs.sqlite3"
    db.write_bytes(b"unchanged")
    before = (target / "agent.json").read_bytes()
    preview = call(target, "restore", archive, "--project-policy")
    assert preview["preview"] and preview["held_revocations"] == ["extract"]
    assert (target / "agent.json").read_bytes() == before
    args = [
        "restore",
        archive,
        "--project-policy",
        "--expected-sha256",
        saved["sha256"],
        "--apply-preview",
        preview["preview_sha256"],
    ]
    result = call(target, *args)
    project = load_project(target)
    assert result["restored"] and project.adaptive and set(project.grants) == {"review"}
    assert project.grants["review"]["route"] == "deepseek-02"
    assert call(target, *args, code=2)["error"] == "backup_preview_mismatch"
    rollback = target / project.generation / "previous-policy.json"
    recovery = call(target, "restore", rollback, "--project-policy")
    call(
        target,
        "restore",
        rollback,
        "--project-policy",
        "--apply-preview",
        recovery["preview_sha256"],
    )
    restored = load_project(target)
    assert not restored.adaptive and restored.grants == project.grants
    assert db.read_bytes() == b"unchanged"


@pytest.mark.parametrize("field", ["scope", "model_sha256", "pool", "endpoint", "priority", "pin"])
def test_recomputed_archive_cannot_change_binding_or_switch_locked_route(tmp_path, field):
    from agent_dispatch.backup import export_project, restore_project

    root, archive = tmp_path / "project", tmp_path / "bundle"
    _demo_project(root, "sample", "demo", "--map", "draft=demo:brief:deepseek-01")
    export_project(root, archive)
    data = read_config(archive)
    before = (root / "agent.json").read_bytes()
    if field == "pin":
        data["types"]["draft"]["route"] = "deepseek-02"
    else:
        data["routes"]["deepseek-01"][field] = True if field == "priority" else PRIVATE
    data["sha256"] = checksum(data)
    write(archive, data)
    with pytest.raises(
        ValueError, match="grant_conflict" if field == "pin" else "project_binding_mismatch"
    ):
        restore_project(root, archive)
    assert before == (root / "agent.json").read_bytes()


def test_project_restore_rechecks_local_registration_and_guards_pointer(tmp_path, monkeypatch):
    from agent_dispatch.backup import export_project, restore_project
    from agent_dispatch.project import load_project

    root, archive = tmp_path / "project", tmp_path / "bundle"
    _demo_project(root)
    export_project(root, archive)
    preview = restore_project(root, archive)["preview_sha256"]
    old = load_project(root)
    original = set(root.iterdir())
    with pytest.raises(ValueError, match="backup_pin_mismatch"):
        restore_project(root, archive, expected_sha256="a" * 64)
    (root / ".config-lock").mkdir()
    with pytest.raises(ValueError, match="project_busy"):
        restore_project(root, archive, apply_preview=preview)
    (root / ".config-lock").rmdir()

    def fail(src, dst):
        raise OSError("fixture")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError, match="fixture"):
        restore_project(root, archive, apply_preview=preview)
    assert set(root.iterdir()) == original and load_project(root) == old
    ref = old.registry.entries["deepseek-01"].path
    write(ref, {**read_config(ref), "model": "altered"})
    with pytest.raises(ValueError, match="registration_changed"):
        restore_project(root, archive, apply_preview=preview)


def test_restore_changes_priority_only_after_preview_while_pool_budget_persists(tmp_path):
    from agent_dispatch.backup import export_project, restore_project
    from agent_dispatch.execution import Execution
    from agent_dispatch.project import load_project
    from agent_dispatch.queue import Job, Pool, Queue

    root, archive = tmp_path / "project", tmp_path / "bundle"
    _demo_project(root)
    export_project(root, archive)
    db = Queue(root / "jobs.sqlite3")
    task = db.submit(Job("sample", "brief", "extract", "deepseek-01", "api", "demo", "a" * 64))
    db.finish(db.claim(task, Pool(1, 5), timeout=5), Execution(artifact="ok"), 100)
    before = db.pools()
    first = restore_project(root, archive)
    data = read_config(archive)
    data["routes"]["deepseek-01"]["priority"] = 42
    data["sha256"] = checksum(data)
    write(archive, data)
    with pytest.raises(ValueError, match="backup_preview_mismatch"):
        restore_project(root, archive, apply_preview=first["preview_sha256"])
    second = restore_project(root, archive)
    assert second["changes"]["priorities"] == {"deepseek-01": [1, 42]}
    restore_project(root, archive, apply_preview=second["preview_sha256"])
    assert load_project(root).registry.routes["deepseek-01"]["priority"] == 42
    assert Queue(root / "jobs.sqlite3").pools() == before
