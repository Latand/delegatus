# One integration owner for a finished lane

**Requirement · 15 December 2026, Kyiv · #5080, audit item 13.** Keep one
owner responsible for a finished lane's pull request until it reaches the
default branch or is explicitly set aside. The card must say what is happening
and why progress stopped. Work still in progress must never be merged.

The report was filed on 14 December at 23:16 UTC. Its snapshot of one project
at 22:49 UTC counted 25 open PRs, 23 drafts and 12 conflicts. Those counts
describe the incident. Draft status alone cannot tell us which lanes finished
or which changes the project authorized.

**Decision.** Give the existing Delegatus merge queue sole responsibility
for integration. It already has a durable record, a scheduler, a Git updater
and a merger role for resolving conflicts. Fix the handoff between those
parts and show the queue's decision on the existing card. A lane can finish
successfully while its integration remains blocked.

## What exists and where it fails

Source references below use `cb73ec7c8c63` on main. Paths starting with
`forge/`, `pipelines/` or `projects/` are under `src/lib/`. Queue line
numbers refer to `src/lib/forge/autoMerge.ts`.

| Step | Existing mechanism | Gap |
| --- | --- | --- |
| Publish | `pipelines/stagePullRequest.ts:472-515` adopts or opens a draft. `pipelines/store.ts:1129-1143` releases terminal publication except for a running write. `forge/resolve.ts:88-106` prefers the delivery PR and can resolve a unique link. | A released owner still has the evidence for integration. A link alone grants no permission to change a branch. |
| Admit | `pipelines/controller.ts:135,303` schedules the sweep. Queue lines 183-221, 290-308, 1978-2002 and 2158-2178 check completion, policy and review, then persist `Pipeline.merge` under mutation. `pipelines/engine.ts:20206-20263` handles retry. | A refusal before admission can exist only in the log (2005-2016). Retry with an existing record checks the switch differently from first admission. |
| Select | `pipelines/mergeSuccessor.ts:21-83` withdraws older claims. Queue lines 2229-2250 and 2282-2413 mirror a refresh child and select one entry per repository and PR in original completion order. | Readiness runs earlier over individual lanes (732-803, 2089-2092). A later epoch on a comparable target does not cover every active writer, especially a legacy record or a claim by head ref alone. |
| Update | Queue lines 1179-1276 record the planned commit before pushing and replay it. `forge/baseUpdate.ts:45-84` uses Git merge-tree, commit-tree and a fast-forward push. `forge/autoRefresh.ts:14-96` builds a bounded merger and resolution review when needed. | A draft stops at line 819 before conflict or behind handling. A green PR can also look clean while missing the current base. The ancestry probes at 1525-1539 and 1580-1584 cover specific unknown and red cases. |
| Land | Queue lines 815-876, 904-964, 1698-1888 reserve, verify policy again, match the head at dispatch and read the outcome. Lines 2503-2538 reconcile a previous landing. | A head condition protects only the head. A new delivery can otherwise claim the same target while a merge is in flight. |
| Display | `src/components/pipelines/pipelineBlockModel.ts:397-457` and `src/components/kanban/cardState.ts:57-83,185-190,226-240` map the merge to text. | Missing and cancelled records can look done. Queue waits collapse into checks. A stop can lead with the seat and PR number or include raw diagnostic text. |

**Reproduction from the code.** Finish on published commit A. Let main move
to B. The queue makes U with parents A and B and records U in
`updates[].commit`. On observing U it sets `updates[].head` and appends U to
`chain` (1046-1054, 1500-1504). Readiness still compares the PR with A
(750-777). It can undo ready even when every check on U succeeded. The
draft block then requires the original publication again (713-729). Repeating
the sweep or manually marking the PR ready cannot reconcile these two heads.
There is a second ordering case when the sweep sees U before the receipt has
settled. It must first reconcile the recorded push.

## Work to reuse

Read on 15 December 2026 between 12:19 and 12:31 UTC with `gh issue view`
including comments, `gh pr view`, the open PR file lists and
`git diff HEAD...<head>`. Both referenced PRs target main. Neither change
was in the inspected base.

