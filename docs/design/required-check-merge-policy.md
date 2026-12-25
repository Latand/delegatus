# Required checks and optional failure notes

The merge queue waits for branch protection's required checks. Optional red
checks are saved in `PipelineMerge.optionalFailedChecks` and appear in the
lane detail, compact MCP merge record and the project seat's wake. Optional
check arrivals do not extend settling. A successful empty requirement set is
known; an unreadable requirement set is `null`, which retains the conservative
red-check stop and names the unknown requirement set in the reason. Discovery
still validates classic protection and all active ruleset pages before caching.
No performance improvement is claimed.

## Private repositories with plan-restricted rules

When GitHub refuses the active branch rules endpoint with a plan restriction,
put a non-empty list of required PR check names in
`.delegatus/required-checks.json` on the target branch. For example, a project
that requires CI and an audit can declare `{"requiredChecks":["ci","audit"]}`.
The queue reads the declaration at the observed target branch commit and also
requires any contexts reported by classic protection or retained from the last
complete rules read. If classic protection or a ruleset specifies a GitHub App,
that App must report the green result. The Viewer stores complete requirement
sets with their publisher policy by repository and base branch under
`state/forge-branch-requirements/`. They survive restarts and stay in force
until another complete rules read replaces them. Older records with check names
alone require a complete rules read before the queue can use the fallback.
Update the declaration on the target branch before relying on changes to the
required checks. A lane can proceed after every required check settles green on
its reviewed head. A missing or invalid declaration blocks with the plan
restriction and names the next step: declare the checks in that file on the
base branch and retry the merge, or merge the PR by hand. A PR with no checks
at all still needs a check to declare. After installing or correcting the
file, use `retry-merge`. The first read after `retry-merge` reads the branch
rules again instead of the cached answer.

## Draft readiness

Lane PRs open as drafts. With `mergeHold: true`, `create_pipeline` keeps the
lane out of automatic readiness and the merge queue. Marking the PR ready on
GitHub leaves the hold in place. The lane creator, current project seat or
operator can use `pipeline_action` with `action: "set-merge-hold"` and
`mergeHold: true` to hold an existing lane, or `false` to resume both checks.
The lane status names whoever set the hold. A later owner of the same PR
inherits the restriction, including after takeover. Release each hold on the
lane that set it. Only the current owner can resume automatic delivery.

For an unheld lane, each pass marks a draft ready once its exact
published head has every required check green. It never turns a ready PR back
into a draft, whoever readied it. A ready PR leaves its draft stop to the merge
step, which judges it on the same evidence: a changed head, a red or missing
required check, or an unknown requirement set still blocks the merge. The only
undo is of the pass's own ready, when the confirming read no longer holds.

After reserving a merge and acquiring any App credential, the queue reads the
live target and required contexts again. A retarget blocks the merge. A policy
change on the same target sends the lane back through readiness checks. For a
plan-restricted merge, one final GitHub response must contain the live base SHA
and a complete check rollup for the current PR head. The live base SHA must
match the commit that supplied the declaration. An incomplete rollup holds
the merge, including rollups that exceed GitHub's 100-result page size.
The GitHub merge command applies its head SHA condition when it
processes the request. GitHub provides no merge condition for the base SHA or
check rollup.

Post-merge watches on the same repository and base share the rules lookup.
A plan refusal schedules the next lookup five minutes later. Verification,
repair and revert wait for a complete read to succeed.

## Decision callers

- `src/lib/forge/autoMerge.ts`: `stepLane` calls `decideMerge` after reading
  the PR, reviews and required contexts. Its transient-read Git fallback calls
  the same decision with the current requirement knowledge; it cannot interpret
  an incomplete read as an empty requirement set.
- `src/lib/forge/autoMerge.test.ts`: the direct decision matrix calls it for
  required green, red, pending, known empty and unknown requirements, then calls
  it again to check that recovered optional failures clear.
- `src/lib/pipelines/stagePullRequest.test.ts`: the published-head binding
  regression calls it with an empty set; its head mismatch still blocks first.

## Merge reason readers and copies

