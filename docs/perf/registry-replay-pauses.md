# Viewer pauses and short registry replays

## Observed pauses

Read the service journal with `journalctl --user -u delegatus.service --all
--utc -o json` for one Viewer on `97898d1c` from 12:25 to 15:20 UTC on
25 December 2026. Its 1,281 loop gaps (sequence 16–1,296) totalled
1,171.465 s in 10,500 s (11.16%). The longest was 12.103 s. There were
530 failed terminal reconciliation messages and 530 missing transcript
open errors. The log gives no separate pause cost for those errors.

The first hour, 12:25–13:25 UTC, had 461 gaps totalling 441.793 s
(12.27%), with a maximum of 9.506 s. The table shows both windows because
pipeline scheduling overtook catalog search during the longer observation.

Reassemble split journal messages before parsing the JSON after
`[viewer loop-gap]`. Keep the Viewer role, exclude worker rows, and sum
`reads.top[].syncMs` by operation across gaps. Divide by the sum of
`gapMs`, including unattributed time. Child reads are subtracted in
`src/lib/readAttribution.ts:218`. The top rows cover 471.371 s of 486.438 s
of named synchronous work. Truncation makes these observed shares incomplete.
Async operation lifetimes and overlapping inclusive spans are excluded.

| Operation | First hour, seconds (% of gaps) | Full window, seconds (% of gaps) | Largest recorded components in full window |
| --- | ---: | ---: | --- |
| registry.read | 37.954 (8.59%) | 109.881 (9.38%) | keyed 47.970 s, snapshot 30.979 s |
| seat-tick.check | 25.502 (5.77%) | 64.758 (5.53%) | state queries 23.701 s, receipt queries 19.845 s |
| done.sweep | 14.348 (3.25%) | 50.114 (4.28%) | state JSON 18.286 s, pipeline queries 16.565 s |
| registry.write | 22.298 (5.05%) | 39.353 (3.36%) | exec 27.868 s, conversation queries 6.500 s |
| pipelines.controller-schedule | 12.499 (2.83%) | 31.156 (2.66%) | state exec 15.431 s, pipeline copies 9.484 s |
| catalog.search | 14.223 (3.22%) | 27.958 (2.39%) | 16,896 operation samples |

## Where to start

These components identify work to investigate. The journal cannot distinguish
individual SQL statements or identify which snapshot caller ran during the
longest gap.

- **Registry reads.** In `src/lib/agent/sqliteRegistryStore.ts:3160`, a
  warm snapshot used to process up to 4,096 journal entries touching 256
  distinct rows synchronously. A single change can copy a whole collection
  or invalidate dependent grants. All eligible async preparations now use the
  existing pinned replay, yielding after 512 generator steps or an 8 ms
  budget, whichever comes first. Individual SQLite calls and individual
  steps can overrun the budget. A synchronous reader can still finish the
  replay, and a trimmed journal still requires a full preparation.
- **Registry writes.** Start at `src/lib/agent/sqliteRegistryStore.ts:7790`.
  The 5,113 exec calls include transaction control. Label begin and commit
  separately to distinguish lock waits from commit costs. Route blocking
  contenders through asynchronous writer admission. For the 112 conversation
  queries, page candidate keys outside the transaction and revalidate the
  revision before writing.
- **Catalog search.** In `src/lib/scanner/conversationSearchProjection.ts:96`,
  foreground setup seeds a temporary table for the catalog in groups of
  500 without yielding. Hydration can decode 24 heads together. Time setup
  and hydration separately, yield between inserts and subdivide decoding,
  preserving cancellation and metadata checks.
- **Seat checks.** `src/lib/monitor/seatTickController.ts:1749` includes
  source gathering in `src/lib/monitor/seatTickSources.ts:3641`. The gap
  samples include 2,388 state queries, 31 receipt queries and 10,614 state
  exec calls. Label each source, page large selections by key and group writes
  per page, checking the input revision before publishing.
- **Done sweep.** Each pass through `src/lib/done/sweep.ts:34` can load
  live and archived pipeline lists and a task map in
  `src/lib/done/world.ts:64`. The samples show 450 pipeline queries and
  88,355 JSON reads. Page those lists by key on a pinned revision, yielding
  between pages, and preserve the forced recovery of retained frames.
- **Pipeline scheduling.** Follow selection and acknowledgements from
  `src/lib/pipelines/store.ts:242` to `src/lib/state/sqliteStateStore.ts:2677`.
  The operation includes 2,176 state exec calls and 24,561 copies. Trace the
  callers of `src/lib/pipelines/store.ts:474`, carry due keys through selection,
  copy only selected pipelines and batch acknowledgements with their existing
  generation checks.

## Paired replay measurement

One isolated light slot ran three alternating pairs in fresh Bun processes.
The base arm loaded `src/lib/agent/sqliteRegistryStore.ts` from `97898d1c`.
Both arms used the same surrounding code and a fresh copy of the same closed
SQLite database from `buildRegistryPerformanceDataset` at scale 0.1
(5,318 rows, 5,043 cold, 21,140,785 payload bytes). One-minute system load
ranged from 20.23 to 20.69, with zero steal and 65–90 I/O wait ticks per
process run across CPUs.

