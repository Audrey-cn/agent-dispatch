"""Opt-in offline contract test using a trusted Mirage checkout and Node >=22.13."""

import argparse
import hashlib
import io
import json
import shutil
import subprocess
import tempfile
import time
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from agent_dispatch.cli import main as dispatch

SOURCES = ("config/atomic.ts", "inspector/usage-stats.ts")


def generate(checkout: Path, root: Path, mode: str) -> dict[str, str]:
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node >=22.13 required")
    hashes = {}
    for name in SOURCES:
        source = checkout / "packages/core/src" / name
        if not source.is_file() or source.is_symlink():
            raise RuntimeError(f"missing Mirage source {name}")
        raw = source.read_bytes()
        hashes[name] = hashlib.sha256(raw).hexdigest()
        (root / name).parent.mkdir()
        (root / name).write_bytes(raw)
    # Trusted code only. Node's permission model disables the fchmod that
    # Mirage's real atomic writer needs, even in a writable directory.
    result = subprocess.run(
        [node, "--input-type=module", "-", mode],
        cwd=root,
        input=Path(__file__).with_suffix(".mjs").read_bytes(),
        env={"TZ": "UTC", "HOME": str(root), "TMPDIR": str(root), "MIRAGE_FIXTURE_DIR": str(root)},
        capture_output=True,
        timeout=20,
    )
    if result.returncode:
        raise RuntimeError(f"Mirage {mode} contract failed. Check source revision and Node >=22.13")
    return hashes


def check(root: Path, name: str, groups: dict[str, object]) -> None:
    path = root / name
    before = path.read_bytes()
    out, err = io.StringIO(), io.StringIO()
    args = ["--db", str(root / "unused.db"), "feedback-preview", "--mirage-stats", str(path)]
    with redirect_stdout(out), redirect_stderr(err):
        status = dispatch(args)
    if (
        status
        or err.getvalue()
        or json.loads(out.getvalue())
        != {
            "schema": "agent-dispatch.feedback/v1",
            "source": "mirage",
            "local_only": True,
            "groups": groups,
        }
    ):
        raise RuntimeError(f"unexpected preview for {name}")
    if path.read_bytes() != before or (root / "unused.db").exists():
        raise RuntimeError("preview altered input or created queue")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mirage-root", type=Path, required=True)
    parser.add_argument("--legacy", action="store_true", help="expect v1 without outcomes")
    args = parser.parse_args()
    mode = "legacy" if args.legacy else "outcomes"
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp).resolve()
        hashes = generate(args.mirage_root, root, mode)
        check(root, "small.json", {})
        for name, rate in (("legacy.json", "suppressed"), ("partial.json", "20-39%")):
            check(
                root,
                name,
                {
                    "gateway_requests": {
                        "sample_band": "20-49",
                        "rates": {"http_errors": rate},
                    }
                },
            )
        if not args.legacy:
            # Separate denominators: 70 requests, 40 observed outcomes, 20 rescues.
            check(
                root,
                "fixture/usage-stats.json",
                {
                    "gateway_requests": {
                        "sample_band": "50-99",
                        "rates": {"http_errors": "0-19%"},
                    },
                    "observed_outcomes": {
                        "sample_band": "20-49",
                        "rates": {
                            "rate_limited": "40-59%",
                            "cooldown_skipped": "suppressed",
                            "tool_result_requests": "60-79%",
                            "unconfirmed": "20-39%",
                            "rescue_attempts": "40-59%",
                        },
                    },
                    "rescue_attempts": {
                        "sample_band": "20-49",
                        "rates": {"rescue_failed": "40-59%", "rescue_slow": "20-39%"},
                    },
                },
            )
    print(
        json.dumps(
            {
                "synthetic": True,
                "contract": mode,
                "passed": 3 if args.legacy else 4,
                "source_sha256": hashes,
                "elapsed_seconds": round(time.monotonic() - start, 3),
            }
        )
    )


if __name__ == "__main__":
    main()
