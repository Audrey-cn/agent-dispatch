"""Replay the predeclared accounting fixtures through the journal and CLI, fully offline."""

import io
import json
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory

from agent_dispatch.cli import main
from agent_dispatch.forecast import record
from agent_dispatch.queue import Queue, digest

# Inputs are external and host estimates, external reading, two host readings, success.
# Each expected tuple is fixed independently of the forecast implementation.
CASES = [
    ((145, 90, 128, 57, 24, 1), (235, -17, 209, -26)),
    ((330, 67, 346, 30, 12, 1), (397, 16, 388, -9)),
    ((280, 63, 240, 50, 19, 1), (343, -40, 309, -34)),
    ((80, 25, 99, 13, 9, 0), (105, 19, 121, None)),
    ((145, 33, 185, 47, 25, 1), (178, 40, 257, 79)),
    ((305, 48, 242, 41, 24, 1), (353, -63, 307, -46)),
    ((125, 94, 120, None, None, 1), (219, -5, None, None)),
    ((254, 88, 255, 60, 31, 1), (342, 1, 346, 4)),
    ((211, 19, None, 20, 12, 0), (230, None, None, None)),
    ((130, 64, 161, 35, 11, 1), (194, 31, 207, 13)),
    # The final four rows were set aside from the calibration group.
    ((408, 90, 461, 0, 37, 1), (498, 53, 498, 0)),
    ((388, 74, 366, None, None, 0), (462, -22, None, None)),
    ((503, 62, None, 15, 7, 1), (565, None, None, None)),
    ((117, 29, 0, 0, 0, 0), (146, -117, 0, None)),
]
FIELDS = (
    "estimated_total_tokens",
    "external_tokens_delta",
    "measured_tokens",
    "total_tokens_delta",
)


def run():
    with TemporaryDirectory() as d:
        q = Queue(Path(d) / "vectors.db")
        for i, ((external, host, actual, coord, review, passed), expected) in enumerate(CASES):
            key = digest(f"fixture-{i}")
            record(
                q,
                plan_sha=key,
                cohort=digest("sample"),
                state="accepted" if passed else "failed",
                raw_external_tokens=external,
                estimated_external_tokens=external,
                estimated_main_tokens=host,
                actual_external_tokens=actual,
                attempts=1,
                failed_attempts=1 - passed,
                repairs=0,
                takeovers=0,
            )
            args = ["--db", str(q.path), "forecast", key]
            if coord is not None:
                args += ["--coordination-tokens", str(coord), "--acceptance-tokens", str(review)]
            with redirect_stdout(io.StringIO()) as out:
                rc = main(args)
            row = json.loads(out.getvalue())
            if rc or tuple(row[k] for k in FIELDS) != expected or row["savings_verified"]:
                raise RuntimeError(f"bad_fixture_{i}")
    return dict(checked=len(CASES), fields=len(FIELDS), model_calls=0)


if __name__ == "__main__":
    print(json.dumps(run()))
