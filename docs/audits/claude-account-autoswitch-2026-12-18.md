# Audit: automatic Claude account selection and switching on main (2026-12-18)

## Originating requirement

On 2026-12-18 the operator said that automatic switching between Claude
accounts had been removed on purpose, because rotating work across several
Claude subscriptions may conflict with the Claude terms of service. They asked
for a read-only check of main. The check lists every path that picks a Claude
account for work nobody pinned, and every path that moves a running or next
attempt from one Claude account to another. For each path it gives the trigger
and whether the path is live. The operator then decides how much to remove.
Source: the operator's instruction in the task brief, 2026-12-18 (paraphrased;
the original is a private conversation).

Scope: main at commit `d0479a0b61` (2026-12-18 22:58 +01:00). Code was read
only. No test ran and no code changed. Accounts are called account A, account
B and so on. Codex selection is out of scope; where Claude and Codex share
code, this report names it.

## Status after the operator's decision (2026-12-19)

This report describes main as it was on 2026-12-18. On 2026-12-19 the operator
decided that Claude work keeps its account once it runs: launch-time choice
stays, a limit or a failed login on the account that work is on raises a
decision form every time, and a seat at 95% stays where it is. The change that
followed this report applies that decision:

- Removed for Claude: 1.3 (a named pin that cannot start is refused and a form
  is raised), 1.5 (a retry stays on its account), 2.1, 2.2, 2.3, 2.4, 2.8, the
  move of 2.5 when the account runs out of room or its login fails, in bound
  and unbound projects, and so the 2.6 enrolments it started, the stage
  usage-guard move that this report did not list, and the per-engine Claude
  switching toggle from section 3 with its route.
- Kept: 1.1, 1.2 for unpinned launches, 1.4, 1.6 to 1.9, 1.11, the manual
  controls 1.12 and 1.13, and the display 1.14. 1.10 keeps the incumbent's
  account. 2.7, 2.9 and 2.10 choose no account. The operator's own engine-wide
  switch still moves an inactive Claude conversation with its next message, and
  hiding an account or removing it from a project's pool releases the work on
  it. Codex is unchanged.
- The form offers: wait for the reset (or sign in again), or move the work to
  another allowed signed-in Claude account. A move answer runs through
  `override-stage` for a stage and the ordinary seat rotation for a seat; a
  refused launch is handed back to the agent that asked for it.

Line numbers below still refer to commit `d0479a0b61`.

## Verdict

**Automatic Claude account selection and switching were not removed.** One
mechanism was removed: the engine-wide "auto-balance". Its driver,
`src/lib/accounts/migration/autoBalance.ts`, was deleted on 2026-07-11 in
commit `bbaf0550ec`. Its decision function `chooseAutoBalance`
(`src/lib/accounts/migration/quotaPolicy.ts:120`) and the engine-wide intent
writer `createMigrationIntent` (`src/lib/accounts/migration/coordinator.ts:711`)
have no production caller today. That removal is probably what the operator
remembers.

Everything else is still in place. That covers the capacity-ranked selector
every unpinned launch uses, the primary and fallback order of project bindings,
the pipeline's account-limit retry, the seat's quota and authentication
rotations, and the lazy move onto the engine's routed account. All of it runs
for Claude.

Current bindings (read 2026-12-18 through the binding tool): this repository's
project allows one Claude account, so nothing here can switch. Five other
projects each allow two or three Claude accounts. In four of them one account
is marked fallback. Any project with no Claude binding allows every signed-in
Claude account, and the machine has four. The paths marked live below can move
work between Claude accounts in all of those projects without any human action.

## 1. Paths that pick a Claude account when none is pinned

The core is two shared functions, used by Claude and Codex alike:

- `selectProjectAccount` (`src/lib/accounts/projectSelection.ts:190`). With no
  named account, the candidates are the project's allowed set. An unbound
  project offers every listed account (`projectSelection.ts:212`). It passes
  them to `selectHeadlessAccount` (`projectSelection.ts:223`).
- `selectHeadlessAccount` (`src/lib/accounts/headlessSelection.ts:212`) is the
  reset-aware selector. Accounts with more than 25% left in every window come
  first, ordered by the soonest reset. Then come accounts with the most
  headroom, then accounts whose quota is unknown. Fallback-bound accounts come
  last and are used once primaries lose capacity, or when a primary's capacity
  is unknown and a fallback has confirmed headroom
  (`headlessSelection.ts:246-274`). With `ranking: "seat"`, only accounts below
  95% usage qualify (`headlessSelection.ts:7`).

