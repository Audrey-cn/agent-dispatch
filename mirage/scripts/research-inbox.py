"""Private Mirage receiver. Run under Python 3.11 -I with feedback-lab==0.2.0.

The script and declaration live in a dedicated 0700 directory. Run purge at
each UTC week boundary as well as on startup. All commands expire whole weeks
28 days after the reporting window closes, independent of file timestamps.
"""
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import time
from importlib.metadata import version
from pathlib import Path


def private_directory(path: Path) -> None:
    info = path.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.geteuid()
        or stat.S_IMODE(info.st_mode) != 0o700
    ):
        raise ValueError()


def read_question(root: Path):
    from feedback_lab.contribution import Question

    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(root / "research-delivery-question.json", flags), "rb") as f:
        info = os.fstat(f.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != os.geteuid()
            or info.st_mode & 0o022
        ):
            raise ValueError()
        return Question(**json.load(f))


def receive(root: Path, action: str, raw: bytes) -> dict:
    from feedback_lab.contribution import WEEK
    from feedback_lab.inbox import ingest, inspect

    if version("feedback-lab") != "0.2.0" or action not in {"status", "ingest", "purge", "clear"}:
        raise ValueError()
    # Deletion happens outside Feedback Lab's own path checks. Reject linked
    # ancestors too, except for macOS system aliases of /private/tmp and /private/var.
    canonical = root.resolve(strict=True)
    if canonical != root and not (
        sys.platform == "darwin"
        and root.parts[1:2] in (("tmp",), ("var",))
        and canonical == Path("/private") / root.relative_to("/")
    ):
        raise ValueError()
    private_directory(root)
    question = read_question(root)
    directory = root / "inbox"
    directory.mkdir(mode=0o700, exist_ok=True)
    private_directory(directory)
    # Lock the stable directory inode, never a weekly file replaced by the library.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        if not os.path.samestat(os.fstat(fd), directory.lstat()):
            raise ValueError()
        closed = int(time.time()) // WEEK - 1
        prefix = f"mirage-{question.policy}-"
        pattern = re.compile(rf"{prefix}(0|[1-9][0-9]{{0,9}})\.inbox")
        owned = {}
        for name in os.listdir(fd):
            # A crashed writer can leave a staged file. Never break a library lock.
            if name == ".feedback-lab-writing":
                raise ValueError()
            match = pattern.fullmatch(name)
            if not match or int(match[1]) > 2**31:
                continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o600
            ):
                raise ValueError()
            owned[int(match[1])] = name

        # At the boundary, closed - 4 ended exactly four weeks ago. Neither a
        # later arrival nor replay can extend its life. Expire even damaged files.
        retained = {}
        for period, name in owned.items():
            if action == "clear" or period <= closed - 4:
                os.unlink(name, dir_fd=fd)
            else:
                retained[period] = directory / name

        latest = None
        for period in sorted(retained):
            latest = inspect(question, retained[period])["summary"]
            if latest["period"] != period or period > closed:
                raise ValueError()

        if action == "ingest":
            # Check the allowed period BEFORE ingest can create this week's file.
            # Feedback Lab enforces canonical bytes, schema, limits and replay rules.
            if not 0 < len(raw) <= 1024 or json.loads(raw)["period"] != closed:
                raise ValueError()
            path = directory / f"{prefix}{closed}.inbox"
            latest = ingest(question, path, [raw])["summary"]

        result = {
            "ok": True,
            "hasReports": latest is not None,
            "decision": latest["decision"] if latest else "empty",
            "period": latest["period"] if latest else None,
            "shareByBand": latest["share_by_band"] if latest else {},
        }
        if action == "ingest":
            result["digest"] = hashlib.sha256(raw).hexdigest()
        return result
    finally:
        os.close(fd)


def main() -> None:
    os.umask(0o077)
    if len(sys.argv) != 2:
        raise ValueError()
    action = sys.argv[1]
    # Read before taking the lock. A slow uploader cannot block status or purge.
    raw = sys.stdin.buffer.read(1025) if action == "ingest" else b""
    result = receive(Path(__file__).absolute().parent, action, raw)
    os.write(1, json.dumps(result, separators=(",", ":")).encode("ascii"))


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt):
        os.write(2, b"research_inbox_error\n")
        sys.exit(2)
