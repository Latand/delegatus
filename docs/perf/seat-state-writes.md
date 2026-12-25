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
   move has waited a second or the pass holds 256 rows. So a check cut by its
   deadline, or a stopped process, repeats only that much reading, and a long
   catch-up lets the other writers of the database in between its commits. One
   child's outcomes, its cursor and its place in the queue are never split.
2. **Another writer is never overwritten.** A pass notes the project's revision
   before it reads anything, and every writer moves that revision in the
   transaction that changes any row of the project. If it moved by the commit,
   nothing of the pass is written, whether the other writer polled a child,
   landed a wake or added a row the pass had found absent. The check then stops
   its visits, because the tickets it read may since belong to other children,
   and reports that its ledgers are still to be read. A ticket is moved or
   dropped only while the stored one still names the same child.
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
base, base, change. Each run made 40 checks, with 3, 5, 5, 5 and 24 ledgers
moved in turn (production: 5 at the median, 37 at the 90th percentile), and 60
channel passes. All six runs recorded the same 327 outcomes.

| | Base, three runs | Change, three runs | Medians |
|---|---|---|---|
| Commits per seat check | 15.2, 15.2, 15.2 | 5, 5, 5 | −67 % |
| Time in seat accounting per check, ms | 80, 85, 75 | 48, 51, 51 | 80 → 51 |
| Writer lock held per check, ms | 71, 76, 67 | 37, 39, 39 | 71 → 39 |
| Longest single hold of the writer lock, ms | 17, 19, 13 | 19, 18, 19 | 17 → 19 |
| Written per seat check, KB | 434, 393, 423 | 203, 206, 205 | 423 → 205 |
| Commits per channel pass | 2, 2, 2 | 0, 0, 0 | none left |
| One channel pass, ms | 35, 39, 32 | 16, 19, 20 | 35 → 19 |
| Written per channel pass, KB | 138, 138, 138 | 0, 0, 0 | none left |

A second load asks how long other writers wait during a catch-up: 20 children
with 26 new turns each, read in one pass. The table gives the longest time one
transaction held the writer lock, in milliseconds. Every run recorded all 520
outcomes. The median is 1.1 times the base.

| | Base, three runs | Change, three runs | Medians |
|---|---|---|---|
| Longest hold | 28, 28, 28 | 32, 28, 34 | 28 → 32 |
| All holds together | 329, 298, 339 | 116, 104, 129 | 329 → 116 |

What remains is mostly the wake writes and reads of the large project row,
which this change does not touch.

At the production rates above these figures give the following. This is
arithmetic, not a measurement on production. It assumes 0.092 checks a second
(1.4 commits at 15.2 a check) and 0.33 channel passes a second.

| Seat tick, seat channel and run journal | Before | After |
|---|---|---|
| Commits a second | 2.15 | 0.56 |
| Main thread, seat accounting | 0.7 % | 0.5 % |
| Main thread, channel passes | 1.2 % | 0.6 % |
| Written an hour, without the run journal | 296 MB | 66 MB |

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
