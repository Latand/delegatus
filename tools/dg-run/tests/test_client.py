"""Client argument parsing, runner.json lookup and receipt handling against a fake transport."""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]
TESTS = Path(__file__).resolve().parent
RUNNER = {"ssh": "test-runner-alias", "host": "test-runner-host", "hop": "test-hop-alias"}


def install(root, origin="work", runner=RUNNER):
    """Lay out one release directory the way an installation does."""
    release = Path(root) / "release"
    release.mkdir()
    for name in ("dg-run", "snapshot.py", "wire.py"):
        shutil.copy2(SOURCE / name, release / name)
    (release / "origin").write_text(origin + "\n")
    if runner is not None:
        (release / "runner.json").write_text(runner if isinstance(runner, str) else json.dumps(runner))
    return release


def load(release):
    loader = importlib.machinery.SourceFileLoader("dg_run_under_test", str(release / "dg-run"))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)


class ParseArgs(Fixture):
    def setUp(self):
        super().setUp()
        self.client = load(install(self.root))

    def parse(self, *argv):
        old = sys.argv
        sys.argv = ["dg-run", *argv]
        try:
            return self.client.parse_args()
        finally:
            sys.argv = old

    def refused(self, *argv):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as caught:
            self.parse(*argv)
        self.assertEqual(caught.exception.code, 2)
        return stderr.getvalue()

    def test_command_after_double_dash_runs(self):
        opts = self.parse("--", "bun", "test", "--bail")
        self.assertEqual((opts.action, opts.command), ("run", ["bun", "test", "--bail"]))

    def test_run_keyword_with_and_without_double_dash(self):
        self.assertEqual(self.parse("run", "--", "true").command, ["true"])
        self.assertEqual(self.parse("run", "true").command, ["true"])

    def test_maintenance_words_are_actions(self):
        for word in ("status", "clean", "prune"):
            opts = self.parse("-p", "selftest", word)
            self.assertEqual((opts.action, opts.command, opts.project), (word, [], "selftest"))

    def test_flags_after_status_turn_it_into_a_command(self):
        opts = self.parse("status", "--json")
        self.assertEqual((opts.action, opts.command), ("run", ["status", "--json"]))

    def test_queue_timeout_defaults_follow_the_slot(self):
        self.assertEqual(self.parse("--", "true").queue_timeout, 10800)
        self.assertEqual(self.parse("--light", "--", "true").queue_timeout, 3600)
        self.assertEqual(self.parse("--queue-timeout", "60", "--", "true").queue_timeout, 60)

    def test_defaults(self):
        opts = self.parse("--", "true")
        self.assertEqual((opts.timeout, opts.image, opts.docker, opts.light, opts.net), (3600, "localhost/dg-run:20261216", False, False, False))

    def test_list_needs_no_command(self):
        self.assertTrue(self.parse("--list").list)

    def test_refusals(self):
        cases = {
            (): "supply a command after --",
            ("--light", "--docker", "--", "true"): "--docker needs a regular slot",
            ("--light", "--image", "vm:docker", "--", "true"): "--docker needs a regular slot",
            ("--light", "status"): "run options cannot be combined",
            ("--cache", "node_modules", "clean"): "run options cannot be combined",
            ("--queue-timeout", "10", "status"): "run options cannot be combined",
            ("--no-cache", "--clean-after", "--", "true"): "choose --no-cache or --clean-after",
            ("-p", "has space", "--", "true"): "use letters, digits",
            ("-p", "-leading", "--", "true"): "expected one argument",
            ("--timeout", "0", "--", "true"): "timeout must be between 1 and 86400",
            ("--timeout", "86401", "--", "true"): "timeout must be between 1 and 86400",
            ("--queue-timeout", "0", "--", "true"): "queue timeout must be between",
            ("--docker", "--image", "docker.io/library/rust:1", "--", "true"): "not allowed with argument",
        }
        for argv, message in cases.items():
            with self.subTest(argv=argv):
                self.assertIn(message, self.refused(*argv))


