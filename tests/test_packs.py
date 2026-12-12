"""Local conformance, future readers, strict refusal and no automatic activation."""

import hashlib
import json
import os
from pathlib import Path

import pytest

from agent_dispatch import pack_store
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.pack_store import inspect_pack, install, load_pack, pull
from agent_dispatch.packs import SCHEMA, parse_pack, starter_pack
from agent_dispatch.queue import Job, Pool, Queue

URL = "https://dist.example.invalid/starter.json"
PIN = "b1d381414851f91de59afbbe1a3a8d3af6923809bd4687343c403539ea6b8763"


def item(kind="rule", name="cap", **fields):
    entry = dict(kind=kind, id=name, version=1, required=False, data={"max_tokens": 500})
    return {**entry, **fields}


def template(**fields):
    data = dict(provider="deepseek", models=["sample"], capabilities=["summarize"], rules=["cap"])
    return item("template", "short", data={**data, **fields})


def encoded(*entries, **fields):
    doc = dict(schema=SCHEMA, id="example", revision=1, entries=entries or [item()])
    return json.dumps({**doc, **fields}, indent=2).encode()


@pytest.fixture
def cli(tmp_path, capsys):
    def call(*args, error=None):
        result = main(["--db", str(tmp_path / "db"), *map(str, args)])
        streams = capsys.readouterr()
        if error:
            assert result == 2 and not streams.out
            assert json.loads(streams.err) == {"error": error}
            return
        assert result == 0 and not streams.err, streams
        return json.loads(streams.out)

    return call


def test_frozen_starter_and_legacy_reader(cli, tmp_path):
    out = tmp_path / "starter.json"
    receipt = cli("pack", "export", "--output", out)
    # Republishing different bytes under a released revision breaks immutable pins.
    assert receipt["revision"] == 1 and receipt["sha256"] == PIN
    assert len(receipt["templates"]) == 22 and len(receipt["supported"]["diagnostic"]) == 23
    assert json.loads(out.read_bytes()) == starter_pack()
    cli("pack", "export", "--output", out, error="output_exists")
    assert parse_pack(encoded()).minor == 0
    assert not (tmp_path / "db").exists()


def test_authoring_schema():
    schema = json.loads(
        (Path(__file__).parents[1] / "schemas" / "pack-v1.schema.json").read_bytes()
    )
    assert schema["properties"]["schema"]["const"] == SCHEMA
    validator = pytest.importorskip("jsonschema").Draft202012Validator
    validator.check_schema(schema)
    check = validator(schema)
    for valid in [
        starter_pack(),
        json.loads(encoded()),
        json.loads(encoded(item("future"), minor=9)),
    ]:
        check.validate(valid)
    for invalid in [
        item(data={"timeout": 0}),
        template(command="run"),
        item("diagnostic", data={}),
    ]:
        assert not check.is_valid(json.loads(encoded(invalid)))


def test_new_minor_and_optional_features_roundtrip_byte_for_byte(cli, tmp_path):
    raw = (
        encoded(
            template(),
            item(extensions={"comment": "opaque"}),
            item("future", data={"private": "not-printed"}),
            item("rule", "later", version=2),
            item("diagnostic", "vnext", requires=["support.v9"]),
            item("template", "later", version=3),
            minor=40,
            extensions={"future": 9.875},
        ).replace(b"9.875", b"9.87500000000000000001")
        + b"\n"
    )
    file = tmp_path / "new.json"
    file.write_bytes(raw)
    store = tmp_path / "store"
    got = cli("pack", "import", file, "--store", store)
    assert got["activated"] is False and got["saved"]
    assert got["minor"] == 40 and got["supported"]["template"] == ["short"]
    assert len(got["skipped"]) == 4 and "not-printed" not in json.dumps(got)
    source = store / got["file"]
    target = tmp_path / "copy.json"
    cli("pack", "export", "--source", source, "--output", target)
    assert raw == source.read_bytes() == target.read_bytes()
    assert not (tmp_path / "db").exists()


