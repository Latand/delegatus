# Stage launch custody refusal: proven non-dispatch and retry

A stage launch can lose the agent registry's write lock while it records its
setup custody. Today such a launch either parks with a refusal that retry-stage
repeats, or stays `starting` with nothing an operator can stop. This design
makes the engine prove that such a launch never dispatched, retire it itself,
and let retry-stage start a fresh attempt. It also retries the refused custody
write in place, so a short hold on the lock no longer fails the launch.

## Requirement

On 2026-11-28 the project seat recorded board task `b987106e`. Stage launches
were failing with the delivery record's write-lock refusal at
`spawn.setup-custody`. After that, retry-stage refused the stage, and stopping
the stage's agent found no conversation to stop. The only way forward was a
manual workaround. The same day the operator directed that lanes must keep
moving without manual workarounds. The pinned acceptance, paraphrased:

- **A.** A launch that failed at `spawn.setup-custody`, or failed anywhere
  before dispatch with no conversation, no host and no first message, is
  provably non-executed. The engine retires its receipt itself, and retry-stage,
  with or without a launch id, starts a fresh attempt. A launch that may have
  dispatched keeps today's refusal.
- **B.** "Still starting" cannot persist; the attempt settles as failed before
  dispatch.
- **C.** If it is cheap and safe, prevent the common trigger: the next launch
  waits for the lock or retries it.
- **D.** Regressions drive the real engine path in isolated state: a launch
  fails on the write lock right after a stage completes; retry-stage with and
  without a launch id starts a new attempt; a launch with first-message
  evidence is still refused; each is red on the base and green on the head.
- **E.** Public text names no people, accounts, hosts or private paths.

The requirement asks for A, B and D outright, so the default answer of "do not
build" does not hold for them. C is conditional; the chosen form below is a
one-condition change to an existing, tested mechanism, which meets "cheap and
safe". Everything beyond that is listed under Deferred.

## Investigation

This document cites `main` at `6d222256c`, which equalled `origin/main` when it
was read; every line number is from that commit. Release records name
`c38535d4` and the later `d71998f9` as the serving releases in this period.
Both are ancestors of the cited commit.

- `d71998f9` matches the cited commit in every cited file, except
  `src/lib/agent/registry.ts`, which since gained unrelated deploy-grant code.
- `c38535d4` predates #4563 (`94ec19cca`). Its cleanup confirmation refused
  only an executing setup with no recorded process, and it had no
  `execProcessRecorded` flag.
- Both releases carry, with the same text, every mechanism this design changes:
  the pipeline exclusion from the custody replay, the rethrow after an
  unconfirmed cleanup, the engine's refusal of executing setups and its
  4,096-event window, and both retry-stage refusals.

Cases 1 and 2 carry no `execProcessRecorded` flag. Under the current rule their
two distinct recorded identities still count as complete exec evidence.

Evidence came from read-only, immutable SQLite opens of the agent registry, the
runtime journal and the pipeline store, and from the Viewer's MCP read tools for
the pipeline records. Process ids, accounts and paths stay out of this document.

### Four occurrences

| Case | Launch | Engine | Context | Receipt created (UTC) | Failed (UTC) | Failed by | Setup custody at failure | Admission owner |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `575885c7` | Claude | operator restart of a stage, attempt 4 | 2026-11-26 15:29:40.7 | 15:29:49.7 | spawn failure path | executing, permit granted, two recorded identities, cleanup confirmed | released |
| 2 | `f051ad0c` | Codex | 9.9 s after the previous review attempt completed | 2026-11-28 10:39:44.8 | 10:39:51.5 | spawn failure path | same shape as case 1 | released |
| 3 | `b40aa981` | Codex | first stage of a lane | 2026-11-28 13:15:21.6 | 13:20:53.7 | starting-receipt recovery, 5.5 min later | executing, permit granted, no recorded process, cleanup unconfirmed | retained |
| 4 | `f6aa59b5` | Codex | 5.6 s after the previous review attempt completed | 2026-11-28 20:52:34.9 | 20:58:14.5 | starting-receipt recovery, 5.7 min later | executing, permit granted, one recorded waiter, cleanup unconfirmed | retained |

Every receipt carries the exact error
`the delivery record's write lock is held by another writer (spawn.setup-custody)`
and has no session key, pane, verified host or artifact path. None has a
conversation row.