The binding record supplies the pool and the fallback flags
(`src/lib/accounts/projectBindings.ts:440` `allowedAccountIdsForProject`,
`projectBindings.ts:456` `fallbackAccountIdsForProject`).

| # | Path | Entry point (file:line) | Trigger | Live for Claude? |
|---|------|------------------------|---------|------------------|
| 1.1 | Direct launch: `/api/spawn`, the MCP `spawn_agent`, the board's spawn button, the seat's own launches | `src/lib/agent/spawnCommand.ts:1084` → `src/lib/accounts/manager.ts:120` `resolveHealthySpawnAccount` → `manager.ts:203` | Any launch without `accountId` | **Live.** The capacity ranking picks the account. Routing only breaks ties. |
| 1.2 | Health-pass substitution, which covers expired logins | `manager.ts:303` → `src/lib/accounts/spawnHealth.ts:277` `selectHealthyClaudeAccount`, fallback at `spawnHealth.ts:381-393` | The preferred account fails the health probe: an expired login that cannot refresh, or credentials that cannot be read | **Live, Claude only.** Another healthy account in the pool is chosen. |
| 1.3 | Named-pin fallback on a direct launch | `spawnCommand.ts:1151` (`pinFallback`), receipt at `spawnCommand.ts:1213`; card title "Launched on another account — pin unavailable" | A launch names a Claude account through `accountId` and the health pass rejects it, for example an expired login. An exhausted pin with a known reset waits instead (`spawnCommand.ts:1136-1149`). | **Live, Claude only.** The launch runs on another account even though a person named one. Only the legacy `account` field refuses (`spawnCommand.ts:1148`). |
| 1.4 | Pipeline stage launch, including builders, reviewers, mergers and every other role | `src/lib/pipelines/engine.ts:902-933` → `manager.ts:767` `resolveProjectSpawn` | A stage with no `account` on its definition | **Live.** Claude stages also launch unpinned: `accountPin` is false for Claude unless the stage names an account (`engine.ts:1020`), so path 2.5 can move them later. |
| 1.5 | Stage retry after a recorded usage limit | `engine.ts:11380-11445` and the spawn input at `engine.ts:11553-11563` (`unavailableAccountIds`) | A retry of a stage whose earlier attempt hit a limit | **Live.** Limited accounts are excluded and the selector picks another. |
| 1.6 | Continuation of work with no recorded account | `manager.ts:445` `resolveContinuityAccount` | Resuming adopted work with no account on record | **Live**, though rare. Work with a recorded account stays on it. |
| 1.7 | Resume spec when the recorded account is absent or deleted | `manager.ts:485` `resolveResumeAccountId` | `resumeConversation`, the two delivery rungs, the legacy relaunch | **Live** when there is no usable provenance. |
| 1.8 | External relay run (the owner relay and other relay requesters) | `src/lib/externalRelay/runner.ts:1058-1061`, also `:1228`, `:1434`, `:1591` → `manager.ts:714` `resolveHeadlessSpawn` | Each relay run that does not continue an existing owner conversation | **Live.** The selector is rate-limit aware. The recorded account is only a preference. |
| 1.9 | Memory profile and voice call-memory one-shot calls | `src/lib/memory/profileModel.ts:24` → `resolveHeadlessSpawn("claude", null, …)` | Every memory-profile or call-summary call | **Live.** Accounts are picked by capacity. |
| 1.10 | Seat successor after a context-threshold auto-rotation | `src/lib/monitor/seatAutoRotation.ts:267` (no `accountId`) → path 1.1 with `ranking: "seat-recovery"` (`spawnCommand.ts:1081`) | Seat context above the threshold | **Off by default.** `autoRotate.enabled` defaults to false (`src/lib/monitor/seatTickSettings.ts:869`; checked at `seatAutoRotation.ts:114`). When on, the successor's account is picked by capacity. |
| 1.11 | Seat successor after a lost host | `src/lib/monitor/seatTickController.ts:2141` (no `accountId`, `seatRecovery: true`) | The seat host died and revival failed | **Live.** The successor's account is picked by capacity. |
| 1.12 | One-click reseat by quota | `src/lib/accounts/reseat.ts:71` `chooseProjectReseatTarget`, from `src/lib/accounts/migration/conversationCommand.ts:176` | A person, or an agent through the MCP `conversation_migration` tool, asks to "reseat by quota" | Live, **only on request.** The machine picks the target. |
| 1.13 | `override-stage` with `applyNow` and no account | `engine.ts:19730`; the pin rule is at `src/lib/pipelines/runtimeSwitch.ts:91` | The operator or the seat changes a running stage's runtime | Live, **only on request.** Without an account named, the stage keeps running unpinned. |
| 1.14 | `nextChosen` in `account_limits` and the accounts panel | `src/lib/mcp/compactAnswers.ts:401-428`; `src/app/api/accounts/route.ts:206`; `src/app/api/account-project-bindings/route.ts:76` | A read | **Display only.** It shows what path 1.1 or 1.4 would pick and moves nothing. |