@pytest.mark.parametrize(
    "entry",
    [
        item("new-kind"),
        item(version=2),
        item(requires=["unknown.v2"]),
        template(),
        template(provider="unknown", rules=[]),
    ],
)
def test_missing_required_never_partially_installs(tmp_path, entry):
    store = tmp_path / "store"
    with pytest.raises(ValueError, match="unsupported_required_entry"):
        install(encoded(item(name="usable"), {**entry, "required": True}), store)
    assert not store.exists()


def test_dependency_closure_and_order():
    assert parse_pack(encoded(template(), item())).entries["template"]["short"]
    p = parse_pack(encoded(template(), item(version=2), item(name="ok")))
    assert not p.entries["template"] and list(p.entries["rule"]) == ["ok"]
    assert p.skipped[-1]["reason"] == "unavailable_rule"
    with pytest.raises(ValueError, match="unsupported_required_entry"):
        parse_pack(encoded({**template(), "required": True}, item(version=2)))
    assert parse_pack(encoded(template(provider="new"))).skipped[0]["reason"] == "unknown_provider"


@pytest.mark.parametrize(
    "raw,reason",
    [
        (b"", "invalid_pack"),
        (b"x" * (1024 * 1024 + 1), "invalid_pack"),
        (b'{"schema":"a","schema":"b"}', "invalid_pack"),
        (encoded(extensions={"x": float("nan")}), "invalid_pack"),
        (encoded(schema="agent-dispatch.pack/v2"), "unsupported_pack_schema"),
        (encoded(requires=["privacy.v2"]), "unsupported_pack_requirements"),
        (encoded(id="../escape"), "invalid_pack"),
        (encoded(minor=-1), "invalid_pack"),
        (encoded(revision=False), "invalid_pack"),
        (encoded(revision=1.5), "invalid_pack"),
        (encoded(entries=[item()] * 513), "invalid_pack"),
        (encoded(entries=[]), "invalid_pack"),
        (encoded(unrecognized=True), "invalid_pack"),
        (encoded(extensions=[]), "invalid_pack"),
        (encoded(item(), item(version=2)), "duplicate_pack_entry"),
        (encoded(item(extra=True)), "invalid_pack_entry"),
        (encoded(item(required=1)), "invalid_pack_entry"),
        (encoded(item(version=True)), "invalid_pack_entry"),
        (encoded(item(data={"max_tokens": True})), "invalid_pack_rule"),
        (encoded(item(data={"timeout": 3601})), "invalid_pack_rule"),
        (encoded(item(data={"max_parallel": 0})), "invalid_pack_rule"),
        (encoded(item(data={"shell": "run"})), "invalid_pack_rule"),
        (encoded(template(endpoint=URL)), "invalid_pack_template"),
        (encoded(template(pool="another")), "invalid_pack_template"),
        (encoded(template(capabilities=[])), "invalid_pack_template"),
        (encoded(template(models=["bad/../target"])), "invalid_pack_template"),
        (encoded(template(models=["id", "id"])), "invalid_pack_template"),
        (encoded(item("diagnostic", data={"hint": "a\nb"})), "invalid_pack_diagnostic"),
        (encoded(item("diagnostic", data={"hint": "ok", "run": "cmd"})), "invalid_pack_diagnostic"),
    ],
)
def test_strict_validation(raw, reason):
    with pytest.raises(ValueError, match=f"^{reason}$"):
        parse_pack(raw)


def test_append_only_diff_pin_and_tamper(cli, tmp_path):
    store = tmp_path / "store"
    first = encoded(item(), template())
    with pytest.raises(ValueError, match="pack_checksum_mismatch"):
        install(first, store, "0" * 64)
    assert not store.exists()
    old = store / install(first, store, hashlib.sha256(first).hexdigest())["file"]
    assert not install(first, store)["saved"]
    with pytest.raises(ValueError, match="pack_revision_conflict"):
        install(first + b" ", store)
    second = encoded(item(data={"timeout": 8}), item(name="second"), revision=2)
    receipt = install(second, store)
    new = store / receipt["file"]
    changes = cli("pack", "inspect", new, "--against", old)["changes"]
    assert changes == receipt["changes"]
    assert changes["added"] == ["rule/second"] and changes["removed"] == ["template/short"]
    assert changes["changed"] == ["rule/cap"]
    assert old.read_bytes() == first and new.read_bytes() == second
    with pytest.raises(ValueError, match="pack_rollback"):
        install(first, store)
    other = tmp_path / "other.json"
    other.write_bytes(encoded(id="other"))
    with pytest.raises(ValueError, match="different_pack_id"):
        inspect_pack(new, other)
    new.write_bytes(first)
    with pytest.raises(ValueError, match="pack_checksum_mismatch"):
        load_pack(new)


