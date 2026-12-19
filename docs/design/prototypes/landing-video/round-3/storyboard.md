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

The player lets each caption wrap to the video width. Cue 26 keeps the capital L with its sentence. The wording, timings and source narration are unchanged.

## Claim evidence

Verified on 2026-12-19 against fetched `origin/main` at `c6b2d8306782f32e8a83dc4e46bb09b166c19476`. References below and in Chapter 7 use that snapshot.

| What the visitor sees | Scope and evidence |
| --- | --- |
| Hand the Orchestrator a task; agents build and review it, and save lessons for the next agent in that role. | The Orchestrator splits requests into tasks and pipelines whose stages run roles such as Builder and Reviewer; eligible roles save reusable lessons for later runs. `docs/guide/concepts.md:52-80`, `docs/review-loop.md:3-8`, `src/lib/roles/defaults.ts:298-335`, `src/lib/memory/roleRender.ts:147-151` |
| Agents clear routine merge conflicts; auto-merge updates ready pull requests and a separate Reviewer checks each conflict fix. | With auto-merge enabled, an eligible finished branch can get a direct base update or a separate refresh. The Merger updates the branch. A Reviewer checks the resolution. A change to either side’s behaviour calls for a decision identifying the hunk. `src/lib/forge/autoMerge.ts:1692-1703`, `src/lib/forge/autoMerge.ts:1758-1763`, `src/lib/forge/autoRefresh.ts:15-37`, `src/lib/forge/autoRefresh.ts:116-139` |
| Optional batching (internal note, not on the page; project-chosen procedure). | The project chooses the procedure; batching is not a general install default. Without one, the Merger squash-merges explicit reviewed heads individually. `docs/merge-batch.md:3-8`, `src/lib/roles/defaults.ts:397-401`. In repositories with a batch procedure, conflicts with main leave selection before pair checks, the selected batch runs local checks, and failures can require diagnostic probes and another pass. `docs/merge-batch.md:52-72`, `docs/merge-batch.md:96-101`, `scripts/merge-batch.ts:899-920`, `scripts/merge-batch.ts:1630-1653` |
| A new Reviewer checks every round; optional Codex reviewing Claude; Reviewer sends findings straight to the Builder. | Each review round starts a fresh Reviewer on the current head. Codex reviewing Claude is an option. Both stock roles use Codex. A review loop routes findings to a fix stage. `docs/review-loop.md:3-8`, `docs/review-loop.md:17-28`, `src/lib/pipelines/roles.ts:169-185`, `src/lib/roles/locks.ts:10-12`, `src/lib/roles/defaults.ts:298-305`, `src/lib/roles/defaults.ts:326-329` |
| Auto-merge ships only the commit that passed review and stops if anything else lands on the branch. | The merge queue starts with the last passed commit. It can admit its recorded base update as the new expected tip **before** comparing the live head. A matching tip merges once required checks settle; an unexpected push halts auto-merge. `src/lib/forge/autoMerge.ts:603-611`, `src/lib/forge/autoMerge.ts:1168-1188`, `src/lib/forge/autoMerge.ts:1627-1654`, `src/lib/forge/autoMerge.ts:943-952`, `src/lib/forge/autoMerge.ts:982-995` |
| Review coverage depends on policy (no blanket re-review claim). | A passed final fix can advance without another review. Other policies hold a changed fix for acceptance or recheck it. Explicit acceptances and ordinary graphs without review gates also have admission paths. `docs/review-loop.md:51-63`, `src/lib/pipelines/failEdgeBudget.ts:96-104`, `src/lib/forge/autoMerge.ts:186-231` |
| The Tick watches open tasks without spending tokens and wakes the Orchestrator only when one needs attention. | The routine check reads saved state without a model. No partial-outage guarantee: a missing PR list withholds the unmerged-PR signal, and an unreadable seat registry can fail the entire check without a wake. `src/lib/monitor/seatTick.ts:58-63`, `src/lib/monitor/seatTick.ts:1478-1496`, `src/lib/monitor/seatTick.ts:1739-1754`, `src/lib/monitor/seatTickController.agenda.test.ts:1760-1774` |
| Delegatus picks work back up by itself after restarts and usage limits. | A recorded service restart can trigger a replacement attempt. A provider wait can schedule a retry after a limit resets. Some stalls still need a decision. `src/lib/pipelines/engine.ts:8455-8475`, `src/lib/pipelines/engine.ts:3877-3891`, `src/lib/pipelines/engine.ts:13167-13171`, `src/lib/pipelines/engine.ts:13202-13206` |
| Close the browser mid-run: Delegatus stays running, with nothing to relaunch. | Delegatus must keep running. The Viewer starts the pipeline controller and Tick. The controller polls on its own timer. `docs/guide/getting-started.md:241-247`, `src/lib/viewerInstrumentation.ts:549-550`, `src/lib/viewerInstrumentation.ts:631-637`, `src/lib/pipelines/controller.ts:482-498` |
| Agents remember what you corrected; each agent saves a rule for its role, and the Curator merges repeats and retires outdated rules. | Eligible launches select rules by role and task. Reviewers and verifiers skip automatic memory (`CLEAN_ROLE_IDS`). When due and enabled (enabled by default unless disabled in settings), the Curator merges duplicates and archives stale rules. `docs/guide/memory.md:19-27`, `src/lib/memory/roleLaunch.ts:66-73`, `src/lib/memory/roleLaunch.ts:115-126`, `src/lib/memory/eligibility.ts:11-23`, `src/lib/monitor/seatTickSettings.ts:550-553`, `src/lib/memory/curation/run.ts:101-107`, `src/lib/memory/curation/run.ts:175-183`, `src/lib/memory/curation/apply.ts:241-277` |
| One screen shows what every agent is doing; anything waiting on you gets its own column. | The Board displays active tasks in **In progress** with their pipeline stages and separates blocked items in **Waiting** plus **Needs you**. `docs/guide/concepts.md:20-41`, `docs/guide/getting-started.md:361-362` |
| Start with one real bug in two install commands. | The install commands and project setup lead to the Orchestrator chat. The fix and test are a suggested first request. `docs/guide/getting-started.md:117-125`, `docs/guide/getting-started.md:356-370` |

The sample Board in this prototype shows invoices waiting for a rounding rule and refunds in verification. See [English](../round-2/board-en.svg) and [Ukrainian](../round-2/board-uk.svg).

## Comparison sources

Checked on 2026-12-19. [Claude Code Review](https://code.claude.com/docs/en/code-review#what-a-review-can-access) posts comments and reads the repository during a review. [Claude Code dynamic workflows](https://code.claude.com/docs/en/workflows#resume-after-you-leave-the-session) require a relaunch to resume a run after exiting the session. This comparison concerns those two features. Closing a Delegatus browser tab leaves the running service in place.
