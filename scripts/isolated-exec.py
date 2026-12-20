"""Linux entry for one explicitly selected recorded Bun test.

The trusted launcher supplies a reviewed, immutable export (including
.gate/bin/bun and node_modules), its physical dev:ino and a fresh private
parent with empty home, config, cache, data, state and tmp directories.
For custody, put the private manifest beside source, outside tmp.
Use a clean non-login shell, env -i and the absolute exported gate-slot.sh:
--record-isolated DEV:INO LOG [--manifest FILE --] bun test ./FILE [--timeout=MS]
The pin belongs to the reviewed source directory. The private parent and
its mount namespace must remain under the launcher's exclusive control.
This boundary never discovers tools, loads application modules or reads dotenv.
"""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import sys


def require(condition):
    if not condition:
        raise ValueError()


def physical(file, directory=True, private=False):
    info = file.lstat()
    require(file.is_absolute() and file.resolve(strict=True) == file)
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
    if private:
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return f"{info.st_dev}:{info.st_ino}"


source = Path.cwd()
box = source.parent
scripts = source / "scripts"
bun = source / ".gate/bin/bun"
tmp = box / "tmp"
base_paths = dict(HOME=box / "home", XDG_CONFIG_HOME=box / "config",
                  XDG_CACHE_HOME=box / "cache", XDG_DATA_HOME=box / "data",
                  LLV_STATE_DIR=box / "state", TMPDIR=tmp)
homes = """HOME USERPROFILE XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME
LLV_CLAUDE_HOME LLV_CODEX_HOME COPILOT_HOME CLAUDE_CONFIG_DIR CODEX_HOME
GEMINI_CLI_HOME OPENCLAW_STATE_DIR CLAUDE_CODE_TMPDIR""".split()


def dependency_link(item):
    # Resolve each component under the graph, including .bin/../package
    # layouts. Never follow a detour through an external directory.
    root = source / "node_modules"
    require(item.is_relative_to(root))
    parent, pending, hops = item.parent, [item.name], 0
    while pending:
        part = pending.pop()
        if part == "..":
            require(parent != root)
            parent = parent.parent
        else:
            target = parent / part
            info = target.lstat()
            if stat.S_ISLNK(info.st_mode):
                link = Path(os.readlink(target))
                hops += 1
                require(hops <= 40 and not link.is_absolute())
                pending.extend(reversed(link.parts))
            else:
                parent = target