The runtime journal keeps a rolling tail of 20,000 events. In the case 4 window
it advanced about 816 events per 10 minutes. The launch operations of cases 1
and 2 have been pruned. Case 4's launch operation is retained with status
`failed`. No `spawn_message_<launch>` operation exists for cases 3 or 4.

Case 1's attempt records one spawn call, no retired launches and no automatic
writer retry. Its error is the retry-stage refusal quoted below, and its
admission budget records the custody refusal as its last writer failure. Its
lane is still parked. The lanes of cases 3 and 4 were later closed, and their
attempts read `stage launch never started: pipeline closed`.

## Trace

### Where the launch takes the lock

`recordStructuredHostSetup` and `recordStructuredHostSetupWaiter`
(`src/lib/agent/registry.ts:8950-8998`) write setup custody through
`deliveryWriteNow` (`registry.ts:6877`) under the label `spawn.setup-custody`.
On SQLite that is `tryWriter` (`src/lib/agent/sqliteRegistryStore.ts:6435`):
`tryBeginWrite` (`sqliteRegistryStore.ts:6453-6458`) sets `busy_timeout = 0`
and makes one `BEGIN IMMEDIATE` attempt. It also refuses if the connection is
already inside a transaction. A refusal throws
`RegistryWriterBusyError("spawn.setup-custody")` (`registry.ts:8976`, `8997`)
before any mutation.

A managed launch reaches that writer at up to five custody seats, through the
ports installed by `withStructuredSetupCustody`
(`src/lib/runtime/structuredSpawn.ts:3717-3725`,
`src/lib/runtime/structuredSetupCustody.ts`):

| Seat | Call | Effect when it lands |
| --- | --- | --- |
| early permit | `agentSignalSandbox.ts:61` `beforeStructuredSetupExecOffLoop()` | phase `executing`, `execPermitGranted`, before any process exists |
| waiter retain | `nativeWaitOwner.ts:115`, `codexSocketTransport.ts:252` | appends the waiter identity |
| exec gate | `nativeWaitOwner.ts:117`, `codexSocketTransport.ts:254` | rewrites the permit; then `start.json` lets the waiter start the engine |
| engine record | `agentSignalSandbox.ts:474`, `505`, `521`; injected spawns at `65` | appends the engine identity and sets `execProcessRecorded` |
| host health | `structuredSpawn.ts:3729-3733`, called at `3772` | re-records the health pid (deduplicated, still a write) |

The early permit write marks every managed setup `executing` before its first
process exists. Every later refusal therefore reads as a post-exec refusal.

*Since #5115 each custody write has its own 5 s deadline from its first
refusal, before and after exec alike. The limits quoted in this record describe
the code at the time.*

All five seats go through `writeSetupCustodyOffLoop`
(`structuredSpawn.ts:3676-3716`). It replays a refused custody write with a
bounded backoff (25 ms doubling to 250 ms; 5 s before exec, 2 s after). That
replay excludes pipeline stages (`structuredSpawn.ts:3698-3699`):

```ts
if (pipelineMember || !(error instanceof RegistryWriterBusyError)
  || error.label !== "spawn.setup-custody") throw error;
```

`pipelineMember` is computed at `structuredSpawn.ts:3663`. A pipeline launch
therefore fails on the first refused `BEGIN IMMEDIATE`, however briefly the
lock was held.

### Who else holds it

The record does not name the holder. Both custody throws construct the error
without the holder detail that `writerHolderDetail` (`registry.ts:8311`)
supplies to waiting writers. The holder sidecar kept by `registryWriter.ts` is
ephemeral, and the serving container's logs for these windows are gone. Any
other connection with an open write transaction on the registry file causes
the refusal, in the Viewer or in another process that opens the same registry,
such as the runtime host (`src/runtime-host/main.ts:26`) or an agent's Viewer
MCP server (`src/lib/mcp/bindings.ts:98`).

Timing after a completed stage is not necessary for the refusal. Cases 2 and 4
launched seconds after the previous stage completed, which fits the seat's
observation. Case 1 was an operator restart and case 3 was the first stage of
its lane. The fix below therefore does not depend on identifying the holder.

### What the failure records

The spawn failure path (`structuredSpawn.ts:4028-4170`) marks the runtime
operation failed (`4079`), then makes a waiting cleanup write
(`spawn.setup-cleanup`, `4097-4107`). That write calls
`confirmStructuredHostSetupCleanup` (`registry.ts:9000-9012`), which returns
false when `missingSetupProcess` holds (`registry.ts:2357-2360`): the setup is
executing or permitted, and its recorded processes do not prove where exec
went (`setupHasExecProcessEvidence`, `registry.ts:2366-2374`).

