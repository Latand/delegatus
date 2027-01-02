"""prune-idle.py frames a request serve.py accepts, and reports the runner's receipt."""
import importlib.machinery
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]


def load(path, name):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


# A stand-in serve.py: reads the framed request, records it, answers per scenario.
STUB = '''
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from wire import frame, receive, unpack
tag, payload = receive(sys.stdin.buffer)
Path(__file__).with_name("request.json").write_text(json.dumps({"tag": tag.decode(), "req": unpack(payload)}))
scenario = Path(__file__).with_name("scenario").read_text()
out = sys.stdout.buffer
frame(out, b"E", b"noise\\n")
if scenario == "refuse":
    frame(out, b"X", json.dumps({"error": "wrong account or machine"}).encode())
elif scenario == "failed":
    frame(out, b"R", json.dumps({"message": "removed 0 idle caches", "exit": 125}).encode())
else:
    frame(out, b"R", json.dumps({"message": "removed 2 idle caches", "exit": 0}).encode())
'''


class PruneIdle(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.release = Path(tmp.name).resolve() / "release"
        self.release.mkdir()
        for name in ("serve.py", "wire.py", "prune-idle.py"):
            shutil.copy2(SOURCE / name, self.release / name)
        (self.release / "runner.json").write_text(json.dumps({"host": "test-runner", "account": "test-account"}))
        self.prune = load(self.release / "prune-idle.py", "dg_run_prune_idle_under_test")

    def test_request_passes_the_runners_own_validation(self):
        serve = load(self.release / "serve.py", "dg_run_serve_for_prune_idle")
        req = self.prune.request()
        self.assertEqual(serve.validate(req), ({}, 0))
        self.assertEqual(req["action"], "prune")
        self.assertRegex(req["project"], "^[0-9a-f]{32}$")

    def stub(self, scenario):
        fake = self.release / "stub" / "serve.py"
        fake.parent.mkdir(exist_ok=True)
        fake.write_text(STUB)
        shutil.copy2(self.release / "wire.py", fake.parent / "wire.py")
        (fake.parent / "scenario").write_text(scenario)
        return fake

    def test_receipt_exit_decides_the_status(self):
        for scenario, code in (("ok", 0), ("failed", 1), ("refuse", 1)):
            with self.subTest(scenario):
                fake = self.stub(scenario)
                self.assertEqual(self.prune.main(fake), code)
                sent = json.loads((fake.parent / "request.json").read_text())
                self.assertEqual((sent["tag"], sent["req"]), ("M", self.prune.request()))

    def test_a_runner_that_never_answers_is_a_failure(self):
        # serve.py stops at import without its runner.json and sends no receipt.
        (self.release / "runner.json").unlink()
        done = subprocess.run([sys.executable, "-IB", str(self.release / "prune-idle.py")], capture_output=True, text=True,
                              stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual((done.returncode, done.stdout), (125, ""))
        self.assertIn("dg-run-prune: ", done.stderr)


if __name__ == "__main__":
    unittest.main()
