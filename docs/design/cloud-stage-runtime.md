# Codex Cloud stage runtime

A pipeline run stage selects `runtime: "local"`, `runtime: "codex-cloud"` or
`runtime: "claude-cloud"`. The Codex provider is described here; the Claude
provider shares this path and its setup and differences are in
`docs/design/claude-code-cloud.md` §1.13.
Cloud supports Codex reviewer, verifier and writable builder stages, including
builders reached by a fail edge. Worktree output declarations remain local.
A Cloud stage freezes the bound role's model into its definition when the
caller omits the model. An explicit model is still validated against the role.
A source conversation requires a non-empty `inputContext.handoffDigest` at
creation, before provisioning or task admission.

The project setting `pipelineStageRuntime` defaults to `local`. Creation freezes
the default into new Cloud definitions. `create_pipeline` and `override-stage`
accept the runtime field; the voice gateway uses those same MCP schemas. An
override affects the next attempt; an active attempt keeps its bound definition.
Changing an active attempt between local and Cloud requires a new attempt.

`codexCloudEnvironmentId` selects the project's environment and defaults to an
empty string. An empty override permits automatic per-account preparation; a
preparation failure stops a requested Codex Cloud stage with its reason.
Changing or clearing the environment during a Cloud attempt withdraws that
attempt's authority. `GET /api/projects/settings` reads both settings. The
same-origin, operator-authorized `PUT` sets them. Other setting writers and
canonical project aliases preserve both fields.

Example stage definition:

```json
{
  "id": "review",
  "kind": "run",
  "runtime": "codex-cloud",
  "role": { "roleId": "reviewer" },
  "engine": "codex",
  "model": "gpt-6.1-sol",
  "effort": "xhigh",
  "prompt": "Review the changes against the pinned specification.",
  "next": null
}
```

## Transport boundary

`src/lib/pipelines/cloudStage.ts` defines `CloudStageClient`, supplied through
`PipelinePorts.cloudClient` in `src/lib/pipelines/engine.ts`. The default is the
hosted transport in `src/lib/pipelines/cloudHostedClient.ts`. A missing transport
gets bounded retries and then stops a requested Codex Cloud stage. A transport whose
`supportsModel(model, reasoningEffort)` cannot honour the explicit configuration
refuses execution. Legacy cloud execution has no adapter here. The transport supports
GPT-6.1 Sol, including an explicit reasoning effort. Per-account preparation
resolves the ASB configuration before model work.

Hosted service-tier fidelity is unverified. An explicit tier,
including `default`, is refused at execution before submission. Saved stage
definitions remain readable. The adapter also refuses direct submissions carrying a tier
before authentication. An inherited role tier remains a preference: cloud runs
use the provider default and record `preferredServiceTier` with no applied
`serviceTier`, using the existing visible fallback label. Local tier handling
is unchanged.

Failed-turn diagnostics retain a bounded, credential-redacted message and
recognized error cause name. Raw provider bodies, headers and additional error
fields are discarded; unknown shapes use the generic cloud failure. Redaction
precedes truncation, and the engine persists this sanitized diagnostic through
the existing failure path.

The interface isolates these operations from pipeline orchestration:

- Submit the environment, published branch, role scaffold and prompt, explicit
  model and reasoning effort through the selected account's ChatGPT authentication.
- Return an opaque task ID and task URL. The hosted adapter uses the current
  app's `codex://threads/<thread>?hostId=durable` link; it selects the cloud host
  explicitly. The receipt validator allows only that native action, thread and
  host selector, alongside credential-free HTTPS URLs for other transports.
  A hosted adapter also returns the
  thread and turn ID pair in `thread`; it is persisted on the attempt and passed
  back to poll, final-message and diff reads after restarts. Poll pending, completed and failed
  outcomes with actionable, credential-free errors.
- Honour the server-supplied `allowProviderModelFallback: false`. Confirm the
  resolved thread model before starting the paid turn. Read the final assistant
  message and confirm the actual model. Both a reported
  poll model and the final model must match the explicit stage model.
- Export the writable stage's complete diff; read-only stages never request it.
- Honour the provided abort signal, bound response sizes, refuse untrusted
  redirects, call `assertCurrent` immediately before remote effects after any
  asynchronous preparation, and remove credentials from every response and error.
  Tokens must stay inside the transport and must never reach logs or durable state.

