"""Slots, per-job caps and memory admission come from the runner's runner.json."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SOURCE = Path(__file__).resolve().parents[1]
GIB = 1024**3
PROJECT_A = "a" * 32
PROJECT_B = "b" * 32
JOB_A = "c" * 24
JOB_B = "d" * 24
# What a runner.json without the capacity keys keeps: no memory check for
# regular and --docker jobs (floor 0), 8 GiB for light ones.
DEFAULTS = {"regular_slots": 2, "light_slots": 2, "regular": [6, 22], "docker": [6, 22], "light": [2, 4],
            "floors": {"regular": 0, "docker": 0, "light": 8}}

PROBE = """
import json, runpy
n = runpy.run_path({path!r}, run_name="not_main")
print(json.dumps(dict(regular_slots=n["SLOTS"], light_slots=n["LIGHT_SLOTS"],
                      regular=list(n["LIMITS"]["regular"]), docker=list(n["LIMITS"]["docker"]),
                      light=list(n["LIMITS"]["light"]),
                      floors={{k: n["memory_floor"](k) // {gib} for k in ("regular", "docker", "light")}})))
"""


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.release = self.base / "release"
        self.release.mkdir()
        for name in ("serve.py", "wire.py"):
            shutil.copy2(SOURCE / name, self.release / name)
        self.home = self.base / "home"
        self.home.mkdir()

    def write(self, extra):
        (self.release / "runner.json").write_text(json.dumps({"host": "test-runner", "account": "test-account", **extra}))

    def probe(self):
        """Load serve.py in a fresh interpreter, as each SSH session does."""
        code = PROBE.format(path=str(self.release / "serve.py"), gib=GIB)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.home), "LANG": "C.UTF-8"}
        return subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, env=env, timeout=60)


class Configuration(Release):
    def test_a_runner_json_without_capacity_keys_keeps_the_defaults(self):
        for extra in ({}, {"min_free_gib": 100, "idle_hours": 12}):
            with self.subTest(extra):
                self.write(extra)
                done = self.probe()
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(json.loads(done.stdout), DEFAULTS)

    def test_every_key_is_read(self):
        self.write({"regular_slots": 4, "light_slots": 6, "regular_cpus": 4, "regular_memory_gib": 14,
                    "docker_cpus": 6, "docker_memory_gib": 21, "light_cpus": 2, "light_memory_gib": 4,
                    "memory_margin_gib": 6})
        done = self.probe()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(done.stdout), {
            "regular_slots": 4, "light_slots": 6, "regular": [4, 14], "docker": [6, 21], "light": [2, 4],
            "floors": {"regular": 20, "docker": 27, "light": 10}})

    def test_a_partial_file_keeps_the_default_of_every_missing_key(self):
        self.write({"light_slots": 6, "regular_memory_gib": 12})
        done = self.probe()
        self.assertEqual(done.returncode, 0, done.stderr)
        expected = dict(DEFAULTS, light_slots=6, regular=[6, 12], floors={"regular": 16, "docker": 26, "light": 8})
        self.assertEqual(json.loads(done.stdout), expected)

    def test_any_slot_cap_or_margin_key_turns_on_the_memory_check_for_every_profile(self):
        for extra in ({"regular_slots": 2}, {"light_cpus": 2}, {"memory_margin_gib": 4}):
            with self.subTest(extra):
                self.write(extra)
                done = self.probe()
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(json.loads(done.stdout)["floors"], {"regular": 26, "docker": 26, "light": 8})

    def test_invalid_values_stop_at_import(self):
        cases = {
            "zero regular slots": {"regular_slots": 0},
            "too many light slots": {"light_slots": 65},
            "slots as text": {"regular_slots": "4"},
            "fractional cpus": {"regular_cpus": 1.5},
            "boolean slots": {"light_slots": True},
            "docker cap below its guest": {"docker_memory_gib": 19},
            "negative margin": {"memory_margin_gib": -1},
            "zero light memory": {"light_memory_gib": 0},
        }
        for name, extra in cases.items():
            with self.subTest(name):
                self.write(extra)
                done = self.probe()
                self.assertEqual(done.returncode, 1, done.stdout)
                self.assertIn(f"dg-run runner has an invalid {next(iter(extra))} in runner.json", done.stderr)
                self.assertEqual(done.stdout, "")


def load(release, name):
    spec = importlib.util.spec_from_file_location(name, release / "serve.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Loaded(Release):
    """serve.py loaded in this process against a private state folder."""
    extra = {"regular_slots": 3, "light_slots": 2, "regular_cpus": 4, "regular_memory_gib": 14,
             "docker_cpus": 6, "docker_memory_gib": 22, "light_cpus": 2, "light_memory_gib": 4, "memory_margin_gib": 4}

    def setUp(self):
        super().setUp()
        self.write(self.extra)
        self.serve = load(self.release, "dg_run_serve_capacity_" + type(self).__name__)
        self.serve.ROOT = self.base / "state"
        for name in ("jobs", "locks", "cache", "waiting", "granted"):
            (self.serve.ROOT / name).mkdir(parents=True, mode=0o700)
        self.available = 64 * GIB
        self.serve.memory_available = lambda: self.available
        self.held = []
        self.addCleanup(self.release_all)

    def release_all(self):
        for f in self.held:
            f.close()
        self.held.clear()

    def hold(self, name):
        f = open(self.serve.ROOT / "locks" / name, "a+b")
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.held.append(f)
        return f

    def admit(self, kind, project=PROJECT_A, job=JOB_A, rows=None):
        pool = "light" if kind == "light" else "regular"
        rows = rows if rows is not None else [(1, pool, project, job)]
        claims, reason = self.serve.try_admit(rows, project, job, pool, self.serve.memory_floor(kind))
        if claims:
            self.held.extend(claims)
        return claims, reason


class MemoryAdmission(Loaded):
    def test_a_regular_job_waits_below_its_cap_plus_the_margin(self):
        self.available = 18 * GIB - 1
        self.assertEqual(self.admit("regular"), (None, "memory"))
        # Waiting holds neither the project's lease nor a slot.
        self.assertIsNotNone(self.hold("p-" + PROJECT_A))
        self.release_all()
        self.available = 18 * GIB
        claims, reason = self.admit("regular")
        self.assertIsNone(reason)
        self.assertEqual(len(claims), 2)

    def test_a_docker_job_waits_for_its_own_larger_cap(self):
        self.available = 25 * GIB
        self.assertEqual(self.admit("docker"), (None, "memory"))
        # The same memory admits a plain regular job.
        claims, reason = self.admit("regular", PROJECT_B, JOB_B)
        self.assertIsNone(reason)
        self.release_all()
        self.available = 26 * GIB
        claims, reason = self.admit("docker")
        self.assertIsNone(reason)

    def test_a_light_job_waits_below_its_floor(self):
        self.available = 8 * GIB - 1
        self.assertEqual(self.admit("light"), (None, "memory"))
        self.available = 8 * GIB
        self.assertIsNone(self.admit("light")[1])

    def test_memory_drop_after_an_admission_holds_the_next_job(self):
        claims, reason = self.admit("regular")
        self.assertIsNone(reason)
        # The admitted job uses memory; the next one sees what is left.
        self.available = 17 * GIB
        self.assertEqual(self.admit("regular", PROJECT_B, JOB_B), (None, "memory"))

    def test_an_older_job_waiting_for_memory_keeps_its_place(self):
        self.available = 20 * GIB
        rows = [(1, "regular", PROJECT_A, JOB_A), (2, "regular", PROJECT_B, JOB_B)]
        self.assertEqual(self.admit("docker", PROJECT_A, JOB_A, rows), (None, "memory"))
        # A younger regular job that would fit does not pass the waiting docker job.
        self.assertEqual(self.admit("regular", PROJECT_B, JOB_B, rows), (None, "queue"))


class LightBehindRegular(Loaded):
    """An older regular job that lacks only memory is not passed by light ones."""
    rows = [(1, "regular", PROJECT_A, JOB_A), (2, "light", PROJECT_B, JOB_B)]

    def light(self, rows=None):
        return self.admit("light", PROJECT_B, JOB_B, rows or self.rows)

    def test_a_light_job_that_fits_waits_behind_a_regular_job_waiting_for_memory(self):
        for kind, short in (("regular", 17), ("docker", 25)):
            with self.subTest(kind):
                self.available = short * GIB
                self.assertEqual(self.admit(kind, PROJECT_A, JOB_A, self.rows), (None, "memory"))
                self.assertEqual(self.light(), (None, "queue"))
                # Waiting took nothing the regular job needs.
                self.available = 26 * GIB
                self.assertIsNone(self.admit(kind, PROJECT_A, JOB_A, self.rows)[1])
                self.release_all()

    def test_memory_that_just_became_free_goes_to_the_regular_job_first(self):
        # The light job may look at the queue before the regular one does.
        self.available = 18 * GIB
        self.assertEqual(self.light(), (None, "queue"))
        self.assertIsNone(self.admit("regular", PROJECT_A, JOB_A, self.rows)[1])
        self.available = 8 * GIB
        self.assertIsNone(self.light(self.rows[1:])[1])

    def test_a_light_job_passes_a_regular_job_waiting_for_a_slot(self):
        for n in range(3):
            self.hold(f"slot-{n}")
        self.available = 8 * GIB
        self.assertIsNone(self.light()[1])

    def test_a_light_job_passes_a_regular_job_waiting_for_its_cache(self):
        self.hold("p-" + PROJECT_A)
        self.available = 8 * GIB
        self.assertIsNone(self.light()[1])

    def test_a_light_job_older_than_the_regular_one_is_not_held(self):
        rows = [(1, "light", PROJECT_B, JOB_B), (2, "regular", PROJECT_A, JOB_A)]
        self.available = 8 * GIB
        self.assertIsNone(self.light(rows)[1])


class Unsized(Loaded):
    """A runner.json that sizes nothing: only light jobs wait for memory."""
    extra = {}

    def test_regular_and_docker_jobs_do_not_wait_for_memory(self):
        self.available = 0
        self.assertIsNone(self.admit("regular")[1])
        self.assertIsNone(self.admit("docker", PROJECT_B, JOB_B)[1])

    def test_a_light_job_waits_for_eight_gib(self):
        self.available = 8 * GIB - 1
        self.assertEqual(self.admit("light"), (None, "memory"))
        self.available = 8 * GIB
        self.assertIsNone(self.admit("light")[1])

    def test_an_older_regular_job_does_not_hold_a_light_one(self):
        self.available = 8 * GIB
        rows = [(1, "regular", PROJECT_A, JOB_A), (2, "light", PROJECT_B, JOB_B)]
        self.assertIsNone(self.admit("light", PROJECT_B, JOB_B, rows)[1])


class Noticed(Exception):
    """Ends admission() at its first waiting notice."""


class WaitingNotice(Loaded):
    def notice(self, kind):
        self.available = 0
        reader, writer = os.pipe()
        self.addCleanup(os.close, writer)
        self.serve.SOURCE = os.fdopen(reader, "rb")
        self.addCleanup(self.serve.SOURCE.close)

        def announce(message):
            raise Noticed(message)
        with self.assertRaises(Noticed) as caught, self.serve.admission(PROJECT_A, JOB_A, kind, announce):
            self.fail("admitted without memory")
        self.assertEqual(list((self.serve.ROOT / "waiting").iterdir()), [])
        return str(caught.exception)

    def test_a_job_waiting_for_memory_says_how_much_it_needs(self):
        for kind, pool, need in (("regular", "regular", 18), ("docker", "regular", 26), ("light", "light", 8)):
            with self.subTest(kind):
                self.assertTrue(self.notice(kind).startswith(
                    f"{kind} check waiting for at least {need} GiB available, {pool} queue #1, "))


class Slots(Loaded):
    def test_regular_and_light_slot_counts_come_from_the_file(self):
        for n in range(3):
            claims, reason = self.admit("regular", f"{n:x}" * 32, f"{n:x}" * 24)
            self.assertIsNone(reason, n)
        self.assertEqual(self.admit("regular", "e" * 32, "e" * 24), (None, "capacity"))
        for n in range(2):
            self.assertIsNone(self.admit("light", f"{n + 5:x}" * 32, f"{n + 5:x}" * 24)[1])
        self.assertEqual(self.admit("light", "f" * 32, "f" * 24), (None, "capacity"))
        held = sorted(Path(f.name).name for f in self.held if Path(f.name).name.startswith(("slot-", "small-")))
        self.assertEqual(held, ["slot-0", "slot-1", "slot-2", "small-0", "small-1"])

    def test_a_freed_slot_admits_the_next_job(self):
        for n in range(3):
            self.admit("regular", f"{n:x}" * 32, f"{n:x}" * 24)
        slot = next(f for f in self.held if Path(f.name).name == "slot-1")
        slot.close()
        self.held.remove(slot)
        claims, reason = self.admit("regular", "e" * 32, "e" * 24)
        self.assertIsNone(reason)
        self.assertEqual(Path(claims[1].name).name, "slot-1")


class ContainerCaps(Loaded):
    def caps(self, image, light):
        self.serve.cache_args = lambda *a, **k: []
        cfg = {"image": image, "light": light, "net": False, "timeout": 60, "tree": "0" * 40,
               "files": [], "mounts": [], "argv": ["true"]}
        dst = self.base / "jobs" / "work"
        dst.mkdir(parents=True, exist_ok=True)
        # Only the --docker path checks /dev/kvm; the test host may have none.
        with mock.patch.object(self.serve.os, "access", return_value=True):
            args = self.serve.command(cfg, JOB_A, self.base / "cache", dst)
        return [a for a in args if a.startswith(("--cpus=", "--memory=", "--memory-swap="))]

    def test_each_profile_gets_its_own_caps(self):
        self.assertEqual(self.caps(self.serve.BASE_IMAGE, False), ["--cpus=4", "--memory=14g", "--memory-swap=14g"])
        self.assertEqual(self.caps(self.serve.BASE_IMAGE, True), ["--cpus=2", "--memory=4g", "--memory-swap=4g"])
        self.assertEqual(self.caps(self.serve.VM_MODE, False), ["--cpus=6", "--memory=22g", "--memory-swap=22g"])


class DefaultCaps(ContainerCaps):
    extra = {}

    def test_each_profile_gets_its_own_caps(self):
        self.assertEqual(self.caps(self.serve.BASE_IMAGE, False), ["--cpus=6", "--memory=22g", "--memory-swap=22g"])
        self.assertEqual(self.caps(self.serve.BASE_IMAGE, True), ["--cpus=2", "--memory=4g", "--memory-swap=4g"])
        self.assertEqual(self.caps(self.serve.VM_MODE, False), ["--cpus=6", "--memory=22g", "--memory-swap=22g"])


if __name__ == "__main__":
    unittest.main()