class RunnerSettings(Fixture):
    def runner(self, content, key):
        return load(install(self.root, runner=content)).runner(key)

    def test_reads_each_key(self):
        for key, value in RUNNER.items():
            with self.subTest(key=key):
                self.assertEqual(load(install(Path(tempfile.mkdtemp(dir=self.root)))).runner(key), value)

    def test_refuses_missing_or_hostile_settings(self):
        cases = {
            "missing file": None,
            "not json": "{",
            "not an object": "[]",
            "missing key": json.dumps({"host": "h"}),
            "empty": json.dumps({"ssh": ""}),
            "not a string": json.dumps({"ssh": 7}),
            "option injection": json.dumps({"ssh": "-oProxyCommand=sh"}),
            "control character": json.dumps({"ssh": "alias\nProxyCommand"}),
        }
        for name, content in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory(dir=self.root) as scratch:
                client = load(install(Path(scratch), runner=content))
                with self.assertRaisesRegex(ValueError, "no valid runner 'ssh' in runner.json"):
                    client.runner("ssh")


class ProjectId(Fixture):
    def test_named_project_is_shared_across_machines_and_modes(self):
        client = load(install(self.root))
        self.assertEqual(client.project_id(self.root, "selftest", "work"), client.project_id(Path("/elsewhere"), "selftest", "pc"))
        self.assertEqual(len(client.project_id(self.root, "selftest", "work")), 32)

    def test_unnamed_directory_project_depends_on_mode_and_path(self):
        client = load(install(self.root))
        plain = self.root / "plain"
        plain.mkdir()
        work = client.project_id(plain, None, "work")
        self.assertNotEqual(work, client.project_id(plain, None, "pc"))
        self.assertEqual(work, client.project_id(plain, None, "work"))