### Verified hosted app-server path and protocol risk

The spike used a local Codex app-server's `getAuthStatus` response directly in
memory, then read the hosted environment-config catalog. The adapter must resolve
an ASB `asenvcfg_` configuration ID; a `cecfg_` source version ID is refused by
hosted `thread/start`. The project setting supplies the selected configuration;
no account resource identifier is embedded in product source.

The hosted WebSocket uses the app-server sequence `initialize`, `initialized`,
`thread/start`, then `turn/start`. The thread request selects the explicit model,
sets `allowProviderModelFallback: false`, `serviceName: "codex_cloud"`,
`deferredEnvironment: true`, and an `environments` entry containing the resolved
`environmentConfigId` and remote `cwd`. Under the operator's permission decision,
cloud threads use `sandbox: "danger-full-access"` and turns use
`sandboxPolicy: {type: "dangerFullAccess"}`, both with `approvalPolicy: "never"`.
The reviewer/verifier role still instructs the agent to preserve the checkout.
The adapter derives that remote working
directory from the verified configuration; a local lane path cannot supply it.
Authentication, including credential-bearing handshake subprotocols, remains
inside the adapter's memory. There is no API-key fallback.

The ASB detail endpoint supplies the single repository's mount path. When that
path is empty, the adapter follows the desktop app's shared repository-catalog
lookup and derives the default workspace directory from `repository_full_name`.
An inaccessible repository or unknown name fails before a work turn starts. After
thread creation the client validates the resolved model and execution instance,
fetches the published lane branch, checks it out, and requires the resulting
commit to equal the accepted lane head before starting the work turn. Git
arguments are quoted and no branch comes from a default environment ref.
Account-wide socket messages are filtered by the returned thread and recorded
turn. Only requests for the newly launched thread can receive approval replies.
Status uses `thread/read` and bounded `thread/turns/list` pages; final output uses
`thread/items/list` and rechecks the cloud checkout's head. These reads neither
resume a thread nor change an active turn's permissions. The durable
`CloudThreadReference` carries identities across restart without credentials.
It also retains the resolved execution instance, mount and model because the
verified minimal thread metadata omits the configuration ID and later reads can
omit model metadata. Any returned model or configuration must still agree with
that launch proof; status must match the persisted execution instance and mount.

Each operation opens and closes its own socket and native auth client under a
deadline. Mutating RPCs are sent once. An unanswered launch remains ambiguous;
the pipeline refuses automatic resubmission. Diff retrieval is available behind
the interface: the container compresses the patch, which arrives in 6,000-byte
chunks (inside the 8,192-byte command output cap) as canonical base64, with a
16 MiB bound on the expanded patch and a cloud-computed SHA-256 checked before
returning it. It includes new,
unignored files with intent-to-add and reads all changes relative to the
accepted head. It launches no follow-up model turn. Writable stages leave their
changes uncommitted for the lane controller.

**Compatibility risk:** this is the desktop application's protocol, with no
verified public API stability guarantee. The implementation adapts the verified
hosted client and tests its wire contract with a fake socket. No live task is
launched by the test suite. A backend protocol change, unavailable native
`getAuthStatus`, unknown response shape, model rerouting, missing ASB mount or
loss of execution identity fails the stage. Credentials remain in memory; raw
RPC errors and auth stderr are discarded. No performance gain is claimed.

The existing account resolver enforces the project pool, capacity and explicit
account. Each candidate's authenticated catalog must contain the project's
environment. A durable cursor in project settings reserves accounts in rotation
among the eligible accounts, under the asynchronous settings file transaction.
Its bounded wait yields the Viewer loop. Fresh submissions, including recovery
accounts, always check the catalog; only an existing task receipt reuses its
admitted account without a catalog read. Reservations survive
restarts and concurrent controllers; selection scans no pipeline history. The
Cloud receipt retains its account in historical fallback records and in Claude
Cloud's continuing fallback path.
Local account recovery cannot replace an unresolved Cloud task's account;
authority recovery reconciles the original receipt.
The runtime rechecks lane and account authority around transport calls. It binds
the stage definition at activation and includes the pinned specification,
previous output, lane branch, base and exact accepted head in the cloud prompt.
Cloud instructions replace local MCP and host mechanics and request the local
fenced JSON verdict contract.