def test_busy_and_mislabelled_store(tmp_path):
    old = tmp_path / install(encoded(revision=10), tmp_path)["file"]
    lock = old.parent / ".import"
    lock.mkdir()
    with pytest.raises(ValueError, match="pack_store_busy"):
        install(encoded(), tmp_path)
    lock.rmdir()
    old.rename(old.with_name(old.name.replace("r10-", "r1-")))
    with pytest.raises(ValueError, match="pack_identity_mismatch"):
        install(encoded(revision=2), tmp_path)
    assert not lock.exists()


def test_conflicting_images_of_same_revision(tmp_path):
    old = tmp_path / install(encoded(), tmp_path)["file"]
    alt = encoded() + b"\n"
    (old.parent / f"r1-{hashlib.sha256(alt).hexdigest()}.json").write_bytes(alt)
    with pytest.raises(ValueError, match="pack_revision_conflict"):
        install(encoded(revision=2), tmp_path)


@pytest.mark.skipif(os.name != "posix", reason="private modes and POSIX symlinks")
def test_no_symlinks_or_shared_directory(tmp_path):
    store = tmp_path / "dist"
    store.symlink_to(tmp_path)
    with pytest.raises(ValueError, match="invalid_pack_store"):
        install(encoded(), store)
    store.unlink()
    store.mkdir()
    folder = store / "pack-example"
    folder.symlink_to(tmp_path)
    with pytest.raises(ValueError, match="invalid_pack_store"):
        install(encoded(), store)
    folder.unlink()
    folder.mkdir()
    folder.chmod(0o755)
    with pytest.raises(ValueError, match="unsafe_pack_store"):
        install(encoded(), store)


def test_explicit_https_pin_and_no_credentials(cli, monkeypatch, tmp_path):
    calls = []
    raw = encoded()
    sha = hashlib.sha256(raw).hexdigest()

    def request(endpoint, secret, *, timeout, cancelled):
        calls.append((endpoint, secret, timeout, cancelled()))
        return raw

    monkeypatch.setattr(pack_store, "_request", request)
    for bad in [
        "http://127.0.0.1/pack",
        URL + "?token=example",
        URL + "#anchor",
        "https://user@example.invalid/path",
    ]:
        with pytest.raises(ValueError):
            pull(bad, sha)
    with pytest.raises(ValueError, match="invalid_pack_pin"):
        pull(URL, "abc")
    assert not calls
    cli(
        "pack",
        "pull",
        URL,
        "--sha256",
        "0" * 64,
        "--store",
        tmp_path,
        error="pack_checksum_mismatch",
    )
    assert not list(tmp_path.iterdir())
    result = cli("pack", "pull", URL, "--sha256", sha, "--store", tmp_path)
    assert (tmp_path / result["file"]).read_bytes() == raw and not result["activated"]
    assert calls == [(URL, None, 10, False)] * 2
    monkeypatch.setattr(pack_store, "_request", lambda *a, **kw: Execution(error="redirect"))
    with pytest.raises(ValueError, match="redirect"):
        pull(URL, sha)


