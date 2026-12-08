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

- **Revision.** `main` at `7764344db6ba40b3feb45fdd522d7b8c8fc07f3a`
  (2026-12-06 10:11 +0200). All `file:line` references below are at this
  revision. The first draft was written against
  `3c363d2e2af3d3bb60a6a968314e8643529c390e` (2026-12-05 21:18 +0200). Between
  the two, among every path this document cites, only `src/lib/i18n/en.ts` and
  `src/lib/i18n/uk.ts` changed (twelve added lines each, ahead of the cited
  keys), so those two references moved and every other reference is unchanged.
  The probes below ran against the earlier revision's `bin/` and stay valid
  because no probed file differs.
- **Reading.** I traced each supported entry point from its command to its
  effect: the CLI dispatch, the launcher, the login service, doctor, the Update
  dialog's package runner, the deployments route, the desktop apps' discovery,
  the website install prompt and the release smoke tests.
- **Probes.** I ran short probes on 2026-12-06 in this stage's scratch
  directory. Each used a private `HOME`, npm prefix and npm cache, `BUN_INSTALL`
  and state directory. The npm cache was placed under the scratch directory on
  purpose so no shared cache was written. The packages were fixture tarballs
  built in scratch. Tools: npm 12.2.3 with Node 26.13.1, the pinned Bun 1.4.0
  (`Dockerfile:6`, fetched into scratch), and Bun 1.3.3 for two observations
  (§2.3 and §2.7). The only network reads were `npm view` of the two public
  package names and the Bun 1.4.0 download.
- **One probe after the second review.** Under Bun 1.3.3 (the Bun on the
  scratch machine), a child spawned with an extra numeric `stdio` entry sees the
  parent's open lock file as a descriptor of its own, so a kernel lock held by
  the parent can pass to the child (§5.7). Bun 1.4.0 was not probed for this;
  A12 repeats it, and the command self-tests it before any in-place change.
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
   - while it is stopped, custody of every directory the owner command writes
     is held, the root's own bootstrap takes part in that custody, and the data
     boundary holds (§5.7), it runs the owning package manager against the
     owning prefix; otherwise it defers.

   After either path it verifies the version that serves.
5. **A mixed install is repaired by explicit selection.**
   - The command shows every copy, the one it proposes to keep, and the exact
     change for each redundant copy.
   - It acts only on the ids the user names.
   - Every change writes a receipt first, so the change can be undone, and a
     run interrupted halfway can be completed or recognised as superseded.
6. **The command never does these things:**
   - stop a launcher, start, stop, restart, load or unload an existing service
     unit, or run `stop --all`. The one start it performs is the clean
     install's first start of a unit it has just created (§5.4);
   - change a package root without custody of the root, its package folder and
     its bin folder, or when the root's bootstrap cannot take part in that
     custody, or when state, accounts, caches or transcripts lie in what the
     owner command would write (§5.7);
   - edit an agent's MCP registration;
   - change state, accounts or credentials, or move a service unit to another
     state or cache root. It writes only its own custody locks and receipts,
     in one per-account folder outside every state directory (§5.7). Its only
     reads under a state directory are launcher records, release pointers,
     readiness journals and the agent-host rows that `stop --all` already
     reads.

   Running agents are preserved because nothing they run on is changed, and an
   update through the serving Viewer is admitted only behind the live-work
   fence of §6.2. When the command cannot prove either, it defers and prints
   what to do at a quiet moment.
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
  - A per-install `flock` serializes starts (`bin/launcher-lock.mjs:7-26`,
    taken at `bin/cli.mjs:1165-1176`). Its file is
    `<state>/self-update/startup-<installId>.json.lock`, so the lock is keyed
    by the state directory **and** the package root. Two commands that name the
    same package root with different `LLV_STATE_DIR` values take different
    locks. It is released at the end of startup, not held while serving. Under
    Node it is a no-op, because only Bun supplies the kernel `flock`.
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

### 2.7 Bun's package folder and bin folder are separate settings

On 2026-12-06 under Bun 1.3.3, with a private `HOME` and a fixture package, I
ran `bun add -g` with `BUN_INSTALL=<a>`, `BUN_INSTALL_GLOBAL_DIR=<g>` and
`BUN_INSTALL_BIN=<b>`, three different scratch folders:

```text
<g>/package.json, <g>/bun.lock, <g>/node_modules/fx-probe   (package)
<b>/fxp                                                      (bin link)
<a>/                                                         (nothing written)
bun pm bin -g  ->  <b>
```

With `BUN_INSTALL=<a>` alone, `bun pm bin -g` answered `<a>/bin` and the package
folder is `<a>/install/global`; with `BUN_INSTALL_GLOBAL_DIR` added it still
answered `<a>/bin`. So the package folder and the bin folder come from
independent settings, and a layout derived from `BUN_INSTALL` alone names the
wrong folders. Bun's `bunfig.toml` also has `install.globalDir` and
`install.globalBinDir`; I did not probe those, so §5.2 treats any layout it
cannot prove as unproven and refuses to act on it. Under Bun 1.4.0 the
`XDG_CACHE_HOME` rule of §2.3 applies on top.

### 2.8 The login service pins its own state and cache roots

`serviceEnvironment` copies the caller's `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and
`LLV_STATE_DIR` into the unit, defaulting each from `$HOME`
(`bin/login-service.mjs:37-53`). `runServiceCommand` then compares the state the
caller's environment resolves with the state the rendered environment resolves
(`login-service.mjs:166-168`). Both come from the same caller, so the comparison
cannot notice that the unit already on disk pins a different state. Run from a
shell that selects state B, a rewrite of a unit pinned to state A therefore
produces a unit pinned to B, and the next login opens B. The same command also
enables the unit, starts it when it is inactive and the port is free, and on
Linux writes CPU placement drop-ins through `applyCpuPlacement`
(`login-service.mjs:234-255`, `bin/install-cpu-placement.mjs:93-110,122`). The
macOS undo of the same rewrite is `bootout`, the call `service remove` uses to
stop the live job (`login-service.mjs:207-213`). §5.5 therefore never reuses
`service install` as the repair step.

## 3. How mixed installs arise today

