#!/usr/bin/python3 -IB
"""One SSH session, one snapshot and one isolated OCI container."""
import contextlib
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import selectors
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from wire import CHUNK, VERSION, Download, ProtocolError, encode, frame, pack, receive, tree_id, unpack

HOME = Path(pwd.getpwuid(os.getuid()).pw_dir)
ROOT = HOME / ".local/share/dg-run"
BASE_IMAGE = "localhost/dg-run:20261216"
VM_MODE = "vm:docker"
VM_IMAGE_ID = "f3a6b5711f72d446915fc35a9755f2153cb9b57d6958d2452f327a2697f18b51"
# Only the QEMU memory size changed. The guest kernel, base disk and
# dependency toolchain are identical to this original cache generation.
VM_CACHE_GENERATION = "a0c4eb4d59f1cb021de72f2913b4a87a1c578af90105717122295c66abdabd3a"
# Disk kept free under every admission, and the hours without a job after
# which a project cache, or a build or package bucket inside one, is removed.
# With one cache per branch, a 7-day limit filled the runner's disk in two
# days. runner.json may size both for its disk (`min_free_gib`, `idle_hours`).
# It may also size the slots and each job's caps for its CPUs and memory:
# concurrent regular (including --docker) and light jobs, the CPUs and memory
# of each profile, and the memory a job's admission leaves free beyond its own
# cap. Each value is (default, lowest, highest); a runner.json without a key
# keeps its default. `cpu_limit` is how many cores the running jobs may have
# been promised together, `load_limit` the load average from which no further
# job starts; both default from the cores of this host.
CORES = os.cpu_count() or 1
CAPACITY = {"min_free_gib": (32, 16, 1024), "idle_hours": (6, 1, 720),
            "regular_slots": (2, 1, 32), "light_slots": (2, 1, 64),
            "regular_cpus": (6, 1, 256), "regular_memory_gib": (22, 2, 1024),
            "docker_cpus": (6, 1, 256), "docker_memory_gib": (22, 20, 1024),
            "light_cpus": (2, 1, 256), "light_memory_gib": (4, 1, 1024),
            "memory_margin_gib": (4, 0, 1024),
            "cpu_limit": (CORES, 1, 4096), "load_limit": (2 * CORES, 1, 65536)}
# The keys that leave the memory check of regular jobs as it was.
UNSIZED_KEYS = {"min_free_gib", "idle_hours", "cpu_limit", "load_limit"}


def _settings():
    """Host name, service account, sizes and whether slots or memory are sized, from root-owned runner.json beside this file."""
    try:
        cfg = json.loads((Path(__file__).resolve().parent / "runner.json").read_text())
        host, account = cfg["host"], cfg["account"]
    except (OSError, LookupError, TypeError, ValueError):
        host = account = None
    if not all(isinstance(v, str) and v.isprintable() and v for v in (host, account)):
        raise SystemExit("dg-run runner has no valid host and account in runner.json")
    sizes = {}
    for name, (default, low, high) in CAPACITY.items():
        value = cfg.get(name, default)
        if type(value) is not int or not low <= value <= high:
            raise SystemExit(f"dg-run runner has an invalid {name} in runner.json, expected a whole number from {low} to {high}")
        sizes[name] = value
    return host, account, sizes, any(name in cfg for name in CAPACITY.keys() - UNSIZED_KEYS)


HOST, ACCOUNT, _SIZES, SIZED = _settings()
MIN_FREE = _SIZES["min_free_gib"] * 1024**3
IDLE_HOURS = _SIZES["idle_hours"]
SLOTS = _SIZES["regular_slots"]
LIGHT_SLOTS = _SIZES["light_slots"]
# CPUs and memory (GiB) per job profile. The pinned --docker guest image boots
# QEMU with 18 GiB, so a --docker cap below 20 GiB is refused at import.
LIMITS = {"regular": (_SIZES["regular_cpus"], _SIZES["regular_memory_gib"]),
          "docker": (_SIZES["docker_cpus"], _SIZES["docker_memory_gib"]),
          "light": (_SIZES["light_cpus"], _SIZES["light_memory_gib"])}
# A job is admitted only while this much memory beyond its own cap is
# available. The check reads the memory in use at that moment and reserves
# nothing: jobs admitted close together all count the same free memory, so
# caps that add up to more than the box has can still overcommit it. A runner
# whose runner.json sizes no slot, cap or margin checks light jobs only.
MEMORY_MARGIN = _SIZES["memory_margin_gib"]
# The caps above are what a job is promised. Unlike memory, they are counted
# for every running job, a --docker guest included, so jobs admitted close
# together cannot overcommit the cores. The load average follows a minute
# behind and also counts work dg-run did not start: it is the second bound.
CPU_LIMIT = _SIZES["cpu_limit"]
LOAD_LIMIT = _SIZES["load_limit"]


def profile(image, light):
    return "light" if light else "docker" if image == VM_MODE else "regular"


def memory_floor(name):
    """Available memory, in bytes, a job of this profile waits for; 0 when it waits for none."""
    if name != "light" and not SIZED:
        return 0
    return (LIMITS[name][1] + MEMORY_MARGIN) * 1024**3


PODMAN = "/usr/bin/podman"
SOURCE = sys.stdin.buffer
class TimedOutput:
    """Fail a stalled stream without keeping a project or CPU slot forever."""
    def write(self, payload):
        buf = memoryview(payload)
        end = time.monotonic() + 45
        while buf:
            left = end - time.monotonic()
            if left <= 0 or not select.select([], [1], [], left)[1]:
                raise Cancelled()
            try:
                count = os.write(1, buf)
            except BlockingIOError:
                continue
            if not count:
                raise Cancelled()
            buf = buf[count:]
            end = time.monotonic() + 45

    def flush(self):
        pass


