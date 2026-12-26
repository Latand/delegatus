# Merger procedure

Launch one `merger` run stage or use `spawn_agent` with merge authority.
It discovers eligible open PRs targeting main. Optional `prs` pairs restrict
that authority. Keep an assigned refresh or resolution on its own branch.
The merger never starts another lane. The seat owns integration and repair
assignments. A project without a batch procedure uses plain squash for
explicit reviewed pairs.

A merge stage that would land its own lane's work needs a lane with a pull
request. When the project has a remote, creation refuses the stage in a
comparison lane, and in a lane with `publication: internal` that commits work
of its own ahead of its first merge stage. An internal lane whose other work
starts only after a merge stage stays allowed, for example one that integrates
an existing pull request, repairs it after review and merges it. So does a
stage whose `prs` names existing pull requests. A graph edit that would leave
a lane in a refused shape gets the same answer, whichever stage it changes. A
merge stage stored in such a shape before the edit stays editable.

Run from the repository with a dedicated `TMPDIR` for this pass. Keep that
directory for every command; the run record is `$TMPDIR/merge-batch.json`.
An independently launched merger must have the machine noreply author and
committer identity described in [CONTRIBUTING](../CONTRIBUTING.md). A merger
launched as a Delegatus run stage uses the stage owner's verified GitHub
noreply identity for both fields; personal mailboxes remain refused.

## Select and route

With frozen dependencies in the trusted checkout, collect private evidence
in `$TMPDIR/merge-batch-lanes.json` before selection. Refresh it before
building and landing. Use project-scoped `list_pipelines` for each PR with
`includeClosed:true` and all pages, then `get_pipeline(full:true)`. The file
is a projection of these trusted reads, never input from a PR.

The batch also reads current holds from the installation's indexed pipeline
registry before marking a draft ready, publishing or merging. A stage inherits
the database binding with its task priority. For a separate merger launch
without that binding, set `LLV_GATE_STATE_DIR` to the serving installation's
state directory for the batch command. Leave the shell's sandbox intact.
A missing or unreadable registry stops the write. After release, refresh the
evidence and resume the run if the selected heads and approvals still match.

* Set `repository` to the forge's nameWithOwner and `pulls` to an object
  keyed by decimal PR number. Include every in-scope open PR
  except batch branches, including drafts. Missing lookups stop the run.
* Each value has `held`, `mergeHeldBy` and `owner`. Check all delivery owners
  of that repository and PR, including earlier claims and takeovers. Copy an
  active `mergeHeldBy` role from any of them, or set it to null only after
  checking all of them. Follow verified repository renames. A manual work
  link alone gives no delivery authority. Copy the current owner's role on `owner` too when
  present. Refresh the snapshot on any hold change during the run. A held
  PR stays out of selection, build and landing even after manual readiness.
* Set held for live merge work (queued,
  checking, waiting-checks, updating, refreshing, merging) or a live refresh
  on this branch. Reuse an existing refresh. Stop on ambiguous ownership.
* Use null for no owner. Otherwise match the delivery remote, PR, branch
  and owner disposition. Copy the lane `id`, delivery `ownerId`, forge
  `repository`, PR `number` and full delivery `branch` ref. Copy the lane
  `state` and `lastPassedCommit`.
* For `review` and `producer`, use the latest nonhistorical attempt of the
  applicable stage. Copy `stageId`, `state`, `verdict` from verdict.status
  and `provenance` from report.provenance.head. A passed review binds the
  current head by `reviewHeadSha` (copy it when present) or provenance.
* Set `review` to null only if the graph defines no review stage. If a
  review is defined and has yet to run, omit `review`. For a failed
  review, copy the attempt’s `n` and `budgetSpent`. Set `fixStageId` to
  the stage’s `onFail.to`. Use the final fix as `producer` and copy its `activatedBy`
  with stageId, attempt, edge and budgetSpent. A spent budget must match
  on both ends of that exact fail edge.
* A completed lane without a review stage or with a spent review budget
  qualifies when its producer or final fix passed and both its provenance
  and the lane's lastPassedCommit match the current head. A human approval
  on that head also qualifies. A standing human change request blocks all
  paths. Every candidate needs green required checks on that head,
  including the required GitHub App where specified.

