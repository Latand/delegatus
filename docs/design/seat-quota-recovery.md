# Authoritative seat quota recovery

The pipeline provider-reset recovery selects stage attempts with a retained
provider wait. A standalone orchestrator seat has no such attempt. Its input
can already have a delivered receipt when Claude closes the turn with a quota
error, leaving no queued delivery to wake after reset. Stage account-guard
recovery also operates on attempts and cannot recover this seat turn.

`src/lib/monitor/seatQuotaRecovery.ts` runs through the existing seat ticker,
before ordinary agenda delivery. It accepts native Claude and Codex usage-limit evidence
for the active designation and joins it to the delivered request whose native
turn started before that failure. Without that join, recovery grants no send.
Pipeline members keep their existing stage recovery.

The store keeps one obligation and one operator-control marker per project
under `seat-quota-recovery/`. The obligation binds the designation epoch,
conversation, account, provider cut and original operation/submission identities.
It survives a Viewer restart and retains a terminal tombstone until a later
logical request replaces it. Its continuation is authored by Delegatus and asks
the seat to continue the request already in its transcript.
Reads resolve the project's verified alias family, including predecessor
control markers. Updates retain the obligation's original project and delivery
identity; a project succession cannot discard an operator cancellation.

An obligation becomes due at its recorded provider reset, or after a fresh live
eligible sample newer than its exhaustion evidence. A newer exhausted sample
updates the durable hold, including an unknown reset. Aging that sample cannot
restore an earlier reset, even when the first recovery check reads the durable
sample after it has aged. Positive capacity still requires a fresh live sample.
Dispatch preparation persists newer exhaustion through the same update as the
ticker, so a restart between the refusal and the next tick preserves the hold.

Before a same-account continuation becomes due, the ticker can rotate an owed
request through the normal seat command. This applies to Legatus and project
orchestrators independently of the context threshold setting. The failed
delivery must belong to the still-designated generation. Replacement accounts
come from the project's effective pool for that engine. Within the applicable
primary or fallback pool, fresh available readings are ranked by remaining
weekly capacity, including the selected model's tier. Session and credit
policy still govern eligibility. The spawn reservation checks the choice again
after launch preparation. The rotation key and incumbent epoch fence retries
and competing replacements. The successor's mandate points to the delivered
request, and undelivered input follows the seat channel. When there is no
eligible replacement, the original provider wait stays in effect. The seat tick
controller supplies the rotation port to the quota source. The runtime delivery
controller imports `seatQuotaRecovery.ts`, so that module never references the
seat command module, even through a dynamic import. Otherwise the route-only
graph would enter the delivery controller's production build.

Usage alone never holds the seat's wakes. A Codex seat at 95% keeps looking for
a replacement on each check, and with none it is woken as usual while its own
account answers. Wakes stop only behind a provider refusal with nothing newer to
say the account answers, or while a replacement is on its way.

The continuation is sent once. When the provider refuses it too, the settled
obligation keeps that refusal and the usage it was asked at, whatever the
percentage, for Claude and Codex alike. Ordinary wakes go on after a lower
reading, or after a reset named for later than the refusal; another reading at
the same usage changes nothing. Meanwhile a Codex seat still moves when another
allowed account has room, and a Claude seat keeps its one decision form open.

`src/lib/monitor/seatWakeStop.ts` tells the Legatus seat and the operator once
when such a refusal stops a project's wakes and once when they resume, naming
the project, the account and the reset when it is known. It speaks at once when
no replacement exists, otherwise 15 minutes after the refusal. Every refusal
until the next answered turn belongs to that stop. "Resumed" is sent after an
answered turn or a change of seat or account; a wake that was merely sent again
is no proof. The episode is
kept in the tick state before anything is sent, and each message carries an id
built from it, so a restart repeats no notice. The decision form of a refused
Claude seat counts as the operator's stop notice. It is requested by the first
check that holds the seat for a refusal, also when no known request was refused.
Later refusals keep that form, and it closes on the evidence that ends the stop,
whatever became of the retained request.

A failed sign-in that stops the wakes reaches Legatus the same way, once per
incident and once when it ends. The operator keeps the sign-in notice of
`seatAuthRecovery.ts` as the only one. An incident that ends by moving the seat
sends Legatus nothing.

Incoming delivery recovery has its own receipts and host proofs. An orphan reap
with a verified settled turn and a matching retired signal domain can admit a
host-only restart while earlier delivery outcomes remain unverified. A pending
nudge that may already have reached its host keeps
custody. The host-only retry uses the normal recovery backoff and must acquire
the existing writer fence. Earlier deliveries keep their original receipts
and keys. If the matching retirement proof is missing, the check withholds
incoming recovery and automatic wake delivery for that seat.

