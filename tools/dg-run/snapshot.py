"""Select and hash a working source tree without following its links (POSIX)."""

import hashlib
import os
import re
import stat
import subprocess
from collections import Counter
from fnmatch import fnmatchcase
from pathlib import Path


_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
_CACHES = frozenset("""
    .cache .direnv .gradle .mypy_cache .next .nuxt .parcel-cache .pnpm-store
    .pytest_cache .ruff_cache .svelte-kit .terraform .tox .turbo .venv
    __pycache__ build coverage dist node_modules target venv
""".split())
_PRIVATE = frozenset("""
    .git .svn .hg .ssh .gnupg .aws .azure .kube .docker .secrets .envrc .dev.vars
    .netrc .npmrc .pypirc .sentryclirc .git-credentials .htpasswd .pgpass .terraformrc
    .auth .credentials .password .token .tokens .secret secrets credentials
    auth.json auth.yaml auth.yml token.json tokens.json cookies.txt cookies.json
    kubeconfig id_rsa id_ed25519 id_ecdsa id_dsa pgdata dump.rdb appendonly.aof
    backups db-dumps
""".split())
_PRIVATE_FILE = re.compile(
    r"(?:^\.env(?:[.-].*)?$|^\.envrc\.|\.env$"
    r"|(?:^|[._-])(?:credentials?|secrets?|service[-_]?account|client_secret)"
    r"(?:[._-].*)?\.(?:json|ya?ml|toml|ini|xml|conf)$"
    r"|\.(?:pem|key|p8|p12|pfx|ppk|keystore|jks|kdbx|gpg|tfstate(?:\..*)?)$"
    r"|\.(?:db|sqlite[0-9]*)(?:[-.](?:shm|wal|journal|bak|gz|zst))?$"
    r"|\.(?:dump|bak|log|sql\.(?:gz|zst|bz2|xz|zip))$"
    r"|(?:^|[._-])(?:prod(?:uction)?|backup|dump|snapshot)(?:[._-].*)?\.sql$)"
)
_EXAMPLES = (".example", ".sample", ".template", ".dist")
_HIGH_CONFIDENCE = re.compile(
    rb"(?:github_pat_[a-zA-Z0-9_]{70,}|gh[pousr]_[a-zA-Z0-9]{36,}"
    rb"|(?:sk)-proj-[a-zA-Z0-9_-]{36,}|xox[baprs]-[0-9a-zA-Z-]{24,})"
)
_KEY = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:\r?\n|\\n)[A-Za-z0-9+/]{48}"
)


def in_git(root):
    """Whether this folder lies in a Git checkout, by the nearest .git above it."""
    for directory in (root, *root.parents):
        marker = directory / ".git"
        if marker.is_symlink():
            raise ValueError("refusing symlinked Git metadata")
        if marker.is_dir() and not any(marker.iterdir()):
            continue  # Some parent folders have an empty Git discovery barrier.
        if os.path.lexists(marker):
            return True
    return False


