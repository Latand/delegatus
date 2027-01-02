"""Send a burst of jobs to real serve.py sessions whose containers are faked, and watch what runs at once.

usage: python3 -I burst.py [DG_RUN_DIR]
prints twelve jobs and three guests on a 16-core runner, for the serve.py of
DG_RUN_DIR (default: this copy). Nothing is sent to a real runner: every
session is a local process with its own state folder, and its account, host
name, disk, memory, cores, load and /usr/bin/podman are replaced.
"""
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time

SOURCE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SOURCE))
from wire import VERSION, frame, pack, receive, tree_id  # noqa: E402

# A container is a shell that reports its cap, then waits for the test to end it.
PODMAN = """#!/bin/sh
[ "$1" = container ] && exit 1
while [ $# -gt 0 ]; do
  case "$1" in --name) name=$2;; --cpus=*) cpus=${1#--cpus=};; esac
  shift
done
echo "$cpus" > "$FAKE_RUNNING/$name.part" && mv "$FAKE_RUNNING/$name.part" "$FAKE_RUNNING/$name"
while [ -e "$FAKE_RUNNING/$name" ]; do sleep 0.05; done
"""
DRIVER = """
import collections, os, pathlib, pwd, runpy, shutil, socket, subprocess, sys, types
serve, home, podman, running, load = sys.argv[1:]
pwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=home, pw_name="test-account")
socket.gethostname = lambda: "test-runner.example"
shutil.disk_usage = lambda path: collections.namedtuple("usage", "total used free")(2**42, 0, 2**42)
os.cpu_count = lambda: 16
os.getloadavg = lambda: (float(open(load).read()), 0.0, 0.0)
real_access, real_read = os.access, pathlib.Path.read_text
os.access = lambda path, mode, **k: str(path) == "/dev/kvm" or real_access(path, mode, **k)
pathlib.Path.read_text = lambda self, *a, **k: "MemAvailable: 1073741824 kB\\n" if str(self) == "/proc/meminfo" else real_read(self, *a, **k)
class Popen(subprocess.Popen):
    def __init__(self, args, *rest, **options):
        if args[0] == "/usr/bin/podman":
            args, options["env"] = [podman, *args[1:]], {**os.environ, "FAKE_RUNNING": running}
        super().__init__(args, *rest, **options)
subprocess.Popen = Popen
runpy.run_path(serve, run_name="__main__")
"""


class Host:
    """One fake runner; `start` is a client session, `finish` ends its container."""

    def __init__(self, base, source=SOURCE, settings=()):
        self.base, self.sessions = Path(base).resolve(), []
        self.release, self.home, self.running = (self.base / n for n in ("release", "home", "running"))
        for folder in (self.release, self.home, self.running):
            folder.mkdir()
        for name in ("serve.py", "wire.py"):
            shutil.copy2(Path(source) / name, self.release / name)
        (self.release / "runner.json").write_text(json.dumps({"host": "test-runner", "account": "test-account", **dict(settings)}))
        self.podman = self.base / "podman"
        self.podman.write_text(PODMAN)
        self.podman.chmod(0o700)
        self.load = self.base / "load"
        self.set_load(0)

    def set_load(self, value):
        part = self.base / "load.part"
        part.write_text(str(value))
        part.replace(self.load)

    def start(self, kind, action="run"):
        session = Session(self, kind, len(self.sessions) + 1, action)
        self.sessions.append(session)
        return session

    def cores(self):
        """The CPU cap of every container that runs now."""
        return [int(p.read_text()) for p in self.running.iterdir() if p.suffix != ".part"]

    def close(self):
        for session in self.sessions:
            session.close()


class Session:
    def __init__(self, host, kind, number, action):
        self.host, self.kind, self.number = host, kind, number
        self.messages, self.events, self.id, self.result = [], queue.Queue(), None, None
        self.child = subprocess.Popen(
            [sys.executable, "-IB", "-c", DRIVER, *map(str, (host.release / "serve.py", host.home, host.podman, host.running, host.load))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        frame(self.child.stdin, b"M", pack(dict(
            v=VERSION, action=action, project=f"{number:032x}", tree=tree_id([]), files=[], argv=["true"] if action == "run" else [],
            image="vm:docker" if kind == "guest" else "localhost/dg-run:20261216", net=False, mounts=[], transient=False,
            clean_after=False, timeout=600, light=kind == "light", queue_timeout=600)))
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        try:
            while self.result is None:
                tag, payload = receive(self.child.stdout)
                if tag == b"N":
                    frame(self.child.stdin, b"Z")
                elif tag in (b"I", b"R", b"X"):
                    data = json.loads(payload)
                    self.id = data.get("id", self.id)
                    self.messages.append(data.get("message", data.get("error")))
                    if tag != b"I":
                        self.result = data
        except (OSError, EOFError, ValueError):
            pass

    def runs(self):
        return self.id is not None and (self.host.running / f"dg-job-{self.id}").exists()

    def waits(self):
        return self.messages[-1] if self.messages and "waiting " in self.messages[-1] else None

    def finish(self):
        (self.host.running / f"dg-job-{self.id}").unlink()

    def close(self):
        if self.runs():
            self.finish()
        self.child.stdin.close()
        if self.child.poll() is None:
            try:
                self.child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait(timeout=15)
        self.reader.join(timeout=15)
        self.child.stdout.close()


def until(condition, what, seconds=60):
    end = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > end:
            raise AssertionError("timed out waiting until " + what)
        time.sleep(0.02)


# Three guests among twelve jobs, as they arrive; slots leave room for all.
BURST = ["regular", "guest", "light", "regular", "light"] * 3
SLOTS = {"regular_slots": 9, "light_slots": 6}


def burst(host, kinds=BURST):
    """Every job asks at once, then the oldest running one ends, one at a time.

    Answers the jobs and cores running after each step and the order in which
    the jobs started."""
    for kind in kinds:
        session = host.start(kind)
        until(lambda: session.runs() or session.waits(), "the job runs or says why it waits")
    first = [s.waits() for s in host.sessions]
    steps, order = [], []
    while True:
        # Steady when every live job has run or stayed waiting for three polls.
        quiet = time.monotonic() + 1.6
        while time.monotonic() < quiet:
            for s in host.sessions:
                if s.number not in order and s.runs():
                    order.append(s.number)
                    quiet = time.monotonic() + 1.6
            time.sleep(0.02)
        cores = host.cores()
        steps.append((len(cores), sum(cores)))
        live = [s for s in host.sessions if s.runs()]
        if not live:
            return first, steps, order
        done = live[0]
        done.finish()
        until(lambda: done.result is not None, "the ended job reports")


def main():
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else SOURCE
    with tempfile.TemporaryDirectory() as tmp:
        host = Host(tmp, source, SLOTS)
        try:
            first, steps, order = burst(host)
            print(f"running at once: {steps[0][0]} jobs with {steps[0][1]} cores promised on 16")
            print(f"most at any step: {max(c for _, c in steps)} cores; jobs run: {len(order)}; started in order: {order}")
            print(f"exits: {sorted({s.result['exit'] for s in host.sessions})}")
            for s, why in zip(host.sessions, first):
                print(f"  {s.number:2} {s.kind:7} {why.split(', job ')[0] if why else 'ran at once'}")
        finally:
            host.close()


if __name__ == "__main__":
    main()
