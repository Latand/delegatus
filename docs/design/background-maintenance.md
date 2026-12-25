# Background maintenance on the operator's machine

Disk cleanup, the file scanner, the account-migration inventory and release
retention run beside the Viewer and the operator's own work. These rules bound
what they may cost. The code is in `src/lib/maintenance/`,
`src/lib/pipelines/worktreeSweepWorker.ts` and `src/lib/worktreeSweep.worker.ts`.

## One sweep worker

Every cleanup walk and volume reading of a Viewer goes to one leased helper
(`worktreeSweep.worker`), one request at a time: attempt scratch, the disk
cleaner's slices, worktrees, temp folders, temporary evidence, consumer sizes,
disk-pressure and memory readings. Queued readings go ahead of queued walks. A
queued walk starts its time window when its turn comes, so a short tick behind a
long walk runs after it.

Two kernel locks control startup and succession for the sweep helper.

- The Viewer takes `state/sweep-worker.owner.lock` before launch. On POSIX the
  guardian and worker inherit the locked descriptor, so the slot stays held
  while an orphaned worker is still alive.
- The Viewer checks `state/sweep-worker.lock` before launch. The worker holds
  this lock for its lifetime, including workers from earlier releases.

On Windows the guardian opens a named job for the installation before it
starts the worker. The job remains occupied through process teardown.

A claimant that finds a lock taken leaves `state/sweep-worker.wanted`; the
holder's helper reads it after each reply and exits, and the claimant's next
request is admitted. Until then the claimant's walks are deferred and its
readings answer from the last one.

Release retention runs in its own helper. It takes the same walk lease as every
cleanup walk (`state/cleanup-walk.lock`) and the same memory admission, so it
never walks beside a sweep. A pass refused at admission waits for a later
tick. A pass that encounters memory pressure during a walk settles the current
mutation, records its cursor and progress, and defers before starting the
next candidate. The rollback pointer stays protected. Inside a disk-cleaner
pass the next attempt resumes at the release phase.

A long walk re-reads the volumes while it runs and sends each reading to the
Viewer, at most one every 30 s, so the disk-pressure watch and the cleaner see
a volume fill during a walk. A memory reading older than a minute answers
nothing.

The parent sends each request's wall-clock deadline. Under Bun,
`process.hrtime` starts at zero in every process, so a monotonic reading never
crosses between processes.

## Priority and placement

Linux workers run under `ionice -t -c 2 -n 7 nice -n 10` where those commands
are available. When systemd placement is enabled and a user manager is present,
a short shell step first moves its own process into a transient scope of
`delegatus_maintenance.slice` (`CPUWeight=10`, `IOWeight=10`). Each child is
born in the scope. The scope has `MemoryMax` at the process's cap plus 128 MiB
and no swap. A container with the nsenter shims requests the scope on the host
and the helper leaves the Viewer's cgroup. `IOWeight` takes effect where the
host delegates the IO controller.

A capped launch that requests or inherits a scope requires the kernel to
report membership in that scope, a finite `memory.max` at or below the launch
limit and `memory.swap.max` of zero. A refused or unverifiable placement stops
that launch. Standalone workers run in the starter's cgroup with low priority
and the parent's RSS watchdog when `DELEGATUS_AGENT_CPU=off`, when the host
launch cannot reach a systemd user manager on its session bus, or in Docker
without host shims. macOS applies nice and Windows lowers the started process's
priority class.

## Memory and time caps

| Process | Memory | Time |
| --- | --- | --- |
| Sweep worker | replaced after a reply at or above 320 MiB RSS, yields at 640 MiB and is ended above 768 MiB | per request: 10 s readings, 60 s attempt, cleaner and evidence slices, 45 min worktree slice or temp sweep (a worktree slice selects checks for 30 s and a temp turn walks for 2 min); cleaner pass: 20 min of walking across its resumptions, queue waits excluded |
| File scanner | ended above 3 GiB (see "File scanner cap" below) | 5 min per scan |
| Account-migration inventory | ended above 1.5 GiB, restarted after 15 min | a poll past 30 min restarts it |
| Account catalog and reaper | separate workers, each ended above 1.5 GiB and restarted after 15 min | a poll past 30 min restarts its worker |
| Account quota | ended above 1.5 GiB, restarted after 1 s | per-engine probe deadline |
| Release retention | ended above 768 MiB | 2 min per pass |

