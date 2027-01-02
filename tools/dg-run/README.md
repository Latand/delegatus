# dg-run

`dg-run` sends a source snapshot over one SSH channel to a dedicated test
runner, runs a command there in a disposable container (or a KVM guest with its
own Docker for `--docker`) and prints the command's output and a receipt with
its exit code. `dg-run status`, `clean` and `prune` manage the project's queue
entry and cache on the runner. `dg-run --help` lists every option.

Options go before the command. `status`, `clean`, `prune` and `runners` take no
arguments: anything after them is refused (exit 2) before a file is listed,
except `--help` or `-h`, which prints the help. `dg-run -- clean …` runs a
program of that name. A source directory in no Git checkout is refused
(exit 125), for `--list` too, unless `--outside-git` is given; a caller that
must also work with an older client runs `git init` in the directory instead.

| File | Side | Role |
| --- | --- | --- |
| `dg-run` | client | argument parsing, transport, upload, receipt checks |
| `snapshot.py` | client | selects and hashes the source tree, drops private and generated files |
| `wire.py` | both | framed protocol (`VERSION`), shared byte for byte by client and runner |
| `serve.py` | runner | validation, queue and slots, caches, container or guest run, receipts |
| `prune-idle.py` | runner | hourly timer: sends serve.py the same prune request the client sends |
| `tests/` | — | unit tests with a fake runner, and the live comparison test |

## Release history

Each release is one commit, in the order it was built, with the release id in
the message. The client and the runner share release ids; a release that
changed one side only leaves the other side's files unchanged. The release
user guide (Ukrainian) shipped from `892e0e2352f81382` to `56db00de6f4493b1`;
the current release ships none, so it stays in history.

| Release | Built (UTC) | Client | Runner |
| --- | --- | --- | --- |
| `7a59e616bb4575eb` | 2026-12-16 13:56 | yes | yes |
| `82b011c501d58eb8` | 2026-12-16 13:59 | yes | yes |
| `34199ba5266f41cf` | 2026-12-16 14:08 | yes | yes |
| `892e0e2352f81382` | 2026-12-16 14:10 | yes | yes |
| `b83cda7592dc14ae` | 2026-12-16 14:36 | yes | — |
| `6b43dc60ea89cc2d` | 2026-12-16 15:06 | yes | yes |
| `ab9fa07696fa0ea6` | 2026-12-16 16:45 | yes | yes |
| `1a7547de7b9a2c19` | 2026-12-16 16:50 | yes | yes |
| `9c193991a6660138` | 2026-12-16 16:55 | yes | yes |
| `ad220d4943c18233` | 2026-12-16 18:44 | — | yes |
| `fde460e5a05e7e2d` | 2026-12-16 18:47 | yes | yes |
| `56db00de6f4493b1` | 2026-12-16 18:58 | yes | yes |
| `4b372cbfaae3fc67` | 2026-12-16 20:16 | yes | yes |

Two later releases were built and installed from a branch before its source
was merged here: client `fa6c5da95d21bd5f` and then runner `086b90bfd42143d5`,
from a later commit that changed no client file. Together they have what is
listed below, except the two admission fixes marked as new.

