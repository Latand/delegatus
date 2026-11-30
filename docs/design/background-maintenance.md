# Background maintenance on the operator's machine

Disk cleanup, the file scanner, the account-migration inventory and release
retention run beside the Viewer and the operator's own work. These rules bound
what they may cost. The code is in `src/lib/maintenance/` and
`src/lib/pipelines/worktreeSweepWorker.ts`.

## One sweep worker

Every filesystem walk and volume reading of a Viewer goes to one leased helper
(`worktreeSweep.worker`), one request at a time: attempt scratch, the disk
cleaner, worktrees, temp folders, temporary evidence, disk-pressure and memory
readings. Queued readings go ahead of queued walks. A queued walk starts its
time window when its turn comes, so a short tick behind a long walk runs after
it. A disk reading asked for while a walk runs answers from the last one,
stamped with its own time; a memory reading older than a minute answers
nothing.

The helper holds `state/sweep-worker.lock` for its whole life, so a second
Viewer generation or an operator script cannot run a second walker. A claimant
that finds it taken leaves `state/sweep-worker.wanted`; the holder reads it
after each reply and exits, and the claimant's next request is admitted.

The parent sends each request's wall-clock deadline. Under Bun,
`process.hrtime` starts at zero in every process, so a monotonic reading never
crosses between processes.

## Priority

Linux launches run under `ionice -t -c 2 -n 7 nice -n 10`, which every process
may apply to itself and which child processes inherit. Where the systemd user
manager can start scopes (a checkout install), they also run in
`delegatus-maintenance.slice` with `CPUWeight=10` and `IOWeight=10`, outside
the Viewer's cgroup. The first launches of a Viewer, before the manager has
answered, and container installs use nice and ionice alone. macOS applies
nice; Windows lowers the started process's priority class.

## Memory and time caps

| Process | Memory | Time |
| --- | --- | --- |
| Sweep worker | replaced after a reply above 320 MiB; walks yield at 640 MiB; ended above 768 MiB | per request: 10 s readings, 60 s attempt, cleaner and evidence slices, 45 min worktree slice or temp sweep; cleaner pass: 20 min of walking across its resumptions, queue waits excluded |
| File scanner | ended above 3 GiB | 5 min per scan |
| Account-migration inventory | ended above 1.5 GiB, restarted after 15 min | a poll past 30 min restarts it |
| Release retention | ended above 768 MiB | 2 min per pass |

The memory of a process includes its children (Git, the allocation worker).
Reference proofs have no size limit of their own: a checkout of any size is
proved within these marks, and only the reuse of a proof between ticks is
bounded (16 MiB of kept reads).

Walks are deferred while the machine is short of memory: less than the smaller
of a quarter of RAM and 8 GiB available, or memory PSI at `some avg10 >= 10` or
`full avg10 >= 5`.

## Back-off

A pass that removed nothing and produced errors, or was ended by a crash, a
memory cap, a time cap or unreadable process owners, waits 1 h, then 4 h, 16 h,
and once a day from then on. A pass that removed something or ended cleanly
resets the wait. Deferrals and a release handover leave it unchanged. The wait
is stored per job in `state/maintenance/<job>.json`, so a restarted Viewer
keeps it. The disk cleaner's wait covers its project and mode; a volume that
turned critical since the failed pass ends it once, and switching the cleaner
back on in Settings clears it.

## Process owners

The disk cleaner reads the process inventory before each slice. When it cannot
read every process that may hold a candidate, the pass stops there: no further
candidate is walked, and the back-off applies.

## Controls

Settings → General holds the automatic disk cleaner's switch
(`operator-settings.json`, `diskCleaner`). It applies to the running Viewer,
including a pass in progress. `LLV_CLEANER=off` in the service environment
overrides it, and `LLV_CLEANER=dry-run` forces a preview. The attempt-scratch,
worktree and temp sweeps keep their own settings.

The System panel lists the disk-cleanup worker, the file scanner, the
account-migration inventory and release retention: whether each runs, its CPU
and memory, what it is doing, and each job's last result and next retry.