The memory of a process includes its children (Git, the allocation worker). The
parent samples the tree once a second and ends it above the cap. Where the
worker has a verified scope, `MemoryMax` also bounds bursts between samples
and includes descendants. A helper the kernel ends is recorded as a memory
cap. Reference proofs have no size limit of their own. A checkout of any size
is proved within these marks, and reuse of a proof between ticks is bounded
at 16 MiB of kept reads.

Walks are deferred while the machine is short of memory: less than the smaller
of a quarter of RAM and 8 GiB available, or memory PSI at `some avg10 >= 10` or
`full avg10 >= 5`. A walk already running yields at its next safe boundary, to
the machine's pressure and to its own helper's growth.

## File scanner cap

The 3 GiB cap rests on two measurements of one isolated corpus (11 roots,
39,504 files, 95,877,328,109 bytes; 28,782 conversations, 646 projects) on
2026-12-15, each a different method. Do not read them as one series.

| Method | Starting state | Peak |
| --- | --- | --- |
| GNU `time -f %M` around `bun src/lib/fileScanner.worker.ts` | no persisted index, outside the parent deadline | 1,447,324 KiB resident, in 1,009.5 s |
| `collectFileScanInWorker` with `persistIndex` and the existing index, no resource subscriber | warm index | 922,783,744 bytes sampled, in 72.6 s |

The cold run took far longer than the five-minute scan deadline, so it shows
memory only and says nothing about meeting the time cap. The change measured no
lower resident size than before.

The cap is 2.17 times the larger observed peak (3 GiB against 1.38 GiB). The
margin covers a corpus roughly twice this size and the one-second sampling
interval, and the rule is to round the observed peak times two up to the next
GiB. It is deliberately above the 1.5 GiB seen earlier on another install, so
a capped scan on a corpus like these means growth worth investigating.

## Back-off

After a memory or time cap the file scanner waits one short, fixed 30 seconds,
the same for every caller, including a request queued before the failure and a
worker restart. The wait does not grow. Readers keep the last completed catalog
meanwhile, marked stale with the cap as a warning, including a reader that
would otherwise wait for the next generation. A cold read still needs a
completed catalog. Other failures start a shared 30 second wait that doubles
up to 10 minutes. A complete scan clears the warning and the wait. A wait an
older Viewer saved after a cap is shortened to the fixed 30 seconds on load.
The Viewer records the generation, trigger, failure reason, sampled peak RSS
when available and next retry in `state/maintenance/file-scan.json`. All refresh
callers share the wait, including requests queued before the failure. Polls
can still read the last validated snapshot. Reader cancellation and a changed
file that withholds publication leave the failure count alone.

A cleanup pass that removed nothing and produced errors, or was ended by a crash,
waits 5 min, then 10, 20, and 30 min from then on. A pass ended by its
memory cap, its time cap or a kill signal waits ten minutes however often it
repeats. The next attempt resumes at the saved cursor or position. No scheduled
cleanup job switches itself off for longer than half an hour: on 2026-12-22 eight
failures held the worktree sweep off for a day while the disk filled. A longer
wait an older Viewer saved is shortened on load. The account-migration
inventory frees no space and keeps 1 h, 4 h, 16 h and a day; the disk cleaner,
which runs only below its free-space trigger, waits one hour. A pass that removed something or
ended cleanly resets the wait. Deferrals and a release handover leave it
unchanged: a worktree walk deferred for memory records waiting, keeps its slice report
and cursor, and continues 30 seconds later. The sweep errors carry a brand that
`instanceof` checks, because the Viewer bundles the module once per layer; on
2026-12-16 a deferral thrown by one copy was recorded by another as a failed
pass and held the worktree sweep for a day. The wait
is stored per job in `state/maintenance/<job>.json`, with the volumes as the
failed pass left them, so a restarted Viewer keeps it. The disk cleaner's wait
covers its project and mode, and switching the cleaner back on in Settings clears
it.

Each record names the machine that wrote it as a digest of `/etc/machine-id`
and the host name. A record from another machine, or one written before
records named their machine, keeps its last result for display. It imposes no
failures and no wait. When the state directory moved to a new machine on
2026-12-17, the worktree sweep's 20 failures and its day-long wait from the old
machine kept it from running there.

