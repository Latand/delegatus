# Tests once, after review of the final head

Approved 2026-12-15. References to the earlier implementation describe the
source at the time of the design.

## 0. Originating requirement

The December 9 decision puts static review and its fix rounds before machine
admission. Builders commit locally. The controller checks and publishes the
final accepted head once. A spent review budget still permits the last fix
under the existing advance policy. Mechanical base updates keep their own
machine identity and hosted checks.

## 1. Answer in brief

Read-only run stages can review a local commit. The remote review fence
belongs to the retired review loop. Defer the full publication until the
last pass. A Cloud checkout or an explicit early publication needs the
remote sooner. Use privacy alone and mark the draft PR “not tested yet”.
A decisive final check failure returns to the producer for repair and
another check run without another review.

## 2. Current flow, with evidence

### 2.1 Where publication and its checks run today

| Step | What runs | Evidence |
| --- | --- | --- |
| A stage passes (`commitPassedStage`) | Controller commits the stage's work. For a read-write stage this is `git add -A`, through the repository's pre-commit (staged whitespace and eslint) | `engine.ts:7299`, `git.ts:1057` |
| Same pass, `remote-branch` lane | Reserves a publication of the exact SHA before advancing. The cursor stays `committing` and the next stage does not start | `engine.ts:7429-7458`, `engine.ts:5614-5646` (`queuePipelinePublication`), `engine.ts:5594` (`keepPassedStageUnpublished`) |
| Publication executes | `local-gate.ts pre-push --publication-prepare` (privacy, types, changed-file lint, touched tests compared with the merge base, scoped Linux and runtime gates, under CPU admission), then `git push <sha>:refs/heads/<branch>` | `git.ts:2939`, `git.ts:2981`, `scripts/local-gate.ts:858` |
| Publication budget | 15 min ordinary, 25 min pipeline engine files, 30 min runtime inputs, 45 min after a recorded deadline | `src/lib/pipelines/gateBudget.ts:1-20` |
| After the push | PR created or refreshed, then advance | `engine.ts:7457-7458` |
| A reviewer passes at an unchanged head | Publication of the same SHA is skipped by the settled receipt | `engine.ts:6116-6119` (`unchangedHead`), `settledPublicationForHead` |
| A fix passes at a new head | Full pre-push again on the new tree | same path as above |
| Pass reuse | A step that passed for tree T against base B is skipped for identical inputs. Any fix changes the tree, so reuse never spans a fix round | `scripts/local-gate.ts:535-567` |
| Cloud stage start | Publishes the accepted head if the remote branch is missing (full plan), then requires the remote at that SHA | `engine.ts:10878-10891` |
| Refresh lane for a conflicting PR | `merger → review → fix`, `publication: "remote-branch"`. The merger is told to run touched tests before review | `src/lib/forge/autoRefresh.ts:61-100`, line 87 |
| Mechanical base update | `git push --no-verify`. The required hosted checks gate the merge | `src/lib/forge/baseUpdate.ts:74-84` |
| In-stage checks | Every stage brief tells the agent how to run test files through `gate-slot`. Builders and fixers run them before review | `src/lib/pipelines/testGuidance.ts:6-16` |

Per lane with one fix round, then:

- **Full pre-push runs.** One per head-changing pass: the build, then each fix.
  Each run happens before the review that judges that head.
- **In-stage runs.** Whatever the builder and each fixer run by hand. These
  wait for machine windows. The first fix attempt in one observed lane
  stopped to request a test window (§2.3).
- **Hosted runs.** Required checks on every push to a PR into main:
  `typecheck`, `privacy-publication`, `privacy-tracker-audit` and
  `runtime-gate`, with strict up-to-date branches (branch protection read on
  2026-12-15). A branch push without a PR starts none of them: these workflows
  trigger on `pull_request` into main or on pushes to main
  (`.github/workflows/memory-selection.yml`, `privacy-publication.yml`,
  `bun-runtime.yml`).

### 2.2 What hosted CI covers and what only the local gate covers

| Check | Local pre-push | Hosted, required on PRs |
| --- | --- | --- |
| Privacy (text, metadata, provenance) | yes | yes (`privacy-publication`, `privacy-tracker-audit`) |
| Whole-program types | yes | yes (`typecheck`, `memory-selection.yml`) |
| Bun runtime and native Codex window | scoped | yes (`runtime-gate`) |
| Changed-file lint | yes | no |
| Touched tests with merge-base comparison | yes | no. `platform-tests.yml` is scoped and not required, and the full suite runs nightly on main |

