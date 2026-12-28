# Keeping Delegatus running and up to date

This page covers updates, automatic updates, running a user
service, the memory and CPU limits for agents, and moving memory and settings
to another install. Docker has its own runbook,
[docs/docker.md](../docker.md).

## Updates

**Updates** in the sidebar's ⋯ menu builds the selected green revision in a separate
release directory, then replaces and verifies the launcher, web server and
runtime host together. If verification fails, the launcher restores the previous
release. Running sessions reconnect and interrupted work resumes.

For a GitHub checkout or packaged install, manual updates require the tracked
branch's required CI checks to pass. The branch confirms them through its
classic protection and through the active branch rules that apply to it. The
dialog names any optional checks that failed when it starts the update. If the
branch confirms no required checks, no check gates the update and every failed
check is listed the same way; a revision that reports no checks at all is
refused. If branch protection or the branch rules cannot be read, or either
answer is malformed, the update is refused.

### When the launcher needs a restart

If an older launcher needs upgrading, the Update dialog offers **Restart
launcher** for the user service that runs it, naming that service, or the exact
command for its terminal. Packaged installs download a published release into
the user's cache, so no global installation permissions are needed.

### Older packaged releases

Packaged releases that predate this updater need one launch of
`bunx delegatus-cli@latest` to load it. The Update dialog installs a published
version that names the commit it was packed from; for a version published
without one (every version up to 1.9.0) it names the version and asks for
`bunx delegatus-cli@latest`.

## Automatic updates

**Automatic updates**, off by default, waits for green checks and a quiet
moment. On a busy machine it holds new launches while the current work
finishes, then applies the update. If the work does not finish in time, the
update waits and tries again later. The Update dialog and `auto_updates` show
the reason and the retry time. Your own activity, low memory and failing checks
still block it. A failed automatic apply rolls back and turns the switch off.

Automatic updates are available for a clone or a Docker runtime-host
install. A packaged install updates through the Update dialog instead.

## Running as a user service

A packaged install on Linux or macOS can start automatically at login:

```bash
delegatus service install           # optional: --port 9123
delegatus doctor
delegatus service stop
delegatus service remove
```

Install is opt-in and needs no elevation. A second install with the same
settings leaves a running service unchanged; remove is safe to repeat. The
command refuses a temporary `bunx` copy, a checkout, a container, root, an
incomplete package or a foreign service file. Update an older installed
command with `bun add -g delegatus-cli@latest` first.

Linux uses `delegatus.service` in the user manager's configuration directory.
Read its log with `journalctl --user -u delegatus.service`. It runs from the
first login until the last logout; an account with lingering enabled can keep
it running without a login. Enabling lingering with `loginctl enable-linger`
is your choice. Five failed starts in ten minutes stop the restart loop.
Doctor names the failure; fix its cause, then repeat the install command.

macOS uses `~/Library/LaunchAgents/org.delegatus.server.plist` and logs to
`~/Library/Logs/Delegatus/server.log`. Install requires an available graphical
login session. Without one, such as in an SSH-only session, the command refuses
before writing the service file; log in to the desktop and repeat
`delegatus service install`. launchd throttles restarts to one per ten seconds.

Ctrl-C, `delegatus service stop`, and removing the login service stop the
installation's agents. The launcher logs how many agents it stopped.
After changing the login service configuration, use `delegatus service restart`.
It verifies the service manager PID against the running launcher before asking
systemd or launchd to apply the change.
On Linux `systemctl --user restart delegatus.service` keeps the agents too, and
`systemctl --user stop` ends them: the launcher asks systemd which job sent the
signal. launchd sends one signal for both, so on macOS a direct
`launchctl bootout` keeps the agents. Stop them with `delegatus service stop`
or `delegatus stop --all`.
Viewer restarts and release handoffs preserve agent sessions. So does a
service restart Delegatus issues itself, such as a deploy moving the service
into its CPU slice: before it stops the unit, it writes a short-lived restart
intent naming the exact launcher, and that launcher keeps its agents.
Agents that survive a crash appear in their usual board positions. The
serving Viewer retires agents whose previous Viewer is gone once it verifies
two hours of inactivity. `LLV_HOST_RETIREMENT_IDLE_HOURS` overrides the interval.

If another Delegatus already runs, install enables the service for the next
login and leaves the running instance alone. To switch now, finish your work,
run `delegatus stop --all`, then repeat `delegatus service install`. Updates
and deploys by exact commit retain the launcher's supervision. `stop --all`
exits successfully and leaves the service stopped until the next login or a
manual `systemctl --user start delegatus.service` on Linux, or
`launchctl kickstart gui/$(id -u)/org.delegatus.server` on macOS.

