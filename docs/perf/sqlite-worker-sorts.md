# SQLite temporary writes in Viewer workers

## Inventory

The Viewer starts both threads and child processes. A file opened and
immediately unlinked by a child disappears from a later directory listing.
The following inventory distinguishes their SQLite reads from work in the
serving process. The two reads below run in separate children.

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
including SQLite's temporary directory. Reuse one generated dataset.
Only the registry index installer and the receipt writer change that input. Use Bun 1.4.0 with SQLite 3.53.2 and the default `temp_store=0`.
Use `EXPLAIN QUERY PLAN` with the same bindings and trace each worker separately
with `strace -ff -yy -e trace=openat,unlink,unlinkat,pwrite64,close`. Sum
successful writes by deleted `etilqs_*` filename. Time separate untraced runs.

* Seed 3.01 GB of state with 71,000 history rows, 41,000 tick runs, 35,000
  catalog rows, 28,000 reaper rows, 22,000 rules, 10,700 tasks and 5,900
  lanes. Link 1,200 lanes (40 active collection rows) to 700 blocked tasks
  round-robin. Use closed hidden lanes, a fixed timestamp and permuted row
  orders with ties. Start with 166,000 specification characters per lane.
  Give each linked lane a run stage with the default Builder role from
  `pipelineRoleLookup`. Shorten its specification by the added byte count.
  The 1,200 linked lanes still occupy 200,240,450 bytes.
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
4,096 validated records up to 8 KiB each in LRU order. The projection
drops the specification, prompt scaffolds, stage prompts, setup logs and
attempt inputs and outputs. A connection generation, schema version,
collection, key and trigger revision identify each version. The connection
generation advances even when a replacement reuses an inode. Missing
evidence disables reuse. Project aliases, settlement and routes are
resolved again. Forge and engine readers still receive full lanes.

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
`row_order` with the entire JSON attached.

The changed reader uses five partial indexes. Four cover the combinations
of table (`registry_rows` or `registry_archive`) and collection
(entries or conversations). Each seeks cwd equality and descendant ranges.
The live branch excludes cold keys by primary key. The archive branch seeks
the fifth index, `registry_archive_mapping_cwd_facts`, by version,
collection and key.
SQLite updates the indexes with every write, including peer writes.

The indexes carry row order, key, scalar protection fields and a marker
for rows that need full normalization. The worker orders compact facts by
row order, branch, cwd and rowid to preserve ties. It opens JSON by key
one row at a time for exceptions, including structured owners, survivors,
migrations and multiple generations. The reader retains no projection
between requests. Held deliveries are read in the same transaction. The
guard skips inactive entries without ownership evidence before sorting
keys, preserving dead-row timestamps when requested.

If either table has at least 10,000 rows, a missing index starts
`src/lib/agent/registryDirectory.worker.ts` after open. It takes writer
admission separately per index. In the 5.10 GB upgrade check the store
opened at 205 ms with all five new indexes absent. All five were ready
at 4,962 ms from the same start. During preparation, on older stores and
with the conserving archive view, directory reads stream the original
ranges and normalize batches. On the older release an unscoped ordered
registry read also spilled. The base already streams both halves through
`orderedRecordsSql` from `b293c3e317`.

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

Three rounds on 2026-12-29 from 05:12:38 to 05:13:53 UTC, reversing
revision order in the middle round. One-minute load averages ranged from
6.19 to 6.81. Each cell gives elapsed / process CPU milliseconds. Run a
fresh process per revision per round. Time the agenda worker through its
response after an empty request imports the modules. Average the three
repeats after each first call. The first call validates the linked lanes.
The second reads zero lane payloads.

Time the directory snapshot and `conversationCwdStatus` together,
excluding filesystem walks and deletion. Use the same generated registry
after index preparation. Before each of two rechecks per round, update
one unrelated receipt on a peer connection and verify the stamp changed.
Average those two rechecks. Exclude peer writes, generation, output
comparisons and tracing from read timings.

| Operation | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Agenda, release first | 676.7 / 742.8 | 647.4 / 731.3 | 832.1 / 947.0 | 676.7 / 742.8 |
| Agenda, release repeats | 564.1 / 612.7 | 649.0 / 702.3 | 716.1 / 779.1 | 649.0 / 702.3 |
| Agenda, base first | 374.4 / 454.3 | 404.6 / 493.5 | 394.6 / 472.5 | 394.6 / 472.5 |
| Agenda, base repeats | 284.2 / 339.5 | 340.5 / 393.2 | 319.3 / 366.0 | 319.3 / 366.0 |
| Agenda, changed first | 307.9 / 391.5 | 278.8 / 367.7 | 283.5 / 359.4 | 283.5 / 367.7 |
| Agenda, changed repeats | 53.2 / 63.1 | 54.9 / 71.5 | 53.6 / 66.4 | 53.6 / 66.4 |
| Archive and mapping base write | 645.7 / 503.2 | 731.0 / 684.9 | 553.9 / 507.4 | 645.7 / 507.4 |
| Archive and mapping changed write | 734.8 / 620.1 | 721.3 / 612.9 | 763.9 / 710.5 | 734.8 / 620.1 |
| Directory base first | 1002.0 / 1192.9 | 1059.4 / 1362.0 | 951.3 / 1204.2 | 1002.0 / 1204.2 |
| Directory base after peer | 901.5 / 968.1 | 1105.2 / 1182.9 | 903.5 / 975.8 | 903.5 / 975.8 |
| Directory changed first | 159.1 / 214.6 | 150.3 / 201.7 | 141.3 / 180.8 | 150.3 / 201.7 |
| Directory changed after peer | 130.0 / 141.9 | 129.4 / 139.4 | 123.5 / 130.8 | 129.4 / 139.4 |
| Registry base write | 3289.5 / 3191.6 | 2945.1 / 2908.4 | 3503.2 / 3409.8 | 3289.5 / 3191.6 |
| Registry changed write | 3329.3 / 3215.9 | 3460.1 / 3352.1 | 3417.0 / 3390.8 | 3417.0 / 3352.1 |
| State base write | 547.1 / 451.4 | 506.3 / 457.2 | 574.6 / 467.5 | 547.1 / 457.2 |
| State changed write | 562.0 / 465.9 | 563.7 / 465.9 | 519.5 / 491.6 | 562.0 / 465.9 |

By median, repeated agendas ran 12.1× faster with 10.6× less CPU against
the spilling release. Against the branch base the factors were 6.0× and
5.5×. The first agenda still loads and validates the full selection,
so its gains against the release were 2.4× and 2.0×.
The first directory check ran 6.7× faster with 6.0× less CPU against base.
After receipt changes the factors were 7.0× and 7.0×.

For each write sample, create empty stores with the production schema.
In one transaction per store insert and update 4,096 entries and 4,096
conversations or 160 archive lanes from the generated inputs. Separately
insert 8,192 archive versions and their cold mappings in one transaction.
The median increases in elapsed / CPU milliseconds were 127.5 / 160.5 for
registry rows, 89.1 / 112.7 for archive and mappings, and 14.9 / 8.7 for
state rows. The corresponding base ranges were 558.1 / 501.4, 177.1 /
181.7 and 68.3 / 16.1.

The focused regressions live in `src/lib/state/sortSpill.test.ts`,
`src/lib/state/taskPipelineMembership.test.ts`,
`src/lib/agent/sqliteRegistryStore.sortSpill.test.ts`,
`src/lib/agent/worktreeProtection.test.ts` and
`src/lib/scanner/filesResponseWorker.test.ts`. On Linux they complement
the plan assertions with a per-thread write budget of 8,000,000 bytes.
