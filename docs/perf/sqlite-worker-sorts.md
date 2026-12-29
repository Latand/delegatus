# SQLite temporary writes in Viewer workers

## Inventory

The Viewer starts both threads and child processes. A file opened and
immediately unlinked by a child disappears from a later directory listing.
The following inventory distinguishes their SQLite reads from work in the
serving process. Only the two paths in the next section changed.

| Worker and trigger | Reads that can grow with retained history | Plan or bound |
| --- | --- | --- |
| Seat tick journal thread, per append | Run keys by project and global tail in `monitor/journalStore.ts` | Primary key range and reverse collection order index with a limit |
| Control evidence thread, per request | Oldest requests and expired events in its own database | Issued time index, sequence key, about 2,048 retained |
| Loop watchdog, read sampler, voice schema validator, relay JSON, attachment staging, PDF validation and HTML evidence threads | No full SQLite collections | Timers, schemas or individual files |
| Files response child, per projection or seat agenda | Catalog, task and lane collections, memberships, current ownership | Prefix and collection order scans, membership lookup below |
| Worktree sweep child, hourly worktree and temp walks, plus minute maintenance and early wakes | Open tasks, active lanes, archived owners, registry protection and held deliveries | Key ranges, collection scans, state equality seeks and cwd lookup below |
| Archive list and file scanner children, on refresh | Archived lanes, project catalog | Collection scan or key lookup, catalog key ranges |
| Migration controller and account removal children, on inventory changes or removal | Current registry rows, history on full reads | Ordered hot and archive index merge on the branch base |
| Search index and query children, on scan or search | Conversation texts and eviction | Text scans and covering `text_eviction(seq,path)` range |
| Task page, MCP task and memory import children, on demand | Task rows, rule and history rows | Prefix ranges, role indexes and compact key sorts |
| Resource collection, release observation, retention, update, toolchain, relay lease, voice probe and transfer helpers | System, filesystem or job work | No recurring sort of the three stores identified |
| Backup and delivery index helpers | Database backup and separate delivery archive index installation | Maintenance, outside the poll path |

Worker filenames are under `src/lib`. The runtime host also starts one-off
journal migration and vacuum threads. The inventory comes from the launch
sites and their readers. The measurements below cover SQL paths on generated
stores. They cannot identify a past process from its file size alone.

## Reproduction

Use a private home, configuration, state and temporary directory per process,
including SQLite's temporary directory. Reuse the same generated input files
read-only. Use Bun 1.4.0 with SQLite 3.53.2 and the default `temp_store=0`.
Use `EXPLAIN QUERY PLAN` with the same bindings and trace each worker separately
with `strace -ff -yy -e trace=openat,unlink,unlinkat,pwrite64,close`. Sum
successful writes by deleted `etilqs_*` filename. Time separate untraced runs.

* Seed 3.01 GB of state with 71,000 history rows, 41,000 tick runs, 35,000
  catalog rows, 28,000 reaper rows, 22,000 rules, 10,700 tasks and 5,900
  lanes. Link 1,200 lanes (40 active collection rows) to 700 blocked tasks
  round-robin. Use closed hidden lanes with 166,000 characters of specification
  each, a fixed timestamp and permuted row orders with ties.
* Seed a 5.10 GB registry with 36,000 entries and 38,384 conversations,
  including 27,000 and 28,000 cold mappings respectively, plus receipts,
  deliveries, owners and superseded archive versions. Spread all working
  directories across ten children of one root. This deliberately stresses a
  wide sweep. A single child is the selective control.
* Seed a 703 MB search store with 38,000 text rows. Payload padding and
  minimal synthetic records simulate sizes. No customer data is needed.

### Seat agenda

Send a `seat-agenda` request with the blocked tasks and no visible lanes
to `src/lib/filesResponse.worker.ts`. This is a persistent child
(`src/lib/scanner/filesResponseWorker.ts:380`). A project agenda with blocked
tasks or named prerequisites selects matching active and archived lanes.
The default check interval is five minutes, configurable in
`src/lib/monitor/seatTick.ts`. Signals and pending work can trigger other reads.

On release `45c596d9`, `readPipelineRowsForTasks` materialized matches from
the covering `pipeline_task_membership_lookup` and direct lane keys, probed
`state_rows` by primary key, then sorted `r.value_json` by collection, row
order and row key. The outer `USE TEMP B-TREE FOR ORDER BY` wrote 200,284,867
and 200,284,567 bytes. The inner union handles keys only. The branch base
`d6f4665a` already removed the outer sort in `9e158721ef`, still loading
all matching payloads per call.

`visitSeatAgendaRows` in `src/lib/state/sqliteStateStore.ts` joins each
match to its evidence revision by primary key. It orders headers and reads
missing values by key in the same transaction. The worker keeps at most
4,096 validated records up to 8 KiB each in LRU order, omitting the unused
specification. File, schema, collection, key and trigger revision identify
each version. Missing evidence disables reuse. Project aliases, settlement
and routes are resolved again. Forge and engine readers still receive full
lanes.

### Directory protection

Exercise the read used by `src/lib/pipelines/worktreeSweep.ts:2404` and
`src/lib/runtime/attemptScratchLanes.ts:49` with two roots, one containing
all ten children and one absent. Worktree removals recheck candidates.
Scratch passes check both namespaces on first use and after registry changes.