- **Cases 1 and 2.** The refusal came after both identities were recorded. The
  cleanup write confirmed, `failSpawnOffLoop` (`4160`) failed the receipt, and
  the `finally` block (`4178-4192`) released the admission owner.
- **Cases 3 and 4.** The refusal came at the waiter retain (case 3) or at the
  exec gate or engine record (case 4). With phase `executing` and no engine
  evidence, the confirmation cannot succeed. `structuredSpawn.ts:4112` then
  rethrows without failing the receipt:

  ```ts
  if (cleanupError !== null && !transcriptFailureMustSettle) throw error;
  ```

  The `finally` block keeps the admission owner, because neither
  `setupCleanupConfirmed` nor `neverExecuted` holds. The receipt stays
  `starting` until the starting-receipt recovery (`structuredSpawn.ts:2276-2300`)
  fails it after `STALE_STRUCTURED_SPAWN_TIMEOUT_MS`, five minutes
  (`structuredSpawn.ts:1120`). That recovery copies the operation's failure
  reason and leaves the owner and the unconfirmed custody in place.

Both readings of case 4 leave the same record. If the exec gate refused, the
waiter never received `start.json`: `abortLaunch` (`nativeWaitOwner.ts:141-145`)
kills a waiter that has no permit, and the Codex socket path does the same when
`permitted` is false (`codexSocketTransport.ts:270-281`). If the engine record
refused, an engine existed and was never recorded. The spawn call knows which
one happened, but that knowledge lives only in memory, so the registry cannot
tell the two apart.

### Why the engine does not retire it

The launch loop sees a failed receipt with a pre-publication failure
(`src/lib/pipelines/engine.ts:9274-9277`) and calls `deferRetiredLaunchRetry`
(`engine.ts:9302`). Its `safeToReplace` (`engine.ts:13093-13102`) asks the
`unpublishedLaunchRetrySafe` port (`engine.ts:2423-2501`). For a writer refusal
that port returns false in all four cases:

- `engine.ts:2457` refuses any setup with `execPermitGranted` or phase
  `executing`, even when cleanup is confirmed and every process is dead. This
  rejects cases 1 and 2.
- `engine.ts:2452` needs the launch operation, or the `preHostWriterRefusal`
  marker (`2448`), which only pre-host writers set. `engine.ts:2474` and `2495`
  need the launch's admission event within the last 4,096 journal events. Once
  the journal tail moves past the launch, no proof can pass again.
- Cases 3 and 4 also fail the `cleanupConfirmed` check (`2456`) and the
  live-owner check (`2459`).

`safeToReplace` returning false makes `deferRetiredLaunchRetry` answer
`"delivered"`. The loop then parks with `unverifiedLaunchRetryRefusal`
(`engine.ts:9307`, `13240-13246`). For case 1 that is:
`…(spawn.setup-custody); original launch and first-message journal evidence do
not prove a safe replacement; use retry-stage with the original launch ID after
registry and journal reads recover`.

### Why retry-stage refuses

Retry-stage evaluates `boundSpawnRetry` (`engine.ts:18461-18468`). A parked
pre-publication failure qualifies, and `unreservedStageRetryRefusal`
(`engine.ts:3176`) runs, both with and without a launch id. It marks the
custody failure as needing journal proof (`3308`) and asks the same
`unpublishedLaunchRetrySafe` port (`3318`). When that answers false, the receipt
is not `safelyRetired` (`3331`) and the refusal is (`3341`):

> stage launch recovery cannot prove no dispatch began: a reserved receipt is
> not recorded on the attempt as safely retired; reconcile original operation
> `spawn_message_<launch>` …

While a receipt is still `starting` (cases 3 and 4 during their first five
minutes), `boundSpawnRetry` does not apply. The receipt retry path's
`validateRetryReceipt` (`engine.ts:18762-18812`) answers (`18809`):

> the clicked launch is still starting; retry was cancelled. Stop the stage's
> agent, then retry the stage

### Why stopping the agent finds no conversation

`conversation_action kill` resolves the conversation id through
`registry.conversation` and answers `viewer conversation is unknown` when that
lookup is empty (`src/lib/conversation/actions.ts:109`). The conversation row is
created when the launch's identity is staged (`stageStructuredSpawn`,
`registry.ts:9503`, through `settleSpawnInFile`). None of these launches
reached staging, so no conversation exists to stop. The advice in the second
refusal cannot be followed.

