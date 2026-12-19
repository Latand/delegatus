# Film storyboard · round 3

Open [English](film.html) or [Українська](film-uk.html) at 1440 × 900. The local player looks for `media/film-en.mp4` or `media/film-uk.mp4`. If absent, press Play and choose the corresponding round 3 cut. The chapter list and transcript work offline without media.

## Chapter 7

The 18-second epilogue begins after the report, at 80.750 s in English and 80.550 s in Ukrainian. The report gives the operator something to correct. Closing the first task before the next one makes the change of Builder clear and leaves the review, Tick and report together. A wipe from the original map leads back to the failed search. Two notes enter one notebook. Only the matching note travels to the next Builder.

| Seconds in preview | Action | English narration and captions | Український текст і субтитри |
| --- | --- | --- | --- |
| 0.40–3.10 | The failed Lamp query jolts. | A capital letter broke the search. | Через велику літеру пошук не спрацював. |
| 3.15–6.15 | The Builder saves a case check. | After the fix, the Builder saves a rule. | Після виправлення Розробник зберігає правило. |
| 6.25–8.95 | A correction reaches the Orchestrator. | You ask for the test count in the report. | Ви просите вказати у звіті кількість тестів. |
| 9.00–11.60 | The report rule lands below the search rule. | The Orchestrator saves that lesson too. | Оркестратор теж записує урок. |
| 11.70–14.90 | The saved search check loads before typing. | A new Builder starts with the search rule. | Інший Розробник уже має правило для пошуку. |
| 15.00–17.90 | A report filter finds three matches for both draft and Draft. | Both spellings find the same reports. | Обидва запити знаходять ті самі звіти. |

The muted previews are `01-learning-en.mp4` and `02-learning-uk.mp4`. The strips are `03-stills-en.png` and `04-stills-uk.png`. Media stays outside Git. The example shows agents choosing reusable lessons. A finding can also justify a rewrite or no rule (`src/lib/memory/roleRender.ts:147-151`). Corrections have their own instruction and record (`src/lib/roles/defaults.ts:41`, `src/lib/memory/roleStore.ts:556`).

## Claim evidence

Checked against fetched `origin/main` at `6ee47648e36419b71e63ede65e56e3650b7a7270` on 2026-12-19. Line numbers refer to that snapshot.

| Page claim and limit | Evidence |
| --- | --- |
| The merger compares each pair of candidates that merge cleanly with main and rechecks the batch before landing. | `scripts/merge-batch.ts:908-920`, `scripts/merge-batch.ts:1985-2002` |
| One optional local run can cover a batch. A failing check can trigger bisection or diagnostic probes and another run. | `CHANGELOG.md:132-133`, `scripts/merge-batch.ts:1634-1653`, `scripts/merge-batch.ts:1153-1169`, `scripts/merge-batch.ts:1547-1550` |
| Auto-merge can update a stale branch directly. Conflicts and eligible unresolved updates can launch a separate refresh. | `src/lib/forge/autoMerge.ts:1692-1703`, `src/lib/forge/autoMerge.ts:1758-1763`, `src/lib/forge/autoMerge.ts:2097-2100`, `src/lib/forge/autoRefresh.ts:15-37` |
| The Merger merges the base. A Reviewer checks the resolution. A change of behaviour calls for a decision naming the file, line and hunk. | `src/lib/forge/autoRefresh.ts:116-139`, `docs/design/auto-refresh-conflicting-prs.md:23-27` |
| A new Reviewer sees the current commit without earlier chats. Cross-model review is configurable. Both stock roles use Codex. | `docs/review-loop.md:3-8`, `docs/review-loop.md:22-31`, `src/lib/roles/registry.ts:245-256`, `src/lib/roles/defaults.ts:298-305`, `src/lib/roles/defaults.ts:326-329` |
| The queue starts with the last passed commit and blocks unexpected head changes. Eligible final fixes, accepted heads and some graphs without reviews can enter. | `src/lib/forge/autoMerge.ts:603-611`, `src/lib/forge/autoMerge.ts:943-952`, `src/lib/forge/autoMerge.ts:186-231` |
| Three rounds by default, up to nine. Advance can take a passed final fix without another review. Other policies hold a changed fix for approval or recheck and park on failure. | `src/lib/reviewHistory/limits.ts:3`, `src/lib/pipelines/limits.ts:20-21`, `src/lib/pipelines/failEdgeBudget.ts:97`, `docs/review-loop.md:37-63`, `CHANGELOG.md:126-131` |
| The Tick checks saved state without a model. There are 23 reason types. A missing source withholds dependent reasons. | `src/lib/monitor/types.ts:238-262`, `src/lib/monitor/seatTick.ts:58-63`, `src/lib/monitor/seatTick.ts:1478-1495`, `src/lib/monitor/seatTick.ts:1741-1754` |
| A recorded restart can give a stage a new attempt in its worktree. A saved limit can schedule a retry after reset. | `src/lib/pipelines/engine.ts:8455-8475`, `src/lib/pipelines/durableEvidence.ts:416-418`, `src/lib/pipelines/engine.ts:3877-3896`, `src/lib/pipelines/engine.ts:13167-13170`, `src/lib/pipelines/engine.ts:13202-13206` |
| Optional context handoff defaults to half a known window and waits for a safe point. | `src/lib/orchestrator/contextPolicy.ts:20`, `src/lib/monitor/seatTickSettings.ts:122`, `src/lib/monitor/seatAutoRotation.ts:114-129`, `src/lib/monitor/seatAutoRotation.ts:266-270` |
| Rules can apply to a role, project or machine. Eligible starts select rules. Reviewers and verifiers skip automatic memory. | `docs/guide/memory.md:19-27`, `src/lib/memory/roleLaunch.ts:66-73`, `src/lib/memory/roleLaunch.ts:115-126`, `src/lib/memory/eligibility.ts:11-23` |
| A scheduled Curator merges and archives rules. Undo can skip later edits. | `src/lib/memory/curation/run.ts:101-107`, `src/lib/memory/curation/run.ts:179-183`, `src/lib/memory/curation/apply.ts:241-258`, `src/lib/memory/curation/apply.ts:439-449`, `src/lib/memory/curation/apply.ts:485-504` |
| Imports can include Claude and Codex notes. Form answers can become preferences for Legatus. | `src/lib/memory/importController.ts:29-33`, `src/lib/memory/importCandidates.ts:51-53`, `src/lib/memory/curation/decisionEvidence.ts:41-55`, `src/lib/memory/curation/apply.ts:181-193` |

## Comparison sources

Claude Code documentation, checked 2026-12-19. The comparison follows the same four rows. Projects, *See what needs you in Overview* describes the Landing group. Code Review, *What a review can access* describes read-only repository access and comments. Dynamic workflows, *Resume after you leave the session* explains relaunch. Memory, *Auto memory* gives the startup limit of 200 lines or 25 KB of the index. Topic files can hold additional notes.
