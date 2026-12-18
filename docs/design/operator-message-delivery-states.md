# Operator message delivery states

On 2026-12-15 the operator asked in #5083 to see which instructions reached
their recipients before deciding whether to resend. The panel must distinguish
acceptance, confirmed arrival, uncertainty and proven loss from each original
receipt. The related cases are #5073 and #5015. References use `cb73ec7c8c`
and paths relative to `src/` unless marked otherwise.

## What the counts establish

| Observation | What to recheck |
| --- | --- |
| #5083, 7 Dec 21:00 through 14 Dec 23:09 UTC, several projects on one installation. Of 423 operator-origin rows, 36 failed and 387 delivered. | The 36 comprise 13 `live-context-placement-unavailable`, 8 `live-context-not-acknowledged`, 5 unanswered injections, 3 reported journal fences and 7 other cases. |
| Of the 387, 24 retained a claim reason and 7 an unanswered-host reason. | That flags 31 for investigation. The other 356 still need evidence. |
| #5073 counted 38 apparent misses among 325 panel submissions to one project's seats, 31 Codex and 7 Claude. Four Claude cases coincided with restarts. | The two counts of 31 describe different outcomes and populations. |

The #4976 follow-up found 21 closed rows still on one seat's unconfirmed
list. Three inputs on another seat had transcript evidence, two queued and
one ordinary. Two fenced sends and a separate late arrival in the follow-up
were service traffic. The alarm counts pending and terminal uncertainty
across origins (`lib/agent/registry.ts:3953–3974,7845–7855`). Its `settled` bit
only tests for a terminal state (`lib/monitor/seatRecoveryAlarmRead.ts:191–209`).
Keep the 36 failures as the audit baseline. The aggregates lack the original
operation and recipient pairs needed to establish overlap or count true losses.

## One decision per original operation

Add a read-only server projection in `lib/runtime/operatorMessageDelivery.ts`.
Read the primary receipt in `deliveryOperationOwners[operationId]` and
its matching `heldDeliveries[deliveryId]` if retained. Admission stamps the origin
(`lib/runtime/http.ts:367–373`, `app/api/conversation-host/handlers.ts:457–472`).
Select explicit operator `send`, `steer` and `inject` commands. The registry
keeps the command, original key, digests and target generation after the
reservation expires (`lib/agent/registry.ts:970–1026,4595–4625`).

Use `deliverySnapshotForOperation` with recipient evidence. After a lost
response, use `deliverySnapshotForMessageKey` and `lookupOriginalSend`
(`lib/agent/registry.ts:7968–8035`, `lib/runtime/sendSettlement.ts:1665–1733`).
Require one original operation for the canonical conversation and key.
Bind evidence to the operation, origin, kind, full payload digest and recorded
target generation, even after rotation. Direct admissions and retries own
their settlements (`lib/agent/registry.ts:1086,14940–14965`). Follow verified
retry or redirect links only. Keep proof on the attempt that earned it.

| State and visible label | Required evidence and decision point |
| --- | --- |
| **accepted** · Accepted | Durable admission remains open with a queue or worker responsible. A claim sets `delivery-uncertain` before dispatch (`lib/agent/registry.ts:14618–14628`). For #5015 show a turn wait only with current `awaiting-turn` progress for this attempt. Keep the existing settlement deadline and sweep (`lib/runtime/sendSettlement.ts:848–872,942`). |
| **confirmed** · Delivered | A recipient record proves this input arrived. Return its evidence kind and matching attempt reference. Check even a prior failed receipt (`lib/runtime/confirmedSend.ts:118–168`, with the restrictions below). |
| **lost** · Not delivered | Every possible dispatch was refused before writing or fenced before execution. Require an initial rejection creating no effect (`runtime-host/journal.ts:939–949,3048–3080`), a committed fence of an unclaimed reservation (`lib/runtime/sendSettlement.ts:1439–1459`), or a successful fence of a pristine journal admission that closed the effect (`lib/runtime/sendSettlement.ts:596–617`, `runtime-host/journal.ts:1245–1251,1457–1466`). |
| **unknown** · Delivery unconfirmed | All remaining cases, including ambiguous identity, possible writes after contact was lost, expired waits without a fence and terminal labels without proof. Preserve uncertainty on missing or unreadable records (`lib/runtime/sendSettlement.ts:1466–1494`). Offer **Check status** under the same key. |

Conflicting proofs for one attempt yield unknown. Otherwise a verified
arrival confirms the submission. While delivery remains open show accepted.
When it ends, any unresolved attempt blocks loss and safe resend. Late proof
can resolve unknown without dispatch. Preserve discard and cancellation
barriers. Acknowledging a warning changes attention only
(`lib/agent/registry.ts:7860–7880`). Gate existing resend actions on proven loss.

### Checking evidence

* **Claude.** Match the durable ledger entry, writer, session, input UUID
  and digest. Accept an operation-bound echo, validated result membership,
  or exact native consumption (`lib/runtime/confirmedSend.ts:37–47,140–165`,
  `lib/runtime/claudeNativeDelivery.ts:172–182,284–304`). A queued input
  can have a null turn ID. Verify its own consumption against the canonical
  user or queued prompt (`lib/runtime/transcriptUserRecords.ts:93–96`).
  An interrupt can reject its waiter after consumption
  (`lib/runtime/claudeStreamBrokerHost.ts:1871–1893,1925–1947`).
  Leave turn completion unspecified. Require individual membership for
  merged or batched messages. Text, a later reply or a matching image count
  alone cannot identify the input. Disable canonical allocation on reads
  and reject text-only inference (`lib/runtime/confirmedSend.ts:84–102`).
