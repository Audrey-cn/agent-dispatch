"""Run with the receiver's Python 3.11 -I environment. All fixtures are synthetic."""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

from feedback_lab.contribution import WEEK, Question
from feedback_lab.inbox import ingest, inspect


EMPTY = {"ok": True, "hasReports": False, "decision": "empty", "period": None, "shareByBand": {}}


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.script = self.root / "ingest.py"
        shutil.copyfile(Path(__file__).with_name("research-inbox.py"), self.script)
        self.declaration = self.root / "research-delivery-question.json"
        test = dict(app="fixture", metric="example", revision=1, notice="合成测试")
        self.question = Question(**test)
        self.declaration.write_text(json.dumps(test), encoding="utf-8")
        self.folder = self.root / "inbox"
        self.period = int(time.time()) // WEEK - 1

    def path(self, period):
        return self.folder / f"mirage-{self.question.policy}-{period}.inbox"

    def report(self, i=1, **changes):
        fields = dict(
            self.question.public(), period=self.period, report_id=f"{i:032x}",
            size="20-49", rate="20-39%" if i < 6 else "60-79%",
        )
        fields.update(changes)
        return json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()

    def cli(self, action, raw=b"", *, rejected=False, at=None):
        command = [sys.executable, "-I"]
        if at is not None:
            # Control time only in the isolated test process. No receiver override.
            command += ["-c", (
                "import sys,runpy,time; time.time=lambda: " + str(at) +
                "; sys.argv=sys.argv[1:]; runpy.run_path(sys.argv[0],run_name='__main__')"
            )]
        command += [str(self.script), action]
        p = subprocess.run(command, input=raw, capture_output=True, cwd=self.root, timeout=15)
        if rejected:
            self.assertEqual((p.returncode, p.stdout, p.stderr), (2, b"", b"research_inbox_error\n"))
            return
        self.assertEqual((p.returncode, p.stderr), (0, b""))
        result = json.loads(p.stdout)
        self.assertEqual(p.stdout, json.dumps(result, separators=(",", ":")).encode())
        self.assertEqual(result.keys(), EMPTY.keys() | ({"digest"} if action == "ingest" else set()))
        if action == "ingest":
            self.assertEqual(result["digest"], hashlib.sha256(raw).hexdigest())
        return result

    def test_read_only_input_and_empty_response(self):
        for action in ("status", "purge", "clear"):
            # Hold stdin open; commands without reports must not wait for EOF.
            with subprocess.Popen(
                [sys.executable, "-I", str(self.script), action],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            ) as p:
                try:
                    self.assertEqual(p.wait(timeout=5), 0)
                    self.assertEqual(json.load(p.stdout), EMPTY)
                    self.assertEqual(p.stderr.read(), b"")
                finally:
                    if p.poll() is None:
                        p.kill()
        self.assertEqual(self.folder.stat().st_mode & 0o777, 0o700)
        self.assertFalse(list(self.folder.iterdir()))

    def test_canonical_input_only_and_no_diagnostics_containing_user_data(self):
        report = self.report()
        for invalid in (
            b"", report + b"\n", b" " + report, report + b" " * 1024,
            b'{"private input":', b"\xff", self.report(period=self.period - 1),
            self.report(period=self.period + 1), self.report(period=float(self.period)),
            self.report(policy_sha256="0" * 64), self.report(unknown="private input"),
            self.report(report_id="not-an-id"), self.report(rate="42%"),
        ):
            self.cli("ingest", invalid, rejected=True)
        self.cli("unknown", rejected=True)
        self.assertEqual(self.cli("status"), EMPTY)
        self.assertFalse(list(self.folder.iterdir()))

    def test_duplicate_conflict_and_threshold(self):
        report = self.report()
        first = self.cli("ingest", report)
        path = self.path(self.period)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        saved = path.read_bytes()
        self.assertNotIn(json.loads(report)["report_id"].encode(), saved)
        self.assertEqual(self.cli("ingest", report), first)
        self.cli("ingest", self.report(rate="80-99%"), rejected=True)
        self.assertEqual(path.read_bytes(), saved)
        expected = dict(EMPTY, hasReports=True, decision="insufficient_evidence", period=self.period)
        self.assertEqual(self.cli("status"), expected)
        ingest(self.question, path, [self.report(i) for i in range(19)])
        self.assertEqual(self.cli("status"), expected)
        summary = self.cli("ingest", self.report(19))
        self.assertEqual(summary["decision"], "investigate_only")
        self.assertEqual(summary["shareByBand"], inspect(self.question, path)["summary"]["share_by_band"])
        self.assertEqual(summary["shareByBand"]["20-39%"], "20-39%")
        self.assertEqual(summary["shareByBand"]["0-19%"], "suppressed")
        self.assertEqual(self.cli("status")["shareByBand"], summary["shareByBand"])

    def test_concurrency_and_maximum(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda i: self.cli("ingest", self.report(i)), [*range(20), 0, 2]))
        self.assertEqual(results[0]["digest"], results[-2]["digest"])
        path = self.path(self.period)
        self.assertEqual(inspect(self.question, path)["summary"]["reports"], 20)
        ingest(self.question, path, (self.report(i) for i in range(20, 4096)))
        self.cli("ingest", self.report(4096), rejected=True)
        self.cli("ingest", self.report(0))
        self.assertEqual(inspect(self.question, path)["summary"]["reports"], 4096)

    def test_week_boundary_latest_period_and_fixed_expiry(self):
        end = (self.period + 1) * WEEK
        self.cli("ingest", self.report(), at=end - 1, rejected=True)
        self.cli("ingest", self.report(), at=end)
        path = self.path(self.period)
        self.cli("ingest", self.report(2), at=end + WEEK - 1)
        self.cli("ingest", self.report(), at=end + WEEK, rejected=True)
        ingest(self.question, path, [self.report(i) for i in range(20)])
        self.assertEqual(self.cli("status", at=end + WEEK)["decision"], "investigate_only")
        result = self.cli("ingest", self.report(period=self.period + 1), at=end + WEEK)
        self.assertEqual(result["decision"], "insufficient_evidence")
        self.assertEqual(result["period"], self.period + 1)
        self.assertEqual(result["shareByBand"], {})
        os.utime(path, (end + 6 * WEEK,) * 2)
        self.cli("purge", at=end + 4 * WEEK - 1)
        self.assertTrue(path.exists())
        self.assertEqual(self.cli("status", at=end + 4 * WEEK)["period"], self.period + 1)
        self.assertFalse(path.exists())
        self.assertEqual(self.cli("purge", at=end + 5 * WEEK), EMPTY)

    def test_clear_and_purge_do_not_touch_unrelated_files_or_break_stale_locks(self):
        self.cli("ingest", self.report())
        owned = self.path(self.period)
        unrelated = [self.folder / "other.inbox", self.folder / (owned.name + ".bak"), self.root / "private"]
        for path in unrelated:
            path.write_bytes(b"untouched")
        lock = self.folder / ".feedback-lab-writing"
        lock.mkdir(mode=0o700)
        self.cli("clear", rejected=True)
        self.assertTrue(owned.exists() and lock.is_dir())
        lock.rmdir()
        owned.write_bytes(b"damaged")
        self.cli("status", rejected=True)
        self.cli("ingest", self.report(), rejected=True)
        self.assertEqual(owned.read_bytes(), b"damaged")
        self.assertEqual(self.cli("clear"), EMPTY)
        self.assertFalse(owned.exists())
        self.cli("ingest", self.report())
        owned.write_bytes(b"damaged")
        self.assertEqual(self.cli("purge", at=(self.period + 5) * WEEK), EMPTY)
        for path in unrelated:
            self.assertEqual(path.read_bytes(), b"untouched")

    def test_unsafe_permissions_and_links_fail_closed(self):
        self.root.chmod(0o750)
        self.cli("status", rejected=True)
        self.root.chmod(0o700)
        self.folder.symlink_to(self.root, target_is_directory=True)
        self.cli("ingest", self.report(), rejected=True)
        self.folder.unlink()
        self.folder.mkdir(mode=0o700)
        self.folder.chmod(0o755)
        self.cli("clear", rejected=True)
        self.folder.chmod(0o700)
        victim = self.root / "unrelated"
        victim.write_bytes(b"preserved")
        victim.chmod(0o600)
        path = self.path(self.period)
        for link in (path.symlink_to, path.hardlink_to):
            link(victim)
            self.cli("clear", rejected=True)
            self.assertTrue(path.exists())
            path.unlink()
        self.assertEqual(victim.read_bytes(), b"preserved")

    def test_clear_through_a_linked_ancestor_cannot_delete_data(self):
        self.cli("ingest", self.report())
        alias = self.root / "alias"
        alias.symlink_to(self.root.parent, target_is_directory=True)
        self.script = alias / self.root.name / self.script.name
        self.cli("clear", rejected=True)
        self.assertTrue(self.path(self.period).exists())


if __name__ == "__main__":
    unittest.main()
