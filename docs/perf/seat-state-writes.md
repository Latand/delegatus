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
   `src/lib/monitor/seatTickAccounting.ts`). A check commits earlier once a
   move has waited a second or the pass holds 1,024 rows. So a check cut by its
   deadline, or a stopped process, repeats only that much reading, and a long
   catch-up still fits the store's 4,096 operations per transaction.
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

## Before and after

Measured on 2026-12-25 on a test machine, on generated data only: a 3.3 GB
state database, 60 children, a 395 KB project row and one stuck seat-channel
message. Base and change ran in the same job in the order base, change, change,
base, base, change. Each run made 10 checks, with 3, 5, 5, 5 and 24 ledgers
moved in turn (production: 5 at the median, 37 at the 90th percentile), and 20
channel passes. Both sides recorded the same 76 outcomes.

| | Base, three runs | Change, three runs | Medians |
|---|---|---|---|
| Commits per seat check | 14.6, 14.6, 14.6 | 5, 5, 5 | −66 % |
| Time in seat accounting per check, ms | 115, 179, 174 | 116, 98, 118 | 174 → 116 |
| Written per seat check, KB | 302, 366, 346 | 146, 149, 183 | 346 → 149 |
| Commits per channel pass | 2, 2, 2 | 0, 0, 0 | none left |
| One channel pass, ms | 62, 84, 79 | 75, 44, 65 | 79 → 65 |
| Written per channel pass, KB | 137, 137, 137 | 0, 0, 0 | none left |

The machine was shared, so the times are noisy: the first pair shows no gain.
The commit counts do not vary. A second job with a smaller database (1.7 GB)
split the time by call, twice on each side. The time per check went from 96 and
92 ms to 73 and 78 ms. Recording one poll fell from 4.8 ms to 0.2 ms, and the
one commit that replaces them took 21 ms. What remains is mostly the wake
writes and reads of the large project row, which this change does not touch.

At the production rates above these figures give the following. This is
arithmetic, not a measurement on production. It assumes 0.096 checks a second
(1.4 commits at 14.6 a check) and 0.33 channel passes a second.

| Seat tick, seat channel and run journal | Before | After |
|---|---|---|
| Commits a second | 2.15 | 0.58 |
| Main thread, seat accounting | 1.7 % | 1.1 % |
| Main thread, channel passes | 2.6 % | 2.1 % |
| Written an hour, without the run journal | 274 MB | 50 MB |

A channel pass is timed from start to end, so its share is an upper bound.
Production waits longer for its disk than the test machine did, and each of the
1.6 commits a second that are gone was one such wait. The written bytes are
what the kernel counted for the process during the calls; checkpoints that ran
elsewhere are not in them. At about 7 GB a day before the change, these writers
are not what writes hundreds of gigabytes a day.

## Left for later

- **The size of a project row.** A check still rewrites the whole row, up to
  400 KB, about twice. Two lists make most of it: the items already shown
  (250 KB) and the retired wakes (140 KB). Moving them to rows of their own is
  a format change.
- **Pipelines, the largest writer left.** 0.76 commits a second in a 90-second
  sample of 2026-12-25. They keep full durability; whether some of those writes
  change nothing was not checked.
- **Agent registry and event ledgers.** Both hold receipts, turns and items
  that must survive. Fewer commits there need their own audit.
- **Conversation search.** It already skips the sync on each commit. Its cost
  is refilling an index that is at its size limit, which is a different defect.
- **Moving these commits off the main thread.** The seat tick decides from what
  it has just written, so this means moving the whole check.