The local gate is the only per-change test run for this repository. Moving
tests to hosted CI for Delegatus would mean building a new required PR job.
That is out of scope (§7). A project whose own CI runs tests can already
choose `githubCiDecides` (`src/lib/projects/settings.ts:95-104`,
`docs/design/publication-gate-recovery.md`). Its single run is then the hosted
run on the final PR head.

### 2.3 Cost on two recent lanes

On December 5–6, a four-review lane with three findings rounds ran checks
for 939.6, 935.5, 1302.5 and 930.8 seconds. Three rejected commits accounted
for about 53 minutes. On December 15, a one-review lane spent 326.9 seconds
on the build and 324.3 seconds on its final budget fix. These historical
figures come from the publication journal. No runtime improvement is assumed.

### 2.4 Reuse across checks and publication

A hand-run check can cover a publication phase only if a trusted recorder
confirms successful termination, cleanup and exactly the same scope. Match
the tree, base, command, toolchain and environment. Commit privacy also binds
the commit range, identities, known values and added-line mode. Identify
reused phases by run ID and run every uncovered phase. An individual test
file cannot substitute for the touched-test comparison. Batch integration
keeps its existing plan for the combined branch. A constituent branch
cannot satisfy a different combined tree.

## 3. Proposed flow

```
build ─pass→ review ─fail→ fix ─pass→ review ─pass→ [test + publish once] → PR → merge queue
   (local commit)  (reads local head H1)  (local H2)  (reads H2)   full pre-push on H2, push H2
```

### 3.1 When the controller publishes

`commitPassedStage` keeps committing every pass to the lane branch
(`lastPassedCommit`). It reserves a publication only when one of these holds:

1. **The lane leaves its last review loop.** The pass edge leads to completion
   (`advancePipeline`, `next === null`, `engine.ts:5287-5297`), including the
   budget-spent fix that `advance` hands on (`engine.ts:6234-6250`). This is the
   **final publication**. It uses the full plan and opens or refreshes the PR.
2. **The next stage runs in Cloud.** The Cloud checkout needs the head on the
   remote. This is an **interim publication** with the light plan (§3.4). It
   opens a draft PR marked “not tested yet”.
3. **The operator or the seat asks for an early push** (§4.4). This is also an
   interim publication with the light plan.

Every other pass advances immediately. `publishedCommit` lags
`lastPassedCommit`, which internal lanes already do today. Commits stay
durable in the repository's shared object store on the lane branch, and
provisioning preserves unpublished commits as backup refs
(`git.ts:395-440`).

A lane whose last stage is not a review, such as a visual critic and its fix,
publishes when that last stage passes. "After the last review" means after the
lane's last gate. The rule needs no new stage kind.

### 3.2 How a reviewer reads the exact local tree

A reviewer is a read-only `run` stage launched in the lane worktree with
`protectedHead = lastPassedCommit`. Today:

- settlement refuses a commit, an undeclared change or a moved HEAD
  (`git.ts:1080-1105`);
- the report's provenance records the worktree HEAD
  (`src/lib/pipelines/stageProvenance.ts`, `headOf`);
- the merge queue reads `reviewHeadSha ?? outputBaseHead ??
  report.provenance.head` (`src/lib/forge/autoMerge.ts:194`).

Two gaps remain. Provenance is observed asynchronously after the report, and a
run reviewer never gets `reviewHeadSha`, which only the legacy flow wrote.
Slice 1 makes the controller write `expectedReviewHeadSha` at launch and
`reviewHeadSha` plus the tree id at settlement, for every read-only run stage.
It refuses the pass when the two differ. A reviewer that needs an isolated copy
uses `scripts/review-export.ts`, which archives an exact commit and records its
`head` (`scripts/review-export.ts:31-56`).

### 3.3 How the fence proves identity without the remote

A commit SHA names its tree and history, so the remote adds nothing to the
proof. The chain from review to merge then is:

1. The reviewer's `reviewHeadSha` equals `lastPassedCommit` at settlement
   (slice 1).
2. The publication pushes that immutable SHA, never the branch ref
   (`git.ts:2981`). It refuses if the worktree head moved after the checks
   (`git.ts:2970-2972`), and it parks if the head moved before
   (`engine.ts:6101-6108`).
3. The merge queue requires the reviewed head to equal the published head and
   the PR head (`autoMerge.ts:194`, `:1294`, `:1497`).

The remote check of `reviewHeadFence` (`engine.ts:12193-12197`) stays as it is
for retained legacy stages, which cannot complete
(`STAGE_KIND_RETIRED`).