## Shared contract paths

| Contract | Producers and copies | Consumers and defaults |
| --- | --- | --- |
| Stage runtime and explicit model | MCP stage schema and pipeline HTTP inputs; `normalizeStages`; draft copies and role overrides; activation binds runtime and effective model | Store validation, stage digest and cloud dispatch; omitted runtime inherits the project setting when a new definition is created |
| Project settings | Operator settings PUT, `setCodexCloudEnvironmentId`, `setPipelineStageRuntime`; other writers spread the entry | Canonical project reads and settings GET; absent environment is empty and absent runtime is local |
| Account rotation | `reserveCloudStageAccount` under the shared settings lock | Cloud launch after catalog admission; absent cursor selects the first eligible account |
| Cloud attempt | Scoped controller-job checkpoints, serialized by the existing pipeline store | Attempt validation, indexed controller deadlines, API record reads and existing verdict settlement; absent for local attempts and before cloud admission |

## Controller and persistence

An attempt's `cloud` field retains environment, branch, exact head, task ID and
URL, account, actual model, poll count, next due time, deadline and terminal
result/error. `executionRuntime` is `local`, `cloud` or `cloud-then-local`.
`cloud.fallback` retains its server timestamp and bounded, redacted reason.
`stageDigest.ts` includes the optional runtime; `store.ts` validates it and the
receipt. Draft copies, role overrides and bound attempt definitions retain and
validate the same stage contract. `controllerPass.ts` indexes the next poll and
deadline so waiting cloud work does not trigger a whole-store scan.

Submission and polls run in bounded controller jobs outside the lane mutation
lease. Delays grow from two seconds to thirty seconds. A persisted deadline spans
restarts: thirty minutes from admission, replaced by the observation limit once a
task receipt arrives (see "How long a task is observed"). Ordered input
submission uses the remaining stage budget; jobs that poll or read results have
an additional thirty second deadline.
The diff export of a finished turn has its own limits (see below).
The Viewer tick never sleeps waiting for cloud work. This change claims no
performance gain. The clean accepted head must match the published branch before
submission and completion. Internal, released or moved lanes fail. A first Cloud stage publishes the
accepted base through the existing publication journal before remote checkout.

### Continuing a stage that ended partial

A Cloud builder that returns a fail verdict stores its validated diff in the
attempt's private artifacts. The checkout stays clean and the remote branch
stays on its previous head. A direct retry can start from that clean checkout.
To continue from partial work instead, the seat can publish a commit explicitly.

1. Review the saved patch under the lane's `cloud` artifact directory. Match its
   SHA-256 digest to `cloud.patch.digest` and check that the clean worktree is at
   `cloud.headSha`. Apply it with `git apply --index -- <patch>`, verify that
   `git write-tree` matches `cloud.patch.tree`, then commit the staged work and
   leave the checkout clean.
