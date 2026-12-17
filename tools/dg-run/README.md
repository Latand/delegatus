# dg-run

`dg-run` sends a source snapshot over one SSH channel to a dedicated test
runner, runs a command there in a disposable container (or a KVM guest with its
own Docker for `--docker`) and prints the command's output and a receipt with
its exit code. `dg-run status`, `clean` and `prune` manage the project's queue
entry and cache on the runner. `dg-run --help` lists every option.

| File | Side | Role |
| --- | --- | --- |
| `dg-run` | client | argument parsing, transport, upload, receipt checks |
| `snapshot.py` | client | selects and hashes the source tree, drops private and generated files |
| `wire.py` | both | framed protocol (`VERSION`), shared byte for byte by client and runner |
| `serve.py` | runner | validation, queue and slots, caches, container or guest run, receipts |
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
| `4b372cbfaae3fc67` | 2026-12-16 20:16 | yes | yes (current) |

Next release, built from this repository and installed after its pull request
merges: `201f4f83d22c09b4` (client and runner). It is the first release that
reads `runner.json` on both sides. The runner removes a project cache, and a
build or package bucket inside one, after 6 hours without a job
(`IDLE_HOURS` in `serve.py`; it was 7 days), and every job marks its cache as
used when it starts and again when it ends. The dispatch lock, the
waiting-ticket check, the project lease and the recheck under that lease
still keep any cache a job holds or waits for. The protocol `VERSION` is
unchanged.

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
- `runner.json`:

  ```json
  {"ssh": "<runner SSH alias>", "host": "<runner short host name>", "hop": "<work machine SSH alias, pc only>"}
  ```

  `ssh` and `hop` are aliases from the user's SSH configuration, which holds
  the address, user, key and pinned host key (`StrictHostKeyChecking=yes`).
  `host` must equal the name the runner reports in every receipt; a receipt
  naming another host is refused. A missing or invalid value stops `dg-run`
  with exit 125 before it connects. On this project's work machine the same
  alias is also in `~/.config/delegatus/gate-runner.json` (`ssh`), which the
  remote gate runner reads.

Runner release directory (`/usr/local/lib/dg-run-versions/<release>/`,
root-owned): `runner.json` with `{"host": "<short host name>", "account":
"<service account>"}`. `serve.py` refuses to run under another host name or
account, or as root, and stops at import when the file is missing or invalid.

Runner parts that are provisioned on the host and are not in this directory:
the service account and its state (`~/.local/share/dg-run` under that
account: jobs, locks, caches, queue tickets), the base container image named
by `--image`'s default, the KVM guest images used by `--docker`, extra images
such as the Python 3.11 one, and the nftables network policy unit.

## Build and release

1. Change the files here in a pull request and run the tests (below). If the
   change alters the protocol, bump `VERSION` in `wire.py` and release the
   runner before any client that sends the new version.
2. Pick the release id: 16 lowercase hex digits not used before, for example
   the first 16 of `cat dg-run snapshot.py wire.py serve.py | sha256sum`.
3. Runner (root, in the usual change order; switching the symlink leaves
   running jobs on the `serve.py` they started with, so the queue keeps going):
   create `/usr/local/lib/dg-run-versions/<release>/`, copy `serve.py` and
   `wire.py` from the merged commit plus the host's `runner.json`, owner root,
   mode 0644, then repoint `/usr/local/lib/dg-run` to it with an atomic rename
   of a new symlink. Clients reach it as
   `/usr/bin/python3 -IB /usr/local/lib/dg-run/serve.py`.
4. Each client machine: create `~/.local/share/dg-run/<release>/` (mode 0700)
   with `dg-run` (mode 0700), `snapshot.py`, `wire.py`, and the machine's
   `origin` and `runner.json`, then repoint `~/.local/share/dg-run/current`
   with an atomic rename. `~/.local/bin/dg-run` links to `current/dg-run`.
5. Check with `dg-run -p dgrun-selftest status` and
   `dg-run -p dgrun-selftest --light -- true`.

Rollback repoints the same symlinks to the previous release directory. The
first release built from this repository is the first that needs
`runner.json` on both sides; the releases installed before it carry the values
inline.

## Adding a host

1. Provision the runner: service account, Podman, the images, KVM access for
   `--docker`, the network policy, and the dg-run release files with its own
   `runner.json`.
2. On each client machine add an SSH alias for it with a pinned host key.
3. Give the client an installation whose `runner.json` names that alias and
   the host's short name. One installation talks to one runner; choosing
   between several runners from one installation is a client change for its
   own pull request.

## Tests

Each file runs in its own process with fresh `HOME` and `TMPDIR`:

```sh
python3 -I tools/dg-run/tests/test_client.py
python3 -I tools/dg-run/tests/test_server_identity.py
python3 -I tools/dg-run/tests/test_prune.py
```

`test_client.py` runs the real `dg-run` script with only its SSH child
replaced by `tests/fake_runner.py`, which speaks the same protocol. On the
runner itself: `dg-run -p <name> --light -- python3 -I dg-run/tests/test_client.py`
from a directory holding a copy of this folder.

`test_prune.py` loads `serve.py` against a private state folder with a frozen
clock and checks which caches `prune()` removes and that a job touches its cache.

`test_integration.py` compares the installed release with this copy against
the current runner (`status`, and `--light -- true` under project
`dgrun-selftest`). It runs only with `DG_RUN_INTEGRATION=1`, from a machine
with an installed release and the runner's SSH alias, and installs nothing.
