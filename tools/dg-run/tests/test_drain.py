"""A runner being moved admits no new job; queued ones, status and upkeep still run.

Each case talks to serve.py over its real protocol, started as the script an SSH
session starts. Only the account database, the host name and the free disk space
it sees are replaced, so its state lives in a temporary home. No case gets as far
as a container.
"""
import fcntl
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
from wire import VERSION, frame, pack, receive, tree_id  # noqa: E402

PROJECT_A = "a" * 32
PROJECT_B = "b" * 32
REFUSAL = "test-runner is draining for a move and admits no new job; send it to another runner with dg-run -r NAME"
DRIVER = """
import collections, pwd, runpy, shutil, socket, sys, types
pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=sys.argv[2], pw_name="test-account")
socket.gethostname = lambda: "test-runner.example"
shutil.disk_usage = lambda path: collections.namedtuple("usage", "total used free")(2**42, 0, 2**42)
runpy.run_path(sys.argv[1], run_name="__main__")
"""


@unittest.skipIf(os.getuid() == 0, "serve.py refuses to run as root")
class Drain(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.release = base / "release"
        self.release.mkdir()
        for name in ("serve.py", "wire.py"):
            shutil.copy2(SOURCE / name, self.release / name)
        (self.release / "runner.json").write_text(json.dumps({"host": "test-runner", "account": "test-account"}))
        self.home = base / "home"
        self.root = self.home / ".local/share/dg-run"
        for name in ("jobs", "locks", "cache", "waiting", "granted"):
            (self.root / name).mkdir(parents=True, mode=0o700)

    def start(self, action, project=PROJECT_A):
        child = subprocess.Popen([sys.executable, "-IB", "-c", DRIVER, str(self.release / "serve.py"), str(self.home)],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE)

        def stop():
            child.stdin.close()
            child.stdout.close()
            if child.poll() is None:
                child.kill()
            child.wait(timeout=30)
        self.addCleanup(stop)
        frame(child.stdin, b"M", pack(dict(
            v=VERSION, action=action, project=project, tree=tree_id([]), files=[], argv=["true"] if action == "run" else [],
            image="localhost/dg-run:20261216", net=False, mounts=[], transient=False, clean_after=False, timeout=60,
            light=False)))
        return child

    def event(self, child):
        tag, payload = receive(child.stdout)
        return tag, None if tag == b"N" else json.loads(payload)

    def drain(self):
        (self.root / "draining").write_text("")

    def test_a_draining_runner_refuses_a_new_job(self):
        self.drain()
        self.assertEqual(self.event(self.start("run")), (b"X", {"error": REFUSAL}))
        self.assertEqual(list((self.root / "waiting").iterdir()), [])

    def test_status_reports_draining_only_while_the_file_exists(self):
        tag, answer = self.event(self.start("status"))
        self.assertEqual((tag, answer["exit"], answer["draining"]), (b"R", 0, False))
        self.assertNotIn("draining", answer["message"])
        self.drain()
        tag, answer = self.event(self.start("status"))
        self.assertEqual((tag, answer["exit"], answer["draining"]), (b"R", 0, True))
        self.assertIn(", draining: no new jobs", answer["message"])

    def test_upkeep_still_runs_on_a_draining_runner(self):
        self.drain()
        cache = self.root / "cache" / PROJECT_A
        cache.mkdir(mode=0o700)
        os.utime(cache, (0, 0))
        tag, answer = self.event(self.start("prune", PROJECT_B))
        self.assertEqual((tag, answer["message"]), (b"R", "removed 1 idle caches"))
        self.assertFalse(cache.exists())
        cache.mkdir(mode=0o700)
        tag, answer = self.event(self.start("clean"))
        self.assertEqual((tag, answer["exit"]), (b"R", 0))
        self.assertFalse(cache.exists())

    def test_a_job_queued_before_the_drain_is_still_admitted(self):
        with open(self.root / "locks" / ("p-" + PROJECT_A), "a+b") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            queued = self.start("run")
            self.assertIn("requesting regular slot", self.event(queued)[1]["message"])
            self.assertIn("waiting for this project's cache", self.event(queued)[1]["message"])
            self.drain()
            self.assertEqual(self.event(self.start("run", PROJECT_B)), (b"X", {"error": REFUSAL}))
        tag, answer = self.event(queued)
        self.assertEqual(tag, b"I", answer)
        self.assertIn("upload 0/0 objects", answer["message"])
        self.assertEqual(self.event(queued)[0], b"N")
        # The client leaves before its upload, so the job ends here, before any container.
        queued.stdin.close()
        self.assertEqual(queued.wait(timeout=30), 125)
        self.assertEqual(list((self.root / "jobs").iterdir()), [])

    def test_a_job_still_being_set_up_when_the_drain_begins_is_refused(self):
        # The request passed the first check and its upkeep, and has no ticket yet.
        with open(self.root / "locks" / "dispatch-v1", "a+b") as dispatch:
            fcntl.flock(dispatch, fcntl.LOCK_EX | fcntl.LOCK_NB)
            child = self.start("run")
            self.assertIn("requesting regular slot", self.event(child)[1]["message"])
            self.assertEqual(list((self.root / "waiting").iterdir()), [])
            self.drain()
        self.assertEqual(self.event(child), (b"X", {"error": REFUSAL}))
        self.assertEqual(child.wait(timeout=30), 125)
        for name in ("waiting", "granted", "jobs"):
            self.assertEqual(list((self.root / name).iterdir()), [], name)


if __name__ == "__main__":
    unittest.main()