On `d6f4665a` the two `buildWorktreeProtectionLookupQuery` statements
in `src/lib/agent/sqliteRegistryStore.ts` merged equality and descendant
branches over `registry_records`. The hot and archive cwd indexes seek
`$.cwd` for entries and `$.generations[#-1].launchProfile.cwd` for
conversations. Each range needed `USE TEMP B-TREE FOR ORDER BY` on
`row_order` with the entire JSON attached. The new plan keeps the seeks,
streams the branches and orders compact protection facts in memory. The
store retains one frozen projection up to 32 MiB for identical roots and
an unchanged connection stamp. Peer commits, local writes, schema changes
and reopen invalidate it. Held deliveries are always read afresh.

On the older release an unscoped ordered registry read also spilled. The
branch already streams both halves in order through `orderedRecordsSql`
from `b293c3e317`. No new indexes, migrations or write paths are needed.

## File watch

Bytes written to each file, in open order. Zero means no sorter file was
written. The single child control returned 3,600 entries and 3,839
conversations with zero bytes on both revisions.

| Reader | Release | Branch base | Changed |
| --- | ---: | ---: | ---: |
| Agenda | 200284867, 200284567 | 0 | 0 |
| Scoped entries | 13125253, 39343710, 39343650 | 13125253, 39343710, 39343650 | 0 |
| Scoped conversations | 18831838, 50752838, 50752760 | 18831838, 50752838, 50752760 | 0 |
| Unscoped entries | 52468960, 52468882 | 0 | 0 |
| Unscoped conversations | 69584673, 69584568 | 0 | 0 |

The largest remaining file was 1,044,480 bytes for archive candidate
selection, which materializes hot keys. Grouping project counts, sorting
role keys and distinct history tokens also used temporary B-trees.
The collection order index needed only a final tie sort. None of these
latter statements wrote a file. This held for snapshots of both lane
collections, including 5,860 archive rows, and for search eviction.

The branch base and changed worker returned byte-identical agenda bodies
with 700 asks. The older release has different waiting-route text. The
registry comparison checked every key and serialized fact in order, including
the empty held-delivery result. The tests also exercise migration state,
peer writes and nonempty reservations.

## Timing

Three rounds on 2026-12-29 from 00:48:26 to 00:49:35 UTC, alternating
revision order and restarting each process each round. Load average over
one minute ranged from 6.18 to 7.39. Each cell gives elapsed / process CPU
milliseconds. The first call loads data after startup. Repeat samples average
the next three identical agenda calls or two directory rechecks. Timing
excludes input generation, result comparisons and tracing.

| Operation | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Agenda, release first | 592.4 / 675.6 | 544.7 / 640.7 | 550.9 / 636.3 |
| Agenda, base first | 304.1 / 391.1 | 301.7 / 389.8 | 317.1 / 412.2 |
| Agenda, changed first | 267.0 / 337.1 | 263.0 / 344.8 | 233.1 / 311.4 |
| Agenda, release repeat | 451.2 / 494.1 | 463.6 / 512.5 | 473.2 / 520.5 |
| Agenda, base repeat | 201.7 / 243.7 | 242.8 / 287.8 | 219.2 / 268.3 |
| Agenda, changed repeat | 63.5 / 80.6 | 63.2 / 81.0 | 65.1 / 81.4 |
| Directory check, base first | 1047.7 / 1358.3 | 1304.3 / 1627.0 | 1136.7 / 1474.1 |
| Directory check, changed first | 948.2 / 1279.8 | 925.0 / 1256.1 | 907.9 / 1252.3 |
| Directory check, base repeat | 971.9 / 1047.2 | 1086.6 / 1166.2 | 1285.1 / 1366.0 |
| Directory check, changed repeat | 41.1 / 70.5 | 46.1 / 75.9 | 36.5 / 65.3 |
| Registry writes, base | 3126.2 / 3004.4 | 3882.5 / 3807.7 | 3907.3 / 3841.5 |
| Registry writes, changed | 3452.6 / 3322.2 | 3729.6 / 3611.6 | 3595.4 / 3510.0 |
| State writes, base | 684.0 / 575.3 | 749.4 / 683.1 | 796.3 / 685.8 |
| State writes, changed | 915.4 / 805.1 | 832.5 / 746.3 | 802.0 / 727.6 |

The agenda measurement covers the worker request through its response
after an empty request imports the modules. The directory check covers the
worker's protection snapshot and `conversationCwdStatus` in isolation,
excluding filesystem walks and deletion. Repeated work against unchanged
inputs took 7.3 times less elapsed time and 6.3 times less CPU for agendas
against the spilling release, and 26.4 and 16.5 times less for directory
checks against the spilling base, by median. The agenda gain over the
already improved base was 3.5 and 3.3 times. First calls and full cache
invalidations still pay to read and normalize the selected rows. The
fourfold improvement applies to recurring reads on stable data.

For each write sample, create empty stores with the production schema
and replay identical inserts and updates in one transaction per store.
Use 4,096 entries, 4,096 conversations and 160 archive lanes from the
generated inputs. Registry medians fell. State median elapsed time rose
83.1 ms within the base spread of 112.3 ms. CPU rose 63.2 ms within
the 110.5 ms spread.

The focused regressions live in `src/lib/state/sortSpill.test.ts`,
`src/lib/state/taskPipelineMembership.test.ts`,
`src/lib/agent/sqliteRegistryStore.sortSpill.test.ts`,
`src/lib/agent/worktreeProtection.test.ts` and
`src/lib/scanner/filesResponseWorker.test.ts`. On Linux they complement
the plan assertions with a per-thread write budget of 8,000,000 bytes.
