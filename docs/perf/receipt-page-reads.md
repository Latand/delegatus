# Receipt page reads during seat checks and host retirement

The December 26 loop record identifies one 22,836 ms call by collection and
method. It contains no SQL. Replaying the two consumers on synthetic state
exposed **two different expensive statements**. A separate read-only
production replay identified the governor seat's pending launch lookup
as the likely cause. SQLite 3.53.2 chose `registry_conversations_launch_cwd`
and made 111,859 reads for zero results. Forcing the existing wake index
took three reads for the same result. These are read calls, distinct from
the page counts below. The original loop record cannot prove the plan.

## Statement replay

On 2026-12-26 at 02:48–02:50 UTC, Linux and Bun 1.4.0 ran three passes each
on `08fa6e5f` and the changed reader. Each run created a private SQLite
registry with the normal schema, 36,000 entries (2,500 unhosted, the rest
dead), and 40,000 completed receipts with unique session keys, 8,000 padding
bytes each, no hosts, panes or pending wakes. The first 36,000 keys matched
entries. The file had 114,777 pages of 4,096 bytes after a WAL checkpoint.

With the snapshot prepared and mmap off, the probe released SQLite cache
pages with `PRAGMA shrink_memory` before each path. It recorded the SQL
and reader label at execution and counted distinct file pages overlapping
successful `pread` or `pread64` calls on the calling thread during each
`.all()`. The counter matched the synthetic database by device and inode.
All three passes gave the same counts. Kernel cache hits count as reads.
No backup or disk latency was simulated.

| Path and statement under `registry.receipts.all` | Before | After |
| --- | ---: | ---: |
| `seat-tick.check` pending operator launches by creation time and key, limit 32 | 85,368 | 1 |
| Busy seat, targeted activity by conversation ID | 4 | 4 |
| `hosts.retirement` hosted session join | 5,353 | 0 |
| Retirement open states, in order (starting, path pending, pane bound, host verified, prompt delivered) | 2, 0, 0, 0, 0 | 2, 0, 0, 0, 0 |
| Separate project liveness replay, hosted session join | 5,353 | 0 |
| Project liveness conversation ID and artifact path | 4, 2 | 4, 2 |
| Control only, `inventoryPendingArtifactReceipts` | 4 | 4 |
| Control only, `pipelineSpawnHistoryKeys` | 3 | 3 |

The seat replay exercised `reconcileOperatorLaunchAgenda` and the busy
Legatus seat path in `gatherSeatTickInput`. The controller calls the agenda
reader for an active governor seat (`src/lib/monitor/seatTickController.ts:2723`).
SQLite chose `registry_rows_failure_repair` on collection alone, then a
temporary sort. Selecting the existing partial index
`registry_operator_launch_wakes` also took one page on the base file.
The reader retries the original selection only if SQLite reports a missing
wake index or no query solution during preparation or execution. This also
covers read-only files and a peer removing the index during selection.

A separate cold-cache comparison on a 330 MB synthetic file with three
concurrent direct I/O workers measured 249–518 ms before the hint and
1–2 ms with it. The runner did not reproduce the 22.8 s production pause.
Compare the hour on each side of deployment and the first nightly backup
after deployment before concluding that the pauses have stopped.

`runStructuredHostRetirementSweep` asks for entries, which also selected
receipts. Its separate open-state probes reuse pages within the sweep.
The project-wide liveness path normally goes through a worker under
`seat-tick.liveness` (`src/lib/monitor/seatTickSources.ts:859`). Its
`agentLivenessSnapshot` replay used the inventory fixture in
`src/lib/agent/receiptHotCallers.fixture.ts`. Neither control ran in
the measured seat or retirement paths.

## Owner selection

The unchanged entry and open-receipt projections took 33 and 1 pages
respectively under `registry.all`. The entry predicate accepts every
status except dead, including unhosted. It also retains dead rows with
process, scope, claim, pending action or survivor evidence. Inventory
recovery can settle a launch as unhosted (`src/lib/agent/registry.ts:12771`).
All 2,500 candidates in this replay yielded zero structured retirement
targets. The December 26 production census counted 2,517 candidates.
Of those, 33 were idle or live, 44 were unhosted and 2,440 were dead with
only `structuredHost.memory.unit` retained. These rows dated from October 2
through November 25. A unit reference keeps cleanup possible even when
there is no recorded process.

The same selection feeds account removal (`src/lib/agent/accountLiveness.ts`),
activity (`src/lib/lifecycle/liveness.ts`), member launches and pending spawn
recovery (`src/lib/agent/registry.ts`), the reaper's starting check
(`src/lib/reaperRuntime.ts`) and retirement (`src/lib/runtime/structuredHostRetirement.ts`).
Clearing stale units could make entries eligible for archival and workspace
cleanup. That requires a separate rehearsal on a verified copy, checking
unit absence and other owners again before each batch and testing restoration
from a saved key-to-unit list. This change leaves those records intact.

The existing sliced header reader now keeps session and launch lookups for
settled receipts with stored host or pane evidence. It also tracks resident
receipts whose missing or null state excludes them from the open projection.
SQL tests the stored process fields before normalization. The lookups share
the view's lifetime and journal replacements. Archived rows never enter them. The
ordinary lookup reads no receipt bodies to reject candidates, including
operation IDs. Only matches need hydration. The explicit eager compatibility
mode retains the SQL path. There is no new database object, backfill, format
change or write step, so an existing 5 GB registry needs no migration or
restart checkpoint and rollback uses the same file.

## Write control

Three paired runs on the same runner class alternated the starting version.
Each number is the median of five elapsed times in ms for 2,000 receipt
updates after warmup, four transactions over the same 500 completed rows
with 8,000 padding bytes each, WAL and full synchronization.

| First version | Base ms | Changed ms |
| --- | ---: | ---: |
| Base | 429.33 | 434.10 |
| Changed | 485.67 | 429.50 |
| Base | 429.81 | 435.40 |

The medians across runs were 429.81 and 434.10 ms (+1.0%). The paired
differences varied in sign. Load averages ranged from 0.36 to 1.46, with
the highest I/O wait in the slower second base run. No consistent write
slowdown was distinguishable in these samples.

The Linux regression in `src/lib/agent/registryArchive.test.ts` counts
thread reads for 512 linked sessions including operation IDs. On the old
reader it observed 1,291 wake and 2,370 liveness reads against bounds of
32 and 64. Run it with `bun test --timeout=60000 src/lib/agent/registryArchive.test.ts`
in isolated state.
