"""Create private JSON files without overwriting an existing operator profile."""

import json
import os
from contextlib import suppress
from pathlib import Path


def encode_json(data: object) -> bytes:
    return json.dumps(
        data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode()


def write_new(path: Path, data: object) -> None:
    encoded = encode_json(data)
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise ValueError("output_exists") from None
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(encoded)
    except BaseException:
        with suppress(OSError):
            path.unlink()
        raise


def write_directory(directory: Path, files: dict[str, object]) -> None:
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("output_exists") from None
    created: list[Path] = []
    try:
        for name, data in files.items():
            path = directory / name
            write_new(path, data)
            created.append(path)
    except BaseException:
        for path in created:
            with suppress(OSError):
                path.unlink()
        with suppress(OSError):
            directory.rmdir()
        raise