## Why a failed, unstaged launch cannot have dispatched

The proof relies on the code's structure and on facts the registry keeps
durably.

1. **The first message needs a staged identity.** All three sites that enqueue
   `spawn_message_<launch>` pass the staged artifact path:
   `structuredSpawn.ts:2436-2440` (`recoverPendingStructuredSpawnPass`),
   `2884-2888` (`defaultDeliverFirst`) and `3341-3342`
   (`recoverStagedStructuredLaunch`). The foreground launch reaches
   `continuation.deliver()` (`3914`) only after `stageStructuredSpawn` (`3782`).
2. **A failed receipt can never be staged.** `settleSpawnInFile` returns a
   conflict for a `failed` or `conflicted` receipt (`registry.ts:9251`), and
   `finalizeStructuredSpawn` does the same (`registry.ts:9520`).
3. **The prompt is never on the command line.** Claude runs
   `-p --input-format stream-json` and reads its prompt from stdin
   (`claudeStreamBrokerHost.ts:1268`). Codex runs `app-server` and receives
   turns as requests (`codexAppServerHost.ts:1674`). An engine process that
   started and then died before staging received no prompt.
4. **No host remains.** Confirmed cleanup with complete exec evidence, every
   recorded identity dead, and a released or dead admission owner mean that no
   engine from this launch is running or can later be addressed.

A receipt that is failed and has no key, artifact path, pane, verified host or
conversation row was never staged and cannot be staged later. With complete,
confirmed setup custody, it meets A's definition of non-executed: no
conversation, no host and no first message. The pruned journal adds nothing to
that proof. The retained journal tail can still contradict it, and the design
keeps that check.

## Options

### C: the common trigger

| Option | Gain | Cost |
| --- | --- | --- |
| C1. Drop `pipelineMember` from the replay condition (`structuredSpawn.ts:3698`) | One condition. Pipeline launches get the bounded in-place replay that #3998 and #4060 built and tested for other launches. Only the refused write replays; no host is recreated and no message is resent. | Up to 5 s (pre-exec) or 2 s (post-exec) of extra wait under contention, inside the existing admission and setup deadlines. |
| C2. Wait before launching until the writer is quiet after a stage settles | Targets the observed timing. | The holder is unknown and the lock can be taken between the check and the write. Cases 1 and 3 had no preceding stage. Every launch gets slower. |
| C3. Make custody writes block on the lock | Simple to state. | The exec boundary writes are non-waiting on purpose (`registry.ts:8948-8949`). The asynchronous replay of C1 already provides the bounded wait. |
| C4. Longer replay budgets | Covers longer holds. | Not supported by any occurrence; deferred. |

**Choice: C1.** It answers the brief's question directly: the next launch
retries the lock in place. The collision happens at the custody write itself,
and a replay at that moment covers it; a wait before the launch cannot observe
that moment.

### B: settling the launch

| Option | Gain | Cost |
| --- | --- | --- |
| B1. Record what the failure path knows, then always fail the receipt | Closes cases 3 and 4 with complete evidence. Writes go through the existing waiting cleanup write. | A new identity list on `hostSetup` and one new custody port. |
| B2. Remove or move the early permit write (`agentSignalSandbox.ts:61`) | Waiter-seat refusals would read as pre-exec. | Changes the meaning of `executing` for about ten reader files. An engine-record refusal stays ambiguous, so B1's refused-identity record is still needed. |
| B3. Fail the receipt without new evidence | Removes "still starting". | The engine can never prove cases 3 and 4 non-executed, so A stays unmet for them. |

**Choice: B1, with B3 as its fallback** when evidence stays incomplete.

### A: the engine's proof

| Option | Gain | Cost |
| --- | --- | --- |
| A1. A shared predicate over durable receipt facts, accepted as a durable proof for setup-custody refusals | Survives journal compaction. Covers already-parked receipts such as case 1 without a migration. One decision for the automatic and the manual retry. | Relaxes `engine.ts:2457`; the safety argument above must hold. |
| A2. A new durable marker written at failure, like `preHostWriterRefusal` | Mirrors an existing pattern. | Needs another write at the moment the lock is contended. Does not cover existing receipts. Duplicates facts the receipt already holds. |
| A3. Widen the 4,096-event window or the journal retention | Small change. | Still fails once the tail moves past the launch; retention cannot grow without bound. |