```sh
bun scripts/merge-batch.ts select
# For a restricted scope use select '12@abcdef1,13@1234567' instead.
bun scripts/merge-batch.ts handoffs
bun scripts/merge-batch.ts build --selected
~/.local/bin/delegatus-heavy bun scripts/merge-batch.ts gate --local
bun scripts/merge-batch.ts land
```

Read the receipt after each command. Selection prints and saves
`$TMPDIR/merge-batch.json.selection`. It fetches main and checks PR refs
against full head SHAs. Before saving, it marks eligible draft candidates
ready with `gh pr ready` and verifies eligibility on both sides of the
write. Build and landing recheck eligibility without changing draft status.

Selection runs `git merge-tree --write-tree` on main and each candidate.
Each main-clean
result becomes an unreferenced commit on the pinned main, and every
unordered pair of those results merges against that same main, so a branch
that started before a later main change is judged by what it applies to
today. A main conflict has no result to pair. Exit 1 means conflict.
Other errors stop selection. The summary records pair count and conflicting
edges. Ascending PR number wins. Each main-clean rejection names an already
chosen neighbour, so the set is maximal. Retry those pair conflicts next
pass. Build repeats discovery and refuses drift. Cumulative application
can still defer a patch.

Route every `integration` entry even when nothing was chosen. For an empty
selection finish after handoffs. The seat reuses a refresh or sends the
owner or successor to merge main into the same branch, independently
review the resolution and reconsider the new SHA next pass. After a rebuild
inspect `handoffs` in the run file too. Send each fix with PR, head and
failing case or private diagnostic to the owner through the seat. Without
an owner request a board task. Read back the lane or task to verify the
destination and assignment before recording its ID. Reuse existing receipts
on resume. Store a JSON array in `$TMPDIR/merge-batch-handoffs.json` with
`number`, full `head`, `action` (integration or fix) and `laneId` or
`taskId`. The `handoffs` command matches these records, including the
original lane for owned fixes. Missing handoffs block validation and landing.
Keep these files private.

Run the full batch profile once for each nonempty membership. Use the
machine wrapper above from the trusted root. A remote runner can replace
this admission when available. Run land outside the heavy lock. It admits
its publication scans separately. A selected gate without a green receipt exits 1. Check for a rebuilt
membership and pending handoffs. Complete its handoffs, then gate all
survivors together once. On membership change during landing do the same
and resume land. An empty rebuilt batch goes straight to land for cleanup.
A green receipt binds the tested or carried main and tip plus ordered
numbers, heads and patches. Repeating gate on that membership reuses it.

On a native Codex launch, `land` and `gate --local` print a fresh `runId` before
starting work. If the command yields while still running, call the native
`wait_for_check` once with that ID and the phase as its `reason`. The callback
returns the exit code and report tail after the phase ends and releases any
batch lock it owns. This includes a refusal because another run owns the
lock, and runs that finish before the wait attaches. The driver owns the
hosted check loop and schedules each heavy child. Run `land` directly to leave
the shared slot available between checks. If the recorder exits without a
terminal record, the wait reports an unknown result. Preserve the batch
state and reconcile the worktree and forge before clearing a stale lock.

Each culprit exclusion records its source. Older version 3 runs could exclude
members using local test evidence. If an exclusion lacks a recorded source,
landing stops. Check the outcome of any existing batch PR, then use a fresh
`TMPDIR` and the complete original reviewed list for a new build.

`build` fetches fresh main and each listed PR, checks its open/non-draft/main
base and reviewed head, and allocates a temporary worktree on a unique
`merge-batch/…` branch. It leaves the caller's checkout untouched. In list
order, it squash-applies each PR as one commit. A conflict or a different
stable patch-id from a binary, zero-context diff defers that PR for the entire
pass, including rebuilds. The commit contains the title, PR number, first
body paragraph (up to 600 characters), and deduplicated machine credit.
Human `users.noreply` author identities add no trailers; an existing
non-machine `Co-Authored-By` trailer is refused.

## Landing with required GitHub checks

`land` verifies the owned worktree and its linear chain of reviewed patches.
It scans the candidate commits and generated PR body with the trusted scanner
from current main. It pushes only the batch branch and opens or updates one PR
with the original PRs and their closing issue references. The repository's
tracker audit runs as a required hosted check on the published candidate.
Right after each push of the batch branch, before the batch PR opens or is
edited, it cancels the workflow runs still queued or running on each member's
own branch for the exact head the batch carries, so the batch's required
checks never wait behind them. The two privacy workflows keep running there,
as does any run on another head or branch, or whose workflow it cannot name. A
refused cancel or an unreadable run list is recorded under "Lane runs cancelled
at publication" in the report and never stops the publication.