A volume that turns critical after the failed pass ends a cleanup wait
immediately. After 15 minutes, a new pressure episode following recovery or
a critical volume losing at least 40% of its remaining free space also ends
the wait. A stable or slowly falling disk waits.

A disk-cleaner pass that ends before the last scratch page hands its place to the
next pass of the same project and mode, so every page gets its turn across capped
passes. Evidence that stays backlogged or fails leaves the pass incomplete and
scratch still gets its turn. Zero-removal passes compare the retained rows and
a bounded fingerprint of pending evidence pages and scratch cursors. Repeated
unchanged work waits up to an hour. A moving cursor, a changed retained root
or worsening pressure keeps cleanup eligible.

Four scratch pages in a row that remove nothing pause the walk at its saved
cursor. The pass stays open and goes on there 15 minutes later, across
restarts, without repeating its owners, releases or evidence; its walking time
still counts against the one time cap. A pass open for an hour ends at its next
pause with one report, and the next pass asks every class again and takes the
cursor over. A removal starts the count again. A critical volume never pauses the
walk and ends a pause at once. Free space that came back during a pause ends the
pass with its report. The guards of a removal do not depend on any of this: at
four pages of 16 roots per quarter hour, 3,000 roots are all judged within half
a day.

## The alarm

The project seat learns that a cleanup pass does not do its work through its
own tick, as a `disk-cleaner:alarm:` signal (`src/lib/maintenance/cleanupAlarm.ts`).
There is no panel for it. One alarm per cause:

- a pass has not finished in its expected time: 2 h for the worktree sweep, the
  temp sweep and release retention, 1 h for the minute jobs. The pass record
  keeps `openedAt` from a pass's first slice to its end, through every pause,
  failure and restart;
- three attempts in a row failed;
- a job that runs hourly ended nothing for four hours;
- the disk has been under its warning line for an hour and no pass freed
  anything in that time (two hours at most). The minute pass over small
  temporary files does not count as freeing.

The text names the pass, why its last attempt ended, its next attempt, the free
space, the largest consumers and what the worktree sweep keeps by reason. A
standing cause is told once per episode: a pass keeps one episode from its
start, whatever the text says by then. Everything is derived from the pass
records and the newest volume reading, so an alarm ends when the pass finishes
or the disk recovers, and nothing has to clear it. Passes that are switched off
raise none, and for half an hour after a start interrupted passes get their
turn first.

The passes belong to the installation. The seat of the project that is
Delegatus itself is told, and where no such seat was ever held, every seat is.

## Protected paths and the migration hold

Every automatic deletion pass consults one protected-path list
(`src/lib/maintenance/protectedPaths.ts`): the disk cleaner's three classes
(releases, evidence, attempt scratch), the temp sweep, the attempt-scratch
sweep and its evidence copies, evidence retention, the worktree sweep,
release retention and the storage pass. A candidate at or under a listed path is never deleted,
and neither is a candidate that holds a listed path inside it. Each pass
records such a candidate as `skipped-protected` with the entry and its
reason, and leaves an interrupted removal's quarantine where it is or puts
it back. The shared removal helpers (`removeTreeViaTrash`, `finishTreeTrash`
and the gated release trash) refuse a protected path as a last fence.

The list is `state/maintenance/protected-paths.json` plus built-in defaults:

```json
{ "migrationHold": true,
  "paths": [{ "path": "/absolute/path", "reason": "why it stays" }] }
```

`paths` holds absolute paths or path prefixes (`~/` and `$HOME/` expand).
Each entry stays protected whatever the hold says, so evidence another
project or a migration names is added here by a seat or Legatus without a
code change. An edit applies to the next check, including within a pass.

`migrationHold` adds the interim defaults while a host migration is not
reconciled: `state/evidence`, `$HOME/handoff` and `$HOME/Projects/private`.
A missing file or a missing flag counts as on, so an install deploys with the
hold; only `"migrationHold": false` returns evidence to its age-based
retention. A test run against its own sandbox state is the one exception:
there a missing file holds nothing, and each test writes the list it needs.
A file that cannot be read or parsed holds every candidate of every pass,
with the reason naming the file.