## 2. Paths that move a running or next attempt to another Claude account

| # | Path | file:line | Trigger | Human action needed? |
|---|------|-----------|---------|----------------------|
| 2.1 | Pipeline stage cut by a Claude usage limit: relaunch on another allowed account | `engine.ts:4297` `recoverProviderCut`; target chosen at `engine.ts:4375-4393`; relaunch at `engine.ts:4474` → `engine.ts:4681` `relaunchCutStage`, account set at `engine.ts:4772` | The provider reports a usage limit, or an authentication failure, on the stage's account | **None. Live.** For Claude, the "one account-limit retry" limits a cut chain to one move (`engine.ts:4400-4407`). After that move the stage parks. |
| 2.2 | Retry on another account after a pre-launch refusal | `engine.ts:9776-9822` ("retrying … provider preflight on another allowed account", `engine.ts:9816`) | The switched-to target is refused or exhausted before launch | **None. Live.** |
| 2.3 | A parked stage re-admitted onto another account | `engine.ts:12967` `availableProviderRetryAccount`, used at `engine.ts:13111` and `engine.ts:13167`; older account refusals at `engine.ts:13028-13075` | A stage parked by a limit or a refusal finds another allowed account with capacity on a later tick | **None. Live.** |
| 2.4 | Seat quota rotation | `src/lib/monitor/seatQuotaRecovery.ts:510` `rotateQuotaSeat`, pick at `seatQuotaRecovery.ts:543-552`, rotation at `seatQuotaRecovery.ts:634`; called every seat tick at `seatTickController.ts:2656-2658` | The seat's account reaches 95% of any window, or the provider refuses a seat turn for quota | **None. Live.** No setting turns it off. The successor is pinned to the new account. |
| 2.5 | Lazy move onto the engine's routed account at message delivery | `src/lib/runtime/structuredMessageDelivery.ts:1865` and `:777` → `src/lib/agent/registry.ts:13586` `requestConversationMigrationToActiveAccount` | A message (a seat wake, a nudge, any send) reaches an unpinned conversation whose account differs from the engine's routed account. In a project with a binding it moves only when the routed account is allowed, has room, and the current account has lost its place in the pool or its room (`src/lib/accounts/projectSelection.ts:325` `placedAccountHolds`). In an unbound project it moves on any difference. | **Partly.** A person set the routed account (`src/lib/accounts/manager.ts:634`, from the accounts panel or `/api/accounts/claude/active`). The move itself has no human action: a placed account that runs out of room moves the conversation on its next message. Unpinned Claude stages (1.4) and unpinned seats are both covered. Pinned conversations are skipped (`registry.ts:13604`). |
| 2.6 | A new spawn enrolled into a pending move | `registry.ts:2973` `enrollSettledSpawnInDrain` | An unpinned spawn settles while an engine-wide move toward the routed account is still draining. Move intents that 2.5 creates count as engine-wide and manual. | **None** once 2.5 has started a move. |
| 2.7 | Account-switch wait in message delivery | `src/lib/runtime/structuredDeliveryQueue.ts:108-110`, `:2269`; `src/lib/runtime/structuredReconfigure.ts:525` | Holds messages while a move from 2.5, 2.6, 1.12 or an explicit selection runs | It executes moves and chooses no account. Moves started by 2.5 or 2.6 inherit their automatic trigger. |
| 2.8 | Seat authentication recovery | `src/lib/monitor/seatAuthRecovery.ts:273` (pick, excluding the failed account), rotation at `seatAuthRecovery.ts:286` | The seat's Claude login fails authentication, for example an expired login | **None. Live.** No setting. This conflicts with the operator's standing rule that an expired Claude login is handled by rebinding by hand. |
| 2.9 | Deleting an account resets routing | `registry.ts:13386` | The operator deletes the routed account | The deletion is a human action. Afterwards, 2.5 can move unpinned conversations onto the new routed account. |
| 2.10 | Model-at-capacity retry | `engine.ts:4142`; the retry keeps the source account at `engine.ts:4752-4756` | The provider reports "model at capacity" | **No switch.** The retry stays on the same account. Commit `1edc5a8fa3` once moved it; the current code does not. |
| 2.11 | Engine-wide auto-balance | `quotaPolicy.ts:120`, `coordinator.ts:711` | — | **Removed.** No production caller since `bbaf0550ec` (2026-07-11). |

