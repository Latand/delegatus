# Update installs the newest verified version; an agent finishes a failed one

## Requirement

Operator decision, 2026-12-07 12:29 UTC, decision form on the Update task
(board task 70ee3c8c), paraphrased. Update always installs the newest version
that passed all checks, and the manual pick of a specific version goes. When an
update fails, a "Let an agent update" button next to the error starts an agent
with a ready prompt. The agent carries the update to completion and asks the
operator before every step that changes the running Delegatus. The requirement
of 2026-12-02 still holds: a version still being measured never produces a red
error or a 30-minute cooldown. The selection applies to managed (Docker)
installs. The agent button applies to managed and checkout installs. Deploy
verification, rollback and host handoff do not change.

## 1. Current main (310e00de)

| Surface | Code | Today |
| --- | --- | --- |
| Update card | `SelfUpdateView.tsx:346-390`, `:425-460` | Offers the tip of `origin/main`; a failed card shows "Update to checked X" (`:440`) and "Deploy again" (`:442-449`) |
| Dialog and route | `SelfUpdateDialog.tsx:154-155`, `routes.ts:141-148` | `POST /api/self-update/update {key[, retry:true]}`, one new key per press |
| Managed Update | `service.ts:1635-1659`, `managed.ts:72` | Sends the tip as a bare `revision`, with no CI or artifact read |
| Managed retry | `service.ts:1679-1702` | Re-deploys the failed `record.target`, which is the operator-chosen revision path |
| Host build | `scripts/runtime-host-viewer-adapter.ts:418-420`, `:331-333` | Pending artifact evidence fails the build and sets a retry of at least 30 min, which is the 2026-12-02 error |

All four required contexts and `candidate-performance-evidence` run as check
runs on each main commit (GitHub API, read 2026-12-07). The tip is therefore
usually still measuring while an older commit is verified.

## 2. What to remove

- Managed failed card: "Update to checked X", "Deploy again" and their keys
  where only managed mode uses them (`checkedTarget`, `deployAgain`,
  `confirmApply.retryTarget`).
- The managed branch of `retry()`. In managed mode, `retry:true` answers 409
  `use-update` and sends nothing.
- From lane e33719bb (head 857811ce), nothing of the following carries over:
  `expectedRevision`, the `waiting-for-artifact` phase, `artifactWait`, all
  host changes, the `managedUpdate` capability, the `scan.retryAt` checkpoint
  and the legacy-policy inference. With no bare-SHA retry left, its P1 is
  moot. Its P2 findings concern dropped code.

Checkout "Retry from step" and `POST /api/runtime/deployments` stay.

## 3. Backend: newest verified, one intent

The selection is computed in `check()` (`service.ts:1487`), in managed mode,
and stored as `slice.managed = {selection, delta, behind}`.

1. Candidates are `rev-list --first-parent <serving web>..<tip>`, newest first,
   in persisted pages of 25 (reuse `trackedUpdateHistory`). A limited scan keeps
   its offset across checks; a ready candidate keeps its page so the next press
   can confirm that revision instead of restarting at the branch tip.
2. For each candidate:
   - The serving web, runtime host and release pointer must be ancestors
     (reuse `managedForward`); otherwise the scan stops.
   - Then `readArtifact(…, {required:true})` is read.
   - After an artifact pass, required CI is read on that exact SHA (reuse the
     `managed-update` policy, which needs no PR lookup).
   - The first candidate with both green is the target.
3. The selection has one of these states:
   - `ready {target, newer}`, where `newer` is the tip, either measuring or
     failed.
   - `measuring`.
   - `none` (every candidate failed).
   - `unavailable {detail, nextAt}`, when GitHub is unreadable or the serving
     identity is unknown.
   - `up-to-date`.
4. `delta` comes from `updateRange(serving, target)` (reuse).
5. Green verdicts stay cached in `GreenReader`; raise its bound from 8 to 32
   (`green.ts:139`). Pending verdicts are read on each check. A rate limit ends
   the current page, and the next check resumes at that page's first candidate.

**One intent.** The browser keeps one local key until it receives a definitive
answer. Managed `startUpdate` joins concurrent requests with that same key;
different keys cannot share an acknowledgment.

1. It awaits a fresh check. A saved key with a host receipt replays that
   receipt; an intent without a host receipt reruns eligibility and serving
   identity checks before first admission.
2. It requires `ready`. Otherwise it answers 409 `no-verified-update` with the
   plain reason and sends nothing.
