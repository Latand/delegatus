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

One helper process exists per install, held by two kernel locks that die with
their holders:

- the Viewer takes `state/sweep-worker.owner.lock` before it starts a helper and
  keeps it until that helper has closed, so a second Viewer generation or an
  operator script starts no second process;
- the helper takes `state/sweep-worker.lock` for its whole life, so an orphan
  whose Viewer died finishes before another helper walks.

A claimant that finds a lock taken leaves `state/sweep-worker.wanted`; the
holder's helper reads it after each reply and exits, and the claimant's next
request is admitted. Until then the claimant's walks are deferred and its
readings answer from the last one.

Release retention runs in its own helper. It takes the same walk lease as every
cleanup walk (`state/cleanup-walk.lock`) and the same memory admission, so it
never walks beside a sweep. A deferred pass writes no report, holds the
rollback pointer it was asked to protect and runs on a later tick; inside a
disk-cleaner pass it resumes at the release phase.

A long walk re-reads the volumes while it runs and sends each reading to the
Viewer, at most one every 30 s, so the disk-pressure watch and the cleaner see
a volume fill during a walk. A memory reading older than a minute answers
nothing.

The parent sends each request's wall-clock deadline. Under Bun,
`process.hrtime` starts at zero in every process, so a monotonic reading never
crosses between processes.

## Priority and placement

Every Linux launch begins with a short shell step that asks the user's systemd
manager to move its own process into a transient scope of
`delegatus_maintenance.slice` (`CPUWeight=10`, `IOWeight=10`), then runs the
command under `ionice -t -c 2 -n 7 nice -n 10`. The step runs in the process it
moves, so the first launch of a Viewer is placed like every later one and each
child is born in the scope. The scope has `MemoryMax` at the process's cap plus
128 MiB and no swap. In a container install the call enters the host the way the
agent shims do, and the helper leaves the Viewer container's cgroup, whatever
weight that cgroup has. Where no user manager answers, and in a container
without the host shims, the process keeps nice and ionice, shares its starter's
cgroup, and only the parent's memory sampling bounds it. `IOWeight` takes effect
where the host delegates the io controller to the user manager; elsewhere the IO
priority is ionice's. macOS applies nice; Windows lowers the started process's
priority class. `DELEGATUS_AGENT_CPU=off` turns the placement off.

## Memory and time caps

| Process | Memory | Time |
| --- | --- | --- |
| Sweep worker | replaced after a reply above 320 MiB; walks yield at 640 MiB; ended above 768 MiB | per request: 10 s readings, 60 s attempt, cleaner and evidence slices, 45 min worktree slice or temp sweep; cleaner pass: 20 min of walking across its resumptions, queue waits excluded |
| File scanner | ended above 3 GiB | 5 min per scan |
| Account-migration inventory | ended above 1.5 GiB, restarted after 15 min | a poll past 30 min restarts it |
| Release retention | ended above 768 MiB | 2 min per pass |

The memory of a process includes its children (Git, the allocation worker). The
parent samples the tree once a second and ends it above the cap. The scope's
`MemoryMax` bounds what a sample misses: a burst between two samples, a
descendant, or a large synchronous read. A helper the kernel ends is recorded as
a memory cap. Reference proofs have no size limit of their own: a checkout of any
size is proved within these marks, and only the reuse of a proof between ticks is
bounded (16 MiB of kept reads).

Walks are deferred while the machine is short of memory: less than the smaller
of a quarter of RAM and 8 GiB available, or memory PSI at `some avg10 >= 10` or
`full avg10 >= 5`. A walk already running yields at its next safe boundary. The
temp sweep keeps no cursor, so it yields to the machine's pressure alone; what it
removed before the pause stays recorded, and it runs again within a minute.

## Back-off

A pass that removed nothing and produced errors, or was ended by a crash, a
memory cap, a time cap or unreadable process owners, waits 1 h, then 4 h, 16 h,
and once a day from then on. A pass that removed something or ended cleanly
resets the wait. Deferrals and a release handover leave it unchanged. The wait
is stored per job in `state/maintenance/<job>.json`, with the volumes as the
failed pass left them, so a restarted Viewer keeps it. The disk cleaner's wait
covers its project and mode, and switching the cleaner back on in Settings clears
it.

A disk that got worse ends a wait early, for every job: a volume that turned
critical since the failed pass, at once; and, 15 minutes or more after that pass,
a new pressure episode (the disk recovered in between) or a critical volume with
no more than half the free space the pass left. A stable or slowly falling disk
waits.

A disk-cleaner pass that ends before the last scratch page hands its place to the
next pass of the same project and mode, so every page gets its turn across capped
passes. Evidence that stays backlogged or fails leaves the pass incomplete and
scratch still gets its turn.

## Process owners

The disk cleaner reads the process inventory before each slice. When it cannot
read every process that may hold a candidate, the pass stops there: no further
candidate is walked, and the back-off applies.

An archived pipeline owns its checkout under the same settlement rule as a live
one. A compact archive row records whether its close, teardown and delivery had
settled, and an unsettled one keeps requiring a verified backup.

## The idle disk probe

The pressure reading reads the pipeline registry's change journal and only the
changed rows (the whole collection once, for a new database or a pruned
journal). It keeps which volume each checkout lies on and probes one checkout per
volume; a new checkout is probed once. The placement is rebuilt when the mount
table changes and every 15 minutes.

## Controls

Settings → General holds the automatic disk cleaner's switch
(`operator-settings.json`, `diskCleaner`). It applies to the running Viewer,
including a pass in progress. The service environment can only lower it:
`LLV_CLEANER=off` or `dry-run`, and without `LLV_CLEANER`, the temp sweep's
`LLV_TEMP_SWEEP` set to off or to a preview value. The row and the System panel
show the effective mode and name the variable that forces it. The
attempt-scratch, worktree and temp sweeps keep their own settings.

The System panel lists the disk-cleanup worker, the file scanner, the
account-migration inventory and release retention: whether each runs, its CPU
and memory, what it is doing, and each job's last result and next retry.
