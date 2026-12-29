# Configuration: the command, files and environment variables

This page lists the `delegatus` command and its options, where Delegatus keeps
its data, the interface language and the environment variables. Memory and CPU
limits for agents are in [Keeping Delegatus running](operations.md#agent-memory-and-cpu).
Optional preparation before a pipeline's first builder is described in
[Project setup recipes](project-setup.md).

## The command

`bunx delegatus-cli` runs the package without installing a command. To
keep a `delegatus` command installed, run
`bun add -g delegatus-cli`; `dlg` is a short alias for the same command.
`bun add -g` installs into `~/.bun/bin` and needs no root, while
`npm install -g` does on most systems.

The command starts the web app and the runtime host. Ctrl-C stops them and
the agents launched by this installation. Delegatus listens on
`127.0.0.1` unless you pass `--hostname`, and opens the page in your browser
when it can. Set `DELEGATUS_DEBUG=1` to print startup diagnostics.

Delegatus used to be called Agent Log Viewer. The old `agent-log-viewer`
command still works and prints a one-line notice.

| Option | Description |
| --- | --- |
| `-p, --port <n>` | Port for the local server (default `8898`). |
| `-H, --hostname <h>` | Bind address (default `127.0.0.1`). |
| `--no-open` | Don't open the browser on start. |
| `--tailscale` | Serve inside your tailnet for phone access (see [Phone access](phone.md#phone-access)). |
| `--new-token` | Create a fresh access key and invalidate old cookies. |
| `--new-operator-token` | Rotate the key that authorizes launching agents. |
| `-v, --version` / `-h, --help` | Print the version / usage. |

The CLI reads the listening port from `-p` or `--port`. It does not read
`DELEGATUS_PORT` or `LLV_PORT`. The selected port is passed to its control
clients as `LLV_VIEWER_PORT`.

### Stopping everything

Agent hosts start detached so a Viewer restart or release handoff can keep
them running. Ctrl-C fully stops the launcher and the agent hosts it owns.
`delegatus stop --all` also stops recorded agent hosts and their processes
after a crash. **Stop Delegatus** in the app menu (⋯; on a phone, under
Settings) asks first and then runs the same stop. On a team install
only the owner sees it. Its report goes to `stop-all.log` in the state
folder, because the page stops answering soon after.

A process is stopped only when the record Delegatus wrote at its start still
matches it: the same pid, start time and boot. A web app or runtime host must
also carry this install's runtime-host socket in its own environment. A
record from before the computer last started names nothing, since a crash
can leave one behind. Nothing is chosen by name, pattern or port. The report
lists what was stopped and which recorded processes were already gone. It
also lists processes that were left running because they could not be
proven to be the ones Delegatus started. The command works on Linux and
macOS. On other platforms it stops nothing, says so, and lists the recorded
agent hosts. It exits `1` when a process it proved to be Delegatus's is
still running, a record could not be read, or a record could not be checked
from where the command runs: a sandbox with its own process namespace, or a
system whose boot cannot be read.

## For launcher authors

The native Mac app can recognize and reuse a verified Delegatus 1.11.0
listener even though that release has no diagnostics route. It confirms the
installed package and listener ancestry, then checks the root page. If the
saved key is missing or refused, it gives localized access-key guidance.
Because that older CLI lacks `stop` and `service` commands, AppKit keeps Stop
Delegatus and Start at Login disabled for it, including after menu validation;
the actions also refuse to run. Current supported installations keep those
controls available.

Someone who builds a launcher, a menu-bar item or a desktop shortcut around
Delegatus needs three things: start it, know when it is ready, stop it. This
section names the pieces that exist today. It promises nothing beyond the
flags and output documented on this page; anything else may change in a
release.

**Start.** Run `delegatus --no-open` (or `bunx delegatus-cli --no-open` for an
install without the command) and keep the process. It listens on
`127.0.0.1:8898`; `--port <n>` picks another port. `--no-open` keeps the
browser closed, so the launcher opens its own window. If the port is busy the
start output says so and suggests the next one.

**Probe.** Read the `viewer.server` row of `delegatus doctor --json`, with the
same `--port <n>` as the start. It is one loopback HEAD request that starts
nothing and reads no credential. In the `capabilities` array, the row's `state`
and `reason` say:

| `state` | `reason` | Meaning |
| --- | --- | --- |
| `available` | `null` | This version of Delegatus answers. Ready. |
| `degraded` | `VIEWER_AUTH_REQUIRED` | Something answers with a refusal, which is what Delegatus does when its access key is on. Verify the listener belongs to this user and this Delegatus installation before sending a key or opening the page. |
| `unknown` | `VIEWER_UNRECOGNIZED` | Another program, or an older Delegatus, answered and is not recognized. The response alone cannot identify the listener. Do not stop it; offer another port. |
| `unknown` | `PROBE_TIMEOUT` or `PROBE_ERROR` | Nothing answered in time, typically while Delegatus is still starting (the probe waits 1.5 seconds). Keep probing until your own deadline. |
| `blocked` | `VIEWER_UNREACHABLE` | Nothing listens yet. Keep waiting until your own deadline. |

Key on `state` and `reason` together: `unknown` alone does not say who holds
the port. While Delegatus starts, expect `blocked` with `VIEWER_UNREACHABLE`,
then a few `unknown` rows with `PROBE_TIMEOUT` while the page is not yet
answering, then `available`. Treat any pair not in this table as not ready
yet, never as a busy port.

The Mac app has a compatibility path for stable v1 releases without the
marked diagnostics route. It verifies this user's installed Bun, active
Delegatus package and listener ancestry, then requires `HEAD /` to answer
`200`. It reuses that release, including a running former-launcher install,
and repeats the same checks during startup and monitoring. A stopped
former-launcher runtime does not replace normal installation discovery.
Missing or refused saved keys get localized guidance with **Try Again** and
**Open Logs**. A foreign listener receives no key, even if it copies the
modern diagnostics marker.

Do not use `GET /` answering `200` as the test. Once the setup guide's Phone
step has turned the access key on, the page answers `403` to a request without
the key, and a launcher that waits for `200` reports a healthy Delegatus as a
busy port. Read the row and ignore the exit status of `doctor`: it exits `1`
whenever any row is `blocked`, an agent CLI that is not installed for one, so
it says nothing about the server alone.

**Stop.** To stop what you started, send the process `SIGINT` or `SIGTERM`, as
Ctrl-C does. The launcher stops the web app, the runtime host, and the agents
it owns. It prints the number of agents stopped before it exits.
`delegatus stop --all` also handles recorded agents left behind after a crash.
See [Stopping everything](#stopping-everything). Always target the launcher by
its recorded process identity.

**The window.** The page ships a web app manifest, so a launcher that wants
the browser's own app window can use the browser's install feature (see
[Open Delegatus as an app](getting-started.md#open-delegatus-as-an-app)).

## Files

Delegatus keeps everything in `~/.config/delegatus/`, or under
`XDG_CONFIG_HOME` when you set it. An install from before the rename keeps
its data in `~/.config/agent-log-viewer/`, and `~/.config/delegatus` becomes
a link to it; nothing moves or gets copied.

- `state/`: tasks, pipelines, the agent registry and other state, mostly in
  SQLite.
- `accounts/`: the extra Claude, Codex and Copilot accounts you add, each
  with its own login.
- `token`, `transcribe-backend`, and API key files such as
  `elevenlabs-api-key` and `openai-api-key`.

The local dictation environment lives in `~/.cache/delegatus/whisper-venv`
(`~/.cache/agent-log-viewer/whisper-venv` on an install from before the
rename).

## Keys

**Settings → Keys** in the sidebar's ⋯ menu (the board menu's **Settings** on
a phone) holds the API keys Delegatus reads itself: OpenRouter, OpenAI,
ElevenLabs, Soniox, Fish Audio and the Telegram bot token. Each row says
whether its key is saved here, set by its environment variable (which wins and
is changed there) or not set. The eye shows a key for 30 seconds; copy puts it
on the clipboard without showing it; ⋯ copies its masked form or replaces it.
**Copy all keys** copies one `NAME=value` line per set key, and **Import
keys** on another machine reads the same lines, shows what each one would do
and writes nothing until you apply it. A key keeps the file it had: the ones
above, plus `openrouter-api-key`, `soniox-api-key` and `fishaudio-api-key`.
Only the owner of a team install can show, copy, import or change a key.

## Language

The interface speaks English and Ukrainian. Switch it under **Settings** in
the sidebar's ⋯ menu; the default follows your browser. CLI messages switch to
Ukrainian with `DELEGATUS_LANG=uk` or a `uk_*` locale.

## Environment variables

All of these are optional. Each `DELEGATUS_` variable also works under its
older `LLV_` name, and the `DELEGATUS_` one wins when both are set.

Of the variables ending in `_API_KEY`, only `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `ELEVENLABS_API_KEY` and
`SONIOX_API_KEY` pass on to the agents and commands Delegatus starts.

**Agent memory**

- `DELEGATUS_AGENT_MEMORY` — `auto` (default), `scope`, `watchdog`, or `off`. Auto uses systemd user scopes on supported Linux installs and an RSS watchdog in Docker and on macOS.
- `DELEGATUS_AGENT_MEMORY_MAX` — per-agent ceiling, e.g. `24G`, capped at the shared agent budget. GB means GiB.
- `DELEGATUS_AGENT_MEMORY_RESERVE` — RAM reserved for the OS and Delegatus, e.g. `24G`; default is 15% rounded up to GiB, at least 4 GiB.

**Codex paid credits**

- `DELEGATUS_CODEX_CREDIT_GUARD_USED_PERCENT` — stop using a Codex account that holds paid credits when a session or weekly window reaches this percentage (default `99`). Accepts numbers greater than `0` and less than `100`; invalid values use `99`. The guard applies to each account's reported balance, including pinned launches and queued turns. A stale guarded reading stays blocked until a fresh reading establishes headroom.

**Network settings**

- `DELEGATUS_ALLOWED_HOSTS` — extra Host names the Viewer accepts while the
  access key is enabled. Use literal names or addresses separated by commas,
  semicolons or spaces. Wildcards are ignored. This can admit LAN or tailnet
  addresses when a port proxy forwards to a Viewer bound to all interfaces.
  Browser writes involving one of these names require the request's exact
  origin, including its scheme and port.

**Host alerts in Telegram**

A monitoring script on a server can post a line of text to one Telegram chat
through `POST /api/telegram/bot/notify` with a key of its own, which opens
nothing else in Delegatus. The route exists only when both settings are set;
restart Delegatus after changing them.

- `DELEGATUS_ALERT_CHAT` — the alias (or chat id) of the one chat alerts may
  go to. Allow posting to that chat in the Telegram panel too, or every alert
  is refused with `chat_not_allowed`.
- `DELEGATUS_ALERT_KEY_SHA256` — the SHA-256 digests of the alert keys, as
  hex, separated by commas: one key per sending server, so a key can be
  replaced without touching the others. Delegatus never stores a key itself.
  Make each key from 32 or more random bytes, give it to the server that
  sends, and put only its digest here (`printf %s "$KEY" | sha256sum`).

The script sends `Authorization: Bearer <key>` and a JSON body of at most
16 KiB: `{"text": "…", "clientRequestId": "…"}`, optionally with `"chat"`,
which must name the alert chat. `clientRequestId` is 1 to 128 printable
characters; the same key and id never post twice, and a repeat answers
`alreadySent: true`. Text is 1 to 3500 characters of plain text; a longer
text answers 400 `text_too_long`. A delivered alert answers 200 with its send
receipt (`messageIds`, `sentAt`, `alreadySent` and the rest). Each
key may open 20 sends per rolling hour; the 21st answers 429 with
`Retry-After`, and a restart does not reset the count. A missing or unknown
key answers 401, and the access key is not accepted. A request that carries
`Origin` or `Sec-Fetch-Site` (any browser) is refused. Use HTTPS for any
server that is not on the same machine.

**Language and diagnostics**

- `DELEGATUS_LANG` — `en` or `uk`: the language of CLI messages.
- `DELEGATUS_DEBUG` — `1` prints startup diagnostics in the terminal.
  An install from the package bounds its event-loop diagnostics: each process
  writes `[viewer loop-gap]` reports up to 64 KiB per hour, and a
  `[performance summary]` a minute after start and then every 15 minutes,
  counting the reports it held back. `DELEGATUS_DEBUG=1` writes every line. A
  git checkout, such as a service run from a clone, always writes every line.
- `VIEWER_PROC_BACKEND` — `linux`, `portable` or `windows`: forces the process-discovery backend.

**Voice**

- `DELEGATUS_TRANSCRIBE_BACKEND` — `local` (default), `chatgpt`, `elevenlabs` or `soniox`: fixes the dictation backend and locks the microphone menu.
- `DELEGATUS_WHISPER_MODEL`, `DELEGATUS_WHISPER_DEVICE` — faster-whisper model size (default `small`) and device (`cpu`, the default, or `cuda`).
- `DELEGATUS_TTS_BACKEND` — `openai`, `elevenlabs` or `soniox`: fixes the read-aloud provider.

**Built-in updates**

- `DELEGATUS_DISABLE_SELF_UPDATE` — `1` disables the built-in update controls and automatic self-updates for this installation. Set it in the environment that starts Delegatus, then restart Delegatus. The Updates dialog explains the administrator policy; manual update, retry, install-action and automatic-update setting/decision requests are refused by the server with HTTP `403` and code `updates-disabled`. A previously saved automatic-update preference cannot override this policy. Unset or any value other than `1` keeps today’s behavior. `LLV_DISABLE_SELF_UPDATE` is the legacy alias; `DELEGATUS_DISABLE_SELF_UPDATE` wins when both are set.

Command-line updates still work: update a packaged installation with `bun add -g delegatus-cli@latest`, or pull and build your checkout using its usual procedure. The deployment control API remains available to installation automation. Restart after updating. Removing the setting and restarting restores the saved automatic-update preference. An update already handed to the launcher or deployment host can finish; the setting prevents new built-in update work after restart.

**Cleanup and lifecycle**

- `DELEGATUS_HOST_RETIREMENT_IDLE_HOURS` — The serving Viewer checks for idle hosts every five minutes. By default it requires two hours of transcript inactivity when the previous Viewer is confirmed dead and one hour otherwise. A positive value overrides both intervals. Set it to `0` to disable the sweep. The sweep protects active turns, pending questions and orchestrator seats. If every Viewer exits, checks resume on the next start.
- `DELEGATUS_WORKTREE_SWEEP` — `0` turns off the hourly removal of merged pipelines' worktrees; `dry-run` only reports what it would remove, in `state/worktree-sweep-report.json`.
- `DELEGATUS_WORKTREE_SWEEP_FOREIGN` — `1` lets that sweep also remove linked worktrees Delegatus did not create: ones you or another tool made with `git worktree add` in a repository Delegatus knows. Off by default: the sweep removes only checkouts that a pipeline, a workflow or a merge batch recorded creating, and reports every other one as kept with the reason `not-created-by-delegatus`. Turned on, the same guards still keep a checkout with uncommitted changes, commits that exist nowhere else, or a live process or conversation in it.
- `DELEGATUS_TEMP_SWEEP_MAX_AGE_HOURS` — age in hours at which the hourly sweep removes an unused Delegatus temp directory (`llv-*`) (default `24`; `0` turns the sweep off). It looks in `/tmp`, `/var/tmp` and the state's `scratch` directory, and never touches a pipeline worktree. The last sweep is in `state/temp-sweep-report.json`.
- `DELEGATUS_REAPER_ENABLED` — `1` lets the agent reaper stop leaked agent processes it has verified. Unset, it only lists them at `GET /api/lifecycle/reaper`.
