"""One stable feed. No real account, provider, distribution server or signing key."""

import json
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from agent_dispatch.cli import main
from agent_dispatch.packs import starter_pack

URL = "https://updates.example.invalid/stable.json"
DAY = 86400


@pytest.fixture
def cli(tmp_path, capsys):
    def run(*args, code=0):
        result = main(["--db", str(tmp_path / "queue"), *map(str, args)])
        streams = capsys.readouterr()
        assert result == code, streams
        return json.loads(streams.err if code == 2 else streams.out)

    return run


def test_default_status_no_profile_or_contact(cli, tmp_path):
    assert "stable" not in cli("providers")
    state = cli("pack", "status")
    assert state["subscribed"] is False and state["active_revision"] == 1
    assert not list(tmp_path.iterdir())
    assert cli("pack", "update", code=2)["error"] == "not_subscribed"
    assert not list(tmp_path.iterdir())


def test_reject_insecure_before_fetch(cli):
    assert (
        cli("pack", "subscribe", "http://127.0.0.1/pack", "--public-key", "a" * 64, code=2)["error"]
        == "https_required"
    )
    assert not cli("pack", "status")["subscribed"]


@pytest.fixture
def feed(tmp_path, monkeypatch):
    from agent_dispatch import updates
    from agent_dispatch.pack_release import sign_release

    private = Ed25519PrivateKey.generate()
    source = tmp_path / "signed.json"
    clock = SimpleNamespace(now=1800000000)
    monkeypatch.setattr(updates, "_now", lambda: clock.now)

    def publish(
        revision, *, cap=None, add=None, hint=None, missing=False, ttl=10 * DAY, issued=None
    ):
        doc = starter_pack()
        doc["revision"] = revision
        if cap:
            doc["entries"][0]["data"]["max_tokens"] = cap
        if missing:
            doc["entries"] = [e for e in doc["entries"] if e["id"] != "deepseek"]
        if add:
            doc["entries"].append(
                dict(next(e for e in doc["entries"] if e["id"] == "openai"), id=add)
            )
        if hint:
            next(e for e in doc["entries"] if e["id"] == "timeout")["data"]["hint"] = hint
        raw = (json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode()
        issued = issued or clock.now
        data = sign_release(raw, private.private_bytes_raw(), issued=issued, expires=issued + ttl)
        source.write_bytes(data)
        return data

    clock.publish = publish
    clock.key = private.public_key().public_bytes_raw().hex()
    clock.file = source
    clock.subscribe = ["pack", "subscribe", source, "--public-key", clock.key]
    publish(2, add="compact")
    return clock


def init(cli, template="openai", **kw):
    return cli(
        "init-provider",
        "openai",
        "--template",
        template,
        "--model",
        "sample",
        "--pool",
        "sample-pool",
        "--capability",
        "summarize",
        **kw,
    )


def test_safe_daily_refresh_and_freeze_without_version_choice(cli, feed, tmp_path):
    state = cli(*feed.subscribe)
    assert state["active_revision"] == 2 and not state["pending"]
    assert init(cli, "compact")["pack"]["revision"] == 2
    assert cli(*feed.subscribe, code=2)["error"] == "already_subscribed"
    feed.publish(3, add="compact", hint="new hint")
    assert cli("providers")["stable"]["revision"] == 2
    feed.now += DAY
    assert cli("pack", "status")["active_revision"] == 2
    assert init(cli)["pack"]["revision"] == 2
    info = cli("providers")
    assert info["stable"]["revision"] == 3 and "notice" not in info
    assert "compact" in info["stable"]["templates"]
    assert not (tmp_path / "queue").exists()
    assert cli("pack", "unsubscribe")["subscribed"] is False
    assert "stable" not in cli("providers")
    assert init(cli, code=2)["error"] == "pack_required"
    feed.publish(2)
    assert cli(*feed.subscribe, code=2)["error"] == "pack_rollback"


def test_changed_limits_need_exact_confirmation_and_one_notice(cli, feed):
    cli(*feed.subscribe)
    feed.publish(3, cap=1200, add="compact")
    feed.now += DAY
    result = cli("providers")
    assert result["notice"]["code"] == "review_required"
    assert result["stable"]["revision"] == 2
    assert "notice" not in cli("providers")
    feed.now += DAY
    assert "notice" not in cli("providers")
    pending = cli("pack", "status")["pending"]
    assert pending["changes"]["changed"] == ["rule/bounded-text"]
    assert pending["impact"]["rule/bounded-text"]["after"]["max_tokens"] == 1200
    assert init(cli)["settings"]["max_tokens"] == 4096
    assert cli("pack", "approve", "--sha256", "a" * 64, code=2)["error"] == "pending_changed"
    assert cli("pack", "approve", "--sha256", pending["sha256"])["active_revision"] == 3
    assert init(cli)["settings"]["max_tokens"] == 1200
    assert not cli("pack", "status")["pending"]


def test_failed_update_keeps_cache_and_prevents_pending_rollback(cli, feed):
    cli(*feed.subscribe)
    feed.publish(4, missing=True, ttl=2 * DAY)
    state = cli("pack", "update")
    assert state["pending"]["revision"] == 4
    assert "template/deepseek" in state["pending"]["changes"]["removed"]
    for revision, err in [(3, "pack_rollback"), (4, "pack_revision_conflict")]:
        feed.publish(revision)
        state = cli("pack", "update", code=1)
        assert state["last_error"] == err and state["active_revision"] == 2
        assert state["pending"]["revision"] == 4
    feed.now += 2 * DAY
    assert (
        cli("pack", "approve", "--sha256", state["pending"]["sha256"], code=2)["error"]
        == "release_expired"
    )
    feed.publish(5, add="compact")
    assert cli("pack", "update")["active_revision"] == 5


def test_https_is_bounded_anonymous_and_independent_of_dispatch(cli, feed, monkeypatch):
    from agent_dispatch import updates
    from agent_dispatch.execution import Execution

    calls = []

    def receive(url, key, *, timeout, limit, cancelled):
        calls.append((url, key, timeout, limit))
        assert not cancelled()
        return feed.file.read_bytes() if len(calls) == 1 else Execution(error="network_error")

    monkeypatch.setattr(updates, "_request", receive)
    assert cli("pack", "subscribe", URL, "--public-key", feed.key)["active_revision"] == 2
    feed.now += DAY
    cli("doctor")
    cli("demo", "--scenario", "recover")
    assert init(cli)["pack"]["revision"] == 2
    assert len(calls) == 1
    out = cli("report")
    assert out["notice"]["code"] == "network_error"
    assert out["pack"]["revision"] == 2
    assert "notice" not in cli("providers")
    assert len(calls) == 2 and calls[1] == (URL, None, 2, 2 * 1024 * 1024)
    feed.now += DAY
    assert "notice" not in cli("providers")
    assert cli("pack", "status")["last_error"] == "network_error"
    assert len(calls) == 3


def test_invalid_release_does_not_create_trust_or_replace_data(cli, feed):
    feed.file.write_bytes(b"bad")
    assert cli(*feed.subscribe, code=2)["error"] == "invalid_release"
    assert not cli("pack", "status")["subscribed"]
    feed.publish(2)
    cli(*feed.subscribe)
    feed.publish(3, ttl=1)
    feed.now += DAY
    result = cli("providers")
    assert result["notice"]["code"] == "release_expired"
    assert result["stable"]["revision"] == 2
    feed.file.write_bytes(b"bad")
    assert cli("pack", "update", code=1)["last_error"] == "invalid_release"
    assert cli("pack", "status")["active_revision"] == 2


def test_review_is_a_small_actionable_difference(cli, feed):
    cli(*feed.subscribe)
    feed.publish(3, add="compact", cap=2000)
    feed.now += DAY
    result = cli("providers")
    assert "原" in result["notice"]["message"]
    status = cli("pack", "status")
    assert status["active_valid_until"] == feed.now + 9 * DAY
    pending = status["pending"]
    assert pending["impact"]["rule/bounded-text"]["before"]["max_tokens"] == 4096
    assert pending["impact"]["rule/bounded-text"]["after"]["max_tokens"] == 2000
    assert "templates" not in pending
    assert pending["approve"].endswith(pending["sha256"])
    feed.now += 11 * DAY
    expired = cli("pack", "status")
    assert "approve" not in expired["pending"]
    assert expired["stale"] and init(cli)["pack"]["revision"] == 2


def test_first_subscription_pending_and_signature_renewal(cli, feed):
    feed.publish(2, cap=1000)
    first = cli(*feed.subscribe)
    assert first["active_revision"] == 1 and first["pending"]
    feed.now += DAY
    feed.publish(2, cap=1000)
    renewed = cli("pack", "update")
    assert renewed["pending"]["expires"] == first["pending"]["expires"] + DAY
    assert renewed["active_revision"] == 1
    cli("pack", "approve", "--sha256", renewed["pending"]["sha256"])
    assert cli("pack", "approve", "--sha256", "0" * 64, code=2)["error"] == "no_pending_update"
    feed.now += DAY
    feed.publish(2, cap=1000)
    assert cli("pack", "update")["active_valid_until"] == feed.now + 10 * DAY
    assert init(cli)["settings"]["max_tokens"] == 1000


def test_explicit_files_do_not_trigger_poll_and_existing_bindings_are_unchanged(
    cli, feed, tmp_path
):
    cli(*feed.subscribe)
    manual = tmp_path / "my.json"
    cli("pack", "export", "--output", manual)
    profile = tmp_path / "profile"
    cli(
        "init-provider",
        "openai",
        "--template",
        "compact",
        "--key-env",
        "EXAMPLE_ONLY",
        "--model",
        "sample",
        "--pool",
        "sample-pool",
        "--capability",
        "review",
        "--output",
        profile,
    )
    saved = {f.name: f.read_bytes() for f in profile.iterdir()}
    feed.now += DAY
    feed.publish(3, cap=888, add="compact")
    assert cli("report", "--pack", manual)["pack"]["revision"] == 1
    assert not cli("pack", "status")["pending"]
    status = cli("pack", "update")
    cli("pack", "approve", "--sha256", status["pending"]["sha256"])
    assert init(cli, "compact")["settings"]["max_tokens"] == 888
    assert saved == {f.name: f.read_bytes() for f in profile.iterdir()}


def test_failed_second_writer_reads_previous_commit(cli, feed):
    from agent_dispatch.update_cache import cache

    cli(*feed.subscribe)
    feed.now += DAY
    feed.publish(3, add="compact")
    with cache(write=True):
        assert cli("providers")["stable"]["revision"] == 2
    assert cli("providers")["stable"]["revision"] == 3


def test_stale_or_wrong_key_never_rebinds(cli, feed):
    cli(*feed.subscribe)
    cli("pack", "unsubscribe")
    from agent_dispatch.pack_release import sign_release

    other = Ed25519PrivateKey.generate()
    new = sign_release(
        json.dumps({**starter_pack(), "revision": 6}).encode(),
        other.private_bytes_raw(),
        issued=feed.now,
        expires=feed.now + DAY,
    )
    feed.file.write_bytes(new)
    key = other.public_key().public_bytes_raw().hex()
    assert cli(*feed.subscribe[:-1], key, code=2)["error"] == "pinned_key_mismatch"
    assert not cli("pack", "status")["subscribed"]


def test_untrusted_cache_does_not_change_the_manual_workflow(cli, feed, monkeypatch, tmp_path):
    from agent_dispatch import update_cache

    cli(*feed.subscribe)
    db = update_cache._path()
    assert db.parent.parent == tmp_path
    db.write_bytes(b"not a database")
    info = cli("providers")
    assert "stable" not in info and info["notice"]["code"] == "update_cache_unavailable"
    assert cli("pack", "status", code=2)["error"] == "storage_unavailable"
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", "relative")
    assert cli("pack", "status", code=2)["error"] == "invalid_update_directory"


def test_only_local_files_or_validated_https(cli, feed):
    for source in (
        "//server/location",
        r"\\server\folder",
        "https://user@example.invalid/path",
        URL + "?q=x",
    ):
        assert cli("pack", "subscribe", source, "--public-key", feed.key, code=2)["error"] in {
            "invalid_update_source",
            "invalid_api_config",
            "invalid_api_endpoint",
        }
    assert not cli("pack", "status")["subscribed"]