class FakeTransport(Fixture):
    """The real script, run as a process, with only the SSH child replaced."""

    def setUp(self):
        super().setUp()
        self.project = self.root / "project"
        self.project.mkdir()
        (self.project / "hello.txt").write_text("hello\n")
        (self.project / ".env").write_text("NOT_SENT=1\n")
        self.record = self.root / "record"
        self.record.mkdir()

    def run_client(self, scenario, *argv, origin="work", runner=RUNNER):
        shutil.rmtree(self.root / "install", ignore_errors=True)
        shutil.rmtree(self.record, ignore_errors=True)
        (self.root / "install").mkdir()
        self.record.mkdir()
        release = install(self.root / "install", origin, runner)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.root), "LANG": "C.UTF-8",
               "GIT_CEILING_DIRECTORIES": str(self.root)}
        return subprocess.run([sys.executable, "-I", str(TESTS / "harness.py"), str(release), scenario, str(self.record),
                               "-C", str(self.project), *argv], capture_output=True, env=env, timeout=60)

    def recorded(self, name):
        return json.loads((self.record / name).read_text())

    def test_run_uploads_snapshot_streams_output_and_returns_remote_exit(self):
        done = self.run_client("ok", "-p", "selftest", "--light", "--", "sh", "-c", "exit 3")
        self.assertEqual(done.returncode, 3, done.stderr)
        self.assertEqual(done.stdout, b"command stdout\n")
        err = done.stderr.decode()
        self.assertIn("command stderr\n", err)
        self.assertIn("dg-run: 1 files, skipped {'private': 1}, tree ", err)
        self.assertIn("dg-run: running on test-runner-host\n", err)
        self.assertRegex(err, r"dg-run: test-runner-host, job 0{24}, total \d+\.\d\ds\n")
        request = self.recorded("request.json")
        self.assertEqual(request["argv"], ["sh", "-c", "exit 3"])
        self.assertEqual((request["action"], request["light"], request["queue_timeout"], request["timeout"]), ("run", True, 3600, 3600))
        self.assertEqual([row["p"] for row in request["files"]], ["hello.txt"])
        self.assertEqual(list(self.recorded("uploaded.json").values()), ["hello\n"])

    def test_work_transport_targets_the_configured_alias_without_arguments(self):
        self.run_client("ok", "-p", "selftest", "--", "true")
        argv = self.recorded("ssh-argv.json")
        self.assertEqual(argv[:2], ["/usr/bin/ssh", "-T"])
        self.assertIn("StrictHostKeyChecking=yes", argv)
        self.assertEqual(argv[-2:], ["test-runner-alias", "exec /usr/bin/python3 -IB /usr/local/lib/dg-run/serve.py"])
        self.assertNotIn("true", argv)

    def test_pc_transport_hops_through_the_configured_alias(self):
        self.run_client("ok", "-p", "selftest", "--", "true", origin="pc")
        argv = self.recorded("ssh-argv.json")
        self.assertEqual(argv[-2], "test-hop-alias")
        inner = shlex.split(shlex.split(argv[-1])[-1])
        self.assertEqual(inner[:2], ["exec", "/usr/bin/ssh"])
        self.assertEqual(inner[-2], "test-runner-alias")

    def test_json_receipts(self):
        done = self.run_client("ok", "-p", "selftest", "--json", "--", "true")
        receipts = [json.loads(line) for line in done.stderr.decode().splitlines() if line.startswith("{")]
        self.assertEqual([r["message"] for r in receipts], ["running on test-runner-host", "test-runner-host, job " + "0" * 24])
        self.assertTrue(all(isinstance(r.pop("elapsed"), float) for r in receipts))
        self.assertEqual(receipts[-1]["exit"], 3)
        self.assertEqual(receipts[-1]["host"], "test-runner-host")

    def test_status_sends_no_files(self):
        done = self.run_client("ok", "-p", "selftest", "status")
        self.assertEqual(done.returncode, 0, done.stderr)
        request = self.recorded("request.json")
        self.assertEqual((request["action"], request["files"], request["argv"]), ("status", [], []))
        self.assertNotIn("queue_timeout", request)
        self.assertFalse((self.record / "uploaded.json").exists())

    def test_list_prints_files_without_connecting(self):
        done = self.run_client("ok", "--list")
        self.assertEqual((done.returncode, done.stdout), (0, b"hello.txt\n"))
        self.assertFalse((self.record / "ssh-argv.json").exists())

    def test_refusals_and_identity_mismatches_exit_125(self):
        cases = {
            "refuse": "dg-run: runner queue is closed",
            "wrong-host": "dg-run: invalid response identity",
            "wrong-tree": "dg-run: invalid response identity",
            "wrong-project": "dg-run: invalid response identity",
            "early-result": "dg-run: remote result without a verified upload",
            "unknown-file": "dg-run: unexpected file request",
            "eof": "dg-run: SSH stream closed without a complete response",
        }
        for scenario, message in cases.items():
            with self.subTest(scenario):
                done = self.run_client(scenario, "-p", "selftest", "--", "true")
                self.assertEqual(done.returncode, 125, done.stderr)
                self.assertIn(message, done.stderr.decode())
                # Output already streamed stays printed; only the receipt is refused.
                self.assertEqual(done.stdout, b"" if scenario in ("refuse", "early-result", "unknown-file", "eof") else b"command stdout\n")

    def test_missing_or_hostile_runner_settings_stop_before_connecting(self):
        cases = {
            "missing file": (None, "work", "host"),
            "option injection": ({**RUNNER, "ssh": "-oProxyCommand=sh"}, "work", "ssh"),
            "no host": ({"ssh": "test-runner-alias"}, "work", "host"),
            "pc without hop": ({"ssh": "test-runner-alias", "host": "test-runner-host"}, "pc", "hop"),
        }
        for name, (runner, origin, key) in cases.items():
            with self.subTest(name):
                done = self.run_client("ok", "-p", "selftest", "--", "true", runner=runner, origin=origin)
                self.assertEqual(done.returncode, 125)
                self.assertIn(f"no valid runner {key!r} in runner.json", done.stderr.decode())
                self.assertFalse((self.record / "ssh-argv.json").exists())
                self.assertFalse((self.record / "request.json").exists())

    def test_home_directory_is_refused(self):
        done = self.run_client("ok", "-p", "selftest", "-C", str(self.root), "--", "true")
        self.assertEqual(done.returncode, 125)
        self.assertIn("choose a project directory instead of the entire home", done.stderr.decode())


if __name__ == "__main__":
    unittest.main()
