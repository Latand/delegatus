#!/usr/bin/env python3
"""Use the checkout installation boundary to close one approved resume setup."""

import argparse
import fcntl
import hashlib
import json
import os
import pathlib
import re
import runpy
import stat
import subprocess
import sys


def private_read(filename, limit):
    with os.fdopen(os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > limit):
            raise RuntimeError("private operator file required")
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise RuntimeError("operator file exceeds its bound")
        return data


def owned_lock_directory(lock_dir):
    directory = lock_dir.lstat()
    return (stat.S_ISDIR(directory.st_mode) and directory.st_uid == os.getuid()
            and not directory.st_mode & 0o002)


def apply(args, deploy, artifact):
    config = json.loads(private_read(args.config, 65536))
    raw = private_read(args.approval, 16384)
    if hashlib.sha256(raw).hexdigest() != args.approval_digest:
        raise RuntimeError("approval digest mismatch")
    approval = json.loads(raw)
    if approval.get("mode") != "apply":
        raise RuntimeError("explicit apply approval required")
    adapter = deploy["Checkout"](args.config)
    try:
        if adapter.plan != config:
            raise RuntimeError("checkout plan changed")
        if (adapter.head(artifact) != args.artifact_sha
                or adapter.command(["git", "status", "--porcelain", "--untracked-files=all"], cwd=artifact)):
            raise RuntimeError("clean reviewed maintenance revision required")
        if (approval["installId"] != adapter.install or approval["baselineSha"] != adapter.baseline["sha"]
                or approval["targetSha"] != adapter.target
                or adapter.head(adapter.checkout) != adapter.plan["checkoutHead"]
                or adapter.head(adapter.release) != adapter.target):
            raise RuntimeError("checkout plan differs from approved repair")
        lock_dir = adapter.state / "deploy-verdicts"
        if not owned_lock_directory(lock_dir):
            raise RuntimeError("checkout installation lock directory unavailable")
        lock_file = lock_dir / ("lock-" + adapter.install)
        with os.fdopen(os.open(lock_file, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "a") as lock:
            info = os.fstat(lock.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                raise RuntimeError("checkout installation lock unavailable")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            pointer = adapter.pointer.read_bytes()
            if (json.loads(pointer) != adapter.baseline
                    or adapter.pending_update() or adapter.jobs()
                    or deploy["path_present"](adapter.request_file) or deploy["path_present"](adapter.trial_file)):
                raise RuntimeError("checkout installation custody changed")
            record = json.loads(adapter.record_file.read_bytes())
            if (pathlib.Path(record["checkout"]).resolve() != adapter.checkout
                    or pathlib.Path(record["releasePointer"]).resolve() != adapter.pointer
                    or pathlib.Path(record["requestFile"]).resolve() != adapter.request_file
                    or pathlib.Path(record["releasesDir"]).resolve() / adapter.target[:12] != adapter.release):
                raise RuntimeError("checkout launcher topology differs from plan")
            if not deploy["ready"](adapter.serving(), adapter.baseline["sha"], placement=False):
                raise RuntimeError("serving checkout identity unavailable")
            environment = deploy["census_environment"](adapter.state)
            environment["LLV_RESUME_REPAIR_POINTER_DIGEST"] = hashlib.sha256(pointer).hexdigest()
            status = subprocess.run(
                [adapter.plan["bun"], "--no-env-file", str(artifact / "scripts/repair-checkout-resume.ts"),
                 "check-apply" if args.check_only else "apply", args.approval, args.approval_digest,
                 args.backup_dir, str(lock.fileno())],
                cwd=artifact, env=environment, stdin=subprocess.DEVNULL,
                timeout=300, pass_fds=(lock.fileno(),), check=False).returncode
            return status if status >= 0 else 128 - status
    finally:
        adapter.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, help="private checkout plan")
    parser.add_argument("--approval", required=True, help="private single-launch approval file")
    parser.add_argument("--approval-digest", required=True, help="SHA-256 recorded in the operator approval")
    parser.add_argument("--artifact-sha", required=True, help="reviewed maintenance commit")
    parser.add_argument("--backup-dir", required=True, help="existing private backup directory")
    parser.add_argument("--check-only", action="store_true", help="verify apply authority and lock without writing")
    args = parser.parse_args()
    if (sys.platform != "linux" or not os.getuid() or os.getuid() != os.geteuid()
            or not re.fullmatch(r"[a-f0-9]{40}", args.artifact_sha)
            or not re.fullmatch(r"[a-f0-9]{64}", args.approval_digest)):
        parser.error("unprivileged installation owner and full approved revisions required")
    artifact = pathlib.Path(__file__).resolve().parent.parent
    try:
        deploy = runpy.run_path(str(artifact / "scripts/deploy-checkout.py"))
        return apply(args, deploy, artifact)
    except Exception as error:
        # Exceptions from subprocesses and file reads can carry private values.
        print("Checkout resume maintenance refused (" + type(error).__name__ + ")", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