The evidence class deleted another project's required migration evidence on
2026-12-18. An open-task reference check only covered this project's open
tasks, and the evidence sat one directory below the candidate the class
removed.

### Deletion plans

Each pass computes its candidate list without deleting anything, then writes
that list to `state/maintenance/deletion-plans/<pass>.ndjson` (fsynced)
before its first removal (`src/lib/maintenance/deletionPlan.ts`). A line names the pass,
a run id, the mode, the planned paths and the protected candidates with
the entry and reason that hold them. A removal of a path that is not at or
under a planned path is refused, and the protected list is read again at
the removal edge. A dry run writes the same line with mode `dry-run`. A pass
whose plan cannot be written deletes nothing. Each report names its run in
`plan`. A ledger above 4 MiB moves to `<pass>.ndjson.1`.

| Pass | Ledger | Its list |
| --- | --- | --- |
| Temp sweep | `temp-sweep` | every owned, detached and stray candidate of the pass, and each interrupted removal it replays |
| Attempt scratch, and the cleaner's scratch class | `attempt-temp` | the due page, the selection, or each root as the pressure inventory reaches it |
| Evidence retention, the cleaner's evidence class, attempt evidence copies | `evidence-retention` | the due evidence page or the due copies |
| Worktree sweep | `worktree-sweep` | the checkouts of each slice, before any is removed or trimmed |
| Release retention, and the cleaner's release class | `release-retention` | the releases found, and each interrupted removal it replays |
| Storage pass (backups, legacy evidence, package caches) | `storage-retention` | the expired entries, before any is moved aside |

The disk cleaner keeps its per-pass journal (`state/disk-cleaner/<pass>.ndjson`)
as before: an intent line before each removal and the outcome after it. Its
pass record counts protected skips per class in `skippedProtected`.

## Process owners

The disk cleaner reads the process inventory before each slice. When it cannot
read every process that may hold a candidate, every item that needs a complete
inventory is kept with the reason `process owners unreadable; items they may
hold are kept` and the pass goes on to the next root. Items whose removal needs
no process proof are still handled.

## Bounded working sets

- The temp sweep keeps nothing between trees. A tree's walk counts each hard
  link it meets and measures a file as freed only when every one of its links
  lies in that tree, so no other tree has to be read to know what a removal
  frees. The sweep used to read every retained checkout first to learn its
  links; on 2026-12-22 that set reached 810 MB on 290 checkouts, and 23 passes
  in a row ended at the cap before they looked at a single candidate.
- A temp pass runs in turns of two minutes and yields when its helper grows. It
  appends each decided tree to `state/maintenance/temp-progress.jsonl`, and the
  next turn, in a fresh helper if need be, goes on after them. A tree whose
  inspection ended two helpers is left for the next pass. The file belongs to
  one pass and one set of limits, is dropped after six hours, and holds only
  what was decided: every removal is proved again.
- A worktree slice reads the lanes written since the last slice, and takes the
  archived lanes' facts from `state/worktree-sweep-archive.json`, which carries
  the archive revision it was read at and is read again when that does not
  match. Reading the whole archive for each slice took 65 s and left the helper
  above its recycle mark, so every slice began cold.
  A dry run on 2026-12-22 over a copy of that installation's ledgers and 300
  synthetic checkouts of one repository ended in 246 s and six slices, each in
  a fresh helper, with a peak of 613 MiB. It would have removed the 140
  finished, clean and published ones and kept the 50 open or paused, 70
  unpublished, 20 changed, 15 in use and 5 protected ones. The pass before
  this change took 18.5 h and 35 slices for 290 checkouts.
- The repeatable record is three
  installation-sized cases. Each runs every pass in its own process, as the
  helpers do, and asserts that process's peak RSS stays below the 768 MiB cap:
  - `src/lib/tempSweep.test.ts` sweeps 300 retained checkouts hard-linked to
    one package store and 40 expired exports, eight removals a slice.
  - `src/lib/pipelines/worktreeSweep.test.ts` sweeps 120 merged lanes beside
    60 open ones and replaces the helper above 320 MiB, as production does.
  - `src/lib/maintenance/storageRetention.test.ts` covers 2,000 Bun cache
    entries and 51,000 evidence files on a clock that runs in real time.
  Each child reads its peak from its own `VmHWM`, because getrusage keeps the
  forking test runner's peak across exec. On the remote test runner they
  peaked at 116 MB, 122 MB and 115 MB, in 5 slices, 13 slices and 32 passes.
