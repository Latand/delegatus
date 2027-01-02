"""Twelve jobs and three guests on 16 cores, each a real serve.py session with a faked container."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import burst  # noqa: E402


@unittest.skipIf(os.getuid() == 0, "serve.py refuses to run as root")
class Burst(unittest.TestCase):
    def host(self, **settings):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        host = burst.Host(tmp.name, settings={**burst.SLOTS, **settings})
        self.addCleanup(host.close)
        return host

    def check(self, limit, **settings):
        host = self.host(**settings)
        first, steps, order = burst.burst(host)
        self.assertEqual(max(cores for _, cores in steps), limit)
        # None is lost, and each job starts only after every older one has.
        self.assertEqual(order, list(range(1, 16)))
        self.assertEqual([s.result["exit"] for s in host.sessions], [0] * 15)
        # A job runs at every step until none is left.
        self.assertTrue(all(jobs for jobs, _ in steps[:-1]), steps)
        return first

    def test_the_cores_of_running_jobs_and_guests_stay_within_the_host(self):
        first = self.check(16)
        self.assertEqual(first[:3], [None] * 3)
        self.assertIn("waiting for 6 cores, 14 of 16 are promised to 3 running jobs, regular queue #1", first[3])
        self.assertTrue(all(first[3:]), first)
        self.assertIn("waiting for an earlier eligible request, 14 of 16 cores are promised to 3 running jobs, light queue #1", first[4])

    def test_runner_json_sets_another_limit(self):
        self.check(28, cpu_limit=28)

    def test_a_loaded_host_runs_one_job_and_stops_none(self):
        host = self.host()
        running = host.start("regular"), host.start("light")
        burst.until(lambda: all(s.runs() for s in running), "both run")
        host.set_load(187)
        late = host.start("light")
        burst.until(late.waits, "the third waits")
        self.assertIn("waiting for the host load to fall below 32, it is 187.0 with 2 running jobs", late.waits())
        self.assertEqual([s.runs() for s in (*running, late)], [True, True, False])
        status = host.start("regular", "status")
        burst.until(lambda: status.result, "status answers")
        self.assertEqual({k: status.result[k] for k in ("cores_promised", "cores_limit", "load", "load_limit", "host_full")},
                         {"cores_promised": 8, "cores_limit": 16, "load": 187.0, "load_limit": 32, "host_full": {"regular": True, "light": True}})
        self.assertIn("cores 8/16, load 187.0/32", status.result["message"])
        running[0].finish()
        burst.until(lambda: running[0].result, "the first ends")
        self.assertFalse(late.runs())
        running[1].finish()
        burst.until(late.runs, "the waiting job runs alone under the same load")

    def test_status_says_that_an_older_regular_request_holds_light_jobs_back(self):
        host = self.host()

        def status():
            asked = host.start("light", "status")
            burst.until(lambda: asked.result, "status answers")
            return asked.result
        self.assertEqual(status()["held_back"], {"regular": False, "light": False})
        for kind in ("regular", "guest", "light"):
            session = host.start(kind)
            burst.until(session.runs, "the job runs")
        self.assertEqual(status()["held_back"], {"regular": False, "light": False})
        burst.until(host.start("regular").waits, "the fourth waits")
        # scripts/local-gate.runner.test.ts builds a queue budget from this file.
        expected = json.loads((Path(__file__).resolve().parent / "status-held.json").read_text())
        record = status()
        self.assertEqual({name: record.get(name) for name in expected}, expected)
        light = host.start("light")
        burst.until(light.waits, "a light job is held back as status said")
        self.assertIn("waiting for an earlier eligible request", light.waits())

    def test_a_killed_session_gives_its_cores_back(self):
        host = self.host(cpu_limit=6)
        killed = host.start("regular")
        burst.until(killed.runs, "the first runs")
        late = host.start("regular")
        burst.until(late.waits, "the second waits")
        killed.child.kill()
        killed.finish()
        burst.until(late.runs, "the second runs")


if __name__ == "__main__":
    unittest.main()
