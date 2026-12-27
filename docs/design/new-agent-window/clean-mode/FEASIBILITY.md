# Can Claude and Codex start clean while the Delegatus tools stay?

Yes, both can. Claude needs one more launch flag and a copy of its permission
rules. Codex needs a `CODEX_HOME` of its own. The Delegatus tools came through
in every clean launch below.

Two sources: the launch code at `1756a65c08`, and the installed CLIs, Claude
Code 2.1.358 and `codex app-server` 0.180.0, run on 2026-12-26. Each CLI ran in
a throw-away home with marked instruction files, against a stand-in model on a
loopback port with every other address blocked. No account was used and nothing
was paid for. The marks that arrived in the model's request are the evidence.
Claude's launches with the repository's files were then run a second time, to see
whether the files of parent folders can stay out.

## What puts our memory and rules in today

### Claude

| What | Where it comes from |
|---|---|
| The account's `CLAUDE.md`, `rules/`, skills, commands, agents | the account home, handed over as `CLAUDE_CONFIG_DIR` (`src/lib/runtime/claudeStreamBrokerHost.ts:791`); a second account links skills, commands and agents to the shared home (`src/lib/accounts/claude.ts:20`, `:631`) |
| The account's hooks | the CLI reads them from the account's `settings.json`, and Delegatus copies them into the launch's own `--settings` file (`src/lib/agent/spawnPolicy.ts:475`, `:500`, `:556`) |
| Claude's automatic memory | the CLI, unless the launch says `autoMemoryEnabled: false` (`spawnPolicy.ts:544`, `:551`) |
| Delegatus rules | `--append-system-prompt` (`claudeStreamBrokerHost.ts:1648`) |
| Shared memory with each message | a `UserPromptSubmit` hook (`spawnPolicy.ts:506`, `:557`) |
| The repository's `CLAUDE.md`, `AGENTS.md` it imports, `.claude/rules`, skills, hooks, and `CLAUDE.md` of parent folders | the CLI, from the folder it starts in |

### Codex

| What | Where it comes from |
|---|---|
| The account's `AGENTS.md`, skills, prompts, memories, `config.toml`, command rules | the account home, handed over as `CODEX_HOME` (`src/lib/runtime/codexAppServerHost.ts:588`); a managed account links all six to the main home (`src/lib/accounts/codex.ts:22`, `:669`) |
| The account's own `developer_instructions` | read from its `config.toml` and passed on even to a clean launch (`codexAppServerHost.ts:1773`, `:1830`) |
| Codex's own memory | the `memories` feature (`codexAppServerHost.ts:1650`, `src/lib/codexHeadlessConfig.ts:164`) |
| Delegatus rules | `developerInstructions` of the thread (`codexAppServerHost.ts:1823`, `:1829`) |
| Shared memory with each message | a hook (`codexAppServerHost.ts:1626`) |
| The repository's `AGENTS.md` | the CLI, from the folder it starts in |

### Both

- Which Delegatus rules: the role's own in this project, the role's own
  everywhere, the public ones of the role, the project's, the machine's
  (`src/lib/memory/roleStore.ts:154`). An agent the operator starts without a
  role reads the project's and the machine's
  (`src/lib/memory/operatorMemory.ts:35`).
- A role also puts its instructions around the first message
  (`src/lib/roles/registry.ts:180`).
- The Delegatus tool server introduces itself (`src/lib/mcp/server.ts:5990`).

## What the launch code has already

`cleanMemory` in the launch profile (`src/lib/accounts/migration/contracts.ts:94`)
is set for roles that never read memory (`src/lib/agent/registry.ts:10076`). It
turns off the engine's memory, the Delegatus rules and the shared-memory hook.
It leaves in every instruction file, skill and hook of the account and of the
repository. The start request has no field for it
(`src/lib/agent/spawnCommand.ts:521`).

## What leaves them out: Claude

● reached the model, · did not.