def _git_paths(root, tracked_only):
    """Return the selected paths and their ancestors, or None outside Git."""
    if not in_git(root):
        if tracked_only:
            raise ValueError("--tracked-only requires a Git worktree")
        return None
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="")
    command = [
        "git", "--no-pager", "-c", "core.hooksPath=/dev/null",
        "-c", "core.fsmonitor=false", "ls-files", "--cached", "-z",
    ]
    def listing(args):
        result = subprocess.run(
            [*args, "--", "."], cwd=root, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        if result.returncode:
            raise RuntimeError("Git could not list the working tree")
        return result.stdout.split(b"\0")

    # Include checked-out submodules' tracked sources. Only the untracked
    # traversal prunes generated directories. Check the private rules for both.
    entries = listing([*command, "--recurse-submodules"])
    if not tracked_only:
        others = [v for v in command if v != "--cached"]
        others.extend(["--others", "--exclude-standard"])
        others.extend(f"--exclude={name}/" for name in _CACHES | _PRIVATE)
        entries.extend(listing(others))
    paths = set()
    for raw in entries:
        path = os.fsdecode(raw)
        if not path:
            continue
        paths.add(path)
        path = path.rpartition("/")[0]
        while path and path + "/" not in paths:
            paths.add(path + "/")
            path = path.rpartition("/")[0]
    return paths


def _rules(fd, name, prefix=""):
    """Read a small regular ignore file. Never use a link as an ignore file."""
    try:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return ()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
        raise ValueError(f"invalid {name}")
    with os.fdopen(os.open(name, _FILE, dir_fd=fd), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError(f"invalid {name}")
        data = stream.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError(f"oversized {name}")
    lines = (line.strip() for line in data.decode("utf-8-sig").splitlines())
    return tuple((prefix, line) for line in lines if line and not line.startswith("#"))


def _ignored(path, name, is_dir, rules):
    ignored = False
    for prefix, rule in rules:
        if rule.endswith("/") and not is_dir:
            continue
        pattern = rule.removeprefix("!").rstrip("/")
        candidate = path[len(prefix):] if "/" in pattern else name
        pattern = pattern.lstrip("/")
        if fnmatchcase(candidate, pattern) or (
            pattern.startswith("**/") and fnmatchcase(candidate, pattern[3:])
        ):
            ignored = not rule.startswith("!")
    return ignored


def _safe_text(value):
    return value.isprintable() and "\\" not in value


def _safe_link(target, depth):
    # Only leading ".." components may climb. A link in "a/../b" could
    # otherwise make the parent step cross the receiver's root.
    if not target or target.startswith("/") or not _safe_text(target):
        return False
    for part in target.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            depth -= 1
            if depth < 0:
                return False
        else:
            depth = 0
    return True


def _hash(fd, name, path, info):
    digest = hashlib.sha256()
    tail = b""
    with os.fdopen(os.open(name, _FILE, dir_fd=fd), "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or not os.path.samestat(info, before):
            raise RuntimeError("source changed during snapshot")
        while chunk := stream.read(1024 * 1024):
            block = tail + chunk
            if (b"-----BEGIN " in block and _KEY.search(block)) or _HIGH_CONFIDENCE.search(block):
                return None
            tail = block[-160:]
            digest.update(chunk)
        after = os.fstat(stream.fileno())
        if before.st_ctime_ns != after.st_ctime_ns or stream.tell() != after.st_size:
            raise RuntimeError("source changed during snapshot")
    return {"p": path, "h": digest.hexdigest(), "n": after.st_size,
            "x": bool(after.st_mode & 0o111)}


def snapshot(root: Path, excludes=(), tracked_only=False, only=()) -> tuple[list[dict], dict[str, int]]:
    """Return sorted source records and counts of pruned entries.

    Root .dgignore and excludes use shell globs, matching basenames by
    default and root-relative paths when a slash is present. A trailing
    slash selects directories. Pruned directories count once. The optional
    positive selection is literal and never overrides an exclusion.
    """
    root = root.absolute()
    records = []
    skipped = Counter()
    selected_roots = set()
    parents = set()
    for item in only:
        name = Path(item)
        if name.is_absolute() or not name.parts or ".." in name.parts or not _safe_text(item):
            raise ValueError("--only expects a file or directory relative to the project")
        selected_roots.add(str(name))
        parents.update(str(parent) for parent in name.parents if parent.parts)

    def visit(fd, prefix, git_rules, whole):
        if selected is None:
            git_rules += _rules(fd, ".gitignore", prefix)
        with os.scandir(fd) as entries:
            for entry in entries:
                name = entry.name
                path = prefix + name
                lower = name.lower()
                is_dir = entry.is_dir(follow_symlinks=False)
                include = whole or path in selected_roots
                if not include and not (is_dir and path in parents):
                    skipped["outside_selection"] += 1
                elif not _safe_text(name):
                    skipped["unsafe_name"] += 1
                elif lower in _PRIVATE or (
                    not lower.endswith(_EXAMPLES) and _PRIVATE_FILE.search(lower)
                ):
                    skipped["private"] += 1
                elif (is_dir and lower in _CACHES and (selected is None or path + "/" not in selected)) or lower.endswith((".pyc", ".pyo")) or (
                    prefix.endswith(".yarn/") and lower in {"cache", "unplugged", "install-state.gz"}
                ):
                    skipped["cache"] += 1
                elif selected is not None and (path + "/" if is_dir else path) not in selected:
                    skipped["git"] += 1
                elif _ignored(path, name, is_dir, git_rules) or _ignored(path, name, is_dir, rules):
                    skipped["excluded"] += 1
                elif is_dir:
                    child = os.open(name, _DIR, dir_fd=fd)
                    try:
                        visit(child, path + "/", git_rules, include)
                    finally:
                        os.close(child)
                elif entry.is_symlink():
                    target = os.readlink(name, dir_fd=fd)
                    if _safe_link(target, prefix.count("/")):
                        records.append({"p": path, "l": target})
                    else:
                        skipped["unsafe_link"] += 1
                elif entry.is_file(follow_symlinks=False):
                    record = _hash(fd, name, path, entry.stat(follow_symlinks=False))
                    if record is None:
                        skipped["private_material"] += 1
                    else:
                        records.append(record)
                else:
                    skipped["special"] += 1

    fd = os.open(root, _DIR)
    try:
        selected = _git_paths(root, tracked_only)
        rules = _rules(fd, ".dgignore") + tuple(("", p) for p in excludes)
        visit(fd, "", (), not selected_roots)
    finally:
        os.close(fd)
    if selected_roots:
        missing = selected_roots.copy()
        for row in records:
            if not missing:
                break
            path = row["p"]
            while path:
                missing.discard(path)
                path = path.rpartition("/")[0]
        if missing:
            raise ValueError("--only selected a missing, empty or excluded path. Check --list without --only")
    records.sort(key=lambda record: record["p"])
    return records, dict(skipped)
