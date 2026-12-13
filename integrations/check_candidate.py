"""Offline consistency checks for a locally built source archive and its wheel."""

import argparse
import base64
import csv
import hashlib
import io
import json
import stat
import tomllib
from email.parser import BytesParser
from pathlib import Path, PurePosixPath
from zipfile import ZipFile


def require(value, error):
    if not value:
        raise ValueError(error)


def contents(path):
    members = {}
    seen = set()
    with ZipFile(path) as archive:
        entries = archive.infolist()
        require(len(entries) <= 4096 and sum(x.file_size for x in entries) <= 64 << 20, "size")
        for item in entries:
            name = item.filename
            key = PurePosixPath(name)
            require(
                not key.is_absolute()
                and not set(key.parts) & {"..", ".git", ".venv", ".agent-dispatch", "__pycache__"}
                and not name.endswith((".pyc", ".sqlite3", ".db", ".pem", ".key", ".env"))
                and "\\" not in name
                and ":" not in name
                and str(key) == name.removesuffix("/")
                and stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG, stat.S_IFDIR)
                and str(key).casefold() not in seen,
                "unsafe_archive_member",
            )
            seen.add(str(key).casefold())
            if not item.is_dir():
                members[name] = archive.read(item)
    return members


def check(archive, wheel):
    source = contents(archive)
    packaged = contents(wheel)
    prefix = "agent-dispatch/"
    require(all(k.startswith(prefix) for k in source), "source_prefix")
    desktop_files = {
        "integrations/mirage_worker.py",
        "tests/test_mirage_worker.py",
        ".github/workflows/mirage.yml",
        ".github/workflows/release-mirage.yml",
    }
    for path in source:
        name = path.removeprefix(prefix)
        require(not name.startswith("mirage/") and name not in desktop_files, "desktop_payload")
        require(not name.startswith(".log/") or name == ".log/changes.log", "local_log")
    metadata = tomllib.loads(source[prefix + "pyproject.toml"].decode())["project"]
    version = metadata["version"]
    require(metadata["name"] == "agent-dispatch", "project")
    info = f"agent_dispatch-{version}.dist-info/"
    require(wheel.name == f"agent_dispatch-{version}-py3-none-any.whl", "wheel_name")
    meta = BytesParser().parsebytes(packaged[info + "METADATA"])
    require(
        meta.get_all("Name") == [metadata["name"]]
        and meta.get_all("Version") == [version]
        and meta.get_all("Requires-Python") == [metadata["requires-python"]]
        and meta.get_payload(decode=True) == source[prefix + "README.md"],
        "metadata",
    )
    required = {"METADATA", "WHEEL", "RECORD", "entry_points.txt"}
    require({k.removeprefix(info) for k in packaged if k.startswith(info)} == required, "dist_info")
    require(
        metadata["scripts"] == {"agent-dispatch": "agent_dispatch.cli:main"}
        and packaged[info + "entry_points.txt"].splitlines()
        == [b"[console_scripts]", b"agent-dispatch = agent_dispatch.cli:main"],
        "entry_point",
    )
    expected = {}
    for src, pkg in (("src/", "agent_dispatch/"), ("modules/feedback-lab/src/", "feedback_lab/")):
        files = {
            k.removeprefix(prefix + src): v
            for k, v in source.items()
            if k.startswith(prefix + src + pkg)
        }
        require(pkg + "__init__.py" in files, "package_missing")
        expected.update(files)
    require(all(k in expected or k.startswith(info) for k in packaged), "unexpected_file")
    require(all(packaged.get(k) == v for k, v in expected.items()), "source_mismatch")
    require("agent_dispatch/skills/agent-dispatch/SKILL.md" in packaged, "missing_skill")
    record = info + "RECORD"
    rows = list(csv.reader(io.StringIO(packaged[record].decode())))
    require(
        len(rows) == len(packaged) and set(row[0] for row in rows) == packaged.keys(),
        "record_index",
    )
    for name, tag, size in rows:
        if name == record:
            require(not tag and not size, "record_self")
            continue
        body = packaged[name]
        actual = base64.urlsafe_b64encode(hashlib.sha256(body).digest()).rstrip(b"=").decode()
        require(tag == "sha256=" + actual and size == str(len(body)), "record_checksum")
    return dict(
        version=version,
        source_files=len(source),
        wheel_files=len(packaged),
        matched_payloads=len(expected),
        verified_records=len(rows) - 1,
        source_sha256=hashlib.sha256(archive.read_bytes()).hexdigest(),
        wheel_sha256=hashlib.sha256(wheel.read_bytes()).hexdigest(),
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("archive", type=Path)
    cli.add_argument("wheel", type=Path)
    opts = cli.parse_args()
    print(json.dumps(check(opts.archive, opts.wheel), indent=2))
