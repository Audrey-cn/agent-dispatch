"""Offline maintainer tool for signing a reviewed starter pack with a private key file."""

import argparse
import hashlib
import json
import os
import stat
import sys
import time
from pathlib import Path
from typing import NoReturn

from agent_dispatch.pack_release import public_key, sign_release, verify_release
from agent_dispatch.pack_store import read_pack
from agent_dispatch.private_files import write_bytes


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        # A maintainer might accidentally paste a private value or pass an invalid path.
        raise ValueError("invalid_sign_arguments")


def _read_secret(path: Path) -> bytes:
    """Validate owner, mode and file identity on the descriptor before reading."""
    if os.name != "posix":
        raise ValueError("unsupported_platform")
    try:
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode):
            raise ValueError
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_NOCTTY", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            opened = os.fstat(stream.fileno())
            if (
                not os.path.samestat(before, opened)
                or not stat.S_ISREG(opened.st_mode)
                or opened.st_nlink != 1
                or opened.st_uid != os.geteuid()
                or stat.S_IMODE(opened.st_mode) not in (0o400, 0o600)
                or opened.st_size != 32
            ):
                raise ValueError
            secret = stream.read(33)
            after = os.fstat(stream.fileno())
            if (
                len(secret) != 32
                or after.st_ctime_ns != opened.st_ctime_ns
                or after.st_mtime_ns != opened.st_mtime_ns
                or after.st_size != opened.st_size
                or after.st_nlink != 1
            ):
                raise ValueError
            return secret
    except (OSError, ValueError):
        raise ValueError("invalid_signing_key_file") from None


def main(argv: list[str] | None = None) -> int:
    parser = _Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("pack", type=Path, help="已审查的 starter 包")
    parser.add_argument(
        "--key-file", required=True, type=Path, help="32 字节 Ed25519 原始私钥，权限 0400 或 0600"
    )
    parser.add_argument("--review-evidence", type=Path, help="配对评估原文，与两个核对摘要一起提供")
    parser.add_argument("--if-plan", help="预先批准的评估计划摘要")
    parser.add_argument("--if-evidence", help="已复核的评估证据摘要")
    parser.add_argument("--issued", type=int, help="签发时间，Unix 秒，默认当前时间")
    parser.add_argument(
        "--expires", type=int, required=True, help="失效时间，Unix 秒，有效期最多 31 天"
    )
    parser.add_argument("--output", type=Path, required=True, help="写入新文件，拒绝覆盖")
    try:
        args = parser.parse_args(argv)
        issued = args.issued if args.issued is not None else int(time.time())
        payload = read_pack(args.pack)
        review = None
        fields = (args.review_evidence, args.if_plan, args.if_evidence)
        if any(x is not None for x in fields):
            if not all(fields):
                raise ValueError("incomplete_release_review")
            from agent_dispatch.research import read_evaluation
            from agent_dispatch.research_pack import review_pack_bytes

            review = review_pack_bytes(
                read_evaluation(args.review_evidence), payload, plan_sha256=args.if_plan
            )
            if review["evidence_sha256"] != args.if_evidence:
                raise ValueError("review_evidence_mismatch")
        secret = _read_secret(args.key_file)
        raw = sign_release(payload, secret, issued=issued, expires=args.expires)
        public = public_key(secret)
        release = verify_release(raw, public, now=issued)
        write_bytes(args.output, raw)
    except (OSError, ValueError) as exc:
        error = "storage_unavailable" if isinstance(exc, OSError) else str(exc)
        print(json.dumps({"error": error}), file=sys.stderr)
        return 2
    print(
        json.dumps(
            {
                **(
                    {
                        "reviewed_evidence_sha256": review["evidence_sha256"],
                        "plan_sha256": review["plan_sha256"],
                    }
                    if review
                    else {}
                ),
                "public_key": public,
                "public_key_sha256": hashlib.sha256(bytes.fromhex(public)).hexdigest(),
                "pack_sha256": release.pack.sha256,
                "revision": release.pack.revision,
                "issued": release.issued,
                "expires": release.expires,
            }
        )
    )
    return 0


if __name__ == "__main__":
    # This standalone tool uses Ed25519 only. Do not probe optional legacy
    # ciphers or write their loader warnings into the JSON error stream.
    os.environ.setdefault("CRYPTOGRAPHY_OPENSSL_NO_LEGACY", "1")
    raise SystemExit(main())