**Choice: A1.**

## Design

### C. Retry the refused custody write in place

Remove `pipelineMember ||` from `structuredSpawn.ts:3698` and delete
`pipelineMember` (`3663`) if nothing else reads it. Update the comment at
`3695-3697`: the engine's retry budget still applies after the in-place budget
is spent. Budgets, backoff, `setupCustodyRetryMs` and the deadline checks at
`3685-3688` stay as they are.

### B. Always settle a fresh launch, with complete setup evidence

1. **Remember a refused identity.** When `writeSetupCustodyOffLoop` gives up
   on a write that carried an identity (`native`), it adds
   `{ identity, engine: !waiter }` to a list kept by the spawn call.
2. **Report a withheld start.** Add a synchronous, in-memory custody port,
   `startWithheld(identity)`, beside the existing ports
   (`structuredSetupCustody.ts`). It records into the spawn call's list; it
   makes no registry write. `abortLaunch` (`nativeWaitOwner.ts:141-176`)
   calls it for its waiter after the waiter is reaped, when this owner never
   wrote `start.json` (track that with an in-memory `permitted` flag, as the
   socket path does). The Codex socket path calls it after `closed` resolves in
   its `!permitted` branch (`codexSocketTransport.ts:270-281`). Both conditions
   are exact: the waiter starts an engine only after it finds `start.json`
   (`nativeWaitOwner.ts:35-39`), and only this owner writes it.
3. **Write both in the waiting cleanup write.** `confirmStructuredHostSetupCleanup`
   takes the two lists. Inside the same mutation it appends each refused
   identity exactly as the refused write would have, setting
   `execProcessRecorded` for an engine identity. It then records
   `hostSetup.startWithheld` for withheld waiters that are among the recorded
   processes, and confirms as today. `setupHasExecProcessEvidence`
   (`registry.ts:2366`) also returns true when every recorded process is a
   withheld waiter, because none of them can have started an engine.
   Normalization (`registry.ts:5014-5036`) accepts and preserves the new list.
4. **Fail and release in one waiting write.** For a fresh launch
   (`purpose === "launch"`, no key, no host, no adoption claim, host start
   settled), the failure path no longer rethrows at `structuredSpawn.ts:4112`
   when cleanup stays unconfirmed. When cleanup was confirmed, the failure
   write (`4152-4160`) also releases the admission owner in the same mutation, so a
   refused non-waiting release in `finally` (`4188`) cannot leave a live owner
   behind. When cleanup was not confirmed, the receipt still fails, with its
   custody, its processes and its owner kept. Readers that look for live setup
   processes keep seeing them, and the engine keeps refusing it.

A timed-out setup whose host start is still pending (`durableSetupTimedOut`
with `nativeSetupPending`) keeps its late handler (`structuredSpawn.ts:3745-3770`),
which already confirms cleanup and releases the owner.

Applied to the four occurrences: cases 1 and 2 already settle this way. Case 3
records the refused waiter plus its withheld start. Case 4 records its withheld
start, or the refused engine identity with `execProcessRecorded` if the refusal
was at the engine record. Each then confirms once its processes are dead,
fails, and releases its owner within the spawn call. No receipt from these
shapes is left `starting`.

### A. One proof for automatic and manual retry

Add an exported predicate to `registry.ts` and use it in both places that make
this decision:

```ts
/** Failed before staging, with setup custody that proves no engine remains. */
export function failedUnstagedLaunchSetup(receipt: SpawnReceipt): boolean
```

It holds when the receipt is `failed`, structured, a fresh launch, and has no
key, pane, verified host, artifact path or completion mode. Its artifact must
not be materialized, and its setup must have no adoption claim. If a setup
exists, it must be confirmed and `!missingSetupProcess(setup)`.
`failedLaunchSetupCanBeConfirmed` (`registry.ts:2398-2407`) reuses the
unstaged part of the same predicate.

In the writer-refusal branch of `unpublishedLaunchRetrySafe`
(`engine.ts:2453-2460`), replace the blanket refusal at `2457` with
`failedUnstagedLaunchSetup(before)`. Keep these checks: every recorded process
reads `dead`, the admission owner is absent or cannot run, and no conversation
row exists. When they all pass for a setup-custody refusal, set a durable-proof
flag with the same effect as `durablePreHostProof`:

