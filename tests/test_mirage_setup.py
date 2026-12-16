import io
import os
import sys
from pathlib import Path

import pytest

from agent_dispatch.mirage_setup import initialize_here
from agent_dispatch.project import load_project


class Terminal(io.StringIO):
    def isatty(self):
        return True


def terminal_output(monkeypatch):
    monkeypatch.setattr(sys, "stdout", Terminal())
    monkeypatch.setattr(sys, "stderr", Terminal())


@pytest.fixture
def personal(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EXAMPLE_KEY", "fictional-secret")
    monkeypatch.setattr("shutil.which", lambda _: None)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(tmp_path / "private"))
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr("agent_dispatch.discovery._request", lambda *a, **k: pytest.fail("network"))
    monkeypatch.setattr("agent_dispatch.research._interactive", lambda: False)
    previous = os.umask(0o077)
    try:
        yield tmp_path / "private" / "dispatch-project"
    finally:
        os.umask(previous)


def test_interactive_personal_project_preserves_grants(personal, monkeypatch):
    terminal_output(monkeypatch)
    monkeypatch.setattr(
        sys, "stdin", Terminal("deepseek\nEXAMPLE_KEY\nn\nfictional\ndemo\nextract\n6\ny\n")
    )
    initialize_here()
    before = load_project(personal)
    assert "extract" in before.grants
    monkeypatch.setattr(sys, "stdin", Terminal("\ny\n"))
    initialize_here()
    assert before == load_project(personal)
    assert not Path(".agent-dispatch").exists()
    assert "个人项目" in sys.stdout.getvalue()


def test_no_implicit_creation_from_pipes(personal, monkeypatch):
    terminal_output(monkeypatch)
    monkeypatch.setattr(sys, "stdin", io.StringIO("\n"))
    with pytest.raises(SystemExit, match="interactive"):
        initialize_here()
    assert not personal.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX permissions")
def test_no_retargeting_via_symlink(personal, monkeypatch):
    terminal_output(monkeypatch)
    monkeypatch.setattr(sys, "stdin", Terminal("\ny\n"))
    personal.parent.mkdir()
    personal.symlink_to(personal.parent)
    with pytest.raises(SystemExit, match="invalid_project"):
        initialize_here()
    assert not (personal.parent / "agent.json").exists()


def _request(**changes):
    return {
        "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
        "model": "fixture-01",
        "token": "mdp_" + "d" * 64,
        "routeKey": "a" * 64,
        "capabilities": ["extract", "review"],
        "limit": 1000,
        **changes,
    }


@pytest.mark.parametrize(
    "change",
    [
        dict(endpoint="http://localhost:18765/v1/chat/completions"),
        dict(endpoint="https://example.invalid/v1/chat/completions"),
        dict(endpoint="http://127.0.0.1:65536/v1/chat/completions"),
        dict(endpoint="http://127.0.0.1:18765/v1/chat/completions?proxy=true"),
        dict(endpoint="http://127.0.0.1:18765/v1/messages"),
        dict(token="mdp_" + "z" * 64),
        dict(model="broken name"),
        dict(routeKey="A" * 64),
        dict(limit=True),
        dict(limit=0),
        dict(limit=1001),
        dict(limit=1.0),
        dict(capabilities=[]),
        dict(capabilities=["review", "review"]),
        dict(capabilities=["vision"]),
        dict(capabilities=[[]]),
        dict(command="other"),
    ],
)
def test_personal_invalid_inputs_never_create_files(personal, change):
    from agent_dispatch.mirage_setup import create_personal

    with pytest.raises(ValueError, match="invalid_personal_request"):
        create_personal(_request(**change))
    assert not personal.parent.exists()


def test_personal_legacy_wizard_not_replaced(personal, monkeypatch):
    from agent_dispatch.mirage_setup import authorize_personal, bound_project, create_personal

    terminal_output(monkeypatch)
    monkeypatch.setattr(
        sys, "stdin", Terminal("deepseek\nEXAMPLE_KEY\nn\nfictional\ndemo\nextract\n6\ny\n")
    )
    initialize_here()
    project, _, pin = bound_project(str(personal), None)
    before = {p: p.read_bytes() for p in personal.rglob("*.json")}
    with pytest.raises(ValueError, match="personal_project_conflict"):
        create_personal(_request())
    assert {p: p.read_bytes() for p in personal.rglob("*.json")} == before
    authorize_personal(project, pin)
    assert "MIRAGE_DISPATCH_PERSONAL_TOKEN" not in os.environ
    assert project.registry.resolve("deepseek-01").key_env == "EXAMPLE_KEY"
    assert not (personal.parent / "dispatch-personal-key.json").exists()


