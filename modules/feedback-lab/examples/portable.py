"""Offline integration using two fictional products and isolated consent stores."""

from __future__ import annotations

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from feedback_lab.contribution import WEEK, Lab, Observation, Question, Window, summarize
from feedback_lab.review import evaluate, verify_review

QUESTION = Question("image-exporter", "export_failed", 1, "Share weekly export failure bands.")
OTHER = Question("image-viewer", "open_failed", 1, "Share weekly file open failure bands.")
START = 3000 * WEEK
SCOPE = "f" * 64  # Fictional local scope, never added to a report.


class ExportSource:
    """The host stores only the observations from its own enrolled export events."""

    def __init__(self) -> None:
        self.events: list[Observation] = []

    def record(self, scope: str, epoch: str, seq: int, at: int, failed: bool) -> None:
        self.events.append(Observation(scope, epoch, f"local-{seq}", at, failed))

    def __call__(self, window: Window) -> list[Observation]:
        return [r for r in self.events if window.start <= r.occurred_at < window.end]


def simulate(path: Path, failures: int) -> tuple[dict[str, Any], bytes, bool]:
    now = START - 1

    def clock() -> float:
        return now

    app = Lab(path, QUESTION, SCOPE, clock=clock)
    viewer = Lab(path, OTHER, SCOPE, clock=clock)
    grant = app.choose(enabled=True)  # Simulated explicit opt-in, only in a fresh temporary store.
    source = ExportSource()
    for seq in range(20):
        now = START + seq
        source.record(SCOPE, grant["epoch"], seq, now, failed=seq < failures)
    now = START + WEEK
    preview = app.preview(source)
    staged = app.stage(source)
    if {k: v for k, v in staged["report"].items() if k != "report_id"} != preview:
        raise RuntimeError("preview_changed")
    payload = app.take(expected_sha256=staged["sha256"])
    viewer_enabled = viewer.status()["enabled"]
    app.choose(enabled=False)
    return preview, payload, viewer_enabled


def main() -> None:
    # One completed period per installation. A redelivered payload is counted only once.
    with TemporaryDirectory() as root:
        samples = [simulate(Path(root) / f"{i}.db", 6 if i < 10 else 12) for i in range(20)]
    reports = [raw for _, raw, _ in samples]
    summary = summarize(QUESTION, [*reports, reports[0]])

    # Research evidence is a separate input. A community signal cannot authorize release.
    evidence = json.loads(Path(__file__).with_name("review.json").read_text(encoding="utf-8"))
    review = evaluate(evidence)
    try:
        verify_review(evidence, evidence["candidate_sha256"])
    except ValueError as exc:
        if str(exc) != "review_not_eligible":
            raise
    else:
        raise RuntimeError("synthetic_review_unexpectedly_eligible")
    print(
        json.dumps(
            dict(
                synthetic=True,
                preview=samples[0][0],
                other_app_enabled=any(enabled for _, _, enabled in samples),
                summary=summary,
                review=review,
                handoff_blocked=True,
            ),
            sort_keys=True,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
