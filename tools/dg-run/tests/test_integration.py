"""The repository copy behaves like the installed release against the current runner.

Runs only with DG_RUN_INTEGRATION=1 on a machine with an installed release and SSH access to the runner.
DG_RUN_INSTALLED names the installed release directory (default: the current release under
~/.local/share/dg-run). The repository copy gets the installed release's `origin` and `runner.json`. For a
release older than runner.json it gets the SSH alias from DG_RUN_SSH or
~/.config/delegatus/gate-runner.json, and the host identity the runner reports itself.
Nothing is installed: the copy runs from a temporary directory.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]
PROJECT = "dgrun-selftest"
ENABLED = os.environ.get("DG_RUN_INTEGRATION") == "1"
QUEUE = 10800  # a busy light queue must not turn the comparison into a queue timeout


def receipts(stderr):
    rows = [json.loads(line) for line in stderr.splitlines() if line.startswith("{")]
    for row in rows:
        row.pop("elapsed", None)
    return rows


@unittest.skipUnless(ENABLED, "set DG_RUN_INTEGRATION=1 to run against the current runner")
class InstalledAndRepositoryCopiesAgree(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        cls.installed = Path(os.environ.get("DG_RUN_INSTALLED", "~/.local/share/dg-run/current")).expanduser().resolve()
        cls.project = root / "project"
        cls.project.mkdir()
        # Both copies must accept it: the installed one may not know --outside-git yet.
        subprocess.run(["git", "init", "-q", str(cls.project)], check=True)
        (cls.project / "selftest.txt").write_text("dg-run self test\n")
        status = cls.dg(cls.installed, "status")
        assert status.returncode == 0, status.stderr
        cls.copy = root / "release"
        cls.copy.mkdir()
        for name in ("dg-run", "snapshot.py", "wire.py"):
            shutil.copy2(SOURCE / name, cls.copy / name)
        shutil.copy2(cls.installed / "origin", cls.copy / "origin")
        if (cls.installed / "runner.json").exists():
            shutil.copy2(cls.installed / "runner.json", cls.copy / "runner.json")
        else:
            alias = os.environ.get("DG_RUN_SSH") or json.loads(
                Path("~/.config/delegatus/gate-runner.json").expanduser().read_text())["ssh"]
            (cls.copy / "runner.json").write_text(json.dumps({"ssh": alias, "host": receipts(status.stderr)[-1]["host"]}))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    @classmethod
    def dg(cls, release, *argv):
        return subprocess.run([sys.executable, "-IB", str(release / "dg-run"), "--json", "-p", PROJECT, "-C", str(cls.project), *argv],
                              capture_output=True, text=True, timeout=QUEUE + 3600 + 300)

    def compare(self, *argv):
        installed, copy = self.dg(self.installed, *argv), self.dg(self.copy, *argv)
        self.assertEqual((installed.returncode, copy.returncode), (0, 0), installed.stderr + copy.stderr)
        before, after = receipts(installed.stderr), receipts(copy.stderr)
        # Queue waits may add progress receipts; the final receipt carries the same fields.
        self.assertEqual(sorted(before[-1]), sorted(after[-1]))
        for field in ("host", "project", "tree", "action", "exit"):
            self.assertEqual(before[-1].get(field), after[-1].get(field), field)
        return before, after

    def test_status(self):
        before, _ = self.compare("status")
        self.assertEqual(before[-1]["action"], "status")

    def test_light_true(self):
        before, after = self.compare("--light", "--queue-timeout", str(QUEUE), "--", "true")
        self.assertEqual((before[-1]["exit"], before[-1]["profile"]), (0, "light"))
        self.assertNotEqual(before[-1]["id"], after[-1]["id"])


if __name__ == "__main__":
    unittest.main()
