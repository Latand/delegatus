# Seat change feed: every change in a seat's scope rides the tick

Status: design for review, revised after review round 1 (of 3). No product
code changes with it. §12 maps each round-1 finding to the section that
resolves it.

## Originating requirement

Source: the operator's voice message in this repository's project seat chat,
2026-11-30 08:41 UTC (the seat conversation's transcript; private). This public
document paraphrases it.

The seat has to remember which tools to call to find out what is new. It calls
them all the time, or not at all, or forgets. Its picture of decisions and of
the issues that arrive (or fail to arrive) then goes stale, and it has to hunt
for news by itself. The operator wants a deterministic system, since the tool
calls are the same every time: the Delegatus orchestrator, and later Legatus,
should receive with each tick the list of changes in the work they handle. They
should not have to poll. Changes are pushed and the seat simply waits for them;
when it wants more detail, it reads further itself. First research,
architecture and three review rounds.

Pinned acceptance for this lane: (1) an inventory of every change source with
its code path and whether it is journaled; (2) a feed model: event, key, order,
scope, cursor, acknowledgement, idempotency, durability, size and privacy;
(3) delivery on the existing tick, immediate versus batched, and how a seat asks
for more; (4) how the same feed serves Legatus; (5) migration slices with
acceptance and cost, measured from recorded wakes; (6) risks and alternatives.
Every claim about code cites `file:line`; every number says whether it was
measured or inferred.

## Decision in one paragraph

The tick already reads, at every check, almost every durable record a seat
needs, and it already has the hard parts of a feed: a landing that credits only
complete lines visibly present in the frozen wake
(`src/lib/monitor/seatTick.ts:2580-2600`), a landing transaction that can write
a second collection of the same database atomically
(`src/lib/state/sqliteStateStore.ts:3070-3076`), cursors that seal on first
use, catch-up after outages and source-gap reporting. What it lacks is
coverage: it tells the seat what is *owed* and says nothing about most of what
*changed*. The design adds one projection with two classes of record. A
**transition** (a deployment's outcome, a stage attempt's verdict, a decision
round's end, a pull request's merge) is its own keyed entity and is never
folded into a later one. A **standing fact** (a task's priority, a lane's
state, an account's capacity band) is compared with the value last shown, and
intermediate values coalesce, with an "edited and restored" marker where the
record proves an edit happened. Each change is credited per field, only for the
fields a delivered line carried, inside the landing's own transaction. Pending
changes drain oldest first with guaranteed progress. Recipient rules decide per
source what a project may see, and free text is minimised before anything is
stored. The forge sweep gains one bounded issue read with a completeness proof;
the task command records who changed each field. Everything else is read from
objects the check already holds. The existing reasons keep deciding when a seat
wakes; one added reason, `changes`, covers pending changes. The seat contract
drops its routine board pass only for sources the wake declares covered.

## 1. Evidence base

Code was read at `1c128094f9` (main at stage start) on 2026-11-30 between 08:45
and 09:35 UTC; PR #4535 was read at its head `283350e0` on 2026-11-30. Records
were read read-only: the seat's own transcripts (JSONL), `state.sqlite` opened
with `readonly: true`, and the `deployment_status` tool. Round-0 probe scripts
and their aggregate outputs are in this lane's evidence folder
(`$LLV_EVIDENCE_DIR`, `seat-change-feed/`); round-1 probes ran from the stage's
scratch directory. None wrote to live state.

**Earlier answers.** `search_transcripts` (project-scoped and unscoped, English
and Russian phrasings) found the operator's request and the seat's plan for this
lane, and no earlier change-feed design. `search_memory` returned nothing. The
related designs are the seat tick catch-up (`docs/design/seat-tick-catch-up.md`),
inbox coalescing (`docs/design/seat-inbox-coalescing.md`), the waiting and
overdue task pages (`docs/design/seat-tick-waiting-overdue-forms.md`), the idle
wake analysis (`docs/design/seat-tick-idle-analysis.md`), the lifecycle relay
digest (`src/lib/lifecycle/digest.ts:10`), the linked-boards task feed
(`src/lib/tasks/store.ts:1654`) and the Legatus build plan
(`docs/design/legatus/build-plan.md`). Open PR #4535 (Legatus seat, own tick and
event wakes) touches the same files; §6 and §7.6 account for it.

### 1.1 Recorded wakes and checks

All rows are **measured** unless marked inferred.

**Recorded wakes.** The 23 most recent transcripts of this project's seat that
contain a wake (Claude engine, 180 MB), 2026-11-20 19:18 to 2026-11-30 08:42
UTC. A wake is a user message starting `Seat tick —`; a wake turn runs to the
next user prompt.

| Quantity | Value |
|---|---|
| Wakes | 1,059 (4.6 per hour) |
| Wake text, characters | median 4,250; p90 5,306; max 26,405 |
| Wake text, UTF-8 bytes | median 5,190; p90 6,458 |
| Prompt tokens a wake added (provider-reported prompt delta minus the previous answer's output; includes harness attachments) | median 1,935; p90 2,410; max 12,736 (n = 1,058) |
| Context when the wake arrived (prompt tokens of the first call) | median 503,666; p90 721,791 |
| Model calls per wake turn | median 3; p90 9; total 5,107 |
| Cache-read tokens per wake turn | median 1,714,784; p90 4,367,603 |
| Prompt tokens across all calls in wake turns | 2,327,711,969 |
| Calls whose tool uses were all reads | 1,270 calls (24.9 %), 509 M prompt tokens (21.9 %) |
| Calls whose tool uses were all *sweeps* (`list_pipelines`, `list_tasks`, `agent_activity`, `deployment_status`, `account_limits`, `board_snapshot`, `operator_snapshot`, `lifecycle_events`, `agent_fleet`, `list_conversations`, `resources`, `read_prototype_review`) | 378 calls (7.4 %), 157 M prompt tokens (6.7 %); median context of such a call 390,957 |
| Read and poll tool calls | 2,117 of 6,444 tool calls (32.9 %); per wake median 1, p90 5 |
| Most frequent sweep shapes | `list_pipelines` by `ids` 200 calls in four argument shapes; `list_tasks` by `query` 74; `deployment_status` 48; `agent_activity` by conversation 67 |
| Sweep tool result text | `list_pipelines` 1.83 M chars, `list_tasks` 0.81 M, `agent_activity` 0.16 M, `deployment_status` 0.05 M: about 2,690 chars per wake |
| Other polling | `gh pr view` 99, `gh run view` 27, `gh api repos` 17, `conversation_messages` 102, `get_pipeline` 658, `get_task` 282 |
| Wake lines repeated verbatim from the previous wake (digits normalised) | 59.6 % of lines, 53.6 % of characters (1,037 consecutive pairs) |
| Largest wake sections over the window | «Waiting on seat» roster 767,570 chars; Items 735,039; task page 690,951; seat notes 522,412; «Why you were woken» 430,962; autonomy overlay 212,439; worker limit 204,834 |
| Pushed messages besides wakes | 228 spawn completion notices (median 1,674 chars); 67 relay messages (median 922); 122 other prompts, mostly operator chat (median 770) |

**Tick checks** (`seat_tick_runs`, 2026-11-29 08:01 to 2026-11-30 08:51 UTC):
5,365 checks over 19 projects (quiet 2,664, no-seat 1,626, error 315, refused
271, wake 280, landed 209). This project: 398 checks (wake 185, landed 127,
error 86). Elapsed per check for this project: wake p50 48.3 s, p90 65.3 s;
landed p50 49.4 s; error p50 75.0 s. Process CPU during a check is recorded
(`src/lib/monitor/seatTickTiming.ts:8-9`) but includes every other Viewer task
running meanwhile, so it bounds the tick's own cost from above and says
nothing finer (p50 63 s for wake checks).

**Lifecycle journal** (`lifecycle` collection): 2,000 events retained, spanning
91.1 h (2026-11-26 13:38 to 2026-11-30 08:47 UTC), 76 % of them this project's.
No `deploy_*` and no `delivery_*` event exists in the retained window.

**Change log retention.** `state_changes` keeps 1,024 revisions per collection
(`src/lib/state/sqliteStateStore.ts:161`). Over a 9.2-minute sample (08:48:54 to
08:58:06 UTC) `tasks` advanced 41 revisions and `pipelines` 160, which puts
their retention near 3.8 h and 1.0 h. A short sample: read it as an order of
magnitude.

### 1.2 Scope sizes, wake rates per project, deployment spacing

Added for round 1. All **measured** from read-only reads unless marked.

| Quantity | Value |
|---|---|
| Checks per project, `seat_tick_runs` rows from 2026-11-29 11:00 to 2026-11-30 09:23 UTC (22.4 h) | 20 projects checked; 6 had only no-seat checks; of the 14 seated, 4 landed wakes (this project 117, others 60, 14 and 7) and 10 landed none |
| Open (not done) tasks per project, `tasks` rows read 2026-11-30 09:25 UTC | largest five 322, 284 (this project), 159, 107, 62; no task carried `runsOn` |
| Lanes in the hot pipeline store | 303; open 106 (paused 41, running 9, needs_decision 56); this project 75 |
| Forge cache | 8 repositories; cached pull requests per repository up to 3,129; open ones up to 67 |
| Stored proposal issue pages | 6 pages holding 40, 40, 4, 40, 0 and 18 issues: three at the 40-issue cap |
| Deployments, the 100 newest from `deployment_status` (settled 2026-11-02 00:54 to 2026-11-30 03:02 UTC) | 3 consecutive settlements less than 5 minutes apart (2.3, 3.4 and 3.7 min); 7 less than 15 minutes apart, 3 of them a failed or rolled-back deployment followed by a success |
| Entities a feed would cover for this project | about 650 (284 tasks, 75 lanes, up to 67 open pull requests, recent issues, forms, deployments, accounts): **inferred** from the rows above |

The deployment spacing is the evidence behind the round-1 premise finding: a
reader of only the newest deployment misses the earlier outcome of each close
pair, and one check interval (5 minutes) or one failed check (75 s p50, 86 of
398 checks for this project) is enough to fall between them.

## 2. Inventory: what a seat must notice and how it learns of it today

«Push» means the change reaches the seat without a tool call: a wake item or
reason, or a message of its own. «Poll» means the seat must call a tool.
«Journaled» means an ordered, durable record with an identity a cursor could
read; «row only» means the current state is durable but its history is not.

| # | Source | How the seat learns of it today | Code path | Journaled? |
|---|---|---|---|---|
| 1 | Decision form answered or skipped | **Push**: the delivery worker sends the decision text to the project's seat as a message, with retries; exhausted deliveries join the wake agenda. A skip is delivered as «Skipped by the operator … do not ask again». | `src/lib/prototypeReview/deliveryWorker.ts:12-25`; recipient `src/lib/prototypeReview/decision.ts:336`; skip text `decision.ts:74`, `:80` | Row only: rounds live in task rows (`prototypeReviews`) and the `seat-decisions` collection (`src/lib/prototypeReview/seatRounds.ts:19-20`) |
| 2 | Decision form opened, withdrawn, gone stale | **Partly push**: a wake page names up to 8 open forms in 750 chars, cycling with a cursor, and marks a stale one `STALE` with its codes (`src/lib/monitor/seatTickForms.ts:5-33`). The open set and its staleness come from the routed agenda read, unbounded, with full evidence (`src/lib/filesResponse.worker.ts:192-194`); the stale codes are `task-done`, `later-round-decided` and `lane-moved-past` (`src/lib/attention/needsYouProjection.ts:80-136`). A withdrawal is an attention dismissal record (`src/lib/prototypeReview/read.ts:26`) and shows only as a row missing from a later page | as left | Row only |
| 3 | Prototype rounds: critic and publication | **Partly push**: through the lane's stage outcome (`own-lane-settled`). The round records its critic pass (`src/lib/prototypeReview/types.ts:130`; outcome `passed`, `fixed` or `skipped-by-operator`, `src/lib/prototypeReview/criticGate.ts:5-12`) and its Telegram publication receipt (`types.ts:136`, `:147-154`); no wake reads either | `src/lib/monitor/types.ts:205-207` | Row only |
| 4 | Lane and stage events | **Push** for terminal high-signal events of open lanes (`lane-event`), settled stages of the seat's own lanes (`own-lane-settled`) and stalls; **nothing** for routine progress (stage started, repair ready, resumed), which a check seals past silently. The seat polls `list_pipelines` by ids (200 calls measured) | `src/lib/monitor/seatTick.ts:341-354`, `:361`; `src/lib/monitor/types.ts:185-207` | Yes: lifecycle journal, projected from pipeline records (`src/lib/lifecycle/projector.ts:10-18`); the tick projects pipelines only (`src/lib/monitor/seatTickSources.ts:914`); 2,000 events across all projects (`src/lib/lifecycle/journal.ts:56`). Every attempt stays in the lane record |
| 5 | Pull request merged | **Push**: `pipeline_merged` stays owed until a wake names it | `src/lib/lifecycle/vocabulary.ts:61-64`; `src/lib/monitor/seatTick.ts:337-354` | Yes (lifecycle) |
| 6 | Pull request left open by a finished lane; merge runner blocked | **Push** (`unmerged-pr`, `mergeBlocked`) | `src/lib/monitor/types.ts:704-720` | Row only (forge cache, pipeline `merge`) |
| 7 | Pull request checks | **Partly push** for lanes in the merge queue: the runner reads the PR's checks every 60 s (`src/lib/forge/autoMerge.ts:61`) and records `merge.state`, the blocking check in `merge.reason` and `optionalFailedChecks` (`src/lib/forge/autoMerge.ts:540-583`; fields `src/lib/pipelines/types.ts:1516-1538`); optional red checks become a wake signal (`src/lib/monitor/seatTickSources.ts:1660-1667`) and a block reaches the seat as `mergeBlocked`. **Poll** for everything else: `gh pr view` and `gh run view` (126 calls measured). `pipeline_checks` is no reader: it configures where a lane's checks execute (`src/lib/mcp/bindings.ts:9599-9603`; `src/app/api/pipelines/[id]/checks/route.ts:25-41`) | as left | Row only (lane `merge`) for queued lanes; nothing for other pull requests |
| 8 | Pull request opened outside any lane (contributors) | **Nothing**. The sweep keeps every pull request of a swept repository with a completeness proof (a page sorted by update that reaches back to the previous sweep, `src/lib/forge/sweep.ts:231-250`), but drops `updatedAt` when it stores a row (`sweep.ts:302-305`), and the repository view offers lookups by number and head only, with no way to list them (`src/lib/forge/workLinks.ts:97-110`). In the measured window the seat learned of four external pull requests from a relayed chat message | `src/lib/forge/sweep.ts:14-24` | Row only (forge cache) |
| 9 | GitHub issue opened, labelled, commented | **Nothing as a change.** Each sweep of a seated repository *replaces* one page of the 40 newest open issues (`src/lib/forge/sweep.ts:349-358`, cap `src/lib/forge/cache.ts:46`); a wake shows it only on a proposal or `autonomy-idle` wake. A label or comment on an open issue outside that page is invisible, and an issue pushed off the page by newer ones looks the same as one closed. Three of six stored pages are at the cap (§1.2) | `src/lib/forge/sweep.ts:352`; `src/lib/forge/cache.ts:49`; `src/lib/monitor/seatTickController.ts:1712-1714`, `:2472-2476`, `:2991-2998` | No |
| 10 | Task changes by others (operator, maintainer, other agents, linked boards) | **Partly push**: unstarted, overdue and waiting tasks appear on reminder pages; an edit is announced only when it creates a reminder. A title, priority or due-date change, a cleared hold or a status the operator moved is otherwise never named. The seat polls `list_tasks` and `get_task` (450 calls measured). Maintenance runs announce counts | `src/lib/monitor/seatTickReminders.ts:166`; `src/lib/monitor/types.ts:213` | Row only: «Board tasks keep no status history» (`src/lib/bridge/taskChanges.ts:14`). Every transport writes through `patchTask` (`src/lib/tasks/commands.ts:638`): the operator route passes `actor: "operator"` (`src/app/api/tasks/[id]/route.ts:66`), the MCP tool `actor: "agent"` with the caller's conversation (`src/lib/mcp/bindings.ts:2568`), internal callers nothing (for example `src/lib/forge/autoMerge.ts:2207`, `src/lib/cleaner/run.ts:56`). Status, hold, due date and note record an author; a hold cleared with `null` keeps none (`src/lib/tasks/hold.ts:36-37`), and priority keeps none (`src/lib/tasks/commands.ts:843-846`) |
| 11 | Worker asks, permission requests | **Push** (`worker-ask`, `permission-request`) | `src/lib/monitor/types.ts:215-224`; source `src/lib/monitor/seatTickSources.ts:883` | Row only (attention, operator asks) |
| 12 | Agent problem reports | **Push** as wake signals, read in full through `seat_tick_settings problemId` | `src/lib/memory/roleProblems.ts:97`; `src/lib/monitor/seatTickSources.ts:834` | Row only (role memory store) |
| 13 | Spawned children finished | **Push**: «Agent finished» notices (228 measured) and `child-terminal` | `src/lib/spawnNotice/sweep.ts:141`; `src/lib/monitor/types.ts:202-204` | Child ledgers (`seat-tick-v3`) |
| 14 | Messages from other projects' seats | **Push**: delivered as a message; a seat's cross-project writes are refused and must go this way | `src/lib/mcp/bindings.ts:6320`; refusal `:2170-2211` | Delivery receipts |
| 15 | Bridge directives (voice gateway) | **Push**: ordinary `send_message` with derived idempotent ids | `src/lib/bridge/directive.ts:3-15`; `src/lib/voiceCompanion/admission.ts:63` | Delivery receipts |
| 16 | Operator chat and relayed Telegram | **Push** as messages | `src/lib/orchestrator/relay.ts:131-142` | Delivery receipts |
| 17 | Deploys and releases | **Push** only for deploys the seat started (`deploy-settled`), automatic releases (`release-settled`, `release-blocked`), and a signal when the *latest* deployment ended other than `succeeded` (`src/lib/monitor/seatTickSources.ts:1669-1681`). An operator deploy that succeeds is never announced, and a failure followed within one check by a success is never seen (§1.2). The seat polls `deployment_status` (50 calls measured) | `src/lib/monitor/types.ts:208-214`; `src/lib/monitor/seatTickSources.ts:1291`, `:1766` | Deployment ledger: one row per deployment, read newest first (`src/lib/runtime/deploymentLedger.ts:123-143`), checkout deployments included (`:128`, `:143`). `deploy_*` lifecycle events are projected only when some caller runs `lifecycle_events` (`src/lib/mcp/bindings.ts:7985-7989`), carry only the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`), and the tick's event read filters by project (`src/lib/monitor/seatTickSources.ts:1943-1946`, `src/lib/lifecycle/journal.ts:724`); none exist in the retained window |
| 18 | Account and limit changes | **Nothing**, except the seat's own quota and credential incidents and lane pauses whose `account-usage` condition became true | `src/lib/monitor/seatQuotaRecovery.ts`; `src/lib/monitor/seatAuthIncident.ts`; `src/lib/monitor/seatTickSources.ts:1326-1346` | Quota observations in the registry; `limits_history` samples. Which accounts a project may use: `allowedAccountIdsForProject` (`src/lib/accounts/projectBindings.ts:440-453`) |
| 19 | Seat-tick setting changes | **Partly push**: operator instructions in full on every wake; the monitor note and the autonomy and Turbo overlays when they changed; on/off, cadence, auto-rotation, maintenance, curation and release settings only on the board card | `src/lib/monitor/report.ts:314`; `src/lib/monitor/types.ts:1345-1349`; fields `src/lib/monitor/seatTickSettings.ts:102-142` | Row with author (`setBy`, kinds `manager`, `agent`, `gateway`, `unidentified`, `src/lib/monitor/seatTickSettings.ts:79-92`) and autonomy and Turbo history |
| 20 | Disk and memory pressure, self-update, cleaner, maintenance | **Push** (signals and reasons) | `src/lib/monitor/types.ts:213`, `:225-229`; `src/lib/monitor/seatTickSources.ts:1752-1789` | Row only |

**The pattern.** Messages (rows 1, 13–16) are already pushed, durably and
idempotently. Owed outcomes (rows 4–6, 11–13, 17, 20) are already pushed by
reasons. The gap is every change that is neither a message nor an obligation:
rows 2, 3, 4 (routine), 7–10, 17 (others' deploys), 18 and 19. Those are
exactly the rows behind the measured polling.

Every reason kind the tick has today (`src/lib/monitor/types.ts:231-250`)
stays a reason. The feed adds content to wakes and one reason (§5.2); it
replaces no reason.

## 3. What the design builds on

- **Gathered sources.** A check loads the project's tasks and pipelines once
  (`prepareSeatTickProjection`, `src/lib/monitor/seatTickSources.ts:3256`), the
  forge cache view (`:2075`, `:3357`), the latest deployment (`:1678`), quota
  observations for paused lanes (`:1326-1346`), and the routed agenda with every
  open decision form and its stale evidence (`:3574-3589`). The feed's facts
  come from these objects plus four reads named per source in §4.3: the newest
  20 deployments (already read for Viewer projects, `:924-926`), the decision
  rounds of in-scope tasks and seat rounds, quota observations of the project's
  accounts, and the feed's own rows. A check starts no subprocess and no network
  call; the one new network read (issues, §4.3) runs in the forge sweep.
- **Visible-line credit.** `visibleAgendaVersions` credits a frozen bullet only
  when its complete line is present in the frozen wake text
  (`src/lib/monitor/seatTick.ts:2580-2600`); `acknowledgmentLines` binds each
  credit to its line (`src/lib/monitor/types.ts:938-941`).
- **One landing transaction.** `settle` ends the outstanding wake inside one
  bounded patch, only while the wake still carries the expected key and
  dispatch token (`src/lib/monitor/seatTickAccounting.ts:830-866`, transaction
  `:326-335`). The store lets that patch write a companion collection of the
  same database under both leases (`src/lib/state/sqliteStateStore.ts:3070-3076`)
  and checks write authority inside the transaction (`:3088`), which refuses
  writes during a release handoff (`:365-368`).
- **Retirement.** A wake retired for a replaced seat moves to `retiredWakes`
  and its settlement credits nothing (`src/lib/monitor/seatTickAccounting.ts:773-824`).
- **Cursors that seal on first use** (`src/lib/monitor/seatTickSources.ts:1934-1942`).
- **Catch-up after outages** with a compact manifest and a separate transport
  budget (`docs/design/seat-tick-catch-up.md`, `src/lib/monitor/report.ts:427-430`).
- **Source gaps.** A failed source withholds only the reasons that rest on it
  and the wake names the gap (`src/lib/monitor/seatTick.ts:92-102`).
- **Project succession.** A key change copies tick settings and state to the
  new key when it has none (`src/lib/monitor/seatTickController.ts:3044-3062`).
- **The monitor redactor** removes secrets, emails and paths
  (`src/lib/monitor/redact.ts:38`, `:45-57`); `redactBounded` redacts before it
  bounds (`:59`), and the wake redacts the whole text before it truncates
  (`src/lib/monitor/report.ts:150-156`).
- **House style: projection from durable records.** The lifecycle projector
  derives its events from records the Viewer already keeps, so no mutation site
  has to remember to emit one (`src/lib/lifecycle/projector.ts:10-18`).

## 4. Model

### 4.1 Scope and recipient policy

A project seat's scope is its canonical project. Each source has its own
admission rule, applied when the facts are built, before anything is stored.
The cross-project *write* guard (`src/lib/mcp/bindings.ts:2170-2211`) governs
three tools and is no read authority; the feed relies on none of it.

| Source | Admitted for project P when | Never admitted |
|---|---|---|
| Tasks | `canonicalProject(task.project) === P` | a task that runs on another linked machine (`runsOn`, `src/lib/monitor/types.ts:661-663`): no row, no line |
| Lanes | the lane's project folds to P | — |
| Decision rounds | a round of an admitted task, or a seat round of P (`seat-decisions`, `src/lib/prototypeReview/seatRounds.ts:19-20`) | a round another installation owns (`prototypeReviewReplica`) |
| Pull requests and issues | the forge repository of P (`taskRepository({ project })`, as the sweep's demand uses it, `src/lib/forge/sweep.ts:137-138`) | a project with no repository has none |
| Deployments | P is one of the Viewer's own projects (`viewerOwnProjectKeys`, `src/lib/monitor/seatTickSources.ts:961-965`), the gate the deploy snapshots already use (`:924-926`) | every other project: the ledger is installation-wide (`src/lib/runtime/deploymentLedger.ts:191-206`) |
| Settings | P's own row | — |
| Accounts | `allowedAccountIdsForProject(P, engine)` returns a list (explicit bindings, intersected with the workspace default, or the workspace default alone, `src/lib/accounts/projectBindings.ts:440-453`): one entity per listed account | when it returns `null`, no account id enters the feed; one entity per engine carries only «some account can take work» or «none can», the same disclosure as `hiddenAccountsSelectionRefusal` (`projectBindings.ts:540-551`) |

Children stay with their existing ledger (`seat-tick-v3`); the feed does not
list them.

### 4.2 Transitions that persist and facts that coalesce

The round-1 review showed that a net difference of current rows loses
outcomes: let deployment A fail and B succeed between two checks and a reader
of the newest deployment sees only B. Each kind of record is therefore assigned
to one of two classes, with the reason for every loss boundary.

**Transitions: one entity per occurrence, never folded into a later one.**

| Transition | Entity key | Source and why it is complete | Bound and its gap |
|---|---|---|---|
| A deployment settled | `deploy:<deploymentId>` | every terminal deployment among the 20 newest (`ledgerDeployments(20)`, `src/lib/runtime/deploymentLedger.ts:123-143`), settled after the feed's deploy cursor (meta row, §4.6) | more than 20 settling between two successful checks; measured at most 2 within 5 minutes (§1.2). Detected when the oldest of the 20 settled after the cursor: the wake names «deployments before <time> not read» |
| A stage attempt ended | `attempt:<lane>/<stage>/<n>` | the lane record keeps every attempt of every run; open lanes are in the hot store the check already loads | a lane archived between two checks: its terminal event stays owed through the lifecycle journal (`src/lib/monitor/seatTick.ts:341-354`) |
| A decision round ended (answered, skipped, rejected, withdrawn) | `form:<roundId>` | the round record (`decision`, `src/lib/prototypeReview/types.ts:72`, `:133`) and the dismissal record (`src/lib/prototypeReview/read.ts:26`); each round has its own key, so a round answered and its successor published are two entities | a round evicted from storage before any check saw it ended (`SEAT_ROUNDS_LIMIT`, `seatRounds.ts:22`): the eviction history names it, and the wake counts it |
| A pull request merged or closed | `pr:<number>` terminal state | forge cache rows, complete by the sweep's overlap proof (`src/lib/forge/sweep.ts:231-250`) | the repository's PR read unproven (`completeSince` reset): a gap line with the age |
| An issue opened or closed | `issue:<number>` state | the new issue read (§4.3) with the same overlap proof | the issue read unproven: a gap line with the window |

**Standing facts: compared with the value last shown; intermediate values
coalesce.** These are task fields, a lane's state and cursor, a pull request's
head, title and draft flag, an issue's labels and title, a round's staleness,
critic and publication state, settings and account bands. The reason for each
loss boundary: the seat acts on the current value, and an intermediate value
of these fields asks for no action the current one does not. The loss is still
made visible where the record allows it:

- **Edited and restored.** `patchTask` records, per changed field, who changed
  it and when (§4.4). A field whose last edit is newer than the value last shown
  while the value equals it renders as «priority edited and restored (operator,
  10:41)». This covers task status, hold, due date, priority, acceptance and
  title. Settings carry `updatedAt` (`src/lib/monitor/seatTickSettings.ts:140`)
  and get the same marker.
- **Folded counts.** Lane state changes between checks are folded into the
  attempt transitions above, which carry the outcome.
- **No marker.** Pull request heads, issue labels and titles, and account
  bands keep no edit history the feed can read; an intermediate value there is
  lost by design and the line shows the net difference.

### 4.3 Entities, facts and sources

A fact vector holds only fields a seat decides on. Volatile fields that move
with every heartbeat (liveness, progress estimates, token counts, the merge
runner's «waiting for …» list) stay out, so a check with no meaningful change
yields no line.

| Kind | Facts stored (minimised, §4.10) | Author source | Source time |
|---|---|---|---|
| task | status; hold kind, note hash, `until`; due date; priority; accepted (`chosen`); title hash; open lane count | per-field provenance (§4.4) | the field's own edit instant |
| lane | state; cursor stage; pause author and condition kind; PR number; merge state; the blocking reason when the merge state is `blocked`; sorted `optionalFailedChecks` | pause actor (`src/lib/pauseResumeActor.ts:1-5`) | attempt, pause or `merge.updatedAt` |
| attempt | verdict (passed, failed, needs decision, cancelled) | — | the attempt's end |
| form | phase (waiting, answered, skipped, rejected, withdrawn); sorted stale codes; critic outcome; Telegram receipt state; delivery phase | `decidedBy` (`src/lib/prototypeReview/types.ts:83`); dismissal `by` | the decision, dismissal, critic or receipt instant |
| pr | state; draft; head (8 chars); title hash; lane link | — | `mergedAt`, else `updatedAt` (kept by slice 3) |
| issue | state; sorted labels; title hash; `updatedAt` | — | `updatedAt` |
| deploy | phase; revision (8 chars); error hash | — | `updatedAt` of the settled record |
| settings | enabled; wake interval; `until`; autonomy active and its end; Turbo active; releases enabled; auto-rotation enabled and threshold; maintenance enabled, interval and window hash; curation enabled and interval; instruction revision; monitor note revision | `setBy` (`src/lib/monitor/seatTickSettings.ts:79-92`) | `updatedAt` |
| account | band: available, at or above 80 % of a window, exhausted, credential failed, unknown | — | observation instant |

How each source is read, and when it counts as fresh:

- **Forms.** Phase, critic and receipt come from the round records: task rows'
  `prototypeReviews` and the seat rounds of P, which the gather already loads
  through the routed agenda read. Staleness comes from the same predicate the
  form page prints (`needsYouEvidence`, `src/lib/attention/needsYouProjection.ts:80-136`;
  stale codes `task-done`, `later-round-decided`, `lane-moved-past`), read from
  the agenda's form rows (`src/lib/filesResponse.worker.ts:192-194`), which are
  unbounded. A waiting round that turns stale changes its stale codes, so its
  fact hash changes and the transition reaches the seat with no new lane
  attempt. When the agenda read fails (`workerAsksObserved === false`,
  `src/lib/monitor/seatTickSources.ts:3590-3594`), form facts are withheld and
  the wake names the gap.
- **Pull requests.** Every row of P's repository in the forge cache. Slice 3
  adds a listing to the repository view (a read-time iterator over rows the
  view already indexes, `src/lib/forge/cache.ts:411-437`) and keeps `updatedAt`
  where the sweep drops it today (`src/lib/forge/sweep.ts:302-305`). Fresh when
  the repository's last sweep has no error and started within twice the live
  interval (6 minutes, `sweep.ts:24`); otherwise the wake names the gap with its
  age and the feed derives no change from that repository, including no
  departure.
- **Issues.** The 40-issue proposal page cannot carry changes (inventory row
  9), so slice 3 adds one read to the sweep of each seated repository: the issues
  of all states sorted by last update, newest first, 100 per page, with number,
  title, labels, state and `updatedAt`. It uses the pull-request page's
  completeness proof (`src/lib/forge/sweep.ts:231-250`): the page proves
  coverage when its oldest row reaches back to the previous issue read's start,
  or when it holds fewer than 100 rows. An empty page proves «nothing changed»
  only when no issue is known for the repository; once issues are known it
  proves nothing (a renamed repository answers an empty list, `sweep.ts:235-238`)
  and the window is a gap. An unproven page retries once with 1,000 rows (the
  search ceiling) and otherwise records the window as a gap. Each read records
  its start, its outcome and its error, also when it finds nothing, so a fresh
  empty read and a failed one are different records. Rows whose number is a
  known pull request are dropped. A comment moves `updatedAt`, so it reaches the
  seat as «issue #n updated» without its body. Freshness follows the
  pull-request rule. An issue leaves the scope only when a read shows it closed;
  absence from a page never counts as a departure.
- **Checks.** Covered for lanes in the merge queue: a required check turning
  red on an unchanged head makes the runner block with that check's name
  (`src/lib/forge/autoMerge.ts:550-556`, `:586-591`), an optional red check enters
  `optionalFailedChecks` (`:546-548`), and both are lane facts. Not covered:
  pull requests outside the merge queue (external ones, and finished lanes whose
  merge policy is off). The wake's coverage line names this, and the contract
  keeps the seat's own check read for them (§5.5). Reading their checks would
  put a per-pull-request network call into the sweep; §10 defers it.
- **Deployments.** `ledgerDeployments(20)`, gated by §4.1, keyed per deployment
  (§4.2).
- **Accounts.** Quota observations of the accounts §4.1 admits, read the way the
  pause conditions read them (`src/lib/monitor/seatTickSources.ts:1326-1346`);
  a stale observation reads `unknown` (`:1340`).

Transitions with no lasting entity state (a delivery held, a permission denied,
a CLI updated) keep travelling through the lifecycle journal and its owed-event
rule (`src/lib/monitor/seatTick.ts:341-354`).

### 4.4 Provenance and urgency

Today a cleared hold keeps no author (`src/lib/tasks/hold.ts:36-37` returns
nothing for `null`, and the previous hold's `by` may name a different actor),
and priority, title and acceptance keep none at all
(`src/lib/tasks/commands.ts:843-846`). Slice 1 therefore records provenance
where every transport already passes its caller: `patchTask`
(`src/lib/tasks/commands.ts:638`). For each field in §4.3 that the patch
actually changes, it writes `fieldEdits[field] = { by, conversationId?, at }`,
with `by` taken from `options.actor` (`operator` from the board route, `agent`
with the conversation from the MCP tool) and `system` when the caller passes
none. `createTask` records the creator the same way. This is one pure function
that already receives the actor; it emits no event and touches no other writer.

A differing field is classified from its provenance:

| Provenance of the field's last edit | Treatment |
|---|---|
| the current seat's own conversation, at or after the value last shown | **self**: credited at landing by proof (§4.6), counted, never listed |
| the seat's parallel self (`via.deputy` on settings; a deputy conversation on tasks) | listed, attributed to it, routine |
| `operator` | listed, **urgent** |
| an earlier seat of this project | listed, attributed to it, routine |
| another agent's conversation (a worker, another project's seat writing under an operator-quoted `crossProjectRequest`) | listed with that conversation's short id, routine |
| `system` | listed as «Delegatus», routine |
| none, or older than the value last shown (a writer that bypassed `patchTask`) | listed as «author unknown», **urgent**: the conservative rule |

Settings use `setBy.kind`: `gateway` is the operator (urgent), `manager` is the
seat (self when the conversation matches), `agent` is another session
(routine), `unidentified` is urgent. Slice 1 measures the share of «author
unknown» changes in shadow; above one per day per project it names the writer
that bypasses `patchTask` as a defect to fix.

### 4.5 What a change is; credit units

A **credit unit** is `(entity key, field, to-hash)`. A change of a standing
fact yields one unit per differing field; a transition yields one unit for its
occurrence. An entity that entered the scope yields one `present` unit; one
that left yields one `absent` unit. A unit carries the author and source time
from §4.3–4.4.

### 4.6 Store, cursor and acknowledgement

**Collection.** The feed keeps its rows in a new collection, `seat-feed`, of
`state.sqlite`. It cannot share `seat-tick-v3`: that collection decodes
strictly (`src/lib/monitor/seatTickAccounting.ts:269-270`), its decoder
accepts only known row kinds (`:82-93`), and a strict collection throws on a
row it cannot decode (`src/lib/state/sqliteStateStore.ts:3826-3836`), so an
older release reading a feed row there after a rollback would fail its whole
tick. Rows:

- `b/<project>/<entity>`: the baseline, per field the hash last shown and the
  compact value needed to render a later `from`, plus `shownAt`, the epoch of
  the seat that saw it, and `creditedBy` (the prepared revision of the plan that
  wrote it);
- `p/<project>/<entity>`: a pending marker holding, per differing field, the
  instant a check first saw it differ and the hash it differed to; written by
  that check, trimmed as fields are credited, deleted when nothing differs;
- `m/<project>`: the meta row: seal instant, scope version, coverage counts
  (§4.9), the deploy cursor, the issue and pull-request windows already
  credited, and the fruitless-landing count of §5.2;
- `s/…`: the shadow namespace of slice 1 (§7.1), never read by delivery.

**Credit plan.** When a wake is prepared, the feed's plan is frozen into the
wake commit beside `itemLines` and `acknowledgmentLines`
(`src/lib/monitor/types.ts:935-941`): for each rendered line, the exact line and
the credit units it renders; for self units, the proof (field, provenance
conversation, provenance instant, to-hash); the prepared revision. A line lists
only the units whose field segment it actually prints (§4.9).

**Landing.** The credit is written inside `settle`
(`src/lib/monitor/seatTickAccounting.ts:830-866`) as the bounded patch's
companion write to `seat-feed` (`src/lib/state/sqliteStateStore.ts:3070-3076`),
so the landing record and the baseline commit together or not at all:

1. `settle` already returns without effect unless the outstanding wake has the
   expected key and dispatch token (`seatTickAccounting.ts:831-835`).
2. A line's units are credited when its complete line is present in the frozen
   wake text, by the rule `visibleAgendaVersions` uses
   (`src/lib/monitor/seatTick.ts:2580-2585`).
3. Self units are credited by their proof alone: the landing confirms the
   field's provenance still names the wake's seat conversation and epoch. The
   rendered count («4 changes you made are not listed») credits nothing, so a
   truncated count line changes no credit.
4. Each baseline row is written only when the plan's prepared revision is
   newer than the row's `creditedBy`, so an older plan can never overwrite a
   newer credit.
5. Write authority is checked inside the transaction
   (`src/lib/state/sqliteStateStore.ts:3088`); during a release handoff the
   write is refused (`:365-368`). A throw inside the transaction rolls both
   writes back, as any throw in `settle` does today (for example
   `seatTickAccounting.ts:842`); the check ends in error, the wake stays
   outstanding, and the next check observes its delivery again and calls
   `settle` (`src/lib/monitor/seatTickController.ts:1458-1462`). That retry
   path is inferred from the call site; slice 2's fault injection proves it.

A wake retired because its seat was replaced is settled by `settleRetired`,
which credits nothing (`seatTickAccounting.ts:817-824`); its units stay pending
for the successor.

**Seal.** The first check for a project writes the baseline from current facts
and shows nothing, as the lifecycle cursor seals
(`src/lib/monitor/seatTickSources.ts:1942`). A later release that adds an entity
kind raises the scope version and seals only the added kinds. Before sealing,
the feed checks project succession (§4.8).

### 4.7 Idempotency

- Same records, same baseline, same pending markers: same lines, same plan.
- Settling the same landing twice is refused by the key check; replaying a plan
  is refused row by row by `creditedBy`.
- A failed landing transaction leaves the wake outstanding and every unit
  pending; the next check settles it again. Delivery is at least once, and a
  duplicate line is the only cost.

### 4.8 Durability

- **Viewer restart and deploy.** Baseline, markers and meta live in
  `state.sqlite`; facts are recomputed from durable records at the first check;
  the credit commits with the landing. The tick runs only in the release that
  owns traffic (`src/lib/monitor/seatTickController.ts:3089-3097`), and every
  feed write checks write authority inside its transaction (§4.6).
- **Rollback to a release without the feed.** That release never opens
  `seat-feed`. On roll-forward the baseline is older than the records and the
  first wake lists the net changes since, bounded by the scope; transitions
  that settled meanwhile are each listed.
- **Seat rotation.** The baseline belongs to the project. A successor sees the
  units pending since the last wake that landed with either seat. A per-seat
  baseline (the way `noteShown` resets, `src/lib/monitor/types.ts:1338-1345`)
  would hand each successor its whole board, about 650 entities here (§1.2),
  which is the bulk the rotation handoff exists to compress. A wake taken back
  from a revoked seat credited nothing (§4.6), so its units reach the
  successor's first wake.
- **Project succession.** A folder can change key (directory, local repository,
  remote repository; AGENTS.md). `followProjectSuccessions` copies tick
  settings and state to the new key when it has none
  (`src/lib/monitor/seatTickController.ts:3044-3062`). The feed follows the same
  alias map: before sealing a key with no meta row, it looks for a meta row
  under any key that folds to it through `canonicalOrchestratorProject`. When
  one exists, it re-keys that project's baseline, markers and meta to the new
  key in one bounded patch per 1,000 rows, meta last, and seals nothing. A key
  seals only when no alias source holds a meta row. An outstanding wake carried
  across the succession lands against the new key, because credit resolves the
  canonical key inside the landing transaction. With a simultaneous rotation the
  retired wake credits nothing and the successor's first wake shows the pending
  units under the new key.
- **Outage.** The standing-fact difference is bounded by the scope; the
  transitions accumulated are bounded by their sources (§4.2). A catch-up wake
  renders the feed in its compact manifest form within its own budget
  (`src/lib/monitor/report.ts:427-430`).

### 4.9 Size, order and guaranteed progress

- **Allowance.** The section has its own allowance of 1,500 characters and
  3,000 UTF-8 bytes, added to the dynamic budget the way the task and form
  pages add theirs (`src/lib/monitor/report.ts:334-335`), at most 20 lines of at
  most 160 characters. It sits right after «Why you were woken», ahead of every
  section the length bound can cut.
- **Order.** Pending units are ordered by the instant they were first seen
  pending (§4.6), then by entity key and field.
  A page takes at most 5 urgent units (oldest first) and fills the rest oldest
  first, so at least 15 of 20 slots always serve the oldest pending units. A
  unit pending since time *t* is shown within ⌈*N*/15⌉ landed wakes, where *N*
  is the number of units pending before it; later arrivals never overtake it.
- **Lines.** One line per entity; its field segments are appended in a fixed
  order until 160 characters. Each segment is at most 100 characters by
  construction (a title at most 60, a label list at most 6 names then «+N»), so
  the first segment always fits and every line carries at least one unit.
  Segments that do not fit stay pending; the plan names only printed segments.
- **Overflow.** One line counts the rest by kind with the oldest pending time.
  It credits nothing. While pending units older than the landed wake remain,
  `changes` is due again at the next check, at most one page per check and four
  drain wakes per hour (§5.2). A catch-up wake carries compact feed lines within
  the manifest's own budget, which drains an outage's backlog in fewer wakes.
- **Coverage cap.** At most 3,000 entities per project are compared. Coverage
  is deterministic: kinds in the order form, lane, deploy, settings, account,
  pull request, issue, task, and newest first by creation within a kind. Over
  the cap, the rest are *uncovered*: no baseline row, no comparison, no line.
  Every wake then carries one standing coverage line («Feed covers 3,000 of
  3,214; not covered: 214 oldest tasks») with a stable version, so it creates
  no pending unit and no wake by itself. An entity that enters coverage seals
  silently and is counted in that line; one that leaves loses its baseline row.
  The contract treats uncovered kinds as unread (§5.5). The largest measured
  scope is about 650 entities (§1.2, inferred), well under the cap.
- **Row size.** A baseline row holds enums, 16-hex-character hashes, identifiers,
  8-character commits, instants, numbers and at most 6 redacted label names of
  at most 32 characters, so it stays under 512 bytes by construction. A value
  that cannot be bounded is stored as its hash and rendered as «changed».
- **Budget of a landing.** A landing writes at most 20 lines' units plus at most
  200 self units; further self units wait for the next landing. The bounded
  patch allows 4,096 rows (`src/lib/state/sqliteStateStore.ts:3072`).

### 4.10 Privacy: what never enters the feed

Minimisation happens before a value is stored or truncated:

- Baseline and marker rows hold no free text: task titles, hold notes, pull
  request and issue titles, and deployment errors are stored as hashes; label
  names pass the redactor first and any name it alters is stored as a hash.
- A line takes current text from the source record at render time, runs
  `redactMonitorText` over the whole first line (secrets, emails, paths,
  `src/lib/monitor/redact.ts:38`, `:45-57`) and only then bounds it, as
  `redactBounded` does (`:59`). A previous text is never rendered: a title
  change reads «title changed».
- Never in a line: transcript text, task `details`, attachments, operator chat,
  Telegram and relay message bodies, decision answers and comments (the answer
  arrives as its own message), issue bodies and comments, account emails,
  handles or credential detail, account ids a project's binding does not list
  (§4.1), entities §4.1 does not admit, and fields a linked replica keeps
  local.
- The run journal records counts only (pending, urgent, shown, self, bytes),
  as it does for items today (`src/lib/monitor/types.ts:1646-1666`).

## 5. Delivery

### 5.1 The wake section

The section follows «Why you were woken». Its heading joins the section
headings that end the agenda parse in `visibleWakeAcknowledgments`
(`src/lib/monitor/seatTick.ts:2615`), so feed lines are never read as agenda
bullets. A feed line credits feed units only; an agenda bullet about the same
entity credits nothing in the feed. A synthetic example:

```
Changes since your last wake (7; 2 by the operator):
- task t1a2b3c4 «Release notes for 2.4»: hold cleared (operator, 10:41)
- task t5d6e7f8 «Phone menu overflow»: priority edited and restored (operator, 10:39)
- lane p9a8b7c6: build #2 failed, #3 failed; review #1 running (10:30)
- form r_0f1e2d (task t3c4d5e6): now stale, lane-moved-past (10:28)
- deploy 1a2b3c4d failed (10:02); deploy 1a2b3c4d succeeded (10:06)
- pr #9001 opened outside any lane, head 5e6f7a8b
- issue #9002 opened [bug]; issue #8890 updated 10:12
(3 more pending since 09:58: lane 2, task 1. Next page at the next check.)
(4 changes you made are not listed.)
Coverage: all sources read. Not covered: checks of pull requests outside the merge queue.
```

### 5.2 Immediate wake or the next tick

Checks keep running every five minutes
(`src/lib/monitor/seatTick.ts:146-153`); the existing reasons keep their rules.
The feed adds one reason kind, `changes`, to the stable list
(`src/lib/monitor/types.ts:231-250`):

- **Urgent, due at the next check**: a unit attributed to the operator or to an
  unknown author (§4.4), a form round that turned stale, and one withdrawn by
  anyone other than the seat.
- **Routine, batched**: other units ride the next wake raised for any reason.
  If none comes within the project's wake interval (one hour by default,
  `src/lib/monitor/seatTick.ts:123`), units of the *wake-capable* kinds are due
  as `changes`, once per interval: lane and attempt transitions, form critic and
  publication, pull requests and issues opened or closed, deployments, and
  settings changed by others. Account bands, issue label or `updated` changes
  and pull request head or title changes never wake a seat by themselves; they
  ride the next wake. Today the interval wake needs open work
  (`src/lib/monitor/seatTick.ts:307-325`, `:1550-1563`); due wake-capable units
  count as such work.
- **Backlog drain**: when a landed wake leaves units older than its own
  preparation, `changes` is due at the next check, one page per check and at
  most four drain wakes per hour, until they are shown. At 15 oldest units per
  page that drains at least 60 units an hour; the cap bounds the added cost at
  four wake turns an hour (§7.5).
- **Off**: a project whose tick is off gets no wake; its units wait.

**Retry-guard semantics.** The guard holds a reason after `retryGuard` wakes
that left the board fingerprint unchanged
(`src/lib/monitor/seatTick.ts:1515-1534`, counting at `:2436-2442`), and the
fingerprint covers no forge issue or feed state
(`src/lib/monitor/seatTickSources.ts:3658`). Several pages of issue changes on
an otherwise still board would therefore trip it. `changes` gets its own
progress rule: a landing that credited at least one feed unit is progress for
`changes`, whatever the board fingerprint did; a landing that credited none
(every line lost in transport) adds one to the meta row's fruitless count.
Units never placed in a frozen plan are exempt, as unseen versioned items are
(`src/lib/monitor/seatTick.ts:1526-1527`). After `retryGuard` fruitless
landings in a row, `changes` is held and the wake names the gap «the change
feed could not deliver; read the board». An unchanged over-cap scope creates no
units (§4.9), so it cannot loop.

### 5.3 Every wake path carries the same feed

| Path | Today | With the feed |
|---|---|---|
| Ordinary wake | `seatTickWakePayload` (`src/lib/monitor/seatTickController.ts:1723-1762`) | the section, with its allowance |
| Compact wake (long tail) | contract clauses compacted (`src/lib/monitor/report.ts:173-174`) | the same section; slice 5 replaces the hardcoded board-pass sentence |
| Catch-up wake | compact manifest with its own budget (`report.ts:427-430`) | compact feed lines inside the manifest's budget, same plan and credit |
| Proposal (proactive) wake | a separate payload, `seatTickProposalMessage` (`seatTickController.ts:1763-1779`) | the same section; the commit plan is built for both payloads (`seatTickWakeCommitPlan`, `src/lib/monitor/seatTick.ts:2230`), and `visibleWakeAcknowledgments` skips proposal commits today (`seatTick.ts:2608`), so feed credit uses its own line check for them |

### 5.4 How the seat reads more

Every line names an id that an existing read tool takes: `get_task`,
`get_pipeline` with `stageId`, `read_prototype_review`, `deployment_status`
with `deploymentId`, `account_limits`, `gh issue view` and `gh pr view`. No new
tool is needed. Polling to *discover* changes is what the feed makes
unnecessary; reading detail about a change it lists stays the seat's choice.

### 5.5 The contract, incumbents and coverage

The tick contract asks the seat on every wake to «make ONE bounded pass over
this project's whole board» (`src/lib/orchestrator/prompt.ts:201-207`, current
text `:221-233`). It reaches a seat on three paths, and slice 5 changes all
three:

1. **The mandate's clock section**, for a seat whose recorded mandate states
   the contract (`orchestratorMandateCarriesTickContract`,
   `src/lib/orchestrator/prompt.ts:932-936`); the wake then carries only a
   pointer (`src/lib/monitor/report.ts:162`, `:175-176`).
2. **The clauses in the wake**, for any other seat (`report.ts:175-177`).
3. **The compact sentence** for a compact wake of such a seat
   (`report.ts:173-174`).

The new clause: «Every change in this project since your last landed wake is
listed under Changes. Read detail by id. Read yourself only what the wake's
Coverage line names as not covered or unread.» The coverage line therefore
governs what is left to poll, wake by wake: a source in a gap, an uncovered
kind over the cap, and the checks of pull requests outside the merge queue.

**Incumbents.** `orchestratorMandateCarriesTickContract` tests a recorded
mandate for every *current* clause (`prompt.ts:932-936`), so after slice 5 an
incumbent seat recorded with the old clause answers false and its wakes carry
the new clauses while its mandate still states the old board pass. To leave one
governing instruction, the wake's contract block for such a seat opens with
«These clauses replace the tick contract in your mandate's clock section.»,
and the shipped v55 clock section joins `SHIPPED_CLOCK_SECTIONS`
(`prompt.ts:282-291`), which delivery replaces by exact match at the next
mandate delivery. A seat that reworded its section keeps the wording and gets
the supersession line on every wake. The mandate version moves, and earlier
contract texts stay recognised as v21, v29 and v30 are
(`prompt.ts:215-226`). Tests check behaviour; no test asserts prompt wording
(AGENTS.md).

**Gate.** The board-pass clause is removed only when slices 2–4 are live for
the project and the coverage line has named no gap other than the declared
deferral for 72 hours; while a gap stands, the old clause stays in force for
that project.

## 6. Legatus

Legatus is one seat above every project of an installation
(`docs/design/legatus/build-plan.md`, slice 2). Its seat, its 30-minute tick and
its event wakes are open in PR #4535. Read at its head `283350e0`, two facts
decide how the feed serves it:

- **The agenda is an episode notification.** A trigger inserts one
  `legatus-question` entry when a form starts waiting and retires it when the
  round is answered, withdrawn or removed (`src/lib/monitor/seatAgendaSchema.ts:5-54`).
  `pendingSeatAgenda` reads `pending = 1` (`src/lib/monitor/seatAgenda.ts:48-57`)
  and `acknowledgeSeatAgenda` clears `pending` once a wake delivers the entry
  (`:61-73`), while the form may still wait. The agenda therefore says «a form
  started waiting» exactly once per episode; it is no list of open forms.
- **The Legatus gather is empty.** `gatherLegatusInput` passes no pipelines,
  tasks or signals (`src/lib/monitor/seatTickSources.ts:3491-3497` at that
  head), so no roll-up can come from reusing it.

The design keeps the agenda as the per-episode notification and gives Legatus
its own scope function over the same feed engine:

| | Project seat | Legatus |
|---|---|---|
| Scope | one project (§4.1) | every project the Legatus owner's workspace principal may read, filtered the way the cross-project decisions read is (`docs/design/legatus/build-plan.md:312-318`) |
| Entities | §4.3 | one roll-up per project: open decisions (count and the oldest waiting age band) from `operatorDecisions(project)` (`src/lib/prototypeReview/read.ts:121-142`); seat state (active, stalled, rotating, credential failed) from `activeOrchestratorSeats` (`src/lib/orchestrator/seats.ts:1026`) and seat health; lanes parked on a decision; lanes waiting on the seat; tick on or off; autonomy on or off. Installation-wide: deployments (Viewer projects), engine-level account bands, machine load band |
| Per-form notification | — | PR #4535's agenda, unchanged; the feed lists no per-form entity, so a form is announced once |
| Left out | — | single task edits, routine lane progress, pull requests and issues: the project seats own them |
| Urgent | operator or unknown author | a project's seat credential failure; a failed deployment; a form starting to wait stays an agenda event wake |
| Wake interval | project setting, default 1 h | Legatus setting, default 30 min |
| Cursor | baseline under the project key | baseline under the Legatus project key, independent of every project's baseline |

Cost of the Legatus gather: one roll-up read per seated project per Legatus
check, 14 seated projects measured (§1.2), every 30 minutes. Reading
`operatorDecisions` for each project reuses the tasks the read loads.

**Deferred for Legatus:** roll-ups across linked machines, the voice call's
spoken digest (a third, independent cursor keyed by the call's owner, reading
the Legatus baseline without advancing it), and shadow-answer trust signals.
The voice gateway keeps speaking the reports seats file
(`src/lib/voiceCompanion/deliveryPaths.ts:22-23`).

## 7. Migration and rollout

### 7.1 Slices

Order: 1 → 2 → 3 → 4 → 5, then 6 after PR #4535 merges. Each slice runs only
the test files it touches, by path, with isolated `HOME`, `XDG_CONFIG_HOME`,
`TMPDIR` and `LLV_STATE_DIR`, and the Viewer control URL on a closed port
(AGENTS.md).

**Slice 1: facts, provenance and a shadow diff.** A pure module
`src/lib/monitor/seatFeed.ts` (facts, hashes, units, order, render, plan), the
`seat-feed` collection, and per-field provenance in `patchTask` and
`createTask` (§4.4). The controller computes units at each check from the
gathered input in a timed phase `seat-tick.feed`. The shadow lives in its own
namespace `s/…` with its own seal; at each landed wake it advances only the
shadow baseline, as if the wake had carried the whole section. Delivery never
reads it. Wakes do not change.
Acceptance: identical inputs give byte-identical output; an edit and its revert
give «edited and restored»; a new process over the same state gives the same
pending set; a rotation keeps the baseline; a revoked wake advances nothing;
provenance: an operator clearing an agent's hold records `operator` for the
hold, an operator priority edit records `operator`, an edit by another seat
records that conversation, an internal caller records `system`; journal records
carry no titles. Live shadow numbers for 48 h, read read-only, per project:
pending units and bytes per wake (p50, p90), the self share, the «author
unknown» share, the `changes` wakes the slice 4 rule would have added (urgent,
routine, drain), and the `seat-tick.feed` phase time with p90 at or under 50 ms.

**Slice 2: deliver.** The real baseline seals when delivery is enabled for a
project. That seal is the feed's coverage boundary: the first section reads
«Changes since <instant>, when this feed started», and changes made during the
shadow period are outside it, because the seat was then still under the board
pass contract. The section (§5.1) on every wake path (§5.3), per-field credit
in the landing transaction, self units by proof, oldest-first pages, the
heading among the agenda-parse terminators.
Acceptance (controller tests over the real source paths): an operator edit to
a task appears once; a change the seat made through `update_task` is counted
and never listed; a line cut by the bound credits only its printed segments,
and a lane line that shows its block reason but not its new head leaves the
head pending; a truncated self-count line credits exactly the proven self
units; a fault injected into the companion write leaves both the landing and
the baseline unwritten and the next check settles both; the replay of a
retired wake after a newer landing credits nothing and moves no row backwards;
a revoked seat's landing credits nothing; three pages drain under continuing
arrivals and on a still board, oldest first; a task edit made during shadow is
never reported as delivered, and one made after activation is delivered, also
across a rollback to shadow-only and back; a proposal wake and a catch-up wake
carry and credit the section; the wake stays inside its payload bound.

**Slice 3: the missing sources.** The issue read in the sweep and the pull
request listing on the repository view (§4.3); deployments per id, gated;
account bands under the binding policy; the full settings map; form critic,
staleness, publication and withdrawal; lane merge facts.
Acceptance per source: a fixture change appears once; the check starts no `gh`
process and makes no provider request; a label change on the 41st newest open
issue reaches the feed, and the 41st issue pushed off a page leaves no
departure; a fresh empty issue read and a failed read are recorded differently,
the first claims «nothing changed» only for a repository with no known issue
and the second becomes a gap with its age; an external pull request opened,
then merged, appears as two units; on a queued lane with an unchanged head, a
required check turning red appears as the block with that check's name and an
optional one in `optionalFailedChecks`; a deployment that fails and a second
that succeeds inside one outage both reach the Viewer project's seat with their
own settlement times, and an unrelated project receives neither; a still-open
form turning stale with no new lane attempt is listed and is urgent; two
unrelated projects, a task with `runsOn` and a synthetic title holding an
email-shaped and a token-shaped string are checked across raw `seat-feed` rows,
the frozen wake, the delivered transcript and the run journal: no foreign
entity anywhere, no linked task anywhere, the title present only as a hash in
rows and redacted in text, counts only in the journal.

**Slice 4: the `changes` reason.** Urgent units are due at the next check;
wake-capable routine units once per interval; the backlog drain; the guard
rule of §5.2. The reason joins the panel's exhaustive reason map
(`src/components/orchestrator/seatTickView.ts:57-79`), whose words the panel
shows (`:140-142`) on the desktop panel (`SeatTickBody.tsx`, `SeatTickChip.tsx`)
and the phone sheet (`MobileSeatTickSheet.tsx`); `seatTick.reason.changes` is
added in `en` and `uk`.
Acceptance: a board with no open work and one operator edit wakes at the next
check; a settings change by the operator wakes at the next check and one by
another agent within the interval; an account band change alone wakes nothing;
a label change alone wakes nothing; a tick that is off wakes nothing; a landed
`changes` wake that credited units never counts toward the guard; three landings
that credited nothing hold `changes` and name the gap. Rendered evidence: the
kanban board driver (`src/components/kanban/kanbanBoard.browser.test.tsx`) for
the desktop panel and the phone driver
(`src/components/mobile/issue1671Evidence.browser.test.tsx`) for the sheet, a
last wake whose reasons include `changes` beside two others, in en and uk, light
and dark, each driver's widths, the reason words whole and unclipped.
**Cost gate before enabling per project** (§7.5).

**Slice 5: the contract** (§5.5): the new clause, the compact sentence, the
supersession line for incumbents, the v55 section among the shipped texts, the
mandate version.
Acceptance: an incumbent seat recorded with the old mandate and a new seat both
receive exactly one governing instruction on the ordinary, compact, catch-up and
proposal paths; a wake whose coverage line names a gap tells the seat to read
that source; removal is gated as §5.5 states. Measured on recorded wakes with
the slice 1 probe over 72 h after deploy: sweep-only calls per wake fall from
0.36 (378 of 1,059) to at most 0.1, and their share of wake-turn prompt tokens
from 6.7 % to at most 2 %, *and* the totals of §7.5 hold.

**Slice 6: Legatus scope** (§6), after PR #4535 merges.
Acceptance: a form delivered to Legatus by the agenda and still waiting stays
counted in its project's roll-up after the agenda entry clears; answering or
withdrawing it lowers the count and retires the entry; one agenda notification
per waiting episode, and a reopened task's form is a new episode; a project
outside the owner's workspace principal contributes nothing; a landing in
Legatus leaves a project seat's pending units pending, and the reverse.

### 7.2 Code reused and code replaced

Reused: the gather and projection, landing, retirement and its credit rules,
visible-line credit, the companion write, the redactor and bounded renderer,
the catch-up manifest, source-gap reporting, the forge cache and its overlap
proof, quota observations, the deployment ledger, per-field authors, the
succession alias map, PR #4535's agenda. Changed at their source: `patchTask`
and `createTask` gain provenance; the sweep gains the issue read and keeps
`updatedAt`; the repository view gains a listing. Replaced: the contract's
board-pass clause and compact sentence (slice 5). Nothing else is removed. The
reminder pages, the «Waiting on seat» roster and full instructions on every wake
stay; trimming them is deferred (§10).

### 7.3 Tests that assert today's behaviour

These read wake text, the contract or the swept cache and will need updates in
the slice that changes them: `src/lib/monitor/seatTick.test.ts`,
`src/lib/monitor/seatTickController.test.ts`,
`src/lib/monitor/seatTickController.agenda.test.ts`,
`src/lib/monitor/report.test.ts`, `src/lib/monitor/seatTickReports.test.ts`,
`src/lib/monitor/childFinalMessage.test.ts`,
`src/lib/monitor/workerLimitWake.test.ts`,
`src/lib/monitor/seatTickMachineLine.test.ts`,
`src/lib/monitor/seatTickSources.test.ts`, `src/lib/monitor/autonomy.test.ts`,
`src/lib/monitor/turbo.test.ts`, `src/lib/orchestrator/prompt.test.ts`,
`src/lib/activity/tokenReport.test.ts`,
`src/lib/runtime/nativeQueueHost.integration.test.ts`,
`src/components/orchestrator/seatTickView.test.ts` (reason keys), and the forge
sweep and task command tests beside `src/lib/forge/sweep.ts` and
`src/lib/tasks/commands.ts`. PR #4535 extends the reason list and its panel
strings too.

### 7.4 The requirement's examples through the slices

| Example | Today | After 2 | After 3 | After 4 | After 5 |
|---|---|---|---|---|---|
| The operator answers a form | message (push) | plus «answered» line | same | same | same |
| A waiting form turns stale | seen when the form page cycles | line in next wake | same | due at next check | seat no longer checks forms |
| A new GitHub issue, or a label on an old one | only the 40 newest, on a proposal wake | — | line in next wake | a new issue wakes within the interval; a label rides | no `gh issue list` |
| The operator clears a task's hold or edits its priority | nothing until polled | line in next wake, attributed | same | due at next check | no `list_tasks` sweep |
| A stage moves to review | nothing (routine) | lane line in next wake | same | within the interval | no `list_pipelines` by ids |
| A deploy fails and the retry succeeds within one check | the success only, if polled | — | two deploy lines with their times | within the interval | no `deployment_status` sweep |
| A required check fails on a queued lane | `mergeBlocked` reason | lane line | same | same | no `gh pr view` for queued lanes; external pull requests still read by the seat |
| An account is exhausted | nothing | — | account line | rides the next wake | no `account_limits` sweep |

### 7.5 Cost: rates and totals

Measured inputs, inferred results unless stated.

- **Tokens per wake.** The section is at most 1,500 characters and 3,000 UTF-8
  bytes. At the measured ratio of wake characters to provider-reported tokens
  (about 2.2, 4,250 chars for 1,935 tokens median, which includes harness
  attachments) it adds about 680 tokens to a wake that carries changes: an
  **estimate**. The only bound the system can state is the byte allowance; a
  byte-level tokenizer emits at most one token per byte, which would bound the
  section at 3,000 tokens, and that property of the provider's tokenizer is an
  inference this design could not verify. Slice 2 measures the provider-reported
  prompt delta of wakes with and without the section.
- **Wakes added.** Measured rates today: this project 117 landed wakes in
  22.4 h, three other seated projects 60, 14 and 7, ten seated projects none
  (§1.2). The feed adds urgent wakes, routine wakes on otherwise quiet boards and
  drain wakes. Each added wake on this project costs about 3 model calls and
  1.71 M cache-read tokens (median per wake turn, §1.1). The ten idle projects'
  context sizes are unmeasured; slice 1 measures them with their would-be wake
  counts.
- **Tokens avoided.** Sweep-only calls cost this project 157 M prompt tokens
  over 9.6 days, about 16 M a day, mostly cache reads. A 75 % drop saves about
  12 M a day, the cost of about 7 added wakes a day on this project at the
  median.
- **The gate, on totals.** Slice 1's shadow replays the slice 4 rule over the
  same recorded checks and reports, per project and for three classes (busy,
  idle, largest scope): added wakes per day by cause, predicted model calls and
  prompt tokens (each project's own median wake-turn cost), and feed phase CPU.
  Slice 4 is enabled for a project when its predicted added prompt tokens per
  day are at most the sweep tokens slice 5 is expected to remove there, or, for a
  project with no measured sweeps, at most one wake-turn's median a day; an idle
  project above that keeps routine units ride-only. After slice 5, the 72 h
  before and 72 h after are compared per project and in total: wakes per day,
  model calls per day, prompt tokens per day split into cache read and
  uncached, and `seat-tick.feed` CPU per day. The rollout passes when total
  wake-turn prompt tokens per day across seated projects did not rise; the
  per-wake sweep ratio of slice 5 is reported beside the totals as a secondary
  figure and decides nothing alone.
- **CPU.** The feed hashes the facts of up to about 650 entities from objects
  the check holds, reads the project's rows (cached by collection revision) and
  writes markers for newly differing entities and the credited rows at landing:
  inferred well under 50 ms per check, against 48 s p50 per check for this
  project. The sweep's issue read is one `gh` call per seated repository per
  sweep (3 minutes for a live repository, `src/lib/forge/sweep.ts:24`), beside
  the existing pull-request and proposal reads.

### 7.6 Overlaps

PR #4535 changes `seatTick.ts`, `seatTickSources.ts`, `seatTickController.ts`,
`report.ts`, `types.ts`, `seatTickAccounting.ts`, `seatTickView.ts`,
`src/lib/tasks/commands.ts`, `src/lib/state/sqliteStateStore.ts` and the
reason-kind list. Slices 1–4 start after it merges, or rebase onto it before
review. PR #4306 (`seatTickSettings.ts`) touches a file the feed reads and does
not conflict with it. Rechecked on 2026-11-30 at about 09:33 UTC against the
files the revised slices change (67 open pull requests, every file list read in
full, paging the one longer than 100 files):

- PR #4579 (`src/lib/tasks/commands.ts`, `src/lib/tasks/hold.ts`) resolves short
  form ids in `readTaskHold`; a `null` hold still returns nothing, so the
  provenance gap of §4.4 stands and slice 1 rebases onto it.
- PR #4319 (`sweep.ts`, `cache.ts`, `workLinks.ts`, `commands.ts`) adds
  additions and deletions to stored pull requests; it adds no listing and still
  drops `updatedAt`, so slice 3's changes stand.
- PR #4197 (`autoMerge.ts`) resets `optionalFailedChecks` on one more path; the
  lane fact reads the field as it stands.
- PR #4143 (`needsYouProjection.ts`, `src/lib/lifecycle/vocabulary.ts`) adds a
  `refusal` row kind; the prototype stale predicate the feed reads is
  unchanged.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Noise from fields that change often | Facts keep decision-relevant fields only; the runner's waiting list is excluded; slice 1 measures lines per wake in shadow before any wake changes |
| The seat sees its own writes echoed | Per-field provenance at `patchTask`; self units credited by proof and counted |
| Unattributed writers mark everything urgent | Measured in shadow; above one a day per project the bypassing writer is a defect to fix |
| A required transition superseded between checks | Transitions are keyed per occurrence (§4.2); each source's bound is named with its gap line |
| A crash between landing and baseline | One transaction (§4.6) |
| A stale or partial forge read taken as «no change» | Freshness and completeness per repository; departures only from an observed close (§4.3) |
| Backlog starves old changes | Oldest first with 15 reserved slots; drain one page per check, four an hour at most (§4.9) |
| Added wakes cost more than the sweeps saved | The totals gate of §7.5, with idle projects kept ride-only when over budget |
| A project changes key with changes pending | Alias-aware re-key before any seal (§4.8) |
| Two instructions for one seat | Supersession line and exact-match replacement (§5.5) |
| Concurrent work in the same files (PR #4535) | Sequencing in §7.6 |
| Rollback | A separate collection that older releases never open |
| Hot path cost | No network or subprocess in a check; row reads cached by revision; writes scale with changes |

## 9. Alternatives considered

| Option | What it is | Deletion check: what would be lost without it | Verdict |
|---|---|---|---|
| A. Emit an event at every writer | Instrument each task, lane, form and settings writer to append a feed event with its author | Precise intermediate history; but the task store alone has dozens of write paths, one missed writer loses changes silently, and the house style rejects it (`src/lib/lifecycle/projector.ts:10-18`). The provenance this design needs comes from the one command every transport already calls | Rejected |
| B. Widen the lifecycle journal | Project task, form, issue and deployment changes into new event types | The journal is global and holds 2,000 events (91 h measured); its deployment events carry the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`) while the tick filters by project; diffing tasks still needs a stored previous state | Rejected |
| C. SQLite triggers on `state_rows` | Capture changes in SQL at write time, as PR #4535 does for waiting forms | Intermediate transitions; but forge cache, deployment ledger and quota observations are outside `state_rows`, facts would be duplicated in SQL, and every pipeline write (about 1,045 revisions an hour sampled) would pay for it | Rejected for the general feed; Legatus keeps PR #4535's agenda |
| D. Cursor over `state_changes` | Read changed keys since a collection revision | Fewer facts to hash per check; but retention is 1,024 revisions (about 1 h for pipelines, 3.8 h for tasks sampled), carries no author or previous value, and a sleeping seat falls behind it | Deferred as an optimisation |
| E. A `what_changed` tool the seat calls | Pull a diff on demand | Nothing: forgetting to call tools is the defect the operator named | Rejected |
| F. The lifecycle relay digest | `lifecycle_events` digest mode with a subscriber cursor | Pull-based, lifecycle events only, rate-limited to one routine digest per five minutes (`src/lib/lifecycle/digest.ts:23-24`) | Rejected |
| G. Better prompts only | Tell the seat to poll more carefully | The contract already tells it to; the measurements show the cost | Rejected |
| H. Pure net diff of current rows (round 0 of this design) | One baseline per entity, latest deployment only, credit by entity | Loses superseded outcomes (§1.2), credits fields never shown, and splits landing and baseline into two writes | Replaced by I |
| I. Projection with transitions and facts on the tick (chosen) | §4 | Deleting the transition class loses outcomes; deleting per-field credit acknowledges unseen fields; deleting the companion write reopens the crash window; deleting the `changes` reason leaves routine changes waiting for an unrelated wake; deleting provenance makes every task edit urgent or every operator edit silent; deleting the issue read leaves issues beyond the 40 newest invisible | Chosen |

Within I, these were cut by their own deletion checks: a new paging tool
(existing reads by id cover detail; overflow arrives at the next check), a seat
write ledger (per-field provenance covers it), agenda deduplication (it credited
fields a bullet never showed; a fact may now appear in an agenda bullet and a
feed line in the same wake), and trimming the standing rosters (not required by
the requirement; see §10).

## 10. Deferred — not currently justified

- **Turning the standing rosters into deltas.** 53.6 % of wake characters repeat
  the previous wake, mostly the «Waiting on seat» roster, the task page and the
  instructions. The task and form pages answer the operator's brief of
  2026-11-12 (`docs/design/seat-tick-waiting-overdue-forms.md`), and the
  instructions are delivered in full on every wake by design
  (`src/lib/monitor/report.ts:314`). The requirement here asks for changes to
  arrive and says nothing about removing standing reminders.
- **Check states of pull requests outside the merge queue.** No reader exists;
  one would add a per-pull-request network call to the sweep. Until it exists,
  the coverage line names them and the contract keeps the seat's own read
  (§5.5).
- **Issue comment bodies and authors, issue and pull request intermediate
  values.** The forge read carries `updatedAt` only.
- **A `seat_changes` paging read.** Revisit if slice 1 shows the drain taking
  more than three pages in more than a few per cent of wakes.
- **Incremental facts from `state_changes`** (option D).
- **GitHub webhooks** to cut the sweep's latency.
- **Legatus roll-ups across linked machines, the voice call's spoken digest,
  shadow-answer signals** (§6).
- **A cross-project feed for project seats.** A project seat acts only in its
  own project.
- **The existing `deploy` signal's recipients.** It reports the installation's
  latest deployment to every seated project
  (`src/lib/monitor/seatTickSources.ts:1678-1682`), wider than the snapshot gate
  beside it (`:924-926`). The feed applies the gate to its own deploy entities;
  changing the signal is outside this requirement.

## 11. Decisions taken here, open to the operator

None blocks the design. Three defaults follow the requirement and stay easy to
change:

1. Operator-attributed and unattributed board edits wake the seat at the next
   check (up to five minutes). The alternative is to batch them into the next
   wake (up to an hour by default). Recommended: next check, because the
   operator asked for changes to reach the seat proactively.
2. Wake-capable routine changes alone wake a seat at most once per wake
   interval; account bands, labels and pull request head or title changes never
   wake by themselves, and the cost gate (§7.5) keeps a project ride-only when
   its predicted added tokens exceed its budget. The alternative is never to
   wake for routine changes. Recommended as stated, because otherwise a quiet
   board hides a new issue or an outside deployment indefinitely.
3. A backlog drains one page per check, at most four drain wakes an hour.
   The alternative is one page per interval, which is cheaper and slower.
   Recommended as stated, because a backlog follows an outage or an activation
   and ends after a few pages.

## 12. Review round 1: findings and resolutions

| Finding | Resolution | Where | Evidence |
|---|---|---|---|
| P1 WRONG-PREMISE: a net diff loses superseded transitions; `deploy:latest` | Two classes; transitions keyed per occurrence; deployments per id from the 20 newest with a named gap; the journal backstop dropped | §4.2, §4.3, §1.2, slice 3 acceptance | `deploymentLedger.ts:123-143`, `:191-206`; `projector.ts:250-271`; `seatTickSources.ts:1943-1946`; 3 settlements under 5 minutes apart measured |
| P1: forge inputs cannot supply issues, external PRs and checks | New issue read with the PR overlap proof, recorded freshness and failure; PR listing and `updatedAt` kept; checks covered for queued lanes and declared uncovered elsewhere, which constrains the contract | §4.3, §5.5, §10, slice 3 | `sweep.ts:231-250`, `:302-305`, `:349-358`; `workLinks.ts:97-110`; `autoMerge.ts:540-591`; `bindings.ts:9599-9603`; 3 of 6 issue pages at the cap |
| P1: entity-level dedupe credits unread facts | Credit per field unit, bound to the printed segment; agenda dedupe removed; self units by proof, independent of the count line | §4.5, §4.6, §5.1, slice 2 | `report.ts:180-191`; `seatTick.ts:2580-2585` |
| P1: landing and baseline split | Credit written as the landing's companion write in one transaction; `creditedBy` ordering; retired wakes credit nothing | §4.6, §4.7, slice 2 | `seatTickAccounting.ts:326-335`, `:817-866`; `sqliteStateStore.ts:3070-3088`, `:365-368` |
| P1: backlog has no guaranteed progress | Oldest first by persisted first-pending time, 15 reserved slots, at least one unit per line, drain per check capped at four an hour, deterministic coverage cap with a standing line, its own guard rule | §4.9, §5.2, slices 2 and 4 | `seatTick.ts:1515-1534`, `:2436-2442`, `:1526-1527`; `seatTickSources.ts:3658` |
| P1: scope and text controls too late or wrong | Recipient policy per source (deploy gate, binding policy, linked tasks); hashes in rows, redact before bounding; write guard no longer cited as read authority | §4.1, §4.10, slice 3 | `seatTickSources.ts:924-926`, `:961-965`; `projectBindings.ts:440-453`, `:540-551`; `redact.ts:38-59` |
| P2: prototype coverage without a contract | Form facts from round records plus the agenda's stale predicate; critic, receipt, withdrawal named | §2 rows 2–3, §4.3, slice 3 | `needsYouProjection.ts:80-136`; `filesResponse.worker.ts:192-194`; `types.ts:130-154`; `read.ts:26` |
| P2: urgency cannot identify operator edits | Per-field provenance at `patchTask`; unknown authors urgent; settings fully mapped with `setBy` kinds | §4.3, §4.4, slices 1 and 4 | `commands.ts:638`, `:843-846`; `hold.ts:36-37`; `route.ts:66`; `bindings.ts:2568`; `seatTickSettings.ts:79-142` |
| P2: no succession path | Alias-aware re-key before seal; landing resolves the canonical key | §4.8 | `seatTickController.ts:3044-3062` |
| P2: shadow acknowledgements suppress changes | Shadow in its own namespace; delivery seals at activation and declares the boundary | §4.6, slice 1, slice 2 | — |
| P2: contract slice misses paths; panel evidence | Three contract paths and four wake paths mapped; supersession for incumbents; removal gated on coverage; panel evidence through the existing drivers | §5.3, §5.5, slices 4 and 5 | `report.ts:162-178`; `seatTickController.ts:1723-1779`; `prompt.ts:282-291`, `:932-936`; `seatTickView.ts:57-79`, `:140-142` |
| P2: Legatus lacks a source and acceptance | Agenda kept as the episode notification; roll-ups from named scoped sources; independent cursors; acceptance added | §6, slice 6 | PR #4535 at `283350e0`: `seatAgenda.ts:48-73`, `seatAgendaSchema.ts:5-54`, `seatTickSources.ts:3491-3497`; `read.ts:121-142`; `seats.ts:1026` |
| P2: cost gate can pass while total cost rises | Gate on totals per project and class from the shadow replay and before/after windows; 680 tokens labelled an estimate with the only enforceable bound stated | §7.5 | §1.1, §1.2 |
