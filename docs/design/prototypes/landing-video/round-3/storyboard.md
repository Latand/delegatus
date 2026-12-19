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

Checked on 2026-12-19 against fetched `origin/main` at `c6b2d8306782f32e8a83dc4e46bb09b166c19476`. Chapter 7 uses the same revision.

| What the visitor sees | Scope and evidence |
| --- | --- |
| A Builder can use an earlier lesson on a different task. | Agents write and review code. A finding can lead to a new rule, a rewrite or no rule. With role memory enabled, a Builder can receive relevant rules at launch. Selection takes the role and task brief into account. Reviewers, verifiers and review gates skip automatic memory. `docs/guide/concepts.md:69-82`, `docs/guide/memory.md:19-27`, `src/lib/memory/roleRender.ts:147-151`, `src/lib/memory/eligibility.ts:11-23`, `src/lib/memory/roleLaunch.ts:66-78`, `src/lib/memory/roleLaunch.ts:115-140` |
| Legatus chooses where to search at 0:21. | In this example the owner delegates the choice and Legatus picks names only. Delegated answers require permission. A new installation starts without Legatus. `docs/guide/interface.md:71-82`, `src/lib/mcp/bindings.ts:9606-9615` |
| The Delegatus project tests compatible pull requests together and isolates failures. | This repository has a batch procedure. A project without one uses individual squash merges for explicit reviewed heads. Selection sets aside conflicts with main before checking pairs. Local checks on a selected batch can isolate reproducible failures and retest the survivors. Inconclusive results can stop attribution. The combined version must pass the required checks before it can merge. `docs/merge-batch.md:3-8`, `src/lib/roles/defaults.ts:397-401`, `scripts/merge-batch.ts:899-920`, `scripts/merge-batch.ts:1630-1653`, `docs/merge-batch.md:262-274`, `docs/merge-batch.md:131-144` |
| Branches can update automatically. A separate Reviewer checks conflict resolutions. | Auto-merge is opt-in. An eligible finished branch can get a direct base update or a refresh. The refresh assigns the Merger and a separate resolution review. A conflict that would change behaviour calls for a decision identifying the affected lines. `docs/guide/concepts.md:118-131`, `src/lib/forge/autoMerge.ts:1692-1703`, `src/lib/forge/autoMerge.ts:1758-1763`, `src/lib/forge/autoRefresh.ts:15-37`, `src/lib/forge/autoRefresh.ts:126-141` |
| Codex can review Claude’s latest changes in a fresh session. | Each review round starts a fresh Reviewer on the current commit. The project can select different engines for the two roles. Both stock roles use Codex. `docs/review-loop.md:3-8`, `docs/review-loop.md:17-28`, `src/lib/pipelines/roles.ts:169-185`, `src/lib/roles/locks.ts:10-12`, `src/lib/roles/defaults.ts:298-305`, `src/lib/roles/defaults.ts:326-329` |
| Unexpected changes stop auto-merge. | The queue starts with the last passed commit. Under the default advance policy a passed final fix can enter without another review. Explicit acceptance and ordinary graphs with no review gate also have admission paths. `docs/review-loop.md:51-63`, `src/lib/pipelines/failEdgeBudget.ts:96-104`, `src/lib/forge/autoMerge.ts:186-231`, `src/lib/forge/autoMerge.ts:603-611` |
| Delegatus checks the exact queued version before merging. | A recorded base update can become the expected commit before comparison. A different live commit blocks that merge. A recognized machine update can lead to a separate refresh review. The merge command also pins the checked commit. `src/lib/forge/autoMerge.ts:1168-1205`, `src/lib/forge/autoMerge.ts:1627-1654`, `src/lib/forge/autoMerge.ts:943-952`, `src/lib/forge/autoMerge.ts:1694-1703`, `src/lib/forge/autoMerge.ts:1941-1948` |
| The Tick checks progress without spending tokens and can wake the Orchestrator for a stall. | The pre-check reads saved state without a model call. The Orchestrator’s response can use tokens. Periodic work and low disk space can also prompt a wake. An unreadable seat registry can prevent one. `src/lib/monitor/seatTick.ts:58-63`, `src/lib/monitor/seatTick.ts:1493-1496`, `src/lib/monitor/seatTick.ts:1533-1543`, `src/lib/monitor/seatTick.ts:1739-1754`, `src/lib/monitor/seatTickController.agenda.test.ts:1760-1774` |
| Interrupted work can resume when Delegatus restarts or a usage limit resets. | A recorded service interruption can trigger a fresh attempt. A usage limit can schedule a retry. An exhausted retry can require a decision. The two commands start Delegatus in the foreground. Launch at login is separate. `src/lib/pipelines/engine.ts:8455-8475`, `src/lib/pipelines/engine.ts:3877-3891`, `src/lib/pipelines/engine.ts:13167-13171`, `src/lib/pipelines/engine.ts:13202-13206`, `docs/guide/getting-started.md:117-145`, `docs/guide/getting-started.md:246-247` |
| The Curator maintains rules for each role. | When curation is enabled and due, the Curator can merge duplicate rules and archive stale ones. `src/lib/monitor/seatTickSettings.ts:550-553`, `src/lib/memory/curation/run.ts:101-107`, `src/lib/memory/curation/run.ts:175-183`, `src/lib/memory/curation/apply.ts:241-277` |
| The Board shows what is holding up work. | In the [English](../round-2/board-en.svg) and [Ukrainian](../round-2/board-uk.svg) examples, refund tests are running. Invoices await a rounding rule from finance. Both waiting cards depend on outside replies. The Board groups cards by status and counts items needing the user within columns. Legatus has a separate decisions list. `docs/guide/concepts.md:25-40`, `src/components/kanban/kanbanModel.ts:1086-1095`, `src/components/legatus/LegatusScreen.tsx:81-87` |
| Start with a reproducible bug. | The commands use Bun to install and launch Delegatus. The suggested first request assumes a configured project and coding agent. `docs/guide/getting-started.md:9-13`, `docs/guide/getting-started.md:32-40`, `docs/guide/getting-started.md:117-125`, `docs/guide/getting-started.md:356-370` |

## Comparison sources

Checked on 2026-12-19. The comparison covers what happens when a review finds a problem. In the Delegatus review loop, findings go to a Builder for repair (`docs/review-loop.md:17-28`). [Claude Code Review](https://code.claude.com/docs/en/code-review#what-a-review-can-access) has read-only repository access during the review and posts comments on the pull request.
