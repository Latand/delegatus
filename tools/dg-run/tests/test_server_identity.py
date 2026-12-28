"""The runner reads its expected host and service account from runner.json beside serve.py."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SOURCE))
from wire import receive  # noqa: E402

PROBE = """
import json, runpy
names = runpy.run_path({path!r}, run_name="not_main")
print(json.dumps([names["HOST"], names["ACCOUNT"]]))
"""


def read_events(data):
    stream, events = io.BytesIO(data), []
    while stream.tell() < len(data):
        tag, payload = receive(stream)
        events.append((tag, json.loads(payload)))
    return events


class ServerIdentity(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.release = Path(tmp.name) / "release"
        self.release.mkdir()
        for name in ("serve.py", "wire.py"):
            shutil.copy2(SOURCE / name, self.release / name)
        self.home = Path(tmp.name) / "home"
        self.home.mkdir()

    def env(self):
        return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.home), "LANG": "C.UTF-8"}

    def write(self, content):
        (self.release / "runner.json").write_text(content if isinstance(content, str) else json.dumps(content))

    def load(self):
        code = PROBE.format(path=str(self.release / "serve.py"))
        return subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, env=self.env(), timeout=60)

    def test_identity_comes_from_runner_json(self):
        self.write({"host": "test-runner-host", "account": "test-account"})
        done = self.load()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), ["test-runner-host", "test-account"])

    def disk(self):
        code = PROBE.replace('print(json.dumps([names["HOST"], names["ACCOUNT"]]))',
                             'print(json.dumps([names["MIN_FREE"], names["IDLE_HOURS"]]))').format(path=str(self.release / "serve.py"))
        return subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, env=self.env(), timeout=60)

    def test_disk_defaults_and_overrides(self):
        self.write({"host": "h", "account": "a"})
        done = self.disk()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), [32 * 1024**3, 6])
        self.write({"host": "h", "account": "a", "min_free_gib": 120, "idle_hours": 48})
        done = self.disk()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), [120 * 1024**3, 48])

    def test_missing_or_invalid_identity_stops_at_import(self):
        cases = {
            "missing file": None,
            "not json": "{",
            "not an object": "[]",
            "missing account": {"host": "h"},
            "empty host": {"host": "", "account": "a"},
            "number": {"host": 1, "account": "a"},
            "control character": {"host": "h\n", "account": "a"},
        }
        for name, content in cases.items():
            with self.subTest(name):
                (self.release / "runner.json").unlink(missing_ok=True)
                if content is not None:
                    self.write(content)
                done = self.load()
                self.assertEqual(done.returncode, 1)
                self.assertIn("dg-run runner has no valid host and account in runner.json", done.stderr)
                self.assertEqual(done.stdout, "")

    def test_invalid_disk_settings_stop_at_import(self):
        for key, value in (("min_free_gib", 8), ("min_free_gib", "64"), ("idle_hours", 0), ("idle_hours", 1.5)):
            with self.subTest(key=key, value=value):
                self.write({"host": "h", "account": "a", key: value})
                done = self.load()
                self.assertEqual(done.returncode, 1)
                self.assertIn(f"dg-run runner has an invalid {key} in runner.json", done.stderr)
                self.assertEqual(done.stdout, "")

    def test_wrong_machine_is_refused_before_the_request_is_read(self):
        self.write({"host": "not-this-machine", "account": "not-this-account"})
        done = subprocess.run([sys.executable, "-IB", str(self.release / "serve.py")], input=b"", capture_output=True,
                              env=self.env(), timeout=60)
        self.assertEqual(read_events(done.stdout), [(b"X", {"error": "wrong account or machine"})])
        self.assertEqual(list(self.home.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
