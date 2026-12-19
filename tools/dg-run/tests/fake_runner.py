"""A stand-in for the runner's serve.py, speaking the same framed protocol on stdin/stdout.

usage: fake_runner.py SCENARIO RECORD_DIR
The request and the uploaded file bodies are written to RECORD_DIR for assertions.
"""
import contextlib
import hashlib
import json
import sys
import tarfile
from pathlib import Path

sys.path.insert(0, sys.argv[3])
from wire import Download, frame, pack, receive, unpack  # noqa: E402

HOST = "test-runner-host"
scenario, record = sys.argv[1], Path(sys.argv[2])
source, sink = sys.stdin.buffer, sys.stdout.buffer


def event(tag, data):
    frame(sink, tag, json.dumps(data).encode())


tag, payload = receive(source)
assert tag == b"M", tag
req = unpack(payload)
(record / "request.json").write_text(json.dumps(req, sort_keys=True))
identity = dict(host=HOST, project=req["project"], tree=req["tree"], id="0" * 24)

if scenario == "eof":
    sys.exit(0)
if scenario == "refuse":
    event(b"X", {"error": "runner queue is closed"})
    sys.exit(0)
if scenario == "early-result":
    event(b"R", {**identity, "message": "done", "exit": 0, "action": req["action"]})
    sys.exit(0)
if scenario == "unknown-file":
    frame(sink, b"N", pack(["f" * 64]))
    with contextlib.suppress(EOFError):
        receive(source)
    sys.exit(0)

if req["action"] == "run":
    wanted = sorted(row["h"] for row in req["files"] if "h" in row)
    frame(sink, b"N", pack(wanted))
    bodies = {}
    with tarfile.open(mode="r|gz", fileobj=Download(source)) as archive:
        for member in archive:
            body = archive.extractfile(member).read()
            assert hashlib.sha256(body).hexdigest() == member.name
            bodies[member.name] = body.decode()
    (record / "uploaded.json").write_text(json.dumps(bodies, sort_keys=True))
    frame(sink, b"O", b"command stdout\n")
    frame(sink, b"E", b"command stderr\n")
    event(b"I", {**identity, "message": "running on test-runner-host"})

result = {**identity, "message": "test-runner-host, job " + identity["id"], "exit": 3 if req["action"] == "run" else 0,
          "action": req["action"]}
if scenario == "wrong-host":
    result["host"] = "another-host"
elif scenario == "wrong-tree":
    result["tree"] = "0" * 64
elif scenario == "wrong-project":
    result["project"] = "0" * 32
event(b"R", result)