def export_root(identity, inspect):
    require(source.name == "source" and physical(source) == identity)
    physical(box, private=True)
    require(all(re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", p) for p in box.parts[1:]))
    require(Path(__file__) == scripts / "isolated-exec.py")
    require(os.statvfs(source).f_flag & os.ST_RDONLY)
    # Require the filesystem itself to be read-only as well. A read-only
    # bind of a writable tree still has a mutable backing store.
    mount = False
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        fields = line.split()
        target = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
        require(not target.startswith(str(source) + "/"))
        if target == str(source):
            require(not mount and fields[3] == "/" and "ro" in fields[-1].split(","))
            mount = True
    require(mount)
    physical(bun, False)
    require(os.access(bun, os.X_OK))
    for name in ("gate-slot.sh", "gate-wait.ts", "cpu-admission.ts", "owned-runner.ts",
                 "check-test-preload.ts", "test-child-guardian.ts", "check-worker-entry.py",
                 "isolated-entry.ts", "isolated-environment.ts", "isolated-exec.py"):
        physical(scripts / name, False)
    physical(source / "test-preload.ts", False)
    physical(source / "node_modules")
    # A missing dependency must not fall through to a surrounding checkout.
    for ancestor in source.parents:
        for name in ("node_modules", "bunfig.toml", ".bunfig.toml"):
            try:
                (ancestor / name).lstat()
            except FileNotFoundError:
                continue
            raise ValueError()
    config = source / "bunfig.toml"
    physical(config, False)
    require(hashlib.sha256(config.read_bytes()).hexdigest() ==
            "ed8f2ed463f820d1a9c844bce4578391aee3b6eeff1a635d81d08d9cac62d71c")
    if inspect:
        def failed(_):
            raise ValueError()
        for parent, directories, files in os.walk(source, onerror=failed):
            for name in directories + files:
                item = Path(parent) / name
                require(name != ".env" and not name.startswith(".env."))
                require(name != ".git" and (name != "bunfig.toml" or item == config))
                if item.is_symlink():
                    dependency_link(item)
                else:
                    require(item.is_dir() or item.is_file())
        for directory in base_paths.values():
            physical(directory, private=True)
            require(not any(directory.iterdir()))


def test_args(args, injected):
    require(args[:2] == [str(bun), "test"])
    rest = args[2:]
    if injected:
        require(rest[:2] == ["--preload", str(scripts / "check-test-preload.ts")])
        rest = rest[2:]
    require(len(rest) in (1, 2))
    require(re.fullmatch(r"\./(?:[\w.-]+/)*[\w.-]+\.test\.[cm]?[jt]sx?", rest[0]))
    require(".." not in rest[0].split("/") and "node_modules" not in rest[0].split("/"))
    physical(source / rest[0], False)
    if len(rest) == 2:
        require(re.fullmatch(r"--timeout=[1-9]\d{0,8}", rest[1]))


def original():
    items = Path("/proc/self/environ").read_bytes().split(b"\0")
    result = {}
    for item in items:
        if item:
            key, value = item.decode().split("=", 1)
            require(key and key not in result)
            result[key] = value
    return result


def launch(phase, args, env):
    # Rebuild from named fields. Unknowns (including shell imports and Bun
    # startup options) never reach the interpreter. No values in receipts.
    remaining = env.copy()
    child = {}

    def take(name, value=None, optional=False):
        if optional and name not in remaining:
            return None
        actual = remaining.pop(name)
        require(actual and (value is None or actual == str(value)))
        child[name] = actual
        return actual

    for name in ("_", "SHLVL", "PWD"):
        if name in remaining:
            value = remaining.pop(name)
            if name == "PWD":
                require(value == str(source))
            elif name == "SHLVL":
                require(re.fullmatch(r"[0-9]{1,2}", value))
            else:
                require(value in ("/usr/bin/python3", "/bin/bash", "/usr/bin/bash", str(bun)))
    first = phase == "record"
    pin = args.pop(0) if first else take("LLV_ISOLATED_SOURCE")
    export_root(pin, first)
    child["LLV_ISOLATED_SOURCE"] = pin
    layout = [physical(directory, private=True) for directory in (box, *base_paths.values())]
    layout_hash = hashlib.sha256("\0".join(layout).encode()).hexdigest()
    if not first:
        take("LLV_ISOLATED_LAYOUT", layout_hash)
    child["LLV_ISOLATED_LAYOUT"] = layout_hash
    defaults = dict(PATH=f"{bun.parent}:/usr/bin", LANG="C.UTF-8", TZ="UTC", NODE_ENV="test",
                    LLV_GATE_RUNNER="off", LLV_VIEWER_CONTROL_URL="http://127.0.0.1:1",
                    LLV_GATE_BUN=str(bun))
    for name, value in defaults.items():
        take(name, value, first)
        child[name] = value

    supervised = phase in ("initial", "restart", "test")
    ready = supervised or phase in ("guardian", "service")
    paths = base_paths.copy()
    if ready:
        startup = Path(remaining["LLV_TEST_STARTUP_HOME"]).parent
        require(startup.parent == tmp and re.fullmatch(r"llv-test-run-[A-Za-z0-9]+", startup.name))
        physical(startup, private=True)
        for name in homes:
            if name != "XDG_CACHE_HOME":
                paths[name] = startup / name.lower()
        for name in ("CLAUDE_HOME", "CODEX_HOME"):
            paths["DELEGATUS_" + name] = paths["LLV_" + name]
        take("LLV_TEST_STARTUP_HOME", paths["HOME"])
    for name, directory in paths.items():
        physical(directory, private=True)
        take(name, directory, first)
        child[name] = str(directory)
    for directory in (paths["HOME"], paths["XDG_CONFIG_HOME"]):
        require(not any(p.name in (".bunfig.toml", "bunfig.toml", ".env") or p.name.startswith(".env.")
                        for p in directory.iterdir()))

    native = Path(pwd.getpwuid(os.getuid()).pw_dir)
    physical(native)
    child["LLV_ISOLATED_MACHINE_HOME"] = str(native)
    for name, directory in dict(BUN_INSTALL_CACHE_DIR=native / ".bun/install/cache",
                                UV_CACHE_DIR=native / ".cache/uv", GOMODCACHE=native / "go/pkg/mod").items():
        if take(name, directory, True):
            physical(directory)
    runtime = Path("/run/user") / str(os.getuid())
    if take("XDG_RUNTIME_DIR", runtime, True):
        physical(runtime, private=True)
        take("DBUS_SESSION_BUS_ADDRESS", f"unix:path={runtime}/bus")
    root = Path(take("LLV_GATE_CHECK_ROOT")) if "LLV_GATE_CHECK_ROOT" in remaining else tmp
    if "LLV_GATE_CHECK_ROOT" in child:
        take("LLV_GATE_CHECK_ROOT_DIRECTORY_IDENTITY", physical(root, private=True))
        take("LLV_GATE_CHECK_LAUNCH_ROOT", root)
    if "LLV_ATTEMPT_TIMING_ROOT" in remaining:
        take("LLV_ATTEMPT_TIMING_ROOT", root.parent)
        take("LLV_ATTEMPT_TIMING_ROOT_IDENTITY", physical(root.parent, private=True))
    timeout = take("LLV_OWNED_RUN_TIMEOUT_MS", optional=first)
    require(timeout is None or re.fullmatch("[1-9][0-9]{0,8}", timeout))

    if first:
        log = Path(args.pop(0))
        require(log.parent == root and re.fullmatch(r"[\w-]+\.log", log.name))
        manifest = []
        if args[0] == "--manifest":
            require(args[2] == "--" and Path(args[1]).parent == (box if root == tmp else root))
            physical(Path(args[1]), False, True)
            manifest, args = args[:3], args[3:]
        require(args[0] == "bun")
        args[0] = str(bun)
        test_args(args, False)
        args = [str(scripts / "gate-wait.ts"), "--record", str(log), *manifest, *args]
    else:
        take("NODE_OPTIONS", "--max-old-space-size=11264")
        timing = Path(take("LLV_GATE_TIMING_DIRECTORY"))
        require(timing.parent == root and re.fullmatch(r"[\w-]+\.log\.gate", timing.name))
        take("LLV_GATE_TIMING_DIRECTORY_IDENTITY", physical(timing, private=True))
        if take("LLV_RECORDED_CHECK_WAIT_ROOT", timing / "queue-timing", True):
            physical(timing / "queue-timing", private=True)
        if take("LLV_RECORDED_CHECK_DIRECTORY", timing, True):
            require(re.fullmatch("[a-f0-9]{64}", take("LLV_RECORDED_CHECK_ID")))
        omit = set(homes + ["DELEGATUS_CLAUDE_HOME", "DELEGATUS_CODEX_HOME", "LLV_TEST_STARTUP_HOME",
                            "LLV_ISOLATED_MACHINE_HOME", "NODE_OPTIONS"])
        omit.remove("XDG_CACHE_HOME")
        context = b"".join(f"{key}={child[key]}\0".encode() for key in sorted(child.keys() - omit))
        take("LLV_ISOLATED_CONTEXT", hashlib.sha256(context).hexdigest())
        if phase == "admission":
            take("LLV_GATE_WAIT_STARTED", timing / "running", True)
            if take("LLV_GATE_RECORD_WAIT_ONLY", timing / "wait-only.json", True):
                require(args[1] == "--wait")
            require(args[0] == str(scripts / "cpu-admission.ts"))
        elif take("LLV_OWNED_RUN_CPU_SLICE", "delegatus-agents-work.slice", True):
            take("LLV_OWNED_RUN_CPU_QUOTA", "300")
        if phase in ("runner", "restart", "service"):
            require(args[0] == str(scripts / "owned-runner.ts"))
        if phase == "runner":
            command = args[1:]
            if command[:3] == ["/bin/bash", str(scripts / "gate-slot.sh"), "--in-cpu-scope"]:
                require("LLV_OWNED_RUN_CPU_SLICE" in child)
                command = command[3:]
            elif command[0] == "--portable":
                require("LLV_OWNED_RUN_CPU_SLICE" not in child)
                command = command[1:]
            test_args(command, False)
        if phase == "guardian":
            require(args[0] == str(scripts / "test-child-guardian.ts"))
            ledger = Path(args[1])
            require(ledger.parent.parent == tmp and (
                (ledger.name == "children.jsonl" and ledger.parent.name.startswith("delegatus-owned-run-"))
                or (ledger.name == "owned-test-children.jsonl" and ledger.parent.name.startswith("llv-test-run-"))))
            physical(ledger.parent, private=True)
            physical(ledger, False, True)
        if supervised:
            test_args(args[1:] if phase == "restart" else args, True)

    if ready:
        journal = Path(take("LLV_GATE_SANDBOX_RECORD"))
        require(journal.parent.parent == tmp and journal.name == "sandboxes.ndjson"
                and journal.parent.name.startswith("delegatus-gate-record-"))
        physical(journal.parent, private=True)
        physical(journal, False, True)
        broker = json.loads(take("LLV_CHECK_BROKER"))
        require(set(broker) == {"port", "nonce"} and 0 < broker["port"] < 65536
                and re.fullmatch("[a-f0-9-]{36}", broker["nonce"]))
        for name in ("LLV_GATE_TASK_WARNING_SHOWN", "LLV_PORTABLE_TEST_WARNING_SHOWN"):
            take(name, "1", True)
        if supervised or phase == "guardian" or "LLV_CPU_WAIT_ROOTS" in remaining:
            waits = json.loads(take("LLV_CPU_WAIT_ROOTS"))
            require(isinstance(waits, list) and 1 <= len(waits) <= 2 and len(set(waits)) == len(waits))
            for value in waits:
                budget = Path(value)
                require(budget.parent == native / ".cache/delegatus-cpu" and budget.name.startswith("budget-"))
                physical(budget, private=True)
        if take("LLV_GATE_SLOT_LEASE", optional=True):
            lease = json.loads(child["LLV_GATE_SLOT_LEASE"])
            require(set(lease) == {"slot", "owner"} and set(lease["owner"]) == {"pid", "startIdentity", "bootEpoch"})
            require(re.fullmatch(r"/var/tmp/llv-heavy-gate\.slot[1-9]\d*\.lock", lease["slot"]))
            physical(Path(lease["slot"]), False)
            issuer = json.loads(take("LLV_GATE_SLOT_BROKER"))
            require(set(issuer) == {"port", "nonce"} and 0 < issuer["port"] < 65536
                    and re.fullmatch("[a-f0-9-]{36}", issuer["nonce"]))

    if supervised:
        require(int(take("LLV_CHECK_ENTRY_SUPERVISOR")) == os.getppid() > 1)
        require(int(take("LLV_CHECK_ENTRY_PID")) == (0 if phase == "initial" else os.getpid()))
        portable = int(take("LLV_PORTABLE_TEST_RUNNER_PID"))
        if "LLV_OWNED_TEST_RUNNER_PID" in remaining:
            require(portable == 0 and int(take("LLV_OWNED_TEST_RUNNER_PID")) == os.getpid())
            group = take("LLV_OWNED_TEST_RUN_CGROUP")
            require(f"0::{group}" in Path("/proc/self/cgroup").read_text().splitlines())
            require(re.fullmatch("[a-f0-9]{32}", take("INVOCATION_ID")))
        else:
            require(portable == os.getpid())
    require(not remaining)
    if phase == "service":
        # Manager settings are outside the launch. Only the two kernel/service
        # bindings used by the watchdog and custody can enter the new process.
        invocation, notify = os.environ["INVOCATION_ID"], os.environ["NOTIFY_SOCKET"]
        require(os.environ.get("LLV_RECORDED_CHECK_ID") == child.get("LLV_RECORDED_CHECK_ID"))
        require(re.fullmatch("[a-f0-9]{32}", invocation))
        require(notify == str(runtime / "systemd/notify") or notify == "/run/systemd/notify")
        require(Path(notify).is_socket() and Path(notify).resolve(strict=True) == Path(notify))
        child.update(INVOCATION_ID=invocation, NOTIFY_SOCKET=notify, LLV_ISOLATED_LAUNCH=digest)

    child["LLV_ISOLATED_PHASE"] = phase
    # The entry supervisor rewrites only the fixed-width test proof on exec.
    # Bun verifies those fields independently against this PID and cgroup.
    changed = {"LLV_CHECK_ENTRY_PID", "LLV_PORTABLE_TEST_RUNNER_PID",
               "LLV_OWNED_TEST_RUNNER_PID", "LLV_OWNED_TEST_RUN_CGROUP"} if phase in ("initial", "test") else set()
    raw = b"".join(f"{key}={child[key]}\0".encode() for key in sorted(child.keys() - changed))
    child["LLV_ISOLATED_PROOF"] = hashlib.sha256(raw).hexdigest()
    flags = ["--no-env-file", "--preload", str(scripts / "isolated-entry.ts")]
    if phase in ("initial", "test"):
        args = ["test", *flags, *args[2:]]
    else:
        args = [*flags, *args]
    print(f"isolated {phase} dispatch accepted", file=sys.stderr, flush=True)
    os.execve(bun, [str(bun), *args], child)


try:
    stage, *arguments = sys.argv[1:]
    require(stage in {"record", "admission", "runner", "restart", "guardian", "service", "initial", "test"})
    if stage == "service":
        digest, *arguments = arguments
        filename = Path(arguments[2])
        require(filename.parent.parent == tmp and filename.parent.name.startswith("delegatus-owned-run-")
                and filename.name == "launch.json" and arguments[1] == "--service")
        physical(filename.parent, private=True)
        physical(filename, False, True)
        data = filename.read_bytes()
        require(hashlib.sha256(data).hexdigest() == digest)
        launch_data = json.loads(data)
        require(launch_data["cwd"] == str(source) and not launch_data.get("namespace"))
        incoming = launch_data["env"]
    else:
        incoming = original()
    launch(stage, arguments, incoming)
except Exception:
    label = stage if "stage" in globals() and stage in {
        "record", "admission", "runner", "restart", "guardian", "service", "initial", "test"} else "gate"
    print(f"isolated {label} dispatch refused", file=sys.stderr, flush=True)
    sys.exit(69)