### 3.4 Implicit publication

Keep the existing publisher, admission, deadline retries and repair budget.
A reservation identifies its plan. Interim delivery runs privacy only,
with no whitespace, lint, type or test step. The final publication uses
the normal project plan even when the interim remote already has the SHA.
A light receipt cannot satisfy a full reservation. For repositories without
a prepared hook, the controller runs its installed added-line and commit
privacy scanner, requires a clean checkout still at the accepted revision,
and uses `git push --no-verify` for that interim transfer alone. A missing
scanner or failed check blocks the transfer. Full transfers use the native
hook. The merge queue controls when a draft becomes ready.

### 3.5 Hosted CI

The normal local gate still covers the tests selected for this repository.
Opening a draft can trigger hosted workflows. Existing required contexts and
the project’s choice of hosted checks remain in force.

### 3.6 Merge queue refresh

- **Mechanical base update** (`baseUpdate.ts:74-84`): unchanged. It already
  runs no local checks, and the required hosted checks gate the merge. Strict
  protection still means each merge leaves other ready PRs behind, but that
  costs hosted checks only.
- **Conflict refresh lane** (`autoRefresh.ts:61-100`): follows the same rule.
  The merger commits the merge locally, the reviewer reads the resolution with
  `git show --remerge-diff` locally, and one full run plus push follows the
  review. The merger prompt's instruction to run touched tests before review
  (`autoRefresh.ts:87`) goes in slice 4, according to decision 3.
- **Slot holding.** A refresh lane holds the repository refresh slot while its
  cursor is on `refresh` (`docs/design/merge-queue-refresh-capacity.md` §4).
  The merger's pass no longer waits for a publication, so the slot is released
  sooner. The final publication runs while the cursor is on the review stage,
  which holds no slot.
- **Merge eligibility.** The queue only admits completed lanes. Completion
  now coincides with the one publication, so the reviewed head, published head
  and PR head are the same SHA.

### 3.7 Scope and upgrade

All newly created delivery lanes use this order. The persisted lane version
keeps already created lanes on their prior schedule across restart.
Internal and comparison lanes retain local delivery. There is no setting.

## 4. Failure paths

### 4.1 Tests fail on the final head

Use the existing repair mechanism to return the diagnostic to the accepted
writer. After a successful repair, run the final plan directly on the new
head. This applies both after a passed review and after the last budget fix.
Keep the original review SHA and the repair lineage distinct. Preserve the
two fresh producer attempts and park with the refusal first on exhaustion.

Infrastructure refusals (deadline, admission, transport, a `configuration_error`
privacy report) keep their 1, 5 and 15 minute retries and the park
(`src/lib/pipelines/publicationHistory.ts:4`, `engine.ts:5844`). They do not
start a review.

### 4.2 A reviewer on a head that later changes

- **The head moves during the review.** The read-only settlement refuses it
  (`git.ts:1085`, `:1099`). The lane parks with the expected and observed heads
  for reconciliation before the next review.
- **A fix after a passing review.** This only happens through a later gate's
  fail edge. That gate re-reviews its own scope, and publication waits for the
  lane's last gate (§3.1).
- **The budget-spent fix.** The settled policy publishes this head unreviewed
  (§0). It is the final head of the review loop, and it gets the one test run.
- **A commit made by hand in the worktree.** The worktree no longer matches
  `lastPassedCommit`. The publication parks with "the worktree moved to …"
  (`engine.ts:6101-6108`). Nothing untested or unreviewed is pushed.
- **Main moved during the lane.** Touched tests already compare against the
  merge base, and only clean main integrations after the passed SHA are
  accepted at publication (`publicationIntegration`, `types.ts:550-552`).
  Reviewed content does not change.

### 4.3 A crash between review and publication

The reviewer's pass and the cursor at `committing` are durable before any
effect. The publication reservation is fenced (`queuePipelinePublication`,
`engine.ts:5614-5646`), and on restart `resumablePassedPublication`
(`engine.ts:5692`) resumes it.

- **Interrupted before the push landed.** Counted as not landed and retried
  after 1, 5 and 15 minutes.
- **Interrupted after the checks.** The retry reuses each step's pass for the
  same tree and base (`scripts/local-gate.ts:535-567`), so the tests do not
  run twice. If main moved meanwhile, they run again, which is correct.
- **Crash during the review.** Nothing was published, and the commits are on
  the local lane branch. Existing stage recovery applies.

