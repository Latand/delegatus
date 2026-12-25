# Viewer pauses and short registry replays

## Observed pauses

The read-only service journal from 12:25:00 to 13:05:00 UTC on 25 December
2026 covers one Viewer on `97898d1c`. Its 310 loop gaps (sequence 16–325)
totalled 298.816 s in 2,400 s (12.45%). The longest was 9.506 s.
There were also 131 failed terminal reconciliation messages and 131 missing
transcript open errors. The log gives no separate pause cost for those errors.

Reassemble split journal messages before parsing the JSON after
`[viewer loop-gap]`. Keep the Viewer role, exclude worker rows, and sum
`reads.top[].syncMs` by operation across gaps. Divide by the sum of
`gapMs`, including unattributed time. Child reads are subtracted in
`src/lib/readAttribution.ts:218`. The top rows cover 124.273 s of 127.604 s
of named synchronous work. Truncation makes these observed shares incomplete.
Async operation lifetimes and overlapping inclusive spans are excluded.

| Operation | Blocked seconds | Share of gaps | Largest recorded components |
| --- | ---: | ---: | --- |
| registry.read | 25.418 | 8.51% | snapshot 8.609 s, keyed 8.401 s |
| registry.write | 19.759 | 6.61% | exec 14.120 s, conversation queries 3.508 s |
| seat-tick.check | 17.222 | 5.76% | state queries 6.781 s, receipt queries 4.465 s, state updates 2.354 s |
| catalog.search | 11.428 | 3.82% | 5,124 operation samples |
| pipelines.controller-schedule | 11.382 | 3.81% | state exec 5.459 s, pipeline copies 3.566 s |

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
  The 1,405 exec calls include transaction control. Label begin and commit
  separately to distinguish lock waits from commit costs. Route blocking
  contenders through asynchronous writer admission. For the 95 conversation
  queries, page candidate keys outside the transaction and revalidate the
  revision before writing.
- **Catalog search.** In `src/lib/scanner/conversationSearchProjection.ts:96`,
  foreground setup seeds a temporary table for the catalog in groups of
  500 without yielding. Hydration can decode 24 heads together. Time setup
  and hydration separately, yield between inserts and subdivide decoding,
  preserving cancellation and metadata checks.
- **Seat checks.** `src/lib/monitor/seatTickController.ts:1749` includes
  source gathering in `src/lib/monitor/seatTickSources.ts:3641`. The gap
  samples include 640 state queries, 19 receipt queries and 67,307 state
  updates. Label each source, page large selections by key and group writes
  per page, checking the input revision before publishing.
- **Pipeline scheduling.** Follow selection and acknowledgements from
  `src/lib/pipelines/store.ts:242` to `src/lib/state/sqliteStateStore.ts:2677`.
  The operation includes 930 state exec calls and 10,301 copies. Trace the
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