- `2452` accepts a missing launch operation. A present launch operation must
  still belong to this receipt and read `failed` or `rejected`. A present
  `spawn_message_<launch>` operation still refuses.
- `2495` accepts a retained tail with no admission event. The tail scan still
  runs, and a `spawn_message` operation event or a turn event for the
  conversation still refuses.
- The delivery checks of the pre-host branch (`2465-2467`) apply: no held
  delivery, no delivery-operation owner and no conversation row. The
  held-delivery check at `2496-2500` and the receipt fence `current()` stay.

Both callers use this port and need no change of their own:

- **Automatic.** `deferRetiredLaunchRetry` (`engine.ts:13093-13102`) now claims
  the receipt, stops the stage agent, records it in `retiredLaunches`, sets
  `spawnWriterRetried` (`13201-13209`) and relaunches. A second custody refusal
  in the same attempt still parks with "one automatic writer retry"
  (`13089`, `controllerWaitParkDetail`).
- **Retry-stage.** `unreservedStageRetryRefusal` (`engine.ts:3318`) obtains
  `journalProof`, the receipt is `safelyRetired` (`3331`), and the reset
  (`commitRetryReset`, `engine.ts:18954`) starts a fresh attempt. With a
  launch id, `validateRetryReceipt` accepts the failed receipt (`18775`) and
  the same refusal check runs first (`18473`).

Case 1, parked today, becomes retryable after deployment with no repair: its
receipt is failed, unstaged, confirmed and ownerless, and has two distinct
recorded identities.

### Refusals that stay

- A `spawn_message_<launch>` operation, a held or possibly-arrived first-message
  delivery, or a turn event for the conversation in the retained tail.
- A recorded setup process that is alive or of unknown status, or a live
  admission owner.
- Unconfirmed custody, including a waiter-only setup with no withheld record
  (the existing `waiter-permitted` and `waiter-unconfirmed` cases).
- A staged launch: a key, artifact path, pane, verified host or conversation
  row.
- The SIGKILL setup cut (`unstartedStageProcessRefusal`,
  `interruptedLaunch.ts:24`). A killed Viewer wrote neither the refused
  identity nor the withheld start, so its permit stays ambiguous.

### A killed setup after the journal horizon

The runtime journal keeps a bounded tail, about four hours at the observed
rate. A lane parked on a SIGKILL setup cut (`interruptedLaunch.ts`) used to
need its launch operation in that tail: once compaction removed it,
`prepublicationStageJournalProof` answered false and retry-stage refused for
good. The proof now accepts a missing launch operation for the setup cut only
when the journal reports a non-zero retention floor, so compaction can explain
the absence. Everything else still applies. The registry proof
(`unstartedStageLaunchRefusal`) must hold before and after the read: no key,
artifact path, conversation row or delivery record, every recorded setup
process dead, no granted exec permit, and an executing phase only with the
sandbox UID-map failure. The failure text that names the cut comes from the
receipt or the parked attempt. Any session, turn or `spawn_message_<launch>`
event in the retained tail still refuses. A missing launch operation in a
journal that never compacted stays a refusal, because setup custody follows
runtime admission. The before-admission cut keeps its refusal after compaction.

## Shared-path inventory

These callers read the same setup evidence. Each one must be checked against the
changed `missingSetupProcess` and the new fields:

- `registry.ts:2406` — background confirmation of failed setups (reuses the predicate).
- `registry.ts:7837` — the deploy launch-setup census. With withheld waiters
  recorded, the background confirmation clears these rows; no separate change.
- `registry.ts:9006` — foreground confirmation.
- `interruptedLaunch.ts:39` — the SIGKILL cut; unchanged behaviour.
- `engine.ts:2453-2460` — the engine proof.
- Readers of `hostSetup.processes`, unaffected because B appends identities
  exactly as the refused write would have: `lifecycle/owners.ts:180`,
  `team/memberRevocation.ts:185`, `runtime/memberAdoptionRecovery.ts:34-43`,
  `runtime/temporaryDataProduction.ts:95`,
  `runtime/unregisteredAgentProcesses.ts:174`, `223`, `structuredSpawn.ts:1407`
  and the SQLite index predicate `sqliteRegistryStore.ts:498-506`.

The registry unit tests and the engine cases below cover these readers
through the shared evidence rule. Four inputs reach each decision: the shape the launch wrote; the
same pid recorded again with a different start token; a recorded identity whose
status reads unknown; and, for the engine proof, a journal read that fails. Each
runs again after the registry is closed and reopened, which is what a Viewer
restart does to these rows.