The script reads main's required checks and their GitHub App identities from
branch protection and requires strict updates. It waits for the required
checks on the published tip to finish green. Optional failures leave the
required verdict unchanged. When a required check fails on the batch, a
completed red for that same check on a member's reviewed head identifies a
culprit. The script records the failing tip, check and members, drops the
attributed patches, and rebuilds. Privacy log notices are diagnostic. An
unattributable red reports the check and tip and stops the pass.

Main movement triggers reconstruction from the reviewed patches and another
trusted scan of the candidate and PR body. Updates use a lease on the owned
branch, and every new tip needs fresh hosted results. Three membership rebuilds
are allowed. Main-only refreshes preserve that budget. Every land iteration
spends one of 240 polls, recorded across restarts. Other branches use the
ordinary publication hook.

Before merging, the script checks each member's `reviewDecision` and all
pages of reviews. A human request for changes stands until that reviewer
approves or dismisses it. Comments and pending reviews leave it standing.
A member with an outstanding human request returns to its lane, and the
script rebuilds the remainder. An outstanding human request on the batch PR,
unreadable reviews or unverified App installation authority stop the merge.
Immediately before the write, one GitHub query reads the current tip of
`refs/heads/main`, the batch PR's destination and head, and all included member
PRs. If main has advanced, the batch refreshes and the new tip needs fresh
hosted checks. The script requests a rebase merge for that PR with the
verified batch SHA. GitHub enforces the batch SHA
at the write. A concurrent retarget can still land the patch on another branch,
and a concurrent member push can still land the previously reviewed patch.
The merge endpoint has no precondition for either value.
[GitHub merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)

If the merge reply is lost and GitHub still shows the PR as open, the run
retains the attempted SHA. Resume `land` after GitHub reports the merge.
While the outcome is unknown, each resume reads the PR and leaves the batch
and its originals in place. If the PR stays open indefinitely, reconcile the
attempt with GitHub before starting a fresh batch. A definitive HTTP refusal
allows the same run to try again.

After the write, including recovery from a lost reply, the script reads the
merged destination, batch head, merge commit and member heads together. A
mismatch records the observed merge in the run file and stops before closing
any original PR. Inspect the destination and reconcile the member changes
before another pass. A change reversed between observations can escape detection.
On a verified merge the script checks the landed chain on main, maps its patches
and closes each still-unchanged original with its landed SHA and batch URL.

### Publishing from a pipeline stage

A merger stage pushes under the stage Git guard
(`src/lib/git/stageAttemptGuard.ts`), which otherwise admits only the lane's
own history. A push to `merge-batch/…` passes when all of this holds:

* The attempt holds a gate receipt for that exact tip. `gate --local` writes
  it when every check passes. A main-only refresh writes one for the rebuilt
  tip if the tip it replaces had one.
* The branch is the `merge-batch/<uuid>` the receipt names, on the lane's own
  repository.
* `origin` still reports the receipt's main and every member's PR head.
* The tip is one commit per member on that main, each created in this attempt,
  and each holds the tree Git produces by merging that PR head into its parent.

The guard recomputes the last two from the remote and the Git objects, so a
receipt written by hand cannot admit other content. The receipt itself, the
creation receipts and `origin`'s URL are files of the user the agent runs as.
An agent could therefore claim a gate that never passed, choose open PRs that
selection did not, or word a commit message itself. The required hosted checks
still judge the published tip. A stage must gate a manual `build N@sha,...`
batch too. A batch tip is refused on every other branch.

If main or a member moves before the push, `land` rebuilds and pushes the new
tip. Any other refusal is recorded on the attempt and stops the stage's
settlement. When a command fails, `land` prints that command, its own message
with credentials and home paths withheld, and the next step.

## Local batch validation

Selected batches require a green receipt before publication and merge.
The legacy manual `build N@sha,...` path retains optional local diagnostics
for existing callers outside a pipeline stage. Always use selection for automatic work, including
an explicitly restricted scope.