def test_explicit_intersection_never_inherits_credentials_or_authority(cli, tmp_path):
    raw = encoded(
        template(rules=["cap", "more"]),
        item(),
        item(
            name="more",
            data={"max_parallel": 2, "max_attempts": 4, "max_tokens": 900, "timeout": 8},
        ),
    )
    file = tmp_path / "sample.json"
    file.write_bytes(raw)
    base = [
        "init-provider",
        "deepseek",
        "--pool",
        "sample-pool",
        "--capability",
        "summarize",
        "--model",
        "sample",
        "--key-env",
        "EXAMPLE_ONLY",
        "--max-attempts",
        "3",
        "--max-parallel",
        "5",
        "--timeout",
        "30",
    ]
    cli(*base, "--template", "short", error="pack_required")
    cli(*base, "--pack", file, error="unavailable_template")
    opts = [*base, "--pack", file, "--template", "short"]
    for extras in (["--model", "private"], ["--capability", "review"]):
        cli(*opts, *extras, error="outside_template")
    cli("init-provider", "openai", *opts[2:], error="outside_template")
    with pytest.raises(ValueError, match="invalid_requested_limits"):
        parse_pack(raw).apply("short", "deepseek", ["summarize"], ["sample"], {})
    cli(*opts, "--timeout", 0, error="invalid_requested_limits")
    out = tmp_path / "fresh"
    result = cli(*opts, "--output", out)
    assert result["pack"]["sha256"] == hashlib.sha256(raw).hexdigest()
    binding = json.loads((out / "model-01.binding.json").read_bytes())
    assert (
        binding["timeout"],
        binding["max_tokens"],
        binding["max_parallel"],
        binding["max_attempts"],
    ) == (8, 500, 2, 3)
    assert binding["pool"] == "sample-pool" and binding["key_env"] == "EXAMPLE_ONLY"
    assert cli(*base)["settings"]["max_tokens"] == 4096
    cli(*opts, "--output", out, error="output_exists")
    assert not (tmp_path / "db").exists()


def test_report_hint_keeps_original_advice_and_feedback_readonly(cli, tmp_path):
    cli("feedback-preview", error="invalid_feedback_queue")
    assert not (tmp_path / "db").exists()
    q = Queue(tmp_path / "db")
    job = q.submit(Job("k", "text", "summarize", "example", "api", "pool", "d" * 64))
    q.finish(q.claim(job, Pool(1, 5), timeout=2), Execution(error="rate_limited"), 1)
    file = tmp_path / "hint.json"
    file.write_bytes(encoded(item("diagnostic", "rate_limited", data={"hint": "check window"})))
    original = cli("report")
    got = cli("report", "--pack", file)
    diag = got["groups"][0]["diagnostics"][0]
    assert diag.pop("untrusted_pack_hint") == "check window"
    assert got["groups"] == original["groups"] and diag["action"]
    assert cli("feedback-preview") == dict(
        schema="agent-dispatch.feedback/v1", source="dispatch", local_only=True, groups={}
    )
    stats = tmp_path / "stats.json"
    stats.write_bytes(b'{"version":1,"days":{}}')
    assert cli("feedback-preview", "--mirage-stats", stats)["source"] == "mirage"


def test_all_historical_identities_checked(tmp_path):
    install(encoded(revision=4), tmp_path)
    high = tmp_path / install(encoded(revision=10), tmp_path)["file"]
    high.rename(high.with_name(high.name.replace("r10-", "r1-")))
    with pytest.raises(ValueError, match="pack_identity_mismatch"):
        install(encoded(revision=5), tmp_path)


def test_archived_future_revision_stays_inert(tmp_path):
    directory = tmp_path / "pack-example"
    directory.mkdir(mode=0o700)
    future = encoded(revision=4, requires=["future.v2"])
    path = directory / f"r4-{hashlib.sha256(future).hexdigest()}.json"
    path.write_bytes(future)
    with pytest.raises(ValueError, match="unsupported_pack_requirements"):
        load_pack(path)
    result = install(encoded(revision=5), tmp_path)
    assert result["changes"] == {"from_revision": 4, "unavailable": "unsupported_pack_requirements"}
    assert not result["activated"] and path.read_bytes() == future
    assert install(encoded(revision=6), tmp_path)["saved"]


def test_preview_is_independent_of_compiled_rules():
    p = parse_pack(encoded(template(), item(), requires=["rule.v1"]))
    view = p.summary()
    view["templates"]["short"]["rules"].clear()
    view["rules"]["cap"]["max_tokens"] = 999
    view["requires"].clear()
    limits = dict(max_tokens=1000, timeout=2, max_parallel=4, max_attempts=5)
    assert p.apply("short", "deepseek", ["summarize"], ["sample"], limits)["max_tokens"] == 500
    assert p.reference()["requires"] == ["rule.v1"]