Warm one reader, then have a second connection add 192 receipts in one
mutation as in `src/lib/agent/sqliteRegistryStore.readerGenerations.test.ts:229`.
After GC and one turn, clear performance spans and time the reader's
`prepareReadOnlySnapshot` with recovery indexes disabled. Record the largest
synchronous `registry.snapshot` or `registry.prepare.slice` span and count
successive `setImmediate` callbacks during the call. Every run returned
revision 5 with all new keys, preserved the previous view and did zero full
reloads.

| Pair and order | Longest span before → after (ms) | Elapsed before → after (ms) | Callbacks before → after |
| --- | ---: | ---: | ---: |
| 1 base first | 69.01 → 8.71 | 70.40 → 77.29 | 0 → 13 |
| 2 change first | 70.35 → 8.19 | 71.96 → 63.99 | 0 → 11 |
| 3 base first | 66.92 → 8.15 | 68.27 → 64.89 | 0 → 12 |

The median longest span fell from 69.01 to 8.19 ms. Median elapsed time
went from 70.40 to 64.89 ms, with one slower pair. The benchmark measures
how long this path occupies the loop. Production impact remains unmeasured.

## Heap growth with 60 streaming hosts

On 28 December 2026 (04:59–05:11 UTC), the workload reproduced heap growth
on both sides of #5621. On `1e563a9c9f`, which skipped fsync for plain deltas,
four three-round intervals grew by 51.2–52.4 MB per round. With ordered
asynchronous ledger sync (`837a28ff65`), the range was 51.5–52.4 MB. On the latter
release one interval went from 210.2 to 367.5 MB and back to 211.8 MB at
full GC. This growth predates the ledger change. The earlier releases
made 60 implicit snapshot calls for host entries as well as the periodic
read. The base for the comparison below already reads host entries by key.

### Measuring the contribution of the periodic read

Use the script from `1e7ab6990a` in a fresh isolated test checkout of each
revision. Run on Bun 1.4.0 with two CPUs per job. Keep stderr for the
collection log. The historical comparison ran twice per release in reversed
order with the first command. The second command runs the controlled
comparison on `98c7d11ea0` and `1e7ab6990a`.

```sh
BUN_JSC_logGC=true bun scripts/benchmark-host-heap.ts --steady --attribute
BUN_JSC_logGC=true bun scripts/benchmark-host-heap.ts --steady --attribute --keyed-control
```

The registry starts with 39,000 conversations, 42,000 receipts, 76,000
deliveries and 86,000 operation owners plus the fixture. Every round has
480 events, 60 status changes and claimed host writes, one delivery and
one check of its outcome. Rounds 1–13 sample the running heap, with full
collections after rounds 1, 7 and 13. Bun can report the same last-collection
size on both sides of a read even as the read allocates.

Rounds 14–16 and 17–19 add young collections after host work, after
delivery writes and after the read and its event-loop turn. Each block
starts and ends at a full collection. Check for zero `FullCollection`
starts between the first `begin round` and last `end round` of each block.
For each valid block divide the last `heap` minus the first `startHeap`
by three. Subtract the second block's rate from the first to isolate the
incremental heap surviving young collections. The control checks the same
delivery and operation by key and asserts zero snapshot calls. Whole-block
subtraction includes work that finishes after the read returns.

| Pair in start order | Revision | Snapshot MB/round | Keyed MB/round | Increment MB/round |
| --- | --- | ---: | ---: | ---: |
| 1 | Base | 51.11 | 15.97 | 35.13 |
| 1 | Changed | 27.55 | 16.04 | 11.50 |
| 2 | Changed | 28.94 | 15.86 | 13.08 |
| 2 | Base | 52.31 | 15.87 | 36.44 |
| 3 | Base | 51.92 | 15.75 | 36.17 |
| 3 | Changed | 27.39 | 15.84 | 11.55 |

All 24 blocks across 12 processes had young collections and zero intervening
full collections. A separate pair kept the periodic read in both blocks to
check for drift. The two rates were 50.77 and 51.88 MB per round on the base,
28.05 and 27.66 on the changed version. Running the second block later
cannot by itself explain the drop to 16 MB with the keyed lookup.

Across the three controlled pairs, the median increment fell from 36.17
to 11.55 MB per round (3.13×). Median whole-round growth fell from 51.92
to 27.55 MB. The control still produced about 16 MB per round.
Full GC after round 16 brought the base
back to 210.0–211.2 MB and the changed version to 200.0–202.8 MB.
In rounds 2–13 of those six processes the median synchronous read took
392 ms before and 151 ms after, with maxima of 651 and 251 ms. These
are shared-runner observations. One-minute load at job start ranged
from 14.76 to 27.48.

The periodic read rebuilds the immutable view in
`src/lib/agent/sqliteRegistryStore.ts`. On settlement, `rememberReadOnlySteps`
copied version indexes for the delivery and its owner. `AppendedVersions`
shares their unchanged prefix and copies up to 512 new entries. The next
addition beyond the limit, a removal, a replacement or an earlier insertion
rebuilds the index. `RegistryReaderViews.collectionSteps` freezes freshly
ordered replay records in place and reuses a private row map when every
key is still present. Previously returned views retain their own values.

This measures the rate at which the isolated workload accumulates
collectible bytes. The base also returned to a stable heap after full GC.
Measuring the production effect requires comparing similar uptime, host
counts and traffic after deployment.
