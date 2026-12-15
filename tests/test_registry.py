"""Real queue and CLI management commands with only disposable files and programs."""

import asyncio
import json
import os
import sys
from dataclasses import replace
from pathlib import Path

import pytest

from agent_dispatch.bridge import DispatchTools
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Queue, digest
from agent_dispatch.registry import load_registry, register
from agent_dispatch.selection import Selection
from agent_dispatch.worker import read_config

EX = Path(__file__).resolve().parents[1] / "examples"
pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX synthetic CLI")


@pytest.fixture
def lab(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("API_SAMPLE_TOKEN", raising=False)
    monkeypatch.setenv("CLI_SAMPLE_TOKEN", "mock-credential")
    cli = tmp_path / "agent"
    cli.write_text(
        f"#!{sys.executable}\n"
        + """
import sys
from pathlib import Path
assert '--bare' in sys.argv
assert sys.stdin.read()=='synthetic private task'
print('done')
"""
    )
    cli.chmod(0o700)
    policy = read_config(EX / "profile.json")
    api = read_config(EX / "api.binding.json")
    api["key_env"] = "API_SAMPLE_TOKEN"
    cli_config = read_config(EX / "session.binding.json")
    cli_config.pop("preferences")
    cli_config["session"]["key_env"] = "CLI_SAMPLE_TOKEN"
    cli_config.update(argv=[str(cli)], context={"mode": "empty"})
    for item in (api, cli_config):
        item["max_attempts"] = 50
    other = {**api, "route": "other", "pool": "unapproved", "key_env": "CLI_SAMPLE_TOKEN"}
    custom = {
        **read_config(EX / "cli.binding.json"),
        "route": "custom",
        "max_attempts": 50,
        "argv": [sys.executable, "-c", "print('unwanted')"],
    }
    policy["routes"][2]["priority"] = 10
    policy["routes"] += [
        {**policy["routes"][1], "id": "other", "pool": "unapproved", "priority": 0},
        {**policy["routes"][2], "id": "custom", "priority": 0},
        {**policy["routes"][1], "id": "absent", "priority": 0},
        {**policy["routes"][1], "id": "inactive", "enabled": False},
    ]
    for name, body in [
        ("profile", policy),
        ("api", api),
        ("cli", cli_config),
        ("other", other),
        ("custom", custom),
    ]:
        Path(name).write_text(json.dumps(body))
    Path("brief").write_text("synthetic private task")
    return tmp_path


def cli(capsys, *args, code=0):
    assert main(["--db", "jobs.db", *args]) == code
    out, err = capsys.readouterr()
    assert "mock-credential" not in out + err and "synthetic private task" not in out + err
    return json.loads(err if code == 2 else out)


def build():
    register(Path("profile"), [Path(p) for p in ("api", "cli", "other", "custom")], Path("reg"))
    return Selection(load_registry(Path("reg")), "demo-pool", "summarize")


def test_cli_register_recommend_submit_pin_review(lab, monkeypatch, capsys):
    result = cli(
        capsys,
        "register",
        "profile",
        "--binding",
        "api",
        "--binding",
        "cli",
        "--binding",
        "custom",
        "--binding",
        "other",
        "--output",
        "reg",
    )
    assert result["saved"] and not Path("jobs.db").exists()
    assert Path("reg").stat().st_mode & 0o077 == 0
    encoded = Path("reg").read_text()
    for secret in ("mock-credential", "example.invalid", "CLI_SAMPLE_TOKEN", "unwanted", str(lab)):
        assert secret not in encoded
    resources = cli(capsys, "resources", "reg")
    assert not resources["live_probe"] and "example.invalid" not in repr(resources)
    flags = ("--pool", "demo-pool", "--capability", "summarize")
    rec = cli(capsys, "recommend", "reg", *flags)
    assert rec["selected"] == "mock-cli"
    assert {r["id"]: r["reason"] for r in rec["excluded"]} == {
        "local-count": "other_pool",
        "other": "other_pool",
        "mock-api": "missing_credential",
        "custom": "scope_mismatch",
        "inactive": "disabled",
        "absent": "unregistered",
    }
    assert not cli(capsys, "pools")["pools"]
    pinned = cli(capsys, "recommend", "reg", *flags, "--route", "mock-api", code=1)
    assert pinned["selected"] is None
    args = (
        "submit",
        "--registry",
        "reg",
        "--workspace",
        ".",
        "--brief",
        "brief",
        "--key",
        "one",
        *flags,
    )
    task = cli(capsys, *args)["task_id"]
    monkeypatch.setenv("API_SAMPLE_TOKEN", "mock-credential")
    assert cli(capsys, "recommend", "reg", *flags)["selected"] == "mock-api"
    assert cli(capsys, *args)["task_id"] == task
    record = cli(capsys, "run", task, "--registry", "reg", code=1)
    assert record["state"] == "review" and record["route"] == "mock-cli"
    assert record["artifact_sha256"] == digest("done\n")
    cli(capsys, "review", task, "--accept", record["artifact_sha256"])
    stats = cli(capsys, "report")
    assert stats["tasks"] == 1 and stats["groups"][0]["first_pass"] == 1
    assert stats["groups"][0]["measured_cost"] is None
    assert cli(capsys, "pools")["pools"][0]["reserved_total"] == 1


def test_select_only_in_authorized_scope_no_read_of_excluded_files(lab, monkeypatch):
    selection = build()
    queue = Queue(Path("jobs.db"))
    import agent_dispatch.registry as registry

    read = registry.read_binding
    opened = []

    def limited(path, **kwargs):
        opened.append(path.name)
        return read(path, **kwargs)

    monkeypatch.setattr(registry, "read_binding", limited)
    assert selection.choose(queue)[1].route == "mock-cli"
    assert opened == ["api", "cli"]
    opened.clear()
    assert replace(selection, scope="custom").choose(queue)[1].route == "custom"
    assert opened == ["custom"]
    assert replace(selection, scope="inherit").choose(queue)[1] is None
    assert replace(selection, capability="unsupported").choose(queue)[1] is None
    with pytest.raises(ValueError, match="context_required"):
        replace(selection, scope="inherit").submit(queue, key="task", text="abc")
    with pytest.raises(ValueError, match="context_not_allowed"):
        selection.submit(queue, key="task", text="abc", context="secret")
    monkeypatch.delenv("CLI_SAMPLE_TOKEN")
    with pytest.raises(ValueError, match="no_eligible_route"):
        selection.submit(queue, key="task", text="abc")
    assert not queue.recent()


def test_budget_rechecked_even_when_already_selected(lab, capsys):
    policy = build()
    queue = Queue(Path("jobs.db"))
    task = policy.submit(queue, key="one", text="synthetic private task")
    cli(
        capsys,
        "set-quota",
        "demo-pool",
        "--source",
        "fixture",
        "--remaining",
        "1",
        "--reserve",
        "1",
        "--ttl",
        "60",
    )
    assert policy.choose(queue)[1] is None
    assert policy.submit(queue, key="one", text="synthetic private task") == task
    with pytest.raises(ValueError, match="key_conflict"):
        policy.submit(queue, key="one", text="different")
    assert cli(capsys, "run", task, "--registry", "reg", code=2)["error"] == "quota_reserve"
    assert not queue.inspect(task)["attempts"]
    assert not queue.quota("demo-pool")["charged"]


def test_registration_drift_blocks_launch_before_reservation(lab, capsys):
    policy = build()
    queue = Queue(Path("jobs.db"))
    task = policy.submit(queue, key="one", text="abc")
    orig = read_config(Path("cli"))
    Path("cli").write_text(json.dumps({**orig, "model": "changed"}))
    assert cli(capsys, "run", task, "--registry", "reg", code=2)["error"] == "registration_changed"
    assert policy.choose(queue)[1] is None and not queue.pools()
    Path("cli").write_text(json.dumps({**orig, "pool": "different"}))
    with pytest.raises(ValueError, match="binding_mismatch"):
        policy.binding_for(queue.get_job(task))
    Path("cli").unlink()
    assert policy.choose(queue)[1] is None
    assert queue.inspect(task)["state"] == "pending"


def test_advice_is_shadow_by_default_and_stays_in_pool(lab, monkeypatch):
    monkeypatch.setenv("API_SAMPLE_TOKEN", "mock-credential")
    policy = build()
    queue = Queue(Path("jobs.db"))
    for index in range(5):
        stable = replace(policy, route="mock-cli")
        task = stable.submit(queue, key=str(index), text="abc", expected_sha256=digest("OK"))
        binding = stable.binding_for(queue.get_job(task))
        claim = queue.claim(task, binding.limits, timeout=5)
        queue.finish(claim, Execution("OK", reported_success=True), 10)
        if index == 3:
            assert policy.choose(queue)[0]["suggested"] == "mock-api"
    preview, choice = policy.choose(queue)
    assert choice.route == "mock-api" and preview["suggested"] == "mock-cli"
    adaptive = replace(policy, adaptive=True)
    assert adaptive.choose(queue)[1].route == "mock-cli"
    assert replace(adaptive, route="mock-api").choose(queue)[1].route == "mock-api"
    assert replace(adaptive, route="other").choose(queue)[1] is None
    assert policy.choose(queue)[0] == preview


def test_registry_mcp_scoped_restart(lab):
    policy = build()
    queue = Queue(Path("jobs.db"))

    def tools(policy):
        return DispatchTools(queue, {}, policy.capability, None, selection=policy)

    client = tools(policy)
    info = client.dispatch_info()
    assert info["route"] == "mock-cli" and "other" not in repr(info)
    task = client.submit_task("one", "synthetic private task")["task_id"]
    other = policy.submit(queue, key="cli-task", text="abc")
    for unauthorized, id_ in [
        (replace(policy, pool="unapproved"), task),
        (replace(policy, scope="custom"), task),
        (policy, other),
    ]:
        with pytest.raises(ValueError, match="unknown_task"):
            tools(unauthorized).inspect_task(id_, True)
    assert asyncio.run(tools(policy).run_task(task))["state"] == "review"
    assert tools(policy).inspect_task(task, True)["untrusted_artifact"] == "done\n"


def test_mcp_stdio_registry(lab):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    build()
    params = mcp.StdioServerParameters(
        command=sys.executable,
        cwd=str(lab),
        args=[
            "-m",
            "agent_dispatch",
            "--db",
            "stdio.db",
            "mcp",
            "--registry",
            "reg",
            "--pool",
            "demo-pool",
            "--capability",
            "summarize",
        ],
        env={"CLI_SAMPLE_TOKEN": "mock-credential"},
    )

    async def scenario():
        async with asyncio.timeout(25):
            async with (
                stdio_client(params, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as client,
            ):
                await client.initialize()
                info = (await client.call_tool("dispatch_info", {})).structuredContent
                assert info["route"] == "mock-cli" and info["pool"] == "demo-pool"
                args = {"key": "one", "text": "synthetic private task"}
                submitted = (await client.call_tool("submit_task", args)).structuredContent
                assert submitted["requested_model"] == "example-cli-model"
                task = {"task_id": submitted["task_id"]}
                assert (await client.call_tool("run_task", task)).structuredContent[
                    "state"
                ] == "review"

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "extra,error",
    [
        ([], "pool_required"),
        (["--pool", "demo-pool", "--binding", "api"], "conflicting_selection"),
        (["--pool", "demo-pool", "--profile", "profile"], "conflicting_selection"),
        (["--pool", "demo-pool", "--context", "../forbidden"], "context_not_allowed"),
    ],
)
def test_do_not_infer_budget_or_input_scope(lab, extra, error, capsys):
    build()
    assert (
        cli(
            capsys,
            "submit",
            "--registry",
            "reg",
            "--workspace",
            ".",
            "--key",
            "x",
            "--brief",
            "brief",
            *extra,
            code=2,
        )["error"]
        == error
    )
    assert not Path("jobs.db").exists()


def test_invalid_or_conflicting_references_fail_closed(lab):
    def compile(*names):
        return register(Path("profile"), [Path(p) for p in names], Path("reg"))

    with pytest.raises(ValueError, match="duplicate_binding"):
        compile("api", "api")
    with pytest.raises(ValueError, match="invalid_registry"):
        compile()
    config = read_config(Path("api"))
    Path("bad").write_text(json.dumps({**config, "pool": "unapproved"}))
    with pytest.raises(ValueError, match="binding_mismatch"):
        compile("bad")
    Path("bad").write_text(json.dumps({**config, "max_parallel": 2}))
    with pytest.raises(ValueError, match="pool_limits_changed"):
        compile("bad", "cli")
    assert not Path("reg").exists()
    compile("cli")
    with pytest.raises(ValueError, match="output_exists"):
        compile("api")
    data = read_config(Path("reg"))
    data["bindings"]["mock-cli"]["command"] = "untrusted"
    Path("reg").write_text(json.dumps(data))
    with pytest.raises(ValueError, match="invalid_registry_entry"):
        load_registry(Path("reg"))


def test_registry_uses_absolute_binding_path_across_windows_volumes(lab, monkeypatch):
    import agent_dispatch.registry as registry

    relpath = registry.os.path.relpath

    def cross_volume(path, start):
        if str(path).endswith("api"):
            raise ValueError("path is on mount 'C:', start on mount 'D:'")
        return relpath(path, start)

    monkeypatch.setattr(registry.os.path, "relpath", cross_volume)
    register(Path("profile"), [Path("api")], Path("reg"))
    data = read_config(Path("reg"))
    assert Path(data["bindings"]["mock-api"]["file"]).is_absolute()
    assert load_registry(Path("reg")).resolve("mock-api").route == "mock-api"


def test_registry_inherit_shows_cost_warning_before_submit(lab, monkeypatch, capsys):
    monkeypatch.setenv("HOME", str(lab.resolve()))
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    folder = Path(".claude/skills/example")
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text("private-example")
    cli(capsys, "setup", "--binding", "cli", "--mode", "inherit", "--output", "inherit")
    register(Path("profile"), [Path("inherit")], Path("reg"))
    flags = ("--pool", "demo-pool", "--capability", "summarize")
    assert cli(capsys, "recommend", "reg", *flags, code=1)["selected"] is None
    preview = cli(capsys, "recommend", "reg", *flags, "--scope", "inherit")
    policy = Selection(load_registry(Path("reg")), "demo-pool", "summarize", "inherit")
    queue = Queue(Path("jobs.db"))
    tools = DispatchTools(queue, {}, "summarize", None, selection=policy)
    for info in (preview["candidates"][0], tools.dispatch_info()):
        assert "private-example" not in repr(info)
        assert info["context_required"] and "上下文" in info["warning"]
        assert info["profile_bytes"] == len("private-example") and info["skill_count"] == 1
    task = tools.submit_task("trial", "brief", "private conversation")["task_id"]
    record = queue.inspect(task)
    assert "private conversation" not in repr(record)
    assert record["decision"]["scope"] == "inherit"
    assert record["context_bytes"] == len("private conversation")


def test_drift_cannot_trigger_profile_read_or_stall_queue(lab, monkeypatch):
    import agent_dispatch.inheritance as inheritance

    policy = build()
    queue = Queue(Path("jobs.db"))
    config = read_config(Path("cli"))
    monkeypatch.setattr(inheritance, "source_files", lambda *_: pytest.fail("read personal data"))
    config["context"] = {"mode": "inherit", "sha256": "a" * 64}
    Path("cli").write_text(json.dumps(config))
    assert policy.registry.status(queue, "mock-cli")[0]["reason"] == "registration_changed"
    Path("cli").unlink()
    os.mkfifo("cli")
    assert policy.registry.status(queue, "mock-cli")[0]["reason"] == "invalid_config_file"


def test_concurrent_submit_retains_first_decision(lab, monkeypatch):
    policy = build()
    queue = Queue(Path("jobs.db"))
    args = {"key": "race", "text": "same brief"}
    original = queue.submit
    winning = []

    def conflict(job, **kwargs):
        monkeypatch.setattr(queue, "submit", original)
        monkeypatch.setenv("API_SAMPLE_TOKEN", "mock-credential")
        winning.append(policy.submit(queue, **args))
        return original(job, **kwargs)

    monkeypatch.setattr(queue, "submit", conflict)
    task = policy.submit(queue, **args)
    assert winning == [task]
    record = queue.inspect(task)
    assert record["decision"]["selected"] == record["route"] == "mock-api"
    assert len(record["decision"]["candidates"]) == 2
    assert "mock-credential" not in repr(record)
    monkeypatch.delenv("API_SAMPLE_TOKEN")
    assert policy.submit(queue, **args) == task
    assert queue.inspect(task)["decision"] == record["decision"]
    with pytest.raises(ValueError, match="outside_selection"):
        replace(policy, route="mock-cli").submit(queue, **args)


@pytest.mark.parametrize("extra", [{"retry_on_reject": True}, {"expected_sha256": digest("a")}])
def test_registry_mcp_cannot_run_nonstandard_contract(lab, extra):
    policy = build()
    queue = Queue(Path("jobs.db"))
    tools = DispatchTools(queue, {}, "summarize", None, selection=policy)
    task = policy.submit(queue, origin="mcp", key="unexpected", text="brief", **extra)
    with pytest.raises(ValueError, match="unknown_task"):
        asyncio.run(tools.run_task(task))
    assert not queue.pools()


def test_cli_compare_keeps_incomplete_cost_unknown(lab, capsys):
    policy = build()
    queue = Queue(Path("jobs.db"))
    tasks = []
    for i in range(2):
        task = policy.submit(queue, key=f"trial-{i}", text="brief")
        binding = policy.binding_for(queue.get_job(task))
        claim = queue.claim(task, binding.limits, timeout=1)
        queue.finish(claim, Execution("private-result", reported_success=True), 25 + i)
        queue.review(task, digest("private-result"), accept=not i)
        tasks.append(task)
    pair = cli(capsys, "compare", *tasks)
    assert pair["outcomes"] == {"accepted": 1, "failed": 1, "cancelled": 0}
    assert pair["elapsed_ns_delta"] == 1 and pair["token_reduction_ratio"] is None
    assert "private-result" not in repr(pair)
    assert queue.pools()[0]["reserved_total"] == 2


def test_generic_with_preferences_requires_both_opt_ins(lab):
    config = read_config(Path("custom"))
    config["preferences"] = "personal.json"
    Path("personal.json").write_bytes((EX / "preferences.json").read_bytes())
    Path("custom").write_text(json.dumps(config))
    policy = build()
    queue = Queue(Path("jobs.db"))
    assert replace(policy, scope="curated").choose(queue)[1] is None
    assert replace(policy, scope="custom").choose(queue)[1] is None
    preview, binding = replace(policy, scope="custom-curated").choose(queue)
    assert binding.route == "custom" and preview["candidates"][0]["native_history"] == "unknown"


def test_mcp_registry_change_requires_restart_but_permits_recovery(lab):
    policy = build()
    queue = Queue(Path("jobs.db"))
    tools = DispatchTools(queue, {}, "summarize", None, selection=policy)
    task = tools.submit_task("first", "synthetic private task")["task_id"]
    raw = read_config(Path("reg"))
    for row in raw["profile"]["routes"]:
        row["enabled"] = False
    Path("reg").write_text(json.dumps(raw))
    with pytest.raises(ValueError, match="registry_changed"):
        tools.dispatch_info()
    with pytest.raises(ValueError, match="registry_changed"):
        tools.submit_task("next", "text")
    with pytest.raises(ValueError, match="registry_changed"):
        asyncio.run(tools.run_task(task))
    assert tools.inspect_task(task)["state"] == "pending" and not queue.pools()
    assert tools.cancel_task(task)["state"] == "cancelled"


@pytest.mark.parametrize(
    ("flag", "excluded_route", "reason"),
    [
        ("api", "mock-api", "dispatch_api_disabled"),
        ("agents", "mock-cli", "dispatch_agents_disabled"),
        ("enabled", "mock-cli", "dispatch_disabled"),
    ],
)
def test_headless_selection_excludes_disabled_route_but_desktop_keeps_its_policy(
    lab, monkeypatch, flag, excluded_route, reason
):
    from agent_dispatch import access

    monkeypatch.setenv("API_SAMPLE_TOKEN", "fixture-credential")
    policy = replace(build(), route=excluded_route)
    queue = Queue(lab / "db")
    directory = access.directory()
    directory.mkdir()
    switches = dict(version=1, enabled=True, api=True, agents=True)
    switches[flag] = False
    (directory / "dispatch-access.json").write_text(json.dumps(switches))
    preview, binding = policy.choose(queue, allow_wait=True)
    assert binding is None and preview["selected"] is None
    assert {"id": excluded_route, "reason": reason} in preview["excluded"]
    assert not queue.recent()
    assert policy.choose(Queue(queue.path, headless=False))[1].route == excluded_route