| Record | State and consequence for the build |
| --- | --- |
| #4197 | Open draft, conflicting, `f47003afe7`. Reuse its PR and head-ref keys (`forge/landingIdentity.ts:10-20` on that head), delivery wait (queue 735-778, 1162-1168), transactional exclusion (1372-1383), reverse claim checks and moved-head recovery. Its older dispatch code lacks main's current policy verification. Keep main's verification and credential handling. |
| #4970 | Open draft, behind, mergeable, `31b1bf58f1`. Reuse `draftReadinessHead` (queue 712-718), the live publication check, complete rollup, credential preparation, PR identity check and ready read-back (785-889), plus its tests. It fixes the settled U case. A draft can still mask the need to update, and the card still needs a reason. |
| #5033 | Open issue. Its 13 December follow-up confirms that enabling the setting left older completions outside admission. Show separate off and earlier-completion reasons. Preserve the opt-in boundary in `merge-policy-and-task-finishing.md` §4.1. The grouped permission decision belongs to #5033. |

Recheck the target branch and these diffs at build time. Use landed helpers
where available. Otherwise adapt the relevant hunks and tests in this change.
An open draft provides no protection on main. Avoid merging either entire
branch as a prerequisite. #4910 and #4913 concern PR base and publication
handoff upstream. #4678 touches identity on update and merge. #3747, #3801
and #4268 touch refresh lifecycle or runtime. #4915 and #4917 change card
priority or rendering, and #4319 changes adjacent card metadata. Preserve
those changes if present. None supplies the missing completed-lane handoff.

## Smallest change to the queue

### 1. Select the owner once

Use the existing repository and PR slot. The owner is the queue. Its
**current lane** supplies the publication, review and delivery evidence.
The seat may resolve a stop or request a retry. The merger works on the
reserved refresh only. Neither starts a parallel landing. This follows
`src/lib/orchestrator/prompt.ts:689` and the existing exclusion of live
queue entries from seat work in `src/lib/monitor/seatTickSources.ts:2396-2407`.

* Resolve the PR repository and number, plus the forge head repository and
  full ref. Normalize repository names, preserve ref case and distinguish
  forks. Use the same keys for admission, readiness, update, refresh,
  retry and dispatch. A match on either key holds a competing writer.
  A task link, title, PR number without its repository or matching SHA in
  another repository cannot establish ownership.
* Prefer the proven current delivery owner and matching refresh successor.
  A parent mirrors the child and retains queue position. Withdraw a displaced
  predecessor. For equal or incomparable claims without a unique owner,
  show an ownership conflict and issue no writes. Never pick by list order.
  A legacy PR must still pass the live writer check and prove its reviewed
  head and target. Missing proof leaves a visible stop.
* Require a visible completed lane, a settled publisher and the existing
  `mergeEligible` and review-head checks. Keep ordinary lanes without a
  review gate, accepted heads, the spent-budget final fix, local-only output
  and the stricter refresh and proactive rules. A running operation still
  owns its target after closure. A paused, parked, provisioning or hidden
  writer can still hold a claim. A comparison cannot own integration.
* Keep `mergeOnReview` default off. The operator writes it through
  `src/app/api/projects/settings/route.ts:286`. Use the canonical setting
  and its change time (`projects/settings.ts:104,180-185,369-385`). Require
  a valid completion at or after enablement. Compare `merge.policyChangedAt`
  with the current `changedAt` (`pipelines/types.ts:1516-1519`)
  at selection, on retry and before each integration write to catch
  toggles during an await. Cancel undispatched work on disable.
  Never admit older work merely because the switch now reads on.

Use #4197's two-way exclusion. In the bounded store transaction that records
`merging`, reject a matching active delivery, direct merge or batch reservation.
While that reservation is unresolved, refuse or defer a conflicting claim
in the same writer transaction. Cover direct and queued creation, legacy
assignment, takeover, remote adoption and late PR binding
(`pipelines/store.ts:1254-1311,1342-1385`, `pipelines/creationQueue.ts:206`,
`pipelines/engine.ts:14296-14303,14625-14635,16882-16923,18218-18242`).
Check both orders of the race. Keep the final synchronous authority check
after credential preparation. No network call holds the writer. Keep
`merging` and uncertain receipts in the hot store through restart, hiding
and closure until reconciled (`pipelines/store.ts:1480-1504`). Use the same
exclusion for an authorized batch. The queue never launches one to bypass
a hold. Reuse #4197's optional landing identity fields and validation in
`pipelines/types.ts` and `pipelines/storedRecord.ts` for the reservation.
For older rows, recover the keys from verified delivery and forge data.
Keep dispatch authority off the mirroring parent.