| Source | Today | `cleanMemory` | and `--setting-sources ""` | and `--setting-sources project` | `--safe-mode` |
|---|---|---|---|---|---|
| Account `CLAUDE.md`, `rules/` | ● | ● | · | · | · |
| Account skills, commands, hooks | ● | ● | · | · | · |
| Automatic memory | ● | · | · | · | · |
| Delegatus rules | ● | · | · | · | · |
| Repository `CLAUDE.md`, `AGENTS.md` by import, `.claude/rules`, a subfolder's `CLAUDE.md` | ● | ● | · | ● | · |
| A parent folder's `CLAUDE.md` | ● | ● | · | ●, and · with `claudeMdExcludes` | · |
| Repository skills and hooks | ● | ● | · | ● | · |
| `CLAUDE.local.md` | ● | ● | · | · | · |
| **Delegatus tools and their introduction** | ● | ● | ● | ● | **·** |
| A rule of the person's own by `--append-system-prompt` | | | ● | ● | |

- **Clean** is `cleanMemory` with `--setting-sources ""`. The flag is in use
  already for provider accounts (`claudeStreamBrokerHost.ts:1642`).
- **With the repository's files** it is `--setting-sources project`. That one
  value brings the repository's file, its skills and its hooks together; the CLI
  has no value for the file alone. The switch in the window names all three.
- **Parent folders** come along with `project`, and they lie outside the
  repository. The setting `claudeMdExcludes` in the launch's own `--settings`
  file keeps them out: it lists `CLAUDE.md`, `.claude/CLAUDE.md` and
  `.claude/rules/**` of every folder above the repository. With it the marks of
  the parent folders were gone and every mark of the repository still arrived.
  The home folder is one of those parents, so its `.claude/CLAUDE.md` is on the
  list as well: the CLI skipped it under the real `HOME` and read it under
  another one.
- `--safe-mode` drops the Delegatus tools, so it cannot serve here.

**Permission rules must be copied, or they are lost.** The CLI reads
`permissions` from the same sources the flag switches off, and the launch's
`--settings` file carries none of them when the account has a `settings.json`
(`spawnPolicy.ts:482`). An account rule that denies reading one file:

| Launch | The file |
|---|---|
| account sources, as today | refused |
| `--setting-sources ""` | **read** |
| `--setting-sources ""`, the rule copied into `--settings` | refused |
| `--setting-sources project`, the rule copied into `--settings` | refused |

A clean start collects permissions and tool guards from the account and
the disabled settings files at the repository root and in the launch folder,
including the home folder. A file rule with one leading slash is relative to
the source. Delegatus anchors it there with Claude’s absolute `//` syntax
before writing the launch file. Directory grants stay literal. Claude reads
the launch folder’s project settings itself when project sources are on.
The copied hooks keep `PreToolUse` and `PermissionRequest` and leave out
`SessionStart` and `UserPromptSubmit`.

## What leaves them out: Codex

| Source | Today | `cleanMemory` | and `project_doc_max_bytes=0`, skills off, own developer text | own `CODEX_HOME` | own home, skills off, `project_doc_max_bytes=0` | own home, skills off, repository on |
|---|---|---|---|---|---|---|
| Account `AGENTS.md` | ● | ● | ● | · | · | · |
| Account `developer_instructions` | ● | ● | · | · | · | · |
| Codex memory | ● | · | · | · | · | · |
| Delegatus rules | ● | · | · | · | · | · |
| Repository `AGENTS.md` | ● | ● | · | ● | · | ● |
| Names of skills | ● | ● | · | some | · | · |
| **Delegatus tools and their introduction** | ● | ● | ● | ● | ● | ● |
| A rule of the person's own | | | ● | | ● | ● |

- **Clean** is an own `CODEX_HOME`, `skills.include_instructions=false` and
  `project_doc_max_bytes=0`. The account's `AGENTS.md` has no other way out.
- **With the repository's files** `project_doc_max_bytes` keeps its default.
- Codex reads `AGENTS.md` up to the repository's root. It never read
  `CLAUDE.md`, and Claude reads `AGENTS.md` only where `CLAUDE.md` imports it.
  The window therefore names the load of the chosen engine: `AGENTS.md` for
  Codex; `CLAUDE.md`, skills and hooks for Claude.

What the clean home has to hold:

- **Sign-in.** A link to the account's `auth.json` worked: a sign-in written
  through it landed in the account's file and the link survived, with
  `cli_auth_credentials_store = "file"`. A refresh of a real subscription token
  was not tried.