- The helper reads lanes and board tasks as retention facts. The temp sweep,
  the minute attempt-temp request, the disk cleaner's scratch and evidence
  slices and the storage pass ask only which lanes are open, where they work,
  whether a checkout was established, what a brief names and which tasks are
  open. Loading everything whole cost 285 MiB for 437 lanes and 480 MiB for
  8,935 tasks on the production install moved on 2026-12-17. The cost reached
  the cap within two seconds, so the temp sweep failed twelve times in a row.
  `laneRetentionFacts` (`src/lib/pipelines/store.ts`) has SQLite extract
  those fields from each row. `loadOpenTasksForRetention`
  (`src/lib/tasks/store.ts`) decodes only rows whose status is not `done`.
  On a copy of that state, they grew by 45 MiB and 87 MiB. Both full loads
  together grew by 765 MiB. The temp sweep reads lanes and the registry
  protection snapshot again only after their store changes, instead of
  reading the registry for every candidate.
  `src/lib/pipelines/laneRetentionFacts.test.ts` writes a production-sized
  fixture and measures both reads in their own processes. It also proves the
  facts match the full records.
- Release retention ignores a release's own `node_modules` and `.next` when
  they hold only rebuildable contents, package images included, or are links.
  Git metadata inside them still keeps the release. Package images had kept
  every release as uncommitted, so retention removed nothing in 915 passes.
- The dependency store removes a `preserved-*` directory a day after it was
  set aside, when it holds only a real `node_modules` directory or nothing.
- The daily tool-cache request runs `uv cache prune`, which removes only
  entries nothing uses, under the same checkpoint rules as the Docker request.

## Storage no other pass owns

`src/lib/maintenance/storageRetention.ts` runs on the same maintenance request
once a day, and again within the hour while a backlog remains. It owns four
classes, each with one bound:

| Class | Location | Bound |
| --- | --- | --- |
| Backup copies | top level of `state/backups`, outside the managed `sqlite` rotation and `engine-memory` | newest 2 per kind kept; older copies go after 7 days |
| Legacy evidence | `~/.local/share/delegatus-private-evidence`, `~/.local/share/delegatus-evidence`, `~/.local/state/legatus-evidence` | an entry goes once nothing under it changed for 14 days |
| Bun cache | `BUN_INSTALL_CACHE_DIR`, else `~/.bun/install/cache` | an entry goes after 14 days with no install reading or writing it |
| npm cache | `_cacache` under the npm cache directory | cleared once it holds more than 2 GiB |

A backup's kind is its name up to the first part that carries a digit, so
`agent-registry-before-<sha>-<time>.sqlite` copies form one kind.

Open work holds an entry (`src/lib/maintenance/storageReferences.ts`). An open
board task holds it when a path the task writes lies at or under the entry,
whether written absolute, as `~/…`, `$HOME/…` or `${HOME}/…`, or through a
link. It also holds it when the task names the entry's own name of eight or
more characters as a whole word. A lane that is not both closed and settled
holds an entry named after its id, an entry at, under or around its worktree,
and an entry its task, specification, input context or stage briefs name the
same way. A board or lane read that fails holds everything.

The pass moves at most 64 expired entries aside, takes one process inventory
after the move, restores every entry a process still uses, and removes the
rest. The inventory must read every process of this user, except the user
manager, its key agents, and a login session's own SSH server. That server is
recognised by its lineage: `sshd: <user>` (or `sshd-session: <user>@<tty>`)
in this user's session scope, whose parent is the root-owned
`sshd: <user> [priv]` that leads the same session. Any other unreadable process
restores every moved entry. Such a pass records the state `deferred`, counts an
error, adds the restored entries to the temporary-data pass's deferrals and
comes back within the hour.

Removal yields between entries and checks the pass deadline before each entry
and inside its tree. An entry the pass did not reach goes back under its own
name. A tree the deadline cut keeps its remainder under the trash prefix, and
the next pass removes it after a fresh inventory. Either way the pass is
`partial` and continues within the hour. Each walk is bounded by entries and
time and keeps only a directory stack. Measuring a Bun cache entry puts back
its access time, so a dry run does not refresh it. Every pass writes what it
freed, or would free in dry-run mode, to `state/storage-retention.json`.

