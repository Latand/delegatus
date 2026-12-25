#!/usr/bin/env python3
"""Use the checkout installation boundary to close one approved resume setup."""

import argparse
import errno
import fcntl
import hashlib
import json
import os
import pathlib
import re
import runpy
import sqlite3
import stat
import subprocess
import sys


class RepairRefused(RuntimeError):
    """A fixed, value-free maintenance refusal."""


class RepairArguments(argparse.ArgumentParser):
    def error(self, _message):
        self.exit(2, "Checkout resume maintenance refused: valid maintenance arguments required\n")


def private_read(filename, limit):
    with os.fdopen(os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > limit):
            raise RepairRefused("private operator file required")
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise RepairRefused("operator file exceeds its bound")
        return data


def owned_lock_directory(lock_dir):
    try:
        directory = lock_dir.lstat()
    except OSError:
        return False
    return (stat.S_ISDIR(directory.st_mode) and directory.st_uid == os.getuid()
            and not directory.st_mode & 0o002)


def apply(args, deploy, artifact):
    config = json.loads(private_read(args.config, 65536))
    raw = private_read(args.approval, 16384)
    if hashlib.sha256(raw).hexdigest() != args.approval_digest:
        raise RepairRefused("approval digest mismatch")
    approval = json.loads(raw)
    if approval.get("mode") != "apply":
        raise RepairRefused("explicit apply approval required")
    try:
        adapter = deploy["Checkout"](args.config)
    except RuntimeError as error:
        # The adapter's exceptions can contain private values. Forward only
        # this exact, fixed plan binding refusal.
        if str(error) == "LLV_STATE_DIR must explicitly match the plan":
            raise RepairRefused("LLV_STATE_DIR must explicitly match the plan") from None
        raise
    try:
        if adapter.plan != config:
            raise RepairRefused("checkout plan changed")
        if (adapter.head(artifact) != args.artifact_sha
                or adapter.command(["git", "status", "--porcelain", "--untracked-files=all"], cwd=artifact)):
            raise RepairRefused("clean reviewed maintenance revision required")
        if (approval["installId"] != adapter.install or approval["baselineSha"] != adapter.baseline["sha"]
                or approval["targetSha"] != adapter.target
                or adapter.head(adapter.checkout) != adapter.plan["checkoutHead"]
                or adapter.head(adapter.release) != adapter.target):
            raise RepairRefused("checkout plan differs from approved repair")
        lock_dir = adapter.state / "deploy-verdicts"
        if not owned_lock_directory(lock_dir):
            raise RepairRefused("checkout installation lock directory unavailable")
        lock_file = lock_dir / ("lock-" + adapter.install)
        try:
            lock_fd = os.open(lock_file, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        except OSError:
            raise RepairRefused("checkout installation lock unavailable") from None
        with os.fdopen(lock_fd, "a") as lock:
            info = os.fstat(lock.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                raise RepairRefused("checkout installation lock unavailable")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RepairRefused("checkout installation lock busy") from None
            pointer = adapter.pointer.read_bytes()
            if (json.loads(pointer) != adapter.baseline
                    or adapter.pending_update() or adapter.jobs()
                    or deploy["path_present"](adapter.request_file) or deploy["path_present"](adapter.trial_file)):
                raise RepairRefused("checkout installation custody changed")
            record = json.loads(adapter.record_file.read_bytes())
            if (pathlib.Path(record["checkout"]).resolve() != adapter.checkout
                    or pathlib.Path(record["releasePointer"]).resolve() != adapter.pointer
                    or pathlib.Path(record["requestFile"]).resolve() != adapter.request_file
                    or pathlib.Path(record["releasesDir"]).resolve() / adapter.target[:12] != adapter.release):
                raise RepairRefused("checkout launcher topology differs from plan")
            if not deploy["ready"](adapter.serving(), adapter.baseline["sha"], placement=False):
                raise RepairRefused("serving checkout identity unavailable")
            environment = deploy["census_environment"](adapter.state)
            environment["LLV_RESUME_REPAIR_POINTER_DIGEST"] = hashlib.sha256(pointer).hexdigest()
            try:
                status = subprocess.run(
                    [adapter.plan["bun"], "--no-env-file", str(artifact / "scripts/repair-checkout-resume.ts"),
                     "check-apply" if args.check_only else "apply", args.approval, args.approval_digest,
                     args.backup_dir, str(lock.fileno())],
                    cwd=artifact, env=environment, stdin=subprocess.DEVNULL,
                    timeout=300, pass_fds=(lock.fileno(),), check=False).returncode
            except subprocess.TimeoutExpired:
                raise RepairRefused("checkout resume maintenance child timed out") from None
            return status if status >= 0 else 128 - status
    finally:
        adapter.close()


def maintenance_failure(error):
    if isinstance(error, OSError):
        code = errno.errorcode.get(error.errno)
        if code in ("ENOENT", "EACCES", "EPERM", "EBUSY", "EAGAIN", "ENOSPC", "EROFS", "EIO"):
            return code
    if isinstance(error, sqlite3.Error):
        code = getattr(error, "sqlite_errorname", None)
        if code in ("SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_CANTOPEN",
                    "SQLITE_CORRUPT", "SQLITE_IOERR", "SQLITE_FULL"):
            return code
    return None


def main():
    parser = RepairArguments(description=__doc__)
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
        print("Checkout resume maintenance refused: unprivileged installation owner and full approved revisions required",
              file=sys.stderr)
        return 2
    try:
        artifact = pathlib.Path(__file__).resolve().parent.parent
        deploy = runpy.run_path(str(artifact / "scripts/deploy-checkout.py"))
        return apply(args, deploy, artifact)
    except RepairRefused as error:
        print("Checkout resume maintenance refused: " + str(error), file=sys.stderr)
        return 2
    except Exception as error:
        code = maintenance_failure(error)
        suffix = ": " + code if code else ""
        print("Checkout resume maintenance refused" + suffix, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