* **Codex.** Match the original operation's dedup marker and payload in
  the target rollout for an ordinary send or idle history insertion
  (`lib/runtime/codexAppServerHost.ts:1094–1136`). Native queue proof binds
  thread, client message, revision, input, item and turn
  (`runtime-host/nativeQueueJournal.ts:126–137`). Live placement additionally
  requires acknowledged and observed input on the intended turn. The Codex
  repair at `78c362f5a4` enforces this in `lib/runtime/confirmedSend.ts:25–35`
  and `lib/runtime/structuredDeliveryQueue.ts:3149–3162,3760–3782`.
  Without retained placement proof, keep the outcome unknown.
* **Reading a history.** Rollouts and transcripts are append-only and grow
  while the recipient handles the message being checked. Read up to the size
  measured before the read. Afterwards require the same device and inode
  and at least that size. A replaced or truncated file proves nothing. Leave
  an unparsable final line, which may still be in progress, for the next check.
* **Refusals.** Placement can be refused before writing
  (`lib/runtime/codexAppServerHost.ts:2680–2686`). A missed acknowledgement
  can trigger a conditional fence (`lib/runtime/structuredMessageDelivery.ts:1812–1821,2406–2413`).
  Require the actual no-write decision or committed transition for the same
  operation. Verify the journal closed a pending or queued revision 1 with
  no prior uncertainty. Re-read after a race. A reason alone leaves the
  outcome unknown.

## Migration and panel

Recompute on read for old and new records. A bulk rewrite risks changing
retry and dispatch decisions. Preserve history, keys, times and counters.
No schema change, startup scan or requeue. A legacy `failed/unverified`
with verified consumption becomes confirmed. A legacy `delivered` without
proof becomes unknown, even with a clean reason. Reopen neither for execution.
After compaction, use retained owners. A legacy reservation alone can
establish admission. Missing or incomplete history leaves the outcome
unknown (`lib/agent/registry.ts:4533–4543,14341–14385`).

* `lib/runtime/sendSettlement.ts:322–329,357–399,501–536,1342–1355` can
  infer safety from a reason, translate generic failure to loss and return
  delivered before checking evidence. The controller copies those outcomes
  (`lib/runtime/structuredDeliveryController.ts:448–474,1418–1438`).
  Copied dispositions, synthetic revision 1 (`lib/runtime/sendSettlement.ts:446–463`)
  and default zero attempts (`lib/agent/registry.ts:3883`) cannot prove a fence.
* Add an `operatorMessages` array alongside progress, keyed by operation or
  conversation plus submission key (`app/api/runtime/delivery-progress/route.ts:11–23`,
  `hooks/useDeliveryProgress.ts:38–64`). Authorize each owner's conversation
  server-side even without progress (`lib/team/workspaceRoute.ts:214–219`).
  Deny mismatches. Expose only the requested reference, state, proof kind
  and wait code. Keep proof references and payloads server-side. Batch up
  to 64 visible rows. Read persisted facts first.
  On change or explicit check, verify late evidence asynchronously under one
  deadline and recheck identity after waits. Avoid full transcript scans
  on polls and calls to the mutating `resolveSendReceipt` on this read path.
* Render one localized status and proof detail on the same message across
  transcript adoption and reload (`components/LogFeed.tsx:1606–1673,2140–2163`,
  `components/conversation/OutboxBubbles.tsx:149–165,196–268,398`).
  Include terminal rows. Use the submission key when the local entry has
  gone (`lib/runtime/messageOrigin.ts:74–86`). Ignore optimistic success,
  stale progress and unverified retry hints from POST, stream, operation
  and original-key lookups (`lib/runtime/http.ts:449–483,664–702,1391–1436`).
  A missing projection leaves delivery unconfirmed. A new revision of the
  same submission (adoption, a receipt, an operation ID) triggers a new read.
  Until it answers, the row keeps the state the server last reported. In seat review, show
  accepted separately and count only unknown operator rows as unconfirmed.
  Preserve other origins and disclose partial coverage
  (`components/orchestrator/SeatRecoveryAlarm.tsx:151–180`).

Leave the files owned by the alarm reconciliation patch (uncommitted on
`80b2ffe827`) and the Codex repair untouched. Read their heads again before
implementation. Integrate at the progress route and rendering boundaries.

## Focused tests

1. Add `lib/runtime/operatorMessageDelivery.test.ts` with anonymous receipt
   shapes for every audit group. Pair each success and failure label with
   proof present and absent. Cover a queued input consumed before interruption,
   unbound echo, wrong turn, partial batch, unanswered write, fence won or lost,
   a previous uncertain attempt, and two fenced sends followed by an
   independent late success. Assert state, evidence, actions and zero sends.
2. Exercise the progress route with held, owner-only, compacted and restarted
   records. Repeat reads, change the target during lookup, reuse text under
   another key, forge origin, mix projects and drop progress. Exercise both
   lookup keys. Verify isolation, bounded work and unchanged ledger contents.
   Check stale responses and mixed-origin counts in
   `hooks/useDeliveryProgress.dom.test.tsx` and
   `app/api/orchestrator/seat/unconfirmed/route.test.ts`.
3. Extend `components/conversation/OutboxBubbles.delivery.dom.test.tsx` and
   `components/conversation/conversationWindow.browser.test.tsx`. Check all
   four visible labels, proof details and actions before and after reload,
   adoption and late confirmation. Capture phone, intermediate and desktop
   widths in English and Ukrainian, light and dark. Measure first-screen
   visibility, clipping, overlap, contrast and targets. Checking sends no POST.

## Deferred — not currently justified

Automatic replay, new resend controls and full-text recovery (#5000), daily
alerts, queue priority, input-window changes and first-turn steering repairs
are outside this delivery-state change.