3. It rechecks the serving identities.
4. It calls `deploy(target)` with `trackedRevision`, so the host resolves the
   target only inside the tracked branch (adapter `resolveRevision`, `:292-295`).

For a grant-controlled managed deployment, the runtime route reads the
idempotency receipt first. An existing receipt is replayed; a first admission
requires a fresh newest-verified selection and matching serving identities.

The busy check, the idempotency key, the host's serialized coordinator, the
adapter's re-read of artifact evidence, rehearsal and ownership stay. If the Viewer
restarts between the receipt and the write of `managed.json`, the
coordinator answers busy to the next press while that deployment runs.

**Old explicit requests.** On main the only such record is a failed
`managed.json` for a chosen SHA. An example is a refusal for pending evidence
with `retryReason: "artifact-evidence"`. The lane never shipped, so no waiting
record exists. The card is neutral: it says that the request for that revision
stopped while it was being checked and will not start on its own, says which
revision Update installs, and offers Update. It shows no retry time and offers
no new agent; a live one can still be opened. No code path deploys from this
record. The auto path acts only on its own `managedPending`.

## 4. Backend: "Let an agent update"

**Gate.** `POST /api/self-update/agent {updateId}` runs `rejectCrossOrigin`,
then `operatorBrowserRequest` (`operatorAuthority.ts:74`). That check admits
only a verified browser cookie. It refuses an agent capability, the MCP tag and
a token without a cookie. The route is registered as `owner` in
`workspaceRoutes.ts` (`:197-205`).

**Preconditions.** The displayed update has failed, and its `deploymentId` or
attempt id equals `updateId`; otherwise the answer is 409 `stale-update`.
Nothing is running. The target depends on the install:

- Managed: the `ready` target receives a deploy grant; without one, the agent
  may investigate the failed target with no deploy authority.
- Checkout: the failed target, which stays gated by the exact-deploy CI policy.
- Package installs get no button.

**One live agent.** Before spawning, the route writes
`self-update/agent-fallback.json` atomically:
`{updateId, generation, clientAttemptId: "update-agent-<updateId>-<generation>", target, conversationId?}`.
The agent is live when its receipt and structured-host process identity show
that setup completion has not ended the agent; an unknown exit stays fenced,
and a dead host permits a new generation. A live agent gets the
answer `{state:"live", conversationId}` and nothing is spawned. Otherwise
`generation` advances and a new launch starts. Repeated clicks and restarts
replay the same id.

**Launch.** The launch goes through the in-process `executeSpawnRequest` on the
operator spawn capability, as `healthCheck.ts` `spawnInProcess` does.

- Body: `{role:"deployer", roleParams:{sha, mode:"deploy"}, confirm:"deploy", project, cwd, title, prompt, clientAttemptId}`.
- `cwd` comes from `projectDirectoryFallbacks(viewerOwnProjects())`; without
  it, the answer is 409 `agent-unavailable`.
- The role preset picks the engine.
- `title` is in the UI language, so launch admission places the card on the
  Delegatus board.

**Grant.** `DeployerLauncher` (`deployerGrant.ts:14-17`) gains
`{kind:"update-panel", updateId}`. Only an in-process
`SpawnCommandDependencies.deployerGrant()` supplies it; a request body cannot.
It is written beside `spawnCommand.ts:937-939` when the role is deployer, the
mode is deploy, the `sha` matches and the project is the Viewer's own. Readers
of `grantedBy`: `seatDeployments.ts:35,74`, `bindings.ts:4279,4324,4361`. An
older Viewer drops the unknown kind and refuses as `absent`. The server limits
the agent to the granted SHA of this Viewer for 6 hours, until its host exits.
The restart and Update routes refuse agent callers, and no MCP tool
forwards to them. Before a granted managed request reaches first host
admission, the runtime route verifies that the SHA is still newest and eligible.
The deployer role fence
supplies the ask before each mutating step, as acceptance D accepts.

**Prompt.** Written in English. The agent answers in the UI language.

```text
The operator pressed "Let an agent update" after an update of this Delegatus failed.
Failed update: <id> (<managed|checkout>), target <sha>, stopped at <step> after
<duration>: <reason>; rollback: <done|none>. Serving: web <sha>, host <sha>.
Target: <sha>, newest main revision with required CI green and verified artifact
evidence at <UTC>. Deploy only this revision.
1. Investigate read-only: deployment_status for <id> and recent ones, candidate
   log, health evidence, lifecycle_events. Explain the cause.
2. Before each step that changes the running Delegatus (deployment, restart,
   rollback, installed files), state it and its effect, call request_attention
   and stop until the operator approves it here. One approval, one step.
3. Deploy with deploy_exact_sha; poll deployment_status to a terminal phase
   (AGENTS.md, "Host deploy command and team authentication").
4. Never edit, commit, push or merge. If the target cannot ship unchanged, stop.
Write to the operator in <en|uk>. End with the final serving revisions.
```