### 4.4 Early publication

The creator, project seat or operator can request early publication through
`pipeline_action publish-early`. An ordinary `publish` request during an
active review uses the same policy. Use
the same interim policy as a Cloud handoff. Keep the untested marker on
the draft until the full checks for its final head succeed.

## 5. Slices

Each slice runs only the test files it touches, by path, through `gate-slot`,
with HOME, XDG directories, TMPDIR and `LLV_STATE_DIR` isolated and the
control URL on a closed port. The engine test files below use real repository
hooks against a bare local remote, as `publicationProducerRepair.test.ts`
already does.

### Slice 1: exact reviewed head for run reviewers

Write `expectedReviewHeadSha` when a read-only run stage launches. Write
`reviewHeadSha` and its tree id when it settles. Refuse the pass when they
differ or when the clean worktree HEAD differs.

Acceptance:
- A reviewer whose worktree HEAD is moved by another process during its turn
  settles as refused, with both SHAs in the detail. A reviewer that leaves HEAD
  alone records `reviewHeadSha === lastPassedCommit`.
- `autoMerge` eligibility reads the new field for a completed lane and is
  unchanged for retained records that lack it.

### Slice 2: one publication per lane

`commitPassedStage` (`engine.ts:7429-7458`) reserves a publication only under
§3.1. The reservation carries the plan (`light` or `full`), and the publisher
selects privacy alone for `light` (`git.ts:2829`, `:2900`, `:2471`). The
Cloud start path (`engine.ts:10878-10891`) reserves a light interim
publication. The final publication clears the draft’s untested marker.

Acceptance:
- Lane `build → review(fail) → fix → review(pass)` on a bare remote: the
  remote branch does not exist until review 2 passes. The repository hook is
  invoked exactly once in full mode, for the SHA review 2 recorded. That SHA is
  the PR head.
- `build → review(fail) → fix`, budget spent, `advance`: one full run, on the
  fix's head.
- With a Cloud reviewer: one light push of the build head before the reviewer
  starts, with the privacy gate run and no test step run, then one full run at
  the end.
- `publication: "internal"` lanes and conflict refresh lanes behave as
  specified in §3.6. The refresh slot is released at the merger's pass, which
  covers the shape in `src/lib/forge/autoRefresh.test.ts`.
- Restart between the checks and the transport: the transport retries, and
  the hook's step log shows reused passes for the same tree and base.

### Slice 3. Repair without another review

On a final type, lint or test refusal, repair, then check and publish the
repaired head directly. Verify both a review pass and a budget-spent fix.
One successful repair means two full runs in total. No additional review
runs. Exit 75 and deadline failures keep their bounded infrastructure retry.
After two unsuccessful fresh repairs the lane parks with the cause first.

### Slice 4. Early push and stage guidance

An authorized early push opens a privacy-checked draft labelled “not tested
yet”. The card reports the outstanding full check. Final publication still
runs the full plan once. Before review, allow only parse and compile checks.
Remove early test instructions from conflict refresh as well. A stage that
must show rendered screens, meaning a visual critic or a frame-making stage of
a prototype lane, still runs the project's capture drivers in isolated state
through the gate wrapper, even where a driver is a test file. Its frames are
the evidence of the review itself, and the final checks do not produce them.
After release, the operator can compare the first ten lanes’ gate decisions
with their publication journals to audit this order.

## 6. Decisions of December 15

1. The controller publishes automatically after the last review.
2. A repaired head goes directly to checks.
3. Before review only parsing and compilation are allowed.
4. An early push runs privacy and opens a marked draft.
5. The schedule applies across projects.

## 7. Deferred work

Keep batch scheduling, worker allocation, mechanical updates and the hosted
test matrix with their respective owners. There is no new stage kind.

## 8. Validation against the requirement

| Requirement | Where met |
| --- | --- |
| Static review on the exact local head | §3.2, §3.3, slice 1 |
| Fix rounds run without tests | §3.1 (no publication on intermediate passes), slice 2. In-stage runs per decision 3, slice 4 |
| One test run and one publication for the final reviewed head | §3.1 item 1, slice 2 acceptance |
| Machine windows only for such a head | The final publication is the only heavy run. It goes through the existing CPU admission and gate runner (§3.4) |
| Should the engine own it | Yes. It is a change to the publication point in `commitPassedStage`, and every lane gets it |
| Failure handling keeps the order | §4.1 and slice 3: retest the repair directly |
| Public repository rules | Every push, interim or final, still runs the privacy gate (§3.4) |
