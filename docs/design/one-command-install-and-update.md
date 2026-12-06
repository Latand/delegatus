# One command installs Delegatus, keeps an npm install updating and repairs a mixed install — design

## Originating requirement

On 2026-10-03 the operator asked for a command that installs Delegatus the
correct way and removes an incorrect installation. The operator added that many
people install Delegatus as an npm package, and such an installation must update
too. Source: the task board record of that date (task details, paraphrased from
Ukrainian).

The pinned specification turns this into three flows to design against current
`main`: a clean installation, npm-managed updating, and repair of a mixed
installation. It also requires the following:

- State, accounts, credentials and running agents are preserved.
- Removing an incorrect install is explicit and reversible where possible.
- Interrupted runs recover.
- Repeated runs are safe.
- Each flow can be verified without touching a real user's data.

This design is checked against the requirement. Anything the requirement does
not need is under [Deferred](#deferred--not-currently-justified).

## Verified revision and method

- **Revision.** `main` at `3c363d2e2af3d3bb60a6a968314e8643529c390e`
  (2026-12-05 21:18 +0200). This pipeline's worktree is that commit with no
  changes. All `file:line` references below are at this revision.
- **Reading.** I traced each supported entry point from its command to its
  effect: the CLI dispatch, the launcher, the login service, doctor, the Update
  dialog's package runner, the deployments route, the desktop apps' discovery,
  the website install prompt and the release smoke tests.
- **Probes.** I ran short probes on 2026-12-06 in this stage's scratch
  directory. Each used a private `HOME`, npm prefix and npm cache, `BUN_INSTALL`
  and state directory. The npm cache was placed under the scratch directory on
  purpose so no shared cache was written. The packages were fixture tarballs
  built in scratch. Tools: npm 12.2.3 with Node 26.13.1, the pinned Bun 1.4.0
  (`Dockerfile:6`, fetched into scratch), and Bun 1.3.3 for one earlier
  observation. The only network reads were `npm view` of the two public package
  names and the Bun 1.4.0 download.
- **Never touched.** No installer, update, removal, service command or
  deployment ran against this machine's installation, state or accounts.

## Decisions

1. **One subcommand: `delegatus install`.** It lives in the published package and
   runs from any copy of it:
   - `bunx delegatus-cli@latest install`;
   - `npx --yes --package=delegatus-cli@latest delegatus install` today, and
     `npx delegatus-cli@latest install` once a `delegatus-cli` bin alias ships
     (§8);
   - an installed `delegatus install`.

   It always inventories first. Then it converges the machine on one intended
   installation of `delegatus-cli`. A rerun with nothing to change changes
   nothing. Decision 6 lists the things it never does.
2. **The intended installation is chosen by one rule** (§5.3). That rule
   extends the discovery order the desktop apps already use: login service,
   then private runtime, then Bun global. On top of that, a durable install
   that is already running always wins, so choosing never stops anything.
3. **A clean machine gets the documented path.** That path is `bun add -g` at an
   explicit `BUN_INSTALL`, optionally followed by `delegatus service install`.
   Afterwards the command verifies that the launcher, the runtime host and the
   Viewer belong to that root.
4. **An npm-installed Delegatus keeps its npm package as its install identity.**
   It updates through the mechanism the Update dialog already uses: a verified
   release in the user cache, an in-place relaunch, and rollback. The command
   reaches that mechanism two ways:
   - while the install serves, it asks the running Viewer for the same
     deployment that `deploy_exact_sha` uses;
   - while it is stopped, it runs the owning package manager against the
     owning prefix.

   After either path it verifies the version that serves.
5. **A mixed install is repaired by explicit selection.**
   - The command shows every copy, the one it proposes to keep, and the exact
     change for each redundant copy.
   - It acts only on the ids the user names.
   - Every change writes a receipt first, so the change can be undone, and a
     run interrupted halfway can be completed or recognised as superseded.
6. **The command never does these things:**
   - stop a launcher, restart a service unit or run `stop --all`;
   - change a package root that any process holds;
   - edit an agent's MCP registration;
   - change state, accounts or credentials. Its only writes under the state
     directory are its own lock and receipts in `<state>/install/`. Its only
     reads there are launcher records, release pointers and the agent-host
     rows that `stop --all` already reads.

   Running agents are preserved because nothing they run on is changed.
7. **Close the paths that create mixed installs today** (§3): the port-busy
   hint, the Update dialog's package note, three guide sentences, and
   `delegatus --version` misreporting the version that serves.

There is no blocking operator decision. Two choices the operator may want to
revisit are recorded in [Decisions the operator may revisit](#decisions-the-operator-may-revisit).

## 1. What exists today

### 1.1 Supported ways to install, update and check

| Flow | Entry and effect | Evidence |
| --- | --- | --- |
| Mac app | DMG; on first run it installs a pinned Bun and an exact `delegatus-cli` into `~/Library/Application Support/Delegatus/Runtime`. | `README.md:44-52`, `macos/Sources/Install.swift:23`, `macos/Resources/setup-runtime.sh:133-157` |
| Linux app | `.deb`; on first run it installs the same pair into `~/.local/share/delegatus/runtime`. Removing the package keeps the runtime, the data and any login service. | `docs/guide/getting-started.md:95-100,281-288`, `linux/delegatus_app/core.py:135-144` |
| Run the package | `bunx delegatus-cli`: a copy under the temp directory, in a folder named after the requested spec. | `docs/guide/getting-started.md:108-115`, `docs/design/start-at-login.md:50-64` |
| Keep a command | `bun add -g delegatus-cli`: bins `delegatus`, `dlg`, `delegatus-mcp` in Bun's global bin folder. | `docs/guide/getting-started.md:117-127`, `package.json:4-10` |
| npm global | `npm install -g` is named as needing root on most systems. The 1.4.0 changelog called it unchanged. No guide documents it as a path. | `docs/guide/configuration.md:11-15`, `CHANGELOG.md:5447` |
| Agent install prompt | The agent installs Bun, runs `bun add -g delegatus-cli`, then either `service install` or a `nohup` start, then registers MCP with absolute `$HOME/.bun/bin/delegatus-mcp`. | `landing/site/copy.js:34-39,59-60` |
| Clone | `bun install && bun run build && bun bin/cli.mjs`. | `docs/guide/getting-started.md:175-193` |
| Docker | A test Viewer, or production with a runtime host that owns port 8898 and deploys releases. Production shares the host's `~/.config/delegatus`. | `docs/docker.md`, `docker-compose.yml:20-32,79-80` |
| Start at login | `delegatus service install` writes `delegatus.service` (Linux) or a launchd plist whose start command is `<bun> <root>/bin/cli.mjs --no-open --port <p>`. It refuses: a checkout, a temporary copy, a release-cache root, an incomplete package, root and containers. | `bin/login-service.mjs:56-58,156-162` |
| Doctor | `delegatus doctor [--json]`: eight read-only presence rows, with no paths in the report. | `bin/doctor.mjs:132-192`, `docs/design/onboarding-diagnostics.md` |
| Update dialog, package | Registry `latest` and its `gitHead`, then a verified archive, then `bun add --exact` into `<cache>/delegatus/self-update/<installId>/releases/npm-<v>`, then a pointer `{kind:"package", baseVersion}`, then a relaunch. | `src/lib/selfUpdate/package.ts:36-44,79-115`, `docs/design/self-update-every-install.md` P4 |
| Deploy by commit | `POST /api/runtime/deployments` reaches `deployRevision`, which serves a checkout or package install whose launcher can relaunch. | `src/app/api/runtime/deployments/route.ts:193`, `src/lib/selfUpdate/service.ts:2063-2101` |
| Stop | `delegatus stop --all` stops the launcher of every launcher record in the state directory, then every recorded agent host. | `bin/stop-all.mjs:1-29,283` |
| Old names | The `agent-log-viewer` bin of `delegatus-cli` is a Node-shebang shim. Retired tmux-era units get a printed notice and are never stopped by the CLI. | `bin/legacy-cli.mjs:1-8`, `bin/legacySystemd.mjs:9,37-64` |

### 1.2 How one start becomes an installation

- **Dispatch order** (`bin/cli.mjs`):
  - `service` (`1941-1943`) and `doctor` (`1951-1956`) run from the invoked
    package and before any release selection.
  - `team`, `stop`, `export`, `import`, `--version` and `--help` are one-shot
    commands. They run through the release handoff (`1762`,
    `1964-1968`).
  - Everything else becomes a launcher.
- **Install identity.** `installId` is sha256 of the resolved package root,
  truncated to 16 hex (`bin/server-runtime.mjs:140`). It keys:
  - the runtime-host socket, fence and journal (`142-151`, `174-181`);
  - the launcher record, request, release pointer, trial and adopt files;
  - the releases directory (`bin/self-update-supervisor.mjs:50-63`).

  A copy at another path is another installation.
- **Shared state.** Every copy resolves the same state directory: `LLV_STATE_DIR`,
  else `<XDG_CONFIG_HOME or ~/.config>/delegatus/state` with the legacy
  fallback (`bin/server-runtime.mjs:138-139`, `bin/cli.mjs:1662-1669`).
  Accounts, tasks, the agent registry and keys are therefore never duplicated
  by a second copy. Two copies can still serve the same state at once on two
  ports. I found no state-wide guard against a second Viewer: I searched `src/lib`,
  `bin` and `src/instrumentation.ts` for a Viewer lock or an "already in use"
  refusal. The singleton fence is per install socket.
- **Release handoff.** When a package pointer is valid, the installed `bin/cli.mjs`
  hands off to the cached release. The pointer is valid when:
  - its `baseVersion` equals the installed version;
  - the release's version matches;
  - the release has both dist files.

  The handoff sets `LLV_LAUNCHER_CHECKOUT` to the installed root
  (`bin/cli.mjs:1671-1701,1705`). A package upgraded by hand changes the
  installed version, so the pointer is ignored and the new package runs itself.
- **Launcher custody.**
  - A per-install `flock` serializes starts (`bin/launcher-lock.mjs:7-21`).
  - A live record refuses a second launcher of the same install
    (`bin/launcher-adoption.mjs:83-88`).
  - A busy port is taken over only from a proven orphan of this install
    (`93-103`). Otherwise the start fails with the port-busy message
    (`bin/cli.mjs:1265-1266`).
- **The record already says who serves.** `launcher-<installId>.json` holds the
  following (`bin/cli.mjs:1297-1306`,
  `bin/self-update-supervisor.mjs:201-211`):
  - `installRoot`, `port` and `socket`;
  - the launcher's PID, start identity, `relaunch` capability and revision;
  - the web and runtime-host PIDs, start identities, revisions and states.

### 1.3 Who owns what

| Thing | Created and written by | Removed by | Evidence |
| --- | --- | --- | --- |
| Bun global package and bin links | `bun add -g` at the effective Bun global folder | `bun remove -g` | probes §2.2–2.3 |
| npm global package and bin links | `npm install -g` at the npm prefix (`<prefix>/lib/node_modules/<name>`, `<prefix>/bin/<bin>`) | `npm uninstall -g` | probe §2.1 |
| Desktop private runtime | The Linux or Mac app installer | The user, by hand after stopping (documented) | `getting-started.md:281-288` |
| Temporary copy | `bunx` or `npx` | The package manager or the OS temp cleanup | `login-service.mjs:160` |
| Login service file | `delegatus service install` (marker line) | `delegatus service remove` | `login-service.mjs:9,105-130,207-226` |
| Release cache, pointer and launcher records | The Update path and the launcher | Release retention; the launcher | `self-update-supervisor.mjs:50-63`, `src/lib/selfUpdate/retention.ts:298,667` |
| Running service | Whoever started the launcher: a terminal, a unit or an app | Its starter: Ctrl-C, a unit stop, or Stop Delegatus / `stop --all` | `docs/guide/configuration.md:39-62` |
| Agents | Runtime host and Viewer; on Linux in scopes with `BindsTo=` the Viewer's unit | `stop --all`; also every stop or restart of that unit | `src/lib/runtime/agentMemory.ts:90`, `docs/design/agent-memory-isolation.md:118` |
| State, accounts and keys | Declared state owners | Never removed by an install action | `AGENTS.md` "Only a declared owner…", `src/lib/stateOwnership.ts` |
| Provider credentials and transcripts | The engine CLIs and Delegatus accounts | Never removed by an install action | — |
| Agent MCP registrations | The website prompt, `scripts/install-mcp.sh` or the user | The engine CLIs (`claude mcp`, `codex mcp`) | `landing/site/copy.js:59-60`, `scripts/install-mcp.sh:1-24` |

## 2. Facts established by probe

### 2.1 npm refuses a bin that another global package owns

A fixture package `fx-old` shipped bin `fx-legacy`, and `fx-new` shipped `fx`
and `fx-legacy`. I installed `fx-old`, then `fx-new`, with
`npm install -g --prefix <scratch>`:

```text
old install exit=0
new install exit=1
npm error code EEXIST
npm error File exists: <prefix>/bin/fx-legacy
fx-legacy -> ../lib/node_modules/fx-old/bin/legacy.mjs
```

The published packages have exactly this overlap. `npm view` on 2026-12-06
showed:

- `agent-log-viewer@1.2.2` ships bins `agent-log-viewer` and
  `agent-log-viewer-mcp`;
- `delegatus-cli@2.6.0` ships both of those names as well as `delegatus`,
  `dlg` and `delegatus-mcp`.

So a machine with the pre-rename package installed with npm cannot
`npm install -g delegatus-cli` until the old package is removed.

### 2.2 Bun takes the bin over and keeps the old package

The same two tarballs with Bun 1.4.0 and a scratch `BUN_INSTALL` both exited 0.
`fx-legacy` then pointed into `fx-new`, and `fx-old` stayed installed. A Bun
user therefore ends up with a silent leftover package.

### 2.3 Bun's global folder moves with `XDG_CACHE_HOME`

`bun pm bin -g` under Bun 1.4.0 with a scratch `HOME`:

| Environment | Global packages |
| --- | --- |
| `XDG_CACHE_HOME` set, `BUN_INSTALL` unset | `$XDG_CACHE_HOME/.bun/install/global` |
| neither set | `~/.bun/install/global` |

Under Bun 1.3.3, `BUN_INSTALL` took precedence over both. This matters because:

- the login service always pins `XDG_CACHE_HOME` (`bin/login-service.mjs:48`);
- the desktop apps look only in `~/.bun` (`core.py:141`, `Install.swift:161`).

So `bun add -g` run from an environment that sets `XDG_CACHE_HOME` without
`BUN_INSTALL` creates a second Bun global root that the apps and the website
prompt's `~/.bun/bin/delegatus` never see.

### 2.4 `npx delegatus-cli` cannot choose an executable

npm 12.2.3 selects the bin in
`libnpmexec/lib/get-bin-from-manifest.js:1-20`:

- one distinct bin target, or
- a bin named after the package;

otherwise it fails. Run on the published `delegatus-cli@2.6.0` bin map, it
answered `could not determine executable to run`. An npm user today needs
`npx --package=delegatus-cli delegatus …`.

### 2.5 After a dialog update, `--version` reports the old package

The fixture had an installed root at 1.0.0 and a release at 2.0.0. Both were
copies of this revision's `bin/`, with a valid package pointer, run under
Bun 1.4.0 with private `HOME`, XDG and state directories. A marker line in the
release CLI showed that the handoff ran:

```text
--- base with package pointer:
[probe] release cli loaded with LLV_LAUNCHER_CHECKOUT=<base root>
1.0.0
--- control, release direct:
[probe] release cli loaded with LLV_LAUNCHER_CHECKOUT=undefined
2.0.0
```

The cause is that the release reads its version from `launcherCheckout`, the
installed root (`bin/cli.mjs:60,1146,1152-1163`). An npm user who checks
`delegatus --version`, or `npm ls -g`, after a successful dialog update sees the
old version and concludes nothing updated.

### 2.6 Package updates need `node`, which a Bun-only machine lacks

Package updates verify provenance in a `node -e` child
(`src/lib/selfUpdate/provenance.ts:15-36`). The comment there gives the reason:
Bun's crypto rejects the TUF root signatures. Under Bun 1.4.0 with `PATH` holding
only `bun`, a script run by Bun (with and without `--bun`) got `ENOENT` from
`spawn("node")`. The update therefore refuses with `Update refused: npm provenance
verification failed (Node is required for npm provenance verification)`
(`provenance.ts:35,98-100`) on any machine without Node on the Viewer's `PATH`.

That includes:

- a Bun-only `bun add -g` machine;
- the desktop apps' private runtime on a machine with no system Node. The apps
  add only their Bun, `~/.bun/bin` and `~/.local/bin` (`core.py:146-151`), and
  the `.deb` does not depend on Node (`scripts/linux-app/build_package.py:74`).

This is an inference from the code plus the probe. No run of the real Update
path on a Node-less machine was made here, so A13 below proves or refutes it.

## 3. How mixed installs arise today

| | Path | Evidence | Result |
| --- | --- | --- | --- |
| M1 | The port-busy message suggests `bunx delegatus-cli --port <n+1>` whoever holds the port. | `bin/cli.mjs:105,166,1266` | A second copy serves the same state directory on another port with its own runtime host. |
| M2 | The Update dialog's package note says "for example `bunx delegatus-cli@latest`", and it shows that note next to the one-click Update. | `src/lib/i18n/en.ts:7587`, `uk.ts:7496`, `SelfUpdateView.tsx:366-372,385` | Running `bunx` starts a different root, so the npm or Bun install stays where it was. |
| M3 | "Older packaged releases need one launch of `bunx delegatus-cli@latest`." | `docs/guide/operations.md:31-37`, `workflows.md:185`, `OUTLINE.md:526` | Same as M2. A ≤1.9.0 npm bootstrap never moves. |
| M4 | "Update it … or run `bunx delegatus-cli@latest`", in the guide section for the installed command. | `docs/guide/getting-started.md:115,127` | Same as M2. |
| M5 | The desktop apps discover the service, the private runtime and `~/.bun`. They do not discover npm globals or other Bun folders. | `core.py:135-144`, `Install.swift:135-163` | An npm user who opens the app gets a second, private copy. |
| M6 | The pre-rename `agent-log-viewer` package overlaps bins. | §2.1–2.2 | npm refuses the new package; Bun keeps a silent leftover. |
| M7 | `bun add -g` with `XDG_CACHE_HOME` set and no `BUN_INSTALL`. | §2.3 | A Bun global root nobody else looks in. |
| M8 | Hand-written shims on `PATH`, for example a `~/.local/bin` script that runs a checkout's `bin/cli.mjs` (one was found on a maintainer machine). | — | `PATH` resolution differs from what the docs say. |
| M9 | Docker production plus a host package. | `docker-compose.yml:20-32` | M1 against a Docker-owned port 8898. |
| M10 | Per-Node-version npm prefixes (version managers). | inference, not probed | One npm root per Node version. |

Real users already update package installs with their package manager directly.
Issue #4771 reports a Bun-global upgrade by `bun add -g delegatus-cli@2.6.0` that
started and then failed to launch agents because of a packaging defect. That
upgrade path has no rollback. The dialog path has one (relaunch and fall-back,
`docs/design/self-update-every-install.md` P1). This is why decision 4 sends a
serving install's update through the Viewer.

## 4. Scenario table

"Kept" means the intended installation from §5.3. "Serves" means a live
launcher record whose recorded web process owns the record's port.

| ID | Situation | Inventory sees | `delegatus install` result | Agents and state | Today |
| --- | --- | --- | --- | --- | --- |
| C1 | Clean machine, Bun ≥ 1.4 | no package root, no record, no service | `bun add -g delegatus-cli@<V>` with `BUN_INSTALL` explicit (§2.3); start in the foreground, or `service install` with `--service`; verify ownership (§5.6) | nothing to preserve; state created by the first start as today | four manual steps or the agent prompt |
| C2 | Clean machine, npm user with Bun | as C1; invoked through `npx` | same as C1: the documented Bun path | as C1 | `npx delegatus-cli` fails (§2.4) |
| C3 | Clean machine, no Bun | not reached: the bin's `#!/usr/bin/env bun` fails first (`start-at-login.md:55-56`) | out of scope: README step 1, or the desktop app | — | same |
| C4 | Desktop app runtime present | private runtime root | the private runtime is kept; nothing installed beside it | — | — |
| N1 | npm global, user-writable prefix, bootstrap ≥ 1.10.0, serving | npm owner, prefix P; record alive; relaunch 1 | when the invoking copy is newer: deployment request to the serving Viewer (§6.2), then verify the served version; otherwise nothing | relaunch keeps the PID and never stops the unit; rollback on failure | dialog works; `--version` misreports (§2.5) |
| N2 | npm global, root-owned prefix (`sudo npm i -g`) | npm owner, prefix not writable | update as N1, which needs no root; any owner action is printed for the user and never run with elevation | as N1 | as N1 |
| N3 | npm global ≤ 1.9.0 (no package handoff, no `gitHead`) | bootstrap below the minimum | if stopped and the prefix is writable: `npm install -g --prefix P delegatus-cli@<V>`, then verify; if it serves: say so and wait | not held, so no running process changes | docs say `bunx …@latest` (M3) |
| N4 | npm global, stopped, newer version available | npm owner; no live record; root not held | owner update to the invoking version, then verify | nothing running from it | — |
| N5 | Bun global, any of N1–N4 | Bun owner, `BUN_INSTALL` derived from the root | as N1–N4 with `bun add -g` at that `BUN_INSTALL` | as N1 | as today |
| N6 | Package install with no `node` on `PATH` | updater prerequisite missing (§2.6) | reports it; doctor row `INSTALL_UPDATER_BLOCKED`; nothing changed | — | dialog fails at the verify step |
| N7 | Bun on `PATH` older than `engines.bun` | Bun version below 1.4.0; record without `relaunch` | refuses to install or update; prints `bun upgrade` | — | the CLI runs on an unsupported Bun; there is no check in `bin/` |
| X1 | npm global and Bun global, neither serving | two package roots, `PATH`-first known | proposes keeping the `PATH`-first one; `--retire <id>` removes the other through its owner with a receipt | no process holds either | silent shadowing |
| X2 | `agent-log-viewer` (npm) plus a wish for `delegatus-cli` | old package owns the shared bins | proposes retiring the old package; then installs | — | `npm install -g` fails EEXIST (§2.1) |
| X3 | Old package left by Bun | two roots; the shared bins point at the new one | proposes retiring the old root | — | silent leftover |
| X4 | Serving `bunx` copy plus a durable install | record alive for a temp root | keeps the durable one as what starts next; leaves the serving copy alone; says how to switch at a quiet moment | nothing stopped | M1/M2 aftermath |
| X5 | Two Delegatus servers on one state directory | two live records, two ports | reports both; proposes stopping the redundant one at a quiet moment; stops nothing | nothing stopped | M1 |
| X6 | Service names root A, `PATH` names root B | owned unit file | rewrites the unit through `service install` from the kept root, with the file bytes in the receipt; the running unit keeps running until its next start | unit not restarted | — |
| X7 | MCP registration names the redundant copy's bin | `viewer` entry's command or args point into that copy | refuses to retire that copy; prints the `claude mcp add` / `codex mcp add` lines for the kept root | registration untouched | breaks silently after a manual uninstall |
| X8 | Old launcher next to a newer runtime host (PR #2474 class) | record without `relaunch`, or launcher revision older than web or host | reports it and names the Update dialog's existing action (`restart-service` or `restart-terminal`); does not restart | as the dialog action | dialog action exists (`actions.ts:60-214`) |
| X9 | Docker production plus a host package | port answers; no CLI record claims the port | Docker is reported as serving and never touched; host package copies are offered for retirement | — | M9 |
| X10 | Hand-written shim on `PATH` | a script or foreign symlink resolving outside a package | reports it; `--retire shim:<id>` moves it into the receipt | — | M8 |
| X11 | Legacy tmux-era units | `legacySystemd.mjs` finds them | prints the existing notice; never stops them | — | notice at start |
| W1 | Native Windows | npm or Bun roots via `%APPDATA%\npm` or `.bun` | inventory and printed owner commands only | — | no relaunch, no service |
| K1 | Inside a container | `LLV_DOCKER_NSENTER_SHIMS=1`, `/.dockerenv` or `/run/.containerenv` (`login-service.mjs:13-15`) | refuses, as `service install` does | — | — |
| R1 | Rerun after success | one kept install, current | "Nothing to change", exit 0, no file written | — | — |

## 5. The command

### 5.1 Surface

```text
delegatus install [--check] [--json] [--service] [--port <n>] [--no-start]
                  [--retire <id>]... [--yes] [--undo <receipt>]
```

- **No flags.** The command inventories and prints a plan. Then it performs only
  the parts that need no selection: a clean install, or an update of the kept
  installation to the invoking copy's version. Removal never happens without
  `--retire`. On a TTY the command asks once before its first change. Without
  a TTY it requires `--yes` before it changes anything.
- **`--check`.** Inventory and plan only. It writes nothing. `--json` gives the
  same as structured output for scripts and the acceptance harness. That output
  includes paths, because it never leaves the terminal of the user who asked.
- **`--service` and `--port`.** These are passed to the existing
  `delegatus service install` of the kept root. `--no-start` installs without
  starting.
- **`--retire <id>` and `--undo <receipt>`.** See §5.5 and §5.7.
- **Ids.**
  - A package root's id is the first 8 hex digits of its `installId`, the
    identity every record already uses. A unique prefix of 6 or more digits is
    accepted.
  - Other items use `unit:<name>`, `shim:<8 hex of the path>` and
    `package:<name>@<prefix id>`.
- **Dispatch.** `install` becomes a one-shot command dispatched through the
  release handoff (`bin/cli.mjs:1762,1964-1968`). An installed bootstrap
  then runs the newest selected code with its own root as identity
  (`LLV_LAUNCHER_CHECKOUT`). When the command is invoked through `bunx` or
  `npx`, the invoking copy is the installer and is never selected as the
  install.
- **Refusals.** Like `service install` (`login-service.mjs:156-162`), it
  refuses uid 0, a container, and a checkout as the invoking copy (a checkout
  keeps its own procedure, `docs/deploy-checkout.md`). It also refuses a Bun
  below `engines.bun`, and any mutating step on Windows.
- **Languages.** Text is in English and Ukrainian through the CLI's existing
  `LANG` switch.

### 5.2 Inventory (read-only)

A new `bin/install-inventory.mjs` holds the inventory. It is plain ESM with node
builtins, like `bin/doctor.mjs`. It is shared by the command, a doctor row (§7)
and the Viewer's Update copy (§8). It runs no package manager and reads no
credential. Under the state directory it reads only launcher records, release
pointers and, for the plan's count of live agents, the agent-host rows that
`stop --all` reads. It collects these items.

1. **Executables on `PATH`.** For `delegatus`, `dlg`, `delegatus-mcp`,
   `agent-log-viewer` and `agent-log-viewer-mcp`, every match in `PATH` order,
   plus the fixed candidates of `agentBinaryCandidates`
   (`bin/agent-binaries.mjs:22-40`). Each match is followed through `realpath`
   to a package root (the nearest `package.json` named `delegatus-cli` or
   `agent-log-viewer`). A match that resolves to no package root is a shim.
2. **Package roots, by kind and owner.**

   | Kind | Owner | Recognized as |
   | --- | --- | --- |
   | npm global | npm | `<P>/lib/node_modules/<name>` (POSIX) or `<P>/node_modules/<name>` (Windows), owner prefix `P` |
   | Bun global | Bun | `<X>/install/global/node_modules/<name>`, `BUN_INSTALL` = `X`. It also looks in `$BUN_INSTALL`, `$XDG_CACHE_HOME/.bun` and `~/.bun` even when nothing on `PATH` points there (§2.3). |
   | Private runtime | the app | the Linux and Mac runtime paths, and the former Mac launcher runtime (`Install.swift:113-119`) |
   | Temporary | bunx or npx | under the temp root, a `bunx-<uid>-` segment (`login-service.mjs:160`), or npm's `_npx` cache |
   | Release cache | Delegatus | a `self-update/<id>/releases/` segment |
   | Checkout | the developer | a `.git` entry |
   | Unknown | none | any other root, for example pnpm, Yarn or a hand copy. It is reported, and no action is offered. |

   A root is valid when `package.json` has the expected name and the three
   required files exist, the same check the apps use (`core.py:81-82`).
3. **Records.** Every `launcher-*.json` in the state directory, the source
   `stop --all` already uses (`bin/stop-all.mjs:283`). The inventory reads its
   `installRoot`, `port`, `socket`, launcher PID, start identity, `relaunch` and
   revision, and its web and host states and revisions. Liveness and ownership
   use the existing proofs, without new rules:
   - `alive(pid, startIdentity)`;
   - `ownsListeningPort(web.pid, port)`;
   - `matchingProcess(runtimeHost, socket)` (`bin/launcher-adoption.mjs:10-63`).

   The release pointer of each install gives the served release and its
   `baseVersion`.
4. **The port.** The doctor's credential-free HEAD probe (`bin/doctor.mjs:46-68`)
   on each recorded port and on 8898. A Delegatus that answers with no live record
   claiming the port is "served elsewhere" (Docker, another user, or an older
   release).
5. **Login service and legacy units.** The owned unit or plist and its start
   command root: the parsing rules of `core.py:84-122` and
   `Install.swift:137-156`, ported to the module. Also the units that
   `findLegacySystemdUnits` reports.
6. **Holders.** For every package root that an action could change, the
   processes whose `cwd`, `exe`, `root`, open descriptors or `argv` lie inside
   it. These are the rules of `retentionProcessScan`
   (`src/lib/selfUpdate/retentionInspection.ts:63`), mirrored in the `bin/`
   module with a shared truth-table test. `bin/server-runtime.mjs` already
   mirrors `structuredHostsEnabled` this way.
7. **MCP registrations.** Only the `command` and `args` of the `viewer` entry in
   the user's Claude and Codex configuration, the same entries
   `scripts/install-mcp.sh` manages. Environment values are never read or
   printed.
8. **Updater prerequisites.**
   - Bun on `PATH` against `engines.bun` (`package.json:21-24`).
   - `node` on `PATH`, which the provenance verifier needs (§2.6).
   - Whether each bootstrap is at least the minimum bootstrap version. The
     package handoff arrived in 1.10.0 (#2495), so the minimum is 1.10.0.
   - The invoking copy's own `gitHead`, which `scripts/prepack.mjs` stamps into
     every published manifest.
9. **Desktop apps installed.** `/usr/lib/delegatus-app` and `/Applications/Delegatus.app`,
   or its per-user equivalent.

### 5.3 Selection of the intended installation

Only durable package roots can be kept: npm global, Bun global or a private
runtime. The rule takes the first that applies:

1. **A durable root that serves.** It is kept as it is, so nothing is stopped.
2. **A desktop app is installed.** The root that the app's own discovery
   chooses is kept: the service, then the private runtime, then `~/.bun`.
   Keeping anything else would make the app install a copy next to it on its
   next launch (M5).
3. **The root an owned login service starts.**
4. **The root the first `delegatus` on `PATH` resolves to.**
5. **The first Bun global root, then the first npm global root.**
6. **Nothing.** This is the clean case, C1.

When a temporary copy, a release cache or a checkout serves while a durable root
exists (X4), the durable root is kept. The serving copy is reported and left
unchanged. The user can override the proposal by retiring a different set. The
rule only produces a proposal and enforces nothing. The same inventory always
yields the same proposal, which keeps reruns stable (R1).

### 5.4 Clean installation (C1, C2)

1. **Preflight.** Check Bun against `engines.bun`. Check that no durable root
   exists and the port is free or answered by nothing. Warn when `node` is
   missing, because updates will need it (§2.6).
2. **Lock** `<state>/install/lock` with a kernel `flock`, as
   `bin/launcher-lock.mjs` does.
3. **Receipt** `intent: add`.
4. **Install.** Run `bun add -g delegatus-cli@<V>`, where `<V>` is the invoking
   copy's own version. The environment gets `BUN_INSTALL` set to
   `$BUN_INSTALL`, or `~/.bun` when that is unset. That is the folder the
   apps, the website prompt and Bun's own installer use, so `XDG_CACHE_HOME`
   cannot redirect it (§2.3).
5. **Verify the root.** Check the name, the version `<V>` and the three files.
   Check that `<BUN_INSTALL>/bin/delegatus` resolves into the root. If that bin
   folder is not on `PATH`, print the one line that adds it, as Bun does, and
   use absolute paths from then on. Mark the receipt `done`.
6. **Start.**
   - With `--service`, run the kept root's `delegatus service install
     [--port]`. That is the existing command, its idempotence and its
     refusals. Then wait up to 180 s for the doctor probe to answer, the same
     wait as the Linux app (`docs/design/linux-launcher.md` §5).
   - Otherwise `exec` the kept root's `bin/cli.mjs` in the foreground with the
     same Bun and the user's options. The terminal then behaves exactly like
     `delegatus` today. With `--no-start`, the command stops before this step.
7. **Ownership check.** Run it only when the command is still alive, that is,
   with `--service` (§5.6).

### 5.5 Mixed repair (X1–X11)

The plan lists, for each item:

- its id, kind, owner, version and whether it serves;
- its holders;
- whether an MCP registration or the service names it;
- the exact command or file change that retiring it performs.

Actions run only for the ids passed to `--retire`.

| Item | Action on `--retire` | Refused when | Undo |
| --- | --- | --- | --- |
| npm package root | `npm uninstall -g --prefix P <name>` | it serves, a process holds it, the service or an MCP registration names it, or `P` is not writable by the user (then the command is printed) | `npm install -g --prefix P <name>@<version>` from the receipt |
| Bun package root | `bun remove -g <name>` with `BUN_INSTALL=X` | the same | `bun add -g <name>@<version>` with the same `BUN_INSTALL` |
| Private runtime | none; printed guidance (`getting-started.md:281-288`) | always: the app owns it | — |
| Login service naming another root | `service install [--port <recorded>]` from the kept root; the previous file bytes go into the receipt | the file has no marker (foreign); it is changed during the command (existing guard, `login-service.mjs:116-130`) | restore the bytes, then `daemon-reload`, or `bootout` and `bootstrap` |
| Shim on `PATH` | move it into the receipt folder (bytes and mode), then unlink | it is a package manager's bin link (that is retired with its package) | restore with `wx`; refused when the path was reused |
| Temporary copy, release cache, checkout, Docker, legacy unit | none | always | — |

**After every action**, the command:

- runs the inventory again;
- checks that `delegatus`, `dlg` and `delegatus-mcp` on `PATH` resolve into the
  kept root;
- for the npm case of X2, finishes with the `npm install -g delegatus-cli` that
  was blocked.

**The serving install is never switched by the command.** When the redundant copy
serves (X4, X5), the plan says:

- what starts next;
- that the current one keeps serving until its starter stops it;
- what is running there: the live agent hosts, counted from the agent registry
  with the reader `stop --all` already uses (`bin/stop-all.mjs`).

Whether agents survive a stop of one root's launcher followed by a start of
another root is not established. Every root has its own runtime-host socket and
journal (`bin/server-runtime.mjs:140-151`). The plan therefore advises switching
when no agent host is alive, until acceptance check A14 measures it.

### 5.6 What "belongs to that installation" means

The command reports the kept installation as verified only when all of these
hold:

- the kept root is valid (§5.2), and `delegatus` on `PATH` resolves into it, or
  the service starts it;
- the launcher record for `installId(kept root)` is alive, by PID and start
  identity;
- the record's web and host states are `healthy`;
- its web PID owns its port, and its runtime host carries the install's socket
  (`launcher-adoption.mjs:40-63`);
- the doctor probe answers on that port with the diagnostics marker, or with
  `auth-required`;
- the served version, from the release pointer or from the root itself, is the
  expected version.

Any failed item is printed with its observed value.

### 5.7 Receipts, reruns and recovery

- **Where receipts live.** One JSON file per action, mode 0600, under
  `<state>/install/receipts/`. The CLI already holds the `launcher` state
  owner claim (`bin/cli.mjs:45`). A receipt is an ordinary write, outside the
  startup mutations that `assertStateStartupMutation` fences.
- **What a receipt holds.**
  - the action and the item id;
  - the item's `realpath`, inode, version and the integrity npm or Bun recorded;
  - for files: the original bytes and mode;
  - the undo command;
  - `state`: `intent`, `done`, `failed` or `superseded`, with timestamps.
- **Order per action.**
  1. Take the lock.
  2. Run the inventory again and compare the item with the plan. If it changed,
     refuse that item.
  3. Write the receipt with `intent`.
  4. Perform the action.
  5. Verify the effect.
  6. Mark the receipt `done`, or `failed` with what was observed.
- **Rerun.** The command takes the lock and reads open receipts first.
  - **Effect visible:** for example, the root is gone and the bins resolve
    elsewhere. The receipt is marked `done`.
  - **Item unchanged:** same `realpath`, inode and version, and no effect. The
    command offers to resume under the same receipt id.
  - **Item changed by someone else:** the receipt is marked `superseded` and
    nothing is done. A removal is never repeated against a different target.
  - **Interrupted owner command:** npm and Bun both converge when the same
    install or uninstall is repeated, so resuming means running the same
    command again.
- **Interrupted clean install.** A rerun sees the `add` receipt and checks the
  root. If the root is complete, the receipt is marked done. Otherwise
  `bun add -g` runs again.
- **Interrupted service rewrite.** The existing atomic owned-file replace and
  idempotent `service install` cover it (`login-service.mjs:120-130`,
  `docs/guide/operations.md:61-62`).
- **Interrupted update through the Viewer.** The deployment's own receipt and
  ledger cover it. The command used an idempotency key derived from the
  receipt, so a rerun reattaches to the same deployment
  (`service.ts:2092-2097`).
- **`--undo <receipt>`.** It runs only for a `done` receipt whose target path is
  still free, or still holds what the action left.
- **Concurrency.** Concurrent commands serialize on the lock. The command never
  writes the release pointer, the release cache or launcher records, so it
  cannot race the Update dialog.

## 6. npm-managed and Bun-managed updating

### 6.1 The npm package stays the bootstrap

An npm global root is a complete installation:

- its path is its `installId`;
- its `bin/cli.mjs` is what a terminal, a unit or an app starts;
- its dialog updates live in the user cache under that `installId`, so no root
  is needed;
- rollback and a kept PID come from relaunch (§1.2).

Two causes, both shown above, can make an npm install look as if it does not
update:

- the visible version is wrong (§2.5);
- the advice for older versions starts a different root (M2–M4).

Both are fixed in §8.

### 6.2 What `delegatus install` does when the kept root is older than the invoking copy

| Kept root | Path | Verification |
| --- | --- | --- |
| serves, launcher has `relaunch` | `POST http://127.0.0.1:<record port>/api/runtime/deployments` with `{ revision: <invoking gitHead>, idempotencyKey }`. Headers are the `controller` service tag minted by `internalServiceTagFor` (`bin/internalService.mjs:22-25`) and the access key from `viewerBootGateKey` when the gate is on. The command then polls `GET …/deployments/<id>`. This is the request and identity `scripts/rebuild-http.ts:29-60` uses, rebuilt from `bin/` modules because the package ships no `scripts/`. | the deployment's terminal phase; the record's web, host and launcher revision equals `gitHead`; `delegatus --version` prints `<V>` |
| serves, launcher without `relaunch` | the answer is `self-update-action-required` with the dialog's action (`service.ts:2101-2102`); the command prints it | — |
| stopped, not held, owner prefix writable | `npm install -g --prefix P delegatus-cli@<V>`, or `bun add -g delegatus-cli@<V>` with `BUN_INSTALL=X`, with a receipt | `npm ls -g --prefix P delegatus-cli --json` or the root's `package.json` equals `<V>`; the bins resolve into the root |
| stopped, prefix not writable | the same command is printed for the user to run | the next `install --check` |
| held but not serving (an agent's stdio MCP server, a leftover process) | refused, with the holders listed | — |

The owner command runs only when nothing holds the root. Otherwise npm would
replace files under a running process: a bootstrap still imports modules lazily
(`bin/cli.mjs:1859`), and a standalone server loads chunks on demand. The
release cache exists so that a running process never sees its files replaced.

The invoking copy never downgrades the kept root. When the kept root is newer,
the step is skipped.

### 6.3 Prerequisites the command reports

The command installs none of these. It reports and refuses when:

- Bun is older than 1.4.0;
- `node` is missing for the provenance verifier (N6);
- a bootstrap is below 1.10.0 while it serves.

It names the exact remedy:

- `bun upgrade`;
- the platform's Node installation;
- the owner refresh command after the next stop.

## 7. Doctor

One row is added to `CAPABILITY_IDS` (`src/lib/doctor/contracts.ts:1-4`):
`install.layout`. It is computed from the same inventory, with no paths, as the
doctor contract requires (`docs/design/onboarding-diagnostics.md`).

| State | Reason | Meaning |
| --- | --- | --- |
| available | `INSTALL_SINGLE` | one durable root; everything on `PATH` and the service resolve into it |
| degraded | `INSTALL_MIXED` | two or more package roots, two serving records, or a shim or service pointing elsewhere |
| degraded | `INSTALL_TEMPORARY_ONLY` | only a temporary copy or a release cache serves |
| degraded | `INSTALL_UPDATER_BLOCKED` | Bun below `engines.bun`, `node` missing, or a bootstrap below the minimum |
| unknown | `PROBE_TIMEOUT` / `PROBE_ERROR` | as for the other rows |

The remediation sentence for every degraded reason is "Run `delegatus install
--check` to see the copies and what to do." No UI component reads doctor rows
today. Only `/api/onboarding/diagnostics` and a team route import the registry.
So the row adds CLI and API text in both languages and no rendered surface.
Card #55's scope (tmux, transcription bootstrap) stays separate.

## 8. Stop creating mixed installs

| Change | Where | Result |
| --- | --- | --- |
| Port-busy message classifies the occupant with the inventory. If it is a Delegatus of this state directory, the message is: "Delegatus already runs at `http://127.0.0.1:<port>/` (<owner> <version>). Open it, or stop it first." If it is another program, it suggests `--port <n+1>` with the command the user typed. `bunx` is never suggested. | `bin/cli.mjs:105,166,1266` | closes M1 |
| `--version` prints the served version, and the bootstrap version when they differ: `2.6.0 (installed package 2.1.0; updates kept in the user cache)`. | `bin/cli.mjs:1152-1163` | closes §2.5 |
| The package note names the owner from the inventory: `npm install -g delegatus-cli@<v>` with `--prefix` when the prefix is not npm's default, or `bun add -g delegatus-cli@<v>`. It is shown only in the `package-manual` card (no revision); the one-click card drops it. | `en.ts:7587`, `uk.ts:7496`, `SelfUpdateView.tsx:366-372,385` | closes M2 |
| The guides replace `bunx delegatus-cli@latest` as update advice with `bunx delegatus-cli@latest install`. | `operations.md:31-37`, `getting-started.md:115,127`, `workflows.md:185`, `OUTLINE.md:526` | closes M3, M4 |
| `service install` refusal copy names the owner of the invoking root, where it now always says `bun add -g` (`login-service.mjs:69-71,89-91`). | `bin/login-service.mjs` | consistent advice |
| `delegatus-cli` bin alias to `bin/cli.mjs`. npm then selects it by name (§2.4). `bunx` keeps running the same file whichever bin it picks, because every candidate it could pick by name or first position points to `bin/cli.mjs`. | `package.json:4-10` | `npx delegatus-cli@latest install` works |
| The website prompt runs `bun add -g` with `BUN_INSTALL="$HOME/.bun"`, so its own next step (`~/.bun/bin/delegatus`) exists (§2.3). | `landing/site/copy.js:34` | closes M7 for agent installs |

## 9. Platforms

- **Linux.** The main platform. Every flow is designed here.
- **macOS.** Every flow. The service is launchd. Holders are read through `ps`
  and `lsof`, as `launcher-adoption.mjs` and `stop-all.mjs` already do.
- **WSL 2.** Linux.
- **Native Windows.** Inventory and printed owner commands only. There is no
  login service, no relaunch, and the update stays in the terminal on every
  update (`actions.ts:202`, `terminalEveryUpdate`).
- **Containers and Docker.** The command refuses inside a container. Docker
  production on the host is reported and never changed.

## 10. Acceptance checks

**How these checks run.**

- Every check runs under `scripts/gate-slot.sh`, by file path, in an isolated
  environment:
  - a private `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `LLV_STATE_DIR` and
    `TMPDIR`;
  - `BUN_INSTALL`, `npm_config_prefix`, `npm_config_userconfig` and
    `npm_config_cache` set under `TMPDIR`. The npm cache choice is recorded in
    the report. The stage's `BUN_INSTALL_CACHE_DIR` is kept.
- Ports are bound at 0 and read back. 8898 and the operator's state are never
  used.
- Processes are stopped only by the PIDs the test recorded.
- `systemctl` and `launchctl` are `PATH` stubs, as in `bin/login-service.test.ts`,
  except on the disposable machine of tier 3.
- Every check has a negative control that must fail.

**Tier 1 — unit** (`bin/install-inventory.test.ts`, fixture trees only, no
processes)

- **A1 Classification.** One row per kind in §5.2, including:
  - npm global (POSIX and Windows layouts);
  - Bun global under each of the three folders;
  - both private runtimes and the former Mac launcher runtime;
  - bunx and npx temp copies, a release cache and a checkout;
  - `agent-log-viewer`, a shim and a dangling link.

  Control: a folder named `delegatus-cli` without the right `package.json` is
  not an install.
- **A2 `PATH` resolution.** The first match wins; shadowed matches are listed;
  symlink chains resolve.
- **A3 Selection.** The §5.3 table with and without a serving record and a
  desktop app. Control: swapping the serving record changes the proposal.
- **A4 Holders.** The mirrored rules agree with `retentionProcessScan` on a
  shared truth table.
- **A5 Doctor row.** Every reason renders in both languages. JSON contains no
  path. Control: a fixture path string planted in a root name does not
  appear.

**Tier 2 — real package managers on fixture tarballs**
(`bin/install-command.integration.test.ts`)

- **A6 Clean.**
  - Setup: an empty home; `install --no-start`, then `install --service` with
    stubs.
  - Expected: exactly one root at `$BUN_INSTALL/install/global`; the bins
    resolve into it; the stub service file names it.
  - Rerun: prints "Nothing to change", and the bin folder, the receipts and the
    unit file keep their bytes and mtimes.
  - Control: with `XDG_CACHE_HOME` set and no explicit `BUN_INSTALL` in the
    command, the root lands elsewhere (§2.3).
- **A7 npm-managed.**
  - Setup: an npm global root at a scratch prefix and a package pointer to a
    newer fixture release.
  - Expected: `--version` prints the release version. Control: the current
    code prints the bootstrap version (§2.5).
- **A8 Owner update.**
  - Setup: a stopped npm root below the invoking version.
  - Expected: the owner command runs with `--prefix P`; the root's version
    equals the invoking version; there is a receipt.
  - Control: a test-started process with its `cwd` inside the root makes the
    command refuse and list it.
- **A9 X1.**
  - Setup: npm and Bun roots.
  - Expected: the proposal is the `PATH`-first root. `--retire <other>` removes
    the other through its owner and writes a receipt. `--undo` reinstalls the
    recorded version. A rerun is idempotent.
- **A10 X2.**
  - Setup: an `agent-log-viewer` fixture installed with npm.
  - Expected: `npm install -g` of the new fixture fails with EEXIST (control),
    the old package is retired, and then the install succeeds.
- **A11 X6 and X7.**
  - A stub unit naming the redundant root is rewritten; `--undo` restores its
    bytes.
  - A fixture `viewer` registration naming the redundant bin blocks retirement
    and prints the re-registration lines. Control: a registration naming the
    kept root does not block it.
- **A12 Recovery.**
  - A fault hook (`LLV_INSTALL_FAULT=after-intent|after-effect`, honoured only
    with `NODE_ENV=test`) stops the command at each boundary. The rerun marks
    the receipt done, resumes it, or marks it superseded when the fixture
    changed.
  - A second concurrent command waits for or refuses the lock.
  - A removal never runs twice.

**Tier 3 — published package, real registry, disposable machine.** It runs as a
job beside `macos-newcomer.yml` or on a disposable server. The operator's
machine is excluded.

- **A13 npm-managed update end to end.**
  - Setup: `npm install -g --prefix ~/.npm-global delegatus-cli@<previous>`;
    start; `npx delegatus-cli@latest install`.
  - Expected: the deployment settles. Web, host and launcher serve `latest`.
    `delegatus --version` says `latest`. `npm ls -g` still says `<previous>`,
    as decision 4 intends. A broken candidate (an induced failure) rolls back.
  - Repeated with Node removed from the Viewer's `PATH`: the refusal of §2.6
    is either reproduced and reported by `install --check`, or refuted (and
    then N6 is dropped).
- **A14 Switch with a live agent.**
  - Setup: start a fixture agent under root A; stop A's launcher with SIGTERM
    by its PID; start root B.
  - Expected: record whether the conversation stays steerable.
  - Outcome: the result decides whether §5.5 may offer a switch with live
    agents.
- **A15 Clean, C1.**
  - Setup: `bunx delegatus-cli@latest install --service` on a fresh image.
  - Expected: the §5.6 ownership checks pass, and doctor shows
    `INSTALL_SINGLE`.
  - After the `delegatus-cli` bin alias ships: `bunx delegatus-cli --version`
    still runs `bin/cli.mjs`. `bunx` would not take a local tarball in the
    probes here, so its bin choice is confirmed on the published package.

**Rendered evidence.** The changed Update dialog note needs the existing capture
driver's self-update case (`scripts/capture-board-geometry.ts`). The capture
covers en and uk, light and dark, at the project's desktop and phone widths.
The CLI texts need no rendering.

## 11. Implementation work

1. **Stop the sources** (§8). Small and independent; first.
   - Files: `bin/cli.mjs` (port-busy, `--version`), the i18n keys,
     `SelfUpdateView.tsx`, the four guide pages, `login-service.mjs` copy,
     the `package.json` bin alias, and the website prompt.
   - Tests: A7 and a port-busy unit test.
2. **Inventory and check.** `bin/install-inventory.mjs`,
   `delegatus install --check [--json]` and the doctor row. Tests: A1–A5.
3. **Clean install.** §5.4. Tests: A6 and A15.
4. **Updating.** §6.2: the `bin/` deployment client and the owner update.
   Tests: A8 and A13.
5. **Mixed repair.** §5.5 and §5.7: receipts, lock, undo and recovery.
   Tests: A9–A12.
6. **Measure A14.** If agents survive, add the switch to §5.5 as an offered
   action. If they do not, keep it advisory.
7. **Release coverage.** Add A13 and A15 to the release smoke. Today
   `scripts/npm-package-smoke.mjs:626` installs into a local prefix with
   `npm install --prefix` and never updates, and
   `scripts/newcomer-install.mjs:291` covers only `bun add -g`. Extend those
   two drivers.

Changes 2–5 add a command. Change 1 changes copy that people see. None of them
touch `src/runtime-host`, the Bun pin or the deploy path, so the runtime-host
rehearsal rule in `AGENTS.md` does not apply.

## Decisions the operator may revisit

Neither choice blocks this design. Each one changes only which owner path is
used.

1. **Where an npm install's updates live.**
   - Recommended: the npm package stays the bootstrap; updates are verified
     releases in the user cache (decision 4). There is no root, it keeps
     provenance and rollback, agents are preserved, and `npm ls -g` shows the
     bootstrap version.
   - Alternative: run `npm install -g` on every update. `npm ls -g` would then
     agree. The cost: the update needs root on system prefixes, has no
     provenance check and no rollback, and cannot run while Delegatus serves
     from that root.
2. **Which package manager a clean install uses.**
   - Recommended: Bun, the documented path. Bun is needed anyway for the bin's
     shebang, and the apps and the website prompt already look there.
   - Alternative: an `--owner npm` flag for users who want npm to own it.

## Deferred — not currently justified

- **A Node-runnable installer that installs Bun first.** C3 is covered by
  README step 1 and by the desktop apps, which already download a pinned Bun
  with checksums. A second copy of that discipline is not needed for this
  requirement.
- **A hosted `curl | sh` installer.** It would add a new published surface. The
  subcommand reaches every user who has Bun.
- **Switching the serving installation automatically.** This waits for A14.
- **Editing agent MCP registrations.** The command prints the commands; the
  user's engine CLI owns those files.
- **Deleting release caches, launcher records or journals of retired roots.**
  They hold no user data, and retention already owns the caches.
- **Repair actions on native Windows.**
- **Desktop apps discovering npm roots.** A GUI session cannot see a shell's npm
  prefix reliably. §5.3 rule 2 keeps the app's choice, and `install --check`
  reports a duplicate afterwards.
- **Provenance verification for the first `bun add -g`.** That is parity with
  today's documented path.
- **Automatic updates for package installs.** This is a separate decision
  (`docs/guide/operations.md:48-49`).
- **pnpm, Yarn and Volta as owners.** They are reported as unknown, with no
  action offered.
- **Removing the Node dependency of the provenance verifier.** Bun's crypto
  rejects the TUF root (`provenance.ts:15-16`). This design reports the
  prerequisite (N6). A verifier change is its own lane, once A13 confirms the
  refusal.

## Validation against the requirement

| Requirement | Where |
| --- | --- |
| A command that installs Delegatus the correct way | §5.1, §5.4: `bunx delegatus-cli@latest install` or `npx delegatus-cli@latest install` gives the documented Bun path with an ownership check (§5.6) |
| …and removes an incorrect install | §5.5: an explicit `--retire` per item, through its owner, with receipts and `--undo`; refused while serving, held or referenced |
| npm installs update too | §6: the npm root keeps updating through the verified updater, from the dialog or the command; the owner update when stopped; the version fixed (§2.5); the advice that pointed elsewhere removed (§8) |
| State, accounts, credentials and running agents are preserved | decision 6; §1.3; §5.5 never switches a serving install; §6.2 relaunch or no holders |
| Removal is explicit and reversible where possible | §5.5 Undo column; the private runtime, Docker and checkouts are never removed |
| Recovery after interruption | §5.7 |
| Reruns are safe | R1; A6 rerun; §5.7 |
| Verification without user data | §10 tiers 1–3 |

## Prior work consulted

- **Searches.**
  - `search_transcripts`, scoped to this repository and then unscoped, for:
    npm install and update, a wrong install, doctor, and the provenance error
    text. The only relevant hit was the seat conversation of 2026-12-06 that
    started this lane. It holds no design.
  - `search_memory` for self-update and npm installs: one project memory, that
    Docker is the only service install and the systemd unit is legacy (2026-09-22).
  - GitHub issues: #55 (doctor, open), #2474 (merged 2026-10-03), and #4771
    (v2.6.0 package defect, open; it shows package users upgrading with
    `bun add -g`).
- **Designs this one builds on, checked against current `main`.**
  - `docs/design/self-update-every-install.md`: package releases, pointer and
    relaunch, the dialog actions, and the deferral of reinstalling `npm -g` in
    place.
  - `docs/design/start-at-login.md`: the install identity, and the `bun add -g`
    layout probe.
  - `docs/design/linux-launcher.md` and `docs/design/mac-launcher.md`: the
    discovery order and the listener classes.
  - `docs/design/onboarding-diagnostics.md`: the doctor contract.
  - `docs/design/checkout-helper-custody.md`: `BindsTo=` and switching through
    relaunch without a unit restart.