| | Path | Evidence | Result |
| --- | --- | --- | --- |
| M1 | The port-busy message suggests `bunx delegatus-cli --port <n+1>` whoever holds the port. | `bin/cli.mjs:105,166,1266` | A second copy serves the same state directory on another port with its own runtime host. |
| M2 | The Update dialog's package note says "for example `bunx delegatus-cli@latest`", and it shows that note next to the one-click Update. | `src/lib/i18n/en.ts:7599`, `uk.ts:7508`, `src/components/selfUpdate/SelfUpdateView.tsx:371,385` | Running `bunx` starts a different root, so the npm or Bun install stays where it was. |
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
| C1 | Clean machine, Bun ≥ 1.4 | no package root, no record, no service | `bun add -g delegatus-cli@<V>` with `BUN_INSTALL`, the package folder and the bin folder bound explicitly (§2.3, §2.7); start in the foreground or, with `--service`, `service install`; verify ownership through the launcher readiness result (§5.6) | nothing to preserve; state created by the first start as today | four manual steps or the agent prompt |
| C2 | Clean machine, npm user with Bun | as C1; invoked through `npx` | same as C1: the documented Bun path | as C1 | `npx delegatus-cli` fails (§2.4) |
| C3 | Clean machine, no Bun | not reached: the bin's `#!/usr/bin/env bun` fails first (`start-at-login.md:55-56`) | out of scope: README step 1, or the desktop app | — | same |
| C4 | Desktop app runtime present | private runtime root | the private runtime is kept; nothing installed beside it | — | — |
| N1 | npm global, user-writable prefix, bootstrap ≥ 1.10.0, serving | npm owner, prefix P; record alive; relaunch 1 | when the invoking copy is the registry's latest and newer than what serves: a deployment request to the serving Viewer behind the live-work fence (§6.2), then verify the served revision; otherwise nothing | relaunch keeps the launcher PID and never stops the unit; protected-work verdict and rollback on failure; the command defers with live work it cannot protect | dialog works; `--version` misreports (§2.5) |
| N2 | npm global, root-owned prefix (`sudo npm i -g`) | npm owner, prefix not writable | update as N1, which needs no root; any owner action is printed for the user and never run with elevation | as N1 | as N1 |
| N3 | npm global ≤ 1.9.0 (no package handoff, no `gitHead`) | bootstrap below the minimum, and below the custody release (§5.7), so a launcher of it cannot take the root lock | no in-place change: show the owner-assisted backup, complete-stop, ownership and data-proof sequence of §§5.7 and 6.3; no destructive command is printed when any proof is unavailable | nothing changes until the owner completes the safe sequence | docs say `bunx …@latest` (M3) |
| N4 | npm global at or above the custody release, stopped, newer version available | npm owner; no live record; root not held | owner update to the invoking version under custody (§5.7), with the data boundary checked first, then verify | custody excludes every launcher of that root and every competing install command | — |
| N5 | Bun global, any of N1–N4 | Bun owner, `BUN_INSTALL` derived from the root | as N1–N4 with `bun add -g` bound to the root's own package folder and bin folder, which are observed and never derived from `BUN_INSTALL` alone (§5.2) | as N1 | as today |
| N6 | Package install with no `node` on `PATH` | updater prerequisite missing (§2.6) | reports it; doctor row `INSTALL_UPDATER_BLOCKED`; nothing changed | — | dialog fails at the verify step |
| N7 | Bun on `PATH` older than `engines.bun` | Bun version below 1.4.0; record without `relaunch` | refuses to install or update; prints `bun upgrade` | — | the CLI runs on an unsupported Bun; there is no check in `bin/` |
| X1 | npm global and Bun global, neither serving | two package roots, `PATH`-first known | proposes keeping the `PATH`-first one; `--retire <id>` removes the other through its owner with a receipt | no process holds either | silent shadowing |
| X2 | `agent-log-viewer` (npm) plus a wish for `delegatus-cli` | old package owns the shared bins | proposes one replacement receipt: retire the old package, then add the new one (§5.5); the confirmation states that automatic undo ends once the new package owns the aliases | — | `npm install -g` fails EEXIST (§2.1) |
| X3 | Old package left by Bun | two roots in one global project; every old alias already points at the new package | proposes retiring the old root; ownership comes from the bound project's own manifest and lock, and every alias that points at another package keeps its target (§5.5) | — | silent leftover |
| X4 | Serving `bunx` copy plus a durable install | record alive for a temp root | keeps the durable one as what starts next; leaves the serving copy alone; says how to switch at a quiet moment | nothing stopped | M1/M2 aftermath |
| X5 | Two Delegatus servers on one state directory | two live records, two ports | reports both; proposes stopping the redundant one at a quiet moment; stops nothing | nothing stopped | M1 |
| X6 | Service names root A, `PATH` names root B | owned unit file, its pinned state and cache roots, the manager's loaded settings and state | the default proposal keeps A and changes nothing (rule 3 of §5.3). The user who wants B passes `--keep B` (§5.1): the plan then holds a retarget of the unit from A to B and, with `--retire A`, the retirement of A after it. The retarget runs when the platform predicate of §5.5 holds: the unit file and the manager's effective view agree, nothing runs from the unit and no record is live. Otherwise it changes nothing and prints the one-line change; the retirement of A is then refused because the unit still names A | the unit is never started, stopped, enabled, disabled, loaded or unloaded; its state root never changes | — |
| X7 | An MCP registration names the redundant copy's bin: the operator's, or one a managed account holds | `viewer` command or args in the operator's configs or in any managed account's config point into that copy, or a config cannot be read | refuses to retire that copy; prints the `claude mcp add` / `codex mcp add` lines for the kept root | registrations and credentials untouched | breaks silently after a manual uninstall |
| X8 | Old launcher next to a newer runtime host (PR #2474 class) | record without `relaunch`, or launcher revision older than web or host | reports it and names the Update dialog's existing action (`restart-service` or `restart-terminal`); does not restart | as the dialog action | dialog action exists (`actions.ts:60-214`) |
| X9 | A listener on the port that no CLI record claims, with a host package present | the port answers; no CLI record claims it | the listener is reported as **unclassified** (not Delegatus and not Docker) unless authoritative ownership is read: Docker only when the listener's own cgroup names a container whose compose project and service labels match this repository's `docker-compose.yml` (§5.2 item 4). A listener never classified is never touched, and the preflight of §6.2 defers while one holds the kept root's port. Host package copies stay open to retirement | — | M9 |
| X10 | Hand-written shim on `PATH` | a script or foreign symlink resolving outside a package | reports it; `--retire shim:<id>` moves it into the receipt | — | M8 |
| X11 | Legacy tmux-era units | `legacySystemd.mjs` finds them | prints the existing notice; never stops them | — | notice at start |
| W1 | Native Windows | npm or Bun roots via `%APPDATA%\npm` or `.bun` | inventory and printed owner commands only | — | no relaunch, no service |
| K1 | Inside a container | `LLV_DOCKER_NSENTER_SHIMS=1`, `/.dockerenv` or `/run/.containerenv` (`login-service.mjs:13-15`) | refuses, as `service install` does | — | — |
| R1 | Rerun after success | one kept install, current | "Nothing to change", exit 0; no receipt written and no installed file touched (the custody lock file may be opened) | — | — |

## 5. The command

### 5.1 Surface

```text
delegatus install [--check] [--json] [--service] [--port <n>] [--no-start]
                  [--keep <id>] [--retire <id>]... [--yes] [--accept-live-work]
                  [--undo <receipt>]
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
- **`--accept-live-work`.** Names the user's decision to let an update through
  the serving Viewer proceed while agents are live (§6.2). `--yes` alone never
  implies it.
- **`--keep <id>`.** Overrides the proposal of §5.3 with an explicit choice of
  the installation to keep. When the owned unit names a different root, the plan
  adds the retarget of the unit to the chosen root (§5.5) ahead of any
  retirement. Without `--keep`, `--retire` of a root that the unit or a
  registration names is refused, and the refusal prints the `--keep` form.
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
  below `engines.bun`, any runtime other than Bun for a mutating step (the
  kernel lock of §5.7 exists only under Bun), any mutating step on Windows, and
  any in-place package change when the descriptor self-test of §5.7 fails.
- **Languages.** Text is in English and Ukrainian through the CLI's existing
  `LANG` switch.

### 5.2 Inventory (read-only)

A new `bin/install-inventory.mjs` holds the inventory. It is plain ESM with node
builtins, like `bin/doctor.mjs`. It is shared by the command, a doctor row (§7)
and the Viewer's Update copy (§8). It runs only read-only queries (`bun pm bin
-g`, `systemctl --user show`, `launchctl print`), never a package-manager
action, and reads no credential. Under the state directory it reads only launcher records, release
pointers and, for the plan's count of live agents, the agent-host rows that
`stop --all` reads. It collects these items.

1. **Executables on `PATH`.** For `delegatus`, `dlg`, `delegatus-mcp`,
   `agent-log-viewer` and `agent-log-viewer-mcp`, every match in `PATH` order,
   plus the fixed candidates of `agentBinaryCandidates`
   (`bin/agent-binaries.mjs:22-40`). Each match is followed through `realpath`
   to a package root (the nearest `package.json` named `delegatus-cli` or
   `agent-log-viewer`). On Windows, npm's generated `.cmd` and `.ps1` wrappers
   are resolved from the matching package `bin` declaration and npm prefix,
   including a custom `--prefix`; their wrapper targets must resolve into that
   package. A wrapper that does not match npm's generated form, or names an
   arbitrary script outside the package, is an unknown shim and cannot be
   retired automatically. A match that resolves to no package root is a shim.
2. **Package roots, by kind and owner.**

   | Kind | Owner | Recognized as |
   | --- | --- | --- |
   | npm global | npm | `<P>/lib/node_modules/<name>` (POSIX) or `<P>/node_modules/<name>` (Windows), owner prefix `P` |
   | Bun global | Bun | `<G>/node_modules/<name>`, where `G` is the global project: its `package.json` lists the package as a dependency and its lock file names it. That manager metadata proves ownership, whether or not any bin link still points into the root, because Bun keeps a shadowed package while a newer one takes the aliases (§2.2). `G` and the bin folder `B` are observed: `G` from `BUN_INSTALL_GLOBAL_DIR` or `<BUN_INSTALL>/install/global`, and `B` from `bun pm bin -g` run in the same environment (§2.7). The inventory also looks in `$BUN_INSTALL`, `$XDG_CACHE_HOME/.bun` and `~/.bun` even when nothing on `PATH` points there (§2.3). A root is reported as **unproven**, and no action is offered on it, when `G` or `B` cannot be proven (an unprobed `bunfig.toml` setting), when the manifest and the lock disagree, or when a declared alias in `B` resolves to neither this root nor another package of the same `G`. The inventory records, for every alias a root declares, where it points today. |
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
   on each recorded port and on 8898. The probe is a reachability signal and
   proves no owner: it answers `auth-required` for any loopback 401 or 403, and
   a marked 204 names no installation. A port that answers with no live record
   claiming it stays **unclassified**. It becomes "served by Docker" only when
   authoritative ownership is read, every link read-only and none assumed:
   - the listening socket's owning PID, read from the process table the way
     `ownsListeningPort` does;
   - that process's own cgroup path, which names a container id (the compose
     file runs with `pid: host` and `network_mode: host`, so `docker ps` shows
     no published port to read);
   - the container's labels from `docker inspect`: compose project
     `agent-log-viewer` and service `runtime-host` or `viewer`
     (`docker-compose.yml:1,42,90`).

   When the owner PID is unreadable, the Docker CLI is absent or refuses, or a
   label differs, the port stays unclassified. Whatever the class, the command
   changes nothing in it.
5. **Login service and legacy units.** The owned unit or plist and its start
   command root: the parsing rules of `core.py:84-122` and
   `Install.swift:137-156`, ported to the module. Also the units that
   `findLegacySystemdUnits` reports. For the owned unit the inventory also
   records, without a value that could be a secret:
   - the **file's** pinned `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and
     `LLV_STATE_DIR` and its start command's Bun path;
   - the **manager's loaded** settings for the same names
     (`systemctl --user show delegatus.service -p Environment -p ExecStart
     -p NeedDaemonReload -p ActiveState -p UnitFileState`; on macOS
     `launchctl print` of the job) and the loaded or disabled state;
   - the drop-in directory listing, by file name and hash.

   The file and the manager's effective view must agree, by platform:
   - **Linux.** `LoadState=loaded`, or the unit absent from the manager while
     the file is new; `NeedDaemonReload=no`; the effective `ExecStart` and
     `Environment` equal the file's, including any value a drop-in overrides
     (`DropInPaths`, listed by name and hash) and any alias that makes the
     file's `LLV_STATE_DIR` resolve elsewhere. A loaded unit whose
     `ActiveState` is `inactive` or `failed`, `SubState` is `dead` or `failed`
     and `MainPID` is 0 is an ordinary stopped unit and stays eligible.
   - **macOS.** `launchctl print` of the job answers "could not find service"
     when it is not loaded. That confirmed absence supplies no loaded settings,
     so the plist is the only authority, and it is read once with its mtime and
     hash. A job that is loaded stays ambiguous unless it reports no running
     process and the same program arguments as the plist.

   When they disagree, the file cannot be parsed or the manager cannot be read
   (an error other than a confirmed absence), the unit is **ambiguous** and §5.5
   changes nothing in it.
   The state root the unit pins is the service's effective state; the
   inventory shows it beside the caller's resolved state and flags a difference
   (§2.8).
6. **Holders.** For every package root that an action could change, the
   processes whose `cwd`, `exe`, `root`, open descriptors or `argv` lie inside
   it. These are the rules of `retentionProcessScan`
   (`src/lib/selfUpdate/retentionInspection.ts:63`), mirrored in the `bin/`
   module with a shared truth-table test. `bin/server-runtime.mjs` already
   mirrors `structuredHostsEnabled` this way. A process whose links procfs
   refuses (an unprivileged account cannot read process 1 or another user's
   processes) is judged by the proof `retentionProcessScan` already applies,
   which this module mirrors: a kernel thread, or a process whose readable
   command line names nothing under the root, with no Delegatus ancestor and no
   shared cgroup with a Delegatus process it did not start, is ruled out. A
   refused process that this evidence cannot rule out, a process that exits
   while being read, and a broken ancestor chain count as a possible holder
   (`src/lib/selfUpdate/retentionInspection.ts:43-63,155-166`). The scan is a
   diagnostic and a second line of defence. The fence that protects a package
   change is the custody of §5.7.
7. **MCP registrations.** Only the `command` and `args` of the `viewer` entry
   in each configuration that `scripts/install-mcp.sh:2-9,43-56` manages:
   - the operator's Claude user configuration and Codex configuration;
   - every Viewer-managed account's `CLAUDE_CONFIG_DIR` and `CODEX_HOME` under
     `<app dir>/accounts/`, found by listing that directory, the way the
     script does.

   Each file is parsed in memory and only the `viewer` entry's `command` and
   `args` leave the parser. Environment tables, tokens, credential and auth
   files are never opened or printed. A configuration that cannot be read or
   parsed counts as **possibly referencing** every copy, so it blocks
   retirement (X7) instead of passing it.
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
rule only produces a proposal and enforces nothing. `--keep <id>` replaces the
proposal with the user's explicit choice (§5.1). The same inventory and the same
flags always yield the same proposal, which keeps reruns stable (R1).

Selecting an installation never selects a state directory. Every action keeps
the state and cache roots that the thing it touches already uses: a package
change touches no state, and a service retarget keeps the unit's own pinned
roots (§5.5). The caller's `LLV_STATE_DIR` or `XDG_*` values are used for the
command's own receipts and nothing else.

### 5.4 Clean installation (C1, C2)

1. **Preflight.** Check Bun against `engines.bun`. Check that no durable root
   exists and the port is free or answered by nothing. Warn when `node` is
   missing, because updates will need it (§2.6). Bind the layout: `BUN_INSTALL`
   is `$BUN_INSTALL`, or `~/.bun` when that is unset; the package folder is
   `<BUN_INSTALL>/install/global` and the bin folder is `<BUN_INSTALL>/bin`.
   On a machine with no global package, `bun pm bin -g` fails until a global
   `package.json` exists (observed under Bun 1.3.3, §2.7), so the bound layout
   cannot be proven before the add. Step 5 proves it after.
2. **Custody and receipt.** Take the custody set of the target (§5.7: its
   package folder, its bin folder and its root), run the descriptor self-test,
   check the data boundary, then write the receipt `intent: add` with the bound
   environment, the expected postcondition, the owner command and the requested
   outcome (`no-start`, `foreground` or `service`, with the port).
3. **Install.** Run `bun add -g delegatus-cli@<V>`, where `<V>` is the invoking
   copy's own version. The child's environment sets `BUN_INSTALL`,
   `BUN_INSTALL_GLOBAL_DIR` and `BUN_INSTALL_BIN` to the bound values and drops
   any other `BUN_INSTALL_*` variable. That is the layout the apps, the website
   prompt and Bun's own installer use, so neither `XDG_CACHE_HOME` nor a
   stray override can redirect it (§2.3, §2.7). The child inherits the custody
   locks (§5.7), so a parent killed here leaves the child holding the same
   custody. The receipt records the child's PID and start identity right after
   the spawn, as a diagnostic.
4. **Complete postcondition.** The receipt is `done` only when all hold:
   - the root's `package.json` has the expected name and version `<V>`, and
     the three required files exist;
   - **every** bin the manifest declares (`delegatus`, `dlg`, `delegatus-mcp`
     and the old-name shims) exists in the bound bin folder and resolves into
     that root;
   - `bun pm bin -g` under the bound environment prints the bound bin folder.

   A root that exists with a bin missing is `partial`, never `done` (§5.7). A
   layout that differs from the bound one (for example a `bunfig.toml` setting
   that redirected the add) fails the receipt with the observed folders. The
   command removes nothing it did not bind.
   If the bin folder is not on `PATH`, print the one line that adds it, as Bun
   does, and use absolute paths from then on.
5. **Start.** The start belongs to the receipt of the add: it is the outcome
   the user requested, recorded in step 2, and it is the only start this
   command ever performs.
   - With `--service`, first write a second receipt `intent: service` that holds
     the exact bytes `renderLoginService` produces for the recorded environment
     (the render is a pure function of its inputs) and the target unit path.
     Then run the kept root's `delegatus service install [--port]`. That is the
     existing command, its idempotence and its refusals, and it is allowed here
     because C1 means no unit existed when the receipt was written. Then wait up
     to 180 s for the readiness result of §5.6, the same wait as the Linux app
     (`docs/design/linux-launcher.md` §5).
   - Otherwise run the kept root's `bin/cli.mjs` by absolute path in the
     foreground with the same Bun and the user's options, as a **child with
     inherited stdio** whose signals the command forwards. The terminal behaves
     as `delegatus` does today, and the command stays alive to run §5.6.
   - With `--no-start` the command stops before this step. The add receipt
     records `no-start` as the settled outcome and the command reports
     "installed, not started".
6. **Ownership check.** §5.6 runs in the foreground and service modes.

**What a rerun does with an existing install.** An installed root with a unit
file, or an installed root that is stopped, is an existing install, whatever
produced it. A plain `install` on it reports it, starts nothing and exits
"Nothing to change" (R1). The only start a rerun may perform is the exact
resumption of an open receipt of this section:

- **After the add, before the service receipt.** The add is `done` and the
  requested outcome is `service`. The command writes the service receipt and
  continues as in step 5.
- **After `service install` wrote the unit and before it enabled or started
  it.** The unit file's bytes equal the receipt's recorded bytes, carry the
  marker and name the kept root, no launcher record is live and the port is free.
  The command runs `service install` again. That is the existing command's
  idempotent path: it finds the same bytes, enables the unit when it is not
  enabled and starts it when it is inactive and the port is free
  (`bin/login-service.mjs:228-255`). It touches no other unit.
- **After enable, before start; after start, before readiness.** The same
  predicate, with the observed manager state recorded in the receipt, then the
  same rerun, or only the readiness wait when the launcher record is already
  live.
- **A unit file that differs from the receipt's bytes,** names another root or
  lacks the marker: the receipt is `superseded`, nothing starts, and the
  difference is printed.
- **`--no-start` outcome.** A rerun without `--no-start` on such an install
  reports "installed, not started" and starts nothing. The user starts it as
  `delegatus` or `delegatus service install` themselves, or reverses the add
  with `--undo`, which refuses while a unit or a record names the package.

### 5.5 Mixed repair (X1–X11)

The plan lists, for each item:

- its id, kind, owner, version and whether it serves;
- its holders;
- whether an MCP registration or the service names it;
- the exact command or file change that retiring it performs, with the bound
  environment (the npm prefix, or the Bun install, package and bin folders);
- whether the change can be undone automatically.

Actions run only for the ids passed to `--retire` (and the retarget that
`--keep` adds), and only under the custody of §5.7 and after its data boundary
passes. An owner command is bound to the package folder and bin folder the
inventory observed. When those cannot be proven (§5.2), the item is reported as
unproven and no action is offered.

| Item | Action on `--retire` | Refused or deferred when | Undo |
| --- | --- | --- | --- |
| npm package root | `npm uninstall -g --prefix P <name>` | it serves, a process holds it, the service or any MCP registration (§5.2 item 7) names it, custody is unavailable, its bootstrap predates the custody release, the data boundary of §5.7 fails, or `P` is not writable by the user (then the command is printed) | `npm install -g --prefix P <name>@<version>` from the receipt, valid only while the package's bin names are free (see "Replacement" below) |
| Bun package root | `bun remove -g <name>` with the bound `BUN_INSTALL`, `BUN_INSTALL_GLOBAL_DIR` and `BUN_INSTALL_BIN` | the same, or the Bun layout is unproven | `bun add -g <name>@<version>` with the same bound environment, **only while every alias the package declares is absent or still points at the package itself.** An alias that now points at another package (the kept one, after a shadowing, §2.2) would be taken back by the add, so the undo is refused and the guarded manual path is printed |
| Private runtime | none; printed guidance (`getting-started.md:281-288`) | always: the app owns it | — |
| Login service naming another root | offline retarget (below), only for `--keep` of a different root | the platform predicate below does not hold, the unit is ambiguous or foreign (no marker), or it changes during the command (existing guard, `login-service.mjs:116-130`) | restore the receipt's bytes, then `daemon-reload` on Linux |
| Shim on `PATH` | move it into the receipt folder (bytes and mode), then unlink | it is a package manager's bin link (that is retired with its package) | restore with `wx`; refused when the path was reused |
| Temporary copy, release cache, checkout, Docker, legacy unit | none | always | — |

**Offline service retarget (X6).** `service install` is not the repair step,
because it also pins the caller's state and cache roots, enables the unit,
starts it, writes CPU drop-ins and, on macOS, can only be undone by `bootout`
(§2.8). The repair is a separate narrow operation in `bin/login-service.mjs`
that changes one path and nothing else:

- **What changes.** The root inside the start command: the second `ExecStart=`
  word on Linux, the matching `ProgramArguments` string on macOS. The unit's
  environment lines (including its own `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`
  and `LLV_STATE_DIR`), its Bun path, its port, its drop-ins, its enablement
  and its activity stay as they are. The caller's environment contributes
  nothing to the file, so a shell that selects another state cannot move the
  next login (§2.8).
- **When it runs.** Only when every one of these holds, observed together:
  the unit file has the marker; the file and the manager's effective view agree
  (§5.2 item 5); the unit **runs nothing**; no launcher record under the unit's
  pinned state, or under the caller's, is live; and the retarget needs no
  state-root change. "Runs nothing" is a platform predicate, not "not loaded":
  - **Linux.** `LoadState=loaded` is expected and allowed. The unit is
    `ActiveState` `inactive` or `failed` with `SubState` `dead` or `failed`,
    `MainPID=0`, and no control group left with processes. A systemd unit that
    was stopped by hand has exactly this shape, so it is eligible.
  - **macOS.** Automatic retarget is eligible only when `launchctl print`
    confirms the job is absent (not loaded), so the plist is the only
    authority. Any loaded job, including a loaded but stopped job, is deferred:
    its in-memory definition may still point at the old root. A loaded job is
    never retargeted or retired automatically.

  Anything else changes nothing, prints the one-line change and the
  quiet-moment condition, and exits "deferred".
- **Steps.** Receipt with the file's bytes, mode and the manager observation
  (`UnitFileState`, `ActiveState`, `SubState`, `MainPID`, `LoadState`,
  `NeedDaemonReload`, or the
  macOS loaded and disabled flags) → atomic replace with the existing
  replace-if-unchanged guard → on Linux `systemctl --user daemon-reload`, which
  reloads definitions and starts or stops nothing → verify that `ExecStart` now
  names the kept root, `NeedDaemonReload=no`, and that every other observed
  field equals its value in the receipt. On macOS the job is not loaded, so
  the file write is the whole change; the next login bootstraps it.
- **Undo.** Allowed only while the file still holds what the retarget wrote,
  after the previous root has been restored and verified usable at its recorded
  identity. It restores the bytes and, on Linux, runs `daemon-reload`. It never calls
  `enable`, `disable`, `start`, `stop`, `restart`, `bootout` or `bootstrap`,
  so it cannot touch live work. Undo also rechecks the original inactive-manager
  predicate immediately before changing the file. A grouped `--keep B --retire
  A` undo is dependency ordered: restore A first, then restore the unit to A.
  Attempting to undo the retarget while A is absent or unsuitable refuses
  without changing the unit.
- **Interruption.** After the file write and before the reload, the receipt is
  `partial`: a rerun repeats the reload or restores the bytes, whichever the
  user picks, and claims nothing until the verification above passes. A failed
  manager step marks the receipt `failed` with the observed manager state.

**Replacement (X2).** Retiring `agent-log-viewer` and adding `delegatus-cli` in
the same npm prefix is one **replacement** with two linked receipts
(`retire`, then `add`), because the two packages share bin names (§2.1). One
custody set covers both steps and any undo (§5.7): the prefix's package folder
and bin folder, and the root locks of both packages. The command holds it
between the steps, so no other command can take the free aliases, and a
rerun after an interruption takes the same set before it offers anything.
Before asking for confirmation the plan states, in plain words, what undo can
and cannot do:

- Between `retire` and `add`, `--undo` reinstalls the recorded old version; the
  bin names are free.
- After `add`, the new package owns the shared aliases, so the old package's
  reinstall would fail with the same `EEXIST` in reverse. Automatic undo ends
  there. The plan prints the guarded manual path: with Delegatus stopped and
  unheld, `npm uninstall -g --prefix P delegatus-cli`, then
  `npm install -g --prefix P agent-log-viewer@<version>`. No state, account or
  credential is involved in either direction.
- A run interrupted between `retire` and `add` leaves a `retire` receipt that
  is `done` and an `add` receipt that is `intent`. A rerun offers to continue
  the add, or to undo the retire.

**X6 with `--keep` (two stopped roots, the unit names A).** The plan orders the
steps: retarget the unit from A to the kept root B, then `--retire A`. The
retirement of A re-reads the inventory after the retarget, so the unit no longer
names A when its refusal check runs. When the retarget is deferred, the
retirement of A is refused with the reason, and nothing else has changed. The
order is a plan of two receipts under one group id, each with its own undo; the
retirement's undo does not restore the unit, and the retarget's undo does not
reinstall A.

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

Today's doctor probe cannot prove identity. It answers `reachable` only for a
204 with the diagnostics marker, but any 401 or 403 becomes `auth-required`
(`bin/doctor.mjs:46-66`), so an unrelated loopback listener that refuses the
request looks like a protected Delegatus. The probe stays a reachability
signal. Identity comes from the launcher's own **readiness result**: the
launcher record plus the readiness journal the launcher already writes for
every start (`createReadinessJournal`, `bin/cli.mjs:1367`, in
`<state>/self-update/readiness-<installId>.json`). It exists in foreground and
service modes alike.

The proof is about the process the command started and the generation it
started, never about the shell. The command reports the kept installation as
verified only when all of these hold:

- the kept root is valid (§5.2);
- the launcher record for `installId(kept root)` names that root as its
  `installRoot`, and the launcher is alive by PID and start identity;
- that launcher is **this start's**: before the start, the command records the
  record's launcher identity, or its absence. Afterwards the identity differs
  from it, and the launcher PID is the child the command spawned by absolute
  path (foreground), a descendant of the unit's main PID (service), or a
  descendant of either through the process table's parent chain when the
  launcher handed off to a release. A record left by an earlier run, or by
  another launcher of the same root, fails here;
- the record's web and host states are `healthy`;
- the web PID **owns the listening socket** on the record's port
  (`ownsListeningPort`), and the runtime host carries the install's socket
  (`launcher-adoption.mjs:40-63`);
- the newest run of the readiness journal finished without an error and is
  bound to the recorded web child: its `pid` equals the record's web PID
  (`bin/cli.mjs:1367` writes `handle.child.pid`), and its `revision`, a full
  SHA, begins with the record's seven-character web revision
  (`bin/self-update-supervisor.mjs:233-240` writes the short form). Only a
  prefix comparison is valid; the two never compare equal as strings;
- the served revision is the one the launcher itself selects, using its own
  rule (`bin/cli.mjs:1683-1686`): a package pointer whose `baseVersion` equals
  the root's installed version, whose release version matches and whose release
  has both dist files selects that release's revision; any other pointer is
  ignored by the launcher, which then runs the root itself, and the expected
  revision is the root's own. **A pointer that the launcher ignored is not a
  failure.** A stopped owner update leaves exactly such a pointer, and a
  successful start that served the new root must verify. The check fails only
  when the record's web revision equals the revision of an *ignored* pointer's
  release while differing from the root's own, which means a release the
  launcher should have skipped is running;
- the doctor probe answers `reachable` or `auth-required`, as a reachability
  check only.

Any failed item is printed with its observed value. The foreground mode waits
for the record to turn healthy (up to the same 180 s) before running the check,
and prints the verdict once.

**Shell resolution is a separate report.** The command also prints, with no
effect on the verdict, what `delegatus` resolves to in the current `PATH`,
whether the kept root's bin folder is on `PATH`, and whether a temporary copy
(for example an `npx` cache) comes first. A foreground start by absolute path
can therefore verify while the shell still resolves elsewhere, and the report
prints the one line that adds the bin folder. The service mode adds the line
that the unit, not the shell, starts the kept root.

### 5.7 Custody, receipts, reruns and recovery

**Where they live.** One folder per account:
`<account home>/.local/state/delegatus/install/`, with `locks/` and
`receipts/` inside. The account home comes from the password database and is
injectable, as `loginServiceHost` does with `accountHome`
(`login-service.mjs:19-25`); no `XDG_*` variable redirects it. It is not under a
state directory, because a package root is shared by every state directory
(§1.2), so a rerun with a different `LLV_STATE_DIR` must still find the
receipts and the lock of the same package. The CLI's `launcher` state owner
claim (`bin/cli.mjs:45`) is unaffected, because nothing here resolves the
operator's state directory.

#### The data boundary

An owner command can erase more than a package. `LLV_STATE_DIR` accepts any
path (`bin/server-runtime.mjs:134-145`), so a state directory can sit inside the
package root, and `npm uninstall`, `npm install` of a newer version and
`bun remove` delete or replace that directory with the package. The command
therefore checks, before any package change (update, retirement, replacement or
undo) and again inside custody, that nothing durable lies in what the owner
command writes.

- **The write set.** For npm: the package root and each declared bin link under
  `P/bin`. For Bun: `G/node_modules/<name>`, `G/package.json` and the lock
  file, and each declared bin link under `B`.
- **Known data roots, canonicalised.** Each is resolved with `realpath` (the
  nearest existing ancestor plus the remainder when it does not exist yet):
  every state directory the inventory names (the caller's, each owned unit's
  pinned one and the directory of every launcher record); the accounts folder
  and every managed account's configuration folder; the engines' configuration
  and transcript roots; every cache root a unit pins and the release cache; the
  per-account folder of this section; and any `LLV_STATE_DIR`, `XDG_CONFIG_HOME`
  or `XDG_CACHE_HOME` that a readable Delegatus process environment names.
- **Overlap.** The action is refused when any known data root equals, lies
  inside, or contains an entry of the write set, including a data root that
  reaches the write set through a symlink. A symlink anywhere in the write set
  whose target lies outside the package root, other than the declared bin
  links, also refuses the action.
- **Content proven to be the package's.** For a removal or replacement, walk
  the complete package tree without following links and compare every path,
  file type and symlink target with the exact installed package manifest/file
  inventory and package-manager-owned dependency metadata. Top-level names
  alone never establish ownership. Any unlisted path at any depth (including
  `<package>/dist/local-state`), unexpected link, changed package file or
  unreadable subtree means the content to be removed cannot be established as
  package-owned and the action is refused. The root itself must not be a
  symlink. If the package manager's installed metadata cannot prove the full
  recursive inventory, defer the action; do not infer ownership from the
  published `files` allowlist.
- **What refusal does.** Nothing changes. If an overlap or unproven recursive
  ownership means the owner command could erase data, report a data-boundary
  refusal, name only the kind of overlap, and provide diagnostics without an
  uninstall, install, replacement, undo or other removal command. Do not tell
  the operator to run that command after stopping Delegatus. Print actionable
  owner guidance only after preservation is independently proved and the
  remaining refusal is unrelated to the data boundary. The command never moves
  data.

The package folder and the write set of a Bun action are bound to the observed
layout (§5.2), so a `G` that contains state refuses in the same way.

#### Custody

The shared resources are the directories the owner command writes, not one
package. Two Bun packages can share a global project, a manifest and a lock
file; two packages of one npm prefix share the prefix's aliases; two prefixes
can name one bin folder. Custody is therefore taken over the **set** below, for
the whole action, replacement and undo included:

| Lock | Names | Taken by |
| --- | --- | --- |
| package folder | npm: `P/lib/node_modules` (POSIX). Bun: `G` | the install command, exclusive |
| bin folder | npm: `P/bin`. Bun: `B` | the install command, exclusive |
| root | `installId` of every root the action reads or changes: the root, and for a replacement both roots | the install command exclusive; a launcher shared |

Each lock file lives in `locks/` and is named by the sha256 of the canonical
directory (for the two folder locks) or by the `installId` (for the root lock,
which the launcher computes the same way, `bin/server-runtime.mjs:140`). A bin
folder that two owners name is therefore one lock. A root that records or a unit
names under a path other than its `realpath` is reported unproven and gets no
in-place change, because its `installId` and its canonical path would name
different locks.

The locks are kernel `flock`s through the same Bun FFI as
`launcher-lock.mjs`, taken non-blocking in sorted name order and held all or
nothing. If any is busy the command **defers**, changes nothing and prints the
owner command with the quiet-moment condition.

**The owner command inherits the locks.** A lock belongs to an open file
description, and a child that inherits the descriptor keeps it held after its
parent dies. The command spawns the owner command with the lock descriptors
passed as extra numeric `stdio` entries, so custody does not depend on the
parent staying alive and does not depend on a PID that the parent might not have
recorded yet. The probe in the Verified revision section shows a child receiving
the descriptor under Bun 1.3.3. Before the first in-place change of a run, the
command self-tests the mechanism under the Bun that will run: after the parent
closes its own lock descriptors, a child spawned through the production spawn
path must keep a separate non-blocking lock attempt failing while it is alive;
the test then releases the child and proves the lock can be acquired. Controls
drop or close the child's descriptors and must show the lock becomes
acquirable while that child is still alive. When the self-test fails, or the
runtime is not Bun, every in-place change defers.

Every executable entry point shipped by the package participates in custody,
including `bin/cli.mjs`, `bin/mcp-server.mjs`, the legacy entry points and
wrappers that load package code. Each takes the shared root lock before loading
any package module and holds it for every lazy import, spawned package child,
launcher handoff and re-exec until that process has finished using the root.
The launcher passes the same custody through handoff; it cannot release and
reacquire around a gap in which another generation can import from a changing
tree. The holder inventory includes these entry points. If every package entry
point and handoff path cannot honor this contract, the package remains
immutable and in-place owner updates/removals are deferred.

**The legacy bootstrap cannot be fenced, so it is not changed in place.** Only a
launcher that takes the root lock can be kept out while the root changes. A
launcher of the **custody release** (the first release whose `bin/cli.mjs`
takes the lock) takes the root lock **shared**, right after its startup lock
and before it imports anything lazily from the root, and keeps it for its
whole life; the kernel drops it when the process dies. While the command holds
the root lock exclusively, a launcher of that root refuses to start and names
the package change, and a serving launcher makes the exclusive attempt fail. A
root whose installed version is older than the custody release has launchers
that never take the lock: one can start in a state directory the command cannot
name and import from the root after any scan. Scanning after the write detects
that only afterwards. The command therefore **defers every in-place change of
such a root**, whether update, retirement or replacement. For the actual
`agent-log-viewer@1.2.2` predecessor, the supported path is owner-assisted and
reversible: inventory all package entry points, service definitions, MCP
registrations and state roots; stop the predecessor's service and every CLI/MCP
process using that package; verify no process can import from it; then have the
owner perform the explicit npm replacement under a private backup and receipt.
Start the new package only after the old package is fully removed, and verify
its identity/readiness and every preserved state root before the backup is
eligible for removal. If complete stop/ownership proof or the data boundary is
unavailable, defer and print diagnostics only, with no owner command that could
erase contained data. The state directories' startup locks are not part of the
fence: they protect nothing that the root lock does not, and they do not cover
an unnamed state directory.

**The holder scan** (§5.2 item 6) runs inside custody as a second line. A
holder that is not a custody-release launcher, a process that cannot be ruled
out, or a busy lock means "defer".

#### Receipts

One JSON file per action, mode 0600:

- the action, the item id and the linked receipts (a replacement or an
  update-through-the-Viewer shares a group id);
- the **bound environment** (the npm prefix; or `BUN_INSTALL`,
  `BUN_INSTALL_GLOBAL_DIR`, `BUN_INSTALL_BIN`) and the owner command's argv;
- the **custody set**: the lock names taken;
- the **data boundary evidence**: the canonical roots compared, and the
  package-root listing, by kind and count (not content);
- the **pre-state manifest**: the root's `realpath`, inode, version and the
  integrity npm or Bun recorded, whether the root exists, and for every bin the
  manifest declares, whether the link exists and where it points. The manifest
  also records every alias of any package of the same folder that currently
  points at another package, so a removal can prove it left them alone;
- the **complete postcondition** the action must reach: for an add or update,
  the version, the integrity, the required files and every declared bin
  resolving into the root; for a removal, the root absent, no declared bin
  resolving into it, and every alias that pointed at another package unchanged;
- for files: the original bytes and mode;
- the requested outcome (§5.4) and, for a service, the expected unit bytes;
- the owner command's child, written right after the spawn: PID and start
  identity. They are diagnostics. **The inherited lock is the child's
  identity,** so a parent killed before this write loses nothing; a `spawning`
  marker is durable before the spawn;
- the undo command and its availability;
- `state`: `intent`, `running`, `done`, `partial`, `failed`, `pending` or
  `superseded`, with timestamps.

**Order per action.**

1. Take the custody set and run the descriptor self-test.
2. Run the data-boundary checks.
3. Run the inventory again and compare the item with the plan. If it changed,
   refuse that item.
4. Write the receipt with `intent`, then a `spawning` marker.
5. Spawn the owner command with the inherited locks, record the child, set
   `running`.
6. Wait for the child; verify the **complete postcondition**, not only the
   exit status.
7. Mark `done`, or `failed` with the observed state, and release custody.

**Rerun.** The command **takes the whole custody set first and reads open
receipts only after it holds it.** That order replaces any reading of a recorded
PID:

1. **Custody is not available.** Another command, or an owner command that
   survived its parent (it still holds the inherited descriptors), is still
   working. The command reports `running` with the holder's identity when it was
   recorded, starts no second owner command, changes no alias, and classifies
   nothing. A launcher of the root stays refused throughout, because that same
   description holds the root lock exclusively. The wait is bounded by the owner
   command's own bound.
2. **Custody is available.** No process holds the inherited descriptors, so no
   owner command of this set is alive, and the item can be classified without
   racing a writer. It is compared with the manifest and the postcondition:
   - the postcondition holds in full: the receipt is marked `done`, after
     verification;
   - every manifest field is unchanged: nothing happened (this includes a
     `spawning` marker with no recorded child); the command offers to resume
     under a new receipt linked to this one;
   - **neither** (a half-applied change: the first bin was changed while the
     root and version still look unchanged, or an add created the root before
     all bins existed): `partial`. The command resumes only while the owner,
     prefix, `realpath` and package name still equal the receipt's, by running
     the same owner command again under the same custody, and then requires the
     full postcondition. Otherwise it records `pending` (ambiguous ownership),
     does nothing further and prints what it saw;
   - ownership or identity moved to something the receipt cannot explain (a
     different owner, prefix or version): `superseded`; nothing is done and a
     removal is never repeated against a different target.
3. **Resuming a `partial` change** rests on the owner commands converging when
   repeated. I did not probe half-linked states, so A12 proves it per owner
   with half-linked fixtures; until it does, resuming a `partial` change asks
   for confirmation and refuses when the repeat does not reach the
   postcondition.

- **Interrupted clean install.** The rules of §5.4 ("What a rerun does with an
  existing install"), checkpoint by checkpoint, after the rules above. A root
  with every bin is `done`; a root without them is `partial`, and `bun add -g`
  runs again under the same bound environment.
- **Interrupted service retarget.** §5.5.
- **Interrupted update through the Viewer.** The deployment's own receipt and
  ledger cover it. The command used an idempotency key derived from the
  receipt, so a rerun reattaches to the same deployment (`service.ts:2092-2097`).
- **`--undo <receipt>`.** It runs only for a `done` receipt whose target path is
  still free, or still holds what the action left, under the same custody and
  after the same data-boundary checks. A replacement's undo follows §5.5, and a
  Bun removal's undo follows the alias guard of its row there.
- **Concurrency.** Concurrent commands serialize on the custody set, including
  commands for different roots that share a package folder or an alias. The
  command never writes the release pointer, the release cache or launcher
  records, so it cannot race the Update dialog.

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

**The supported target.** A package install deploys only the registry's
current `latest`. `deployRevision` resolves `registryRevision()` for a
package install and refuses any other SHA with "The requested revision has no
published package" (`src/lib/selfUpdate/service.ts:2157-2158`). The command
therefore resolves `latest` itself with the same query
(`src/lib/selfUpdate/package.ts:36-44`) and proceeds only when **all** of these
hold:

- the invoking copy's `gitHead` equals `latest`'s SHA, so it is the target;
- that SHA differs from what the kept root serves, and its version is newer
  (the invoking copy never downgrades);
- the registry answered; a missing `gitHead` means no target.

An invoking copy that is not `latest` (an old `bunx` cache, a pinned
`npx …@x.y.z`) is refused locally with "run `…@latest install`"; the command
sends nothing. When `latest` moves between that check and the admission, the
server answers `deploy_revision_refused` (HTTP 422,
`src/app/api/runtime/deployments/route.ts`). The command then resolves `latest`
once more. If the invoking copy is still not `latest` it stops and prints the
new target; it never loops and never submits a revision it did not check.

**The local preflight, before any request.** From the launcher record and the
agent registry, never from the server's answer:

1. the record is alive and `launcher.relaunch` is `1`. The server also admits
   some recovery paths for a launcher without `relaunch`: the
   `restart-service` and unit-run `update-first` actions
   (`service.ts:2101-2102`), and those restart the service. The command never
   submits to reach them. It prints the dialog's action and stops;
2. no deployment is active (the deployments status read), and the kept root's
   port is not held by a listener that no record claims and that is not
   positively identified as this install (X9: an unclassified listener
   defers);
3. the **live-work fence** below.

**The live-work fence.** The plan counts live agents with the reader `stop
--all` uses and prints the number. The count is advice for the person, and the
command is not the enforcement point: an agent can start after the count, while
the deployment resolves checks and prepares the package, and the restart
happens later in the Viewer (`src/lib/selfUpdate/service.ts:1789-1812` captures
the work at dispatch and takes no consent from the caller). The Viewer's own apply
path captures the work that a restart interrupts and recovers it, and it records
work it could not recover as `owed` or `given_up`, which it summarizes as
`needs_decision` (`src/lib/selfUpdate/protectedWorkInventory.ts:63-75`). A
settled deployment is therefore never proof that live work survived. The
command decides what to send, and **the Viewer enforces it at dispatch**:

| Situation | The command sends | At dispatch the Viewer |
| --- | --- | --- |
| zero live agents counted, no explicit acceptance | `liveWork: "refuse"` | re-reads protected work and keeps the admission fence through launcher shutdown; any live work or unreadable inventory refuses before shutdown |
| live agents, TTY, affirmative consent | `liveWork: "accept"` | proceeds only after the shutdown-boundary check and records protected work |
| live agents, no TTY, no `--accept-live-work` | nothing: the command defers | — |
| any initial count, `--accept-live-work` | `liveWork: "accept"` | explicit consent also covers work admitted after publication; the shutdown-boundary inventory captures it. `--yes` alone never selects this |
| count unreadable | nothing: the command defers | — |

Guarded package updates use a distinct admission route and method that old
Viewers cannot execute; the existing deployments POST is never used for guard
fields because its route drops unknown fields. The new route requires both
guard fields. `scripts/rebuild.sh` and `deploy_exact_sha` continue using the
existing route with its existing semantics:

- `liveWork`: `"refuse"` or `"accept"`, stored with the admitted deployment and
  its apply intent;
- `expect`, the install binding below.

Admission closes autonomous and operator spawn paths before the final
protected-work inventory and keeps that fence until shutdown completes or
refusal settles. With `liveWork: "refuse"`, any work found at the final check or
an unreadable inventory produces `deploy_live_work`, outcome `not-executed`, no
shutdown and no restart. A late operator spawn after request publication is
denied until the fence is released. With `liveWork: "accept"`, late work is
included in protected-work capture before shutdown. The fence is not released
at publication time.

**Binding to the selected install.** A port and a revision do not name an
installation: after the command inspected install A, A can stop and install B
with the same state and control key can claim the port, and B would admit the
revision and, for a launcher without `relaunch`, take the server's legacy
service-restart path (`service.ts:2098-2102`). The request therefore carries
`expect: { installRoot, launcherPid, launcherStartIdentity }`, taken from the
launcher record that the command verified (§5.6) and the root it selected.
Admission, coalescing and replay bind the canonical install identity, target
SHA and complete policy (`liveWork` and expected launcher identity). A
same-target deployment joins or replays only when all fields match; incompatible
work returns busy/conflict before receipt or effect. The Viewer validates the
identity at admission and dispatch:

1. **At admission,** in `deployRevision`, before the action lookup that can
   reach the service-restart path: the serving record's `installRoot`, launcher
   PID and start identity must equal `expect`. A mismatch is answered
   `deploy_install_mismatch` (HTTP 409), outcome `not-executed`, with nothing
   reserved and no service action. The check repeats at the existing late
   comparison, "The launcher changed during deployment admission"
   (`service.ts:2175-2177`).
2. **At dispatch,** by the existing equality of the record's launcher PID and
   start identity against the identity the admitted apply carries
   (`service.ts:1799-1806`). The apply now carries the expected identity taken
   from `expect`, so an install that replaced A after admission cannot be
   restarted by A's request.

The guarded route accepts `expect` and `liveWork` only on a `controller`
request, the same identity `scripts/rebuild-http.ts` uses; every field is
required and validated before admission. A read-only capability probe names
this route. An unsupported old Viewer, including after a port swap, receives no
POST on either route and reports upgrade required. The safe first upgrade is
offline: stop the identified old service and every package holder, prove owner
and data boundary, update through the package owner with a reversible receipt,
then start and verify the new Viewer. If proof fails, stop with diagnostics and
no removal command.

**What settles it.** After the request the command polls the deployment. It
decides between two outcomes and holds each to its own assertions.

*Succeeded.* All of these before it prints success:

- the deployment's terminal phase is `succeeded`;
- the launcher's PID and start identity equal the ones recorded before
  (relaunch keeps them);
- the record's launcher revision equals the full target SHA, and the web and
  runtime-host revisions equal its first 7 characters, the comparison the
  health check itself makes (`service.ts:2190-2194`);
- the deployment's protected-work verdict is `recovered` with `owed` and
  `given_up` both zero. A `needs_decision` verdict makes the command exit
  non-zero and print the listed items, whatever the phase says;
- every live agent recorded before still appears as live in the registry, with
  its recorded host identity or a verdict row `recovered`.

*Rolled back.* The terminal phase `rolled-back` (`deployments.ts:61`) is not
success, and the command exits non-zero. Its own assertions are:

- the launcher's PID and start identity are still the recorded ones;
- the launcher, web and runtime-host revisions equal the **previous**
  release's, not the target's;
- release pointer state exactly matches its captured prior state: absence stays
  absent, and a present pointer has the exact previous bytes and target
  identity. Compare launcher, web, host and component identities with the prior
  release, including a first update and rollback to a cached release;
- the protected-work verdict has `owed` and `given_up` zero, and every agent
  recorded before either keeps its recorded host identity or, when its host was
  replaced, appears in a `recovered` verdict row for the same conversation.

*Any other terminal phase* (`failed`) exits non-zero with the deployment's
reason and the same protected-work reading.

**The paths.**

| Kept root | Path | Verification |
| --- | --- | --- |
| serves, launcher has `relaunch`, preflight passes and the capability probe confirms the guarded route | guarded admission route with mandatory `{ revision: <latest SHA>, idempotencyKey, liveWork, expect }`. Headers are the `controller` service tag minted by `internalServiceTagFor` (`bin/internalService.mjs:22-25`) and the access key from `viewerBootGateKey` when the gate is on. The command polls its receipt; busy waits within budget and retries preserve identical policy. Mismatch, policy conflict and `deploy_live_work` end with their reason. An old Viewer or port swap receives no POST and causes zero admission/restart. | the settlement list above; `delegatus --version` prints the serving release `<V>` |
| serves, launcher without `relaunch` | nothing is submitted; the command prints the dialog's action for the user to take in the Viewer | — |
| stopped, root at or above the custody release, prefix and layout proven and writable, custody set held, data boundary passed (§5.7) | `npm install -g --prefix P delegatus-cli@<V>`, or `bun add -g delegatus-cli@<V>` with the bound `BUN_INSTALL`, `BUN_INSTALL_GLOBAL_DIR` and `BUN_INSTALL_BIN` (§5.2), with a receipt | the receipt's complete postcondition: the root's `package.json` equals `<V>`, and every declared bin resolves into the root. A start afterwards verifies by §5.6, where the stale release pointer such an update leaves behind is ignored by the launcher and is not a failure |
| stopped, root below the custody release | deferred: no launcher of it can take the root lock. Follow the owner-assisted sequence in §§5.7 and 6.3; diagnostics only until every holder and the data boundary are proved | the next `install --check` |
| stopped, prefix not writable, layout unproven or the data boundary fails | diagnostics only; a data-boundary refusal prints no owner/removal command | the next `install --check` after the owner resolves the condition safely |
| held but not serving (an agent's stdio MCP server, a leftover process), or custody unavailable | deferred, with the holders or the busy lock listed | — |

The owner command runs only under custody (§5.7), and inherits it. Otherwise npm
would replace files under a running process: a bootstrap still imports modules
lazily (`bin/cli.mjs:1859`), and a standalone server loads chunks on demand. The
release cache exists so that a running process never sees its files replaced.

The invoking copy never downgrades the kept root. When the kept root is newer,
the step is skipped.

### 6.3 Final review safety contract

This section resolves the compatibility and recovery constraints for the
mechanisms above and takes precedence over any earlier wording in §§5.2, 5.5,
5.7 and 6.2 that differs.

**Guarded admission and policy identity.** Guarded package updates use a
dedicated admission route and method, absent from older Viewers. The existing
deployments POST is never used for `expect` or live-work policy because it
silently drops unknown fields. The new route requires and validates all guard
fields before admission. A read-only capability probe identifies the route;
an unsupported old Viewer, including one reached after a port swap, causes zero
admissions and zero restarts. The safe first-upgrade path is offline: stop the
identified old service and all holders, prove package ownership and the data
boundary, update through the actual package owner with a reversible receipt,
then start and verify the new Viewer. If ownership or data boundaries cannot be
proved, report diagnostics and stop without an owner or removal command.

The deployment's durable admission identity, coalescing key and replay record
include the canonical install root, target SHA, launcher PID and start identity,
and a canonical digest of the complete policy (`liveWork` and expected install
identity). An active or terminal deployment is joined/replayed only when every
field matches. The same SHA with another install or policy returns busy or
conflict before producing a receipt or effect. Admission closes both
autonomous and operator spawn paths and retains that fence through the
launcher’s actual shutdown. The final protected-work read occurs under the
fence. Without explicit `--accept-live-work` or affirmative TTY consent,
`liveWork` is refuse regardless of the initial count; a late operator spawn is
blocked through refusal settlement. Explicit acceptance also covers work
admitted after publication: the late inventory captures it before shutdown.
The fence releases only after refusal settlement or completed shutdown.

**Recursive package ownership and safe guidance.** Before any owner operation,
walk the complete package tree without following links. Prove every entry,
type, content and link against installed package metadata and the owner’s
dependency inventory. A top-level `bin` or `dist` allowlist is insufficient;
an unexpected nested entry such as `<package>/dist/local-state`, an unreadable
subtree or unavailable recursive manifest proof refuses the operation. A data
boundary refusal emits diagnostics naming the overlap kind only and no owner,
uninstall, replacement, undo or removal command, including in “stop the
service” guidance. A18 seeds a dormant state sentinel beneath an otherwise
allowed directory and checks refusal before the owner starts, exact bytes and
mtime, and the printed guidance.

**Custody and owner-command recovery.** Every package executable entry point,
including `bin/cli.mjs`, `bin/mcp-server.mjs`, legacy bins and package-loading
wrappers, acquires the shared root lock before loading package code and retains
it across lazy imports, child launches, launcher handoff and re-exec. If any
entry point cannot honor the lock, the package stays immutable during updates.
The descriptor self-test runs after the original owner closes its descriptor:
the child must keep a fresh lock attempt out while alive, then release it when
the child exits. Dropped-descriptor controls must allow acquisition while the
child remains alive. For a missing package root, recovery first reads only a
receipt index to discover candidate lock names; it then acquires the complete
set and re-reads/revalidates the receipt and filesystem. Incomplete or changed
sets defer without effects. This supports plain reruns after total removal and
interrupted replacement.

The pre-custody `agent-log-viewer@1.2.2` predecessor cannot be upgraded in
place. Its supported path is explicit owner assistance under a private backup
and receipt: inventory service, CLI, MCP and state references; stop the
service and every package holder; prove no remaining process can import the
tree; verify the data boundary; replace through the actual npm prefix; start
and verify the new package and preserved roots. If any proof is missing, defer
with diagnostics and no unsafe command. This is the one supported X2 path for
that historical shape; it does not imply that its launcher can take custody.

**Service and rollback ordering.** Service installation uses a create-or-resume
writer bound atomically to the receipt’s expected absent file or exact prior
bytes and to the receipt’s recorded environment. The writer checks both
immediately before replacement; supersession returns without changing the
unit or calling the manager. Automatic macOS retarget requires confirmed job
absence; a loaded-but-stopped job blocks retarget and retirement. Retarget undo
first requires restoration and verification of the previous package root, then
rechecks the original inactive-manager predicate before restoring unit bytes.
The grouped undo order is previous-root restoration before unit restoration.
Rollback compares pointer presence and exact contents with the captured prior
state (including an absent pointer), plus launcher, web, host and component
identities. This covers first update rollback and rollback to a cached release.

**Windows npm wrappers.** Inventory resolves npm-generated `delegatus.cmd`
and `delegatus.ps1` wrappers using the declared package bin target and the
actual npm prefix, including custom prefixes, and verifies the target is inside
the package. Unrecognized wrappers and arbitrary scripts are reported as
unknown and are never treated as package-owned or automatically removed.

### 6.4 Prerequisites the command reports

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
| The package note points at the checked workflow and never prints a package-manager command. The card renders inside the Viewer of the very package it would change, so a literal `npm install -g` or `bun add -g` there would replace the files of the serving copy, the effect §6.2 forbids in the CLI. The note says: "Run `delegatus install --check` in a terminal. It names the package manager that owns this install and when an update is safe." The owner command appears only in the output of `delegatus install`, after its custody checks (§5.7), with the quiet-stop prerequisite stated. The note shows only in the `package-manual` card (no revision); the one-click card drops it. The text goes into both locale files. | `src/lib/i18n/en.ts:7599`, `uk.ts:7508`, `src/components/selfUpdate/SelfUpdateView.tsx:371,385` | closes M2 |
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
- The per-account folder of §5.7 is injected under `TMPDIR`; no check reads or
  writes the real account home.
- Every check has a negative control that must fail.

**Tier 1 — unit** (`bin/install-inventory.test.ts`, fixture trees only, no
processes unless a check says so)

- **A1 Classification.** One row per kind in §5.2, including:
  - npm global (POSIX and Windows layouts);
  - Bun global, with the package folder and bin folder resolved from each of
    `BUN_INSTALL` alone, `XDG_CACHE_HOME` alone, `BUN_INSTALL_GLOBAL_DIR` and
    `BUN_INSTALL_BIN` set apart from `BUN_INSTALL`, and `~/.bun`;
  - both private runtimes and the former Mac launcher runtime;
  - bunx and npx temp copies, a release cache and a checkout;
  - `agent-log-viewer`, a shim and a dangling link.

  Controls: a folder named `delegatus-cli` without the right `package.json` is
  not an install; a Bun root whose bin link resolves outside its package
  folder is `unproven` and offers no action.
- **A2 `PATH` resolution.** The first match wins; shadowed matches are listed;
  symlink chains resolve.
- **A3 Selection.** The §5.3 table with and without a serving record and a
  desktop app. Control: swapping the serving record changes the proposal.
- **A4 Holders.** The mirrored rules agree with `retentionProcessScan` on a
  shared truth table. Cases:
  - a plausible unreadable holder (a process whose command line names the root,
    or whose lineage reaches a Delegatus process) counts as a holder and
    prevents the change;
  - an **unrelated** unreadable process (process 1 as an unprivileged account,
    another user's session) is ruled out by lineage and cgroup evidence and
    **permits** the change, so an ordinary clean host does not defer;
  - a process that exits during the scan counts as a holder;
  - a broken ancestor chain keeps the process uncertain.
  Controls: each ruled-out case flips to a holder when its evidence is removed
  from the fixture.
- **A5 Doctor row.** Every reason renders in both languages. JSON contains no
  path. Control: a fixture path string planted in a root name does not
  appear.
- **A16 Service and registration projections.**
  - A unit file and a loaded view that disagree, a unit that cannot be parsed
    and a manager that cannot be read are each `ambiguous`.
  - A dormant managed account (a directory under `accounts/` with a stdio
    `viewer` registration naming the redundant root, a credential file and an
    environment table holding sentinel values) blocks the retirement of that
    root. The projection holds only `command` and `args`. The configuration
    bytes and the credential bytes and mtimes are identical before and after
    the whole run, and no sentinel appears in the output or the receipt.
  - Controls: a registration naming the kept root does not block; an
    unreadable account configuration blocks.
- **A17 Package note.** The function that chooses the note's command returns
  the `delegatus install --check` form whenever the package serves, and an
  owner command only for a stopped, unheld root. Control: the current
  implementation, which prints a bare `bunx` command next to a serving
  package, fails the same assertion.

**Tier 2 — real package managers and real processes on fixture tarballs**
(`bin/install-command.integration.test.ts`)

- **A6 Clean, three modes and every checkpoint.**
  - Setup: three empty homes, one per mode: `install --no-start`, `install` in
    the foreground mode and `install --service` with stubs.
  - Expected: exactly one root at the bound package folder; every declared bin
    resolves into it; the stub service file names it; the readiness result
    of §5.6 passes in the foreground and service modes, and `--no-start` reports
    "installed, not started".
  - **Foreground with a hostile `PATH`.** The durable bin folder is absent from
    `PATH`, and an `npx`-style temporary bin folder comes first. The command
    starts the child by absolute path and the readiness check passes, tied to the
    spawned child and the generation it recorded. The shell-resolution report is
    printed separately and says the temporary copy comes first. Control: a
    record left by an earlier launcher of the same root (a different launcher
    identity) fails the check.
  - **Revision comparison.** The journal's full SHA is compared by prefix with
    the record's seven characters. Control: a journal whose `pid` is not the
    record's web PID fails.
  - **Existing installs.** A rerun on the finished install prints "Nothing to
    change", and the bin folder, the receipts and the unit file keep their bytes
    and mtimes. A rerun of a plain `install` on the `--no-start` result starts
    nothing and reports "installed, not started". A rerun on an existing
    stopped unit starts nothing.
  - **Service checkpoints.** The command is killed at each of: after the add
    and before the service receipt; after the service receipt and before
    `service install`; after the unit file was written and before `enable`;
    after `enable` and before `start`; after `start` and before readiness. The
    rerun finishes exactly the new unit's first start from the receipt's
    recorded bytes, with the manager stub recording that no other unit was
    touched. Controls: a unit file edited after the interruption makes the
    receipt `superseded` and starts nothing; a unit naming another root does the
    same.
  - Controls: with `XDG_CACHE_HOME` set and no explicit `BUN_INSTALL`, a plain
    `bun add -g` lands elsewhere (§2.3), and the command's bound add does not.
    A foreign port-0 listener that answers `HEAD` with 403 on the launcher's
    port makes the launcher refuse as port-busy, and the check fails, though
    the doctor probe alone would say `auth-required`. An occupied port fails
    the same way.
- **A7 npm-managed.**
  - Setup: an npm global root at a scratch prefix and a package pointer to a
    newer fixture release.
  - Expected: `--version` prints the release version. Control: the current
    code prints the bootstrap version (§2.5).
  - **Stopped upgrade after a cached release.** The pointer's `baseVersion` is
    the old root version, then the stopped owner update installs a newer root,
    and the next start runs. The launcher ignores the stale pointer
    (`bin/cli.mjs:1683-1686`) and serves the new root; the §5.6 check passes
    and reports the pointer as ignored. Control: a launcher whose web revision
    equals the ignored pointer's release while the root's own revision differs
    fails.
- **A8 Owner update and custody.**
  - Setup: a stopped npm root at or above the fixture custody release and below
    the invoking version.
  - Expected: the owner command runs with `--prefix P`; the root's version
    equals the invoking version; the receipt's complete postcondition holds.
  - Interleavings, each with a fault hook that pauses the command at a named
    point and asserts that **no file of the package changes while any process
    holds the root**:
    - a launcher of the custody release starts after the last holder scan and
      before the owner command: it refuses to start on the root lock, and the
      package bytes are identical until the command finishes;
    - two commands for the same package root with different `LLV_STATE_DIR`
      values: the second one defers on the custody set;
    - two commands for **different** roots in one Bun global project (shared
      `G`), and two for different roots whose bin folder is the same: the
      second one defers on the shared folder lock while the first is between
      steps, and no alias changes under the first;
    - a plausible unreadable holder: the command defers;
    - the descriptor self-test failing (a runtime that cannot pass the lock):
      every in-place change defers and nothing is written.
  - **Legacy root.** A fixture root below the custody release, including the
    actual pre-custody `agent-log-viewer@1.2.2` package shape. A fixture legacy
    launcher takes only the startup lock. The command is paused after its scan
    and the legacy launcher is started in a state directory the command cannot
    name; the command is then released. The command has already deferred, so the
    root's bytes are identical throughout the overlap, and diagnostics show the
    owner-assisted backup/stop/proof sequence without an unsafe command. Control:
    the same fixture with the root at the custody release
    cannot start the launcher while the command holds the lock.
  - Control: a test-started process with its `cwd` inside the root makes the
    command refuse and list it.
- **A9 X1, X3 and the Bun layout.**
  - Setup: npm and Bun roots.
  - Expected: the proposal is the `PATH`-first root. `--retire <other>` removes
    the other through its owner and writes a receipt. `--undo` reinstalls the
    recorded version. A rerun is idempotent.
  - Override fixture: `BUN_INSTALL`, `BUN_INSTALL_GLOBAL_DIR` and
    `BUN_INSTALL_BIN` name three different folders, and a second Bun root with
    its own bins exists beside them. The command's receipt names the bound
    environment, and the second root's files keep their bytes and mtimes.
    Control: a layout derived from `BUN_INSTALL` alone resolves the wrong bin
    folder and the check fails.
  - **X3, shadowed package.** One global project holds `fx-old` and `fx-new`;
    every alias `fx-old` declares already points at `fx-new`. The inventory
    proves `fx-old`'s ownership from the project's manifest and lock, though no
    bin link points into it. `--retire` removes it, and every alias keeps its
    target into `fx-new` (the receipt's alias comparison). `--undo` is refused
    because the reinstall would take the aliases back, and the guarded manual
    path is printed. Controls: a manifest and lock that disagree make the root
    `unproven` and offer no action; an alias resolving to neither package
    makes it `unproven`.
- **A10 X2 replacement.**
  - Setup: an `agent-log-viewer` fixture installed with npm.
  - Expected: `npm install -g` of the new fixture fails with EEXIST (control);
    the replacement retires the old package and adds the new one.
  - Interruption between `retire` and `add`: a rerun offers to continue the add
    or to undo the retire, and `--undo` reinstalls the old package.
  - Undo after `add`: automatic undo is refused, the guarded manual path is
    printed, and following it by hand restores the old package. Control: the
    refused automatic reinstall would fail with `EEXIST` while the new package
    owns the aliases.
- **A11 X6 and X7.**
  - Setup: two stopped package roots A and B, a stub unit naming A, pinned to
    state A with account and state sentinels; the caller's environment selects
    state B with its own sentinels. The stub manager records every call and
    answers with the realistic output of each platform, for example on Linux
    `LoadState=loaded`, `ActiveState=inactive`, `SubState=dead`, `MainPID=0`,
    `NeedDaemonReload=no`, `UnitFileState=enabled`, and on macOS the "could not
    find service" answer of a job that is not loaded.
  - **Selection.** With no flag the plan keeps A (the unit's root) and changes
    nothing; `--retire A` is refused because the unit names it, with the
    `--keep B` form printed. With `--keep B --retire A` the unit is retargeted
    from A to B and A is then retired, in that order, as two receipts under one
    group.
  - Expected for an owned inactive unit: the file differs from the original
    only in the root path of the start command; every environment line, the Bun
    path, the port and the drop-ins are byte-identical; the next start,
    resolved with the unit's own environment, reads state A, and B's sentinels
    are untouched; `--undo` restores the original bytes. The only manager calls
    are read-only queries and `daemon-reload`. The unit stays stopped and
    enabled.
  - Manager states: loaded and running with a live agent (no file change, and
    **zero** mutating manager calls); a disabled unit (stays disabled); a drop-in
    that overrides `ExecStart` or the state alias (the effective view differs
    from the file, deferred); a file and loaded view that disagree (deferred);
    a loaded running macOS job (deferred); a failed `daemon-reload` (receipt
    `failed`, state reported); interruption after the file write and before the
    reload (`partial`, then completes or restores).
  - X7 as A16, end to end through `--retire`.
- **A12 Recovery.**
  - A fault hook (`LLV_INSTALL_FAULT`, honoured only with `NODE_ENV=test`)
    stops the command at: after-intent, after-spawn **before the child's
    identity is persisted**, after-spawn after it, mid-owner-command, and
    after-effect. The owner command is a fixture package manager that links its
    first bin and then waits, so each case is real.
  - **Lost parent, surviving child, identity not persisted:** kill the command
    with SIGKILL after the spawn and before the receipt records the child. The
    child keeps the inherited locks. While it runs, a rerun fails to take
    custody, reports `running`, starts no second owner command and classifies
    nothing; **a launcher of the custody release and another install command
    for the same package folder, bin folder or root are all refused**; the
    package is not read as "unchanged". After the child ends, the rerun takes
    custody and classifies from the manifest and the postcondition. Control: with
    the descriptors not passed, the same kill leaves the package unfenced and
    this check fails.
  - **Lost parent, identity persisted:** the same, with the child recorded.
  - **Half-linked removal:** the first bin is changed while the root and version
    still look unchanged: the receipt is `partial`, not `done` and not
    `superseded`; resuming reaches the postcondition or ends `pending`.
  - **Half-linked add:** the root exists and one bin is missing: not `done`;
    the resume completes it.
  - **Ownership changed:** the owner, prefix or version changed by someone
    else: `superseded`, nothing done.
  - **Failed manager step:** A11's failed reload.
  - A second concurrent command waits for or refuses the lock.
  - A removal never runs twice.
  - **Descriptor passing under the pinned Bun.** The self-test of §5.7 runs
    under the Bun of the `Dockerfile` pin and under the oldest Bun `engines.bun`
    allows, and passes under both, or in-place changes defer there.

- **A18 Data boundary.** Fixture npm and Bun packages, each run for an update, a
  retirement, a replacement and an undo.
  - **Contained state.** `LLV_STATE_DIR` is `<package>/state` (and, for Bun,
    `<G>/node_modules/<name>/state`), seeded with sentinel files and a fixture
    account directory. Each action is refused before the owner command starts,
    the plan names only the kind of overlap, and every sentinel keeps its bytes
    and mtime. The same holds when a unit pins the contained state or a launcher
    record names it.
  - **Symlinked state.** A state directory outside the root reached through a
    symlink placed inside it, and a package root that is itself a symlink to
    elsewhere: the action is refused as content not proven package-owned, and
    the sentinels survive.
  - **Containing roots.** A data root that contains the package (for example
    `LLV_STATE_DIR` set to the folder that holds `G`) is refused.
  - **Foreign entry.** A `notes.txt` placed inside the root is refused for a
    removal and a replacement; a file the manifest declares is accepted.
  - Control: the same fixtures with state outside every write set run to the
    postcondition, so the refusals are not a blanket failure; and a fixture
    owner command that would delete the contained state fails the check if the
    boundary were disabled.
- **A19 Port ownership.** Bound port-0 fixtures, each with no launcher record:
  - an unrelated listener answering `HEAD` with 403: the port is
    `unclassified`, the plan offers no Docker claim, and §6.2's preflight
    defers;
  - a marked Delegatus answering 204 with no record: still `unclassified`, with
    no installation owner named;
  - a listener whose process cgroup path names a fixture container id, with a
    stub `docker inspect` returning the compose project `agent-log-viewer` and
    service `viewer`: classified Docker, reported and never touched;
  - the same cgroup with a stub answering another project, an unreadable owner
    PID and an absent Docker CLI: each `unclassified`.

**A20 Final review regressions.** These cases are part of the named A-series
checks above and run in the same isolated fixtures; A20 groups the added
interleavings so none can be omitted from implementation or release evidence.

- **Admission compatibility and identity (A13).** Against an unchanged old
  Viewer, probe and submit with the normal port and then swap the port to a
  second unchanged old Viewer after the probe: both runs make zero admissions,
  reservations, shutdowns and restarts. For the new guarded route, pause a
  same-target ordinary deployment immediately before guarded admission; the
  guarded request returns busy/conflict unless install and complete policy
  match, and receives no ungated receipt. Replay the same idempotency key and
  SHA after changing only install identity, `liveWork`, or expected launcher
  identity; each is refused without replay or effect. Exercise the offline
  first-upgrade sequence and its ownership/data-boundary refusal.
- **Shutdown admission fence and consent (A13).** Publish the guarded request,
  then inject an operator spawn before the launcher shutdown boundary. Without
  explicit acceptance, that spawn is refused and the update has no restart; the
  fence remains until refusal settles. Repeat with explicit acceptance and
  prove the late work is inventoried and protected before shutdown. Repeat with
  initial live-work count zero and `--accept-live-work`; acceptance is honored.
  A zero count without the flag still refuses late work.
- **Recursive data proof and refusal text (A18).** Place a dormant sentinel at
  `<package>/dist/local-state`, unset the current shell's state override, and
  run update, retirement, replacement and undo. Every operation refuses before
  spawning the owner, reports only the overlap kind, prints no actionable
  owner/removal command, and preserves sentinel bytes and mtime. A matching
  control with a recursively proven package tree proceeds.
- **All-entry custody (A8).** Pause after the final holder scan, then
  synchronously start `delegatus` and `delegatus-mcp` from the same package.
  Both must acquire custody before loading package code; the writer waits or
  defers, and no package file changes until both finish. Repeat at launcher
  handoff and re-exec. A build lacking custody on any entry point must keep the
  package immutable.
- **Descriptor inheritance (A12).** Under each pinned/supported Bun runtime,
  the original owner closes its descriptors while the child remains alive;
  fresh acquisition stays blocked until the child is released, then succeeds.
  Controls intentionally drop and close the passed descriptor and prove fresh
  acquisition succeeds before child exit; the self-test rejects both controls.
- **Real legacy predecessor (A9/A10).** Use the actual pre-custody
  `agent-log-viewer@1.2.2` package/bin shape and its CLI plus MCP entries. With
  one holder, replacement defers, prints diagnostics without a destructive
  owner command, and changes no package bytes. After every holder and the
  service are stopped and owner/data proof passes, perform the explicit
  backup-and-receipt owner replacement, verify state roots and new readiness,
  and prove undo restores the old package. Include an unproven-state control
  that remains deferred.
- **Service writer supersession (A6).** Between receipt comparison and the
  writer's final check, replace the unit with a different marked unit; separately
  rerun from a shell with a different state environment. Both create-or-resume
  attempts refuse inside the writer, with zero unit-byte, manager-call or
  recorded-environment changes.
- **macOS loaded-stopped and undo ordering (A11).** A loaded but stopped job
  blocks automatic retarget and retirement of A, with zero manager mutations.
  For a completed retarget A→B then retirement of A, attempt retarget undo
  first: it refuses and leaves the unit unchanged while A is absent. Restore A
  and verify it, then undo in dependency order; the unit returns to A and the
  manager remains inactive. Keep Linux inactive-manager controls.
- **Receipt discovery after disappearance (A10/A12).** Remove the target root
  and all bins before interruption, then rerun plainly; receipt-index discovery
  supplies candidate locks, which are acquired before receipt/filesystem
  revalidation. Repeat with interruption between removing A and adding B.
  Both recover without a second removal or misclassification. Change the
  receipt between index read and lock acquisition and require refusal.
- **Pointer-exact rollback (A13).** On a first update with no release pointer,
  induce rollback and require the pointer remain absent and every component
  identity match the captured prior state. Repeat with an existing pointer to a
  cached release and require its exact bytes and identities after rollback.
- **Windows custom-prefix wrappers (A1/A2).** Create real npm-generated
  `delegatus.cmd` and `delegatus.ps1` forms under a nondefault prefix, resolve
  each through the package's declared bin target, and identify the owning
  package. Alter each wrapper to call an arbitrary external script; inventory
  must classify it as unknown and offer no automatic removal.

**Tier 3 — published package, real registry, disposable machine.** It runs as a
job beside `macos-newcomer.yml` or on a disposable server. The operator's
machine is excluded.

- **A13 npm-managed update end to end, with live work.**
  - Setup: `npm install -g --prefix ~/.npm-global delegatus-cli@<previous>`;
    start it as a service; start a fixture agent that a message can steer; record
    the launcher's PID and identity, the agent host's identity and the
    conversation id; then `npx delegatus-cli@latest install --yes
    --accept-live-work` for the unattended positive control. A control with zero
    agents must **fail** the "work preserved" assertion, because it proves
    nothing about it.
  - Expected: the deployment settles in the succeeded phase; the launcher's
    PID and identity are the recorded ones; the launcher revision is the full
    `latest` SHA and the web and host revisions its first 7 characters; the
    protected-work verdict is `recovered`, with `owed` and `given_up` zero;
    the recorded agent host is alive with its identity, or the verdict lists
    it as recovered, and the same conversation id still answers a steering
    message. `delegatus --version` says `latest`. `npm ls -g` still says
    `<previous>`, as decision 4 intends.
  - **Rollback, with its own expectations.** An induced failing candidate ends
    in phase `rolled-back` and the command exits non-zero. The launcher PID and
    identity are the recorded ones; the launcher, web and host revisions equal
    the **previous** release's and not the target's; the release pointer holds
    the previous release; the same agent host identity is alive, or the
    conversation continues in a recovered row, and the same conversation id
    answers a steering message. The successful-update assertions (phase
    `succeeded`, revisions equal to the target) are explicitly not applied. A
    terminal phase alone never satisfies the check.
  - **Consent at dispatch.** A fixture starts an agent **after** the CLI counted
    zero and **before** the dispatch (a hook in the apply between the admission
    and `applyBuilt`'s send). The command had sent `liveWork: "refuse"`, so the
    deployment ends `deploy_live_work` with nothing restarted: launcher, web and
    host identities, and the agent, are unchanged. With `--yes
    --accept-live-work` the same injection proceeds and the verdict records the
    protected work. Control: a request from the existing `rebuild.sh` path
    (no `liveWork`) behaves as it does today.
  - **Port reuse.** Install A is inspected, then stopped, and install B with the
    same state directory and control key claims the port before the POST. The
    request carries A's `expect`; B answers `deploy_install_mismatch`, admits
    nothing, reserves nothing and starts no service action, in particular not
    the legacy restart path, for a B whose launcher has no `relaunch`. Control:
    the same POST without `expect` is admitted by B, which proves the check is
    what refuses.
  - Refusals: a moving `latest` (the registry fixture changes between the
    preflight and the request) ends in one re-resolution and a printed
    target, with no second submission; an invoking copy that is not `latest` is
    refused locally; an old service launcher without `relaunch` receives no
    request, so its service is not restarted; live agents without
    `--accept-live-work` and without a TTY defer and send nothing.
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
   `delegatus install --check [--json]` and the doctor row. The inventory
   includes the observed Bun layout and the manifest-based Bun ownership
   (§5.2), the unit's own pinned roots and effective view, the port classifier
   with its cgroup and container labels, and the managed-account registration
   projections. Tests: A1–A5, A16 and A19.
3. **Clean install.** §5.4 with its service receipt and checkpoints, and the
   launcher readiness result of §5.6, which runs the launcher as a child by
   absolute path in the foreground mode. Tests: A6 and A15.
4. **Updating.** §6.2:
   - the `bin/` deployment client with its local preflight and live-work count;
   - the Viewer side that makes the consent and the install binding real: the
     optional `liveWork` and `expect` fields in
     `src/app/api/runtime/deployments/route.ts`; the install-binding check in
     `deployRevision` and its late comparison; the dispatch refusal in
     `applyBuilt` that ends a `refuse` deployment before the restart is sent;
   - the owner update.

   Tests: A8, A13 and the rollback, consent and port-reuse cases of A13. The
   Viewer-side change touches the self-update service and its route, not
   `src/runtime-host`, the Bun pin or the deploy scripts.
5. **Package custody and mixed repair.** §5.5 and §5.7:
   - the custody set (package folder, bin folder, root locks) with the
     descriptor self-test, the owner command's inherited descriptors and the
     data boundary;
   - the custody release: `bin/cli.mjs` takes the root lock shared for the
     whole life of a launcher (this is what lets a root be changed in place);
     the constant that names the first such release belongs to this change;
   - receipts with `spawning`, the partial and pending states, the replacement
     receipts and undo, the alias comparison for Bun removal and the service
     receipt of the clean install;
   - the offline service retarget, a separate narrow function in
     `bin/login-service.mjs` that never calls `enable`, `start`, `bootout` or
     `bootstrap`, with the platform predicates of §5.5, and the `--keep` plan.

   Tests: A8–A12 and A18.
6. **Measure A14.** If agents survive, add the switch to §5.5 as an offered
   action. If they do not, keep it advisory.
7. **Release coverage.** Add A13 and A15 to the release smoke. Today
   `scripts/npm-package-smoke.mjs:626` installs into a local prefix with
   `npm install --prefix` and never updates, and
   `scripts/newcomer-install.mjs:291` covers only `bun add -g`. Extend those
   two drivers.
8. **Rendered evidence for the package note** and its tests (A17), after
   change 1.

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
- **In-place change of a root whose bootstrap predates the custody release.**
  No scan can fence a launcher that never takes the root lock (§5.7). The
  command prints the owner-assisted backup, stop, proof and replacement sequence
  from §§5.7 and 6.3; it prints no destructive command while ownership or the
  data boundary remains unproven.
- **Moving data out of a package's write set.** The command refuses and names
  the overlap; it never moves state, accounts or transcripts.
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
| State, accounts, credentials and running agents are preserved | decision 6; §1.3; §5.5 never switches a serving install and keeps a service's own state and cache roots; §5.7 custody, inherited by the owner command, and the data boundary; §6.2 consent and install binding enforced by the Viewer at dispatch, and settlement; A8, A11, A13, A16, A18 |
| Removal is explicit and reversible where possible | §5.5 Undo column; the private runtime, Docker and checkouts are never removed |
| Recovery after interruption | §5.4 service checkpoints, §5.7 durable intent, inherited custody, complete postcondition; A6, A12 |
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