A batch reservation (`POST /api/forge/batch-landing`) carries a server-side
lease in `batch_landing_leases`, so a merger that stops never holds keys
indefinitely. `reserve` names the batch PR and holds for two minutes. The
merger then records its merge `intent` inside that lease, which extends the
hold to 15 minutes, and sends the merge only while at least three minutes
remain. An intent-less reservation past its lease holds nothing, and the next
reservation or sweep deletes it. A reservation with an intent past its lease
keeps holding until the auto-merge sweep reads the batch PR's live state; any
state ends the hold, and a failed read keeps it, logs and retries. Held lanes
say a batch merge is landing, or that its outcome is unconfirmed, never queue
order. The operator's release path is the same route with operator authority
and `{"action": "release-expired", "repository": "<owner>/<name>"}`; it
releases every reservation of that repository whose lease has ended.

### 2. Reconcile one due PR in this order

Move the completed, admitted PR's readiness work into its selected queue
step. Extract the existing readiness operation so there is one writer per
PR per pass. Keep publication-time readiness for a current active publisher
or a project with merging off, as covered by `forge/autoMerge.test.ts:1982-1993`.
That path has no right to update the base or merge. It must yield to the
current owner and never undo a queue update from a stale snapshot.

Use `PipelineMerge` (`pipelines/types.ts:1495-1554`) for progress. Keep the
single scheduled sweep (2827-2838) and the version check in `commit`
(975-994). Before a ready write, claim the due step by advancing
`nextReadAt` under that check. Only the winner with the new `updatedAt`
may dispatch. After interruption read the PR again when due. Keep
`merge.by` for the confirmed outcome. It says who merged the PR.

1. **Read back first.** Reconcile pending merge and update receipts before
   planning new work. Handle a merged or closed PR, changed target, different
   head, active writer or human change request before acting on checks.
   Bind the intended lane base to the live PR target. For a default-branch
   delivery, a retargeted or side-branch PR cannot count as integrated.
   Respect explicitly configured bases and never silently retarget a PR.
2. **Prove the head.** Start with the accepted publication, preserving
   `headBeforeLocalOutput` (645-668). Accept the queue tip U for readiness
   only when the chain contains the publication and the settled update
   has both `commit === U` and `head === U`. Recompute this under mutation
   and before and after ready, comparing the original publication and
   delivery epoch too. A pending receipt authorizes only reconciliation
   or exact replay. A foreign push, reverted tip or incomplete proof never
   inherits checks. Preserve legacy receipt reads without issuing new
   GitHub branch updates. A linked draft without a proven publication
   stays blocked with that reason.
3. **Bring the base in first, even on a draft.** Compare immutable base
   and head commits using the existing merge-base probe. A missing base
   takes the behind path even if the forge reports draft, clean or failed
   checks. Reuse `updateBehindBase` for an authorized same-repository head.
   Record the exact plan, recheck ownership, push normally to the delivery
   ref and confirm it. Never call GitHub update-branch, rebase or force-push.
   A real conflict uses the existing reservation keyed by repository, PR,
   head and base, with one merger and its resolution review. No safe
   refresh, a semantic conflict or a failed repeat on the same base leaves
   a concrete reason. Keep the existing capacity limits and let peers run.
   An active writer leaves the slot `queued` with its wait reason and a
   due time. Prevent `retainQueueReason` (2032-2042) from replacing that
   cause with the identity of the PR ahead.
4. **Wait and mark ready.** Reset the check clock and observations on a new
   tip. Use the complete rollup for that tip and the actual target's classic
   protection and rulesets, preserving publisher identity and the restricted
   plan fallback (420-558, 904-938). Require every required context and all
   its unresolved matches to succeed. A required skip, neutral result,
   missing publisher or partial page cannot prove success. Preserve raw
   conclusions for this decision locally. The general display rollup treats
   skipped and neutral as green (`forge/checkRollup.ts:4,48-49`).
   Optional failures remain notes. Distinguish pending, failed, unreadable
   policy and a draft with no configured required checks. Keep the last
   case visibly held per #4991. A failed policy read grants no write.
   Record `waiting-checks` for pending results and `blocked` with the
   specific cause for a failed check on a current head. Use #4970's ready
   confirmation and restore draft on invalidated proof. That restoration
   undoes only the queue's own ready; a PR that is already ready stays
   ready (`required-check-merge-policy.md`) and the merge step blocks it.
   Only a fresh, confirmed non-draft read can reach the merge branch of
   `decideMerge`.