## 3. Settings and flags

| Setting | Where | Default | Effect today |
|---------|-------|---------|--------------|
| Per-engine "automatic switching" (`autoBalance.enabled`) | `registry.ts:3143` (`enabled: true`); set through `src/app/api/accounts/claude/policy/route.ts:14`; shown in the accounts panel | **On** | **No effect.** Its only reader is `chooseAutoBalance` (`quotaPolicy.ts:128`), which has no caller. Turning it off changes none of the paths in sections 1 and 2. |
| Seat context auto-rotation (`autoRotate.enabled`, `thresholdPercent`) | `seatTickSettings.ts:865-884` | Off | Gates path 1.10 only. |
| Project binding (allowed set) | `projectBindings.ts:440`; MCP `account_project_binding` | Unbound: every account | Narrows every path in sections 1 and 2. It never disables them: with two or more Claude accounts allowed, every path stays active. |
| Binding `fallback` flag | `projectBindings.ts:456`; `headlessSelection.ts:246-274`; `spawnHealth.ts:328` | false | Orders a fallback last, and it is still picked automatically once primaries lose capacity. The MCP tool's own text says so (`src/lib/mcp/server.ts:4525-4527`). |
| Stage or launch account pin | stage `account`, `spawn_agent` `accountId`, `override-stage` `account` | none | The only per-work control that stops a move. Claude stages are left unpinned by default (`engine.ts:1020`), and a direct-launch pin can still fall back (path 1.3). |
| `LLV_ACCOUNT_CONTROLLER_DISABLED=1` | `src/lib/viewerInstrumentation.ts:749` | unset | Stops the quota and inventory controller. It does not disable selection or the paths above. It is a test and benchmark switch. |

No single setting turns automatic Claude selection or switching off.

## 4. Claude versus Codex

Shared with Codex (one code path for both engines): `selectProjectAccount`,
`selectHeadlessAccount`, `resolveProjectSpawn`, `resolveHeadlessSpawn`, the
pipeline provider-cut recovery (2.1 to 2.3), seat quota rotation (2.4), the
lazy move (2.5, 2.6), and the reseat (1.12).

Claude only: the health-pass substitution and the named-pin fallback (1.2,
1.3), the "one account-limit retry" limit (`engine.ts:4398-4407`), the
unpinned Claude stage (`engine.ts:1020`), and the memory-profile caller (1.9).

Codex only, out of scope: the owner-relay quota switch
(`src/lib/externalRelay/ownerQuota.ts:172`), the live re-read of a stale
exhaustion (`manager.ts:418`), service-tier fallback and the paid-credit guard.

## 5. Paths that switch a Claude account with no human action

Wherever a project allows two or more Claude accounts, or has no Claude
binding:

1. Every unpinned launch is placed by capacity: 1.1, 1.4, 1.5, 1.8, 1.9 and
   1.11.
2. An expired or unhealthy Claude login is replaced by another account at
   launch, even when it was named: 1.2 and 1.3.
3. A pipeline stage cut by a Claude usage limit relaunches on another account:
   2.1, 2.2 and 2.3.
4. The orchestrator seat rotates to another account at 95% usage, or on a quota
   refusal: 2.4.
5. The seat rotates to another account after an authentication failure: 2.8.
6. A conversation whose account ran out of room moves onto the routed account
   at its next message, and new spawns can join that move: 2.5 and 2.6.

## 6. Smallest removal that keeps manual rebinding

