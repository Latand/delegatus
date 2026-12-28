#!/usr/bin/python3 -IB
"""Ask this runner's serve.py to remove idle caches, as `dg-run prune` would.

The runner prunes when a job starts, so a runner that gets no jobs keeps its
idle caches. A user timer of the service account runs this file beside
serve.py: it frames the same prune request the client sends, feeds it to
serve.py on standard input and prints the receipt. serve.py keeps every check
(account, host, dispatch lock, project lease); nothing here touches the caches.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

LIB = Path(__file__).resolve().parent
sys.path.insert(0, str(LIB))
from wire import VERSION, ProtocolError, frame, pack, receive, tree_id  # noqa: E402

# The project names whose cache the request reports on; prune itself covers
# every project. The client derives a named project the same way.
PROJECT = hashlib.sha256(b"shared:dg-run-prune-timer").hexdigest()[:32]


def request():
    return dict(v=VERSION, action="prune", project=PROJECT, tree=tree_id([]), files=[], argv=[],
                image="localhost/dg-run:20261216", net=False, mounts=[], transient=False,
                clean_after=False, timeout=3600, light=False)


def main(serve=LIB / "serve.py"):
    child = subprocess.Popen(["/usr/bin/python3", "-IB", str(serve)], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE)
    try:
        frame(child.stdin, b"M", pack(request()))
        while True:
            kind, payload = receive(child.stdout)
            if kind in (b"O", b"E"):
                continue
            data = json.loads(payload)
            if kind == b"X":
                print("dg-run-prune: " + str(data.get("error", "runner refused the request")), file=sys.stderr)
                return 1
            if kind == b"R":
                print("dg-run-prune: " + str(data.get("message", "")))
                return 0 if data.get("exit") == 0 else 1
    finally:
        child.stdin.close()
        child.stdout.close()
        child.wait(timeout=180)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, EOFError, ValueError, ProtocolError, subprocess.SubprocessError) as exc:
        print("dg-run-prune: " + str(exc), file=sys.stderr)
        sys.exit(125)
