"""Packaging checks for the bundled desktop CLI certificate configuration."""

import os
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "mirage/scripts/dispatch-build/rthook_certs.py"
BUILD = ROOT / "mirage/scripts/build-dispatch.mjs"
PROJECT = ROOT / "mirage/scripts/dispatch-build/pyproject.toml"
CODE = """
import os, runpy, sys, types
platform, cert = sys.argv[2], sys.argv[3]
fake = types.ModuleType("certifi")
fake.where = lambda: cert
sys.modules["certifi"] = fake
sys.platform = platform
runpy.run_path(sys.argv[1], run_name="__main__")
print(os.environ.get("SSL_CERT_FILE", "<unset>"))
"""


def _hook(
    platform: str, cert: Path, override: str | None = None, cert_dir: str | None = None
) -> subprocess.CompletedProcess[str]:
    env = {
        k: v for k, v in os.environ.items() if k.upper() not in ("SSL_CERT_FILE", "SSL_CERT_DIR")
    }
    if override is not None:
        env["SSL_CERT_FILE"] = override
    if cert_dir is not None:
        env["SSL_CERT_DIR"] = cert_dir
    return subprocess.run(
        [sys.executable, "-I", "-c", CODE, str(HOOK), platform, str(cert)],
        env=env,
        text=True,
        capture_output=True,
        timeout=15,
    )


def test_macos_runtime_hook_uses_bundled_ca(tmp_path):
    ca = tmp_path / "cacert.pem"
    ca.write_text("fixture CA")
    result = _hook("darwin", ca)
    assert result.returncode == 0 and not result.stderr
    assert result.stdout.strip() == str(ca)


def test_macos_runtime_hook_respects_explicit_ca(tmp_path):
    result = _hook("darwin", tmp_path / "missing.pem", override="/custom/ca.pem")
    assert result.returncode == 0 and not result.stderr
    assert result.stdout.strip() == "/custom/ca.pem"


def test_macos_runtime_hook_preserves_cert_dir(tmp_path):
    result = _hook("darwin", tmp_path / "missing.pem", cert_dir="/custom/certs")
    assert result.returncode == 0 and not result.stderr
    assert result.stdout.strip() == "<unset>"


def test_macos_runtime_hook_ignores_missing_ca(tmp_path):
    result = _hook("darwin", tmp_path / "missing.pem")
    assert result.returncode == 0 and not result.stderr
    assert result.stdout.strip() == "<unset>"


def test_macos_runtime_hook_ignores_missing_certifi():
    env = {
        k: v for k, v in os.environ.items() if k.upper() not in ("SSL_CERT_FILE", "SSL_CERT_DIR")
    }
    code = """
import os, runpy, sys
sys.modules["certifi"] = None
sys.platform = "darwin"
runpy.run_path(sys.argv[1], run_name="__main__")
print(os.environ.get("SSL_CERT_FILE", "<unset>"))
"""
    result = subprocess.run(
        [sys.executable, "-I", "-c", code, str(HOOK)],
        env=env,
        text=True,
        capture_output=True,
        timeout=15,
    )
    assert result.returncode == 0 and not result.stderr
    assert result.stdout.strip() == "<unset>"


@pytest.mark.parametrize("platform", ["linux", "win32"])
def test_runtime_hook_leaves_other_platforms_untouched(tmp_path, platform):
    result = _hook(platform, tmp_path / "missing.pem")
    assert result.returncode == 0 and not result.stderr
    assert result.stdout.strip() == "<unset>"


def test_build_declares_and_wires_certificate_hook():
    dependencies = tomllib.loads(PROJECT.read_text(encoding="utf-8"))["project"]["dependencies"]
    assert any(dep.startswith("certifi") for dep in dependencies)
    build = BUILD.read_text(encoding="utf-8")
    assert '"--runtime-hook", certHook' in build
    assert '"rthook_certs.py"' in build
    assert '"--collect-data", "certifi"' in build
    assert "certifi.where()" in build