## Files to change

- `src/lib/runtime/structuredSpawn.ts` — C at `3663` and `3698`; B's lists in
  `writeSetupCustodyOffLoop`; B's settle at `4097-4112` and `4146-4163`.
- `src/lib/runtime/structuredSetupCustody.ts` — the `startWithheld` port.
- `src/lib/runtime/nativeWaitOwner.ts` — `permitted` flag; report after reap in `abortLaunch`.
- `src/lib/runtime/codexSocketTransport.ts` — report in the `!permitted` branch.
- `src/lib/agent/registry.ts` — `hostSetup.startWithheld` type (`427`) and
  normalization; `setupHasExecProcessEvidence`; the extended confirm; the
  owner release in the failure write; `failedUnstagedLaunchSetup`.
- `src/lib/pipelines/engine.ts` — the writer-refusal branch of
  `unpublishedLaunchRetrySafe`.
- Tests: `src/lib/pipelines/spawnCustodyRecovery.test.ts`,
  `src/lib/runtime/structuredSpawn.contention.test.ts`, and the registry
  unit tests for the new evidence rule.

## Regression tests (D)

### Harness

Both files already use the real stores. `sqliteRegistryFixture` creates a
private SQLite agent registry under the test's temporary root.
`registryLockHolder` is a separate Bun process that holds `BEGIN IMMEDIATE` on
that file; it is the only fixture server besides the in-process
`RuntimeJournal` at `<root>/runtime.sqlite`. The engine file drives
`tickPipelines`, `patchPipeline` and `drainStageActivations` with the
production ports from `defaultPipelinePorts({ spawnRecoveryClient })`, where the
client reads the in-process journal. Retry-stage goes through the existing
in-memory MCP client and loopback route (`connect`, `sdk.retry(explicit)`).

The test advances time through `setSystemTime` and `frozenWallClock`. The
in-place replay sleeps through `dependencies.sleep`, which records each delay.
The only mocked values are `crypto.randomUUID` (deterministic ids), the
injected `startHost` (its `health()` returns the helper's pid and `release()`
kills it) and `setupCustodyRetryMs` (a short budget). Helper processes are real
Bun children, so waiter reaping, `start.json` and identity status are real.

The engine-level cases replace today's hand-written receipt with the real spawn
layer: `executeSpawnRequest` → `spawnStructuredConversation` with the contention
file's `native-retained` and `socket-retained` hosts. Those hosts start real
waiters through `spawnManagedEngine` and the Codex socket transport. Move them
into a fixture module beside the contention test and import it from both
files.

Each case gives the base and the head the same events and faults: the same lane,
the same holder seat and duration, the same journal appends. Each asserts
counts of waiting, failed and completed work: spawn calls, host starts, first
messages sent, replay waits, receipts by state, and attempts by state.

### Engine path (`spawnCustodyRecovery.test.ts`)

| Test | Head | Base |
| --- | --- | --- |
| Two-stage lane; stage 1 reports; the holder takes the lock when stage 2's launch reaches the seat and holds past the budget. One run per seat: waiter retain, exec gate, engine record, host health. The holder is released before the automatic relaunch. | First receipt failed, cleanup confirmed, owner released, no conversation; `retiredLaunches` holds it; `spawnWriterRetried`; second launch completes: 2 spawn calls, 1 completed start, 1 first message. | Host-health seat parks with the `unverifiedLaunchRetryRefusal` text; the other seats leave the receipt `starting` and park with the raw error. |
| The holder outlasts both launches; the lane parks with "one automatic writer retry"; the holder is released; retry-stage without a launch id. | Fresh attempt `n+1` pending with no launch id; next tick completes it. | The `3341` refusal (host-health seat) or the "still starting" refusal. |
| Same, retry-stage with stage id and the parked launch id. | Same as above. | Same refusals. |
| Same park, then the journal appends more than 4,096 unrelated events and `compact` prunes the launch operation before retry-stage. | Fresh attempt. | Refused. |
| A first refusal at the host-health seat, with `retainFirstMessage` for the launch, or a `turn-started` event for its conversation, appended before the engine's next tick. | Automatic path parks; retry-stage refuses with today's text. | Same (guard; green on both). |
| Same park with a recorded helper left alive, or with a waiter-only setup and no withheld record. | Refused. | Refused (guard). |

