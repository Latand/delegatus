# Receipt page reads during seat checks and host retirement

The December 26 loop record identifies one 22,836 ms call by collection and
method. It contains no SQL. Replaying the two consumers on synthetic state
exposed **two different expensive statements**. The production statement
and the effect on nightly pauses remain unconfirmed.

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
The reader checks availability so older files remain readable.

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
targets. Production's exact mix is unknown. Narrowing membership needs a
separate audit of recovery and archive rules, since an unhosted entry can
still link a verified receipt to a session.

The existing sliced header reader now keeps session and launch lookups for
settled receipts with stored host or pane evidence. They share the view's
lifetime and journal replacements. Archived rows never enter them. The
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