The next release is built from this repository and installed after its pull
request merges; its id is computed from the merged files (see "Build and
release"). What this source adds to `4b372cbfaae3fc67`:

- Both sides read `runner.json` (below).
- The client addresses several runners by name (`-r NAME`, `DG_RUN_RUNNER`,
  `dg-run runners`), can keep its caches apart from other client hosts
  (`project_prefix`), and takes its default execution timeout from
  `DG_RUN_TIMEOUT` when set (up to 86400 seconds, as `--timeout`).
- The runner removes a project cache, and a build or package bucket inside
  one, after 6 hours without a job (`idle_hours`; it was 7 days), and every
  job marks its cache as used when it starts and again when it ends. The
  dispatch lock, the waiting-ticket check, the project lease and the recheck
  under that lease still keep any cache a job holds or waits for.
- `prune-idle.py` prunes a runner that gets no jobs.
- A runner whose state folder holds a `draining` file refuses new jobs while
  queued and running ones finish, and its `status` reports it. Remove the
  file to admit jobs again. New: a request still being set up when the file
  appears is refused too, so once `status` reports draining with nothing
  running and nothing queued, no job starts any more.
- The runner reads its free-disk floor, slot counts, per-profile CPU and
  memory caps and memory admission margin from its `runner.json`. New: light
  jobs cannot keep an older regular job waiting for memory (see "Memory
  admission" below).
- New: the client refuses arguments after a maintenance word and a source
  directory outside Git (above).
- New: the runner admits a job only within a core limit and a load limit (see
  "Core and load admission" below). `status` reports both. This applies
  without any change to `runner.json`.

Without a runner table, without the optional `runner.json` keys and without
`DG_RUN_RUNNER` or `DG_RUN_TIMEOUT`, one runner serves with the default values
given below. The protocol `VERSION` is unchanged.

The imported files differ from the installed releases in four places only, so
that the repository carries no host configuration:

- the client reads the runner's SSH alias, the PC's hop alias and the runner's
  host identity from `runner.json` (below) where the release had them inline;
- the runner reads its expected short host name and service account from its
  own `runner.json` where the release had them inline;
- one token pattern in `snapshot.py` is written `(?:sk)-proj-`, the same
  regular expression in a form the publication privacy scanner accepts;
- the release user guide names the runner by its role.

Putting the original values back reproduces every installed file byte for
byte. The commit after the release series makes the client read every
`runner.json` value before it connects; with a valid file it behaves as the
current release does.

## Where host configuration lives

Nothing below is committed. Each installation keeps it beside its release files.

Client release directory (`~/.local/share/dg-run/<release>/`):

- `origin`: `work` when this machine reaches the runner directly, `pc` when it
  reaches it through the work machine.
- `runner.json`, one runner:

  ```json
  {"ssh": "<runner SSH alias>", "host": "<runner short host name>", "hop": "<work machine SSH alias, pc only>"}
  ```

  or several, by name:

  ```json
  {"default": "main", "runners": {"main": {"ssh": "<alias>", "host": "<short host name>"}, "spare": {"ssh": "<alias>", "host": "<short host name>"}}}
  ```

  `dg-run -r NAME` (or `DG_RUN_RUNNER=NAME`) picks a runner; without it the
  default runner serves, and a single-runner file's runner is named `default`.
  A name missing from the table stops `dg-run` before it connects.
  `dg-run runners` prints the table without connecting. A runner name is
  lowercase letters, digits and dashes. Each runner's caches and queue are its
  own: `-p NAME` names a cache on whichever runner the job goes to.
  A client host that shares runners with others adds `"project_prefix":
  "<name>"` (the same characters as a runner name); its project ids then
  differ from every other host's, even for the same `-p NAME`. A file without
  it keeps the ids it has always had. With several runners, `project_prefix`
  stands beside `default` and `runners`.

  `ssh` and `hop` are aliases from the user's SSH configuration, which holds
  the address, user, key and pinned host key (`StrictHostKeyChecking=yes`).
  `host` must equal the name the chosen runner reports in every receipt; a
  receipt naming another host is refused. A missing or invalid value stops `dg-run`
  with exit 125 before it connects. On this project's work machine the same
  alias is also in `~/.config/delegatus/gate-runner.json` (`ssh`), which the
  remote gate runner reads.

Runner release directory (`/usr/local/lib/dg-run-versions/<release>/`,
root-owned): `runner.json` with `{"host": "<short host name>", "account":
"<service account>"}` and, optionally, `"min_free_gib"` (16 to 1024, default
32: disk kept free under every admission) and `"idle_hours"` (1 to 720,
default 6: idle cache lifetime). It may also size the runner for its CPUs and
memory, each a whole number:

| Key | Default | Range | Meaning |
| --- | --- | --- | --- |
| `regular_slots` | 2 | 1–32 | concurrent regular jobs, `--docker` included |
| `light_slots` | 2 | 1–64 | concurrent `--light` jobs |
| `regular_cpus`, `regular_memory_gib` | 6, 22 | 1–256, 2–1024 | caps of a regular container job |
| `docker_cpus`, `docker_memory_gib` | 6, 22 | 1–256, 20–1024 | caps of a `--docker` job's QEMU container; the pinned guest boots with 18 GiB, so less than 20 is refused |
| `light_cpus`, `light_memory_gib` | 2, 4 | 1–256, 1–1024 | caps of a light job |
| `memory_margin_gib` | 4 | 0–1024 | memory a job's admission leaves free beyond its own cap |
| `cpu_limit` | the host's cores | 1–4096 | cores promised to all running jobs together |
| `load_limit` | twice the host's cores | 1–65536 | one-minute load average from which no further job starts |

Core and load admission: each job is promised the CPU cap of its profile, a
`--docker` guest included, from its admission to the end of its cleanup. A new
job waits while the promised cores plus its own exceed `cpu_limit`, and while
the load average is at or above `load_limit`. The load also covers work that
`dg-run` did not start. When nothing runs, neither limit applies, so one job
always runs. The limits never stop a running job. A waiting job reports the
cores it needs and those promised, or the load and its limit.

An older request whose cache and slot are free keeps the cores it waits for: a
younger one of either pool starts first only if both fit, so none is passed for
ever. While it lacks memory it keeps no cores, except as described next. A job
still leaves the queue at its own `--queue-timeout`. For each pool, `status
--json` reports whether a new job would wait for cores or load (`host_full`) or
behind such an older request of the other pool (`held_back`).

With the default caps a 16-core runner carries two regular jobs and two light
ones at once, however many slots it has. A runner with more slots runs fewer
jobs together than before until `cpu_limit` is raised. After switching a
runner to this release, requests already queued finish under the old rules; the
running ones count with the caps of their pool.

Memory admission: a job waits while the runner's available memory
(`MemAvailable`) is below its memory cap plus the margin, and keeps its place
ahead of younger jobs in its pool. Light jobs always have this check (8 GiB by
default). Regular and `--docker` jobs have it as soon as `runner.json` sets any
key of this table other than `cpu_limit` and `load_limit`; a file that sets none leaves them unchecked.

Where regular and `--docker` jobs have the check, the oldest of them whose
cache and a regular slot are free also holds back every younger `--light` job
until it is admitted, so light jobs cannot keep taking the memory it waits for.
One that waits for its cache or for a slot holds no light job back. Keep each
cap plus the margin below the runner's total memory: a job that can never have
its memory holds the queue until its own queue timeout.

The check reads the memory in use at that moment and reserves nothing. Jobs
admitted close together count the same free memory, so slots whose caps add up
to more than the runner has can still overcommit it.

`serve.py` refuses to run under another host name or account, or as root, and
stops at import when the file is missing or any value is invalid. A new
`runner.json` takes effect for each request started after it is in place; a
job already running keeps the caps and slot count it started with.

Runner parts that are provisioned on the host and are not in this directory:
the service account and its state (`~/.local/share/dg-run` under that
account: jobs, locks, caches, queue tickets), the base container image named
by `--image`'s default, the KVM guest images used by `--docker`, extra images
such as the Python 3.11 one, and the nftables network policy unit.

## Build and release

1. Change the files here in a pull request and run the tests (below). If the
   change alters the protocol, bump `VERSION` in `wire.py` and release the
   runner before any client that sends the new version.
2. The release id is the first 16 hex digits of
   `cat dg-run snapshot.py wire.py serve.py prune-idle.py | sha256sum`;
   installers name the release directories by it.
3. Runner (root, in the usual change order; switching the symlink leaves
   running jobs on the `serve.py` they started with, so the queue keeps going):
   create `/usr/local/lib/dg-run-versions/<release>/`, copy `serve.py`,
   `wire.py` and `prune-idle.py` from the merged commit plus the host's
   `runner.json`, owner root, mode 0644, then repoint `/usr/local/lib/dg-run` to it with an atomic rename
   of a new symlink. Clients reach it as
   `/usr/bin/python3 -IB /usr/local/lib/dg-run/serve.py`.
4. Each client machine: create `~/.local/share/dg-run/<release>/` (mode 0700)
   with `dg-run` (mode 0700), `snapshot.py`, `wire.py`, and the machine's
   `origin` and `runner.json`, then repoint `~/.local/share/dg-run/current`
   with an atomic rename. `~/.local/bin/dg-run` links to `current/dg-run`.
5. Check with `dg-run -p dgrun-selftest status` and
   `dg-run -p dgrun-selftest --light -- true`.

Rollback repoints the same symlinks to the previous release directory.
Releases up to `4b372cbfaae3fc67` carry their host values inline; every later
one needs `runner.json` on both sides.

## Adding a host

1. Provision the runner: service account, Podman, the images, KVM access for
   `--docker`, a firewall that admits SSH from its clients only, the release
   files with the host's own `runner.json` (`host`, `account`, and the optional
   keys above), and a timer that runs `prune-idle.py`
   hourly as the service account.
2. On each client machine add an SSH alias for it with a pinned host key.
3. Name it in the client's `runner.json`: either one runner (`ssh`, `host`)
   or a table, `{"default": NAME, "runners": {NAME: {"ssh": ALIAS, "host":
   SHORT_NAME}, ...}}`, from which `-r NAME` or `DG_RUN_RUNNER` picks one.
   A client that shares runners with other machines sets `project_prefix`,
   which keeps its `-p` names apart from theirs in the runner's caches.
4. Check with `dg-run -r NAME -p dgrun-selftest status` and
   `dg-run -r NAME -p dgrun-selftest --light -- true`.

## Tests

Each file runs in its own process with fresh `HOME` and `TMPDIR`:

```sh
python3 -I tools/dg-run/tests/test_client.py
python3 -I tools/dg-run/tests/test_server_identity.py
python3 -I tools/dg-run/tests/test_prune.py
python3 -I tools/dg-run/tests/test_prune_idle.py
python3 -I tools/dg-run/tests/test_drain.py
python3 -I tools/dg-run/tests/test_capacity.py
python3 -I tools/dg-run/tests/test_burst.py
```

`test_client.py` runs the real `dg-run` script with only its SSH child
replaced by `tests/fake_runner.py`, which speaks the same protocol. On the
runner itself, from a checkout of this repository:
`dg-run -p <name> --light --only tools/dg-run -- python3 -I tools/dg-run/tests/test_client.py`.

`test_prune.py` loads `serve.py` against a private state folder with a frozen
clock and checks which caches `prune()` removes and that a job touches its cache.
`test_prune_idle.py` checks that the timer's request passes `serve.py`'s own
validation and that the receipt decides its exit.
`test_drain.py` starts `serve.py` as an SSH session does and checks that a
draining runner refuses only new jobs, including one that was being set up when
the drain began. It is skipped for root, which `serve.py`
refuses.
`test_capacity.py` checks that slot counts, per-profile caps and the memory
margin come from `runner.json`, that a file without them keeps the defaults and
checks memory for light jobs only, that invalid values stop the runner at
import, and that on a sized runner every profile waits for its cap plus the
margin in available memory and a regular job waiting for memory is not passed
by younger light ones. It also checks the core and load limits, the order of
waiting jobs under them and what each says while it waits.
`test_burst.py` starts twelve jobs and three guests as real `serve.py` sessions
on a pretended 16-core host with a fake Podman. `python3 -I
tools/dg-run/tests/burst.py [DIRECTORY]` prints the same burst for the
`serve.py` in another directory.

`test_integration.py` compares the installed release with this copy against
the current runner (`status`, and `--light -- true` under project
`dgrun-selftest`). It runs only with `DG_RUN_INTEGRATION=1`, from a machine
with an installed release and the runner's SSH alias, and installs nothing.