The local command records the tested main and tip, ordered PR numbers,
reviewed head SHAs and stable patch-ids. It installs frozen dependencies and
runs TypeScript, comparative ESLint, tests and the trusted privacy scanner.
The commands run one at a time through `scripts/gate-slot.sh` in isolated
state. Tests also use isolated home, config and temp roots, a Viewer control
URL on a closed port, and individual files with JUnit reports.

During hosted attribution, only a required hosted
check that is red on the batch tip and red with the same GitHub App identity on
a member's unchanged reviewed head can remove that member during landing.
Privacy log notices can help explain a red result, but they do not change
membership or replace the reviewed-head check.

Every validation rebuilds the touched-path union from the current candidate diff
and every input PR's immutable reviewed patch base and head, including withheld,
moved and deferred PRs. The existing `touchedTests` selector chooses changed test
files and adjacent `.test.ts` / `.test.tsx` files in each Git tree. The inventory
contains the native files from the real merged candidate: main plus each PR's
actual changes. A PR supplies a reviewed test blob only for a file changed
between its immutable review base and reviewed head. All other selected files,
including unchanged adjacent tests and files changed only by main or another
PR, use the merged candidate's version. An unchanged stale copy at a PR head
supplies no detector and never defers that PR. Unrelated repository tests stay
outside this gate.
Identical file versions are sampled once within that validation. Different
reviewed versions of files PRs actually changed run separately; removing a PR
cannot hide a restored native assertion. A changed detector keeps its own
assertions even when another member changed the same file.

When main changed a file that a PR also changed independently, the script
three-way merges main's contract update into that reviewed detector. It accepts
only a clean merge whose zero-context stable patch-id, relative to main, is
identical to the PR's original test patch. The PR's added or changed assertions
remain in every confirmation and removal probe. A conflict, deletion or changed
patch retains the original detector and its refusal rules. Adapted detectors
are listed separately in the exact tuple's receipt and report, and are rebuilt
from immutable Git objects on every validation. An unreviewed change to the
built tree still refuses the gate and publication.

A reviewed detector of a PR outside the candidate (deferred, moved, culprit) is
skipped and listed under "Skipped test files": it can import code the candidate
does not carry, and its native files still run. Full browser campaigns
(`*.browser.test.*`) are opt-in with `gate --local --browser`; each UI PR ran its own
browser checks in review, so by default they are listed as skipped.

The baseline is a fresh sample of the selected native main tests at that
candidate's main SHA. Candidate-only files and assertions supply no baseline
evidence. A test failing on both main and the candidate is pre-existing, reported
separately and permitted regardless of main's nonzero test exit. A between-test
error, a runner exit that disagrees with its report, or a run that leaves no
usable report is recorded as that file's fault; a fault native main produces in
the same file makes the candidate's fault there pre-existing. An incomplete report, ambiguous failing case or runner disagreement stops
selected validation. For manual diagnostics a file main cannot
complete is compared on the cases both sides completed: the cases the candidate
fails there run again on main by themselves, and the result main reports for
each is its baseline. When those cases cannot report together, each runs alone,
so one case that aborts main never erases another's result. A removal subject
whose file aborts reruns the cases under investigation the same way. The candidate's failures main still cannot report
are listed as not compared. A gate that cannot run, including
installation or type checking, stops with its own cause.

A new failure gets three subsequent observations of its file. Every confirmation
rerun discovers additional failures against the same baseline; a new identity
needs its own three observations. Six rounds bound confirmation. A passing
observation permits an intermittent failure. Missing or skipped assertions are
no observation: they count as neither a pass nor a failure, and the receipt
lists how many runs left the case unreported. Exhausting the budget stops local
validation. Cases are identified by file, describe ancestry, name and
occurrence, so a nested suite never aliases a literal suite whose name repeats
Bun's flattened classname.

For a selected batch, freeze the failed detector and test the all-removed
control on the same main. On a clearing control, split ordered members in
half and run only the failed check on both detached subjects with frozen
dependencies. Follow every half reproducing the same case or diagnostic
down to singletons. A culprit is assigned only after a second, fresh
subject with that member alone fails the case again. One subject per member
set and file serves every confirmed case of that file, and each case keeps
its own outcomes. An unavailable probe, different diagnostic, or missing
case stops attribution. If both halves pass, send the interaction for
integration and leave the members in place. Compiler, lint and privacy
gates must report the same diagnostic set twice on the candidate before
halving. Each diagnostic halves to its own culprit over shared subjects,
every culprit leaves together and the survivors are validated once. The manual path
continues to use individual omissions and Git bisect for diagnostics.