- `src/lib/forge/autoMerge.ts`: `block` compares the old reason to preserve
  the first blocking timestamp; `commit` uses `mergeStatus` for status logging.
  `stepLane` compares a failed-check decision with `failedCheckReason` before
  authorizing refresh. Both use `blockingCheck`, so an earlier optional red
  cannot hide a later required red. Its dispatch/capacity reconciliation retains
  plain reasons. `retainQueueReason` preserves capacity suffixes;
  `clearRetiredUpdateWaits` parses update owners. `sweepAutoMerge` reads reasons
  for missing-PR admission, withdrawn owners, refresh admission/progress/stops
  and closed-PR reconciliation, and logs them. None independently classifies an
  optional failure as blocking. Refresh progress and landing copy optional notes.
- `src/lib/pipelines/engine.ts`: `retryMerge` copies a successor's reason and
  optional notes, or requeues a stopped merge and clears its reason, clocks and
  optional snapshot. A legacy `check "X" failed` block needs no migration.
- `src/lib/pipelines/mergeSuccessor.ts`: `withdrawPipelineMerge` compares
  closed/cancelled reasons when deciding whether to update withdrawal state.
- `src/lib/pipelines/store.ts`: `isPipelineMerge` validates the nullable reason
  and optional string-list snapshot. Older records can omit the new field.
- `src/lib/mcp/bindings.ts`: `mergeFields` exposes the reason and optional
  failure names in compact records; full records retain the entire merge.
- `src/lib/attention/seatAgenda.ts`: `mergeStep`, `laneLine` and
  `seatAgendaAsks` read blocked reasons. Retry advice requires green required
  checks and treats optional failures as notes; unknown requirements stay strict.
- `src/components/pipelines/pipelineBlockModel.ts`: `mergeReasonText` handles
  the legacy named-check reason and its new unknown-requirements suffix.
  `src/lib/forge/mergeReasons.ts` owns the shared patterns and reason constants.
- `src/components/pipelines/PipelineBlock.tsx`: `AnswerReport` and
  `MergeStatusNote` render blocked reasons through `mergeReasonText`;
  `MergeNote` renders optional failures separately in both shipped languages.
- `src/components/kanban/cardState.ts`: `laneStopWhy` reads the reason for the
  stopped card state. `src/components/kanban/taskChronologyModel.ts` copies it
  into merge-stopped chronology entries, and `TaskChronology.tsx` translates it.
- `src/lib/monitor/seatTickSources.ts`: `unmergedPullRequests` exposes the
  blocked reason as `mergeBlocked`; `signals` emits optional-failure notes from
  the existing project projection, including after landing and with redaction.
  `src/lib/monitor/types.ts` types that field. `src/lib/monitor/seatTick.ts`
  consumes it in the original and paged unmerged-PR wake reasons and in
  `wakeItems`. Optional notes use existing versioned signal acknowledgements.

## Other named-check gates

- `src/lib/forge/autoMerge.ts`: `decideMerge` uses required names for missing,
  pending, failed and newly registered checks; outstanding updates use the same
  failed-check policy. Draft, review, head, conflict and behind gates retain
  their order. `stepLane` uses the same failed-check identity for refresh work.
- `scripts/merge-batch.ts`: `requiredVerdict`, `traceRequiredFailure` and
  `MergeBatch.land` already select protection's required names. Optional failures
  do not hold batches; unknown or non-strict protection remains refused.
- `src/lib/forge/postMerge.ts`: `green` selects required names, while
  `sweepPostMerge` attributes and recovers required failures only. Log reads
  record red-check evidence without adding an optional merge blocker.
- `src/lib/orchestrator/prompt.ts`: the automatic merge bar and seat guidance
  now require green required checks, retain optional notes and state the
  conservative unknown-requirements rule. Version 71 upgrades the exact shipped
  merge clauses idempotently while preserving bespoke wording and pending replay
  bytes; the existing delivery and envelope tests cover that migration.

## Verification

Focused tests use fake forge ports and frozen clocks. Coverage includes optional
failure before a required failure, late optional arrival, outstanding base
updates, refresh-parent propagation, unknown discovery, a persisted legacy block
through `patchPipeline` retry and real store reload, and versioned seat notes.
The existing kanban browser driver checks the landed note at 1440 pixels in
English and Ukrainian, light and dark. The publication hook selects and compares
its own touched tests on the committed tree against `origin/main`.