An archived pipeline owns its checkout under the same settlement rule as a live
one. A compact archive row records whether its close, teardown and delivery had
settled, and an unsettled one keeps requiring a verified backup.

### Account worker recovery

- The scanner publishes a line-delimited inventory catalog from its completed
  scan. One open descriptor gives the inventory worker the same order across
  pages, even when the scanner publishes again. The first path for a native
  session travels with each page. The worker writes up to 32 observations per
  transaction. It reads current archive mappings for delivered timestamps and
  walks alias and lineage links without keeping the visited rows. Eviction
  from the 4,096-path acknowledgement cache or a restart rechecks durable
  turn and ownership facts.
- The catalog worker handles file and task reconciliation, handoff ownership,
  compatibility routing and the periodic migration cycle. Its first step
  scans catalog pages for provider forks. A fork repair finds its source by
  native identity and rewrites a provisional owner's references in bounded
  batches within one atomic commit. The resulting fork marker lets a later
  process finish board placement. Path-pending correlation requires a
  complete candidate set within its admission bound. Conflicting ownership
  evidence leaves the affected path eligible for a later pass.
- The reaper worker handles login transitions, headless cleanup, report
  publication and registry hygiene. Cleanup reobserves current processes and
  the reaper writes authorship evidence and reports durably. It publishes the
  report early, reads authorship evidence by catalog page and selects pending
  hygiene from registry keys. A stopped migration's durable sweep marker and
  the outstanding launch and delivery rows supply restart work.
- The quota worker runs on its own timer and stores observations and probe
  outcomes in the existing ledgers. The serving Viewer owns request-driven
  delivery and structured-host retirement.

Deployments explicitly configured to use a legacy JSON registry use the catalog
worker for the compatibility pass, including inventory and cleanup.

## The idle disk probe

The pressure reading reads the pipeline registry's change journal and only the
changed rows (the whole collection once, for a new database or a pruned
journal). It keeps which volume each checkout lies on and probes one checkout per
volume; a new checkout is probed once. The placement is rebuilt when the mount
table changes and every 15 minutes.

## Controls

Settings → General holds the automatic disk cleaner's switch
(`operator-settings.json`, `diskCleaner`). It applies to the running Viewer,
including a pass in progress. A missing setting uses the legacy enabled
default. An unreadable file or an invalid switch refuses automatic removal.
The service environment can lower the mode with `LLV_CLEANER=off` or
`dry-run`. Without `LLV_CLEANER`, the temp sweep's
`LLV_TEMP_SWEEP` set to off or to a preview value. The row and the System panel
show the effective mode and name the variable that forces it. The
attempt-scratch, worktree and temp sweeps keep their own settings.

The System panel lists the disk-cleanup worker, the file scanner, the
account-migration inventory and release retention: whether each runs, its CPU
and memory, what it is doing, and each job's last result and next retry.

## Earlier measurements

Main at `a7d643a59` against this change at `f66917a28` (later commits change
documentation only), 2026-12-01, one Linux machine at load 9–15.

**Passes.** Each revision's production sweep helper, driven through its own
parent class, over one synthetic fixture built afresh for every run: 64 released
attempt roots of 120 files, 8 open lanes whose checkouts hold 2,500 directories
and 400 links each, 32 finished worktrees. Cleanup modes are dry-run, memory
reads healthy, the process inventory is the real `/proc` scan narrowed to the
fixture's processes, and the container engine is an empty stub. Two runs each,
alternating; both values are shown.