## 5. Work split

**Backend** (lands first):

| File | Change |
| --- | --- |
| `src/lib/selfUpdate/git.ts` | `trackedUpdateHistory` and `updateRange` from 857811ce |
| `src/lib/selfUpdate/green.ts` | `readArtifact {required}` and the `managed-update` policy from 857811ce; cache bound 32 |
| `src/lib/selfUpdate/checkState.ts`, `types.ts` | `CheckSlice.managed`, `ManagedUpdateSelection`, `Snapshot.managedUpdate`, `Snapshot.updateAgent`, refusal codes |
| `src/lib/selfUpdate/service.ts`, `managed.ts` | Selection, single-flight `startUpdate`, managed `retry` removed, `trackedRevision` |
| `agentFallback.ts` (new), `routes.ts`, `src/app/api/self-update/agent/route.ts` (new) | Record, live check, prompt, `postAgent` |
| `src/lib/team/workspaceRoutes.ts` | `/api/self-update/agent: owner` |
| `src/lib/orchestrator/deployerGrant.ts`, `src/lib/agent/spawnCommand.ts` | `update-panel` launcher and the in-process grant seam |

Backend tests: `routes.test.ts` covers a measuring tip with a verified older
revision (the older one deploys), a failed tip (the same), nothing verified
(409, zero host requests, no cooldown), two concurrent presses (one request), a
restart (one activation), managed `retry` and a legacy record (nothing sent),
and `postAgent` (gate refusals and admission, a stale id, live with zero
spawns, restart replay, prompt fields). Also `green.test.ts`, `git.test.ts`,
`managedAuto.test.ts` (auto unchanged), `src/lib/mcp/deployerGrant.integration.test.ts`
(granted SHA admitted, another refused), `src/app/api/spawn/route.admission.test.ts`
(a body-supplied launcher gets no grant) and `workspaceRoutes.test.ts`.

**Frontend:**

- `SelfUpdateView.tsx`, managed card, by selection state:
  - `ready`: "Update to X", with a neutral line about `newer`.
  - `measuring`: neutral text, no button.
  - `none`: warning tone.
  - `unavailable`: the reason (GitHub or the local data, from
    `source`) and the next check time.
  - `up-to-date`: the header says the install is up to date; the card says
    when the next version appears.
  - The server's `detail` is English machine output and stays behind the log
    toggle.
  - Failed card: the reason, Update, and "Let an agent update", in one row for
    managed and checkout installs. The card names the revision Update installs
    only when it differs from the failed one. When `updateAgent.live`, "Open
    the agent" is the primary action and comes first.
- `SelfUpdateDialog.tsx`: `updateAgent()` posts the route, closes the dialog
  and calls `navigateToFragment('#c=<id>')`. The managed retry goes.
- `selfUpdateCopy.ts`, `src/lib/i18n/en.ts` and `uk.ts`: every new string in
  en and uk.

Frontend tests: `SelfUpdateView.dom.test.tsx` covers each state, a live agent
against a launch, and the legacy record, in en and uk.
`SelfUpdateConfirm.dom.test.tsx` covers the case with no managed retry.
Rendered evidence comes from a `describe` beside "Updates dialog first state"
in `kanbanBoard.browser.test.tsx` and a case in
`issue1671Evidence.browser.test.tsx`. It covers phone and desktop, en and uk,
light and dark, in the states ready with a newer revision measuring,
measuring, nothing verified, unverifiable, up to date, an old explicit request,
failed with the agent button, and a live agent.

Checks for both parts: run only the touched test files, by path, through
`scripts/gate-slot.sh`, one at a time, with the pinned Bun first on `PATH`.
Run a type check on the changed files. Isolate HOME, XDG, TMPDIR and
`LLV_STATE_DIR`. Run no real update, deploy or spawn against the running
Viewer.

## Deferred — not currently justified

- The auto path using this selection. The requirement names the button.
- A newest-green selection for checkout installs, which have no artifact
  evidence.
- A server-side approval token per mutating step. The role fence meets
  acceptance D.
- A change to the host's 30-minute retry for exact-SHA callers. It is out of
  scope, and the panel no longer sends unverified revisions.
- The related work cited as b0f1c101 did not resolve here as a commit or a
  pipeline, so it was not compared.
