# Checkpoints for completed test files

A touched-test selection can exceed its aggregate execution budget after many
individual files have passed. Retrying the same selection previously repeated
those files before reaching the unfinished work.

The local comparator now retains complete green head files in the existing
bounded gate receipt store. A retry reads those receipts and executes the
remaining files. The interrupted invocation still fails. Its result never
becomes a passing receipt for the whole selection.

## Input and completion boundaries

- Reuse requires the same clean worktree, commit, tree, branch, comparison base,
  full working inputs (including ignored files), installed dependency bytes,
  gate and runtime bytes, Git configuration, execution environment, selection
  and individual file limit. A longer phase or publication deadline keeps
  that file's receipt valid. The existing gate input snapshot supplies the
  source and tool fingerprints. The head key also binds the physical checkout
  directory.
- Whole-step receipts bind explicit `LLV_GATE_CHECK_ENV` values, including
  names that match a transport prefix. The local hook supplies fresh isolation
  directories, so caller values for those directories do not key its receipts.
- The comparator also binds its unfiltered caller environment: it retains
  custom variables that the publication wrapper normally strips. Identity,
  privacy and proxy/certificate values consumed by direct calls are bound too.
  Whole-step and head-file receipts bind the `BASH_ENV` startup file by its
  path, resolved file identity and content digest. The `bash` wrappers in
  `gate-slot.sh` read it before launching the comparator; its bytes stand for
  startup effects outside the environment, such as umask, resource limits, and
  working directory. A named `BASH_ENV` file that cannot be read keeps
  reusable receipts cold. A change during the run invalidates checkpoint
  sealing or refuses reuse after a prior hit.
  For head checkpoints only, an active sandbox journal entry binds the local
  gate allocation to its device and inode. Both environment fingerprints omit
  paths generated from that allocation, including declared inputs such as
  `XDG_STATE_HOME` and `XDG_RUNTIME_DIR`. Every file receives its own directories.
  The selected temporary parent and external inputs keep their identities.
  The Linux worker entry issues fresh process and supervisor IDs for each
  file, so the parent invocation's IDs do not key these checkpoints.
- Dirty trees, index flags and unreadable input identities receive fresh runs.
- A file must have at least one passing assertion, no failed assertion or
  diagnostic, a complete report and successful owned cleanup.
- Reusable files use Linux service cgroup cleanup. The portable fallback is
  best effort; its samples never become head checkpoints. Other platforms
  retain their existing fresh-file execution and whole-step receipt rules.
  Before reading or sealing receipts, the comparator probes the same user
  service route as a file worker from a fresh runtime directory. A local Unix
  socket, its D-Bus instance and its systemd manager's unique connection must
  be identifiable. The route and launcher/probe executable bytes are part of
  the key. An unknown manager leaves the head files cold.
- Incomplete, timed-out and failed files run again. Baseline evidence retains
  its own confirmation rules. Diagnostic and flaky confirmation rounds remain
  fresh and never create head checkpoints.
- The comparator seals each green receipt after its file runner has confirmed
  owned cleanup, the file sandbox has been removed and the input snapshot
  still matches. It writes eligible receipts before reporting file completion,
  so a hook deadline can stop the comparator while leaving earlier receipts
  available. Input drift prevents further sealing. Reused checkpoints also
  require a final input check.

The comparator snapshots inputs before selecting reusable results and again
before writing each new green receipt. Single-file selections keep whole-step
reuse and skip these snapshots.
The head-file cache limits the namespace to 8192 entries and 256 MiB, limits
each record to 1 MiB, and treats malformed or unavailable records as misses.
Head-file receipts expire after 24 hours. No additional service or timer runs.

Head and baseline phases get 15 execution minutes for selections of up to
30 files and one extra minute for every additional four files, rounded up.
The comparison shares a 40-minute ceiling across phases, including baseline
setup and confirmations. Each file retains its five-minute limit.
A phase cutoff leaves its unfinished file without a comparison verdict.
The publisher gives retries of the same accepted head one fixed 45-minute
push budget after a recorded deadline, including one minute for the pack, in
every repository. A first attempt that changes more than 30 source and test
files gets that phase allowance plus the pack, within the same 45 minutes
(`src/lib/pipelines/gateBudget.ts`). CPU admission is credited separately.
A persistent assertion failure still blocks publication after unrelated green
files are reused.