| Pass | Main | This change |
| --- | --- | --- |
| Attempt-scratch tick, CPU s (two ticks per run) | 62.1, 58.4; 61.6, 57.7 | 32.2, 32.0; 32.4, 33.2 |
| Roots a tick finished | 0 of 7, all deferred | 9–11 of 9–11 |
| Disk-cleaner pass, CPU s / wall s | 125.2 / 136; 128.3 / 141 | 111.8 / 187; 105.3 / 173 |
| Worktree pass, cold; warm, CPU s | 4.8, 4.7; 3.1, 2.7 | 2.3, 1.9; 1.6, 1.5 |
| Worktree discovery per slice, ms | 139–189 | 82–168 |
| Temporary-evidence pass, CPU s | 3.0, 2.6 | 0.16, 0.13 |
| First disk reading, CPU s | 1.49, 1.40 | 0.74, 0.74 |
| Sweep helpers alive at once | 3 | 1 |
| Peak resident, one helper, MiB | 385, 384 | 367, 348 |
| Peak resident, all helpers together, MiB | 660, 651 | 372, 349 |
| Held by idle helpers after the run, MiB | 412, 318 | 242, 234 |
| All passes above, CPU s | 344, 349 | 274, 270 |

Consumer sizes run inside main's disk-pressure helper, which used 119.6 and
119.9 CPU s in those runs (included in main's total). Here they are a request of
their own, bounded to 30 s and 250,000 entries: 17.9 and 15.1 CPU s, 12–19 s of
wall time, outside the total above. Consumer accounting also reads the host's
temp folders. The cleaner's wall time is longer here while its CPU is lower: the
helper runs at nice 10 on a loaded machine.

With one process owner the cleaner cannot read (injected into both revisions),
a cleaner pass cost main 72.7 CPU s and 126 s, with 64 errors, walking 16
evidence slices and 5 scratch pages. Here it cost 2.2 CPU s and 3.7 s, with one
error, and stopped after the owners slice.

**Idle disk probe**, over a read-only snapshot of one installation's state
databases (53 active and 2,156 archived pipelines), real `statfs`, three runs
each:

| Per poll | Main | This change |
| --- | --- | --- |
| Paths probed | 451 | 17 |
| CPU ms, idle (median of 12 polls, per run) | 21.6, 19.8, 20.2 | 15.7, 15.4, 17.7 |
| CPU ms, after a registry write | 33.6, 36.9, 39.5 | 20.8, 18.9, 22.0 |
| CPU ms, first poll | 524, 667, 775 | 191, 160, 205 |

**Where the time goes** (one profiled run each; seconds of sampled JavaScript
thread stacks, which omit asynchronous file work on the thread pool). Main's
attempt-scratch and cleaner helper: process-table reads 238, checkout reference
walk 104, registry and state 8. Main's pressure helper: size accounting 14. This
change's single helper: process-table reads 336, reference walk 54, registry and
state 10, other 13. Retained reference proofs stay within 16 MiB, and the helper
was replaced after a reply at or above 320 MiB RSS.

**When passes recur.** On main only a cooldown or an interval spaces them: the
cleaner runs 15 min after it finishes whatever the result, attempt scratch 60 s
after, worktrees and temp folders hourly. A replay of 24 virtual hours through
each revision's own gates and timers, with every pass removing nothing and
reporting errors; pass durations are inputs (cleaner 10 min, worktrees 20,
temp 5, attempt scratch 29, temporary evidence 1):

| Job | Main: passes (hours walking) | This change: starts, h:mm (hours walking) |
| --- | --- | --- |
| Disk cleaner | 58, every 25 min (9.7) | 0:00, 1:01, 5:02, 21:03 (0.1) |
| Attempt scratch | 47 (22.7) | 0:01, 1:30, 5:59, 22:28 (1.9) |
| Worktrees | 18 (6.0) | 0:10, 1:30, 5:50, 22:10 (1.3) |
| Temp folders | 23 (1.9) | 0:05, 1:10, 5:15, 21:20 (0.3) |
| Temporary evidence | 47 (0.8) | 0:30, 1:59, 6:28, 22:57 (0.1) |

With the disk steadily filling, the cleaner here ran 7 times: the worsening
disk ended its waits at 6:01, 7:01, 7:31 and 7:47. Main's cadence was the same
as with a stable disk.

**Limits.** The fixture is far smaller than a long-lived installation, and it
did not reproduce the resident sizes of 1–2 GiB reported on one: main's helpers
peaked at 385 MiB here. The caps above are what bound a larger tree, and they
were tested by induced allocations. The replay feeds disk readings to the cleaner
only. The profiled runs inflate resident memory, so memory figures come from
unprofiled runs. The measuring machine does not delegate the io controller, so
IO priority there is ionice's.
