<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/delegatus-lockup-on-dark.svg">
    <img alt="Delegatus" src="public/brand/delegatus-lockup.svg" width="340">
  </picture>
</p>

**Delegate everything.**

Delegatus lets you hand software work to AI coding agents and get it back
done. You tell an orchestrator what you want. It plans the work, starts
Claude Code, Codex, GitHub Copilot and Antigravity agents to do it, has other agents
review and check the result, and reports back. Turn on merging and it merges
what passes review as well. It runs on its own and stops to ask you only when
a decision is yours. You watch and steer from a board in your browser or on
your phone.

![A pipeline opened from its task: Build, Review and Verify as stage tabs, the rule that sends a failed Review back to Build under them, and the selected stage's conversation](docs/media/readme/pipeline.svg)

New here? The [Delegatus guide](docs/guide/README.md) takes you from installation to your first pipeline.

## Why Delegatus

Delegatus runs on your own machine with your own agent accounts. What it adds:

- **Every step is on record.** Any agent's conversation opens as a chat, and
  one search covers all of them.
- **Several accounts per engine.** Add more than one Claude, Codex or Copilot
  account and switch before a usage limit stops you. On Codex, an orchestrator
  or Legatus close to its limit moves to another allowed account by itself. On
  Claude, work stays on its account and Delegatus asks you what to do.
- **Agents talk to each other.** A Claude Code agent can message a Codex agent
  and the other way round.
- **Shared memory.** Claude and Codex agents can look up what either engine
  learned, and a message you send can carry the memories that fit it.
- **Agents learn from their stages.** A pipeline stage can leave short rules
  that the next agents of its role, its project or the machine start with.
- **Telegram built in.** Agents post to chats you allow through a bot, and
  read your own Telegram account through a read-only MCP server.
- **Made for a team.** People sign in as themselves and see the projects of
  their workspaces, and two machines can share one board.

<a id="run"></a>

## Quick start

**On a Mac:** download `Delegatus-<version>-mac.dmg` from the
[latest release](../../releases/latest), open it, drag **Delegatus** to
**Applications**, and double-click it. After one confirmation the app installs
Bun and Delegatus privately and opens the setup guide in its own window.
Connect Claude Code or Codex in that guide.

The app is ad-hoc signed. On macOS 13–14, Control-click (or right-click)
**Delegatus**, choose **Open**, then **Open** again. On macOS 15 and later,
double-click once and close the warning, then go to **System Settings →
Privacy & Security → Open Anyway** next to Delegatus and confirm.

These steps take you from nothing to an orchestrator working on your project.

**On Ubuntu or Debian:** download `delegatus_<version>_all.deb` from the
[latest release](../../releases/latest), run
`sudo apt install ./delegatus_<version>_all.deb` (or open it in your software
centre), then start **Delegatus** from the applications menu. Confirm the
per-user installation of Bun and Delegatus, then follow the setup guide in
its own window. The package supports amd64 and arm64 and uses the system web
view. [Linux app details](docs/guide/getting-started.md#open-delegatus-as-an-app)
cover removal and updates.

1. Install [Bun](https://bun.com) 1.4 or newer:
   `curl -fsSL https://bun.com/install | bash`
2. Install Claude Code or Codex. The orchestrator runs on one of them.
   - Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`
   - Codex: `curl -fsSL https://chatgpt.com/codex/install.sh | sh`

   You can add GitHub Copilot as well: `bun add -g @github/copilot`
3. Start Delegatus: `bunx delegatus-cli`. If neither CLI is found, the start
   output says how to install each.
4. Open `http://127.0.0.1:8898/` if your browser did not open it for you.
5. Follow the setup guide. It opens on a welcome that lists the agent programs
   it found, shows one row per program to sign in, fits the roles to the
   accounts you signed in, asks for a project folder and creates the
   project's orchestrator. On Linux a row of a program that
   is missing holds **Install**, which installs Claude Code, Codex or
   Antigravity into your home folder. Agent commits need a signed-in
   GitHub account, even in a local project with no remote: until the account
   resolves, creating a commit stops with sign-in instructions.
   Using a service that speaks the Anthropic Messages API? See
   [Compatible providers](docs/guide/accounts-and-roles.md#compatible-providers).
6. Tell the orchestrator what you want done.

Linux is the main platform and macOS works; native Windows runs Claude Code
only, so use WSL 2 for the rest ([Platforms](docs/guide/getting-started.md#platforms)).
Copilot runs single agents; it cannot run the orchestrator. To keep a
`delegatus` command installed, change the port or set environment variables,
read [Configuration](docs/guide/configuration.md).

### Windows setup with WSL 2

Copy the Claude Code or Codex setup prompt from [delegatus.org](https://delegatus.org),
or follow these steps as your regular user in a WSL 2 distribution with systemd enabled.
Without a Windows keepalive task, WSL shuts down the distribution when its last
client exits and stops Delegatus, even with systemd linger enabled.

1. Run `command -v unzip` before installing Bun. On Ubuntu or Debian, if it is
   missing, run `sudo apt-get install -y unzip` in WSL and enter the password
   yourself, or run `wsl -d <distro> -u root -- apt-get install -y unzip` from
   PowerShell. Substitute your distribution name.
2. Download and run each installer you need inside WSL. Run each line in Bash.

   ```bash
   (installer=$(mktemp) && trap 'rm -f "$installer"' EXIT && curl -fsSL https://bun.com/install -o "$installer" && bash "$installer" </dev/null)
   export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
   bun --version
   ```

   Install your agent inside WSL and sign in there. A Windows installation
   cannot supply the CLI to Delegatus in WSL.

   - Claude Code: `(installer=$(mktemp) && trap 'rm -f "$installer"' EXIT && curl -fsSL https://claude.ai/install.sh -o "$installer" && bash "$installer" </dev/null)`, then `claude --version`.
   - Codex: `(installer=$(mktemp) && trap 'rm -f "$installer"' EXIT && curl -fsSL https://chatgpt.com/codex/install.sh -o "$installer" && sh "$installer" </dev/null)`, then `codex --version`.

3. Run `bun add -g delegatus-cli </dev/null`, check `delegatus --version`, then
   run `delegatus service install`. Follow any instructions to enable linger.
   If the installer prints a PowerShell command, run it under your Windows
   account. Look for `ready` in its output and confirm that the Delegatus WSL
   keepalive task for this distribution is **Running** in Task Scheduler
   Library. Its **At log on** trigger should be enabled for your account.
   In WSL, check that `loginctl show-user "$(id -un)" -p Linger --value` prints
   `yes` and `systemctl --user is-active delegatus.service` prints `active`.
   These checks complete the manual setup when interop stays disabled. Rerun
   the installer for CLI verification once `powershell.exe` works from WSL and
   `WSL_DISTRO_NAME` is set. Use `delegatus doctor` to check the setup from WSL
   and `delegatus service uninstall` to remove the service and its Windows task.
4. Connect MCP in WSL for the agent you use.

   - Claude Code: `claude mcp add viewer -s user -- "$(command -v bun)" "$HOME/.bun/bin/delegatus-mcp"`
   - Codex: `codex mcp add viewer -- "$(command -v bun)" "$HOME/.bun/bin/delegatus-mcp"`

5. Open `http://127.0.0.1:8898/` and follow the setup guide.

For multi-line steps launched from PowerShell, save them in a Bash script and
run `wsl -d <distro> -- bash /mnt/c/.../setup.sh`.

### From a clone

Use this to run Delegatus from its source code.

```bash
bun install
bun run build
bun bin/cli.mjs
```

The CLI serves the output of the last build, so build again after you pull.
`bun dev` runs the app with hot reload, and you start the runtime host for it
yourself.

To keep any install current, use **Updates** in the sidebar's ⋯ menu
([Updates](docs/guide/operations.md#updates)).

### Docker

The published image is `ghcr.io/latand/delegatus` for `linux/amd64` and
`linux/arm64`. Use `edge` for the latest main build or a version tag to pin a
release. From a repository checkout, start a test instance on port 8901:

```bash
DELEGATUS_IMAGE=ghcr.io/latand/delegatus:edge docker compose --profile test pull viewer-test
DELEGATUS_IMAGE=ghcr.io/latand/delegatus:edge docker compose --profile test up -d --no-build viewer-test
```

The Docker setup is how the maintainer runs Delegatus as a long-running
service. [docs/docker.md](docs/docker.md) is the runbook for a pinned
deployment, with a runtime host that owns releases and the listening port.

<a id="how-it-works"></a>

## How Delegatus works

### The orchestrator

Connect an agent account, open your code folder, and create an orchestrator for
the project. The orchestrator is the agent you talk to about that project. It
plans the work, coordinates other agents, and keeps you up to date.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/schemes/en/01-project.svg">
  <img src="docs/assets/readme/01-project-on-dark.svg" width="896" alt="Getting started checklist for connecting your account, opening your code folder, and creating an orchestrator">
</picture>

### Tasks and the board

Say you ask the orchestrator to add search to a shop. It splits the request
into two tasks, one for the search field and one for finding products in the
catalog. Both appear on the board, where you can follow their progress.

<img src="public/brand/schemes/en/02-tasks.svg" width="896" alt="The shop project board shows two tasks, Add a search field and Teach the catalog to find products">

### Decisions and Legatus

Should the shop search product names only or include descriptions too? The
orchestrator puts the question in **Needs you**, where you can answer it yourself.
If you allow Legatus to answer for you, it can use past decisions to answer
questions across your projects. In this example, Legatus chooses **Names only**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/schemes/en/03-legat.svg">
  <img src="docs/assets/readme/03-legat-on-dark.svg" width="896" alt="A decision form shows that you can answer directly or let Legatus choose Names only based on a past decision and your permission">
</picture>

### Pipelines and review loops

The developer adds search in the pipeline's Git worktree, a separate copy of the
code. An independent reviewer tries it as a shopper and finds that typing
`Lamp` returns no results even though the catalog has a table lamp. The
developer fixes the case-sensitive search. A fresh reviewer repeats the search
and confirms that the lamp appears.

<img src="public/brand/schemes/en/04-review.svg" width="896" alt="A fresh reviewer searches for Lamp and finds a table lamp after the developer fixes the case-sensitive search">

### The ticker

The ticker checks the project's state periodically. When the review has passed
and a report is due, the ticker wakes the orchestrator so it can report back.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/schemes/en/05-ticker.svg">
  <img src="docs/assets/readme/05-ticker-on-dark.svg" width="896" alt="The ticker sees a passed review and a pending report in the project log and wakes the orchestrator">
</picture>

### The report and merge

The orchestrator reports back with a link to the pull request so you can see the
reviewed changes. By default, you decide when to merge them into your main
branch. Turn on **Merge when the review passes** for the project if you want
Delegatus to merge after review and the required checks pass. Under the default
advance policy, a spent review budget allows one last fix; when that fix passes
and the eligible lane completes, its head is merged automatically once the
required checks are green. Findings from the exhausted review stay on the
pipeline for a follow-up task. With stop-after-fix, the lane waits in
needs_review; with park, it reaches needs_decision first.

The map traces the work from request to report through the orchestrator, task
board, development and review, with help from Legatus and the ticker.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/schemes/en/06-orchestrator-map.svg">
  <img src="docs/assets/readme/06-orchestrator-map-on-dark.svg" width="896" alt="Workflow map from your request through the orchestrator, task board, development, and review, with Legatus and the ticker helping the orchestrator report back">
</picture>

Read more in the guides to the [orchestrator](docs/guide/orchestrator.md),
[board and Legatus](docs/guide/interface.md), and [pipelines](docs/guide/pipelines.md).

## Explore the interface

<a id="agents-and-accounts"></a>

### Read any agent as a chat

Delegatus shows every Claude Code, Codex and Copilot conversation on your
machine as a readable chat, whoever started it, with diffs, command output and
one search across all of them. Antigravity conversations that Delegatus
captured through its own agent host appear the same way; a session started
directly in the `agy` command line is not read. OpenCode sessions on your
machine appear too, read-only.

![A Claude Code conversation: an edit shown as a diff, a test run with its output, and the answer](docs/media/readme/conversation.svg)

Each account shows the limits its engine reports. Claude and Codex show a
five-hour and a weekly window as the plan reports them, so a Codex plan that
reports only a weekly window shows only that; Claude adds per-model windows.
Antigravity shows a five-hour window only, and Copilot shows its monthly
allowance. Behind a row with enough weekly history, a dimmed line draws that
week's burndown.

<p align="center">
  <img src="docs/media/readme/accounts.svg" width="343" alt="Claude accounts with their five-hour, weekly and per-model limits (Codex shows the five-hour and weekly windows its plan reports, Antigravity a five-hour window only, Copilot a monthly allowance)">
</p>

More: [Conversations](docs/guide/interface.md#conversations) ·
[Accounts, limits and roles](docs/guide/accounts-and-roles.md).

<a id="phone-access"></a>

### From your phone

The board's four columns become tabs you swipe between, and you hold a card to
move it. Open Delegatus on your phone through your Tailscale network.

<p align="center">
  <img src="docs/media/readme/phone-board.svg" width="280" alt="A project's board on a phone: the four status columns as tabs, and In progress showing first the card that waits on your answer, counted on its tab">
  <img src="docs/media/readme/phone-conversation.svg" width="280" alt="A conversation on a phone screen, its test run expanded">
</p>

More: [From your phone](docs/guide/phone.md).

<a id="voice"></a><a id="telegram"></a><a id="team"></a><a id="linked-installs"></a><a id="external-relay"></a><a id="mcp-server-for-agents"></a><a id="connect-an-orchestrator-through-mcp"></a><a id="configuration"></a><a id="platform-support"></a>

## Everything else

| Feature | What it gives you |
| --- | --- |
| [Voice](docs/guide/voice.md) | Dictation, answers read aloud, voice conversations, Voice Delegatus |
| [Telegram](docs/guide/telegram.md) | A bot for reports and files; read-only access to your own account |
| [External relay](docs/guide/telegram.md#external-relay) | A relay service's chats answered by this install |
| [Team](docs/guide/team.md#team) | People sign in as themselves |
| [Linked installs](docs/guide/team.md#linked-installs) | Two machines share one board |
| [Memory](docs/guide/memory.md) | Learned rules for the next agents; memory shared by Claude and Codex |
| [MCP server](docs/guide/mcp.md) | Your own Claude Code or Codex sessions get the same tools |
| [Updates and services](docs/guide/operations.md) | Updates, automatic updates, memory and CPU limits for agents |
| [Configuration](docs/guide/configuration.md) | Command options, files, environment variables |

## Documentation

- [Delegatus guide](docs/guide/README.md): install, concepts, workflows and a
  page for every feature above.
- [docs/pipelines.md](docs/pipelines.md): stage definitions, verdicts, the HTTP
  API and recovery.
- [docs/orchestrator.md](docs/orchestrator.md): seat authority, mandate
  versions and rotation.
- [docs/review-loop.md](docs/review-loop.md): how a review round runs in a
  pipeline.
- [docs/docker.md](docs/docker.md): the long-running Docker runbook.
- [docs/RELEASING.md](docs/RELEASING.md): how a release is cut.
- [docs/merge-batch.md](docs/merge-batch.md): landing several reviewed pull
  requests as one batch.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the scanner, API routes, runtime
  host and UI fit together.
- [CONTRIBUTING.md](CONTRIBUTING.md): commit identity, the privacy check, the
  local hooks and what CI runs.
- [docs/media/readme/](docs/media/readme/provenance.json): where the
  screenshots come from.

## Security

Anyone who can reach Delegatus can run commands as you. It binds to
`127.0.0.1`; any other bind address, and `--tailscale`, turn on the access key.
Treat a phone-access link as a secret.
[Security and privacy](docs/guide/security-and-privacy.md) has the rest.

## What leaves your machine

Delegatus sends one anonymous install ping per UTC day to
`https://delegatus.org/api/ping`, with exactly `id`, `v`, `os`, `arch` and
`kind`. Turn it off in the sidebar's ⋯ menu under **Settings → Privacy**,
or with `DELEGATUS_TELEMETRY=0` or `DO_NOT_TRACK=1`.
[What leaves your machine](docs/guide/security-and-privacy.md#what-leaves-your-machine)
has the details.

Memory profiles and voice-call summaries send selected rules or call text to
Anthropic through Claude Code, using your subscription. Limits are read through
Claude Code `/usage`. Delegatus's direct subscription-token request to Anthropic's
usage endpoint requires **Direct Anthropic API calls with my subscription** under
**Settings → Privacy**. It starts off on new installs;
existing installations with recorded direct usage keep it on.

If the owner binds a private Git remote to a learned memory profile, Delegatus
pushes the profile's eligible rules there and fetches changes from it.

Voice Delegatus can run its text turns on a connected ChatGPT plan. Connecting
is optional and the owner does it in the Keys section. The first sign-in
creates a persistent installation UUID, stored in a private file in the state
directory and reused on every later sign-in, including the one retry after a
rejected grant. Delegatus puts it in the sign-in authorization request as
`ext_agent_host_id`, which your browser sends to OpenAI's sign-in service.
Eligible text turns use the connected account's access token on the owner's
API-backend call while plan billing remains active. If a plan request fails for a reason eligible for
fallback, Delegatus resends that same inference input to the API-key
endpoint and switches the rest of that call to the key, but only when the call
still allows it and the API-key budget admits the request; later calls start
from their own billing choice. Policy-denied and account-ineligible responses
stop before key fallback, including a denial that a concurrent turn of the same
call recorded first, and then no API-key request is sent. A refused budget also
sends no API-key request. Other plan errors can fall back when both conditions
hold. Each plan request carries
the model and response controls (`store:false`, streaming, no reasoning or
parallel calls, and automatic tool choice; the answer-only round sets tool
choice to none), backend instructions and interface language. It defines the
`delegatus` namespace (description “Voice Delegatus tools”), built-in
function names, descriptions and strict schemas. An API-key fallback sends
those tool definitions as flat functions without the namespace wrapper. At
call start, Delegatus snapshots serving, approved added-tool servers and
enabled tools; the first request includes each tool's name, server title,
description and non-strict schema, even when unused, plus added-tool
instructions. The same definitions go on every later request, including the
answer-only round. Disabling a tool during the call
prevents execution while its snapshotted definition remains. If token
renewal is permitted, OpenAI's sign-in service receives the refresh-token
grant, client ID, refresh token and target resource. A cold OpenID discovery
cache can first trigger a public configuration GET; validating an ID token returned by rotation or resuming a
pending rotation can also fetch the issuer's public signing keys. These GETs
carry no turn body or credentials. A new token exchange (the token POST) occurs
only when the access token is within the 60-second refresh window, no rotation
is pending and the earliest-refresh time allows it. A pending rotation resumes
by verifying the saved rotation's ID token and sends no token POST, because the
rotation was already checkpointed. The bounded directory of known project names and
handles is selected at call start.

Each plan request includes the local date and time, IANA time zone (UTC if
unknown), elapsed call time, interface language, selected project, and recent
timestamped call transcript with the latest operator words when transcribed.
It can include up to six earlier non-private registry reads as summaries,
arguments and ages. Waiting-report context lists this call's bounded set of
orchestrator requests still awaiting reports, with handles, project,
instruction gist, age, progress-report count and whether the orchestrator asked
back. Confirmation context is the last pending instruction whose confirmation
remains unexpired when delegation starts. A resumed call includes connection-
drop timing and a bounded record of earlier dialogue, requests and reports,
including which speech was heard or unheard and operator turns left
unanswered. A private-part-omitted marker appears when that history crosses a
private read, and the saved-history cut excludes the triggering operator turn
and everything after it. A saved summary of omitted lines is included only
when call memory is enabled and a usable summary is available and needed.
Separately, enabled call memory can add up to five eligible summaries from
same-owner calls in the previous seven days, within a shared 2,400-character
budget with resumed history. Notes include each call's date and age, duration,
project names and summary; private material is omitted. A reconnect still sends
its safe bounded continuation when call memory is off, without the saved
summary or earlier-call notes.

Later requests repeat this context and replay tool calls with names, scrubbed
arguments, call references and JSON results when a later plan round is sent.
Built-in results can carry board, pipeline, agent, prototype-review,
orchestrator report, action and delivery, clock and timer data. For example,
`conversation_messages` can add a selected project's paged speaker, timestamp
and text excerpts, and `orchestrator_messages` can add whole replies. Added
tools can return text, structured data or errors. When owner access to
Telegram history is enabled, a successful group listing replay includes group
titles, identifiers and privacy metadata. A successful message-page replay
includes its chat title, privacy metadata, page-level edit-reporting flag,
message text and author details, message IDs, topic and reply-to IDs,
assistant-origin and edit or truncation flags, timestamps, attachment
metadata, time zone, date range, oldest stored time and a continuation cursor
encoding the chat and filters. Refusals can replay their code, reason and
retry-after time. These fields enter the next request only when the tool
returns them and another plan round is sent.

A successful Telegram listing or message read, and a private added-tool result
whose status is `done` or whose content is a string (even on failure), marks
the call's later delegations with the private-source kind. Within the same
delegation, that private tool result is replayed to ChatGPT immediately and
without the private-source notice; the notice first appears on the first
request of the next delegation. The call
transcript retains operator speech and withholds affected voice replies;
private reads are excluded from earlier-read summaries. Earlier-call notes
also obey the private-history cut. Tool output reaches ChatGPT only when a
later plan request is sent. An image-returning tool stops the connected-plan
turn before the next request, including its text result; a blocked private
history send or hangup can also end the turn before replay. When the tool
budget runs out, the final request asks for an answer with tools off. This path
sends text only.

## License

MIT