2. Call `pipeline_action` `publish` with `acceptedSha` set to that worktree HEAD.
   The lane's creator, its project's seat or the operator may ask. The lane must
   be parked on a read-write stage attempt that did not pass; the HEAD must equal
   the SHA and descend from the accepted head; the worktree must have no
   uncommitted change. A read-only stage can settle only on the accepted head, so
   its lane refuses the request before anything is submitted. The head goes through the same publication gate as any other (a fast
   forward only, privacy and the repository's pre-push checks) and the request
   is journaled as not accepted or reviewed. While the parked attempt still owns
   its Cloud execution (a task that was not collected, for example after the time
   limit, or a submission whose outcome is unknown) the request answers 409: that
   work is bound to the head it started from and can no longer be collected once
   the remote branch moves. The refusal names the way on, which depends on what
   `retry-stage` would do next:
   - A task on the runtime that owns it: run `retry-stage` first, with the lane
     worktree on that head, so the original task is collected. When it cannot be
     collected any more, give it up with `override-stage` to another runtime and
     then `retry-stage`, or, for a finished Codex Cloud turn with no saved diff,
     with `resolve-decision`, which starts the next attempt itself (see "Leaving cloud custody").
   - A task whose stage was moved to another runtime: `retry-stage` now abandons
     the task, ignores its result and starts a new attempt there. To collect it,
     return the stage to its original runtime with `override-stage` first.
   - A Codex Cloud submission that returned no task id: Delegatus cannot look it
     up, and `retry-stage` refuses it on every runtime. Look in Codex Cloud for a
     task started from that head and commit any work needed from it in the lane
     worktree. Then `skip-stage` accepts the committed head without a verdict and
     leaves the stage, or `close` ends the lane.
   - A Claude Cloud submission with an unknown outcome gets one lookup. While it
     is unspent, `retry-stage` makes it. Afterwards `resolve-decision` gives the
     submission up; so does `retry-stage` once the stage was moved to local.

   The requester's right to publish is checked again when the request is
   recorded, so a creator replaced during the Git checks publishes nothing.
3. When the publication has succeeded, call `retry-stage`. If a refusal or a
   cancelled reservation requires a fresh owner decision, read `get_pipeline`
   with `publicationRetrySha` set to the full clean HEAD. Repeat `publish`
   with the same SHA as `acceptedSha` and the returned `publicationRetryChallenge`.
   After divergence, fetch and merge the remote branch into the refused work
   first, then request the challenge for the merge. If you return to an earlier
   published head and a later attempt fails, request a challenge for that
   attempt's new commit on top of the published head. The approval requirement
   survives the reset. Each challenge binds the attempt and the exact SHA.
   While a push is pending or running,
   `retry-stage` and `resolve-decision` answer 409, because replacing the parked
   attempt would cancel the push. Call `override-stage` before `publish` or after
   the publication has settled: between the two it cancels the push, and the head
   has to be published again. The new Cloud attempt starts from the published
   head and records `cloud.continuedFrom`.

The publication changes custody of a head and nothing else. `lastPassedCommit`,
the attempt's fail verdict and the parked state stay as they were, and the head
is recorded on that attempt as `headContinuation` (SHA, the accepted head it was
built on, time, requester kind and the reason the stage was parked). A second
request for the same attempt keeps the head the remote already holds under
`published`: when the remote refuses the new one, resetting the lane worktree to
the published head and `retry-stage` still continue from it. A push can land and
still be recorded as failed because its reply was lost, so a request that follows
an unconfirmed one reads the remote branch first and keeps the head found there.
When the remote cannot be read, that request answers 409 and changes nothing;
repeat it when the remote answers. While the
push runs the lane says so; when it settles, also after a Viewer restart, the
lane shows its own reason again, and a push that did not land names its cause
first. Asking again retries it. When another lane takes the branch over before
the push starts, the request ends there and the old lane can be retried or
answered; it no longer owns the branch, so it cannot publish.

Nothing downstream treats the published head as accepted. A continued fixer that
fails again parks again: finding the lane still on the head it started from is
not work to review. A draft pull request leaves draft only when its published
head is the accepted one. A later pass still commits on top of the head and is
accepted and reviewed on its own verdict.

If the worktree no longer contains the published head, the remote lane branch is
ahead of it and no other head can be published by fast forward. A Cloud retry and
a new publication both refuse and name the way back: reset the lane worktree to
the published head, then `retry-stage`. A passed stage keeps its own routes (a
parked passed stage in committing accepts a moved head; a refused push accepts
its clean head).

The existing verdict parser and settlement path normalize findings and handle
pass, fail, decision requests and fail edges into local or Cloud fix stages.
Confirmed failed Codex Cloud turns, missing environments, Cloud limits and
exhausted availability retries stop with the original reason. Running locally
requires an explicit runtime override. Claude Cloud retains its existing visible
fallback to the same stage locally once.
A failed read of a task retries with the receipt under a durable limit of three
consecutive failures, after 30 seconds and then two minutes. Before a receipt, a
retryable failure waits two and then four seconds under the same limit.
Exhausted reads and a reached limit park with the original receipt; they never
authorize local execution.
A poll confirms failure only for a provider turn marked failed or interrupted,
with an absent error or an error object containing a nonempty message. An error
on another status or a malformed error parks with the receipt. A confirmed failed
poll stores `failureConfirmed`; a legacy eligibility flag without that proof
cannot release a known task. An explicit retry reconciles an unresolved receipt
under a fresh observation budget without submitting another turn. A completed
result rejected for its missing or contradictory verdict permits a fresh attempt
using the current stage definition and an eligible account, including a local runtime override; the old
attempt retains its receipt. Expiry before submission stops Codex Cloud; Claude
Cloud can fall back. A persisted fallback marker prevents a restarted controller
from resubmitting a retained local attempt to Cloud.
Model, receipt, authority, patch and custody failures retain their refusal. Interrupted
submission with no receipt refuses automatic resubmission because its outcome is
unknown. `submissionUnresolved` preserves that custody when an interrupted
submission parks; a confirmed pre-turn refusal clears it. Legacy records with their account stored only on the attempt retain the same
custody; reconciliation copies that account into the Cloud receipt before
settlement or a Claude fallback. A receipt resumes polling after restart. Superseded replies cannot
replace another receipt or advance a paused lane. Delivery takeover can clear the
old lane's active publication claim without advancing its old epoch; cloud jobs
also fence the owner, active flag, publication policy and disposition, and the
controller refuses later polling or settlement after that withdrawal.
Clearing or changing the project environment setting also withdraws authority
before another remote effect. A known submission receipt can still be retained
for inspection; the attempt fails instead of polling or accepting a verdict.

Writable results pass through `cloudStagePatch.ts`. It stores the patch and a
SHA-256 receipt outside the worktree and computes the expected tree in a private
index. Application first uses the local launch path's prior-writer fence,
including its bounded stop, wait and park sequence. An earlier surviving writer
keeps the patch unapplied and unaccepted. Application then requires the accepted
head and an unchanged lane index and worktree. The applying intent is persisted before `git apply --index`. After an
interruption, the exact expected index tree and matching worktree prove that the
apply landed; a partial apply or unrelated edit refuses recovery and preserves
the files. The normal stage settlement then commits with hooks and publishes
through its existing custody path. A failed hook preserves the lane's refusal.

`src/lib/pipelines/cloudStage.test.ts` covers the transport contract and durable
record validation. `src/lib/pipelines/cloudHostedClient.test.ts` uses a fake
socket and fake auth/catalog to exercise hosted launch, status, final-message
reads, identity guards, permission handling, aborts and chunk checksums.
`src/lib/pipelines/engine.cloud.test.ts` uses only fake
transports to check arguments, model fidelity, polling, real-process restart
receipts, races, verdicts and errors. It also uses real Git repositories,
pre-commit hooks and bare remotes for Cloud builder/fix settlement.
`cloudStagePatch.test.ts` checks refusal paths and fresh-process apply recovery. `src/app/api/projects/settings/route.test.ts`
checks setting persistence, defaults and authority refusals. No live cloud task
or account credential is needed for these checks.

`evidence/cloud-stage-runtime.json` records the verification commands, source
fingerprints, explicit importer paths, raw check exit codes and repeated
whole-file observations on the implementation and its starting revision.

## How long a task is observed (#4773)

A cloud turn that is still running is not a reason to park. The receipt of a
submitted task moves `cloud.deadlineAt` to the observation limit, for Codex Cloud
tasks and Claude Cloud sessions and for readers and writers alike. The default is
`CLOUD_TURN_LIMIT_MS`, four hours. Preparation and submission keep the thirty
minute budget for both providers.

A stage may name its own limit in `cloudLimitMinutes`, from 10 to 1440 minutes.
`create_pipeline`, `add-stage` and `override-stage` take it, null returns to the
default, a value outside the bounds is refused with the field named, and a local
run ignores it. An attempt binds the limit with the rest of its stage
definition, so `override-stage` applies from the next attempt. `retry-stage` of
a held task grants the stage's current limit to that task. The attempt records
the minutes it was granted in `cloud.limitMinutes`.

The limit decides only what a "still running" answer means. A task with a
receipt is read once more however late, so a turn that completed while the
Viewer was down, or during the read that crossed the limit, is collected, and a
provider failure keeps its own reason. A "still running" answer at or after the
limit parks the lane with the limit's time, the task or session id and the fact
that the remote turn may still be running. No second task is submitted.

A failed read of a held task says nothing about the turn. This holds for Codex
Cloud and Claude Cloud alike (#5435). A provider or network outage (including a
failed handshake), the job's own read timeout, a session deadline and a conflict
in this controller's own store (`controller snapshot changed`, or a busy state
file) are retried on the same attempt and task, after 30 seconds and then two
minutes; the third consecutive failure parks with its reason. A successful read
clears the count. None of these submits a second task. A store conflict before
the submission is dispatched retries it under the same three-failure limit; an
interrupted Claude submission with no receipt stays unresolved as before. A
snapshot that moves while a saved diff is applied defers the apply to the next
pass.

