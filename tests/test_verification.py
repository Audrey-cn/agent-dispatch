"""User-initiated local checks never initialize a project or grant access."""

import asyncio
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from agent_dispatch import access
from agent_dispatch.cli import main
from agent_dispatch.private_files import encode_json, write_new

CODE = "abcdef0123456789abcdef01"
TTL = 300_000


@pytest.fixture(autouse=True)
def isolate(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)


def challenge(*, age=0, code=CODE):
    root = access.directory()
    root.mkdir(exist_ok=True, mode=0o700)
    policy = access.status()
    stamp = ""
    if policy["configured"]:
        info = (root / "dispatch-access.json").stat()
        stamp = f"{info.st_mtime_ns}:{info.st_ino}"
    source = [str(root.resolve()), stamp, policy["enabled"], policy["api"], policy["agents"]]
    data = dict(
        code=code,
        createdAt=time.time_ns() // 1_000_000 - age,
        scope=hashlib.sha256(encode_json(source)).hexdigest(),
    )
    if os.name == "nt":
        from agent_dispatch.verification import _windows_scope

        mtime = info.st_mtime_ns if policy["configured"] else None
        data["scope"] = _windows_scope(str(root), mtime, policy) + ":" + "a" * 64
    write_new(root / "dispatch-verification.json", data)
    return data


def response():
    digest = hashlib.sha256(CODE.encode()).hexdigest()
    return access.directory() / f"dispatch-verified-{digest}.json"


def test_check_without_project_even_when_paused(capsys, tmp_path):
    root = access.directory()
    root.mkdir(mode=0o700)
    write_new(root / "dispatch-access.json", dict(version=1, enabled=False, api=True, agents=False))
    issued = challenge()
    assert main(["verify", CODE]) == 0
    out = capsys.readouterr().out
    result = json.loads(out)
    assert result == dict(
        verified=True,
        source="cli",
        agent="",
        version="0.10.0rc10",
        verifiedAt=result["verifiedAt"],
        access=access.status(),
    )
    assert issued["createdAt"] <= result["verifiedAt"] <= time.time_ns() // 1_000_000
    assert not Path(".agent-dispatch").exists()
    assert not result["access"]["enabled"]
    receipt = response().read_text()
    assert CODE not in out + receipt and str(tmp_path) not in out + receipt
    assert json.loads(receipt)["source"] == "cli"
    if os.name != "nt":
        assert response().stat().st_mode & 0o777 == 0o600
    assert main(["verify", CODE, "--agent", "claude"]) == 2
    assert response().read_text() == receipt


def test_invalid_input_mismatch_and_wrong_directory_never_write(tmp_path, monkeypatch, capsys):
    root = access.directory()
    assert main(["verify", CODE]) == 2 and not root.exists()
    challenge()
    for args in ([CODE + "X"], ["f" * 24], [CODE, "--agent", "private name"]):
        assert main(["verify", *args]) == 2
    assert "private name" not in capsys.readouterr().err
    other = tmp_path / "other"
    other.mkdir(mode=0o700)
    write_new(
        other / "dispatch-verification.json",
        json.loads((root / "dispatch-verification.json").read_text()),
    )
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(other))
    assert main(["verify", CODE]) == 2
    assert not response().exists()
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(root))
    assert main(["verify", CODE, "--agent", "codex"]) == 0
    assert json.loads(capsys.readouterr().out)["agent"] == "codex"


@pytest.mark.parametrize("age", [TTL, -60_000])
def test_expired_or_future_challenge(age):
    challenge(age=age)
    assert main(["verify", CODE]) == 2
    assert not response().exists()


def test_policy_change_blocks_completion():
    challenge()
    write_new(
        access.directory() / "dispatch-access.json",
        dict(version=1, enabled=True, api=True, agents=True),
    )
    assert main(["verify", CODE]) == 2
    assert not response().exists()


@pytest.mark.parametrize(
    "malformed", [b"", b"null", b" " * 4097, b"\xff", b'{"code":"oops","code":3}']
)
def test_bad_challenge_fails_closed(malformed):
    challenge()
    (access.directory() / "dispatch-verification.json").write_bytes(malformed)
    assert main(["verify", CODE]) == 2
    assert not response().exists()


@pytest.mark.skipif(os.name == "nt", reason="symlinks need special privileges")
@pytest.mark.parametrize("kind", ["root", "challenge", "response", "permissions"])
def test_unsafe_handshake_files(tmp_path, kind):
    challenge()
    root = access.directory()
    pending = root / "dispatch-verification.json"
    outside = tmp_path / "outside"
    if kind == "root":
        root.rename(outside)
        root.symlink_to(outside)
    elif kind == "challenge":
        pending.rename(outside)
        pending.symlink_to(outside)
    elif kind == "response":
        response().symlink_to(outside)
    else:
        pending.chmod(0o644)
    assert main(["verify", CODE]) == 2
    assert not response().exists()


def test_concurrent_returns_are_exclusive():
    from agent_dispatch.verification import dispatch_verify

    challenge()

    def attempt(_):
        try:
            return dispatch_verify(CODE)["verified"]
        except ValueError:
            return False

    with ThreadPoolExecutor(max_workers=8) as workers:
        assert sum(workers.map(attempt, range(16))) == 1


@pytest.mark.parametrize("mode", ["serve", "mcp"])
def test_real_stdio_check(mode):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    if mode == "serve":
        assert main(["init"]) == 0
    params = mcp.StdioServerParameters(command=sys.executable, args=["-m", "agent_dispatch", mode])

    async def scenario():
        async with (
            asyncio.timeout(30),
            stdio_client(params, errlog=sys.stderr) as streams,
            mcp.ClientSession(*streams) as client,
        ):
            await client.initialize()
            challenge()
            args = dict(code=CODE, agent="claude")
            invalid = await client.call_tool("dispatch_verify", {**args, "agent": "private"})
            assert invalid.isError and not response().exists()
            result = (await client.call_tool("dispatch_verify", args)).structuredContent
            assert result["verified"] and result["source"] == "mcp"
            assert result["agent"] == "claude"
            assert json.loads(response().read_text())["source"] == "mcp"
            assert (await client.call_tool("dispatch_verify", args)).isError

    asyncio.run(scenario())


def test_cancellation_during_publication_leaves_no_accepted_receipt(monkeypatch):
    from agent_dispatch import verification

    challenge()
    pending = access.directory() / "dispatch-verification.json"

    def cancel_after_staging(path, data):
        write_new(path, data)
        pending.unlink()

    monkeypatch.setattr(verification, "write_new", cancel_after_staging)
    assert main(["verify", CODE]) == 2
    assert not list(access.directory().iterdir())


def test_windows_scope_matches_mirage_without_file_ids():
    from agent_dispatch.verification import _windows_scope

    policy = dict(enabled=False, api=True, agents=False)
    assert (
        _windows_scope("C:/Users/Ada/../测试/.AGY-MIRAGE/", 1_800_000_000_123_456_700, policy)
        == "ad48286e07349f882a5eb785915ec02cd0615cb6fc7dc39e92ec13ffedc95527"
    )


@pytest.mark.skipif(os.name != "posix", reason="POSIX directory permissions")
def test_data_directory_must_be_private(tmp_path, monkeypatch, capsys):
    root = tmp_path / "exposed"
    root.mkdir(mode=0o700)
    root.chmod(0o755)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(root))
    challenge()
    assert main(["verify", CODE]) == 2
    assert not response().exists()