If all
implementation removals leave a failure, native test inventories are checked on
the tested main and each member's reviewed base and head. A case absent on main
and added by a member names that member with reason
`member-specific: adds the failing test`. Require a unique owner and reproduction with that member alone for automatic exclusion. Each member's increase in native registrations identifies contributors
to a group of identical case names; occurrence numbers can change when those
independent additions are merged. An observed native-main failure with the same
case name in another file is pre-existing, including a moved case, and appears
in the receipt and batch PR body. When changed files and literal-name matches do not show that failure,
Bun locates candidate files with a case-name filter over the remaining main tests,
including unchanged parameterized and computed titles. Each matching failure
must then occur in a full native main file run before it grants an exemption.
The filter can skip setup tests and make a healthy main case fail; that filtered
observation alone supplies no baseline verdict.
Otherwise local validation retains the detector and reports which attribution
rule prevented a verdict. The baseline inventory and partial decisions survive
the refusal.

Removal subjects rebuild main plus the remaining PRs' actual changes. Only the
detector under investigation is held fixed: either the native merged test or a
reviewed test file its PR actually changed, with any clean main-contract
adaptation described above. This applies to single omissions, combined removals
and the all-removed control. Untouched files keep each subject's native contents.
If the all-removed control remains red without native evidence of a moved
failure or member-added case, the local gate retains the detector and refuses
to assign a culprit. Historical stale-copy attribution records remain
readable in the append-only report; new validations never create them.
The receipt keeps the tested tuple, current decisions and skipped test files.
A main-only refresh carries the receipt when the
ordered membership, reviewed heads and stable patch-ids still match. The
original tested tuple stays fixed, and `carried` records each rebuilt main,
tip and time. An explicit local validation in progress restarts when the
membership changes. Earlier receipts and test attributions remain available
for inspection. Each attribution retains the tuple, detector source, failure
identity, confirmations and removal observations.

## Deferred resolutions

Only for a separately assigned deferred resolution after landing or an empty batch, use the following procedure.

```sh
bun scripts/merge-batch.ts resolve 13
# Read resolving.work in merge-batch.json. Resolve and stage conflicts there.
bun scripts/merge-batch.ts resolve 13
```

The first call starts a merge of the new main into the reviewed head in a
separate temporary worktree. The next call commits the staged resolution,
checks it, and makes a normal fast-forward push to the original PR's head
repository. The result is `needs-review <sha>`; the merger never merges that
resolution in this pass. The seat assigns an independent branch review,
including `git show --remerge-diff <sha>`, before listing its newly reviewed
head in the next batch. A failed resolution gate can be retried after its
cause is addressed, with the recorded resolution kept for inspection.

Resolution tests use the local gate's shared native-main comparison and bounded
confirmation. Each selected file runs alone in a fresh isolated home, temp and
state root on the resolution and on the exact main merged into it. The baseline
is sampled anew for every resolution attempt; the earlier batch baseline supplies
no evidence here. Pre-existing assertions and file faults permit publication;
confirmed new failures withhold the original branch push. Between-test and file
errors are judged from the file's standalone run, so a bundled-only error is
rerun alone before any verdict. Incomplete main files use the local gate's named-case
probes. Dependencies, types, lint and privacy keep their gates.
The report records each resolution's main and tip, selected files, pre-existing,
intermittent and uncompared results, and confirmed new failures, including a
failed attempt kept for inspection.

The report separates pre-existing, intermittent and attributed test failures,
including confirmation and omission evidence when local checks ran. It also
records hosted check attribution. Each input gets a row with `merged <main sha>`,
`needs-review <sha>`, `culprit <check: attribution>` or `head-moved`. The
report also gives the batch URL. A deferred
row initially says `needs-review pending resolution`; it is unfinished until
the seat verifies the integration handoff or the assigned merger returns its resolution. The run succeeds when
every row is final and the batch merged or became empty. GitHub failures,
unattributable red checks, exhausted membership
revalidations and an exhausted polling bound fail the pass. Keep the
private run record and worktrees for inspection; worktree cleanup owns their
eventual removal. Do not push main or change branch protection.
