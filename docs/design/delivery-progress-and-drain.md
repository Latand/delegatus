# Delivery: one rule for every accepted send

Status: design, 2026-10-07, revised twice the same day: first for the critique
that handed eight findings (three P1, five P2), then for the critique that
handed six (two P1, four P2). Branch
`pipeline/delivery-records-why-it-waits-drains-per-e2f1d249` (PR #2572), product
code at `dc8769080`, unchanged by either revision. Every `file:line` below is at
that commit.

## Originating requirement

Board task 7a677014, written 2026-10-06 for the operator (Ukrainian, verbatim):

> Тестові процеси не лишаються сиротами і не душать доставку повідомлень.
> 6 жовтня дванадцять покинутих тестових процесів дві-три доби з'їдали 17–18 із
> 24 ядер, а повідомлення оператора в цей час зависали в черзі. Процеси прибрано
> вручну; це відновлення. Задача закрита, коли тести гарантовано прибирають за
> собою, тестове навантаження не може забрати процесор у продакшену і з'ясовано,
> чому затримувалась доставка.

Acceptance item (6) of the incident handoff received in the seat chat on
2026-10-06 (verbatim): "original-key delivery delays traced, and bounded
visible recovery without duplicate sends."

This pipeline's pinned task (2026-10-07, verbatim, abridged to its outcome):

> Delivery (#2572): one rule for every accepted send — recorded wait,
> per-conversation drain, off-loop writes — then finish on it. … (a) the
> original-key progress record is created the moment the durable reservation
> exists and every later step updates that same record with a reason from the
> shared vocabulary; (b) every drain schedules conversations independently with
> a bounded pass, so one stuck conversation never delays another, while keeping
> each conversation's original-key claim and actuation ownership; (c) every
> registry write on these paths is off the event loop with operation
> correlation, and a refused acquisition leaves the reservation eligible for a
> later pass. … at most one host input per original operation across retries,
> crashes, succession and late acks.

The symptom behind all three: on 2026-10-06 the operator's messages sat behind
a spinner for minutes (409 s and 515 s before host dispatch) and nothing
recorded why. The operator reported the same symptom again from their own
machine the following night.

## Verdict

Lane e2f1d249 fixed each reviewed path where it was found, so each review found
the next one. Six rounds left three open defects at `dc8769080`. The first
revision of this design found five more. Its first critique found eight places
where the design itself still exempted a path or broke one of its own rules;
its second critique found six more: two admissions that reach the journal or a
pane with no durable row at all, writes left on the loop inside the switch
advancement and inside two atomic transactions, and two recovery rules that
skipped the very state they were written for. This revision closes the class
with one mechanism per rule and one shared row shape, and applies them to every
path in the table below, the native and legacy transports and the startup
continuations included:

- **(a)** One function opens the original-key record at every reservation
  write and at every direct-admission row write, before any command that could
  accept the send leaves the process, and every later step updates that record.
  A direct-admission row is the owner row a message admitted straight into the
  journal writes for itself before its command: an operator's terminal retry,
  startup's retry of a failed continuation (adopting the continuation's known
  identity when older code left no row), and the Queue-for-Codex hand-off. A
  legacy send resolves, or registers, the conversation it addresses before it
  types, so it always reserves. A writer that did not act on an operation never
  touches its record's phase. The background settlement sweep, which already
  reads the registry every 15 s, re-opens a missing open record and restores a
  missing ending that a crash or another process left behind; how far back it
  looks comes from a checkpoint the store persists in the same transaction as
  the records it vouches for, and with no checkpoint it looks back over the
  whole record retention. The watchdog keeps marking stalls while startup is
  still seating hosts.
- **(b)** The account-migration coordinator gets the delivery queue's lane
  model: one lane per conversation, a bounded pass. Migration advancement keeps
  a single permit, and the permit is leased: a holder that does not finish
  within the pass budget lets the next conversation start. Startup
  continuations are admitted per conversation, all at once.
- **(c)** One generic off-loop registry write (`deliveryWrite`, the existing
  `whenWriterHeld` made public) replaces every synchronous write that creates,
  claims, re-arms, requeues, binds, advances or settles a delivery on these
  paths, in the Viewer and in the inventory sidecar: every write the
  account-migration coordinator makes while it advances a switch, and the
  launch-failure transactions that end a first message, included. Account
  retirement runs inside the accounts registry's synchronous file lock, so its
  write makes one attempt that never waits. Each site has a stated refusal that leaves its
  reservation for a later pass, and a refused ending never lets a drain deliver
  what admission had rejected.

The fences that make a host input happen at most once (journal operation-id
dedup, the `delivering` and native `prepared` transitions from
`pending`/`queued` only, the registry claim, the migration revision) are
unchanged. No new wait reason. No UI change.

## Terms

- **Accepted send**: a message whose durable reservation (`heldDeliveries` row)
  exists, or whose direct-admission row exists. Before that the request has
  refused or is still admitting, and the composer shows its own `transmitting`
  phase (or, for the Queue-for-Codex hand-off, its unresolved hand-off row).
- **Direct-admission row**: a `deliveryOperationOwners` row that owns its own
  settlement because no reservation answers for it: a retry attempt
  (`retryOfOperationId` set, as today) or a Queue-for-Codex hand-off
  (`directAdmission: "native-queue-add"`, new). It is written before the
  command that admits its operation into the journal (A2).
- **Original key / original operation**: the client message id and the
  operation id the reservation or direct-admission row was admitted under.
  Every retry of the same
  operation, every reconciliation and every settlement use them.
- **Record**: the `DeliveryProgressRecord` keyed by operation id
  (`src/lib/runtime/deliveryProgress.ts`), written by the Viewer process only,
  write-behind (20 ms), in its own SQLite file beside the registry and the
  journal.
- **Active phase**: a reason in `ACTIVE_DELIVERY_PHASES`
  (`deliveryWaitReason.ts:66`): `queued`, `evidence-unreadable`, `checking`,
  `dispatching`, `interrupting`, `interrupt-reconciling`, `recovering-host`.
  The watchdog marks one that made no progress for 4 s as stalled. Every other
  reason is passive.
- **Acting operation**: the operation a conversation's actuation section
  holder or drain lane is working on now. Its writer is that holder or lane.
- **Observer**: a writer that did not act on an operation: a pass that finds a
  conversation's lane running, a drain refused the section, the watchdog.
- **Lane**: one conversation's in-flight drain work. It holds that conversation
  until it ends; a pass skips a conversation whose lane is running.
- **Pass**: one run of a drain over all conversations. It waits for its lanes
  only up to a budget, then ends; lanes still running request the next pass
  when they end.
- **Advancement permit**: the single, leased right to run
  `advanceConversationMigration` from a coordinator lane (B1).
- **Off-loop write**: a registry mutation whose write lock is waited for with
  `SqliteAgentRegistryStore.withWriter` (`src/lib/agent/sqliteRegistryStore.ts:1089`):
  non-blocking `BEGIN IMMEDIATE` probes every 5 ms, a 5 s deadline, the lock kept
  through the one mutation's commit, `{ acquired: false }` when refused.
- **Non-waiting write**: the same mutation after exactly one non-blocking
  `BEGIN IMMEDIATE` attempt (`deliveryWriteNow`), refused at once when another
  writer holds the lock. Used only where the caller runs inside a synchronous
  account mutation (account retirement, C5).

## The three rules, stated so a test can decide them

**(a) Recorded wait.** For every accepted send, a record keyed by its original
operation exists in the Viewer's store from the synchronous step after the
reservation or direct-admission row write returns, and in every case before a
command that could make the runtime journal accept it leaves the process. It
carries the original key, admission time, kind, settlement deadline and a
reason from
`DELIVERY_WAIT_REASONS` (`src/lib/runtime/deliveryWaitReason.ts`). Every later
step that changes what the send waits on updates that same record; nothing
creates a second one. A terminal record changes only by `uncertain → delivered`
on proof of arrival, or by an explicit operator retry that the journal re-armed
under the same operation. Writers take turns:

1. Until the runtime journal holds the operation, the admitting request (or
   startup, for its continuations) and the account-migration drain write it.
2. Once the journal lists it, the delivery queue writes it, with the native
   queue executor's answers for a native entry.
3. Settlement writes the ending; the sweep restores an ending the record
   missed.
4. A writer that may race the queue (any write after a command was sent,
   including the note of a command that threw after the journal may have
   admitted it) writes only while the record is still the object it wrote
   last, or, when it wrote none, while there is no record
   (`stillOwnsRecord`, `recordWait.ts`). A queue or native executor that
   already moved the record owns it: the late writer keeps its kick and
   writes nothing, so the phase, its clocks and its stall stand. The same
   holds before a command for an admitting request that finds its operation's
   row already written (a replay of a hand-off key, a repeated terminal
   retry): `admissionRecordStanding` (`recordWait.ts`) lets it open a record
   only when there is no open one, carry on unchanged one an admitting request
   wrote, and write nothing over one the queue or the native executor leads
   (round 8).
5. An observer never writes the acting operation's record and never replaces
   an active phase. It writes `conversation-busy` only to that conversation's
   `assigned` reservations other than the acting one, whose record is missing
   or shows a passive reason. `held` keeps its switch reason;
   `delivery-uncertain` belongs to the reconcile or the queue. A repeated
   `conversation-busy` note keeps the reason, so it neither counts as progress
   nor clears a stall (`deliveryProgress.ts:194`–`:219` advance only on a
   reason change, an attempt or explicit progress).

**(b) Per-conversation drain.** Every drain that acts for more than one
conversation (the delivery queue, the background settlement, the
account-migration coordinator, startup's continuation admission) starts each
conversation's work independently, waits for it no longer than its pass budget
or its calls' own deadlines, and leaves a conversation whose work is still
running to that work. Work that several conversations share (successor
creation, under the advancement permit) holds any conversation for at most one
lease per conversation ahead of it. Inside one conversation, order is kept:
claims and journal admissions run in its actuation section
(`src/lib/deliveryActuation.ts`), one held delivery after another.

**(c) Off-loop writes.** Every registry write that creates, claims, re-arms,
requeues, binds, advances or settles a delivery for an accepted send, made on
these paths by the Viewer or by the inventory sidecar, waits for the lock off
its event loop and carries `{ label, operationId }` into `blockingWaits`.
"Advances" covers every write the account-migration coordinator makes while it
moves a switch that holds sends: phase transitions, continuity paths, the
provider receipt, the commit, the rollback, successor cleanup bookkeeping, board
marks and intent completion. Inside a synchronous account mutation the write is
a non-waiting write, and its refusal is sampled with its label. A
refused acquisition writes nothing, and the site's stated refusal leaves the
reservation in a state a later pass acts on, under the same fences that applied
before the refusal (inventory in "Rule (c)"). A refusal leaves the state a crash
just before that write would have left, so the recovery that covers that crash
covers the refusal; each site names it.

**At most one host input per original operation.** Decided by the fences in
"At most one host input", which this design does not change.

## Every path

"holds" means the rule is met at `dc8769080`, "gap" marks where it is unmet,
and each change (A1–A9, B1–B2, C0–C5) is defined below. "—" means the rule has
nothing to decide on that path.

| # | Path | Entry | (a) recorded wait | (b) drain | (c) writes |
|---|---|---|---|---|---|
| P1 | Admission, live structured host (composer route, seat commands, pipeline follow-ups, spawn first messages, Telegram replies, deputies, startup obligations) | `enqueueStructuredMessage` `structuredMessageDelivery.ts:1058`; reservation `:1480`, claim `:1549`, command `:1555` | **gap**: first record only after the journal acknowledges (`noteAdmitted` `:1616`); A1 | actuation section per conversation | hold and claim off-loop; the rest synchronous; C2 |
| P2 | Outage / synchronization hold | `holdDuringRuntimeSynchronization` `:462`, reservation `:583` | holds (`noteHeldWait` `:633`, round 5) | coordinator owns it (P9) | `requestConversationMigrationToActiveAccount` `:578` synchronous; C2 |
| P3 | Reclaimed host | `recoverReclaimedMessage` `:793` | holds at reservation | coordinator (P9) | `terminalizeHeldDelivery` `:836` `:861` synchronous; C2 |
| P4 | Dead-host recovery inside P1 | reservation `:1373`, recovery `:1389` | **gap**: none while `recover` runs; a recovery that throws answers `held` with no record (`:1409`–`:1417`); A1 | coordinator (P9) | `terminalizeHeldDelivery` `:1399` `:1423` `:1458` synchronous; a refusal must never let the drain deliver what admission rejected; C2, Note 2 |
| P5 | Account-switch hold | `:1486`–`:1532` | holds at reservation; a switch that fails later is never re-derived; A4 | coordinator (P9) | `:1490` synchronous; C2 |
| P6 | Deferred claim | `:1576`–`:1590` | holds (round 5) | coordinator (P9) | `requeueHeldDelivery` `:1578` synchronous; C2 |
| P7 | Lost admission acknowledgement | `:1636`–`:1647` | **gap (R6-1)**: no record; A1 | queue (P8) when the journal holds it, else coordinator reconcile | — |
| P8 | Runtime-journal delivery queue | `StructuredDeliveryQueue.drainPass` `structuredDeliveryQueue.ts:904` | holds for sends (`noteWait`, `checking` steps, `noteUnlisted` `:1076`); native effects see P18 | holds: lanes, `passBudgetMs` race `:1030`, detached repairs | `holdForFailedSwitch` controller `:864`, reconfigure claim/settle `structuredReconfigure.ts:106` `:121` and the account reseat synchronous; C3 |
| P9 | Account-migration coordinator (Viewer fast controller and inventory sidecar): held drain, advancement, commit, rollback, intent completion | `reconcileMigrations` `coordinator.ts:1175` → `drainHeldDeliveries` `:1122` → `deliverHeldStructuredMessage` `structuredMessageDelivery.ts:927` | partial: `heldDrainProgress` writes drain attempts; a reconcile writes nothing even when the runtime cannot be read; A1, A5 | **gap (R6-2)**: `forEachCooperatively` `:1212` awaits each conversation and `:1143`–`:1151` the delivery inside it; advancement awaits `create` `:990`, `verify` `:1011`, `publishHost` `:1042`; B1 | **gap (R6-3)**: `:1136` `:1144` `:1162`–`:1168` `:1243` `:1259`, `commitSuccessor` `:1064` (`settleDeliveriesAtCommit`, `registry.ts:8733`, `:1458`–`:1488`), `rollbackConversationMigration` `:956` `:1288`, `setMigrationIntentState` `:1320`, compaction `controller.ts:45`; advancement: `transitionConversationMigration` `:912` `:937` `:961` `:965` `:976` `:1112`, `recordMigrationContinuityPath` `:997`, `persistMigrationProviderReceipt` `:1001`, successor cleanup `:850`–`:858`, board marks `:805` `:835`, `recordAutoBalanceOutcome` `:1326`; C1 |
| P10 | Watchdog | `queue.tick` `structuredDeliveryQueue.ts:1288` every 1 s; `unlistedWakeDue` controller `:839` | **gap**: paused for the whole controller while startup is pending (`:1889`); calls a held send `wake-lost` while its lane works; A4, A7 | holds: marking synchronous, reconciliation detached | — |
| P11 | Background settlement | `settleDueSends` `sendSettlement.ts:644`, `mirrorSettledReceipts` `:783` | holds when a record exists; a missing open record is ignored (`deliveryProgress.ts:233` `:240`), a missing ending is never restored (`:783`–`:795` iterate existing records only); A3 | holds: per conversation with `running` | holds: `settleProjection` off-loop |
| P12 | Late acknowledgement | `resolveSendReceipt` `:742` → `mirrorReceiptProgress` `:758`; sweep mirror | holds when the record exists (round 4); A1 and A3 make it exist | — | holds |
| P13 | Operator's unknown-fate retry (same operation re-armed) | `handleRuntimeRetry` `http.ts:791` | **gap**: the record stays terminal and `note` ignores a terminal record; A2 | actuation section | `:819` `:833` synchronous; C2 |
| P14 | Terminal retry (new attempt) | command `http.ts:894`–`:899`, row `:930`; a replayed leaf writes its row at `:864` | **gap**: the row and any record come after the retry command, so a lost reply leaves neither; A2 | — | `recordDeliveryRetryAttempt` `:88` synchronous; C2 |
| P15 | Succession: executor rebind, Viewer release, startup projection, runtime-host restart | `bindStructuredDeliveryQueue`; `reconcileTerminalDeliveries` controller `:423`; `startup.ts:1335` | holds for listed sends; a record owed at a crash is lost, open or ended; A3 | holds | `recordDeliveryOutcomesForOperations` controller `:435`, `drainDeadSupersededHeldDeliveries` `startup.ts:1335` synchronous; C3 |
| P16 | Same-key resend | `preflightDeliveryReservation` replay `:1317` | continues the same record | — | `retryUncertainDelivery` `:1483`; C2 |
| P17 | Legacy pane admission and legacy drain | `deliverConversationMessage` `lib/delivery.ts:729`; conversation lookup `:739`; reserved branch `:803` (hold `:826`, claim `:868`, actuation `:871`); unreserved fallback `:890` for a pid-only request (`conversation-host/handlers.ts:310`, `:570`) or a transcript the registry has no conversation for; drain `deliveryPort.ts:20` | **gap**: no record from the reservation; a pane actuation that hangs has none, and a sweep can miss a send that settles inside its interval; the fallback reserves nothing at all and types into the pane, the resumed root or the relay (`:986`–`:1001`), so one key sent twice types twice; A1, A9 | per conversation (actuation section `:803`) once reserved; the fallback has no section; A9 | `:826` `:858` `:865` `:868` `:882` `:885` `:954` `:955` `:982` `:1093` synchronous; C2 |
| P18 | Native Codex queue: an ordinary queue send on a capable Codex host | `runtime-host/journal.ts:576`–`:585` converts it to `runtime.native-queue`; queue `:1466`, `:1681`; `NativeQueueExecutor.execute` `nativeQueueExecutor.ts:34` | **gap**: the P1 record stays `queued` while the executor waits for a successor (`:53`, `:68`), an unreadable health (`:81`) or an unreadable status (queue `:1521`–`:1527`), with no note; A1, A6 | per conversation already | native `settled` → `recordDeliveryOutcomeForOperation` controller `:767` synchronous; C3 |
| P19 | Startup continuations: (a) the one an interruption obligation is owed (#1835); (b) the interrupted-Codex continuation and its one retry | (a) `deliverInterruptionContinuations` `startup.ts:491` → `enqueueStructuredMessage` `:509`; (b) `enqueueInterruptedCodexContinuations` `:655`: `client.retryOperation` `:675`, `client.command` `:687`; caller `:1656`–`:1667` | (a) as P1; (b) **gap**: journal only, no reservation, no owner row, no record, no deadline; its retry of a continuation older code admitted has no row to relate to (`registry.ts:9311` returns false); A1, A2 (adoption) | **gap**: both `for` loops await each admission (`:499`, `:663`); a throw in (b) stops the hosts after it; B2 | (b) none written; after A1 as P1; C2 |
| P20 | Operator discard | `handleRuntimeDiscard` `http.ts:580`–`:692` | ending mirrored by the queue and sweep; A3 restores a lost one | — | `recordDeliveryOutcomeForOperation` `:601`, `discardDeliveryForOperation` `:662` synchronous; C2 |
| P21 | Operator switch and intent controls: Stop, retry failed, cancel switch, rollback, retry migration, pipeline reseat, keep-current and current-account selection | `account-migrations/[intentId]/action.ts:22` `:37`; `conversationCommand.ts:305` `:322` `:345`, keep-current; `structuredControls.ts` current-account selection; `pipelines/engine.ts:1544` | held sends keep their switch reason; endings mirrored | per conversation (the command drains its own conversation, `conversationCommand.ts:316` `:323` `:347`) | all synchronous; C2 |
| P22 | Hygiene in the inventory sidecar | `runReaperCycle` `reaperRuntime.ts:944` (runs only in the sidecar, `migration/controller.ts:149`–`:153`, `:335`–`:337`): `:870` `:893` `:925` `:928` `:935` `:972` | endings mirrored; A3 restores a lost one | sidecar cycle | all synchronous in the sidecar's loop; C4 |
| P23 | Withdrawals: seat wake, Telegram reply | `seatTickSources.ts:603`–`:620`, `:674`; `telegram/bot/reportReplies.ts:71` | endings mirrored | — | synchronous; C2, and the `held` precondition decided inside the write it waited for (C0, round 9) |
| P24 | Spawn first message bookkeeping and launch failure | `structuredSpawn.ts:399` (delivered), `:407` (initial message timed out); `failSpawn` `registry.ts:6503`, `failStructuredSpawn` `:6563`, which end a never-attempted first message inside the launch's own transaction (`terminalizeFailedSpawnDeliveriesInFile` `:2599`, called at `:6529` and `:6597`); about thirty callers | the first message's record is P1's; its failure ending is mirrored, A3 restores a lost one | — | synchronous; C2, C5 |
| P25 | Queue-for-Codex hand-off (the composer's queue action, `TmuxComposer.tsx:4284`) | `handleNativeQueue` `nativeQueueHttp.ts:46`, `client.command` `:131` | **gap**: no row, no record, no deadline; the journal mints the operation id (`runtime-host/journal.ts:494`), so a lost reply leaves an admitted entry nothing in the Viewer can name; A2, A8 | — (the journal orders native entries; no actuation section today, unchanged) | none written; C2 (the row) |
| P26 | Account retirement | `retireAccount` `registry.ts:8037`, from the removal `accounts/removal.ts:758` and its recovery `:834` | endings mirrored; A3 restores a lost one | — | synchronous, inside the account mutation lock and the accounts registry file lock; C5 |

Not sends, so outside the three rules: the spawn command's launch prompt (its
launch receipt has its own lifecycle and recovery, #334/#926; the message
itself is admitted by `enqueueStructuredMessage`, `structuredSpawn.ts:616`
`:1475` `:1790` `:2063`); answer, interrupt, compact and reconfigure controls
(`structuredControls.ts:177` and the queue's control effects, each with its own
receipt and no reservation); native queue panel controls on an existing entry:
update, delete, reorder, start and send-now (their own operations; the entry's
add operation keeps the record, P18 or P25); a switch the operator or the
balancer starts (`createMigrationIntent`, `coordinator.ts:564`), which holds no
send of its own.

### Paths found after round 6

The rounds found P7, P9 (drain and writes), P2/P6 and the P8 listing. The first
revision of this design found five more (P4; P13; P14; the P10 lost-wake on a
working lane and the stale switch reason; the P1/P13/P15/P9 synchronous
writes). Its critique found the rest:

1. **P19**: startup's interrupted-Codex continuation and its retry bypass the
   reservation entirely, and both continuation loops serialize hosts.
2. **P17, P18**: the native and legacy transports carry ordinary accepted
   sends; the first revision exempted both. Its claim that the native
   executor's `settled` callback is synchronous by contract was false: the
   executor awaits it (`nativeQueueExecutor.ts:108`, `:183`, `:215`).
3. **P9**: a single advancement section still let one conversation's
   unanswered provider call hold another conversation's switch and its sends.
4. **P20–P24, P9 commit/rollback/stop, P8 reconfigure**: settle and bind writes
   missing from the (c) inventory.
5. **P9, P10**: an observer's `conversation-busy` erased the acting
   operation's stall.
6. **P11, P15**: an ending owed at a crash, or settled by the sidecar while the
   record was owed, is never restored.
7. **P4**: a refused ending of a rejected payload could let the drain deliver
   it, because the drain's capability check skips the encoded-size limit.
8. **P10, P15**: the watchdog stops for every conversation while startup is
   pending.

Its second critique found six more:

9. **P25**: the composer's Queue-for-Codex action admits a message straight
   into the journal through `POST /api/runtime/queue`; nothing in the Viewer
   holds it, so a lost reply leaves an admitted entry with no record and no
   bound.
10. **P17**: a legacy send whose request names only a pid, or a transcript the
    registry has no conversation for, skips the reservation and types; one key
    sent twice types twice.
11. **P9**: the registry writes made while advancing the switch that holds the
    send (phase transitions, continuity paths, the provider receipt) were left
    synchronous; with another process holding the lock for 600 ms the loop
    stalled 607 ms.
12. **P24, P26**: the launch-failure and account-retirement transactions end
    accepted messages inside a synchronous write; the first revision deferred
    them, and a 600 ms holder stalled `failSpawn` for 609 ms.
13. **P11, P15**: A3's completeness mark used the load time when the file held
    no row, so an ending owed at a crash after a load of an empty file was
    skipped for ever.
14. **P19(b)**: A2 let startup retry a continuation older code admitted with no
    row and no deadline.

Round 8 found sub-paths between and inside paths already listed:

15. **P14 × P25**: a terminal retry's deterministic id can already be a
    hand-off's supplied operation id; the retry returned that row and ended it.
16. **P17**: Copilot transcripts are legacy targets too; A9 refused them.
17. **P25, P14 replays**: a replay that finds its row rewrote a record the
    queue or the native executor already leads.
18. **P9 inside the drain**: the drain's reconcile, its dead-host recovery and
    its pre-command reads; and the inventory sidecar's legacy drain, which
    types with no progress writer.
19. **P18 inside the executor**: the executor's own reads after the queue's
    status read answered.
20. **P1/P5 switch race for an injection**, and **P4/P9** the recovery's
    authorization refusal after its admission.

Round 9 found eight more intersections:

21. **P18/P25 × P11/P15**: a native add the durable record ended during an
    outage was still handed to Codex; the queue's settlement fence sat after
    the native branch (A6).
22. **P23**: a withdrawal decided on a `held` read made before its writer
    wait, so a row an attempt claimed during the wait was ended and answered
    `withdrawn` (C0).
23. **P2/P3/P4 × P16**: an outage or reclaimed-host replay rewrote the record
    a queue executor led (A1, "A replay that finds its row already written").
24. **P19b × P16**: startup's first retry note rewrote a queue-led record when
    the row already existed (A2).
25. **P9 × P7**: a reconcile on the lost-ack branch recorded none of the waits
    it performs itself (A5).
26. **P18, exception branch**: the executor's two reads after a failure were
    untracked (A6).
27. **P17 × P5**: a request-local reservation a switch overtook waited on its
    discard with no record (A1).
28. **P9 in the inventory sidecar**: structured pre-journal waits had no
    progress owner there, and A3 cannot restore a record that exists (A5).

## Rule (a): one record from the reservation on

### A1. Open at the reservation, update at every step

Generalize `noteHeldWait` (`structuredMessageDelivery.ts:180`) into the one
writer the admission paths and the drain use (`recordWait(progress, registry,
reservation, wait)`). It creates the record when missing (original key,
admission time, kind and deadline read off the reservation) or updates its
reason, and returns the record it wrote. `held` reservations keep their switch
reason. It is called in the synchronous step after every reservation write:
both `holdDeliveryOffLoop` sites (`:583`, `:1342`), the P4 recovery reservation
(`:1373`), the P16 re-arm, and the legacy hold (`delivery.ts:826`, reached by
every legacy send after A9). It is called the same way after every
direct-admission row write (A2), with the original key, admission time and
deadline read off the row.

The structured live path (P1) then writes this sequence on the same record:

| Step | Reason, detail | Next wake |
|---|---|---|
| reservation `assigned`, live host | `checking`, "claiming the delivery record" | none: the request is acting |
| the conversation's actuation section is held by another operation | `conversation-busy`, "an earlier send on this conversation is being admitted" | none |
| claim refused for the lock | `checking`, "the writer claim waited past its lock deadline" (exists) | migration pass (60 s) |
| claim returned nothing (a switch took it, an earlier admission waits) | `conversation-busy` (exists) | migration pass |
| claimed, before `client.command` | `checking`, "admitting to the runtime journal" | none |
| answered `queued`/`pending` | `queued`, guarded by rule (a) step 4 | `retryMs` |
| answered `delivered` / `rejected` / `failed` / `uncertain` | settled from the receipt | — |
| command threw after the claim (P7) | `evidence-unreadable`, "the runtime journal did not acknowledge the admission: …", attempt counted, only over the record this request wrote (rule (a) step 4); the queue is kicked either way | `retryMs` |
| P4 resume running | `recovering-host`, "the conversation's host is being resumed" | none |
| P4 resume threw | `awaiting-host`, the error | migration pass |
| reservation ended by the request (rejected payload, unpublished resume) | settled `failed` with the reason | — |
| an ending the request could not write (C2 refusal) | `awaiting-host` or `checking`, naming the refused write | migration pass |
| an injection a switch overtook between the preflight and its reservation (`held` on admission) | `switching-accounts`, written before its ending is awaited; settled `failed` when the ending is written, kept when the lock refused it | migration pass |

The legacy path (P17), which always reserves once A9 lands, writes on its
record: `checking` "claiming the delivery record" after the hold; `dispatching` "typing into the conversation's pane"
once claimed; settled `delivered` on success, `failed` when nothing was typed,
and `uncertain` when typing started and nothing came back (the reservation stays
absorbing, `delivery.ts:938`–`:955`, and the sweep later ends it unverified,
which the mirror leaves as it is). A legacy reservation drained by the
coordinator reaches the unreserved actuation with the drain's claim
(`reservedDeliveryId`): the reservation it names is handed to the actuation,
which writes the same `dispatching` note on its record before typing and its
ending after (`delivered`, `failed` when nothing was typed, `uncertain` when
typing started), or `awaiting-host` when the host only held it and the drain
requeues it. The registry ending stays the drain's (`coordinator.ts`
`drainHeldDeliveries`), so the claim and the lease are unchanged and there is
still one claim.

A step with no next wake is an in-request wait. The watchdog never calls it a
lost wake (`tick` skips a record without `nextWakeAt`). The stall mark still
applies: `checking`, `evidence-unreadable`, `dispatching` and `recovering-host`
are active phases, marked after 4 s without progress, so the visible stall line
comes within the ten-second bound. Every step's own wait is bounded: lock 5 s,
socket call 3 s (`client.ts:153`), the section by the earlier holder's bounds.

The section holder declares the operation it acts on when it enters, so
observers can leave that record alone: `withConversationActuation` and
`tryConversationActuation` hand the lease an `act(operationId)` call, and
`actingOperation(conversationId)` beside them answers the holder's operation or
null. The structured admission declares its reservation's operation as it
enters; the legacy send declares right after its hold; the drain declares the
item it is about to claim.

**A replay that finds its row already written** (round 9). P2, P3 and the P4
recovery reservation answer a same-key replay from the reservation that
already exists, and their note on it follows rule (a) step 4 through
`recordAdmissionWait` (`recordWait.ts`), the same standing the terminal retry
route and the hand-off use (`admissionRecordStanding`): a missing or ended
record is opened, a record an admission wrote (no `executorId`, and its
operation is not the one this process's section or a coordinator lane is
acting on) is continued, and a record a queue executor or an actor leads keeps
its phase, clocks and stall. The replay still answers `held` under the same
operation and still wakes the migration pass. Before this, an outage replay of
a send the queue was dispatching replaced `dispatching` with
`evidence-unreadable`, reset its phase and progress clocks and cleared its
stall while the original send was still in flight; the "continues the same
record" claim for P16 did not hold on this intersection.

P16 also includes a live same-key resend with a journal attempt already queued,
pending or delivering. It answers that original operation before recovery,
rearm or admission notes, and rechecks after reservation acquisition. The
queue's entire record, attempt and settlement deadline remain unchanged during
checking and dispatching. If the journal read fails, the active queue's standing
record still prevents a rearm. A journal-confirmed uncertain attempt remains eligible
for the existing authorized retry path.

**A request-local reservation a switch overtook** (P17, round 9). Between the
preflight fence and the hold, a switch can begin, so the hold returns a `held`
reservation whose payload (oversized text, images) is request-local and must
be discarded. The record is opened right after the hold returns, before any of
the early-return branches, for a reservation that is `held` or `assigned` (a
`held` one shows its switch); the discard is named on it while it waits for
the writer (`checking`, "discarding the request-local payload", written as the
request's own step even on a `held` row, `RecordedWait.ownStep`). A written
discard ends the record `failed` with the request's 409 answer; a refused one
leaves the reservation, which the drain fails as request-local, and the record
back on what it waits for (the switch for a `held` row, `checking` "the
discard waited past its lock deadline" for an `assigned` one).

The P7 kick matters: the request threw before its usual kick, so a journal that
did admit the command has nobody waking the queue for up to the 5 s safety
pass. With the kick, the queue lists it and continues the record within one
pass. When the journal never received it, the record keeps
`evidence-unreadable` and the drain reconciles it under its original key (P9,
A5).

**P19 through A1.** The interrupted-Codex continuation is admitted the way the
#1835 continuation beside it already is (`startup.ts:509`): through
`enqueueStructuredMessage`, with `operationId` and `clientMessageId` both set to
its deterministic id (`interruptedCodexContinuationOperationId`, `:623`),
`policy: "queue"`, `turnId: null`, its recovery origin, and startup's own
`client`, `registry` and `interruptionContinuation: true`. The deputy exemption
(`structuredMessageDelivery.ts:1067`–`:1072`) accepts that id beside an
obligation id, still only with the dependency set, so a deputy's cut turn is
continued exactly as today. The continuation then has a reservation, an owner
row, a deadline and a record before the command leaves the process. A lost
reply leaves the reservation `delivery-uncertain` with `evidence-unreadable`;
the admission answers `transportUncertain`; the startup pass collects it as a
failure and throws after every host was tried (B2), and its retry either finds
the operation in the journal (`existingByKey`, `:671`) or re-admits under the
same key, where `admitDurably` re-arms the reservation and the command carries
the same operation id, which the journal deduplicates. A `queue` send on a
capable Codex host becomes a native entry at the journal (P18) exactly as the
direct command did.

### A2. Direct admissions: the row and the record before the command

Three paths admit a message straight into the journal, with no reservation of
their own behind the operation they admit: the operator's terminal retry (P14),
startup's retry of a failed interrupted-Codex continuation (P19b), and the
Queue-for-Codex hand-off (P25). Today only P14 writes a row, and only after the
command. Each now writes its direct-admission row and opens its record
**before** the command, under an operation id known before the command.

**The row.** `recordDirectAdmission(operationId, source)` generalizes
`recordDeliveryRetryAttempt` (`registry.ts:9289`) and is written through
`deliveryWrite` (label `delivery.direct-admission`, the row's operation id).
`source` is one of:

- `{ retryOf, identity? }`: the row copies its identity from the retried
  operation's row or reservation, as today. When nothing durable names the
  retried operation (a continuation older code admitted into the journal only),
  the caller-supplied `identity` is adopted. Today that case answers
  `false` and the retry goes ahead with nothing durable behind it; after this
  change a retry with neither a durable predecessor nor an identity is refused
  before the command.
- `{ identity }`: a fresh hand-off (P25), marked `directAdmission:
  "native-queue-add"`.

An identity is what the row stores today: conversation, original key, command,
request digest, content digest, evidence text and image count. Its request
digest comes from the same function the reservation uses for the same payload
(`deliveryRequestDigest`, extracted from `inspectDeliveryReservation`), so an
adopted row and a later reservation under that key agree. The write is
idempotent: an existing row for the operation (for a hand-off, for the same
conversation and key) is returned as it is, and a different digest under the
same key is a conflict. `deliveryId` names the reservation when there is one and
the operation id otherwise; a row whose `deliveryId` names no reservation is the
shape compaction already leaves behind, and `sendReceiptFor`
(`sendSettlement.ts:305`) answers from it.

**Settlement.** The settlement code reads a self-settled row through one
predicate, `attemptOwner` (today `retryAttemptOwner`, `sendSettlement.ts:272`):
`retryOfOperationId` set, or `directAdmission` set. The sweep's set
(`settleDueSends` `:660`–`:662`), the subject and deadline (`:548`, `:595`), the
settle (`settleProjection` `:904`) and `settleDeliveryRetryAttempt`
(`registry.ts:9374`, renamed `settleDirectAdmission`) take the generalized
predicate. Everything specific to retries (generation binding, the presentation
operation) keeps reading `retryOfOperationId`.

**The sequence**, the same at all three callers:

1. Row write; refused → nothing is sent, and the caller gives its existing busy
   answer (the route's `retryRecordUnavailable` 503 for P14, the queue route's
   503 `retryable` for P25, a startup failure retried next pass for P19b).
2. `recordWait` opens the record: `checking`, "admitting to the runtime
   journal" (P25: "handing the message to Codex's queue"), original key,
   admission time and deadline from the row.
3. The command (`client.retryOperation` for P14 and P19b, `client.command` with
   `operationId` set for P25).
4. `queued`/`pending` → `queued` (rule (a) step 4 guard); `delivered` or another
   terminal receipt → the row and record settle from it; a thrown call →
   `evidence-unreadable`, attempt counted, under the same step 4 guard, queue
   kicked (the P7 rule); a
   definitive refusal (the 409 family, or a `rejected` receipt) → the row
   settles `failed`, `lost`, with the refusal, and the record with it.

**A retry id another request already holds** (round 8). The deterministic id
below is not reserved for the retry: a hand-off may supply it as its own
`operationId` (A8) before the retry is asked. `recordDirectAdmission` returns
or reopens an existing row for a retry only when it is an attempt of the same
send: a retry row (`retryOfOperationId` set, no `directAdmission`) whose
`retryOfOperationId` is the operation being retried or whose `deliveryId` is
that operation's reservation. Any other row is refused with
`RETRY_ATTEMPT_ID_OWNED_ELSEWHERE`, which the route answers `409` before it
writes a record or sends the retry; the other request's row, record and entry
stay as they were. A retry of the same send keeps converging on its row, as
the replay below does.

The operation ids: a terminal retry's id is deterministic,
`retry_<sha256(previous operation id)>` (`runtime-host/journal.ts:190`, `:964`),
exported once from `contracts.ts` as `terminalRetryOperationId` with a test
pinning it to the id the journal's `retryOperation` returns (`journal.ts` keeps
its own copy and is not edited). The hand-off's id is minted by its row write
and placed on the command (A8).

**P19(b)'s adoption** (critique 2, finding 6). Startup retries the failed
original once (`startup.ts:672`–`:681`). When that original was admitted by
older code, the registry knows nothing of it. Startup holds its whole identity
anyway: the conversation, the operation id and key
(`interruptedCodexContinuationOperationId`, `:623`, both the same), the text
(`INTERRUPTED_CODEX_CONTINUATION_TEXT`), `policy: "queue"`, `turnId: null` and
the origin it would stamp (`:687`–`:695`). It passes that identity, so the
retry's row, record and deadline exist before `client.retryOperation`. The
sweep then ends the retry at its deadline when the journal stays unreadable
(P11), A3 restores its record after a crash, and the next startup pass reads the
journal's current retry leaf (`currentRetryLeaf: true`, `:712`) and retries
nothing once a leaf exists. When the retry never reached the journal, the next
pass sends it again under the same deterministic id and finds its row
(idempotent); a row the sweep has already ended is not sent again. So the
retry reaches the host at most once.

A pass that finds the retry's row already written (a repeated pass after a
lost reply, or one whose lookup of the original answered before another pass
admitted the retry) asks `admissionRecordStanding` before its first note, as
the route's retry and the hand-off do (round 9): it continues a record a
startup pass wrote (`checking` "admitting to the runtime journal" or
`evidence-unreadable` "the runtime journal did not acknowledge the retry", no
executor) without restarting its clocks, and leaves a record the queue leads
as it stands. Its later notes keep the step 4 guard. Before this, only the
later notes were guarded, and the first one replaced the executor's
`dispatching` record, its clocks and its stall, while the journal deduplicated
the retry correctly.

- **P13** is different: the same operation is re-armed, so there is no new row.
  `DeliveryProgressStore.rearm(operationId, conversationId, note)` reopens a
  terminal record (terminal cleared, attempt + 1, phase and progress dated now,
  `stalledSince` cleared, `wakeLostAt` kept as evidence) and creates one when
  missing. Only the retry route calls it, in the step after
  `rearmUncertainDeliveryForOperation` returns a new live authorization, which the
  route reaches only once the journal's `retry` action claim has won
  (`http.ts:813`). The reopened record says `checking` for the claim and the
  journal's re-arm, then `queued` on its answer. The deadline is re-read from
  the re-armed reservation.

**P13 replay and interrupted rearm (round 10).** A journal operation already
`pending` or `queued` with an open reservation is an active retry. Its HTTP
replay answers under the same operation without acquiring the conversation's
actuation section, which the queue may hold across a stalled host read. It
preserves the executor's entire record, including phase, attempt, stall and
deadline. A `delivering`/`applying` replay retains the existing 409 refusal and
also preserves that record (P13 × P8/P16). A missing record is restored from
the reservation before the response. For an actual authorization, the route
takes the section, re-reads journal status, and the registry mutation returns
whether it really rearmed the row. Only a new rearm resets the progress
attempt. A continued rearm carries its existing admission record.

A new rearm clears the executor of the ended attempt; this is persisted by the
progress store and remains cleared after restart (P13 × P9). The next held
reconcile can then name its session read, recovery and republish under A5.
Every later write checks its current ownership. If a claim is refused after
the rearm, the record names `checking` with the writer refusal as detail, or
`evidence-unreadable` for changed ownership, with a bounded next check and a
queue kick. If the journal commits the original operation but its answer is
lost, the record names the lost acknowledgement as `evidence-unreadable`, has
that same next check, and kicks reconciliation. A queue that already advanced
the record keeps its phase and clocks. Recovery uses the original operation
and key and introduces no second input.

**P14 replay and post-reservation recovery (round 10).** A replay whose journal
lookup returns a queued retry leaf first records its durable owner, then asks
`admissionRecordStanding`. It immediately opens a missing progress record from
that owner's original key, admission time and deadline. An existing queue-led
record remains byte-for-byte unchanged. A later A3 sweep is recovery for a
crash and cannot replace this requirement before a successful HTTP response.

When the hosted-conversation check refuses admission after the retry owner was
written, the route records `recovering-host` before recovery, `checking` with
“publishing the recovered host before retry admission” during republish, and
`checking` with the admission detail for the next retry. Each step retains the
same attempt and a bounded next check, marks a still-owned active step stalled
within the stall bound, and passes its last written record to the next guard.
A parallel queue's progress is preserved at every step and in the lost-answer
catch. Recovery before reservation does not cover this sequence.

### A3. The sweep restores what the record missed

The settlement sweep timer (`structuredDeliveryController.ts:1902`) already
reads the registry snapshot every 15 s. In that order:

1. **Open reservations without a record.** It walks the open reservations
   (`held`, `assigned`, `delivery-uncertain`) and the open direct-admission rows
   (retry attempts and hand-offs), and opens the record of any that has none:
   reason from the reservation (`held` → its switch reason through
   `recordWait`, `assigned` → `checking`, `delivery-uncertain` →
   `evidence-unreadable`, a direct-admission row → `checking`, until the
   queue's listing says where it is), detail "recorded from the delivery
   record", dated from the
   admission time so an active phase shows its stall at once. `held` is listed
   on purpose: it is outside the settleable set (`sendSettlement.ts:535`).
2. `mirrorSettledReceipts` as today.
3. **Recent endings without a record.** It walks `deliveryOperationOwners` rows
   whose `terminalState` is set and whose `settledAt` is at or after the
   store's completeness mark, and for each operation the store holds in neither
   memory nor its file, writes a terminal record: original key
   `clientMessageId`, kind, admission time `createdAt`, the conversation, the
   ending's time `settledAt`, and the state and reason
   `mirrorReceiptProgress` derives from `sendReceiptFor` (delivered;
   `uncertain` where a duplicate is possible; `failed` otherwise). Owner rows
   cover every ending this design needs: a delivered, rejected or cancelled
   reservation (its row is synced at the ending, `registry.ts:2489`–`:2511`),
   a discard (`discardDeliveryForOperation`), a retry leaf and a hand-off
   (their own direct-admission rows), a failed launch's first message and a
   retired account's held send (their reservations' rows). The store method
   (`backfillEnded`) writes the record with the existing retention and nothing
   else: no rearm, no wake, no dispatch.
4. `settleDueSends` as today.

**The completeness checkpoint** (critique 2, finding 5). The mark step 3 starts
from is a checkpoint the store keeps in its own file: one row,
`checked_through`, in a meta table beside `delivery_progress`. Its meaning:
every ending whose owner row settled before it has a record in this file. Two
rules keep that true:

- A sweep that finished steps 1–3 sets the pending checkpoint to its registry
  snapshot time minus one sweep interval (the margin covers a row stamped just
  before the snapshot whose commit was not yet visible to it).
- The store writes the pending checkpoint only in a flush, in the same
  transaction as every record still owed at that moment (`flush` already writes
  the whole owed set in one transaction, `deliveryProgress.ts:281`–`:323`). A
  record the sweep backfilled, or one any writer changed before the sweep, can
  therefore never be missing from a file whose checkpoint is past it. A flush
  that fails keeps both owed.

**A store that cannot be read proves nothing** (round 7). Each step asks the
store `presence(operationId)`: `present`, `absent`, or `unknown` when the file
could not be read. `unknown` is never treated as present for coverage: nothing
is written over it, and `restoreMissingRecords` answers that the sweep was
incomplete, as it does when a backfill throws. The controller takes the
checkpoint only after a complete sweep, so a sweep that could not read the
store leaves the mark where it was and the next sweep checks the same endings
again. A load that failed is tried again (at most once per 250 ms), and the store
counts as loaded only after a read succeeds, so a file that comes back is read.

At load the mark is the stored checkpoint. With no checkpoint (no file, an
empty file, a file written by an earlier build, an unreadable meta row) the
mark is the start of the record retention
(`DELIVERY_PROGRESS_TERMINAL_RETENTION_MS`, 14 days): emptiness proves nothing,
so the first sweep checks every ended owner row the store would still keep,
newest first, up to `TERMINAL_ROW_LIMIT`. That costs one pass over the owner
rows already in the sweep's snapshot, point reads of the progress file for the
operations missing from memory, and one batch of terminal records, once, on the
first start after the build or after the file is lost. After each sweep the mark
in memory moves to the new checkpoint.

The critique's counterexample, run against these rules: a valid empty file, a
send reserved and settled, a crash before its record flushed. The file has no
checkpoint (no sweep had flushed one) or one older than the reservation, so the
restarted Viewer's mark is at or before the send's `settledAt`, step 3 finds an
ending without a record, and `backfillEnded` writes it under its original key.
A checkpoint newer than the ending can only come from a sweep that saw the
ending, and the record that sweep mirrored or backfilled reached the file in the
same flush as the checkpoint.

This covers what A1 cannot: a record owed when the Viewer died (the store
writes 20 ms behind, longer while its file is busy), open or already ended; a
send claimed or ended by the inventory sidecar, which owns no store. Its bound
is the sweep interval; A1 is the primary and gives the moment.

### A4. The watchdog asks the reservation before calling a wake lost

`unlistedWakeDue` (controller `:839`) handles overdue records the journal does
not list. For each one it now reads the reservation:

- the operation is the acting operation of its conversation's lane or section:
  skip it; its own phase and stall stand (the queue already applies this rule
  to its own lanes, `structuredDeliveryQueue.ts:1324`);
- the conversation has a running lane or held section, and this is another of
  its `assigned` reservations: observer rule (a) step 5;
- the reservation is `held`: write it through `recordWait`, which derives
  `switching-accounts`, `switch-after-turn` or `switch-failed` from the
  conversation's migration phase;
- otherwise: `wake-lost` and a migration tick, as today.

The tick is the only thing that claims a send its own request left `assigned`
(a host recovery in progress, a claim refused behind an earlier admission), so
a Viewer always registers one. With `LLV_ACCOUNT_CONTROLLER_DISABLED=1` it is
the held-delivery drain (`src/lib/accounts/migration/heldDeliveryDrain.ts`), a
`reconcileMigrations` pass with `deliveryOnly`, which claims, delivers,
reconciles and cancels orphans but never advances, rolls back or cleans up a
switch. A process with no tick registered records the lost wake as such, so its
receipt says the send can only be fenced and sent again. On 2026-12-16 the
switch had removed the tick with the rest of the controller, and every send to
one idle seat waited behind an unclaimed one until its settlement deadline.

### A5. The drain records what it decides, and leaves the acting record alone

A genuine P13 rearm clears the ended executor before any new queue execution
(P13 × P9, round 10). A restarted store reads that cleared owner, allowing this
reconcile to record session, recovery and republish waits within the bound.
An active P13 replay preserves the live executor under A2.

A reconcile of an uncertain row writes only on a record no queue executor
leads (no `executorId`, not ended), and asks that again at each write, since a
queue may list the operation while the reconcile waits. Earlier revisions
skipped every reconcile write (`heldDrainProgress`), on the premise that the
queue owns that record; round 9 showed the premise false on the lost-ack
branch (P7): the admission's own record (`evidence-unreadable`, no executor)
stayed on its old cause while the reconcile read the session, recovered a
reclaimed host or republished one, so a recovery that hung was named nowhere.
The reconcile now records those waits exactly as an assigned drain does (the
`recovering-host` note before `recover`, the session read and republish as
tracked `checking` steps, the outcome's wait), counts no attempt, and leaves a
led record's phase, clocks and stall as they are. A reconcile whose runtime
read fails (`heldOutcomeDuringRuntimeSynchronization` returns
`delivery-uncertain`) writes `evidence-unreadable` with its cause under the
same rule. The first revision assumed one failed read proved the queue could
not list the journal either; round 8 showed a queue dispatching the same
operation through a journal that still answered, whose phase, clocks and stall
that note replaced. A failed read proves nothing about the journal, so a led
record is left as it stands.

**The inventory sidecar claims nothing** (round 9). The coordinator drain
also runs in the inventory sidecar, which owns no `DeliveryProgressStore`
(`ownedDeliveryProgressStore` answers null there), so every wait the drain
records before the journal holds a structured send (the session read, a
reclaimed host's recovery, a republish) would be recorded nowhere, and A3
cannot help: it restores only a record that is missing, and the Viewer's
record of such a send exists (`awaiting-host`). `HeldDeliveryPort.actuates()`
answers false in the sidecar (`deliveryPort.ts`, the same mark the legacy
drain already used), and `drainHeldDeliveries` then neither claims nor
reconciles the item. The send stays `assigned` (or `delivery-uncertain`) for
the Viewer's pass, which the record's due wake brings (A4), and which records
every one of those waits on the original key. The sidecar still settles a
request-local payload it finds unclaimed, a registry write with no input.

Every wait the drain decides before its command is recorded before it is
awaited (round 8). The dead-host recovery inside the drain writes
`recovering-host`, "the conversation's host was reclaimed", before
`recover` is called, so a recovery that hangs is named and stalls within the
bound like P4's; a refused recovery leaves the reservation for the next pass,
recorded `awaiting-host`, with no input. The runtime session read and the
republish of a dead host are tracked the way the queue's own reads are: kept
off the record while they answer within the stall bound (4 s), so a pass does
not restart the phase the send already shows, and recorded as `checking` from
when they began once they last. The drain reports
the waits it decides itself through an optional port method,
`HeldDeliveryPort.wait(delivery, reason, detail)`, implemented in
`deliveryPort.ts` with `recordWait`: a claim refused for the lock (`checking`,
on the drain's own item), and a section held by another actuator or a lane
already running for the conversation (`conversation-busy`, through the
observer rule only, so the holder's acting record is never rewritten).

### A6. The native queue records its waits

The P1 record carries the native entry from admission (`queued` once the
journal answers). From the queue's listing on:

- the status read is a `checking` step like any other, tracked on the lane
  for a native add as for a send, with no turn replaced and no control
  ownership, so an unanswered read shows "reading the delivery journal status"
  and its stall from the moment it began; an unreadable status
  (queue `:1521`–`:1527`, today `continue` with no note) writes
  `evidence-unreadable`, "delivery journal status is unavailable";
- `NativeQueueExecutor.execute` takes a third argument, `note(reason, detail)`,
  passed through `nativeQueueExecute`, and reports each wait it answers `false`
  for: the switch the entry follows has not committed (`:53`,
  `switching-accounts`); the switch's successor has no host yet (`:68`, `:82`,
  `awaiting-host`); the host's health cannot be read (`:81`,
  `evidence-unreadable`); and `dispatching` just before the `prepared`
  transition (`:90`). The queue writes each with its retry wake. Any other
  `false` (`:83`) keeps the last reason and sets the retry wake, so the
  watchdog still sees a due wake;
- the executor's own reads before its first recorded phase (its status read,
  the native queue journal read, the input's preparation and the host's
  health) take a fourth argument, `step(detail, read)`, passed through
  `nativeQueueExecute`. The queue runs each as one of its own `checking` steps
  on the conversation's lane, so a read that has not answered shows
  "reading the delivery journal status" (or its own step) and its stall from
  the moment it began, after the queue's own status read answered (round 8).
  The `prepared` CAS and the turn fences are unchanged. The two reads the
  executor makes after a failure (its status read and the native journal read
  that decide whether another executor owns the entry,
  `nativeQueueExecutor.ts` `catch`) run through the same `step`, so one that
  hangs is named and stalls within the bound too (round 9);
- an add's first actuation passes the durable settlement fence every send
  passes (#1131): `execute` takes a fifth argument, `settled()`, the queue's
  own `readSettled` under the add's operation id, tracked as the step
  "reading the durable delivery record". It is asked right before the
  `dispatching` note and the `prepared` CAS, after the awaits that precede
  them. A settled answer refuses the entry in the native journal
  (`refused`, "delivery was settled before this executor reached it; the
  message was never handed to Codex's queue"), so no add is ever sent and the
  ended record stands; an unreadable answer writes `evidence-unreadable`,
  "durable delivery record is unavailable", and answers `false`, so nothing is
  sent until the record can be read. It covers a direct hand-off and a
  converted queue send alike, and every later executor after a restart, since
  the fence is read from the registry each time. An entry already prepared or
  acknowledged never reaches it: its receipt is past `queued`/`pending`, and
  reconciliation of a submitted entry is unchanged (round 9);
- after the acknowledgement the journal answers `queued` while Codex holds the
  entry in its own queue (`journal.ts:596`): the record says `awaiting-turn`,
  "held in Codex's own queue", a passive phase, until the proof settles it
  `delivered` (`journal.ts:597`) or a removal settles it `failed`.

A Queue-for-Codex hand-off (A8) is the same native entry from the journal on,
with the entry id equal to the row's operation id, so every note above applies
to it unchanged. Codex's acknowledgement is recorded as `awaiting-turn`; only
the proof ends the record `delivered`.

### A7. The watchdog runs through startup

The watchdog timer returns while startup is pending (controller `:1889`), so
for the minutes a startup can take nothing marks a stall or replaces a lost
wake on any conversation, registered or not. The guard drops `startupPending`.
What keeps an unregistered host safe is already there: the safety pass reaches
targets through the same drain that registration events already request during
startup, and `deferTarget` (controller `:861`) defers an unregistered host's
target and notes `startup` on its records (queue `:1014`–`:1015`). Stall
marking and lost-wake detection only write records; lane reconciliation reads
host evidence for lanes that exist, which only registered hosts have.

### A8. The Queue-for-Codex hand-off gets a row before its command

The composer's queue action (`queueForCodex`, `TmuxComposer.tsx:4284`) posts
`action: "add"` to `/api/runtime/queue`, and `handleNativeQueue` sends it
straight to the journal (`nativeQueueHttp.ts:131`) with no operation id, so the
journal mints one (`runtime-host/journal.ts:494`). It is an operator's message
like any other, accepted the moment the journal commits it; the second critique
reproduced an admitted entry whose reply was lost, `503`, and no record. For
`add` only (the panel's controls on an existing entry are unchanged), the route
now runs A2's sequence:

1. The checks it makes today (origin, authorship, images, files, the parse),
   then `recordDirectAdmission(…, { identity })` for the conversation and the
   request's idempotency key. The identity's command is the parsed native add;
   its digest covers what the journal's request hash covers (the command
   without `operationId` and `origin`, `journal.ts:494`–`:500`), so a
   different body under the same key is the same conflict the journal answers.
   The row comes back with its operation id, minted on first admission and the
   same for every replay of the key.
2. The record opens (`checking`, "handing the message to Codex's queue").
3. `client.command` carries that `operationId`. The journal's key check comes
   first (`journal.ts:506`–`:512`), so a replay of the key answers the one
   operation it holds; otherwise it admits the add with entry id equal to the
   operation id (`nativeQueue.admit`, `:534`).
4. The answers stay what the browser reads today (`useNativeQueue.ts:160`, the
   identity check, is not edited): `202` with the journal's receipt on
   `queued`/`pending`; `409` with the receipt on a `rejected` one (`no-claim`,
   `unsupported-capability`, `stale-generation`, `stale-turn`, `:2011`–`:2021`),
   whose row then ends `failed`, `lost`; `503` on a thrown transport, with the
   record at `evidence-unreadable` and the queue kicked. The browser keeps its
   unresolved row on a `503` and replays the same envelope, which reaches step
   3 under the same operation id.

Five cases the direct command never had to decide:

- **A replay of a key whose entry the queue already leads.** The replay's
  command is sent again so the journal answers it, but the route opens the
  `checking` record only when the operation has no open record, carries on one
  the route wrote itself (its `checking` or its lost-acknowledgement note), and
  writes nothing over a record the queue or the native executor moved (rule
  (a) step 4). A replay of a `queued` or acknowledged hand-off keeps the
  executor's phase, clocks, wake and stall, and the entry is added once
  (round 8). An adopted older operation is opened only under the same rule.

- **A supplied operation id that names another admission.** The add may carry
  its own `operationId`. When a row or reservation already holds that id for a
  different conversation, key or payload (an open or an ended owner), the row
  write refuses with the key conflict, `409`, before any command; the other
  owner's row, record and entry are left exactly as they were, and nothing of
  it is answered to this request.

- **A replay whose row has ended** (the sweep ended it at its deadline) sends
  nothing. The route answers the journal's receipt for that operation when the
  journal holds it, a refusal ("never reached Codex's queue; queue it again")
  when the journal answers that it holds no such operation, and `503` when the
  journal cannot be read.
- **A key first admitted before this build** answers `replayed` with the
  journal's older operation id. The route then settles its own row `failed`,
  `lost` (nothing was admitted under that id), writes a row for the journal's
  operation with the same identity, and opens that operation's record, so the
  entry the browser was waiting for has an owner from this answer on.
- **A switch in flight.** The hand-off writes no reservation, on purpose. A
  `delivery-uncertain` reservation keeps the coordinator from creating the
  successor (`successorCreationReady`, `coordinator.ts:636`), while the native
  executor waits for that commit before it prepares an entry
  (`nativeQueueExecutor.ts:53`); a reservation would make the two wait on each
  other until the settlement deadline. The row is invisible to the coordinator,
  the journal still decides admission against the browser's binding, and the
  executor still follows the switch, as today.

From the journal on, the entry is P18's: the queue's notes (A6), and the native
`settled` callback (`structuredDeliveryController.ts:766`), which today settles
a reservation by entry id, settles the row through `settleDirectAdmission`
when the operation is a direct admission (off-loop, C3). The settlement deadline
is the row's, with the in-turn ceiling while the recipient's turn runs, the same
bound a converted entry gets from its reservation.

### A9. A legacy send reserves before it types

`deliverConversationMessage` reserves only when the registry already knows the
conversation (`delivery.ts:739`, `:803`). A request that names only a pid (the
conversation-host route accepts one, `handlers.ts:310`, and passes it on at
`:570`) or a transcript the registry has no conversation for reaches
`actuateConversationMessage` with no reservation (`:890`) and types into the
pid's pane (`:986`–`:1001`), the resumed root or the relay. Two requests under
one key type twice, and nothing records or bounds either.

At the lookup (`:739`), before the superseded check, the dead-host recovery
and the reserved branch read it, the send now resolves the transcript it
addresses: the conversation id the registry holds, else the path, else the
scanner entry of the pid (a conversation id the registry does not hold is
resolved through the path or pid the same way, never trusted) (the known pids are those entries' pids, `tmux.ts:574`). Then the
conversation:
`conversationForPath(entry.path) ?? ensureConversation(entry.engine,
entry.path, null)`, the rule `beginRegistryResume` already applies on this same
ladder when it resumes that path (`agent/transcriptHost.ts:806`–`:808`), written
off-loop (`conversation.ensure`, C2). The send then takes the reserved branch,
so it holds the actuation section, writes the reservation and its record (A1),
and a replay of its key is answered from the reservation (`delivery.ts:853`).
The transcripts the ladder types into are every engine the registry keeps
conversations for: Claude, Codex and Copilot. The first revision named only
Claude and Codex, which turned a live Copilot pid the ladder had always typed
into into a `404` (round 8, a wrong premise); a Copilot pid or path now
registers its conversation the same way, reserves under its original key, and
a replay of the key is answered from the reservation. A
pid or path that names no such transcript (a shell, an OpenClaw log) is refused before anything
is reserved or typed, with today's answers (`403` "process is unknown to the
viewer", "file is unknown to the viewer"), now given ahead of actuation. A request
that still names no conversation after that (only an unknown conversation id,
no path, no pid) is refused `404` "conversation is unknown to the viewer"
before anything is reserved or typed. After this the unreserved call at `:890`
is reached only by a caller that already claimed the reservation
(`reservedDeliveryId`, the drain).

## Rule (b): drains per conversation

### What already satisfies (b)

- Delivery queue: one lane per conversation, the pass races `passBudgetMs`
  (5 s), a lane that outlives it keeps its conversation, its end runs another
  pass, a lane whose operation settled elsewhere is released.
- Watchdog: marking is synchronous; evidence reads are detached and bounded by
  `reconcileReadMs`; the safety pass is the bounded queue pass.
- Settlement: due sends start per conversation, `running` stops a second sweep
  from settling the same conversation, reads bounded by 10 s.
- Terminal projection repairs and native-queue reconciliation are detached per
  operation and per conversation.

### B1. Lanes and a leased advancement permit in `reconcileMigrations`

The per-conversation callback of the loop at `coordinator.ts:1212` becomes a
lane, started and not awaited:

1. The loop keeps today's synchronous snapshot filters (pending, uncertain,
   parked, active migration). A conversation whose lane is running is skipped
   and marked for a rerun; its other `assigned` reservations get
   `conversation-busy` through the observer rule, and its acting operation is
   left alone.
2. The lane runs today's body for that conversation in today's order:
   successor cleanups owed for it (moved here from the sequential loop at
   `:1184`, which ran before every drain), uncertain reconciliation, orphan and
   rollback cancellations, advancement, post-commit drain, parked-switch drain.
3. **Advancement permit.** `advanceConversationMigration` runs under one
   process-wide permit, handed over in arrival order. The permit passes to the
   next waiting lane when the holder's call returns, or when the holder has
   kept it for `ADVANCEMENT_LEASE_MS` (equal to `HELD_DRAIN_PASS_BUDGET_MS`),
   whichever comes first. A holder whose lease ran out keeps running in its own
   lane and keeps its own conversation; it holds no other lane. Advancements
   that end within the lease run one at a time, as today. When one hangs (A's
   provider `create`, `verify` or `publishHost` never answers), the next lane
   starts within the lease, and at most one more starts per lease interval
   while earlier ones still run.
   - A late answer stays safe. A's lane is the only actor advancing A in this
     process, since a pass skips a conversation whose lane runs. Every
     advancement write is fenced by the migration's revision and operation id
     (`transitionConversationMigration`, the creation owner in
     `persistMigrationProviderReceipt` `:1001`, `ownsPublication` `:1016`, and
     `commitSuccessor` with revision, operation and receipt `:1064`); the
     provider's publication is idempotent per operation
     (`provider.ts:1468`–`:1483`). A's held sends stay `held` until A's commit
     carries them to the successor (`registry.ts:1470`–`:1478`) and A's own
     lane drains them, claimed once each. So a late A publishes once, commits
     once and delivers each input once.
   - The admission's forced switch (`structuredMessageDelivery.ts:1257`) and
     the operator retry command's advancement (`conversationCommand.ts:346`)
     stay outside the permit: each advances one conversation inside its own
     request, as today.
4. After the loop the pass waits for its lanes until
   `HELD_DRAIN_PASS_BUDGET_MS` (5 s, beside `ACCOUNT_MIGRATION_PASS_INTERVAL_MS`
   in `controllerSignal.ts`; `options.passBudgetMs` for tests), then runs the
   board repair and intent completion on what has finished.
5. A lane that outlived its pass, or was marked for a rerun, calls
   `requestAccountMigrationTick()` when it ends. The sidecar has no tick
   registered and keeps its 60 s poll.
6. Lanes and the permit live on `process` (the same reason as the actuation
   sections: Next evaluates instrumentation and routes in separate bundle
   realms); `heldDrainBusy(conversationId)` answers a running lane's acting
   operation for A4 and A5.

`drainHeldDeliveries` keeps its signature and its per-item order. Each item is
still claimed and delivered inside `tryConversationActuation`, so a claim and
its journal admission stay ordered within the conversation (#1709), and a
section held by an HTTP send is left for the tick its release requests.

Ownership across processes is unchanged: lanes, sections and the permit are per
process; the registry claim (`assigned` → `delivery-uncertain`) decides which
process actuates a reservation, and the journal's operation id decides that the
host gets it once.

The controller's `running` promise now waits at most one pass budget plus the
cycle's other bounded steps, so a tick requested for conversation B is served
while A's lane is still held.

### B2. Startup admits its continuations per conversation

Both continuation loops in startup (`startup.ts:499`, `:663`) start every
conversation's admission at once and wait for all of them; continuations of
one conversation stay one after another. Each admission is bounded by its own
calls' deadlines (3 s per socket call). The bookkeeping after each result is
unchanged (`:522`–`:546`), and the failures are collected and thrown after
every host was tried (`:1672`–`:1676`), so one host's unanswered or failed
admission neither delays nor skips another's. At most one host input per
continuation comes from its deterministic operation id and the journal's
operation-id dedup, unchanged.

## Rule (c): every delivery write off the loop

### C0. One generic write

`AgentRegistry.whenWriterHeld` (`registry.ts:5192`) becomes public as
`deliveryWrite(correlation, write)`. Its contract is the existing one: `write`
makes exactly one registry mutation and reads no snapshot first. Two methods
read a snapshot to decide whether to mutate (`terminalizeFailedSpawnDeliveries`
`:6541`, `drainDeadSupersededHeldDeliveries` `:9163`); each is split into a
read-only candidate check and its mutation, which re-checks inside the
transaction as it does today. Every other method below goes straight to
`this.mutate` (checked for each). The existing named wrappers
(`holdDeliveryOffLoop`, `beginDeliveryAttemptOffLoop`,
`recordDeliveryOutcomeOffLoop`, `recordDeliveryOutcomeForOperationOffLoop`, …)
stay. A call site that was synchronous becomes `await`ed; the functions that
gain an `await` are listed in "What changes".

Two more pieces:

- `deliveryWriteNow(correlation, write)`, the non-waiting write: one
  non-blocking `BEGIN IMMEDIATE` (the store's existing `tryBeginWrite`), the
  mutation in the same synchronous step when it succeeds, and a refusal sampled
  into `blockingWaits` with its label and zero duration when it does not. It is
  synchronous, so it runs where an `await` cannot (C5).
- A write that depends on a state read before the wait decides on it again
  inside the transaction it waited for, and the caller returns that answer
  (round 9); `acquired` by itself says only that the write ran. The wait can last seconds, and another
  writer (a claim, a cancelled switch) can move the row meanwhile. The
  withdrawals (P23) are the case found: both read `held`, waited, and then
  answered `withdrawn` for a row an attempt had claimed in between, which the
  Telegram rotation reads as permission to send under a new key.
  `withdrawHeldDelivery(id, operationId, reason)` ends the row only while it
  is still `held` under the operation the caller saw, and answers
  `withdrawn`, `too-late` (delivered) or `unknown`.
- `RegistryWriterBusyError`, thrown by a coordinator step whose write was
  refused. `advanceConversationMigration` treats it as it treats
  `SuccessorPendingError` (`coordinator.ts:1081`): it returns the latest
  conversation unchanged, so the next pass resumes from the durable state.

### Every write, its effect, its label and its refusal

Grouped by where it runs. "Viewer" is the Next process; "sidecar" is the
inventory worker. Effects: **create**, **claim**, **rearm** (re-arm or
requeue), **settle** (an ending), **bind** (moves a row to another generation
or migration, or holds a conversation's sends), **advance** (moves a switch that
holds sends towards its commit).

**C1. Account-migration coordinator (Viewer fast controller and sidecar)**

| Site | Write | Effect | Label | A refused acquisition |
|---|---|---|---|---|
| `coordinator.ts:1144` | `beginDeliveryAttempt` | claim | `delivery.claim` | nothing claimed; stays `assigned`; `checking` noted; next pass |
| `:1136` | request-local `failed` | settle | `delivery.settle` | stays; next pass |
| `:1162` | `recordDeliveryOutcome` failed `lost` (unactuated bound) | settle | `delivery.settle` | stays `delivery-uncertain`; Note 1 |
| `:1163` | `requeueUnactuatedDelivery` | rearm | `delivery.requeue` | stays `delivery-uncertain`, reconciled under its original key; Note 1 |
| `:1166` `:1168` | `recordDeliveryOutcome` | settle | `delivery.settle` | stays `delivery-uncertain`; the next pass reconciles; the journal replays the same operation |
| new (Note 2) | `recordDeliveryOutcome` failed `lost` with the payload's rejection | settle | `delivery.reject` | stays `delivery-uncertain`; the next pass reaches the same rejection before any command |
| orphan cleanup in `coordinator.ts` | `terminalizeOrphanedHeldDelivery` | settle | `delivery.cancel` | stays; **the lane ends without draining that conversation this pass**. Inside the acquired writer, recheck operation, state, attempt, assignment, generation, migration and absence of durable ownership. An owner or claim published during acquisition preserves the payload; the next drain sends once |
| `:1259` | `terminalizeRolledBackMigrationDelivery` | settle | `delivery.cancel` | same: no drain this pass |
| `:956` `:1288` | `rollbackConversationMigration` | bind | `migration.rollback` | the migration and its rows stay as they were; the lane ends; next pass |
| `:1064` | `commitSuccessor` (`settleDeliveriesAtCommit`) | bind, settle | `migration.commit` | stays `verifying`, held rows stay held; the next pass publishes again (idempotent per operation) and commits |
| `:1326` then `:1320` | `recordAutoBalanceOutcome`, then `setMigrationIntentState` `complete` (order swapped, so a refused completion repeats an idempotent outcome write and never loses it) | none on rows | `migration.intent` | the intent stays `draining`; the next pass writes both |
| Reservation admission/outcome and registry startup | `compactDeliveryReservations` | removes ended rows, writes owner rows | existing write admission | no periodic global compaction; see `../perf/viewer-idle-workers.md` |
| `:912` `:961` `:965` `:976` | `transitionConversationMigration` (waiting-turn → requested → preparing → successor-starting, the successor launch profile) | advance | `migration.transition`, the migration's operation id | `RegistryWriterBusyError`; the migration stays in its phase at its revision; the next pass repeats the step from there |
| `:937` | `transitionConversationMigration` restoring the creation fence | advance | `migration.transition` | busy; the fence phase is restored by the next pass's same check |
| `:997` | `recordMigrationContinuityPath`, called by the provider inside `create` | advance | `migration.continuity` | the port's `recordContinuityPath` becomes `(pathname) => Promise<void>` (`contracts.ts:395`) and the provider awaits it where it calls it today (`provider.ts:1585`, `:1752`–`:1753`, `:1770`, `:1782`). Claude records before the fork file exists (#889), so a refusal throws before anything is written; Codex records after its fork, which its per-operation journal keeps (`provider.ts:1657`–`:1705`). Either way `create` throws busy, and the next pass calls `create` with the same migration operation, which returns the same successor (Claude's identity is `candidateUuid(operationId)`, `:1579`; Codex recovers the journaled fork) |
| `:1001` | `persistMigrationProviderReceipt` | advance | `migration.receipt` | busy; `providerReceipt` stays null, the next pass's `create` for the same operation returns the same successor, and the receipt is persisted then. One successor |
| `:1112` | `transitionConversationMigration` to `failed-recoverable` | advance | `migration.transition` | busy, raised from the catch and handled by the lane as a pass with no change; the migration keeps its phase and the next pass meets the provider failure again |
| `:850` `:853` `:856` `:858` | successor cleanup: `queueSuccessorCleanup`, `completeSuccessorCleanup`, `recordSuccessorCleanupFailure` | none on rows | `migration.cleanup` | a refused queue still runs the provider cleanup, logged; if that cleanup also fails, the discarded successor is left as a crash before the queue write leaves it today. A refused completion or failure record leaves the pending cleanup row, which the next pass's cleanup loop (`:1184`) finishes |
| `:805` `:835` | `markMigrationBoardPlacementProjects`, `markMigrationBoardProjects` | none on rows | `migration.board` | the marks stay unwritten; the next pass derives the same repair plan from the durable migration and writes them |

**C2. Admission and request routes (Viewer)**

| Site | Write | Effect | Label | A refused acquisition |
|---|---|---|---|---|
| legacy reseat in `migration/conversationCommand.ts` | `requestConversationReseat` | bind, advance | `migration.reseat-request`, correlated with the returned migration operation | retryable 503; no migration or delivery change |
| pane account switch in `delivery.ts` | profile and `requestConversationReseat` in one mutation | bind, advance | `migration.reseat-request`, correlated with the returned migration operation | 503 `REGISTRY_WRITER_BUSY`; profile, migration and accepted send unchanged; no rollback writer is needed |
| waiting-pick withdrawal in `structuredControls.ts` and `migration/conversationCommand.ts` | `withdrawConversationReconfigure` | bind | `migration.withdraw-pick`, the pick operation | retryable 503; pick and accepted sends remain intact; the current claim result is decided inside the mutation |
| native hand-off in `nativeQueueHttp.ts` | `recordDirectAdmission` | create | `delivery.direct-admission`, correlated from the returned owner | retryable 503; nothing admitted. Fresh and replayed successful waits name the original operation minted or recovered by the write |
| `structuredMessageDelivery.ts:578` `:1201` | `requestConversationMigrationToActiveAccount` | bind | `migration.reseat-request` | before any reservation: refused as `REGISTRY_WRITER_BUSY` with `admission: "refused"`, as a refused hold is today |
| `:1483` | `retryUncertainDelivery` | rearm | `delivery.rearm` | stays `delivery-uncertain`; answered with `uncertainReservationFailure` |
| `:1578` | `requeueHeldDelivery` | rearm | `delivery.requeue` | stays `assigned`, unclaimed; answered `held`; `checking` noted |
| `:1596` `:1610` | `recordDeliveryOutcome` | settle | `delivery.settle` | stays `delivery-uncertain`; the answer follows the journal's receipt; the drain or the sweep projects it |
| `:836` `:861` `:1399` `:1423` `:1458` | `terminalizeHeldDelivery` | settle | `delivery.terminalize` | answered `held` (accepted) and recorded with the refused write named; Note 2 decides how it ends |
| `:1490` | held injection `terminalizeHeldDelivery` | settle | `delivery.terminalize` | answered `held`; the switch's commit fails it with the injection reason (`registry.ts:1446`), or a rollback returns it to the same thread |
| `delivery.ts:826` | `holdDelivery` → `holdDeliveryOffLoop` | create | `delivery.hold` | refused before any reservation (`REGISTRY_WRITER_BUSY`, `admission: "refused"`) |
| `delivery.ts:868` | `beginDeliveryAttempt` → off-loop | claim | `delivery.claim` | stays `assigned`; answered `held`; the drain delivers a text payload and fails a request-local one (`coordinator.ts:1136`) |
| `delivery.ts:858` `:865` `:882` | `discardDelivery` (request-local) | settle | `delivery.discard` | stays; the existing 409 answer; the drain fails it as request-local |
| `delivery.ts:885` | `requeueHeldDelivery` | rearm | `delivery.requeue` | stays as it was; answered `held` |
| `delivery.ts:982` | `recordDeliveryArtifacts` | records paths before typing | `delivery.artifacts` | nothing is typed: the send fails before actuation, its images are deleted and the reservation discarded through the same path as `:1093` (refusal of that discard: stays, the drain fails it) |
| `delivery.ts:954` | `recordDeliveryOutcome` delivered | settle | `delivery.settle` | stays `delivery-uncertain` (absorbing; a replay answers verify-first); the sweep ends it unverified at its deadline; Note 3 |
| `delivery.ts:955` `:1093` | `discardDelivery` after nothing was typed | settle | `delivery.discard` | stays; the drain or the sweep ends it |
| `http.ts:601` | `recordDeliveryOutcomeForOperation` delivered | settle | `delivery.settle` | the answer still reports the journal's delivery; the queue's projection or the sweep writes it |
| `http.ts:662` | `discardDeliveryForOperation` | settle | `delivery.discard` | the existing 503 `retryable` (`:669`–`:673`); the journal already holds the discard, so the sweep projects it, and a repeated discard converges (`claimDeliveryAction` answers discard as the winner) |
| `http.ts:819` | `rearmUncertainDeliveryForOperation` (returns whether authorization is new) | rearm | `delivery.rearm` | nothing re-armed; 503 `retryable` |
| `http.ts:833` | `beginDeliveryAttempt` | claim | `delivery.claim` | the existing 503 `retryable`; the journal has not re-armed the operation yet |
| `http.ts:88` (moved before the command, A2) | `recordDirectAdmission` (today `recordDeliveryRetryAttempt`) | create | `delivery.direct-admission` | the existing `retryRecordUnavailable` 503, now before anything is sent |
| `action.ts:22` | `setMigrationIntentState` `stopped` (Stop) | settle | `migration.stop` | 503 `retryable`, "the stop could not be recorded; nothing changed"; the intent keeps draining |
| `action.ts:37`, `conversationCommand.ts:345`, `engine.ts:1544` | `retryConversationMigration` | bind | `migration.retry` | routes: 503 `retryable`; engine: throws, and the engine waits and asks again (`engine.ts:2060`–`:2061`) |
| `conversationCommand.ts:305` | `cancelConversationSwitch` | bind | `migration.cancel` | 503 `retryable`; nothing cancelled |
| `conversationCommand.ts` keep-current; `structuredControls.ts` current-account selection | `releaseSwitchHold` through correlated `deliveryWrite` | bind: releases the barrier of accepted sends | `delivery.release-switch-hold`, the request operation or held switch operation | 503 `retryable`; hold and messages stay eligible and unchanged; a retry releases the hold once; kick follows commit |
| `conversationCommand.ts:322` | `rollbackConversationMigration` | bind | `migration.rollback` | 503 `retryable`; nothing rolled back |
| `seatTickSources.ts:614` `:616` | `recordDeliveryOutcomeForOperation`, `recordDeliveryOutcome` | settle | `delivery.settle` | answers null (not settled), as for an undecidable verdict; the next tick reads it again |
| `seatTickSources.ts` `withdrawWake` | `withdrawHeldDelivery` (wake withdrawal): ends the row only if it is still `held` under the operation read before the wait | settle | `delivery.withdraw` | answers `unknown`, the existing answer for an undecided withdrawal; a row claimed during the wait answers `unknown` and stays as the claim left it |
| `reportReplies.ts` `withdraw` | `withdrawHeldDelivery` (reply withdrawal), the same precondition | settle | `delivery.withdraw` | answers not withdrawn and the journal fallback decides; a row claimed during the wait is left to its attempt, and only the journal's own CAS can answer `withdrawn` for it |
| `structuredSpawn.ts:399` | `recordDeliveryOutcome` delivered (first message) | settle | `delivery.settle` | stays; the queue's terminal projection or the sweep settles it from the journal |
| `structuredSpawn.ts:407` | `recordDeliveryOutcome` delivery-uncertain (first message timed out) | settle | `delivery.settle` | stays as it was: a claimed first message is already `delivery-uncertain`; an unclaimed one is delivered by the drain under its key |
| startup P19 | through `enqueueStructuredMessage` and the retry row (adopted identity included) | as above | as above | as above; startup counts the refusal as a failure and its retry repeats under the same key |
| `nativeQueueHttp.ts:131` (P25, A8) | `recordDirectAdmission` for the hand-off; on a pre-build replay, the `lost` ending of its own row and the row for the journal's operation | create, settle | `delivery.direct-admission` | before the command: `503` `retryable`, nothing sent; the browser keeps its unresolved row and replays. After a pre-build replay: the answer is the journal's receipt as today, and the next replay repeats the adoption |
| `delivery.ts:739` (P17, A9) | `ensureConversation` for a transcript the registry does not know | create (the conversation the reservation needs) | `conversation.ensure` | refused before any reservation (`REGISTRY_WRITER_BUSY`, `admission: "refused"`); nothing typed |

**C3. Delivery queue, controller and startup (Viewer)**

| Site | Write | Effect | Label | A refused acquisition |
|---|---|---|---|---|
| controller `:864` | `holdForFailedSwitch`, written before the switch is failed in the journal | bind | `delivery.switch-hold` | the port answers false; the queue leaves the switch `applying` and listed, so it still blocks the conversation's later messages, and keeps the hold owed; its next pass writes the hold, then fails the switch, and the messages settle `account switch failed: …`. A restart before then finds the same listed switch and applies it again, as after a crash inside it |
| `structuredReconfigure.ts` account switch | `requestConversationReseat` (adopts the fenced deliveries into the switch's migration) | bind | `delivery.reseat`, the switch's operation id | the executor throws `REGISTRY_WRITER_BUSY`: no migration requested, the claim stays `applying`, the switch is requeued and stays listed, blocking the held sends; the next pass repeats the claim and the reseat under the same operation |
| `structuredReconfigure.ts:106` `:121` | `claimConversationReconfigure`, `settleConversationReconfigure` (release kept deliveries) | bind | `delivery.reconfigure` | the executor throws `REGISTRY_WRITER_BUSY`; the effect is still listed; next pass |
| controller `:767` | native `settled` → `recordDeliveryOutcomeForOperationOffLoop` | settle | `delivery.native-settle` | stays `delivery-uncertain`; the sweep settles it from the journal, which already holds the entry's ending |
| controller `:435` | startup `recordDeliveryOutcomesForOperations` (one batch) | settle | `delivery.startup-settle`, first operation id | outcomes stay owed; the acknowledgement to the journal is sent only after a durable write, so the journal's retention keeps them; the drain and the sweep project them |
| `startup.ts:1335` | `drainDeadSupersededHeldDeliveries` (split, C0) | settle | `delivery.superseded` | skipped this pass; the next startup pass runs it |
| controller `:766` (P25) | native `settled` → `settleDirectAdmission` for a hand-off row | settle | `delivery.native-settle` | the row stays open; the sweep settles it from the journal, which holds the entry's ending |

**C4. Hygiene (inventory sidecar)**

| Site | Write | Effect | Label | A refused acquisition |
|---|---|---|---|---|
| `reaperRuntime.ts:870` | `terminalizeStaleUndeliverableHeldDelivery` (#652): rechecks operation, attempt, assignment, generation and current liveness inside the acquired mutation | settle | `delivery.hygiene` | stays; next cycle; a retry or new live owner during the writer wait preserves the send and returns no terminalized id |
| `:893` | `terminalizeRolledBackMigrationDelivery` | settle | `delivery.hygiene` | stays; next cycle |
| `:925` + `:928` | `terminalizeHeldDelivery` then `rollbackConversationMigration` | settle, bind | `delivery.hygiene`, `migration.rollback` | a refused ending skips that conversation's rollback this cycle, so the pair stays together; next cycle |
| `:935` | `setMigrationIntentState` `stopped` (no progress) | settle | `migration.stop` | the intent stays `draining`; next cycle |
| `:972` | `terminalizeFailedSpawnDeliveries` (split, C0) | settle | `delivery.hygiene` | next cycle |

The hygiene sites run only in the sidecar (`migration/controller.ts:149`–`:153`,
`:335`–`:337`), so a synchronous wait there blocks the sidecar's loop and with it
the sidecar's own drain lanes, never the Viewer's. The rule applies all the
same: the sidecar drains accepted sends too. `runReaperCycle` already awaits;
`terminalizeStaleUndeliverableHeldDeliveries` becomes async.

**P22 × P13 (round 10).** The candidate snapshot only schedules a hygiene
write. Inside that write, the current row must still name the candidate's
operation, attempt, assignment and generation and satisfy the current stale
uncertain/liveness predicate. The caller reports only the guarded mutation's
returned result. A rearmed assignment or a live owner appearing during the
SQLite writer wait remains deliverable; an unchanged stale candidate ends.
This applies C0's existing read-before-wait rule to the #652 convergence.

**C5. Launch failure and account retirement (Viewer, sidecar)**

Both are atomic on purpose: a launch's failure and its first message's ending
are one transaction (#653), and a retirement moves every path under the home
and ends what can never run on it in one transaction (#1857). Each stays one
mutation; only how its lock is waited for changes.

| Site | Write | Effect | Label | A refused acquisition |
|---|---|---|---|---|
| `failSpawn` (`registry.ts:6503`) and `failStructuredSpawn` (`:6563`) gain `failSpawnOffLoop` and `failStructuredSpawnOffLoop`, the same transaction through `deliveryWrite`; every caller awaits them: `tmux.ts:1485` `:1505`; `structuredRecovery.ts:434`, and its second call, where the account authorization is lost after the recovery's admission (the first revision listed only the ownership refusal beside it; round 8); `structuredSpawn.ts:495` `:786` `:788` `:896` `:997` `:1336` `:1361` `:1379` `:1394` `:1407` `:1434` `:2473` `:2477`; controller `:1071`; `pipelines/engine.ts:692` `:716` `:1329` (the `failStageLaunch` port becomes async); `tasks/[id]/spawn/route.ts:432` `:437` `:447` `:510`; `spawnCommand.ts:826` `:827` `:1026` `:1027` `:1033` `:1034` `:1214` `:1403` | ends the launch and its never-attempted first message | settle | `spawn.fail`, the first message's operation id (`spawn_message_<launchId>`) | the launch keeps its state and its first message stays held, which is what a crash just before the write leaves. The stale-launch convergence (`terminalizeStaleStructuredSpawns`, `structuredSpawn.ts:948`, in the sidecar's reaper cycle) fails a structured launch past its setup bound, and its own `failSpawn`/`failStructuredSpawn` ends the first message in that transaction; the failed-spawn convergence (C4 `:972`) repairs either ordering. The caller's own answer is unchanged (it is already on its failure path). A tmux launch has no first-message reservation (only structured spawns write one, `structuredSpawn.ts:619` `:1478` `:1793`), so its refused failure leaves only its receipt, as a crash at that point does today |
| `beginSpawnRequest`'s membership refusal (`registry.ts:5482`–`:5483`) | fails a receipt created in the same synchronous call, before any first message exists | none on rows once narrowed | — | stays synchronous. The failed-spawn sweep inside `failSpawn`/`failStructuredSpawn` is narrowed to the launch being failed (`terminalizeFailedSpawnDeliveriesInFile(file, launchId)`), so this call touches no delivery row; other launches' rows are the convergence's (C4), which already repairs them |
| `retireAccount` (`registry.ts:8037`) from the removal's step 4 (`accounts/removal.ts:758`) | path rewrite, pins, owed deliveries ended with the account-removed reason, parked migrations settled | settle, bind | `account.retire` | `deliveryWriteNow`. The removal runs inside the accounts registry file lock, whose waiters spin with a synchronous sleep (`accounts/codex.ts:296`–`:320`, `claude.ts:282`); holding it across an `await` would let a same-process waiter spin on the loop while the holder cannot run. So the write makes one attempt and never waits. A refusal takes the step's existing failure branch (`putHomeBack`, journal cleared, `removal.ts:759`–`:765`): nothing retired, the held sends still held, and the operator's dialog answers that the registry was busy and to try again |
| `retireAccount` from removal recovery (`removal.ts:834`) | the same | settle, bind | `account.retire` | `deliveryWriteNow`; a refusal is the recovery's existing `return null` ("busy: retried by the next listing", `:835`–`:837`) |

The C5 inventory also includes the restoration branches in `removal.ts`:

| Site | Write | Effect | Label | A refused acquisition |
|---|---|---|---|---|
| accounts commit failure | owned `restoreSnapshot` | bind, restore | `account.retirement-rollback`, stable removal operation | `deliveryWriteNow`; keep the archive and the retiring journal with its rewrites. A later recovery finishes the documented retirement; no send is replayed |
| commit failure of an in-place retirement (`retireAccountInPlace`: an engine's hidden default home, a Copilot home) | owned `restoreSnapshot` | bind, restore | `account.retirement-rollback`, stable removal operation | `deliveryWriteNow`; the account stays listed and launchable, what the retirement settled stays settled, and the answer asks for the removal again, which finishes it |
| archiving recovery, including a home already renamed back | `rewriteAccountPaths` | bind | `account.archive-recovery`, stable removal operation | `deliveryWriteNow`; return null and retain the journal. After a successful acquisition, restore the home and its generation paths; clear the intent only afterward |

Note 1: leaving a never-dispatched send claimed (a refused requeue at `:1163`,
or a refused `lost` failure at `:1162`) changes how it can end. With the host
back, the reconcile admits it and it is delivered once. With the host still
unreachable at its deadline, it ends `unverified` (resend behind verification)
where a requeue would have ended it `lost`. That answer is conservative and
needs a refused lock and an outage together.

Note 2: today the C2 terminalize sites answer `failed` after a synchronous
write. An answer of `failed` over a reservation that is still live would invite
a resend under a new key while the drain may still deliver the first, so a
refused terminalize answers `held`, and the reservation must still end the way
admission decided. Each reason admission can reach after the reservation now
has its ending outside the request:

- **Payload the recovered host cannot take** (`:1463`–`:1469`). One predicate,
  `payloadRefusal(capability, engine, refs)`, decides unsupported images and the
  encoded-size limit, and both admission and `deliverHeldAttempt` call it, the
  drain just before `progress.wait("dispatching")` and the command
  (`structuredMessageDelivery.ts:1015`–`:1026`). The drain cannot see the
  upload's base64, so both compute the encoded size from the stored refs
  (`4 · ⌈bytes / 3⌉` per image); admission's figure changes only for an upload
  whose base64 carried whitespace or no padding. The drain answers
  `{ outcome: "rejected", cause }` and the coordinator records `failed` with that
  cause and the `lost` disposition (C1 `delivery.reject`). Today's capability
  check at `:1018` tests support only; the size limit is new to the drain.
- **Held injection** (`:1490`): an injection the switch overtook between the
  preflight and its reservation is recorded `switching-accounts` before its
  ending is awaited, so the accepted send has its record during the lock wait;
  a written ending settles it `failed`, a refused one keeps the recorded hold
  (round 8). The request then answers 503 with the operation id and an
  unconfirmed delivery (#4889): an injection is reported accepted only after
  its writer acknowledged it. A resend of the same key while the switch is
  pending names that same operation: unconfirmed while its reservation is
  unsettled, its recorded ending once it settled. Changed text under a failed
  key is refused with nothing reserved. The commit fails a held injection with the
  injection reason (`registry.ts:1446`, `NOT_CARRIED_DELIVERY_REASONS`), and a
  rollback returns it to its own thread, so it is never replayed into the
  successor's. The first revision's extra drain guard for this case is cut: it
  duplicated the commit's decision.
- **Unpublished or failed resume** (`:836`, `:861`, `:1399`, `:1423`): the
  reservation is an accepted send whose host could not be raised; the drain
  retries the resume, delivers once it works, and fails it at the unactuated
  bound (`unactuatedFailure`) otherwise.

Note 3: a legacy send that was typed and whose `delivered` write was refused
stays absorbing and ends unverified at its deadline. The legacy path has no
journal to prove arrival later, so the answer is conservative and needs a
refused lock at that moment.

## At most one host input

| Scenario | The fence that decides it (unchanged) |
|---|---|
| Two actuators claim one reservation (two passes, Viewer and sidecar, HTTP and drain, legacy and drain) | registry claim `assigned` → `delivery-uncertain`, one winner |
| A resend, a reconcile, a lost-ack retry or a startup retry commands the same operation | journal admission is idempotent per operation id and key; a replay adds no effect |
| Two executors read the same operation as `queued` (succession, rebind) | `delivering` written only from `pending`/`queued` (`fromStatuses`); a retired lane acts on nothing |
| A native entry read by two executors | `prepared` written only from `pending`/`queued` (`journal.ts:602`), and the entry's mutation identity |
| A send settled while unreachable | `settled` fence read before actuation; settlement fences the journal first. A native add (hand-off or converted send) reads the same fence right before its `prepared` CAS; settled, the entry is refused in the native journal, unreadable, nothing is sent (A6, round 9) |
| A held send withdrawn while an attempt claims it | the withdrawal's `held` check runs inside the write it waited for (`withdrawHeldDelivery`); a claimed row is never ended under its attempt and never answers `withdrawn`, so no second send is authorized (C0, round 9) |
| Late evidence or a late acknowledgement | settles the same operation; never writes input |
| Operator's unknown-fate retry | journal `claimDeliveryAction("retry")` must win; same operation re-armed, never automatically |
| Terminal retry, from the route or from startup | a new operation with a deterministic id, only on a terminal `failed`/`rejected` original; startup retries once (`!existing.receipt.retryOfOperationId`, `startup.ts:674`) |
| A late advancement answer after its lease ran out | migration revision and operation fences; the commit carries each held row once |
| A legacy send typed with no answer | the reservation stays absorbing; a replay answers verify-first (`delivery.ts:853`) |
| A payload admission rejected, whose ending was refused | `payloadRefusal` runs before the drain's command |
| A Queue-for-Codex hand-off replayed after a lost reply, or adopted from a pre-build key | the journal's key check answers the operation it holds (`journal.ts:506`–`:512`); the row gives every replay the same operation id; one native add per entry id (`nativeQueue.admit`, `:534`), `prepared` only from `pending`/`queued` |
| A legacy send whose request named only a pid, sent twice under one key | the reservation it now writes (A9); the second request is answered from it (`delivery.ts:853`) |
| A switch advancement whose write was refused, then repeated | the migration revision and operation fences; `create` for the same migration operation returns the same successor; the commit carries each held row once |
| A launch failure or retirement whose write was refused | nothing changed, so the fences that applied before still apply: the first message or held send is claimed once by whoever delivers it under its own operation id, or ended by the convergence or the retried removal |

What this design adds touches none of them: records are observational, lanes
and the permit add scheduling within the existing sections, claims and
revision fences, and an off-loop write commits the same mutation in the same
transaction it waited for. A precondition read before that wait is decided
again inside the transaction (C0); round 9 found two that were not (the
withdrawals) and one fence a native add skipped (the durable settlement), and
both rows above now hold.

## Findings map

| Round | Finding | Path | Rule | At `dc8769080` | This design |
|---|---|---|---|---|---|
| 4 | P1 accepted send unexplained when the effect listing fails | P8, P1 | (a) | fixed: `noteAdmitted`, `noteUnlisted` | A1 opens it at the reservation; A3 backstop |
| 4 | P1 writer-lock wait on the shared loop at admission | P1, P2 | (c) | fixed for hold and claim | C2 covers the rest |
| 4 | P2 late acknowledgement leaves progress `uncertain` | P12 | (a) | fixed: `settle` promotion, mirror | kept |
| 5 | P1 outage / deferred-claim admission without a record | P2, P6 | (a) | fixed: `noteHeldWait` | folded into A1's single writer |
| 6 | P1 lost admission acknowledgement has no record | P7 | (a) | **open** | A1 |
| 6 | P1 held-send recovery serializes conversations | P9, P10 | (b) | **open** | B1, A4 |
| 6 | P2 held-delivery writes take the synchronous lock | P9 | (c) | **open** | C1 |
| critique | P1 startup continuation admission and retry bypass the reservation; loops serialize hosts | P19 | (a), (b), (c) | **open** | A1 (through `enqueueStructuredMessage`), A2 (row and record before the retry command), B2 |
| critique | P1 WRONG-PREMISE native and legacy accepted sends exempted | P17, P18 | (a), (c) | **open** | A1 legacy steps, A6, C2 legacy rows, C3 native settle |
| critique | P1 one stuck advancement holds another conversation's switch and sends | P9 | (b) | **open** (and in B1 of the first revision) | B1 leased permit |
| critique | P2 (c) inventory missed discard, commit, rollback, Stop, hygiene, failed-spawn cleanup | P9, P20–P24, P8 | (c) | **open** | C1–C4 inventory; premise correction: hygiene runs in the sidecar |
| critique | P2 `conversation-busy` from a later pass erases the acting operation's stall | P9, P10 | (a) | first revision only | rule (a) step 5, `actingOperation`, A4, A5 |
| critique | P2 an ending lost at a crash is never restored | P11, P15 | (a) | **open** | A3 step 3 |
| critique | P2 refused terminalize lets the drain deliver an over-limit image | P4 | (c) refusal | first revision only | Note 2: shared `payloadRefusal` |
| critique | P2 watchdog paused for every conversation during startup | P10, P15 | (a) | **open** | A7 |
| critique 2 | P1 WRONG-PREMISE direct native queue adds are accepted sends outside the enumeration | P25 | (a), (c) | **open** | A2 row and record before the command, A8 (operation id from the row, ended-row and pre-build replays, no reservation so the switch is untouched), A6 notes, C2/C3 writes |
| critique 2 | P1 legacy sends without a registry conversation skip the reservation | P17 | (a), (b), (c) | **open** | A9: resolve or register the addressed transcript's conversation, then the reserved branch; refuse what names no transcript |
| critique 2 | P2 advancement writes left synchronous | P9 | (c) | **open** | C1 advancement rows, async `recordContinuityPath`, `RegistryWriterBusyError` resumes next pass with the same successor |
| critique 2 | P2 WRONG-PREMISE deferred atomic transactions settle accepted messages synchronously | P24, P26 | (c) | **open** (the first revision deferred them) | C5: launch failure off-loop at every caller, the in-registry call narrowed to its own launch; retirement as a non-waiting write |
| critique 2 | P2 empty-file completeness mark skips the crash ending it promises | P11, P15 | (a) | first revision only | A3 checkpoint persisted with the records it covers; retention-wide fallback without one |
| critique 2 | P2 journal-only continuation retry has no owner or bound | P19(b) | (a) | first revision only | A2 adoption: the retry's row from startup's known identity before the RPC |
| 7 | P1 a failed switch whose hold the lock refused lets its messages through to the source account | P8, P21 | (c) refusal | open at `0ceb54b7f` | C3 `delivery.switch-hold`: the hold before the failure; refused, the switch stays listed and owed |
| 7 | P1 a legacy request naming a conversation id the registry does not hold skips the reservation | P17 | (a), once | open at `0ceb54b7f` | A9: the unknown id resolves through path or pid, else `404` before anything is typed |
| 7 | P1 a hand-off's supplied operation id returns another key's owner and ends it | P25 | (a), once | open at `0ceb54b7f` | A8 fourth case: identity checked, `409`, the other owner untouched |
| 7 | P2 the account reseat inside a switch waits for the lock on the loop | P8, P21 | (c) | open at `0ceb54b7f` | C3 `delivery.reseat` |
| 7 | P2 a lost acknowledgement's note overwrites the record the queue already moved | P7, P14, P19, P25 | (a) step 4 | open at `0ceb54b7f` | rule (a) step 4 `stillOwnsRecord` at all four catch sites, kick kept |
| 7 | P2 a legacy held drain records no phase while it types | P9, P17 | (a) | open at `0ceb54b7f` | A1 legacy paragraph: the drain's claimed reservation handed to the actuation |
| 7 | P2 an unreadable progress file lets the checkpoint skip an ending | P11, P15 | (a) | open at `0ceb54b7f` | A3 `presence`, incomplete sweep takes no checkpoint, load retried |
| 7 | P2 an unanswered native status read shows no `checking` step | P18, P25 | (a) | open at `0ceb54b7f` | A6: native adds tracked by `checking` |
| 8 | P1 a terminal retry whose id another request's hand-off holds rewrites and ends that owner | P14, P25 | (a), once | open at `8bb90fa54` | A2 "A retry id another request already holds": lineage checked before the row is returned or reopened, `409` before any record or command |
| 8 | P1 WRONG-PREMISE A9 refused a live Copilot pid the ladder always typed into | P17 | (a), once | open at `8bb90fa54` | A9: every engine the registry keeps conversations for reserves; a shell or log pid is still refused untyped |
| 8 | P2 a replayed hand-off rewrites the executor's phase and clocks before its command | P25 | (a) step 4 | open at `8bb90fa54` | rule (a) step 4 `admissionRecordStanding`; A8 fifth case; the terminal retry route and adoption under the same rule |
| 8 | P2 WRONG-PREMISE one failed runtime read replaced the queue's acting record | P9 | (a) step 4 | open at `8bb90fa54` | A5 corrected: a reconcile's unreadable note only on a record no queue executor leads |
| 8 | P2 the native executor's own status, journal, prepare and health reads were untracked | P18, P25 | (a) | open at `8bb90fa54` | A6: the executor's `step` runs each as the lane's `checking` step |
| 8 | P2 a held drain recorded `recovering-host` only after the recovery returned | P9 | (a) | open at `8bb90fa54` | A5: recorded before `recover`; the session read and republish tracked as steps |
| 8 | P2 a switch-raced injection had no record while its ending waited for the lock | P1, P5 | (a) | open at `8bb90fa54` | A1 table row; Note 2 "Held injection" |
| 8 | P2 WRONG-PREMISE the inventory sidecar typed legacy sends with no progress writer | P9, P17 | (a) | open at `8bb90fa54` | the sidecar leaves legacy actuation to the Viewer (`actuatesLegacy`, `deliveryPort.ts`); the deferral of sidecar records is withdrawn |
| 8 | P2 the recovery's authorization refusal still failed its launch on the loop | P4, P9 | (c) | open at `8bb90fa54` | C5: `structuredRecovery.ts` second call through `failSpawnOffLoop` |
| 9 | P1 a native add the durable record ended is still handed to Codex | P18, P25, P11, P15 | once | open at `0ea702c31` | A6: the settlement fence before the `prepared` CAS; settled refuses the entry, unreadable sends nothing |
| 9 | P1 a withdrawal answers `withdrawn` for a row an attempt claimed during its writer wait | P23 | (c) refusal, once | open at `0ea702c31` | C0: `withdrawHeldDelivery` decides `held` inside the transaction; both ports return its answer |
| 9 | P2 an outage replay overwrites the queue's active record | P2, P3, P4, P16 | (a) step 4 | open at `0ea702c31` | A1: `recordAdmissionWait`, the admission standing at each replay note |
| 9 | P2 startup's first retry note clobbers a queue-led record | P19b, P16 | (a) step 4 | open at `0ea702c31` | A2: `admissionRecordStanding` before the first startup note |
| 9 | P2 a lost-ack reconcile records none of the waits it performs | P9, P7 | (a) | open at `0ea702c31` | A5 corrected: reconcile waits recorded on a record no queue leads, rechecked at each write |
| 9 | P2 the native executor's reads after a failure are untracked | P18 | (a) | open at `0ea702c31` | A6: both reads through `step` |
| 9 | P2 a migration-raced request-local reservation waits on its discard with no record | P17, P5 | (a), (c) refusal | open at `0ea702c31` | A1: the record opened after the hold, the discard named, ended or left by its outcome |
| 9 | P2 WRONG-PREMISE the sweep restores the sidecar's structured pre-journal waits | P9 | (a) | open at `0ea702c31` | A5: the sidecar claims no held send (`HeldDeliveryPort.actuates`); Notes corrected |
| 10 | P1 hygiene ends a retry assigned during its SQLite writer wait | P22 × P13 | (c), once | implemented this round | C0/C4: current attempt and liveness checked in the acquired mutation; return its guarded answer |
| 10 | P2 retry-uncertain replay resets the active queue record | P13 × P8/P16 | (a) step 4 | implemented this round | A2: queued replay bypasses the acting section and preserves every clock and executor |
| 10 | P2 new rearm retains an ended executor | P13 × P9 | (a) | implemented this round | A2/A5: clear ended ownership on genuine rearm, persist across restart; active replay retains it |
| 10 | P2 lost uncertain retry acknowledgement or refused claim has no cause or wake | P13 | (a) | implemented this round | A2: guarded cause, bounded next check and kick after durable rearm |
| 10 | P2 terminal retry replay returns a leaf with no progress | P14 | (a) | implemented this round | A2: restore from durable owner under admissionRecordStanding before response |
| 10 | P2 post-reservation retry recovery continues to report admission | P14 × P9/P16 | (a) step 4 | implemented this round | A2: recovery, republish and retry steps carry the last guarded record and bounded stall |
| 10 | P2 keep-current and current-account selection release held sends synchronously | P21 | (c) | implemented this round | C2: correlated delivery.release-switch-hold; retryable refusal preserves the hold; kick after commit |

Earlier rounds, all fixed at this head and kept: round 1 (async probe followed
by a synchronous write → `withWriter`; one stalled conversation stopped the
watchdog → detached reconciliation; the stall hidden behind interaction → the
resting stall line; a read/write wait recorded as a lost wake → `checking`
steps); round 2 (an injection repeated after executor change →
`fromStatuses`; settlement on the synchronous lock → off-loop `settleProjection`;
one conversation stopped every settlement → per-conversation sweep; a hung steer
observation called a lost wake → `activeSteers`); round 3 (a hung terminal
repair blocked the pass → detached repairs; an unbounded interrupt evidence
read → `reconcileReadMs`; waits outliving a lane never stalled → stall marked
from the record).

## Test map

### Tests added on this branch

Round 10 uses the production retry route, real SQLite registry and
RuntimeJournal, StructuredDeliveryQueue, and a child process holding the
SQLite writer. The failing-first records and paired gate evidence are kept
in the stage's local verification artifact.

| Finding | Regression | Path and decisive assertion |
|---|---|---|
| hygiene/retry race | `reaperRuntime.test.ts`, “stale uncertain hygiene rechecks … after the SQLite writer wait” | P22 × P13 / C4; retry, new-attempt and live-owner cases survive; unchanged candidate ends with its existing content and uncertainty semantics |
| uncertain replay | `http.retryProgress.test.ts`, checking/dispatching replay cases | P13 × P8/P16 / A2; entire active record unchanged; one original operation and one host input |
| ended executor | `deliveryProgress.test.ts`, “a new rearm clears the ended executor …”; `http.retryProgress.test.ts`, restarted reconcile case | P13 × P9 / A2/A5; cleared owner persisted; stalled session read named within 4.1 s; existing A5 recovery/republish and live-executor regressions retained |
| lost acknowledgement/refused claim | `http.retryProgress.test.ts`, lost-ack/refused-claim/queue-won cases | P13 / A2; real journal commit then lost answer; cause, bounded wake and kick; restart drain delivers once; queue advancement survives |
| missing leaf record | `http.retryProgress.test.ts`, terminal replay cases | P14 / A2; immediate original key, admission, reason, deadline; active queue record unchanged |
| recovery after reservation | `http.retryProgress.test.ts`, terminal retry recovery case | P14 × P9/P16 / A2; hosted check refusal after owner write; recovery/republish/admission named; stalled wait and one leaf/input |
| current-account release | `structuredControls.test.ts`, keep-current/current-account writer cases | P21 / C2; both entry points, heartbeat <150 ms, operation-correlated asynchronous writer refusal, unchanged hold/message, successful replay |

The retained follow-up paths have these focused regressions:

| Path | Regression file | Decisive assertion |
|---|---|---|
| P9 / C1 orphan cancellation | `accounts/migration/coordinator.writerWait.test.ts` | Owner publication and attempt claim during a real 600 ms writer hold survive cleanup; later drains deliver once. The unchanged ownerless control still cancels |
| P16 live same-key replay | `runtime/http.retryProgress.test.ts` | Checking and dispatching retain the entire progress record, reservation, attempt and deadline; one raw host input |
| P21 / C2 legacy reseat | `conversations/[conversationId]/migration/route.test.ts`, `delivery.test.ts` | Both entry points keep heartbeat below 50 ms with a 600 ms holder; successful waits name the migration; refusal preserves the original send and pane profile; later reseat drains once |
| P21 / C2 waiting-pick withdrawal | `runtime/structuredControls.test.ts` | Both callers keep heartbeat below 50 ms, correlate the pick, preserve it on refusal, and release the original send once on replay; an intervening claim remains atomic |
| Shared progress read | `hooks/useDeliveryProgress.dom.test.tsx` | 65 simultaneous subscriptions from two conversations read their stalls within ten seconds in bounded batches; each answered batch publishes independently while another stays pending until poll abort. Failed reads, poll aborts and unsubscribe preserve other readings. The hook adds no rendered change or locale-dependent behavior |
| P26 / C5 retirement restoration | `accounts/removal.writerWait.test.ts` | Busy rollback and archive recovery never wait synchronously; listed and retired-in-place homes retain durable intent through refusal and a rename interruption; later recovery restores and sends once, or completes retirement without replaying |
| P25 / C2 native hand-off | `runtime/nativeQueueRuntime.test.ts` | Fresh and replayed writer waits name the returned original operation; one native add |

The merger's #2572 attribution names these six files, each run individually:
`accounts/migration/coordinator.test.ts`, `accounts/removal.test.ts`,
`reaperRuntime.test.ts`, `runtime/http.test.ts`,
`runtime/structuredDeliveryController.migration.test.ts`, and
`runtime/structuredMessageDelivery.test.ts`. The named assertions passed on
the merged head before the round-10 source changes; their designed behavior
and assertions are retained. Each handed finding was reproduced at its
specified production seam before its respective fix.

Round 7, one per finding, each failing on `0ceb54b7f`:
`structuredAccountIntent.test.ts` "a failed move whose hold the lock refused
keeps its barrier …" (P8, P21; (c) refusal, once, next pass and restart);
`delivery.test.ts` "a legacy send naming a conversation id the registry does
not hold …" (P17; (a), once); `nativeQueueRuntime.test.ts` "a hand-off whose
supplied operation id names another key's owner …" (P25; once), "a hand-off
whose acknowledgement is lost after Codex already holds the entry …" (P25;
(a) step 4) and "a native entry whose journal status read has not answered …"
(P18; (a), once); `structuredDelivery.integration.test.ts` "an acknowledgement
lost after the queue already moved the record …" (P7; (a) step 4);
`structuredReconfigure.test.ts` "an account switch's reseat waits for the
registry lock off the loop …" (P8, P21; (c) with a real lock holder, and its
refusal); `coordinator.test.ts` "a legacy held drain records dispatching on
the original key …" (P9, P17; (a), once); `deliveryProgress.test.ts` "a
progress file the sweep cannot read proves no ending …" (P11, P15; (a)).

Round 8, one per finding, each failing on `8bb90fa54`:
`sendSettlement.test.ts` "a terminal retry whose attempt id another request's
hand-off owns is refused …" (P14, P25; once, no RPC, the replay idempotent);
`delivery.test.ts` "a live Copilot pid remains messageable …" (P17; (a), once);
`nativeQueueRuntime.test.ts` "a replay of a hand-off the executor already
acknowledged …" (P25; (a) step 4, once) and "the executor's own status read,
after the queue's answered, shows that step and its stall …" (P18; (a), once);
`structuredMessageDelivery.test.ts` "a reconcile whose runtime read fails
leaves the record a queue executor leads …" (P9; (a) step 4), "a held drain
names the host's recovery … before awaiting it …" (P9; (a), no input) and "an
injection a switch overtook between preflight and its reservation …" (P1, P5;
(a) with a real SQLite lock holder, refused and written endings);
`coordinator.test.ts` "the inventory sidecar types no legacy send …" (P9, P17;
(a), once); `structuredRecovery.test.ts` "an account authorization lost after
the recovery's admission ends its launch off the loop …" (P4, P9; (c) with a
real lock holder, and its refusal).

Round 9, one per finding, each failing on `0ea702c31`:
`nativeQueueRuntime.test.ts` "a Queue-for-Codex add the durable record already
ended is refused before any add, after a restart too …" (P25, P11, P15; once,
the real hand-off route, registry, settlement sweep, journal, queue and
executor), "a converted queue send's add waits on an unreadable settlement
fence, then is refused …" (P18; once, unreadable fence) and "after a failed
preparation, reading the delivery journal status / the native queue journal
that has not answered shows that step and its stall …" (P18; (a), no input);
`seatTickSources.test.ts` "a held-wake withdrawal that waited for the writer
leaves a row an attempt claimed meanwhile …" and `reportReplies.test.ts` "a
recipient-rotation withdrawal that waited for the writer …" (P23; the
production ports with a real SQLite writer held by another connection);
`structuredMessageDelivery.test.ts` "an outage replay of a send the queue is
dispatching keeps the queue's record …" (P2, P16; (a) step 4, one command),
"an uncertain send's reconcile names the host's recovery on a record no queue
leads …" and "… whose session read hangs names that read …" (P9, P7; (a), no
input, the led record untouched) and "the inventory sidecar's drain claims no
structured send …" (P9; (a), one recovery, by the Viewer's pass);
`startup.test.ts` "a repeated startup retry leaves the record the queue leads
as it stands …" (P19b; (a) step 4, one host input); `delivery.test.ts` "a
migration-raced request-local reservation (oversized text / images) …" (P17;
(a) with a real lock holder, written and refused discards). The guard
"an outage replay continues the record an earlier outage admission wrote …"
pins the `continue` standing.

`structuredDeliveryQueue.progress.test.ts`:

| Test | Path | Rule |
|---|---|---|
| every wait reason has a sentence in both interface languages | vocabulary | (a) |
| a hanging target holds only its own conversation … never repeated | P8 | (b), once |
| a lost admission wake is replaced by the watchdog … | P10 | (a) |
| an overdue wake of a send the journal does not hold yet goes to the drain that holds it … | P10 → P9 | (a), (b) |
| a lost turn-end wake costs one safety interval … | P10, P8 | (b) |
| a lock delay on one conversation's delivery write leaves the other's pass alone … | P8 | (b), (c) |
| a late acknowledgement after the background deadline fenced the send is refused … | P12, P11 | once |
| a lost acknowledgement of the delivered transition never brings the send back | P8 | once |
| across executor succession the original operation reaches the host at most once | P15 | once |
| a crash at the transport and confirmation boundary leaves one input … | P15, P11 | once |
| an interrupt-active send whose interrupt makes no progress for thirty seconds reconciles … | P8 | (a), (b) |
| a lane whose host call does not answer is reconciled from host evidence and then let go | P8 | (b) |
| an operation that ended where this executor did not see it closes its open record … | P8, P11 | (a) |
| two executors that both read the operation as queued hand it over once | P15 | once |
| an evidence read that never answers holds nobody else … | P10 | (b) |
| evidence that answers after its bound still settles … | P12 | once |
| a `${step}` step that does not answer is recorded as the step it is … | P8 | (a) |
| a delivery write refused for a busy record lock defers the message … | P8 | (c) |
| a steer whose observation never answers shows a truthful stall … | P8 | (a), once |
| an injection whose first executor is replaced while its host read hangs … | P15 | once |
| two live executors that both read an injection as queued insert it once | P15 | once |
| a lost terminal acknowledgement whose repair hangs holds no other conversation's delivery … | P8 | (b) |
| an interrupt reconciliation whose evidence read never answers lets its lane go … | P8 | (b), once |
| an acknowledged interrupt whose turn keeps running shows a truthful stall … | P8 | (a) |
| an inherited delivering fence shows a truthful stall under the successor … | P15 | (a), once |

`sendSettlement.test.ts`: "with no reader asking, the background deadline ends
a dropped send …" (P11, once); "background settlement waits out another
process's long write off the event loop …" (P11, (c)); "a settlement whose write
lock stays held past its deadline writes nothing …" (P11, (c) refusal); "a
conversation whose journal read never answers holds nobody …" (P11, (b)); "the
background deadline ends a send an executor took as unverified …" (P11, once);
"a late canonical acknowledgement corrects the progress record that ended
uncertain …" (P12, (a)).

`structuredDelivery.integration.test.ts`: "with nobody draining, the bound
controller's watchdog delivers an admitted send once …" (P1, P10; (a), (b));
"an accepted send whose queue cannot list the journal records why it waits …"
(P8, round 4; (a)); "a send held because the runtime socket is missing records
why it waits from admission …" (P2, round 5; (a)); "a send held through a
runtime outage is ended by the background settlement …" (P2, P11, round 5;
(a)); "a send ended by the delivery record alone closes its progress record …"
(P11; (a)); "a send whose writer claim waits past its lock deadline records
that wait …" (P6, round 5; (a), (c)).

`structuredMessageDelivery.sqlite.test.ts`: "a send admitted while another
process holds the registry write lock waits off the event loop …" (P1, round 4;
(c)). `registry.writerWait.test.ts` (6 tests): the off-loop write itself, its
refusal, the synchronous wait measured ((c) mechanism).
`deliveryProgress.test.ts` (3 tests): records survive restart, terminal
retention, a busy file never blocks ((a) store). `journalSnapshotTiming.test.ts`:
snapshot timing diagnostics (incident evidence; none of the three rules).
`messageRow.test.ts` (2), `deliveryWait.dom.test.tsx`,
`OutboxBubbles.delivery.dom.test.tsx`, and the browser case "a stalled hand-over
says so on its message": the record shown at rest, both languages ((a),
visible).

### Existing delivery test files

| File (tests) | Path | Rule or fence it decides |
|---|---|---|
| `structuredDeliveryQueue.test.ts` (77) | P8 | ordering, turn waits, interrupts, `delivering` fence; once |
| `structuredDeliveryQueue.inject.test.ts` (10) | P8 inject | once |
| `structuredDeliveryQueue.recoveryContention.test.ts` (8) | P8 host recovery | (a) `recovery-contended` |
| `structuredDeliveryQueue.copilot.test.ts` (9) | P8, Copilot host | once |
| `structuredDelivery.integration.test.ts` (43 earlier) | P1, P8, P9, P15 end to end | once (crash boundary, executor kill) |
| `structuredMessageDelivery.test.ts` (78) | P1–P7 admission contracts | refusal before reservation; holds; recovery; `:818` over-limit before storage (Note 2 keeps it green) |
| `structuredMessageDelivery.keyed.test.ts` (1) | P16 | same-key replay |
| `structuredMessageDelivery.placement.test.ts` (3) | P1 | reservation placement |
| `structuredMessageDelivery.accountReseat.test.ts` (26) | P5 | switch hold, forced switch |
| `structuredDeliveryController.test.ts` (4), `.migration.test.ts` (7) | P15, P5 | bind, switch hand-off |
| `structuredDeliveryController.nativeSwitch.test.ts` (14) | P18 | native entry across a switch ("pending native add follows the replacement host …"); (a) after A6 |
| `nativeQueueRuntime.test.ts` (31), `nativeCodexQueue.test.ts` (23), `nativeQueueCompaction.integration.test.ts` (1) | P18, P25 | ordinary queue send handed to native (`nativeQueueRuntime.test.ts:327`); the queue route admitting at once (`:184`); `prepared` fence; once; (a), (c) after A2/A6/A8/C3 |
| `nativeQueueHttp.files.test.ts`, `nativeQueueHttp.team.test.ts` (17, 5) | P25 | attachments under the original key, member authorship; unchanged answers after A8 (they gain a throw-away registry through the route's new `registry` dependency) |
| `structuredDeliveryRebind.test.ts` (14) | P15, P10 | rebind, realms, startup drain (`:203`); (a) after A7 |
| `startup.test.ts` (73), `startupFinalization.integration.test.ts` (14) | P19, P15 | continuation admission (`:888` retained continuation); once; (a), (b) after A1/B2 |
| `structuredSwitchCancelQueue.test.ts` (2) | P5, P21 | cancelled switch releases the send |
| `structuredReconfigure.test.ts` (26) | P8 reconfigure | kept deliveries; (c) after C3 |
| `structuredDeliveryLegacyVerdict.integration.test.ts` (1) | P17 | legacy verdict |
| `structuredDeliverySignal.test.ts` (1) | P8 | kick signal |
| `structuredCompactDelivery.test.ts` (17) | compaction controls | none: controls carry no reservation |
| `codexSteerDelivery.integration.test.ts` (1, real binary) | P8 steer | once |
| `sendSettlement.test.ts` (51) | P11–P14 | receipts, deadlines, retry rows; (a) A3 |
| `http.retryProgress.test.ts` | P13, P14, P9, P8, P16 | round-10 replay, durable acknowledgement loss, executor release, missing-record restoration and post-reservation recovery; (a), once |
| `http.test.ts` (33) | P13, P14, P20 | retry authority; discard (`:1190`); once; (c) after C2 |
| `TmuxComposer.operationReadBack.dom.test.tsx` (12) | P20 | discard read-back (`:273`); unchanged answers |
| `http.refusedDelivery.test.ts` (5) | before acceptance | none: nothing reserved |
| `deliveryDedup.test.ts` (2) | host dedup token | once |
| `hostlessSessionSettlement.test.ts` (12) | dead-host turn closing | none: no send |
| `accounts/migration/coordinator.test.ts` (103, about 22 on deliveries) | P9, P5 | claim once, cancellation, rollback, #1709 order; (b) after B1 |
| `coordinatorDeadTurn` (2), `coordinatorNeverStarted` (4), `coordinatorTurnAuthority` (12) | P5, P9 | advancement and held input |
| `accounts/migration/controller.test.ts` (10), `controllerSignal.test.ts` (2), `controller.performance.test.ts` | P9 controller | tick coalescing, pass cost |
| `account-migrations/[intentId]/action.test.ts` (2) | P21 | Stop and retry answers |
| `deliveryActuation.test.ts` (6) | P1, P9, P17 | per-conversation actuation ownership; `actingOperation` |
| `delivery.test.ts` (50), `deliveryInterrupt.test.ts` (5) | P17, interrupt control | legacy section order (`:783`); absorbing uncertainty; the pid-only and unregistered-transcript sends after A9; (a), (c) after A1/C2 |
| `reaperRuntime.test.ts` (54), `reaperRuntime.performance.test.ts` (2) | P22 | #652 convergence, no-progress stop (`:125`); (c) after C4 |
| `agent/failedSpawnDelivery.test.ts` (7) | P22, P24 | failed-spawn convergence and the inline failure (`:198`); (c) after C4/C5 |
| `accounts/removal.test.ts` (30) | P26 | removal, its crash journal and recovery; (c) after C5 |
| `accounts/migration/provider.test.ts` (36) | P9 advancement | successor creation per operation, continuity before the fork (#889); the async `recordContinuityPath` after C1 |
| `structuredSpawn.terminalize.test.ts` (16), `structuredSpawn.integration.test.ts` (80) | P24, P1 spawn | first message reservation; once |
| `monitor/seatTickSources.test.ts` (107, the wake settlement and withdrawal cases) | P23 | settle from journal, withdraw held wake |
| `telegram/bot/reportReplies.test.ts` (18) | P23 | reply withdrawal |
| `runtime-host/journal*.test.ts` | P8, P13, P14, P18 | operation-id dedup, `fromStatuses`, retry, retention; retry id pinned (A2) |

## What stays

The record store and its write-behind file; the wait vocabulary (no new
reason); the queue's lanes, pass budget, watchdog, `checking` steps and
record-based stall marks; per-conversation settlement and its off-loop
`settleProjection`; the late-acknowledgement promotion and mirror; `withWriter`
and the existing named off-loop methods; actuation sections; the native
executor's transitions and fences; the legacy absorbing reservation; every
at-most-once fence; the rendered stall line and its strings.

## What changes

| File | Change |
|---|---|
| `src/lib/agent/registry.ts` | `whenWriterHeld` public as `deliveryWrite`, `deliveryWriteNow`, `RegistryWriterBusyError` (C0); the two read-then-mutate methods split into a candidate read and a mutation; `recordDirectAdmission` generalizing `recordDeliveryRetryAttempt`, the `directAdmission` field and `settleDirectAdmission` (A2); `deliveryRequestDigest` extracted from `inspectDeliveryReservation` (A2); `failSpawnOffLoop`, `failStructuredSpawnOffLoop`, the failed-spawn sweep narrowed to the launch being failed, `retireAccount` through `deliveryWriteNow` (C5); `withdrawHeldDelivery`, the withdrawal's `held` precondition inside its transaction (C0, round 9) |
| `src/lib/deliveryActuation.ts` | `lease.act(operationId)` and `actingOperation(conversationId)` (A1, observer rule) |
| `src/lib/runtime/deliveryProgress.ts` | `rearm` (A2); `backfillEnded`, the `checked_through` checkpoint written in the flush transaction, the retention-wide fallback (A3) |
| `src/lib/runtime/deliveryWaitReason.ts` | none |
| `src/lib/runtime/contracts.ts` | `terminalRetryOperationId` (A2) |
| `src/lib/runtime/structuredMessageDelivery.ts` | `recordWait` at every reservation write and the P1/P4/P7 steps (A1); acting operation declared; deputy exemption for the Codex continuation id; `payloadRefusal` shared with the drain and the `rejected` outcome (Note 2); reconcile-unreadable note and observer rule in `heldDrainProgress` (A5); reconcile waits on a record no queue leads, rechecked at each write (A5, round 9); replay notes through `recordAdmissionWait` (A1, round 9); C2 writes |
| `src/lib/accounts/migration/coordinator.ts` | lanes, pass budget, leased advancement permit, cleanups per lane, cancellation-refused-no-drain, `rejected` outcome, `HeldDeliveryPort.wait`, `heldDrainBusy` (B1, A5); C1 writes, commit, rollback and every advancement write included; `RegistryWriterBusyError` handled beside `SuccessorPendingError` |
| `src/lib/accounts/migration/contracts.ts`, `src/lib/accounts/migration/provider.ts` | `recordContinuityPath` returns a promise and the provider awaits it at its five call sites (C1) |
| `src/lib/accounts/migration/controllerSignal.ts` | `HELD_DRAIN_PASS_BUDGET_MS`, `ADVANCEMENT_LEASE_MS` |
| `src/lib/accounts/migration/controller.ts` | delta inventory off-loop; reservation compaction stays with writes/startup |
| `src/lib/accounts/migration/deliveryPort.ts` | `wait` through `recordWait`; `actuates`, false in the inventory sidecar, which then claims no held send (A5, round 9) |
| `src/lib/accounts/migration/conversationCommand.ts`, `src/app/api/account-migrations/[intentId]/action.ts`, `src/lib/pipelines/engine.ts` (`requestConversationReseat` only) | C2 writes and their refusals |
| `src/lib/runtime/structuredDeliveryController.ts` | A4 in `unlistedWakeDue`; A3 in the sweep timer; A7 in the watchdog guard; native `settled` off-loop, settling a hand-off row (A8), and the native `note` port; `settleKilledLaunches` (`:1062`) awaiting the launch-failure form (C5); C3 writes. Edits stay in these functions and the native executor's construction; lane bc8e99e8 edits host registration and publication |
| `src/lib/runtime/structuredDeliveryQueue.ts` | native notes: unreadable status, executor waits, acknowledged entry (A6); the settlement fence handed to the executor (A6, round 9) |
| `src/lib/runtime/nativeQueueExecutor.ts` | the `note` argument at its waits and before `prepared` (A6); the `settled` fence before an add's `prepared` CAS and the exception branch's reads through `step` (A6, round 9) |
| `src/lib/runtime/recordWait.ts` | `recordAdmissionWait` and `RecordedWait.ownStep` (A1, round 9) |
| `src/lib/runtime/structuredReconfigure.ts` | claim and settle off-loop (C3) |
| `src/lib/runtime/startup.ts` | B2 in both continuation loops; P19(b) through `enqueueStructuredMessage`; retry row (with the continuation's identity for adoption) and record before the retry command (A2), the first note under `admissionRecordStanding` (A2, round 9); superseded drain off-loop (C3) |
| `src/lib/runtime/sendSettlement.ts` | `restoreEndedRecords` beside `mirrorSettledReceipts` (A3); `attemptOwner` generalizing `retryAttemptOwner` for direct-admission rows (A2) |
| `src/lib/runtime/http.ts` | retry route `rearm`; terminal retry row and record before the command (A2); discard writes; C2 writes |
| `src/lib/delivery.ts` | legacy records (A1), opened right after the hold and naming a request-local discard (A1, round 9); the addressed transcript resolved or registered before the reserved branch, refusal ahead of actuation (A9); C2 writes |
| `src/lib/runtime/nativeQueueHttp.ts` | `add` through the direct-admission row, the operation id on the command, the ended-row and pre-build replay answers, a `registry` dependency (A8) |
| `src/lib/accounts/removal.ts` | step 4 and recovery through `deliveryWriteNow` (C5) |
| `src/lib/tmux.ts`, `src/lib/runtime/structuredRecovery.ts`, `src/lib/agent/spawnCommand.ts`, `src/app/api/tasks/[id]/spawn/route.ts`, `src/lib/pipelines/engine.ts` (`failStageLaunch` and the two stage-launch failures) | await the off-loop launch-failure forms (C5) |
| `src/lib/reaperRuntime.ts` | hygiene off-loop, `terminalizeStaleUndeliverableHeldDeliveries` async (C4) |
| `src/lib/monitor/seatTickSources.ts`, `src/lib/telegram/bot/reportReplies.ts` | C2 writes; each returns the answer `withdrawHeldDelivery` decided in its transaction (C0, round 9) |
| `src/lib/runtime/structuredSpawn.ts` | `:399`, `:407` (C2); every `failSpawn`/`failStructuredSpawn` call awaiting the off-loop form, `failQueuedPinnedSpawn` async (C5) |

Registry read paths (lane c64e30e9) are untouched; `runtime-host/journal.ts` is
untouched.

## Build plan

Each step lands with its tests written first and seen red at `dc8769080`, in
the real seam (real `AgentRegistry`, real `RuntimeJournal`, the bound
controller where the path runs through it, the child-process lock holder from
`registry.writerWait.test.ts` for every (c) case). Order is chosen so each step
is reviewable on its own. Every writer-wait case asserts the same three things:
a 5 ms heartbeat on the loop that made the write never gaps past 50 ms while a
separate process holds `BEGIN IMMEDIATE` for 600 ms; the wait is sampled with
its label and operation id; after a refusal (lock held past 5 s) the original
fence converges on the next pass with at most one input.

1. **C0 + C1 + B1 (round-6 P1 #2 and P2; critique P1 #3, P2 #4 coordinator
   part, P2 #5).**
   - `coordinator.test.ts`: "a held drain that never answers on one
     conversation leaves another's delivered within the pass budget, a later
     pass serves that conversation again, and the late answer adds no input"
     (red: B never entered while A waits).
   - Same file: "a switching conversation whose provider never answers holds
     another switching conversation for at most one lease". Two idle
     conversations A and B, each with an active switch and an already held
     send; A's `create` held open, B's provider answering at once;
     `passBudgetMs` and the lease at 50 ms. B commits and its send is
     delivered within the lease plus B's own work while A's `create` is still
     pending; then A's `create` resolves late, and A publishes once, commits
     once and its send is delivered once (provider calls for A: one each).
     Red: B never advances while A's `create` is pending.
   - Same file: "advancements that end within the lease never overlap" (max
     concurrent `advance` = 1).
   - Same file: "repeated passes during an unanswered drain neither erase its
     stall nor mark progress, and its followers show their own wait". A's
     drain inside `deliver` with its record `dispatching` and stalled; three
     passes and three watchdog ticks; the acting record keeps `dispatching`,
     `stalledSince` and `lastProgressAt`; a second `assigned` send of A shows
     `conversation-busy`. Red: the acting record becomes `conversation-busy`
     with `stalledSince: null`.
   - Same file: "an orphan cancellation the lock refused leaves its
     conversation undrained for that pass".
   - New `coordinator.writerWait.test.ts`: the drain's claim and settle, a
     commit, a rollback and the intent completion, each waited off the loop
     and correlated; "a commit refused for the lock leaves the switch verifying
     and the next pass commits it once, carrying the held send once".
   - Same new file, with the real registry and the held-send fixture
     (critique 2, finding 3): "every write that advances a switch waits off the
     loop". The child holds `BEGIN IMMEDIATE` for 600 ms across each of
     waiting-turn → requested, requested → preparing, preparing →
     successor-starting, the continuity path written from inside `create`, the
     provider receipt, the failure transition, the cleanup records and the
     board marks; the heartbeat never gaps past 50 ms, and each wait is sampled
     with its label and the migration's operation id. Red: a 607 ms gap with an
     uncorrelated synchronous wait.
   - Same file: "an advancement whose provider receipt the lock refused
     resumes on the next pass with the same successor". The lock held past 5 s
     at `persistMigrationProviderReceipt`; the pass returns the conversation
     unchanged; once the lock clears, the next pass calls `create` for the same
     migration operation, which returns the same successor (distinct successors
     the provider fake created: one), persists, verifies, publishes once,
     commits once, and the held send reaches the host once. The same for a
     refused continuation path (Claude: no fork file written before the
     refusal) and a refused phase transition.
2. **A1 + C2 admission + Note 2 (round-6 P1 #1; critique P2 #7).**
   - `structuredDelivery.integration.test.ts`: "a lost admission
     acknowledgement keeps the original-key record from the reservation: its
     wait at once, its stall within ten seconds with the journal unavailable,
     its ending from the sweep, its correction from a late acknowledgement, one
     input". `client.command` runs `journal.executeOperation` then throws
     `RuntimeHostUnavailableError`. Red: no record, still none after
     `settleDueSends` at +11 min.
   - Same file: "a send behind an earlier admission on its conversation records
     conversation-busy then queued, and a journal admission that does not
     answer is a checking step that stalls and is never a lost wake".
   - `structuredMessageDelivery.test.ts`: "a dead-host resume that throws
     leaves the accepted send recorded as awaiting-host with its deadline". Red:
     no record.
   - `structuredMessageDelivery.sqlite.test.ts`: "an image reserved before a
     dead host recovers, whose rejection the lock refused, ends with the
     payload's rejection and reaches no host". A 67-byte image reserved; the
     recovered host advertises image support with a one-byte encoded limit; the
     terminalize write is refused (child holds the lock); then the lock clears
     and the drain runs. The reservation ends `failed` with "runtime image
     request encoding is too large", disposition `lost`; `client.command` is
     never called. Red: delivered with one command.
   - Same file: "a rejected admission's settle and a refused requeue wait off
     the loop and leave the reservation for a later pass".
3. **Startup continuations (critique P1 #1).** `startup.test.ts`, on the
   retained-continuation fixture (`:888`):
   - "a continuation whose admission reply is lost is recorded at once, stalls
     within the bound, recovers under its original key and reaches the host
     once". The journal executes the admission, the reply is lost, status and
     effect reads stay unavailable for a while. The original key's record exists
     immediately with `evidence-unreadable`, is stalled within the stall bound,
     has its deadline; after reads return, the next startup pass finds the
     operation and the queue delivers it; one input in the ledger. Red: no
     record, no reservation.
   - "one host's unanswered continuation admission holds no other host's":
     two adopted Codex hosts, A's `client.command` never answers; B's
     continuation is reserved, recorded and admitted while A's is pending.
     Red: B is never admitted while A waits.
   - "a continuation retry has its row and record before the retry command,
     and a lost retry reply converges on the same leaf once".
   - Same for `deliverInterruptionContinuations` with two obligations.
   - Extending "startup retries a failed Codex continuation once through the
     published successor" (`:3497`) and "startup retries one failed same-epoch
     Codex continuation after a lost admission response" (`:3555`) to the
     shape older code left (critique 2, finding 6): the failed original exists
     in the journal only. Before `retryOperation` the retry's row (adopted
     identity, `retryOfOperationId` the original) and its record exist; the
     retry's reply is lost and status reads stay unavailable; the sweep at its
     deadline ends it `uncertain` with `deadlineAt` from the row; a fresh
     progress store and one sweep restore its record; a second startup pass
     reads the retry leaf and sends nothing; the ledger shows at most one
     retry input. Red: `recordDeliveryRetryAttempt` answers false, no record,
     no deadline.
4. **A2 (P13, P14) and the routes (critique P2 #4 route part).**
   `sendSettlement.test.ts`: "an unknown-fate retry reopens the operation's
   ended record, counts the attempt, and reaches the host once"; "a terminal
   retry has its row and record before the retry command, so a lost reply with
   a failing listing still leaves both". `runtime-host/journal.test.ts`: "the
   terminal retry id is the one the Viewer computes". `http.test.ts` with the
   lock holder: "a discard whose registry write is refused answers retryable,
   keeps the loop responsive, and the sweep ends the send discarded once the
   lock clears"; `action.test.ts`: "a Stop refused for the lock changes nothing
   and a repeated Stop cancels the held sends once"; cancel, rollback and retry
   commands the same way in their tests.
5. **Native and legacy (critique P1 #2).** `nativeQueueRuntime.test.ts`, on the
   ordinary-queue-send fixture (`:327`): "a native entry's record shows the
   switch it follows, the successor it waits for and an unreadable health,
   then awaiting-turn once acknowledged and delivered on proof; its settlement
   waits for the lock off the loop and a refused settle is ended by the sweep;
   the entry is added once". Red: the record stays `queued` throughout; the
   settle blocks the loop. `delivery.test.ts`, on the section fixture (`:783`):
   "a legacy send is recorded from its reservation, dispatching while the pane
   actuation hangs, and its hold, claim and settle wait off the loop". Red: no
   record; synchronous waits.
   - Queue-for-Codex hand-off (critique 2, finding 1), on the queue route's
     fixture (`nativeQueueRuntime.test.ts:184`) with the real journal and a
     real registry: "a hand-off whose reply is lost is owned and recorded from
     before its command". The journal commits the add, the reply is lost, the
     effect listing stays unavailable. Before the command the row and the
     record exist under the operation id the command carries; the route answers
     `503`; the record shows `evidence-unreadable` at once and a stall within
     the bound; once listing returns it shows `awaiting-turn` after Codex's
     acknowledgement and `delivered` only on proof; a replay of the same
     envelope answers the same operation; Codex's queue receives one add. With
     the journal unreadable past the deadline the sweep ends it `uncertain`; a
     fresh progress store and one sweep restore its record. Red: no row, and
     `progress.get` of the operation is null.
   - Same file: "a hand-off during a switch holds neither the switch nor the
     message": an open hand-off row leaves `successorCreationReady` true, and
     the executor still waits for the commit and follows it, as
     "pending native add follows the replacement host" asserts today.
   - Same file: "a key first admitted before this build adopts the journal's
     operation" and "a replay whose row has ended sends nothing and answers
     from the journal".
   - Legacy send without a registry conversation (critique 2, finding 2), in
     `delivery.test.ts` with an empty registry and the `targetForKnownPid`,
     `listFiles` and `sendText` seams: a pid-only request with a valid pane and
     the same `clientMessageId` twice. Red: two inputs and no reservation.
     Green: one reservation (on the conversation registered for the pid's
     transcript), its record from the hold, one input; the second request is
     answered from the reservation. Also: an unregistered path behaves the
     same; an unknown pid is refused `403` before anything is reserved or
     typed; the registration waits off the loop.
6. **A3, A4, A7, C3 (critique P2 #6, #8).**
   - `structuredDelivery.integration.test.ts`: "a held send whose drain lane is
     still inside its delivery is never called a lost wake and shows its stall";
     "a send held behind a switch that fails says switch-failed at its next
     overdue wake"; "a reservation whose record was owed at a crash gets it back
     from the next sweep, dated from its admission".
   - `deliveryProgress.test.ts` with a real registry: "an ending owed at a crash
     is restored by the next sweep with its original key and terminal state,
     and nothing is sent". Four cases: delivered, rejected, discarded, and a
     retry leaf's ending; each reserves, ends, drops the store without a flush,
     then a fresh store and one sweep. A fifth case: the inventory sidecar's
     registry ends the send while the Viewer's file is held busy, then the
     Viewer restarts. Red: `progress.get` is null after the sweep.
   - Same file, the critique's counterexample (critique 2, finding 5): each of
     the four cases starting from a valid empty progress file (loaded, no
     checkpoint) and again from a file whose checkpoint a sweep flushed before
     the reservation. Both restore the ending on the next sweep. Plus: a
     checkpoint is never on disk without the records owed when its sweep
     finished (a flush refused for a busy file keeps both owed, and a crash
     then loses neither), and a store with no checkpoint backfills from the
     start of the retention. Red: with an empty file the ending is never
     restored (`selectedByA3` false).
   - `structuredDeliveryRebind.test.ts`, extending `:203`: startup kept pending
     past the stall and safety bounds (`stallMs` 20, watchdog 5 ms, no manual
     kick); the admitted send on the registered conversation, left `checking`
     with its evidence unreadable, is marked stalled and recovers once; the
     unregistered host's send shows `startup` and receives no input until
     startup completes. Red: no stall until
     `completeStructuredDeliveryQueueStartup`.
   - Same file: "startup projection waits for the lock off the loop and leaves
     refused outcomes owed to the journal".
7. **C4, C5 and the remaining C2/C3 rows.** `reaperRuntime.test.ts` (`:125`),
   `seatTickSources.test.ts`, `reportReplies.test.ts`,
   `structuredReconfigure.test.ts`, `structuredSpawn.terminalize.test.ts`: one
   writer-wait case each, through the shared lock-holder helper; the hygiene
   cases measure the heartbeat of the process that runs them, as the sidecar
   would. For C5 (critique 2, finding 4):
   - `failedSpawnDelivery.test.ts`, extending `:198` (the accepted
     attempts-zero first message): "an inline launch failure waits for the
     lock off the loop and ends its first message once". With the child
     holding the lock 600 ms, `failSpawnOffLoop` keeps the heartbeat within
     50 ms, its wait is sampled as `spawn.fail` with `spawn_message_<launchId>`,
     and the first message ends `failed`, `lost`. With the lock held past 5 s
     the launch and the message stay as they were; the stale-launch
     convergence then fails the launch and ends the message in one
     transaction; no input. Red: a 609 ms gap, uncorrelated.
   - Same file: "`beginSpawnRequest`'s refusal touches no delivery row": a
     failed-spawn row of another launch stays for the convergence.
   - `accounts/removal.test.ts`: "a removal that meets a held registry lock
     refuses at once and changes nothing". The child holds the lock; the
     removal answers busy at once with the heartbeat within 50 ms and the
     refusal sampled as `account.retire`; the home, the journal and the held
     send stay; after the lock clears a second removal retires the account and
     ends the held send with the account-removed reason, and no input. The
     same for the recovery path returning null and finishing on the next
     listing.
8. **Rendered evidence.** In `conversationWindow.browser.test.tsx`, the
   existing case "a stalled hand-over says so on its message" takes the reason
   as a parameter and adds `evidence-unreadable` (what P7 and P19 show) and
   `awaiting-turn` (an acknowledged native entry) beside `dispatching`, at 390
   and 1440, en and uk. No new driver. The hand-off (A8) and the legacy
   resolution (A9) change no rendered surface: the queue route's answers and
   the composer's hand-off row are what they are today.

Gates for the build: touched tests by path, one file per process, with a
private `HOME`, `TMPDIR` and `LLV_STATE_DIR` under the OS temp root and
`LLV_VIEWER_CONTROL_URL` on a closed port; never a sweep of `src/lib/agent` or
`src/app/api/runtime`. `tsc`, changed-file `eslint`, the conversation browser
case above, the local privacy gate from the merge base. Merge `origin/main`
before the push. `coordinator.test.ts`, `startup.test.ts` and
`controller.performance.test.ts` run in full because B1 and B2 change when a
pass returns; `provider.test.ts` and `removal.test.ts` in full because C1 and
C5 change a port signature and a removal step.

## Options considered

**(a)** *Per-site recording*, today's approach: each review found the next
site, so it is the cause of six rounds. *A registry observer* that opens the
record inside `holdDelivery`: one place, but it couples the registry to a store
only the Viewer owns, and it fires in every process that writes the registry.
*Chosen*: one writer called at the reservation writes, plus the sweep backstop
over the durable rows that already exist. *Write-through records* (a
synchronous store write at admission): would close the 20 ms crash window and
put a SQLite wait back on the admission path, the thing (c) removes; A3 closes
the window within 15 s for open and ended sends alike.

*Startup continuation (P19b)*: *a record before the direct journal command*
gives the moment but no owner: nothing would end a continuation the journal
never received once the turn stopped needing it, and its record would stay open
until pruned. *Chosen*: the same admission as the #1835 continuation beside it,
which gives the reservation, the owner row, the deadline and the record.

*Ending restoration (A3 step 3)*: *every ended owner row within the record
retention, on every start* re-checks thousands of rows after each restart.
*Only the last settlement window* misses a crash followed by a long outage.
*A mark read off the file's newest row* (the first revision) cannot tell an
empty file from a complete one, which is the second critique's
counterexample. *Chosen*: a checkpoint persisted in the same transaction as the
records it vouches for, and the retention-wide pass only when no checkpoint
exists; the cost is paid once per lost or new file.

*Queue-for-Codex hand-off (A8)*: *route it through `enqueueStructuredMessage`
as a `queue` send*, which the journal turns into a native add on a capable
host (`journal.ts:576`–`:585`): one admission for every message, at the price
of changing what the operator sees. The receipt's kind becomes `send`, which
the browser's identity check refuses (`useNativeQueue.ts:160`); a hand-off
during a switch or an outage would be held, invisible in Codex's panel until
the drain admits it; and the binding the browser sends, which today makes a
replay after a switch refuse, would no longer be checked. *A reservation that
carries the native command*: keeps the answers, but a claimed reservation
blocks successor creation while the native executor waits for that very
commit (`coordinator.ts:636`, `nativeQueueExecutor.ts:53`), and the drain would
need a second command form for every reservation. *Chosen*: the
direct-admission row A2 already needs for retries; it adds the owner, the
record and the bound, and changes no answer, no switch and no command form.

*Legacy send with no registry conversation (A9)*: *refuse it* closes the gap
and stops the operator messaging a session they started by hand, which works
today. *Reserve on a conversation id derived from the pid*: a second naming
scheme for the same transcript. *Chosen*: the registration the same ladder
already performs when it resumes that transcript.

*Account retirement (C5)*: *make the removal asynchronous* so its registry
write can wait off the loop: the removal holds the accounts registry file lock,
whose waiters spin with a synchronous sleep, and holding it across an `await`
lets a same-process waiter spin on the loop while the holder cannot run;
converting the account subsystem's locks is outside the delivery paths. *Leave it synchronous*: the critique's finding stands. *Chosen*: a
non-waiting write; a refusal changes nothing and the operator retries a rare,
confirmed action.

*Advancement writes (C1)*: *keep the provider's `recordContinuityPath`
synchronous and record the path after `create` returns*: breaks #889, which
needs the owner recorded before the fork file exists. *Chosen*: the callback
returns a promise and the provider awaits it in place.

**(b)** *Lanes for the drain calls only*, advancement left in the loop: an
uncertain reconcile has to finish before its conversation advances, so the loop
would have to await it again. *Fully concurrent advancement*: an engine-wide
switch would start every successor's Codex app-servers and hosts at once
(`provider.ts:1448`, `:1496`), a memory risk on a host that has had
out-of-memory stops. *A plain serial section*: one hung provider call holds
every other conversation's switch and sends (the critique's P1). *A bounded
pool of N*: N hung calls do the same. *Chosen*: one permit with a lease, which
keeps today's one-at-a-time when providers answer and bounds a hang's cost to
one lease per conversation.

**(c)** *Named `…OffLoop` wrapper per method*: about thirty more wrappers for
one pattern. *Registry writes on a worker thread*: removes the wait from the
loop for every caller, at the cost of a second registry connection model;
heavier than the problem. *Making the synchronous `mutate` refuse at once*:
every one of its hundreds of callers would need a refusal it does not have.
*Chosen*: the existing acquisition, public, called with the method, and a
stated refusal per site.

No ADR: every choice here is reversible within the module that owns it.

## Validation against the requirement

"Original-key delivery delays traced": every accepted send, on every path in
the table including the native, legacy and startup ones, has its original-key
record from its reservation or direct-admission row on, written before any
command that could accept it leaves the process, with a reason from one
vocabulary at each step; an
observer never rewrites the step an actor is in; the sweep restores an open or
ended record a crash or the sidecar left missing. "Bounded visible recovery":
each drain gives a conversation at most its pass budget before the next
conversation is served, shared advancement holds a conversation for at most
one lease per conversation ahead of it, startup admits continuations side by
side, every wait is bounded by its own deadline, a stall shows on the resting
message within ten seconds even while startup is pending, and the settlement
deadline ends what nothing else ended, the Queue-for-Codex hand-off and the
startup retries included. Registry waits on these paths, the switch
advancement, the launch failures and the account retirement included, stay off
the shared loop, so one conversation's lock wait delays no other's delivery.
"Without duplicate sends": the fences are untouched, every refused write leaves
its reservation where those fences still apply, a refused rejection is enforced
again before the drain's command, every replay of a hand-off carries the
operation id its row minted, and a legacy send reserves before it types. The
board task's own goal ("з'ясовано, чому затримувалась доставка") is answered by
the record plus the correlated lock waits; the CPU-isolation and orphan-process
parts of 7a677014 belong to lanes b49993f7 and b3a827ad.

## Deferred — not currently justified

- **Advancement without a permit.** The lease already bounds what one hang
  costs; removing the permit would trade that for a burst of successor
  processes. Revisit if a record shows `switching-accounts` stalled for more
  than a few leases behind unrelated switches.
- **Reserving before a forced switch** (`structuredMessageDelivery.ts:1246`–`:1279`).
  An idle-host send forces a pending switch before it reserves, so that wait is
  pre-acceptance and the composer shows `transmitting`. Moving the reservation
  first would change the #1028 ordering contract. Revisit if a receipt shows
  admission waiting on a forced switch.
- **The spawn executors' other registry writes** (receipt progress, host
  registration, pane binding). They touch no delivery row; the launch-failure
  transactions that do are in C5. Revisit if a correlated wait names a spawn
  label on a delivery stall.
- **An asynchronous account removal.** Would let retirement wait out a held
  lock off the loop, at the cost of converting the account subsystem's
  synchronous locks (C5, Options). Revisit if removals are refused for a busy
  registry often enough to be noticed.
- **A deadline that knows Codex holds the entry.** A converted or handed-off
  native entry that Codex acknowledged waits for the turn to end; past the
  in-turn ceiling the sweep ends its row `uncertain` while Codex may still send
  it, and the proof later promotes it to `delivered`. That is P18's behavior
  today, extended to the hand-off unchanged. Revisit if a record shows
  `awaiting-turn` ended `uncertain` and then delivered. This covers only an
  entry Codex already acknowledged: one the settlement ended before its first
  add is refused by the durable fence and never handed to Codex (A6).
- **Holding a hand-off across a switch or an outage.** The journal refuses a
  hand-off it cannot admit, and the browser keeps it as an unresolved row with
  its replay; holding it would hide it from Codex's panel (A8, Options).
- **Pre-acceptance waits** (the account mutation lock and the image admission
  lock in `admitDurably`): nothing is accepted yet, so the three rules do not
  apply; the composer's own row covers them.

## Notes

- B1 changes when `reconcileMigrations` returns, and B2 when startup's
  continuation step returns: a test that awaits either and then asserts on work
  that takes longer than the budget would need to wait for the lane. Tests with
  immediate ports are unaffected.
- `evidence-unreadable`'s comment in `deliveryWaitReason.ts` says "nothing was
  sent". For P7 and P19 that holds for the agent: the journal may hold the
  operation, and the queue's next note replaces the reason as soon as it lists
  it.
- A record an in-request step left without a next wake (the Viewer died
  mid-request) keeps its stall mark and its deadline; the restarted Viewer's
  first migration pass drains the reservation and writes the record again.
- The inventory sidecar drains held deliveries every 60 s in its own process,
  with its own actuation sections, lanes and permit. The registry claim keeps
  it and the Viewer from actuating one reservation twice, and the migration
  revision keeps them from advancing one switch twice. It owns no progress
  store, so it types no legacy send (round 8): a pane input has no journal
  effect the Viewer's queue could list, and the phase of a send it typed would
  reach no record. Its legacy drain puts the claim back untyped, and the
  Viewer's pass, which owns the record and is woken by it, types the send with
  its `dispatching` phase. Round 9 found the same gap on structured sends:
  their waits before the journal holds them (session read, a reclaimed host's
  recovery, a republish) reach no record in the sidecar, and A3 cannot restore
  them because the record exists. The sidecar now claims no held send at all
  (`HeldDeliveryPort.actuates`, A5); the Viewer's pass makes those waits on the
  original key.
- A continuation retry whose original was admitted by code older than this
  design gets its row from the identity startup already holds (A2), so it has
  the same owner, record and deadline as any other retry. The first revision's
  exemption for that shape is withdrawn.
- A9 registers a conversation for a transcript the registry did not know, the
  same call a resume of that transcript makes today. For a subagent transcript
  addressed directly that is a registry identity it did not have before; the
  build checks that the sidebar groups it as before (grouping reads the
  transcript's cwd, `describe.ts`), and a test pins it.
- The hand-off's row is keyed by the conversation the request names. A request
  for a conversation the registry does not know still gets its row; the journal
  then answers `no-claim` and the row ends `failed`, `lost` at once.
- Critique premise correction: the hygiene sites named by the critique run in
  the inventory sidecar, so their contention blocks the sidecar's loop. They
  are in C4 all the same, with the acceptance measured in the process that
  runs them.