## Test machine jobs

A step routed through dg-run (`docs/design/remote-gate-runner.md` §8.15) runs
in a job that starts from an empty checkout, cache and home, on a machine with
no user service manager. Nothing above survives from one job to the next, so
before this carry every publication retry of a large selection ran its files
from the start and stopped at the same deadline again. On 2026-12-18 one lane
ran its selection five times under the 45-minute budget, 2150 to 2470 s each,
and the same first files ran every time.

`scripts/dg-run-step.ts --carry-green`, which the gate passes for the
comparator steps, closes that gap:

- In the job the comparator prints one `touched-tests: carry green head file`
  record for each complete green head file whose owned runner confirmed its
  cleanup receipt. The record's key
  binds the rebuilt base and head commits (which the job derives from the two
  trees alone), the selection, the file limit, the runner cap and the Bun
  runtime.
- The wrapper takes those lines out of the output, keeps each record in the
  checkout's gate cache (`remote-head-files`, one entry per file, a day at
  most) under the captured tree, the base, the dg-run project and the command,
  and prints `touched-tests: kept green head file` for each record it did not
  hold yet.
- The next job of the same four receives the records in its transfer
  directory, which the job removes before it checks the tree. The comparator
  reuses a record only when its key matches and it is still a complete green
  head file; anything else runs again. Neither variable reaches a test.

The publisher counts the kept lines of a deadline refusal (`keptHeadFiles`).
A deadline retry that kept new files is recorded with that progress and is
not counted toward the three automatic retries, for at most eight such
retries of one head (`PROGRESS_RETRY_LIMIT` in
`src/lib/pipelines/publicationHistory.ts`). Each must keep at least one more
file, so a finite selection converges or parks.

## Verification

`scripts/local-gate.checkpoints.retry.test.ts` stops a slow selection at its
phase budget, then runs the next job in a fresh clone that has only the
carried records: it runs only the files the first job never finished, and a
record for another head is not reused. `scripts/local-gate.runner.test.ts`
sends the records through the wrapper and a stub dg-run that runs the real
remote script, and checks that a new tree starts empty.

`scripts/local-gate.checkpoints.test.ts` uses separate comparator processes and
synthetic repositories. It demonstrates retained green files beside an
incomplete file, source/environment/ignored-input invalidation, malformed
receipts, and three budget limits after eight of twelve files. The phase and
comparison deadlines can expire, or the remaining time can be too short for
a full file and its cleanup. The next invocation runs only the remaining four
files. The parent clock controls the simulated deadline, and the workers keep
their real clocks and execution bounds. A hung file reaches its individual
limit on both the initial run and the retry that reuses a green peer.
`scripts/local-gate.checkpoints.hook.test.ts` expires the native pre-push hook
after one file completes while another is still running. It checks that the services and directories
were removed, the retry runs only the interrupted file, and a manager change
before file completion prevents sealing. It also checks receipt bytes, fresh
declared directories, input and runner replacement, and manager identity loss
or drift after reuse. In `scripts/local-gate.checkpoints.stepPasses.test.ts`,
the `check-step "touched tests"` regression covers warm and cold retries after
changing only the external `BASH_ENV` bytes. The native hook also declines
stale whole-step receipts after changes to a declared variable or the startup
file. Warm retries report the same assertion
failure as cold runs and reuse the pass when only private allocations change.

This repairs the Delegatus repository's publication integration. The generic
cross-project execution contract remains tracked in #3622.

The comparator's existing 67 cases are split into core, retry, rendezvous and
baseline files around one shared fixture. Their test statements are unchanged.
The gate selects every group when comparator or shared fixture inputs change;
comparator and cache changes also select the checkpoint controls. This keeps individual files
below the existing five-minute budget without changing that budget.