The first check that observes missing retirement proof, a failed host revival
or an unconfirmed delivery records an operator alarm for the designated epoch.
This runs at the normal five-minute check cadence, including before the
failure-streak threshold can admit an incoming recovery attempt. The alarm row
keeps evidence only: the first loss of response (the host's own exit or stop
receipt when one dates it, else the first check), the latest check that still
found the session silent, and a recovery stamp. A later check stamps recovery
only when an identity-matched live host answers after a recorded loss and no
revival record is open or inside its settle window. Replacing the epoch retires
the row.

The operator reads one structured view of that row
(`src/lib/orchestrator/seatRecoveryAlarm.ts`), built on the server from the row
and the registry's current counts. Three readings exist. An unfinished previous
session and a failed replacement say who is silent (Legatus, or the
orchestrator of the named project), since when in local time, and what the
messages sent to it are: the queue count when it was read, an empty queue, or
that it could not be read. A recorded automatic retry time appears only while it
lies ahead. A confirmed recovery with unconfirmed deliveries shows the true
count with plural forms, the last time the session did not respond and a review
action. An unconfirmed block without that recovery stamp claims neither
recovery nor an unresponsive time. No reading says restored, waiting or
retrying without the field that proves it.

Both surfaces draw the alarm beside its action. The seat read
(`GET /api/orchestrator/seat`) carries the view to owners, and the desktop seat
panel and the phone seat card render it with the existing controls. Replace
opens the rotate draft (the operator still confirms, and the route still checks
the incumbent's epoch); on a folded desktop seat it unfolds the seat first, so
the draft is drawn. Review lists, inside the alarm, the messages the count is
kept from: when each was admitted, who sent it and its opening words, read by
the owner-only `GET /api/orchestrator/seat/unconfirmed` from the delivery
owners whose outcome stayed unverified. The list shows the newest 50. Older
messages that are still kept are counted as not listed here. Only a count above
the kept records is described as no longer kept. The answer names the seat it was read
for, and the alarm shows it only for its own conversation and epoch. Neither
action sends, resends or replaces by itself. While the loss of response stands,
the seat's status word on both surfaces reads «not responding» rather than a
word from the transcript; a confirmed recovery returns the seat's own word.

The project board also keeps one Inbox card with the same title and no counts;
a failed host claim reuses the existing failed revival card with these words.
Legatus has no board of its own. The owner's `GET /api/legatus` read, which
every screen already polls, carries Legatus's alarm, and every project board
and the Overview draw it in their alert slot on the desktop and the phone. Its Replace moves to
Legatus's seat and opens that seat's draft there, for the conversation it was
pressed for only. The next check reconciles changes to the blocker. A
replacement epoch has its own alarm state.

Intent is persisted before delivery. Lost acknowledgements replay the same
delivery key, using the existing registry and runtime-journal receipts. Unknown
delivery outcomes keep their identity. A native continuation that was positively
refused before execution uses the delivery layer's existing fenced retry path.
Unavailable runtime, session or journal evidence, and a recipient that has not
become idle yet, retain the submitted obligation. A failed reservation alone
cannot prove its continuation is terminal.
The seat obligation grants no new turn for another failure of its own follow-up.
A distinct delivered request establishes its own native turn boundary. It can
replace a cancelled obligation even when both requests ended in quota errors
without assistant output between them. Recovery follow-ups cannot establish
that boundary because their delivery origin is excluded from the request join.

Rotation, revocation, a reply, replacement input and account/binding changes
withdraw recovery. Operator controls persist cancellation before native work,
including failed controls and controls arriving before the tick detects a cut.
Existing retained stop intents cover earlier controls. Their cursor persists on
the obligation and advances at most one 100-row page per check. An unreadable or
incomplete history withholds dispatch and leaves a diagnostic in the tick log.

The existing idle revision/writer fence remains required. The delivery queue
also prepares the seat guard after claiming the effect and passes its synchronous
authority check into the host's pre-write callback. Dead-host recovery receives
the same authority fence before publication. Transcript evidence is cached for
at most 64 identities and reused only while its file signature agrees; quota,
account bindings and designation are read again at the effect boundary.
An unreadable designation store defers both ticker recovery and dispatch,
including the final pre-write check. Confirmed absence or rotation cancels the
obligation; a restored unchanged designation keeps its original delivery key.

Focused checks are `src/lib/monitor/seatQuotaRecovery.test.ts`,
`src/lib/monitor/seatTickController.delivery.test.ts`,
`src/lib/monitor/seatTickController.quota.test.ts`,
`src/lib/runtime/structuredDeliveryQueue.test.ts`,
`src/lib/runtime/structuredMessageDelivery.test.ts` and
`src/lib/runtime/structuredControls.test.ts`. Run them by explicit path in
isolated state through the gate wrapper. The recovery tests include separate
processes replaying the durable obligation, journal acknowledgement loss and
control-history cursor. No performance improvement is claimed.
