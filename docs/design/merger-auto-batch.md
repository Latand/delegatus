# Automatic selection for a reviewed batch

On 2026-12-15 the operator asked the merger to find compatible reviewed PRs, test them together once and land them. The coordinator’s request and its seven pinned criteria define this plan.

Extend `scripts/merge-batch.ts` at `cb73ec7c`. Keep the [audit’s landing safeguards](batch-merge-procedure-audit.md#6-keep-list-of-safety-gates). Change #4479 made local validation diagnostic. Require it for automatic batches.

## Gaps and changes

**1 · Discover reviewed heads.** Add `select` before `build` (line 639). Page through open PRs targeting main, skip drafts and batch branches, fetch fresh main and verify fetched PR refs against full head SHAs. The merger supplies a private snapshot from project-scoped `list_pipelines` by PR (all pages, include closed) and `get_pipeline(full:true)`. Match repository, PR and owner. Exclude live merge and refresh work.

Require either the latest applicable review-stage pass bound to that SHA by explicit head or provenance, or a current human approval on that SHA. Queue eligibility and inferred heads (`autoMerge.ts:183,673`) allow weaker evidence. Add `commit_id` to the paginated reviews (line 1375). Preserve the latest decisive vote per reviewer and outstanding human veto. Recheck eligibility at build and before landing. Stop on unreadable evidence.

**1, 2, 6 · Choose a maximal set.** Run `git merge-tree --write-tree` for each main/head, then merge every unordered pair of main-clean results against the pinned main. Exit 0 means clean, 1 means conflict. Other errors abort. Visit main-clean PRs by ascending number, taking each compatible with all prior picks. Each rejection names a chosen neighbour, proving maximality. Retry pair conflicts next pass.

Print and save main, candidates with review sources, pair count and conflicting pairs, ordered picks and reason per exclusion. Feed the receipt’s full pairs into `build --selected`. Reselect on drift before assembly. Keep ordered squash and stable patch-id checks in `rebuild` (line 674). Pairwise compatibility cannot guarantee cumulative application.

**5 · Route main conflicts.** List them separately even for an empty batch. Recheck new build deferrals against main. Send conflicts through the seat to the owner or a successor on the same branch, reusing any existing refresh (`autoRefresh.ts:61`). Merge main into the PR, review the resolution independently and reconsider its new head next pass. Reserve `resolve` for explicitly assigned work.

**2, 3 · Validate and land.** Persist selection mode in the run. From the trusted root run `~/.local/bin/delegatus-heavy bun scripts/merge-batch.ts gate --local` once per nonempty membership. Use the full batch profile (`gate-plan.ts:452`) with frozen install, types, comparative lint, privacy and touched tests against native main plus reviewed detectors. Keep isolated serial children and slot reuse. Run `land` outside the heavy lock. Admit publication checks separately through the wrapper.

A diagnostic return can lack a green receipt (lines 1185–1188). Guard selected publication and merge with `gated` matching ordered numbers, heads, patches and tested or carried main/tip. Carry only across main-only rebuilds with unchanged membership (line 1268). Repeat trusted privacy and required hosted checks on each new tip. Changed membership needs one fresh gate. Reconcile pending merge intents first.

Keep one exact-tip rebase merge, one ordered commit per member, verified patch mapping and closure receipts for unchanged originals (lines 1554–1590). Leave `batchLanding.ts:67` and `autoMerge.ts:2503` unchanged. No per-member runs or merge calls.

**4 · Isolate a local failure.** Git bisect finds a failing prefix (line 786). Test attribution starts with individual omissions (line 144). For automatic batches, halve ordered members after confirmation. Reuse detached subjects (line 914) on the same main. Probe only the failed check with the same detector and case on both halves. Recurse on every matching failure. Require a clearing control and a singleton reproduction repeated in a fresh subject, preserving member-added test evidence. Share subjects per member set and file across cases, and halve each confirmed compiler, lint or privacy diagnostic independently. Two green halves indicate a possible interaction for integration. Stop on inconclusive probes or infrastructure errors.

Record proven culprits with a distinct source and observations accepted by `land`. Drop them, request a lane fix through the seat with PR, SHA and failing test or diagnostic, or create a board task without a lane. Verify each handoff by lane or task ID, including integration. Rebuild and gate the combined survivors once. Empty ends without publication. Hosted reds still require matching check and App evidence on an unchanged member or stop (line 1299).

**6 · Change the default.** Make `prs` optional in `src/lib/roles/defaults.ts:379–392`. Within authorized scope the receipt supplies the list. Explicit pairs restrict discovery. Preserve targeted refreshes, plain squash elsewhere, no nesting and registry wait guidance. Align `docs/merge-batch.md`, `CONTRIBUTING.md:275–292`, `docs/orchestrator.md` and the manual-list instruction in `src/lib/orchestrator/prompt.ts:689` with its mandate upgrade, version and fingerprint.

## 7 · Named checks

Extend `scripts/merge-batch.fixture.ts` with fake forge, lane, runner and handoff responses alongside real local Git.

| File | Behaviour to prove |
| --- | --- |
| `scripts/merge-batch.selection.test.ts` (new) | Both review sources, stale approvals, veto, held and draft PRs, pagination, Git errors, full matrix, shuffled conflict path A–B–C selects A and C, empty selection still routes main conflicts once. |
| `scripts/merge-batch.sampling.test.ts` | Odd split, two culprits, interaction, unavailable probe, lane and task receipts, one survivor run. Exclude the regression at line 12 in automatic mode. |
| `scripts/merge-batch.landing.test.ts`, `scripts/merge-batch.refresh.test.ts` | Pair the manual case at landing line 13 with automatic receipt enforcement, one heavy gate, main-only carry, membership invalidation and recovery of one merge with ordered receipts. |
| `src/lib/roles/registry.test.ts`, `src/lib/orchestrator/prompt.test.ts` | Replace missing-list rejection, preserve explicit scope and verify upgrade idempotence. |

Run one to three explicit paths per `~/.local/bin/delegatus-light bun run test` from the root with fresh scratch HOME, XDG roots, TMPDIR, LLV_STATE_DIR and a closed Viewer control URL. Keep shared caches. One review, at most one fix.

## Deferred — not currently justified

Remote execution awaits runner availability. Keep the local wrapper as the substitution point. Defer maximum-set search, a second queue and changes to hooks or branch protection.