def test_personal_rollback_after_private_write_failure(personal, monkeypatch):
    from agent_dispatch import mirage_setup

    def failed_write(*args):
        raise OSError("fixture_failure")

    with monkeypatch.context() as patch:
        patch.setattr(mirage_setup, "write_new", failed_write)
        with pytest.raises(OSError, match="fixture_failure"):
            mirage_setup.create_personal(_request())
    assert not list(personal.parent.iterdir())
    assert mirage_setup.create_personal(_request())
    assert not mirage_setup.create_personal(_request(capabilities=["review", "extract"]))
    assert not (personal / "jobs.sqlite3").exists()
    terminal_output(monkeypatch)
    monkeypatch.setattr(sys, "stdin", Terminal("\ny\n"))
    with pytest.raises(SystemExit, match="personal_project_conflict"):
        initialize_here()


@pytest.mark.skipif(os.name == "nt", reason="POSIX symlink creation")
def test_personal_no_symlink_or_orphan_repair(personal):
    from agent_dispatch.mirage_setup import create_personal

    target = personal.parent.parent / "target"
    target.mkdir()
    personal.parent.symlink_to(target)
    with pytest.raises(ValueError, match="personal_project_invalid"):
        create_personal(_request())
    personal.parent.unlink()
    personal.parent.mkdir(mode=0o700)
    personal.symlink_to(target)
    with pytest.raises(ValueError, match="personal_project_invalid"):
        create_personal(_request())
    assert not list(target.iterdir())
    personal.unlink()
    secret = personal.parent / "dispatch-personal-key.json"
    secret.write_bytes(b"existing")
    with pytest.raises(ValueError, match="personal_project_conflict"):
        create_personal(_request())
    assert not personal.exists() and secret.read_bytes() == b"existing"


@pytest.mark.parametrize("mismatch", ["endpoint", "key_env", "additional_route"])
def test_personal_key_never_injected_into_custom_project_even_with_matching_pin(
    personal, mismatch, monkeypatch
):
    from agent_dispatch import mirage_setup
    from agent_dispatch.private_files import write_new
    from agent_dispatch.project import initialize_project

    request = _request()
    env = "MIRAGE_DISPATCH_PERSONAL_TOKEN"
    monkeypatch.delenv(env, raising=False)
    endpoint = (
        "https://example.invalid/v1/chat/completions"
        if mismatch == "endpoint"
        else request["endpoint"]
    )
    args = mirage_setup._init_options()
    args.project = personal
    args.endpoint = endpoint
    args.model = [request["model"]]
    if mismatch == "additional_route":
        args.model.append("unexpected")
    args.key_env = "CUSTOM_KEY" if mismatch == "key_env" else env
    args.types = ["review"]
    args.pool = args.prefix = "mirage-personal"
    args.max_tokens = 1024
    initialize_project(args)
    project, _, pin = mirage_setup.bound_project(str(personal), None)
    write_new(
        personal.parent / "dispatch-personal-key.json",
        dict(
            pin=pin,
            endpoint=endpoint,
            model=request["model"],
            routeKey=request["routeKey"],
            token=request["token"],
        ),
    )
    with pytest.raises(ValueError, match="personal_project_invalid"):
        mirage_setup.authorize_personal(project, pin)
    assert env not in os.environ


def test_dispatch_pool_sync_contract_matches_shared_schema():
    import json

    from agent_dispatch import dispatch_contract
    from agent_dispatch.mirage_setup import _validate_sync_pool

    root = Path(__file__).resolve().parents[1]
    schema = json.loads(
        (root / "schemas" / "dispatch-pool-sync-v1.schema.json").read_text(encoding="utf-8")
    )
    limits = json.loads((root / "schemas" / "dispatch-limits.json").read_text(encoding="utf-8"))
    mirror = json.loads(
        (
            root / "mirage" / "packages" / "core" / "src" / "config" / "dispatch-limits.json"
        ).read_text(encoding="utf-8")
    )
    assert limits == mirror
    assert limits["poolSync"]["maxParallel"] == dispatch_contract.POOL_SYNC_MAX_PARALLEL
    assert limits["poolSync"]["maxTokens"] == dispatch_contract.POOL_SYNC_MAX_TOKENS
    assert (
        limits["poolSync"]["workerRouteTimeoutSeconds"]
        == dispatch_contract.POOL_SYNC_WORKER_TIMEOUT_SECONDS
    )
    assert (
        limits["gateway"]["poolCompletionTimeoutMs"]
        == dispatch_contract.GATEWAY_POOL_COMPLETION_TIMEOUT_MS
    )
    assert set(schema["required"]) == {"endpoint", "capabilities", "limit", "adaptive", "routes"}
    assert set(schema["properties"]["capabilities"]["items"]["enum"]) == set(
        dispatch_contract.POOL_CAPABILITIES
    )
    golden = {
        "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
        "capabilities": ["extract", "review", "summarize"],
        "limit": 150,
        "adaptive": True,
        "routes": [
            {
                "kind": "api",
                "upstreamId": "provider-a",
                "provider": "Provider A",
                "model": "demo/model-fast",
                "token": "mdp_" + "a" * 64,
                "routeKey": "1" * 64,
            }
        ],
    }
    cleaned = _validate_sync_pool(golden)
    assert cleaned == {**golden, "capabilities": ["extract", "review", "summarize"]}