The existing variants of "MCP retry-stage reconciles a stuck replacement" keep
their expectations, including `waiter-permitted`, `waiter-unconfirmed`,
`legacy-waiter`, `live-setup-process` and the killed-setup cuts.

### Spawn layer (`structuredSpawn.contention.test.ts`)

| Test | Head | Base |
| --- | --- | --- |
| Rewrite "a pipeline launch leaves contention to its existing durable recovery without another wait" (`609`): the pipeline holder releases within the budget. | `{ attempts: 1, starts: 1, sends: 1, waits: ≥1 }`, receipt completed. | `{ attempts: 1, starts: 0, sends: 0, waits: 0 }`, receipt failed. |
| A pipeline holder outlasts the budget at each seat, for both retained hosts. | Receipt failed with the custody error; cleanup confirmed; `startWithheld` holds the waiter for the waiter and gate seats; `execProcessRecorded` for the engine seat; owner released; every recorded identity dead. | Waiter and gate seats leave the receipt `starting` with its owner. |
| Cleanup cannot be confirmed (a recorded helper is kept alive). | Receipt failed; cleanup unconfirmed; owner kept; the engine proof answers false. | Receipt `starting`. |

The registry unit tests cover the evidence rule directly. A single withheld
waiter is complete evidence. A permitted waiter with no withheld record is
incomplete. A withheld record for a pid that was reused with a new start token
does not cover the new process. An identity of unknown status blocks
confirmation. Normalization keeps `startWithheld` across a close and reopen of
the registry.

### Running them

Run only these files, by path, through `scripts/gate-slot.sh`, one heavy
command at a time, with a fresh `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and
`LLV_STATE_DIR` for each file. Show red on the base with a checkout of the
merge base that carries the head's test files and fixture module, and compare
the reported file count with the files named.

## Risks

- **Relaxing `engine.ts:2457` is the safety-critical step.** It is correct only
  while every path that can deliver a prompt requires staging first. Reviewers
  must confirm that the three enqueue sites are the only writers of
  `spawn_message_<launch>` and that no host writes a prompt before staging.
- **In-place replay adds latency** of up to 5 s before exec and 2 s after it,
  under contention only.
- **The withheld start is in-process knowledge.** If the Viewer dies between
  the reap and the cleanup write, it is lost and the receipt keeps today's
  refusal.
- **A cleanup write refused for its whole 5-s window** leaves the receipt
  `starting` until the five-minute recovery, which fails it with custody
  retained. No occurrence showed this. In cases 1 and 2 the waiting writes all
  landed within 6.6 s of setup start.
- **Recorded identities from an earlier container** may read as unknown. Those
  receipts stay refused, which is the safe outcome.

## Deferred — not currently justified

- **Holder attribution on the custody error** (`registry.ts:8976`, `8997`).
  It would help diagnosis, but no requirement needs it, and C absorbs short
  holds.
- **Removing or moving the early permit write** (`agentSignalSandbox.ts:61`).
  B covers the observed shapes with a narrower change.
- **Longer replay budgets, or a background loop for a refused cleanup write.**
  No occurrence exceeded the existing windows.
- **A pre-launch wait for a quiet writer.** It cannot be observed reliably and
  would slow every launch.
- **Relaxing the SIGKILL setup cut.** A killed owner leaves an ambiguous permit.
- **Repairing receipts already shaped like cases 3 and 4.** Their lanes are
  closed, and the receipts stay refused.
- **The "still starting" advice and kill lookup.** After B no observed shape
  stays `starting` past its spawn call. Rewording the refusal for a launch with
  no conversation can follow if a record shows one.

## Validation against the requirement

- **A.** Proven by the predicate and the structural argument. The engine
  retires and relaunches by itself, and retry-stage passes with and without a
  launch id, including after compaction. First-message, turn, live-process and
  staged evidence keep today's refusal.
- **B.** A fresh launch's spawn call always fails its receipt. Withheld starts
  and refused identities make cleanup confirmable, so the attempt settles as
  failed before dispatch and the engine can retry it.
- **C.** The common trigger is absorbed by replaying the refused write in place,
  with no pre-launch wait.
- **D.** The tests above drive the real engine and spawn layer against isolated
  stores and a real lock-holder process, and each regression is red on the
  base and green on the head. The guard cases are green on both by design.
- **E.** This document names launches by id prefix and revisions by commit
  only; it contains no people, accounts, hosts or private paths.
