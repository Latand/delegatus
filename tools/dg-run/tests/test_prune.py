"""Idle project caches are pruned after IDLE_HOURS; caches in use are kept."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import time
import types
import unittest

SOURCE = Path(__file__).resolve().parents[1]
NOW = 1_800_000_000.0
HOUR = 3600
PROJECT_A = "a" * 32
PROJECT_B = "b" * 32
JOB_ID = "c" * 24
TICKET = "00000000000000000001-regular-{project}-" + "d" * 24


def load_serve(release):
    spec = importlib.util.spec_from_file_location("dg_run_serve_under_test", release / "serve.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class PruneBase(unittest.TestCase):
    settings = {}

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        release = base / "release"
        release.mkdir()
        for name in ("serve.py", "wire.py"):
            shutil.copy2(SOURCE / name, release / name)
        (release / "runner.json").write_text(json.dumps({"host": "test-runner", "account": "test-account", **self.settings}))
        self.serve = load_serve(release)
        self.root = base / "state"
        for name in ("jobs", "locks", "cache", "waiting", "granted"):
            (self.root / name).mkdir(parents=True, mode=0o700)
        self.serve.ROOT = self.root
        # Frozen clock for every age decision; waits keep the real monotonic clock.
        self.serve.time = types.SimpleNamespace(time=lambda: NOW, monotonic=time.monotonic,
                                                monotonic_ns=time.monotonic_ns, sleep=time.sleep)
        self.held = []
        self.addCleanup(self.release_all)

    def release_all(self):
        for f in self.held:
            f.close()
        self.held.clear()

    def cache(self, project, age):
        folder = self.root / "cache" / project
        (folder / "source").mkdir(parents=True, mode=0o700)
        (folder / "source" / "blob").write_bytes(b"x")
        os.utime(folder, (NOW - age, NOW - age))
        return folder

    def hold(self, path):
        f = open(path, "a+b")
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.held.append(f)
        return f


class Prune(PruneBase):
    def test_threshold_is_six_hours(self):
        self.assertEqual(self.serve.IDLE_HOURS, 6)
        self.assertFalse(hasattr(self.serve, "IDLE_DAYS"))

    def test_cache_idle_more_than_six_hours_is_pruned(self):
        idle = self.cache(PROJECT_A, 6 * HOUR + 1)
        self.assertEqual(self.serve.prune(), 1)
        self.assertFalse(idle.exists())

    def test_cache_used_within_six_hours_is_kept(self):
        recent = self.cache(PROJECT_A, 6 * HOUR - 1)
        idle = self.cache(PROJECT_B, 6 * HOUR + 1)
        self.assertEqual(self.serve.prune(), 1)
        self.assertTrue(recent.is_dir())
        self.assertFalse(idle.exists())

    def test_cache_with_waiting_row_is_kept(self):
        idle = self.cache(PROJECT_A, 30 * HOUR)
        ticket = self.hold(self.root / "waiting" / TICKET.format(project=PROJECT_A))
        self.assertEqual(self.serve.prune(), 0)
        self.assertTrue(idle.is_dir())
        # A ticket whose owner is gone no longer protects the cache.
        ticket.close()
        self.held.remove(ticket)
        self.assertEqual(self.serve.prune(), 1)
        self.assertFalse(idle.exists())
        self.assertEqual(list((self.root / "waiting").iterdir()), [])

    def test_cache_with_held_lease_is_kept(self):
        idle = self.cache(PROJECT_A, 30 * HOUR)
        lease = self.hold(self.root / "locks" / ("p-" + PROJECT_A))
        self.assertEqual(self.serve.prune(), 0)
        self.assertTrue(idle.is_dir())
        lease.close()
        self.held.remove(lease)
        self.assertEqual(self.serve.prune(), 1)
        self.assertFalse(idle.exists())

    def test_cache_refreshed_before_the_lease_is_taken_is_kept(self):
        # A job that finished between the first age check and the lease
        # touched the cache; the recheck under the lease must see it.
        idle = self.cache(PROJECT_A, 30 * HOUR)
        settled = []

        def job_just_finished(project):
            settled.append(project)
            os.utime(idle, (NOW - 60, NOW - 60))
        self.serve.settle_jobs = job_just_finished
        self.assertEqual(self.serve.prune(), 0)
        self.assertEqual(settled, [PROJECT_A])
        self.assertTrue(idle.is_dir())

    def test_dispatch_lock_held_elsewhere_keeps_the_cache(self):
        idle = self.cache(PROJECT_A, 30 * HOUR)
        self.hold(self.root / "locks" / "dispatch-v1")
        self.serve.acquire = lambda *a, **k: (_ for _ in ()).throw(self.serve.ProtocolError("timed out"))
        self.assertEqual(self.serve.prune(), 0)
        self.assertTrue(idle.is_dir())

    def test_other_names_and_links_are_left_alone(self):
        stray = self.root / "cache" / "not-a-project"
        stray.mkdir()
        os.utime(stray, (NOW - 30 * HOUR, NOW - 30 * HOUR))
        target = self.cache(PROJECT_B, 1)
        link = self.root / "cache" / PROJECT_A
        link.symlink_to(target)
        os.utime(link, (NOW - 30 * HOUR, NOW - 30 * HOUR), follow_symlinks=False)
        self.assertEqual(self.serve.prune(), 0)
        self.assertTrue(stray.is_dir() and link.is_symlink() and target.is_dir())

    def test_inner_buckets_use_the_same_threshold(self):
        cache = self.cache(PROJECT_A, 1)
        old = cache / "build" / ("1" * 64)
        fresh = cache / "packages" / ("2" * 20)
        for folder, age in ((old, 6 * HOUR + 1), (fresh, 6 * HOUR - 1)):
            folder.mkdir(parents=True)
            os.utime(folder, (NOW - age, NOW - age))
        args = self.serve.cache_args({"image": "img", "files": [], "mounts": []}, cache, self.root / "jobs")
        self.assertFalse(old.exists())
        self.assertTrue(fresh.is_dir())
        self.assertEqual(len(args), 2)


class ConfiguredLifetime(PruneBase):
    settings = {"idle_hours": 48}

    def test_idle_hours_from_runner_json_decide(self):
        recent = self.cache(PROJECT_A, 48 * HOUR - 1)
        idle = self.cache(PROJECT_B, 48 * HOUR + 1)
        self.assertEqual(self.serve.prune(), 1)
        self.assertTrue(recent.is_dir())
        self.assertFalse(idle.exists())


class JobTouchesCache(PruneBase):
    def setUp(self):
        super().setUp()
        self.serve.time = time  # utime(None) stamps the real clock
        saved = {sig: signal.getsignal(sig) for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGALRM)}

        def restore():
            signal.alarm(0)
            for sig, handler in saved.items():
                signal.signal(sig, handler)
        self.addCleanup(restore)

    def test_job_touches_its_cache_at_start_and_at_end(self):
        old = time.time() - 30 * HOUR
        cache = self.root / "cache" / PROJECT_A
        cache.mkdir(mode=0o700)
        os.utime(cache, (old, old))
        seen = {}
        self.serve.receipt = lambda *a: None  # isolate the explicit touches from receipt renames

        def stop_after_start(job_dir, *rest):
            seen["start"] = cache.stat().st_mtime
            os.utime(cache, (old, old))
            raise self.serve.ProtocolError("stop here")
        self.serve.admit_space = stop_after_start
        cfg = {"project": PROJECT_A, "transient": False, "light": False, "image": "img", "files": [],
               "clean_after": False, "timeout": 10, "tree": "0" * 40}
        info = {"id": JOB_ID, "project": PROJECT_A, "tree": cfg["tree"]}
        started = time.time()
        with self.assertRaises(self.serve.ProtocolError):
            self.serve.run(cfg, {}, 0, info, lambda m: None, None, None)
        self.assertGreaterEqual(seen["start"], started - 1)
        self.assertGreaterEqual(cache.stat().st_mtime, started - 1)
        self.assertFalse((self.root / "jobs" / (PROJECT_A + "-" + JOB_ID)).exists())
        # The cache just used is not idle for prune() on the real clock.
        self.assertEqual(self.serve.prune(), 0)
        self.assertTrue(cache.is_dir())


if __name__ == "__main__":
    unittest.main()