The stage read reports `remoteTurn` for an unsettled cloud attempt with a task:
`state`, the provider's last answer (`pending`, `completed` or `failed`);
`readAt`, when it was read; `limitAt`, when the observation ends; and
`limitMinutes`, the limit in force. A running turn has a recent `readAt`. An old
or missing one means the reads are not getting through. For a cloud stage it also
reports `cloudLimit`: the minutes the next attempt takes and whether the stage or
the default set them.

**Stored records and going back.** A lane without `cloudLimitMinutes` reads as
before, and an attempt already running keeps its stored deadline; it has no
`limitMinutes`, so its read gives `limitAt` alone. The version before this one
reads a lane that has the new fields and keeps them when it saves its own
progress. It ignores them: a running attempt keeps the deadline already stored,
a new attempt or `retry-stage` takes that version's budgets (30 minutes for a
Claude reader, 90 for a Claude writer, 4 hours for Codex Cloud), and a structural
graph edit (`add-stage`, `reorder-stage`, `remove-stage`) rewrites the stages
without `cloudLimitMinutes`, which then has to be set again. After going back and
forward again, `limitMinutes` can name the earlier grant while `limitAt` holds the
deadline in force.

## Deferred registry connect and execution identity

A ready ASB configuration can create a thread whose runtime environment has not
connected yet. `thread/start` uses `deferredEnvironment: true`; the first
`command/exec` can answer RPC `-32602` with registry HTTP 409 and the provider's
`environment_offline` cause. Before the lane checkout, the client retries only
that confirmed no-effect refusal on the same thread and environment, at most
40 waits of three seconds, under the persisted stage deadline. Unknown 409s,
transport loss, executed commands and model turns are never retried by this loop.
The [manual verification](../verification/codex-cloud-connect.md) records the
provider reproduction and one completed Cloud turn.

