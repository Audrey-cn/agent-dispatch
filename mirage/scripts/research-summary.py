"""Offline handoff to Feedback Lab. No auto-discovery of reports or profiles."""
import json
import sys
from pathlib import Path

from feedback_lab.contribution import Question, summarize


def read_report(filename: str) -> bytes:
    with open(filename, "rb") as stream:
        return stream.read(1025)  # Reject overlong files in Feedback Lab, without loading them.


def main(files: list[str]) -> int:
    study = files[:1] == ["--dispatch"]
    if study:
        files = files[1:]
    if not 1 <= len(files) <= 4096:
        raise ValueError("expected_1_to_4096_reports")
    declaration = "dispatch-research-question.json" if study else "research-question.json"
    path = Path(__file__).resolve().parents[1] / "apps/desktop/src" / declaration
    question = Question(**json.loads(path.read_text(encoding="utf-8")))
    result = summarize(question, (read_report(name) for name in files))
    print(json.dumps(result, sort_keys=True))
    return 0 if result["decision"] == "investigate_only" else 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError) as exc:
        print("Could not verify report batch:", "read_error" if isinstance(exc, OSError) else exc, file=sys.stderr)
        sys.exit(2)