The service captures PATH, state/cache directories, language and telemetry
opt-outs from the installing shell. It copies no access keys or provider
credentials. If those settings change, run install again: a running instance
keeps its settings until the next start (on macOS, next login). Restart it at
a quiet moment using the command printed by install. Removal stops the
service; Linux drop-ins you made remain and are named in the output.

A checkout keeps its own user systemd service and the
[checkout deploy procedure](../deploy-checkout.md). The Update dialog restarts
an older launcher through a transient service outside the unit being restarted.
Obsolete `agent-log-viewer` units still produce the migration notice;
[the Docker guide](../docker.md#moving-off-the-systemd-install) describes
retiring those units.

## Agent memory and CPU

Delegatus keeps agents from starving the Viewer, and both limits work without
setup on a supported Linux install.

- **Before a launch.** An agent starts only when at least 2 GiB of RAM is
  available. A refusal reports the measured RAM and the required floor, and the
  board and the pipeline's failure handling show it as a failed launch.
- **While it runs.** Each agent gets a memory ceiling computed from RAM and the
  number of live agents, and the Viewer keeps at least 4 GiB (15% of RAM) for
  itself and the system. `DELEGATUS_AGENT_MEMORY=off` turns the ceiling off.
- **When one runs out.** A recorded out-of-memory kill raises a **Needs you**
  item naming its stage and limit for 24 hours. A fatal stage kill retries once
  after memory recovers and keeps its worktree. A second consecutive kill, or a
  30-minute wait without recovery, stops for a decision.
- **CPU.** Agents you talk to get the larger CPU share. Pipeline stages,
  reviews, gates, publication and release builds share a smaller slice. A stage
  waits while the CPU is busy and starts when it has been quiet for ten seconds;
  the wait shows in the pipeline's detail line, and a queue that has started
  nothing for too long says so on the card. Your own messages never wait.
- **Docker and macOS.** A watchdog enforces the memory limit instead of the
  system's service manager. Native Windows leaves memory isolation off.

An install that runs as a user service needs one setting so a killed agent does
not take the service down. [Agent memory and CPU limits](../agent-resource-limits.md)
has the drop-in, the environment variables and the details.

## Docker

The published image, the production instance with its runtime host and the
test profile are in [docs/docker.md](../docker.md). The Docker image uses the
same limits above; memory in Docker is enforced by the watchdog.

## Moving to another install

`delegatus export` writes this install's Delegatus memory and core settings to
one bundle: learned rules with their history, memory profiles, call memory,
seat tick settings, role overrides, worker limits, project settings, operator
settings, voice choices, the App repository declaration and relay switches.
No login, key, token or pairing is ever in it. Engine memory (Claude project
memory, Codex memories) is not carried: switch the install to Delegatus memory
first, which imports it ([memory source switch](../design/memory-source-switch.md)),
and the export says so when some was never imported, files an engine wrote
after the switch included. That choice itself travels to an install that
never made it, without importing anything there.

```
delegatus export                         # sealed; the passphrase is shown once
delegatus import delegatus-transfer-2026-10-22.dlgt --dry-run
delegatus import delegatus-transfer-2026-10-22.dlgt --map dir-…=/path/on/this/install
delegatus export --plain - | ssh server delegatus import -
delegatus import --report
```

Both commands talk to the running Delegatus on this machine and refuse when
it is not running. The dry run lists, per section, what is new, already
there, in conflict (this install's value stays unless `--replace` names the
section) or skipped, and every folder that needs a folder here. Apply writes
nothing when this install changed since the dry run, and leaves the install
as it was when it fails or stops partway; a setting changed here meanwhile
waits for the import and keeps its value. Importing the same bundle again
leaves what arrived alone and plans only what was skipped then (such as a
project whose folder is mapped now) or where this install kept its own
value. A settings file that is a link, or larger than 64 MiB, is never
read or replaced. The report compares each learned
rule scope with the source and lists what still has to be done here: API
keys through Keys → Import, the relay pairing, the GitHub App credential, and
the environment variables the source used.

Accounts arrive signed out, under the same labels and with the same project
bindings, which apply at once: a project bound to an account that is not
signed in yet waits for it. Each engine's accounts panel, the phone's
accounts screen and the Copilot list then show **Accounts from your other
install**: sign each one in with the usual link and code, and it is ready
once its limits read here (a Copilot account once it shows as signed in, since
Copilot has no limit read). The account that was active on the other install
becomes active here when it is ready. A login that differs from the one the
other install used, or one this install cannot read, waits until you confirm
it. An account whose setup failed here offers **Try again**; one that cannot
be made here, such as a custom provider account, is settled with **Not needed
here**. `delegatus import --report` checks every account again and prints
what is left. The
design is [docs/design/install-memory-transfer.md](../design/install-memory-transfer.md).