An exhausted offline connect, another registry 409, or a disappearing
configuration invalidates the exact prepared binding. Saved readiness becomes
`unavailable` with its cause and a 30-minute cooldown. A late reply checks the
binding revision, principal, selection and account credential version; it cannot
invalidate a successor binding. Routine preparation can validate it again after
the cooldown. New Codex Cloud failures never start a local stage automatically.
A saved local-fallback intent from an earlier version can still resume visibly.
Claude Cloud retains its existing fallback policy.

`list_pipelines`, compact/full `get_pipeline`, stage reads and stage report
acknowledgements expose `execution`: `requestedRuntime`, `executionRuntime` and
`reason`. `executionRuntime` is `local`, `cloud`, `not-executed`, `unknown`, or
`local-after-cloud-failure` for retained fallbacks. A pass remains visible beside
its actual execution place and failure reason. A receiptless unresolved
submission reports `unknown`; a legacy failed submission without explicit
no-work proof also remains `unknown`. The board labels a retained
fallback as local after a Cloud failure, including the cause in the stage pane.

## Saving a finished turn's diff (#4797)

A Codex Cloud builder's work exists only in its hosted container until the diff
is exported, and the container does not outlive the turn for long. The thread
record cannot replace it: agents edit through shell commands, which the record
holds as `commandExecution` text, and three live threads held no `fileChange`
item among 495, 924 and 278 items. Recorded commands are never replayed.

So the diff is saved as soon as the turn is terminal (completed, failed or
interrupted). `saveCloudDiff` exports it, `prepareCloudPatch` verifies it against
the accepted head, and `cloud.patch` records its digest and tree. It is written
once per task and head. Saving applies and commits nothing.

| How the turn's end is reached | Who saves |
| --- | --- |
| The running stage polls it | The stage job, before it reads the final message, so a refusal there cannot lose the diff |
| The stage wait limit passed, the lane is parked for any reason, or it is paused | The held-task watcher, on each controller visit to the lane |
| Delegatus restarted | Either of the above, from the durable receipt and `cloud.save` |

The watcher serves only the current attempt of a `paused` or `needs_decision`
lane that still owns its task: not closed, not hidden, not abandoned, with its
account still in the project pool. It watches until 24 hours after the stage
wait limit.