OUTPUT = TimedOutput()
PROJECT = re.compile("[0-9a-f]{32}")
JOB = re.compile(r"([0-9a-f]{32})-([0-9a-f]{24})")
HASH = re.compile("[0-9a-f]{64}")
IMAGE = re.compile(r"(?:localhost|[a-z0-9][a-z0-9.-]*\.[a-z0-9.-]+)(?::\d+)?/[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?(?:@sha256:[a-f0-9]{64})?")
LOCK_NAMES = set("""package.json package-lock.json yarn.lock pnpm-lock.yaml bun.lock bun.lockb
    uv.lock pyproject.toml Pipfile.lock poetry.lock setup.py Cargo.lock Cargo.toml
    go.mod go.sum pom.xml gradle.lockfile composer.lock Gemfile.lock""".split())


class Cancelled(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ProtocolError(message)


def directory(p):
    p.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(p.is_dir() and p == p.resolve() and p.stat().st_uid == os.getuid(), "unexpected directory")
    return p


def safe_remove(path):
    require(path.parent in (ROOT / "cache", ROOT / "jobs"), "outside runner storage")
    require((path.parent.name == "cache" and PROJECT.fullmatch(path.name))
            or (path.parent.name == "jobs" and JOB.fullmatch(path.name)), "bad cleanup identity")
    if not path.exists():
        return
    require(path.is_dir() and path.resolve() == path and path.stat().st_uid == os.getuid(),
            "unexpected cleanup target")
    require(shutil.rmtree.avoids_symlink_attacks, "safe cleanup unavailable")
    try:
        shutil.rmtree(path)
    except PermissionError:
        # Build tools leave read-only directories. Repair only the directories
        # under our sealed job/cache path, without following user-created links.
        make_removable(path)
        shutil.rmtree(path)


def make_removable(path, parent_fd=None):
    fd = os.open(path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        require(os.fstat(fd).st_uid == os.getuid(), "unexpected directory owner")
        anchored = "/proc/self/fd/" + str(fd)
        os.chmod(anchored, 0o700)
        with os.scandir(anchored) as entries:
            for e in entries:
                if e.is_dir(follow_symlinks=False):
                    make_removable(e.name, fd)
    finally:
        os.close(fd)


def validate_path(path):
    require(isinstance(path, str) and 0 < len(path) <= 4096 and all(c.isprintable() for c in path),
            "invalid source path")
    parts = path.split("/")
    require(not any(p in ("", ".", "..", ".git") for p in parts), "unsafe source path")
    return parts


def validate_link(target, depth):
    require(isinstance(target, str) and 0 < len(target) <= 4096 and not target.startswith("/")
            and all(c.isprintable() for c in target), "invalid symbolic link")
    named = False
    for part in target.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            require(depth > 0 and not named, "symbolic link would escape the snapshot")
            depth -= 1
        else:
            named = True


def guest_space(rows):
    """Estimated unpacked source plus one aligned block per directory."""
    dirs = set()
    size = 0
    for row in rows:
        size += ((max(1, row.get("n", 0)) + 4095) // 4096) * 4096
        parent = row["p"].rpartition("/")[0]
        while parent and parent not in dirs:
            dirs.add(parent)
            parent = parent.rpartition("/")[0]
    return size + len(dirs)*4096


def admit_space(job_dir, image, total, sent, count):
    """Called under capture lock. Retain reservations until job deletion."""
    other = 0
    for folder in (ROOT / "jobs").iterdir():
        if folder == job_dir or not JOB.fullmatch(folder.name):
            continue
        marker = folder / "reserved-bytes"
        try:
            require(not folder.is_symlink(), "invalid reservation folder")
            s = marker.lstat()
            require(stat.S_ISREG(s.st_mode) and 0 < s.st_size < 32 and s.st_uid == os.getuid(),
                    "invalid reservation marker")
            value = int(marker.read_text(encoding="ascii"))
            require(value > 0, "nonpositive reservation")
            other += value
        except FileNotFoundError:
            # A finished job may be reclaimed concurrently.
            continue
    # The archive and maximum writable guest disks can grow while the
    # other slot uploads another project. Never admit both on one reserve.
    future = total + count*16384 + 41*1024**3 if image == VM_MODE else 0
    needed = MIN_FREE + sent + total + count*8192 + future + other
    require(shutil.disk_usage(ROOT).free >= needed, "insufficient free space for this snapshot")
    if future:
        with (job_dir / "reserved-bytes").open("x", encoding="ascii") as f:
            f.write(str(future))


def validate(req):
    require(isinstance(req, dict) and req.get("v") == VERSION, "update the dg-run client")
    require(req.get("action") in ("run", "status", "clean", "prune"), "unsupported operation")
    require(PROJECT.fullmatch(req["project"]), "invalid cache name")
    rows = req["files"]
    require(isinstance(rows, list) and tree_id(rows) == req["tree"], "invalid snapshot checksum")
    sizes = {}
    names = set()
    total = 0
    for r in rows:
        p = r["p"]
        pieces = validate_path(p)
        require(p not in names, "duplicate path")
        names.add(p)
        if "l" in r:
            require(set(r) == {"p", "l"}, "invalid symbolic link record")
            validate_link(r["l"], len(pieces) - 1)
        else:
            require(set(r) == {"p", "n", "h", "x"} and type(r["x"]) is bool and HASH.fullmatch(r["h"])
                    and type(r["n"]) is int and 0 <= r["n"] < 8 * 1024**3, "invalid file record")
            require(sizes.setdefault(r["h"], r["n"]) == r["n"], "inconsistent content size")
            total += r["n"]
    dirs = set()
    for name in names:
        parent = name.rpartition("/")[0]
        while parent and parent not in dirs:
            require(parent not in names, "file used as a directory")
            dirs.add(parent)
            parent = parent.rpartition("/")[0]
    if req["action"] != "run":
        require(not rows, "unexpected manifest")
        return sizes, total
    argv = req["argv"]
    require(isinstance(argv, list) and argv and argv[0] and all(isinstance(x, str) and "\0" not in x for x in argv), "invalid command")
    require(req["image"] == VM_MODE or (IMAGE.fullmatch(req["image"]) and "//" not in req["image"] and ".." not in req["image"]), "use a fully qualified image name")
    require(type(req["timeout"]) is int and 1 <= req["timeout"] <= 86400, "invalid timeout")
    budget = req.get("queue_timeout", 3600)
    require(type(budget) is int and 1 <= budget <= 86400, "invalid queue timeout")
    require(all(type(req[k]) is bool for k in ("net", "transient", "clean_after")), "invalid switch")
    require(type(req.get("light", False)) is bool, "invalid runner size")
    require(not (req.get("light") and req["image"] == VM_MODE), "VM requires a regular slot")
    require(not (req["transient"] and req["clean_after"]), "conflicting cache modes")
    if req["image"] == VM_MODE:
        require(guest_space(rows) < 24 * 1024**3,
                "snapshot larger than the Docker guest disk, narrow the selection with --only")
    mounts = req["mounts"]
    require(isinstance(mounts, list) and len(mounts) <= 64, "invalid cache paths")
    for i, name in enumerate(mounts):
        parts = validate_path(name)
        require(":" not in name and "," not in name and name not in dirs, "cache would mask source files")
        require(not any("/".join(parts[:j]) in names for j in range(1, len(parts) + 1)), "cache path crosses a file or link")
        require(not any(name == x or x.startswith(name + "/") or name.startswith(x + "/") for x in mounts[:i]), "overlapping caches")
    return sizes, total


def lock(name):
    f = open(ROOT / "locks" / name, "a+b")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        f.close()
        return None
    return f


def memory_available():
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1])*1024
    raise ProtocolError("cannot verify available memory")


def acquire(names, timeout=3600, after_upload=False, waiting=None):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        for name in names:
            f = lock(name)
            if f:
                return f
        if waiting is not None:
            waiting()
            waiting = None
        if after_upload:
            if select.select([SOURCE], [], [], .5)[0]:
                raise Cancelled()
        else:
            time.sleep(.5)
    raise ProtocolError("timed out waiting for a runner slot")


# One request owns its ticket by flock. Waiters do not reserve a slot
# while waiting for their cache, or a cache while waiting for a slot.
TICKET = re.compile(r"([0-9]{20})-(regular|light)-([0-9a-f]{32})-([0-9a-f]{24})")


def dispatch_lock():
    # Only tiny queue operations are performed while holding this lock.
    return acquire(["dispatch-v1"], timeout=20)


def waiting(bucket="waiting"):
    """Under dispatch_lock. A crashed SSH receiver leaves an unlocked file."""
    rows = []
    for path in sorted((ROOT / bucket).iterdir()):
        match = TICKET.fullmatch(path.name)
        if not match:
            continue
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            continue
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                ts, kind, key, job = match.groups()
                rows.append((int(ts), kind, key, job))
            else:
                path.unlink(missing_ok=True)
        finally:
            os.close(fd)
    return rows


def active_jobs():
    """Current lease owners, plus older clients and unreaped workspaces."""
    owners = waiting("granted")
    jobs = {p + "-" + job: pool == "light" for _, pool, p, job in owners}
    granted = {p for _, _, p, _ in owners}
    for folder in (ROOT/"jobs").iterdir():
        match = JOB.fullmatch(folder.name)
        if match and match[1] not in granted:
            jobs[folder.name] = (folder/"light").is_file()
    return jobs


def waiting_summary(rows, key):
    counts = {"regular": 0, "light": 0}
    own = []
    for since, kind, project, job in rows:
        counts[kind] += 1
        if project == key:
            own.append(dict(id=job, pool=kind, position=counts[kind],
                            seconds=max(0, (time.monotonic_ns()-since)//10**9)))
    return counts, own


def free_slot(pool):
    """Under dispatch_lock. The lock of one free slot of this pool, or None."""
    prefix, count = ("small-", LIGHT_SLOTS) if pool == "light" else ("slot-", SLOTS)
    for n in range(count):
        slot = lock(prefix + str(n))
        if slot:
            return slot
    return None


def pool_cpus(pool):
    """Cores to assume for a request of this pool whose ticket names none (an older release wrote it)."""
    return LIMITS["light"][0] if pool == "light" else max(LIMITS["regular"][0], LIMITS["docker"][0])


def ticket_cpus(bucket, row):
    """The cores the request behind this waiting() row was promised when it came in."""
    since, pool, project, job = row
    try:
        value = int((ROOT / bucket / f"{since:020d}-{pool}-{project}-{job}").read_text(encoding="ascii"))
    except (OSError, ValueError):
        value = 0
    return value if value > 0 else pool_cpus(pool)


def promised_cores(key=None):
    """Under dispatch_lock. Running jobs and the cores promised to them.

    A granted ticket lives from admission to the end of cleanup. A workspace
    without one still counts while its container holds the project's lease; a
    dead one holds nothing and waits for cleanup. `key` is a project whose
    lease the caller holds, so nothing of it can be running."""
    owners = [row for row in waiting("granted") if row[2] != key]
    cores = [ticket_cpus("granted", row) for row in owners]
    seen = {row[2] for row in owners} | {key}
    for folder in (ROOT / "jobs").iterdir():
        match = JOB.fullmatch(folder.name)
        if not match or match[1] in seen:
            continue
        seen.add(match[1])
        lease = lock("p-" + match[1])
        if lease:
            lease.close()
        else:
            cores.append(pool_cpus("light" if (folder / "light").is_file() else "regular"))
    return len(cores), sum(cores)


def host_full(cpus, running, promised):
    """"cores" or "load" when one more job of `cpus` cores has to wait, else None. A lone job never waits."""
    if not running:
        return None
    if promised + cpus > CPU_LIMIT:
        return "cores"
    return "load" if os.getloadavg()[0] >= LOAD_LIMIT else None


def eligible(rows):
    """Under dispatch_lock. The oldest request of each pool whose project's cache is free, and every project in `rows`."""
    seen = set()
    ready = {}
    for row in rows:
        _, kind, project, _ = row
        if project in seen:
            continue
        seen.add(project)
        if kind not in ready:
            held = lock("p-" + project)
            if held:
                held.close()
                ready[kind] = row
    return ready, seen


def held_back(ready, pool, cpus):
    """Under dispatch_lock. Whether an older eligible() request of the other pool keeps a job of `cpus` cores waiting."""
    for other, row in ready.items():
        slot = None if other == pool else free_slot(other)
        if not slot:
            continue
        slot.close()
        need = memory_floor(other)
        if other == "regular" and need:
            return True
        both = promised_cores()[1] + ticket_cpus("waiting", row) + cpus
        if both > CPU_LIMIT and not (need and memory_available() < need):
            return True
    return False


def try_admit(rows, key, job, pool, floor, cpus):
    """Select the oldest eligible request per pool, preserving cache order.

    A job waits for `floor` bytes of available memory; 0 skips that check.
    Where regular jobs have that check, an older one with its cache and a slot
    free holds back younger light jobs: only memory, cores or load can still
    delay it, and each light job admitted meanwhile would take some of them.

    Cores are kept the same way for an older request of either pool that has
    its cache and a slot free: unless both fit, the younger one waits, so no
    request is passed for ever. One that lacks memory keeps no cores."""
    place = next((n for n, row in enumerate(rows) if row[3] == job), None)
    require(place is not None, "job registration lost")
    ready, seen = eligible(rows[:place])
    if key in seen:
        return None, "cache"
    if pool in ready or held_back(ready, pool, cpus):
        return None, "queue"
    lease = lock("p-" + key)
    if not lease:
        return None, "cache"
    try:
        if floor and memory_available() < floor:
            return None, "memory"
        slot = free_slot(pool)
        if not slot:
            return None, "capacity"
        reason = host_full(cpus, *promised_cores(key))
        if reason:
            slot.close()
            return None, reason
        result = lease, slot
        lease = None
        return result, None
    finally:
        if lease:
            lease.close()


@contextlib.contextmanager
def admission(key, job, kind, announce, budget=3600):
    pool = "light" if kind == "light" else "regular"
    floor = memory_floor(kind)
    cpus = LIMITS[kind][0]
    with dispatch_lock():
        # The runner may have started draining since the request arrived. Checked
        # together with the ticket, no job can appear after a status read that
        # showed a draining runner with nothing running or queued.
        draining("run")
        ticket = ROOT/"waiting"/f"{time.monotonic_ns():020d}-{pool}-{key}-{job}"
        record = ticket.open("xb")
        fcntl.flock(record, fcntl.LOCK_EX | fcntl.LOCK_NB)
        record.write(str(cpus).encode("ascii"))
        record.flush()
    end = time.monotonic() + budget
    claims = None
    shown, last_notice = None, 0
    try:
        while time.monotonic() < end:
            if select.select([SOURCE], [], [], 0)[0]:
                raise Cancelled()
            with dispatch_lock():
                rows = waiting()
                if time.monotonic() >= end:
                    break
                claims, reason = try_admit(rows, key, job, pool, floor, cpus)
                if claims:
                    # The original open file stays locked across the rename,
                    # shutdown of an earlier job and the final cache cleanup.
                    ticket = ticket.rename(ROOT / "granted" / ticket.name)
                    break
                _, mine = waiting_summary(rows, key)
                q = next(r for r in mine if r["id"] == job)
                running, promised = promised_cores() if reason in ("queue", "cores", "load") else (0, 0)
            if shown is None or time.monotonic()-last_notice >= 90 or (
                    shown != reason and time.monotonic()-last_notice >= 15):
                limit = LIGHT_SLOTS if pool == "light" else SLOTS
                text = {"cache": "waiting for this project's cache, use a distinct -p NAME for a separate cache",
                        "queue": f"waiting for an earlier eligible request, {promised} of {CPU_LIMIT} cores are promised to {running} running jobs",
                        "memory": f"{kind} check waiting for at least {floor // 1024**3} GiB available",
                        "cores": f"waiting for {cpus} cores, {promised} of {CPU_LIMIT} are promised to {running} running jobs",
                        "load": f"waiting for the host load to fall below {LOAD_LIMIT}, it is {os.getloadavg()[0]:.1f} with {running} running jobs",
                        "capacity": f"waiting for a free {pool} slot, all {limit} busy"}[reason]
                announce(f"{text}, {pool} queue #{q['position']}, waited {q['seconds']}s, job {job}")
                shown, last_notice = reason, time.monotonic()
            remaining = max(0, end - time.monotonic())
            if select.select([SOURCE], [], [], min(.5, remaining))[0]:
                raise Cancelled()
        if not claims or time.monotonic() >= end:
            raise ProtocolError(f"job {job}: {pool} queue timeout after {budget}s, command did not start")
        if select.select([SOURCE], [], [], 0)[0]:
            raise Cancelled()
        yield claims
    finally:
        try:
            with dispatch_lock():
                if claims:
                    for fd in claims:
                        fd.close()
                ticket.unlink(missing_ok=True)
        finally:
            record.close()
            if claims:
                for fd in claims:
                    fd.close()


def prune():
    cleared = 0
    cutoff = time.time() - 3600 * IDLE_HOURS
    for folder in (ROOT / "cache").iterdir():
        if not PROJECT.fullmatch(folder.name) or folder.is_symlink():
            continue
        try:
            if folder.stat().st_mtime > cutoff:
                continue
            with dispatch_lock():
                if any(row[2] == folder.name for row in waiting()):
                    continue
                lease = lock("p-" + folder.name)
            if lease:
                with lease:
                    settle_jobs(folder.name)
                    if folder.exists() and folder.stat().st_mtime <= cutoff:
                        safe_remove(folder)
                        cleared += 1
        except (OSError, ProtocolError, subprocess.SubprocessError):
            continue
    return cleared


def receive_archive(wanted, sizes, incoming):
    stream = Download(SOURCE)
    if wanted:
        with gzip.GzipFile(mode="rb", fileobj=stream) as src:
            for key in wanted:
                header = tarfile.TarInfo.frombuf(src.read(512), "ascii", "strict")
                require(header.type == tarfile.REGTYPE and header.name == key and header.size == sizes[key],
                        "archive and request do not match")
                h = hashlib.sha256()
                left = header.size
                with (incoming / key).open("xb") as f:
                    while left:
                        chunk = src.read(min(left, CHUNK))
                        require(chunk, "short file transfer")
                        left -= len(chunk)
                        h.update(chunk)
                        f.write(chunk)
                require(h.hexdigest() == key, "source hash mismatch")
                padding = (-header.size) % 512
                require(src.read(padding) == bytes(padding), "bad tar padding")
            trailer = src.read(12288)
            require(1024 <= len(trailer) < 12288 and not any(trailer), "bad tar end")
    require(not stream.read(1) and stream.done, "unexpected data after archive")


def object_ok(src, length):
    try:
        st = src.lstat()
        return stat.S_ISREG(st.st_mode) and st.st_size == length and st.st_uid == os.getuid()
    except FileNotFoundError:
        return False


def populate(rows, repo, dst):
    for r in rows:
        target = dst / r["p"]
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if "l" in r:
            os.symlink(r["l"], target)
            continue
        key = r["h"]
        src = repo / key
        h = hashlib.sha256()
        with src.open("rb") as rd, target.open("xb") as wr:
            for part in iter(lambda: rd.read(CHUNK), b""):
                h.update(part)
                wr.write(part)
        if h.hexdigest() != key:
            src.unlink(missing_ok=True)
            raise ProtocolError("invalid cached object removed, retry")
        target.chmod(0o755 if r["x"] else 0o644)


def cache_args(cfg, cache, dst, guest_mounts=None):
    # Container-controlled paths below a bind mount are never followed by this process.
    image_ref = "kvm-" + VM_CACHE_GENERATION if guest_mounts is not None else cfg["image"]
    image_id = hashlib.sha256(image_ref.encode()).hexdigest()[:20]
    packages = directory(cache / "packages" / image_id)
    os.utime(packages, None)
    for group in ("build", "packages"):
        bucket = cache / group
        if not bucket.is_dir():
            continue
        require(bucket.resolve() == bucket, "unexpected cache folder")
        for old in bucket.iterdir():
            if (not old.is_symlink() and old.is_dir() and re.fullmatch(r"(?:[0-9a-f]{20}|[0-9a-f]{64})", old.name)
                    and old.stat().st_mtime < time.time() - 3600 * IDLE_HOURS and old.stat().st_uid == os.getuid()):
                make_removable(old)
                shutil.rmtree(old)
    args = ["-v", str(packages) + ":/cache:rw"]
    locks = [r for r in cfg["files"] if Path(r["p"]).name in LOCK_NAMES or
             re.fullmatch(r"(requirements[^/]*\.txt|.+\.csproj)", Path(r["p"]).name)]
    for mount in cfg["mounts"]:
        key = tree_id([image_id, mount, locks])
        if guest_mounts is not None:
            guest_mounts.append([mount, key])
            continue
        base = directory(cache / "build" / key)
        os.utime(base, None)
        directory(dst / mount)
        args += ["-v", f"{base}:/workspace/{mount}:rw"]
    return args


def event(kind, data):
    frame(OUTPUT, kind, encode(data))


def identity(job):
    return "dg-job-" + job


def ensure_stopped(job):
    """Never reclaim a directory while a container can still use it."""
    name = identity(job)
    result = subprocess.run([PODMAN, "container", "exists", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode == 1:
        return
    require(result.returncode == 0, "could not verify container status")
    check = subprocess.run([PODMAN, "container", "inspect", "--format",
                            '{{index .Config.Labels "io.dg-run.job"}} {{.Id}}', name],
                           text=True, capture_output=True, timeout=15)
    if check.returncode != 0:
        result = subprocess.run([PODMAN, "container", "exists", name], capture_output=True, timeout=10)
        require(result.returncode == 1, "could not verify container owner")
        return
    pair = check.stdout.strip().split()
    require(len(pair) == 2 and pair[0] == job and HASH.fullmatch(pair[1]), "unexpected container owner")
    subprocess.run([PODMAN, "rm", "--force", "--ignore", pair[1]], check=True, capture_output=True, timeout=45)


def settle_jobs(project):
    """Called only under this project's lease, including after an abrupt disconnection."""
    for path in (ROOT / "jobs").glob(project + "-*"):
        match = JOB.fullmatch(path.name)
        if match and match.group(1) == project:
            ensure_stopped(match.group(2))
            safe_remove(path)


def reap_orphans():
    for path in (ROOT / "jobs").iterdir():
        match = JOB.fullmatch(path.name)
        if match and not path.is_symlink():
            project = match.group(1)
            try:
                lease = lock("p-" + project)
                if lease:
                    with lease:
                        settle_jobs(project)
            except (OSError, ProtocolError, subprocess.SubprocessError):
                # A single damaged project must not block other jobs.
                continue


def command(cfg, job, cache, dst):
    image = cfg["image"]
    light = cfg.get("light", False)
    require(not (image == VM_MODE and light), "VM requires a regular slot")
    cpus, gib = LIMITS[profile(image, light)]
    memory = f"{gib}g"
    args = [PODMAN, "run", "--rm", "--name", identity(job), "--label", "io.dg-run.job=" + job,
            "--cgroup-parent=delegatus-agents-work.slice", f"--cpus={cpus}",
            "--memory="+memory, "--memory-swap="+memory, "--pids-limit=512" if light else "--pids-limit=1536",
            "--shm-size=512m" if light else "--shm-size=1g", "--init",
            "--user=0:0", "--security-opt=no-new-privileges", "--cap-drop=all",
            "--http-proxy=false", "--network=" + ("slirp4netns:allow_host_loopback=false" if cfg["net"] else "none"),
            "--pull=" + ("never" if image in (BASE_IMAGE, VM_MODE) else "missing"),
            "--timeout", str(cfg["timeout"] + 30), "--hostname", "dg-job",
            "--tmpfs", "/dg-home:rw,exec,nosuid,nodev,size=2g,mode=0700",
            "-v", f"{dst}:/workspace:" + ("ro" if image == VM_MODE else "rw"), "--workdir", "/workspace"]
    if image == VM_MODE:
        # Only the pinned hypervisor gets a device. Project code runs inside
        # a new guest. Pass its argv as data instead of appending to QEMU.
        require(HASH.fullmatch(VM_IMAGE_ID) and os.access("/dev/kvm", os.R_OK | os.W_OK),
                "Docker VM is unavailable on this runner")
        stage = directory(dst.parent / "vm")
        mounts = []
        args.extend(cache_args(cfg, cache, dst, mounts))
        with (stage / "job.json").open("xb") as fp:
            fp.write(encode(dict(id=job, tree=cfg["tree"], net=cfg["net"], mounts=mounts,
                                 workspace_bytes=guest_space(cfg["files"]), argv=cfg["argv"])))
        args.extend(["--read-only", "--device=/dev/kvm:rw", "--group-add=keep-groups",
                     "-v", str(stage) + ":/stage:rw", "--entrypoint=/usr/bin/python3",
                     "--", VM_IMAGE_ID, "-IB", "/opt/dgvm/launch.py"])
        return args
    args.extend(cache_args(cfg, cache, dst))
    env = dict(HOME="/dg-home", CI="1", DG_RUN_ID=job, DG_TREE=cfg["tree"],
               XDG_CACHE_HOME="/cache/xdg", npm_config_cache="/cache/npm",
               BUN_INSTALL_CACHE_DIR="/cache/bun", PIP_CACHE_DIR="/cache/pip",
               UV_CACHE_DIR="/cache/uv", GOCACHE="/cache/go-build", GOMODCACHE="/cache/go-mod",
               CARGO_HOME="/cache/cargo", GRADLE_USER_HOME="/cache/gradle",
               MAVEN_OPTS="-Dmaven.repo.local=/cache/m2", NUGET_PACKAGES="/cache/nuget",
               COMPOSER_CACHE_DIR="/cache/composer", CCACHE_DIR="/cache/ccache",
               COREPACK_HOME="/cache/corepack", NEXT_TELEMETRY_DISABLED="1")
    if image == BASE_IMAGE:
        # Podman owns the CPU and memory limits. There is no systemd user bus
        # inside this container for a nested Delegatus gate.
        env["DELEGATUS_AGENT_CPU"] = "off"
    for k, v in env.items():
        args += ["-e", k + "=" + v]
    return args + ["--entrypoint=", "--", image, *cfg["argv"]]


def execute(cmd, timeout, locks):
    begin = time.monotonic()
    child = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             pass_fds=tuple(f.fileno() for f in locks))
    try:
        with selectors.DefaultSelector() as sel:
            sel.register(child.stdout, selectors.EVENT_READ, b"O")
            sel.register(child.stderr, selectors.EVENT_READ, b"E")
            sel.register(SOURCE, selectors.EVENT_READ, None)
            last = 0
            while len(sel.get_map()) > 1 or child.poll() is None:
                now = time.monotonic()
                if now >= begin + timeout:
                    return 124
                if now - last >= 3:
                    require(shutil.disk_usage(ROOT).free >= MIN_FREE, "runner disk reserve reached")
                    last = now
                for k, _ in sel.select(.25):
                    if k.data is None:
                        raise Cancelled()
                    buf = os.read(k.fd, 65536)
                    if buf:
                        frame(OUTPUT, k.data, buf)
                    else:
                        sel.unregister(k.fd)
        code = child.wait()
        return code if code >= 0 else 128 - code
    finally:
        if child.poll() is None:
            child.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                child.wait(timeout=3)
            if child.poll() is None:
                child.kill()
                child.wait()
        child.stdout.close()
        child.stderr.close()


def guest_oom_events(path):
    """Return a count, never the contents of a guest's private console."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return None
            f.seek(max(st.st_size - 1024*1024, 0))
            return len(re.findall(rb"(?im)^\[[ 0-9.]+\] (?:memory cgroup )?out of memory: killed process [0-9]+", f.read(1024*1024)))
    except OSError:
        return None


def receipt(cache, info, state):
    """Replace the latest cached attempt atomically under the project lease."""
    note = cache / (info["id"] + ".receipt")
    row = {k: info.get(k) for k in ("project", "id", "start", "finished", "exit", "tree", "files")}
    for name in ("profile", "guest_oom"):
        if name in info:
            row[name] = info[name]
    row.update(state=state, bytes=info.get("bytes") if "start" in info else None)
    with note.open("xb") as fp:
        fp.write(encode(row))
    os.replace(note, cache / "last.json")


def describe_last(path, key, active, info):
    previous = path / "last.json"
    try:
        st = previous.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_size > 4096:
            return ""
        last = json.loads(previous.read_bytes())
        if last.get("project") != key or not JOB.fullmatch(key + "-" + last["id"]):
            return ""
        row = {k: last[k] for k in ("id", "start", "finished", "exit", "tree", "bytes", "files")}
        # Older receivers only stored completed attempts. A dead receiver may
        # leave a preparing/running record behind after the workspace is gone.
        state = last.get("state", "finished")
        if state in ("preparing", "running") and row["id"] not in active:
            state = "interrupted" if not (ROOT / "jobs" / (key + "-" + row["id"])).is_dir() else state
        if state == "finished" and type(row["exit"]) is int:
            result = f"exit {row['exit']}, uploaded {row['bytes']} bytes"
        elif state == "interrupted":
            result = "interrupted, no confirmed exit"
        elif state in ("preparing", "running"):
            result = state
        else:
            return ""
        row["state"] = state
        if last.get("profile") in ("regular", "light", "docker"):
            row["profile"] = last["profile"]
        if type(last.get("guest_oom")) is int:
            row["guest_oom"] = last["guest_oom"]
            if row["guest_oom"] > 0:
                result += f", guest OOM events {row['guest_oom']}"
        info["last"] = row
        return f", last cached job {row['id']}, {result}"
    except (ValueError, TypeError, KeyError, OSError, AttributeError):
        return ""


def run(cfg, sizes, total, info, announce, project_lease, slot):
    project = cfg["project"]
    job = info["id"]
    run_dir = ROOT / "jobs" / (project + "-" + job)
    phase = "setup"
    marked = False
    cache = run_dir / "cache" if cfg["transient"] else ROOT / "cache" / project
    try:
        # A single mkdir registers the cleanup identity before exposing any data.
        run_dir.mkdir(mode=0o700)
        if cfg.get("light"):
            (run_dir / "light").touch(exist_ok=False)
        directory(cache)
        # Mark the cache in use at the start and again at the end (finally
        # below), so prune() only ever sees the age of a cache no job touched.
        if not cfg["transient"]:
            os.utime(cache, None)
        objects = directory(cache / "source")
        incoming = directory(run_dir / "incoming")
        workspace = directory(run_dir / "work")
        wanted = [h for h, n in sizes.items() if not object_ok(objects / h, n)]
        sent = sum(sizes[h] for h in wanted)
        info.update(files=len(cfg["files"]), blobs=len(wanted), bytes=sent, source_bytes=total)
        if not cfg["transient"]:
            receipt(cache, info, "preparing")
            marked = True
        with acquire(["capture"], after_upload=True, waiting=lambda: announce("waiting for another upload")):
            signal.alarm(1800)
            admit_space(run_dir, cfg["image"], total, sent, len(cfg["files"]))
            announce(f"upload {len(wanted)}/{len(sizes)} objects ({sent} bytes), job {job}")
            frame(OUTPUT, b"N", pack(wanted))
            receive_archive(wanted, sizes, incoming)
            for key in wanted:
                os.replace(incoming / key, objects / key)
            populate(cfg["files"], objects, workspace)
            for item in objects.iterdir():
                if HASH.fullmatch(item.name) and item.name not in sizes:
                    item.unlink()
            os.utime(cache, None)
            signal.alarm(0)
        if select.select([SOURCE], [], [], 0)[0]:
            raise Cancelled()
        cmd = command(cfg, job, cache, workspace)
        phase = "container"
        info["start"] = int(time.time())
        if marked:
            receipt(cache, info, "running")
        announce(f"running on {HOST}, tree {cfg['tree'][:12]}, job {job}")
        signal.alarm(cfg['timeout'] + 35)
        code = execute(cmd, cfg['timeout'], (project_lease, slot))
        signal.alarm(0)
        info.update(finished=int(time.time()), exit=code)
        return code
    finally:
        for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGALRM):
            signal.signal(sig, signal.SIG_IGN)
        if phase == "container":
            ensure_stopped(job)
            if cfg["image"] == VM_MODE:
                info["guest_oom"] = guest_oom_events(run_dir / "vm" / "boot.log")
        safe_remove(run_dir)
        if not cfg["transient"] and cache.is_dir():
            os.utime(cache, None)
            if cfg["clean_after"] and "start" in info:
                safe_remove(cache)
            elif marked:
                info.setdefault("finished", int(time.time()))
                receipt(cache, info, "finished" if "exit" in info else "interrupted")


def interrupt(sig, _):
    raise Cancelled()


def draining(op):
    """A runner being moved stops admitting: requests already queued still run, status and upkeep still answer."""
    flagged = (ROOT / "draining").exists()
    require(not (flagged and op == "run"),
            f"{HOST} is draining for a move and admits no new job; send it to another runner with dg-run -r NAME")
    return flagged


def serve():
    os.umask(0o077)
    os.set_blocking(1, False)
    require(socket.gethostname().split(".")[0] == HOST and pwd.getpwuid(os.getuid()).pw_name == ACCOUNT and os.getuid() != 0, "wrong account or machine")
    os.environ.clear()
    os.environ.update(HOME=str(HOME), USER=ACCOUNT, LOGNAME=ACCOUNT, LANG="C.UTF-8",
                      XDG_RUNTIME_DIR="/run/user/" + str(os.getuid()), PATH="/usr/local/bin:/usr/bin:/bin",
                      DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/%d/bus" % os.getuid())
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGALRM):
        signal.signal(sig, interrupt)
    signal.alarm(120)
    tag, buf = receive(SOURCE)
    require(tag == b"M", "missing request")
    req = unpack(buf)
    del buf
    sizes, total = validate(req)
    for p in [ROOT, ROOT / "jobs", ROOT / "locks", ROOT / "cache", ROOT / "waiting", ROOT / "granted"]:
        directory(p)
    reap_orphans()
    info = dict(host=HOST, id=secrets.token_hex(12), project=req["project"], tree=req["tree"])
    def announce(message):
        event(b"I", {**info, "message": message})

    op = req["action"]
    key = req["project"]
    path = ROOT / "cache" / key
    code = 0
    # Read before status takes dispatch_lock to count jobs, see admission().
    is_draining = draining(op)
    if op == "status":
        with dispatch_lock():
            rows = waiting()
            counts, queued = waiting_summary(rows, key)
            all_jobs = active_jobs()
            running, promised = promised_cores()
            # A request that came in now would be younger than every queued one.
            ready, _ = eligible(rows)
            held = {name: held_back(ready, name, LIMITS[name][0]) for name in ("regular", "light")}
        info.update(held_back=held, queue=counts, waiting=queued)
        active = sorted(name[len(key)+1:] for name in all_jobs if name.startswith(key + "-"))
        small = sum(all_jobs.values())
        ordinary = len(all_jobs)-small
        info.update(active=active, running_jobs=len(all_jobs), slots=SLOTS+LIGHT_SLOTS,
                    regular_jobs=ordinary, regular_slots=SLOTS, light_jobs=small, light_slots=LIGHT_SLOTS,
                    cache_present=path.is_dir(), free_gib=shutil.disk_usage(ROOT).free // 2**30, draining=is_draining,
                    cores_promised=promised, cores_limit=CPU_LIMIT, load=round(os.getloadavg()[0], 1), load_limit=LOAD_LIMIT,
                    host_full={"regular": bool(host_full(LIMITS["regular"][0], running, promised)),
                               "light": bool(host_full(LIMITS["light"][0], running, promised))})
        message = (f"{HOST}, regular {ordinary}/{SLOTS}, light {small}/{LIGHT_SLOTS}, cores {promised}/{CPU_LIMIT}, load {info['load']}/{LOAD_LIMIT}, {len(active)} for this project, {info['free_gib']} GiB free, "
                   f"project {key[:12]}, cache {'present' if path.is_dir() else 'empty'}")
        if active:
            message += ", active " + ", ".join(active)
        message += f", queued regular {counts['regular']}, light {counts['light']}"
        if is_draining:
            message += ", draining: no new jobs"
        for r in queued[:5]:
            message += f", waiting {r['id']} ({r['pool']} #{r['position']}, {r['seconds']}s)"
        message += describe_last(path, key, active, info)
    elif op == "prune":
        count = prune()
        message = f"removed {count} idle caches"
    elif op == "clean":
        with dispatch_lock():
            require(not any(row[2] == key for row in waiting()), "project in use; no files removed")
            lease = lock("p-" + key)
            require(lease is not None, "project in use; no files removed")
        with lease:
            settle_jobs(key)
            safe_remove(path)
        message = "cache cleared for project " + key[:12]
    else:
        prune()
        signal.alarm(0)
        light = req.get("light", False)
        label = "light" if light else "regular"
        info["profile"] = profile(req["image"], light)
        info["queue_timeout"] = req.get("queue_timeout", 3600)
        announce(f"requesting {label} slot for project {key[:12]}, job {info['id']}")
        requested = time.monotonic()
        with admission(key, info["id"], info["profile"], announce, info["queue_timeout"]) as (project_lease, slot):
            info["queue_seconds"] = round(time.monotonic() - requested, 3)
            settle_jobs(key)
            code = run(req, sizes, total, info, announce, project_lease, slot)
        message = f"{HOST}, job {info['id']}, exit {code}, worktree removed"
        if code == 124:
            message += " (timeout or command exit 124)"
        if info.get("guest_oom"):
            message += f", guest OOM events {info['guest_oom']}, verify affected tests"
    event(b"R", {**info, "message": message, "exit": code, "action": op})


if __name__ == "__main__":
    try:
        serve()
    except (Cancelled, BrokenPipeError, EOFError, ConnectionResetError):
        sys.exit(125)
    except Exception as exc:
        reason = str(exc)[:220] if type(exc) is ProtocolError else "job failed during " + type(exc).__name__
        with contextlib.suppress(OSError):
            event(b"X", {"error": reason})
        sys.exit(125)