- **Conversations.** With `sessions` linked to the account's, the transcript
  lands where Delegatus looks for it. Codex answers with the path through the
  clean home, so the launch must resolve it to the real one.
- **Command rules.** The account's `rules/` says which commands may run, so it
  is linked too. This follows from the CLI's own names for the folder and from
  `src/lib/accounts/codex.ts:22`; it was not run.
- **Tool guards.** Each open refreshes the account's `PreToolUse` and
  `PermissionRequest` groups from `hooks.json` and `config.toml`. Trust keys
  follow the two files into the clean home with the original indexes, hashes
  and enabled flags. Codex checks trust. The clean configuration keeps shell
  environment filters and omits account variable assignments and instructions.
- Codex writes its own state files into the home, so there is one per account,
  kept between starts.

### Implementation check (2026-12-27)

A rename over a file symlink replaces the link. The persistent clean home
therefore watches its directory. When a regular file replaces the link,
`src/lib/agent/cleanCodexHome.ts` moves the replacement into the account
only if the replacement has a later modification time or the account file
is missing. The comparison and link restoration share a per-account lock. It also checks on open
and close to recover a missed event or an interrupted host. Reconciliation
is asynchronous after a rename. Ordinary in-place writes follow the link
directly. The account and replacement must share a filesystem.

`src/lib/agent/startContext.test.ts` exercises both writes with stand-ins,
an account-side change and recovery at the next open. No live sign-in was
refreshed. `src/lib/runtime/cleanStart.native.test.ts` drives both CLIs
through the structured hosts against loopback models on start and resume.
The account migration client also maps paths back to the sessions directory.

## A role in a clean start

The costume brings the role's memory: its own rules in this project and its own
rules everywhere. Three things in the code stand in the way:

1. `cleanMemory` drops all Delegatus rules at once
   (`src/lib/memory/roleLaunch.ts:89`, `:91`). The engine's memory and the
   role's rules need separate switches.
2. The rules come with the project's and the machine's
   (`roleStore.ts:154`). A clean start asks for the role's scopes alone.
3. A role puts its instructions and a closing line around the message
   (`registry.ts:180`). A clean start sends the message as written.

Seven roles are offered: builder, architect, cleaner, prod auditor, deployer,
merger, visual critic. Reviewer, verifier, issue reporter and curator read no
memory by rule (`src/lib/memory/eligibility.ts:11`), and orchestrator,
maintainer and Legatus belong to seats.

## Showing what goes in (prototype)

The implementation uses the [Faces server contract](README.md#server-contract-for-faces).

- **Before the start** the rules are read from `/api/role-memory`
  (`src/app/api/role-memory/route.ts:21`). With many rules a selector may leave
  some out at the start (`src/lib/memory/roleSelect.ts:86`), so the list shows
  what may go in and the window writes «до 14 правил».
- **After the start** Delegatus knows what it sent, so the window writes the
  exact number. Codex also answers which
  instruction files it loaded (`instructionSources` of `thread/start`). Claude's
  first event names tools, skills and agents and says nothing about instruction
  files.
- **A rule of the person's own** goes by `--append-system-prompt` for Claude and
  `developerInstructions` for Codex, in either mode.

## What cannot be left out

| | Claude | Codex |
|---|---|---|
| The engine's own system text and tool list | stays | stays |
| Folder, system, date | stays | stays |
| Git state and recent commits | stays | |
| Built-in skills and agent types | their names stay | |
| The introduction of the Delegatus tools, about 3 KB, with a line on the interface language | stays | stays |
| Guards: permissions, process cleanup, the ban on hidden sub-agents | stay | stay |

The agent works in the project's folder, so it can open `CLAUDE.md`,
`AGENTS.md` or any other file by itself. Clean means nothing is handed over.

## Limits

- Claude and Codex only. Copilot and Antigravity have no clean path in the
  launch code (`src/lib/runtime/structuredSpawn.ts:2610`, `:2659`), so the
  window does not offer them in clean mode.
- The same flags and the same home are needed when the conversation is resumed;
  otherwise the second turn is no longer clean.
- An update of either CLI can add a new source. The check above is cheap to
  repeat, and the build should keep it as a test with marked files.