5. **Land once.** Retain the 60-second poll, three-minute settling window
   and 90-minute check deadline (66-74). Just before dispatch recheck the
   target and base tip, exact head, policy, required results, reviews,
   setting and owner. A moved base goes back through step 3. Use the
   repository's supported method and existing identity guard, with
   `--match-head-commit`. A stale-head refusal invalidates the old checks.
   GitHub's head condition cannot pin the base after the final read
   (`required-check-merge-policy.md:30-40`). Strict branch protection can
   reject a late base change. Never claim atomicity across that interval.
6. **Confirm delivery.** A lost answer or an accepted request with an open
   PR keeps the reservation for read-back only. A definite refusal records
   its reason and releases the dispatch slot. Confirm the expected PR, head
   and target or the existing verified batch landing before recording
   `merged`. Apply this proof to outside merges and cached shortcuts too
   (2190-2200, 2270-2279, 2586-2593). Preserve post-merge monitoring and
   task finish rules (2827-2838). With merging off a marked task can still
   finish while its PR remains open. A linked PR whose forge read failed must
   not bypass the checks by switching to a direct Git push (1636-1662).
   Apply that rule to retained `gitOnly` records with a linked PR as well
   (1441-1444). Leave genuinely PR-free Git delivery separate.

On rollout, admit existing eligible drafts in the normal sweep. Before
queue selection, requeue a retained `blocked` record with exactly
`MERGE_REASONS.draft` once under the same guards. Reuse the reset in lines
713-729. A draft awaiting checks now stays in `waiting-checks`, so it
cannot keep resetting its own deadline. Preserve explicit leave-open
decisions and unrelated blocks. A stopped check or conflict uses the existing
retry action after repair. Repeated observations preserve the original
block time. Keep work within the existing due selection and backoff. Reuse
the sweep's indexes and bounded store reads. Add no polling service, full
history scan, synchronous wait or per-card forge request. Keep the
`forge.auto-merge` operation label. No performance gain is claimed.

## What the card says

Use one presentation function for the task face and expanded lane. Its inputs
are the queue state, a bounded reason category and authorized display details.
The queue owns integration even when a seat or a form owns the next answer.
Keep that routing and the current priority of genuine operator questions.

| Observation | First visible text | Second visible text |
| --- | --- | --- |
| Project off | Merge paused | Automatic merging is off |
| Earlier completion | Merge paused | Lane finished before automatic merging was enabled |
| Merged, landing unproven | Done | Omit the merge line |
| Batch reservation | Merge waiting | A batch merge is landing this pull request |
| Batch lease ended, outcome unread | Merge waiting | A batch merge stopped; Delegatus is checking whether it landed |
| Another writer | Merge waiting | Another lane is updating this branch |
| Behind | Updating branch | Bringing in the base branch |
| Active refresh | Resolving conflict | Merger is updating the branch |
| Pending checks | Waiting for checks | Required checks are still running |
| Failed required check | Merge blocked | A required check failed |
| Unresolved conflict | Merge blocked | Conflict with the base branch |
| Dispatch awaiting proof | Merging | Waiting for confirmation |
| Confirmed | Merged | Omit the reason |

* For a completed lane with a PR and no merge record, extract the pure
  admission predicates and project an optional reason code on the public
  pipeline copy before full and summary responses
  (`src/app/api/files/response.ts:1051-1078`, `src/lib/filesReadSummary.ts:10-29`).
  Use the existing scoped rows, cached PR evidence and one setting read per
  project. Distinguish awaiting admission, off, too early, missing review
  evidence and unavailable evidence. Project an already verified outside
  merge as merged. A bare cache state cannot prove the intended target.
  Omit the hint for unrelated, superseded or PR-free work. Never persist a
  synthetic block, start a timer from a render or authorize writes from the
  hint. Old responses still render from `merge`. Refresh the projection when
  the setting, PR evidence or lane changes.
* For queued work use `merge.state`, `reason`, `blockedAt` and the existing
  timestamps. Map known reasons in `forge/mergeReasons.ts:6-41` to short
  English and Ukrainian phrases. Distinguish queue order, check setup,
  a changed head, requested changes, a forge refusal and a closed PR.
  Unknown text gets a safe category. Never interpolate arbitrary forge
  output into the card or tooltip. Put the PR number, lane identifier,
  short revision and relevant check name in the tooltip only. Use bounded
  structured values from the same authorized row. Omit untrusted details.
