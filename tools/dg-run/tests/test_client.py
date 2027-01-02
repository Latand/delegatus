"""Client argument parsing, runner.json lookup and receipt handling against a fake transport."""
import contextlib
import hashlib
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
from unittest import mock

SOURCE = Path(__file__).resolve().parents[1]
TESTS = Path(__file__).resolve().parent
RUNNER = {"ssh": "test-runner-alias", "host": "test-runner-host", "hop": "test-hop-alias"}
SECOND = {"ssh": "second-runner-alias", "host": "test-runner-host", "hop": "test-hop-alias"}
SEVERAL = {"default": "first", "runners": {"first": RUNNER, "second": SECOND}}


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
        # The caller's own runner and timeout settings must not decide these cases.
        clean = {k: v for k, v in os.environ.items() if not k.startswith("DG_RUN_")}
        patched = mock.patch.dict(os.environ, clean, clear=True)
        patched.start()
        self.addCleanup(patched.stop)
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

    def test_a_maintenance_word_with_anything_after_it_is_refused(self):
        for word in ("status", "clean", "prune", "runners"):
            for rest in (["--json"], ["extra"], ["--unknown"], ["--", "true"], ["extra", "--help"]):
                with self.subTest(word=word, rest=rest):
                    self.assertIn(f"{word} takes no arguments", self.refused(word, *rest))

    def test_a_program_named_like_a_maintenance_word_is_reachable(self):
        for prefix in (["--"], ["run"], ["run", "--"]):
            for command in (["clean"], ["status", "--json"], ["runners", "--help"]):
                with self.subTest(prefix=prefix, command=command):
                    opts = self.parse(*prefix, *command)
                    self.assertEqual((opts.action, opts.command), ("run", command))

    def test_help_after_the_double_dash_belongs_to_the_command(self):
        for flag in ("--help", "-h"):
            self.assertEqual(self.parse("--", flag).command, [flag])
            self.assertEqual(self.parse("--", "bun", flag).command, ["bun", flag])
            self.assertEqual(self.parse("run", "--", flag).command, [flag])

    def test_queue_timeout_defaults_follow_the_slot(self):
        self.assertEqual(self.parse("--", "true").queue_timeout, 10800)
        self.assertEqual(self.parse("--light", "--", "true").queue_timeout, 3600)
        self.assertEqual(self.parse("--queue-timeout", "60", "--", "true").queue_timeout, 60)

    def test_defaults(self):
        opts = self.parse("--", "true")
        self.assertEqual((opts.timeout, opts.image, opts.docker, opts.light, opts.net), (3600, "localhost/dg-run:20261216", False, False, False))

    def test_list_needs_no_command(self):
        self.assertTrue(self.parse("--list").list)

    def test_runner_name_from_option_or_environment(self):
        self.assertIsNone(self.parse("--", "true").runner)
        self.assertEqual(self.parse("-r", "second", "--", "true").runner, "second")
        with mock.patch.dict(os.environ, DG_RUN_RUNNER="from-env"):
            self.assertEqual(self.parse("--", "true").runner, "from-env")
            self.assertEqual(self.parse("--runner", "explicit", "--", "true").runner, "explicit")

    def test_timeout_from_option_or_environment(self):
        self.assertEqual(self.parse("--", "true").timeout, 3600)
        with mock.patch.dict(os.environ, DG_RUN_TIMEOUT="10800"):
            self.assertEqual(self.parse("--", "true").timeout, 10800)
            self.assertEqual(self.parse("--timeout", "600", "--", "true").timeout, 600)
        for bad, message in (("3h", "DG_RUN_TIMEOUT must be a whole number"), ("90000", "timeout must be between 1 and 86400")):
            with self.subTest(bad), mock.patch.dict(os.environ, DG_RUN_TIMEOUT=bad):
                self.assertIn(message, self.refused("--", "true"))

    def test_runners_is_a_maintenance_word(self):
        opts = self.parse("runners")
        self.assertEqual((opts.action, opts.command), ("runners", []))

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
            ("-r", "Upper", "--", "true"): "use lowercase letters, digits and dashes for the runner name",
            ("-r", "a/b", "status"): "use lowercase letters, digits and dashes for the runner name",
            ("--light", "runners"): "run options cannot be combined",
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

    def test_a_project_prefix_keeps_client_caches_apart_and_none_keeps_the_old_ids(self):
        root = Path(tempfile.mkdtemp(dir=self.root))
        plain = load(install(Path(tempfile.mkdtemp(dir=self.root))))
        self.assertEqual(plain.project_prefix(), "")
        self.assertEqual(plain.project_id(root, "dg-shared", "work", plain.project_prefix()),
                         hashlib.sha256(b"shared:dg-shared").hexdigest()[:32])
        staging = load(install(Path(tempfile.mkdtemp(dir=self.root)), runner=json.dumps({**SEVERAL, "project_prefix": "staging"})))
        other = load(install(Path(tempfile.mkdtemp(dir=self.root)), runner=json.dumps({**SEVERAL, "project_prefix": "other"})))
        ids = {c.project_id(root, "dg-shared", "work", c.project_prefix()) for c in (plain, staging, other)}
        self.assertEqual(len(ids), 3)
        for bad in ("Upper", "a/b", 7):
            with self.subTest(bad), tempfile.TemporaryDirectory(dir=self.root) as scratch:
                client = load(install(Path(scratch), runner=json.dumps({**SEVERAL, "project_prefix": bad})))
                with self.assertRaisesRegex(ValueError, "invalid project_prefix"):
                    client.project_prefix()

    def test_several_runners_resolve_by_name_with_a_default(self):
        client = load(install(self.root, runner=SEVERAL))
        self.assertEqual(client.runner("ssh"), "test-runner-alias")
        self.assertEqual(client.runner("ssh", "first"), "test-runner-alias")
        self.assertEqual(client.runner("ssh", "second"), "second-runner-alias")
        self.assertEqual(list(client.runners()[0]), ["first", "second"])
        self.assertEqual(client.runners()[1], "first")

    def test_a_single_runner_is_named_default(self):
        client = load(install(self.root))
        self.assertEqual(client.runner("ssh", "default"), "test-runner-alias")
        with self.assertRaisesRegex(ValueError, "no runner 'second' in runner.json"):
            client.runner("ssh", "second")

    def test_refuses_unknown_names_and_broken_tables(self):
        cases = {
            "unknown name": (SEVERAL, "third", "no runner 'third' in runner.json"),
            "no default": ({"runners": {"first": RUNNER}}, None, "no valid runner 'ssh' in runner.json"),
            "default names nothing": ({"default": "gone", "runners": {"first": RUNNER}}, None, "no valid runner 'ssh' in runner.json"),
            "table not an object": ({"default": "first", "runners": []}, None, "no valid runner 'ssh' in runner.json"),
            "entry not an object": ({"default": "first", "runners": {"first": "alias"}}, None, "no valid runner 'ssh' in runner.json"),
            "hostile entry": ({"default": "first", "runners": {"first": {**RUNNER, "ssh": "-oProxyCommand=sh"}}}, None,
                              "no valid runner 'ssh' in runner.json"),
            "invalid name in file": ({"default": "Bad Name", "runners": {"Bad Name": RUNNER}}, "Bad Name", "no runner 'Bad Name'"),
        }
        for name, (content, chosen, message) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory(dir=self.root) as scratch:
                client = load(install(Path(scratch), runner=content))
                with self.assertRaisesRegex(ValueError, message):
                    client.runner("ssh", chosen)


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
        subprocess.run(["git", "init", "-q", str(self.project)], check=True, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.root)})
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
        self.assertIn("dg-run: 1 files, skipped {'private': 2}, tree ", err)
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

    def test_named_runner_gets_the_connection_and_its_host_is_checked(self):
        done = self.run_client("ok", "-p", "selftest", "-r", "second", "--", "true", runner=SEVERAL)
        self.assertEqual(done.returncode, 3, done.stderr)
        self.assertEqual(self.recorded("ssh-argv.json")[-2], "second-runner-alias")
        default = self.run_client("ok", "-p", "selftest", "--", "true", runner=SEVERAL)
        self.assertEqual(default.returncode, 3, default.stderr)
        self.assertEqual(self.recorded("ssh-argv.json")[-2], "test-runner-alias")
        # A receipt from another host than the chosen runner's is refused.
        elsewhere = {"default": "first", "runners": {"first": RUNNER, "second": {**SECOND, "host": "second-runner-host"}}}
        refused = self.run_client("ok", "-p", "selftest", "-r", "second", "--", "true", runner=elsewhere)
        self.assertEqual(refused.returncode, 125)
        self.assertIn("dg-run: invalid response identity", refused.stderr.decode())

    def test_project_prefix_reaches_the_request_and_a_malformed_one_stops_before_connecting(self):
        plain = self.run_client("ok", "-p", "selftest", "status")
        self.assertEqual(plain.returncode, 0, plain.stderr)
        self.assertEqual(self.recorded("request.json")["project"], hashlib.sha256(b"shared:selftest").hexdigest()[:32])
        done = self.run_client("ok", "-p", "selftest", "status", runner={**RUNNER, "project_prefix": "staging"})
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.recorded("request.json")["project"],
                         hashlib.sha256(b"client:staging\0shared:selftest").hexdigest()[:32])
        refused = self.run_client("ok", "-p", "selftest", "status", runner={**RUNNER, "project_prefix": "Not Valid"})
        self.assertEqual(refused.returncode, 125)
        self.assertIn("invalid project_prefix in runner.json", refused.stderr.decode())
        self.assertFalse((self.record / "ssh-argv.json").exists())

    def test_unknown_runner_stops_before_connecting(self):
        done = self.run_client("ok", "-p", "selftest", "-r", "third", "--", "true", runner=SEVERAL)
        self.assertEqual(done.returncode, 125)
        self.assertIn("no runner 'third' in runner.json", done.stderr.decode())
        self.assertFalse((self.record / "ssh-argv.json").exists())

    def test_runners_lists_the_table_without_connecting(self):
        done = self.run_client("ok", "runners", runner=SEVERAL)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.decode().splitlines(), [
            "first\ttest-runner-alias\ttest-runner-host\tdefault",
            "second\tsecond-runner-alias\ttest-runner-host",
        ])
        self.assertFalse((self.record / "ssh-argv.json").exists())
        empty = self.run_client("ok", "runners", runner=None)
        self.assertEqual((empty.returncode, empty.stdout), (125, b""))

    def sent_nothing(self):
        return list(self.record.iterdir()) == []

    def plain(self):
        folder = self.root / "plain"
        folder.mkdir()
        (folder / "letters.txt").write_text("private\n")
        return folder

    def test_a_maintenance_slip_lists_hashes_and_sends_nothing(self):
        # Reading this file would fail the snapshot, so a listing could not pass unseen.
        (self.project / ".dgignore").symlink_to("hello.txt")
        for origin in ("work", "pc"):
            for word in ("status", "clean", "prune", "runners"):
                for prefix in ([], ["--list"]):
                    for rest in ("extra", "--unknown"):
                        with self.subTest(origin=origin, word=word, prefix=prefix, rest=rest):
                            done = self.run_client("ok", *prefix, word, rest, origin=origin)
                            self.assertEqual((done.returncode, done.stdout), (2, b""))
                            self.assertIn(f"{word} takes no arguments", done.stderr.decode())
                            self.assertTrue(self.sent_nothing())

    def test_help_around_a_maintenance_word_sends_nothing(self):
        calls = [[word, flag] for word in ("status", "clean", "prune", "runners", "run") for flag in ("--help", "-h")]
        calls += [["--help", "clean"], ["-h", "--", "true"], ["--light", "--help", "true"], ["--list", "clean", "--help"]]
        for origin in ("work", "pc"):
            for argv in calls:
                with self.subTest(origin=origin, argv=argv):
                    done = self.run_client("ok", *argv, origin=origin)
                    self.assertEqual((done.returncode, done.stderr), (0, b""))
                    self.assertTrue(done.stdout.startswith(b"usage: dg-run"))
                    self.assertTrue(self.sent_nothing())

    def test_help_after_the_double_dash_reaches_the_runner(self):
        self.run_client("ok", "--", "clean", "--help")
        request = self.recorded("request.json")
        self.assertEqual((request["action"], request["argv"]), ("run", ["clean", "--help"]))

    def test_a_folder_outside_git_is_refused_without_the_flag(self):
        plain = self.plain()
        for origin in ("work", "pc"):
            for argv in (["--", "true"], ["--list"], ["--only", "letters.txt", "--", "true"]):
                with self.subTest(origin=origin, argv=argv):
                    done = self.run_client("ok", "-C", str(plain), *argv, origin=origin)
                    self.assertEqual((done.returncode, done.stdout), (125, b""))
                    self.assertIn("is not in a Git checkout", done.stderr.decode())
                    self.assertIn("--outside-git", done.stderr.decode())
                    self.assertTrue(self.sent_nothing())

    def test_the_flag_sends_or_lists_a_folder_outside_git(self):
        plain = self.plain()
        for origin in ("work", "pc"):
            with self.subTest(origin):
                done = self.run_client("ok", "-C", str(plain), "--outside-git", "--", "true", origin=origin)
                self.assertEqual(done.returncode, 3, done.stderr)
                self.assertEqual([row["p"] for row in self.recorded("request.json")["files"]], ["letters.txt"])
                done = self.run_client("ok", "-C", str(plain), "--outside-git", "--list", origin=origin)
                self.assertEqual((done.returncode, done.stdout), (0, b"letters.txt\n"))

    def test_maintenance_works_outside_git(self):
        done = self.run_client("ok", "-C", str(self.plain()), "-p", "selftest", "status")
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_linked_worktrees_and_folders_inside_a_checkout_are_sent(self):
        git = ["git", "-C", str(self.project), "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.root)}
        inner = self.project / "inner"
        inner.mkdir()
        (inner / "part.txt").write_text("part\n")
        linked = self.root / "linked"
        for args in (["add", "hello.txt", "inner"], ["commit", "-qm", "x"], ["worktree", "add", "-q", "--detach", str(linked)]):
            subprocess.run([*git, *args], check=True, env=env)
        for folder, files in ((linked, b"hello.txt\ninner/part.txt\n"), (inner, b"part.txt\n")):
            done = self.run_client("ok", "-C", str(folder), "--list")
            self.assertEqual((done.returncode, done.stdout), (0, files), done.stderr)

    def test_home_directory_is_refused(self):
        done = self.run_client("ok", "-p", "selftest", "-C", str(self.root), "--", "true")
        self.assertEqual(done.returncode, 125)
        self.assertIn("choose a project directory instead of the entire home", done.stderr.decode())


if __name__ == "__main__":
    unittest.main()
