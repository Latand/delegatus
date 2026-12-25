# State writes of the seat tick and the seat channel

Every write to `state.sqlite` waits for the disk on the Viewer's main thread.
On 2026-12-25 the production server moved the revision of that database 2.3
times a second, and three writers made almost all of those commits. This page
says what each writer stores, what has to survive a crash, and what now writes
less.

## Who writes, and what may be lost

Counted on production by reading the change log of each collection (its last
1,024 revisions) and the timing rows of 200 checks, read-only.

| Writer | What it writes | How often | Must survive a power cut | Harmless to lose |
|---|---|---|---|---|
| Seat tick, child polls (`seat-tick-v3`) | A child's row, its ledger cursor, any new outcome, its place in the poll queue, and the whole project row (up to 400 KB) | 1.4 commits/s together with the next three rows; 66 % of the collection's commits. A check makes 5 at the median and 37 at the 90th percentile | An outcome a wake has named | Cursors, queue places and outcomes no wake has named: the next check reads them again from the child's ledger, under the same outcome identity |
| Seat tick, child discovery | How far the search for new children got, and the seat's place in its queue | 11 % of the commits, 1 or 2 per check | Nothing | All of it: the next check searches from the previous position |
| Seat tick, project state | The prepared, sent and retired wakes, what the seat was already shown, alarms owed | 17 % of the commits, about 2 per check | All of it. A lost prepared wake could be sent twice | Nothing |
| Seat tick, other queue moves | Order of the running, waiting and owed queues | 6 % of the commits | Nothing | The order |
| Seat channel (`seat-channel`) | What became of each message sent to a replaced seat, with its text until it is settled | 0.65 commits/s. All 1,024 kept revisions rewrote one row whose content did not change | All of it: it decides whether a message is sent to the successor | Nothing |
| Run journal (`seat_tick_runs`) | One line and one timing row per check, on its own thread | 0.1 commits/s | The receipt that keeps a recovered line from being written twice | The last lines, for a reader |
| Agent registry | Conversations, launches, deliveries and their receipts | 2.4 % of the main thread | All of it | Nothing |
| Event ledgers | Turns and items of running agents; streamed text is not synced | 3.4 % of the main thread | Turn boundaries and items | Streamed text, already unsynced |
| Conversation search index | Text prepared from transcripts, already without a sync per commit | 2.9 % of the main thread | Nothing | The whole index: it is rebuilt from transcripts |

## What changed

1. **One check commits its child queue once.** The moves of a check are held in
   memory and written in one transaction before the check decides anything from
   them (`openPass` and `commitPass` in
   `src/lib/monitor/seatTickAccounting.ts`). A move waits at most about one
   second, so a check cut by its deadline or a stopped process repeats only
   that much reading.
2. **Another writer is never overwritten.** The commit compares the queue's
   sequence number and every row it replaces with what the check first read. If
   either moved, nothing of the pass is written and the check reports that its
   ledgers are still to be read. The wake state is taken from the stored row,
   never from memory.
3. **A write that changes nothing is skipped.** A project write is compared,
   inside its transaction, with the row that transaction read. A seat-channel
   row is compared with the stored row, revision included.

No collection's durability was lowered. The commits that remain in these
writers carry wakes, outcomes or messages, and `synchronous = FULL` stays on
all of them.