**Time limits.** The export's duration grows with the patch: a measured live
export of 132 KB took 31 s, 28 s of it in 44 sequential reads of 3,072 bytes.
Compression and larger chunks reduce the reads. Each step (the setup, then every
chunk) has 3 minutes and the deadline restarts when a chunk arrives; one export
has a 60 minute ceiling; a container command has 2 minutes.

**Waiting for a slot.** Four jobs export at once, running stages and the
held-task watcher together. A running stage whose turn has ended and finds the
slots taken keeps that answer in `cloud.observed`, and reads the turn again only
in a job that holds a slot.

**Failures.** `cloud.save` keeps the failure count, the next time due, whether
the turn is known to have completed and, once watching stops, why. An outage or a
timeout is retried with backoff up to 5 minutes. While a completed turn's export
is outstanding the lane stays `running` past the stage wait limit, and its state
detail says so. Watching stops after five consecutive `environment_offline`
refusals, or five refusals that are not outages. The lane then parks with a refusal that
names the task.

**Collecting.** `retry-stage` or `resume` uses a saved diff without touching the
container. `readFinalMessage` reads the thread record; its one container use is
the head check, which an offline container skips. Applying keeps its existing
guards. The stage read reports `diffSaved` for a saved, unapplied diff.

A turn whose submission was interrupted before a task id was recorded cannot be
observed, and Claude Cloud keeps its own export in the session transcript; the
watcher does not apply to it.

### Leaving cloud custody

A task that has an id keeps custody for the runtime that owns it. After
`override-stage` moves the stage to another runtime, `retry-stage` records the
old task as abandoned (`cloud.submissionAbandoned`, shown as `custodyReleased`
in the stage read) and starts attempt N+1 on the stage's current runtime. The
remote task is never polled again and its result is ignored. Without an
override, `retry-stage` keeps collecting from the original task.

**Giving up an uncollectable Codex Cloud task on its own runtime (#5666).** A
writer's task whose turn has ended but whose diff can no longer be collected
would otherwise be reattached by every `retry-stage`, so an edit to the stage
never runs. `resolve-decision` gives it up when all of these hold:

- the lane is parked (`needs_decision`) on the attempt that owns the task, and
  the stage still names Codex Cloud;
- the last observation says the turn ended, and no later one says it is pending;
- no verified diff is saved on the record or kept on this machine;
- no incomplete legacy record may already be applied to the worktree;
- the export ended without a diff (`cloud.save.ended`: the container stayed
  offline, the export was refused five times or the reviewed head moved);
- no remote action or publication is pending, and the lane still owns its
  delivery branch;
- no collection is running, here or in another process.

The creator, the project's current seat or the operator, with a proven identity,
sends the reason in `answer` with `expectedStageId`, `expectedAttempt`,
`expectedRevision` and a `clientRequestId`. One write records the reason, sets
`cloud.submissionAbandoned` on attempt N and reserves attempt N+1 from the
current stage definition. No second request is needed. A `retry-stage` sent
before the release can arrive after attempt N+1 has parked, so from then on a
retry that would start more work on that stage needs `expectedStageId` and
`expectedAttempt` supplied by the caller; the MCP `stageId` shorthand does not
fill the attempt in there. Re-collecting a held task needs neither. A repeated
decision with a different `repeatReason` is refused. The old attempt keeps its task, stored result
and export error, and nothing it produces is applied. A repeated request with
the same `clientRequestId` answers from the record.

A turn still running, an export still being retried, an unknown submission and
a read-only task stay held. `override-stage` to another runtime followed by
`retry-stage` remains the way to give those up where `retry-stage` allows it,
and it loses the changes of the old task.

A collection read that finds the turn running again, or cannot tell that it
ended, takes back the earlier terminal answer and counts as no export refusal.
While a finished turn's export is outstanding, leave the lane parked: the
background watcher either saves the diff or ends the export. It reads a task for
24 hours past its deadline; after that, `retry-stage` renews the collection of
the same task, with no new submission. A `retry-stage`
keeps the export's refusal count. An outage never ends an export. The collector
and the release share a per-lane kernel lock (`cloud-collect.lock` in the lane's
artifacts), so an MCP action cannot release a task the Viewer is reading.

A held attempt is also named where the difference matters: a refused
`resolve-decision` says what `retry-stage` does with it, and the receipt of an
`override-stage` that keeps Codex Cloud says the held attempt will not run the
edit.