* Render status, reason, then the owner (Merge queue) and age in `cardState.ts` and
  `CardStateLine.tsx:117-164,181-230` under `src/components/kanban/`.
  Reuse the dot's hover, focus and tap bubble. Keep the phone face a single
  button (`src/components/mobile/MobileKanban.tsx:550-599`). Offer the same
  tooltip in its opened lane. Use the same words in
  `src/components/pipelines/PipelineBlock.tsx:417,493-534,684,1129`.
  Allow the integration text to wrap past the ordinary two-line clamp
  (`kanbanBoard.css:2133-2137`). Show each fact once. Keep a blocked lane
  visible when other completed rows fold (`KanbanCard.tsx:515-526`,
  `MobileTaskScreen.tsx:591`).
  If a higher-priority question leads, keep the separate blocked lane
  visible on the card. Retry and leave-open still target the current owner.

## Build acceptance

Use a disposable local bare repository and temporary clones, the real Git
updater from `forge/baseUpdate.test.ts:44-144`, a fake clock and the forge
ports in `forge/autoMerge.test.ts:104-244`. Reject unexpected commands,
non-fixture remotes and every update-branch call. Isolate state, user
directories and the Viewer endpoint. No test contacts the real remote.

| Exercise | Required result |
| --- | --- |
| Draft A, advanced base B, green old checks, pending then successful U. Restart before push, after push and after ready. Also start with the old draft block. | One normal push of U with parents A and B, no old-head admission, one confirmed ready transition and one merge matching U. The fixture default branch contains the change. |
| Run competing sweeps, retry and refresh handoff. Insert a same-PR or ref-only writer before reservation, during credential preparation and after reservation. Include legacy, fork, comparison, parked, hidden, running publisher and takeover cases. | Exactly one current owner. Zero landings while a writer holds either key. The reverse race defers the claim. An unrelated PR proceeds. A lost merge response causes reads only across restart. |
| Off, pre-enable, off/on during dispatch, rejected review, foreign head, retarget, advancing base, duplicate check names, red, pending, partial, missing, skipped or optional checks. | No unauthorized write or stale success. Verify reason, clock reset, preserved optional notes, conflict handoff once, retry, dismissal and real receipt before task completion under enabled policy. |
| Full and summary cards, no record, queued, updating, blocked, dismissed, merged, mixed lanes and a form. | Localized status precedes the reason. No inline identifiers. Verify tooltip access, folding, action targets and unchanged form priority. |

Update the soft-protection expectation in `forge/autoRefresh.test.ts:336-344`
and the generic draft stop in `forge/autoMerge.test.ts:1082-1084`. Extend
the readiness and switch cases at 1963-2005 and 2177-2200, the real store
and retry cases in `forge/autoMergeStore.test.ts:460-686,803-820,2171-2250`
and the matching #4197 and #4970 cases. At lines 480 and 643-647 of
`autoMergeStore.test.ts`, replace the linked-PR expectation of `gitOnly`
with a forge wait or refusal and keep the unchanged-ref assertions.
Keep unrelated rollup consumers covered by `forge/checkRollup.test.ts:4-9`.

Replace identifier-first expectations in `src/components/kanban/cardState.test.ts:98-132`.
Extend `src/components/pipelines/pipelineBlockModel.test.ts:207-235` and the
existing `merge-states` fixture (`issue1695Evidence.fixture.tsx:1448-1464`).
The existing drivers assert the check name inline. Move that assertion
into the tooltip in `kanbanBoard.browser.test.tsx:19954-19977,20100-20124`
and `src/components/mobile/issue1671Evidence.browser.test.tsx:5671-5751`.
Update the refresh assertions at `kanbanBoard.browser.test.tsx:43389-43413`
and preserve menu actions. Capture English and Ukrainian, light and dark,
at 390 × 844, 1440 × 900 and an intermediate width. Check the phone face
before tapping it. Verify visible text ranges, wrapping, contrast, tap
targets and the open tooltip at scroll boundaries. Keep evidence outside
the checkout.

## Deferred — not currently justified

A second worker or mandatory final stage would duplicate retries and miss
already completed lanes. A prompt alone cannot exclude concurrent writers.
Keep the current queue and its receipts. Defer a board-wide counter, new wake
reason, dependency scheduler and separate conflict cards. The current seat
already receives an unmerged-PR wake (`src/lib/monitor/seatTick.ts:1487`).
Bulk retroactive authorization and changes to dependent task routing stay
with #5033. Identity retry policy stays with #5078. This change grants no
new merge permission and performs no backlog merges during validation.