Keep these manual controls: binding and unbinding through
`account_project_binding`, setting the engine's active account, `spawn_agent`
with `accountId`, `override-stage` with an account, and an explicit account in
`conversation_migration`.

Recommended cut, for the Claude engine only:

1. **One fixed account for unpinned Claude work, never another.** In
   `selectProjectAccount`, when `engine === "claude"` and no account is named,
   choose one account deterministically: the engine's routed account if the
   pool allows it, otherwise the first primary allowed account. Return
   `exhausted` or `unavailable` when it has no room. Ignore `excludedIds`,
   `unavailableIds`, `ranking` and fallback flags for Claude. This one seam
   ends 1.1, 1.4 to 1.11 and 2.1 to 2.4 without editing each caller. Those
   callers already turn `exhausted` into a wait or a park. Path 2.5 then only
   moves work after a person changes the routed account, which is manual
   rebinding.
2. **No health-pass substitution for Claude.** In `resolveHealthySpawnAccount`,
   give `selectHealthyClaudeAccount` the chosen or named account alone
   (`manager.ts:296-311`). Refuse `pinFallback` for Claude
   (`spawnCommand.ts:1151`). An expired login then refuses the launch and
   names the account to sign in again.
3. **Seat rotations for Claude stop at a report.** Return early for Claude in
   `rotateQuotaSeat` (`seatQuotaRecovery.ts:510`) and in the account choice of
   `recoverSeatAuthentication` (`seatAuthRecovery.ts:273`). Keep the existing
   wait and the card, so the operator rebinds by hand.
4. **Text.** For Claude, drop or refuse the binding `fallback` flag. Remove
   "automatic switch under rate-limit pressure" from the binding tool text
   (`server.ts:4525-4527`). Remove `nextChosen` and the dead "automatic
   switching" toggle (`policy/route.ts`, `registry.ts:3143`) from the accounts
   panel.

Items 1 and 2 are the minimum. Item 3 is already covered by item 1, because
the seat's pick would return no other account. It is listed for clarity of
intent and costs two early returns.

Tests that assert today's behaviour and would change:
`src/lib/accounts/projectSelection.test.ts`,
`src/lib/accounts/headlessSelection.test.ts`,
`src/lib/accounts/managerProjectBinding.test.ts`,
`src/lib/accounts/spawnHealth.test.ts`, `src/app/api/spawn/route.test.ts`,
`src/lib/monitor/seatQuotaRecovery.test.ts`,
`src/lib/monitor/seatAuthIncident.test.ts`,
`src/lib/pipelines/engine.claudeLimit.test.ts`,
`src/lib/pipelines/providerRecovery.test.ts`,
`src/lib/pipelines/engine.accountGuard.test.ts`,
`src/lib/pipelines/engine.activation.test.ts`, and the reseat tests
(`reseat.test.ts`, `reseatBinding.test.ts`, `reseatCommandBinding.test.ts`)
if reseat is cut. Codex cases in the same files stay as they are.

Open pull request #5157, a draft "Per-account usage reserve honoured by every
automatic account selection path", extends the same selector
(`headlessSelection.ts`, `projectSelection.ts`, `manager.ts`, `reseat.ts`,
`spawnCommand.ts`). It works against this removal for Claude and should wait
for the operator's decision.

## Deferred — not currently justified

- Removing the shared selector or the migration machinery outright. Codex still
  uses them, and explicit account switches run on the same migration code.
- Removing the one-click reseat (1.12). It runs only when someone asks. It can
  be limited to Claude accounts a person names, if the operator wants that too.
- Removing `override-stage` `applyNow` without an account (1.13). It is a
  human or seat action. Under item 1 it lands on the fixed account.

## Evidence

- Code read at `d0479a0b61` with `grep`, `rg`, `sed` and `git log`.
  Deletion of the auto-balance driver: `git log --diff-filter=D --
  src/lib/accounts/migration/autoBalance.ts` → `bbaf0550ec 2026-07-11`.
  `createMigrationIntent` and `chooseAutoBalance` have no non-test caller
  (`rg -n 'createMigrationIntent\(|chooseAutoBalance\('`).
- Bindings read through the binding tool on 2026-12-18, in this audit's
  session: counts only, no account or project names.
- Open pull requests that touch these files: `gh pr list --state open`,
  filtered by changed paths, 2026-12-18.
- No tests, builds or probes ran.
