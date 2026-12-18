"""Run an installed dg-run script as __main__ with its SSH transport replaced by fake_runner.py.

usage: harness.py RELEASE_DIR SCENARIO RECORD_DIR [dg-run arguments...]
The SSH argument vector the client built is written to RECORD_DIR/ssh-argv.json.
"""
import json
import runpy
import subprocess
import sys
from pathlib import Path

release, scenario, record = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
fake = Path(__file__).resolve().parent / "fake_runner.py"
real_popen = subprocess.Popen


class FakeTransport(real_popen):
    def __init__(self, args, *rest, **options):
        if isinstance(args, list) and args and args[0] == "/usr/bin/ssh":
            (record / "ssh-argv.json").write_text(json.dumps(args))
            args = [sys.executable, "-I", str(fake), scenario, str(record), str(release)]
        super().__init__(args, *rest, **options)


subprocess.Popen = FakeTransport
sys.argv = [str(release / "dg-run"), *sys.argv[4:]]
runpy.run_path(str(release / "dg-run"), run_name="__main__")
