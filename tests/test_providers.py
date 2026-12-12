"""Use synthetic keys and local fixtures for all preset, discovery and transport tests."""

import http.client
import io
import json
import os
import sys
from dataclasses import asdict
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from agent_dispatch.cli import main
from agent_dispatch.discovery import discover_provider
from agent_dispatch.http_api import run_api
from agent_dispatch.onboarding import initialize
from agent_dispatch.providers import PROVIDERS, discovery_mode
from agent_dispatch.queue import digest
from agent_dispatch.registry import load_registry
from agent_dispatch.worker import read_binding

KEY = "EXAMPLE_ONLY_TOKEN"
SECRET = "synthetic-secret-for-test"


@pytest.fixture(autouse=True)
def fake(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv(KEY, SECRET)
    stub = MagicMock()
    response = stub.return_value.getresponse.return_value
    response.__enter__.return_value = response
    response.status, response.length, response.headers = 200, None, Message()
    response.read.return_value = b'{"data":[{"id":"sample"}]}'
    monkeypatch.setattr(http.client, "HTTPSConnection", stub)
    monkeypatch.setattr(http.client, "HTTPConnection", MagicMock(side_effect=AssertionError))
    return SimpleNamespace(conn=stub, request=stub.return_value.request, output=response)


def cli(capsys, *args, code=0):
    assert main(["--db", "q.db", *args]) == code
    out, err = capsys.readouterr()
    assert SECRET not in (out + err)
    return json.loads(err if code == 2 else out)


@pytest.mark.parametrize("name", PROVIDERS)
def test_every_preset_compiles_and_registers_offline(name, fake, tmp_path, capsys):
    entry = PROVIDERS[name]
    flags = ["--workspace-id", "llm-test"] if entry.discovery == "dashscope" else []
    detail = cli(capsys, "providers", name)["providers"][0]
    assert detail["id"] == name and detail["docs"].startswith("https://")
    assert detail["discovery"] == entry.discovery
    args = [
        "init-provider",
        name,
        "--pool",
        "test",
        "--key-env",
        KEY,
        "--model",
        "fictional",
        "--capability",
        "summarize",
        "--model",
        "example/second:tag",
        *flags,
    ]
    assert not cli(capsys, *args)["saved"]
    assert not list(tmp_path.iterdir())
    result = cli(capsys, *args, "--output", "demo")
    assert result["saved"] and not result["live_probe"]
    directory = Path("demo")
    assert len(result["files"]) == 4
    for filename in result["files"]:
        file = directory / filename
        assert SECRET not in file.read_text(encoding="utf-8")
        if os.name == "posix":
            assert file.stat().st_mode & 0o077 == 0
    assert cli(capsys, *args, "--output", "demo", code=2)["error"] == "output_exists"
    assert not Path("q.db").exists()
    registry = load_registry(directory / "resources.local.json")
    binding = registry.resolve(name + "-01")
    assert binding.limit_field == entry.limit_field and binding.model == "fictional"
    assert binding.key_env == KEY and discovery_mode(binding.endpoint) == entry.discovery
    routes = cli(
        capsys,
        "recommend",
        "demo/resources.local.json",
        "--pool",
        "test",
        "--capability",
        "summarize",
    )
    assert routes["selected"] == name + "-01" and len(routes["candidates"]) == 2
    assert not fake.conn.called


def test_registry_to_real_transport_stub_limit_and_exact_approval(fake, capsys, monkeypatch):
    result = cli(
        capsys,
        "init-provider",
        "openai",
        "--key-env",
        KEY,
        "--pool",
        "test",
        "--capability",
        "read",
        "--route-prefix",
        "manual",
        "--model",
        "example",
        "--max-tokens",
        "500",
        "--max-attempts",
        "3",
        "--output",
        "sample",
    )
    assert result["routes"][0]["route"] == "manual-01"
    reg = "sample/resources.local.json"
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(b"task")))
    submit = cli(
        capsys,
        "submit",
        "--registry",
        reg,
        "--pool",
        "test",
        "--capability",
        "read",
        "--stdin",
        "--key",
        "trial",
        "--expect-sha256",
        digest("ok"),
    )
    assert not fake.conn.called
    fake.output.read.return_value = json.dumps(
        {"model": "example", "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]}
    ).encode()
    assert cli(capsys, "run", submit["task_id"], "--registry", reg)["state"] == "accepted"
    method, path, body, headers = fake.request.call_args.args
    assert method == "POST" and path == "/v1/chat/completions"
    assert json.loads(body) == {
        "model": "example",
        "stream": False,
        "max_completion_tokens": 500,
        "messages": [{"role": "user", "content": "task"}],
    }
    assert headers["Authorization"] == f"Bearer {SECRET}"
    assert SECRET.encode() not in Path("q.db").read_bytes()


def test_preserve_v1_default_and_pin_new_limit_field(fake):
    example = Path(__file__).resolve().parents[1] / "examples/api.binding.json"
    binding = read_binding(example)
    old = asdict(binding)
    for key in ("limit_field", "context_profile", "session", "preferences"):
        del old[key]
    assert binding.fingerprint == digest(json.dumps(old, sort_keys=True))
    base = json.loads(example.read_bytes())
    for field in ("max_tokens", "max_completion_tokens"):
        Path("test").write_text(json.dumps({**base, "limit_field": field}))
        assert (read_binding(Path("test")).fingerprint == binding.fingerprint) == (
            field == "max_tokens"
        )
    Path("test").write_text(json.dumps({**base, "limit_field": "messages"}))
    with pytest.raises(ValueError, match="invalid_limit_field"):
        read_binding(Path("test"))
    assert (
        run_api(
            binding.endpoint,
            "demo",
            KEY,
            "brief",
            timeout=5,
            max_tokens=5,
            limit_field="messages",
            cancelled=lambda: False,
        ).error
        == "invalid_config"
    )
    assert not fake.conn.called


@pytest.mark.parametrize(
    "change",
    [
        {"name": "not-known"},
        {"workspace_id": "unexpected"},
        {"pool": ""},
        {"route_prefix": "../unsafe"},
        {"max_tokens": 0},
        {"key_env": "PATH"},
        {"key_env": ""},
        {"models": []},
        {"models": ["a", "a"]},
        {"models": [str(i) for i in range(33)]},
        {"models": ["https://other.invalid"]},
        {"models": ["untrusted text"]},
        {"capabilities": []},
        {"capabilities": ["read", "read"]},
        {"limit_field": "messages"},
    ],
)
def test_invalid_group_creates_nothing(change, fake, tmp_path):
    args = dict(name="deepseek", pool="fixture", models=["manual"], capabilities=["read"])
    with pytest.raises(ValueError):
        initialize(**{**args, **change}, output=Path("new"))
    assert not fake.conn.called and not list(tmp_path.iterdir())


@pytest.mark.parametrize(
    "label", [None, "A", "x/y", "a.example", "x:y", "../", "a@b", "a-", "x" * 64]
)
def test_dashscope_workspace_must_be_one_label(label, fake):
    with pytest.raises(ValueError, match="invalid_workspace_id"):
        discover_provider("dashscope-singapore", KEY, label)
    assert not fake.conn.called


def page(n, total, names):
    return json.dumps(
        {
            "success": True,
            "output": {
                "page_no": n,
                "page_size": 100,
                "total": total,
                "models": [{"model": name, "extra": SECRET} for name in names],
            },
            "next": "https://other.invalid/next",
        }
    ).encode()


def test_paginated_discovery_never_follows_returned_link(fake, capsys):
    fake.output.read.side_effect = [
        page(1, 101, [f"sample-{n}" for n in range(100)]),
        page(2, 101, ["last"]),
    ]
    result = cli(
        capsys,
        "discover",
        "--provider",
        "dashscope-singapore",
        "--workspace-id",
        "llm-fixture",
        "--key-env",
        KEY,
    )
    assert len(result["models"]) == 101 and not Path("q.db").exists()
    for n, (req, conn) in enumerate(
        zip(fake.request.call_args_list, fake.conn.call_args_list, strict=True), 1
    ):
        assert req.args == (
            "GET",
            f"/api/v1/models?page_no={n}&page_size=100",
            None,
            {"Authorization": f"Bearer {SECRET}"},
        )
        assert conn.args[0] == "llm-fixture.ap-southeast-1.maas.aliyuncs.com"
        assert 0 < conn.kwargs["timeout"] <= 10


@pytest.mark.parametrize(
    "broken",
    [
        b"{}",
        b"{",
        page(1, 101, ["missing"]),
        page(2, 102, ["changed", "total"]),
        page(2, 101, ["0"]),
        page(2, 101, [SECRET]),
        page(2, 101, []),
    ],
)
def test_pagination_discards_partial_results(broken, fake):
    fake.output.read.side_effect = [page(1, 101, [str(n) for n in range(100)]), broken]
    result = discover_provider("dashscope-beijing", KEY, "llm-test")
    assert result["models"] == [] and result["error"] in ("invalid_response", "incomplete_catalog")
    assert SECRET not in repr(result)


def test_manual_models_and_special_inventory_are_separate(fake, capsys):
    result = cli(capsys, "discover", "--provider", "zhipu", "--key-env", KEY, code=1)
    assert result["error"] == "manual_model_required" and not fake.conn.called
    assert (
        cli(capsys, "discover", "--binding", "absent", "--key-env", KEY, code=2)["error"]
        == "conflicting_discovery_source"
    )
    assert cli(capsys, "discover", "--provider", "siliconflow-cn", "--key-env", KEY)["models"] == [
        "sample"
    ]
    assert fake.request.call_args.args[1] == "/v1/models?sub_type=chat"
    assert not Path("q.db").exists()


def test_public_queries_are_credential_free_and_do_not_send_model_names(fake, capsys, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", SECRET)
    assert cli(capsys, "discover", "--provider", "openrouter")["models"] == ["sample"]
    fake.output.read.return_value = json.dumps(
        {"openai": {"models": {"private-id": {"cost": {"input": 1.5}, "env": SECRET}}}}
    ).encode()
    result = cli(capsys, "model-info", "openai", "--model", "private-id", "--fetch")
    assert result["reference_only"] and result["fetched"]
    assert result["models"][0]["cost_usd_per_million_tokens"]["input"] == "1.5"
    assert [r.args[1] for r in fake.request.call_args_list] == ["/api/v1/models", "/api.json"]
    for request in fake.request.call_args_list:
        assert request.args[0] == "GET" and request.args[2] is None
        assert "Authorization" not in request.args[3] and "private-id" not in repr(request)
    assert not Path("q.db").exists()


def test_confirmation_before_fetch_and_local_snapshot_only(fake, capsys):
    assert cli(capsys, "model-info", "ollama", "--fetch", code=2)["error"] == "no_metadata_mapping"
    Path("file").write_text('{"moonshotai-cn":{"models":{"example":{}}}}')
    info = cli(
        capsys, "model-info", "moonshot-cn", "--catalog", "file", "--model", "unknown", code=1
    )
    assert info["missing"] == ["unknown"] and info["provider"] == "moonshotai-cn"
    assert not fake.conn.called
    fake.output.status = 302
    assert cli(capsys, "model-info", "deepseek", "--fetch", code=2)["error"] == "redirect"
    assert fake.request.call_count == 1


def test_subscription_cli_uses_separate_operator_key(fake, monkeypatch, capsys):
    monkeypatch.setenv("MINIMAX_API_KEY", SECRET)
    monkeypatch.delenv("MINIMAX_PLAN_KEY", raising=False)
    assert cli(capsys, "plan-usage", "minimax-cn", code=1)["error"] == "missing_credential"
    assert not fake.conn.called
    fake.output.read.return_value = json.dumps(
        {
            "base_resp": {"status_code": 0},
            "model_remains": [{"model_name": "general", "current_weekly_status": 2}],
        }
    ).encode()
    usage = cli(capsys, "plan-usage", "minimax-cn", "--key-env", KEY)
    assert usage["windows"]["weekly"]["status"] == "exhausted"
    assert not Path("q.db").exists()


def test_alias_is_literal_not_resolved_to_files_or_other_models(capsys, fake):
    name = "~fixture/available-latest"
    Path("data").write_text(json.dumps({"openrouter": {"models": {name: {}, "fixture/other": {}}}}))
    info = cli(capsys, "model-info", "openrouter", "--catalog", "data", "--model", name)
    assert info["model_ids"] == [name]
    result = initialize("openrouter", models=[name], pool="test", capabilities=["read"])
    assert result["routes"][0]["model"] == name and not fake.conn.called
    for model in ("~/bad", "a/../b", "../bad", "http://bad.invalid", "a//b"):
        with pytest.raises(ValueError, match="invalid_model_id"):
            initialize("openrouter", models=[model], pool="test", capabilities=["read"])


def test_registered_provider_directory_preserves_manual_configuration(fake, capsys):
    initialize(
        "openrouter",
        models=["manual-id"],
        pool="test",
        capabilities=["read"],
        key_env=KEY,
        output=Path("test"),
    )
    args = ("discover", "--binding", "test/model-01.binding.json")
    result = cli(capsys, *args)
    assert result["discovery"] == "public"
    assert result["configured_model"] == "manual-id" and result["models"] == ["sample"]
    assert "Authorization" not in fake.request.call_args.args[3]
    fake.output.status = 429
    failed = cli(capsys, *args, code=1)
    assert failed["error"] == "rate_limited" and not failed["models"]
    assert not Path("q.db").exists()


def test_dashscope_page_timeout_has_a_shared_deadline(monkeypatch, fake):
    import agent_dispatch.discovery as module

    fake.output.read.return_value = page(1, 101, [str(n) for n in range(100)])
    ticks = iter([1.0, 1.01, 11.01])
    monkeypatch.setattr(module, "monotonic", lambda: next(ticks))
    result = discover_provider("dashscope-beijing", KEY, "llm-example")
    assert result["error"] == "timeout" and not result["models"]
    assert fake.request.call_count == 1


def test_catalog_integrity_path_validation_and_empty_page(fake):
    fake.output.read.return_value = page(1, 0, [])
    assert discover_provider("dashscope-beijing", KEY, "llm-example")["error"] is None
    fake.output.status = 401
    assert discover_provider("dashscope-beijing", KEY, "llm-example")["error"] == "auth_error"
    assert (
        discovery_mode(
            "https://llm-x.cn-beijing.maas.aliyuncs.com.other.invalid/compatible-mode/v1/chat/completions"
        )
        == "openai"
    )
