# Seat change feed: every change in a seat's scope rides the tick

Status: design for review, revised after review round 2 (of 3). No product
code changes with it. §12 maps each round-1 finding to its resolution and §13
does the same for round 2.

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
*changed*. The design adds one projection with three classes of record. A
**transition** (a deployment's settlement, a stage attempt's verdict, a
decision round's end) is captured into the feed's own store when first seen and
kept there until a landed wake shows it, whatever the source later evicts. A
**standing fact** (a task's priority, a lane's state, the engine's capacity) is
compared with the value last shown; intermediate values coalesce, with an
"edited and restored" marker where per-field provenance proves an edit. A
**forge snapshot** (a pull request or an issue) reports what two proven sweeps
show and says so: an issue closed and reopened between sweeps reads «updated».
Each change is credited per field, only for fields a delivered line printed,
inside the landing's own transaction and only when that landing matched its
key and token. Pending changes drain oldest first, at least five per landed
page within a byte budget. The project seat's lines carry nothing a binding can
withdraw. The existing reasons keep deciding when a seat wakes; one added
reason, `changes`, carries pending changes with a deadline per kind and a
shared hourly cap. One per-project switch turns on that reason and the contract
that drops the routine board pass together, so added wakes never coexist with
the old polling instruction.

## 1. Evidence base

Code was read at `1c128094f9` (main at stage start) on 2026-11-30 between 08:45
and 09:35 UTC, and again for round 2 between 09:40 and 10:30 UTC; PR #4535 was
read at its head `283350e0` (still open at 09:55 UTC). Records were read
read-only: the seat's own transcripts (JSONL), `state.sqlite` opened with
`readonly: true`, the runtime journal and the checkout deployment ledger opened
read-only, and the `deployment_status` tool. Round-0 probe scripts and their
aggregate outputs are in this lane's evidence folder (`$LLV_EVIDENCE_DIR`,
`seat-change-feed/`); round-1 and round-2 probes ran from the stage's scratch
directory. None wrote to live state.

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
| Entities a feed would cover for this project | about 650 (284 tasks, 75 lanes, up to 67 open pull requests, recent issues, forms, deployments): **inferred** from the rows above |

The deployment spacing is the evidence behind the round-1 premise finding: a
reader of only the newest deployment misses the earlier outcome of each close
pair, and one check interval (5 minutes) or one failed check (75 s p50, 86 of
398 checks for this project) is enough to fall between them.

### 1.3 Deployment ledgers (round 2)

Read 2026-11-30 09:48 UTC with a read-only probe (`bun:sqlite` with
`readonly: true`, and a JSON parse of the checkout file). **Measured.**

| Quantity | Value |
|---|---|
| Runtime journal deployment entities on this machine | 0 (this installation deploys as a checkout) |
| Checkout ledger (`self-update/deployments.json`) | 252 rows, 138,772 bytes, all terminal; parse 0.59 ms |
| Equal `updatedAt` between two checkout rows | 0 |
| Settlement order differing from start order | 0 pairs on this machine |
| Start to settlement | p50 6.3 min, p90 14.5 min, max 151.7 min |

The 151.7-minute maximum is the case the round-2 review constructed: a long
deployment settles after many newer ones started, so a window ordered by start
time can leave its settlement out. §4.2 reads in settlement order instead.

## 2. Inventory: what a seat must notice and how it learns of it today

«Push» means the change reaches the seat without a tool call: a wake item or
reason, or a message of its own. «Poll» means the seat must call a tool.
«Journaled» means an ordered, durable record with an identity a cursor could
read; «row only» means the current state is durable but its history is not.

| # | Source | How the seat learns of it today | Code path | Journaled? |
|---|---|---|---|---|
| 1 | Decision form answered or skipped | **Push**: the delivery worker sends the decision text to the project's seat as a message, with retries; exhausted deliveries join the wake agenda. A skip is delivered as «Skipped by the operator … do not ask again». | `src/lib/prototypeReview/deliveryWorker.ts:12-25`; recipient `src/lib/prototypeReview/decision.ts:336`; skip text `decision.ts:74`, `:80` | Row only: rounds live in task rows (`prototypeReviews`) and the `seat-decisions` collection (`src/lib/prototypeReview/seatRounds.ts:19-20`) |
| 2 | Decision form opened, withdrawn, gone stale | **Partly push**: a wake page names up to 8 open forms in 750 chars, cycling with a cursor, and marks a stale one `STALE` with its codes (`src/lib/monitor/seatTickForms.ts:5-33`). The open set and its staleness come from the routed agenda read, unbounded, with full evidence (`src/lib/filesResponse.worker.ts:192-194`); the stale codes are `task-done`, `later-round-decided` and `lane-moved-past` (`src/lib/attention/needsYouProjection.ts:80-136`). A withdrawal is an attention dismissal record (`src/lib/prototypeReview/read.ts:26`) and shows only as a row missing from a later page | as left | Row only |
| 3 | Prototype rounds: critic and Telegram publication | **Critic: partly push** through the lane's stage outcome (`own-lane-settled`); the round records its critic pass (`src/lib/prototypeReview/types.ts:130`; outcome `passed`, `fixed` or `skipped-by-operator`, `src/lib/prototypeReview/criticGate.ts:5-12`). **Publication receipt** (`types.ts:136`, `:147-154`), three cases: a `failed` or `uncertain` receipt whose reason is no configuration refusal is **pushed** as an actionable wake signal naming the review and the resend tool (`src/lib/prototypeReview/telegramPostSignals.ts:30-33`, called from `src/lib/monitor/seatTickSources.ts:1646`); a configuration refusal (`no_relay`, `paused`, `no_target`, `not_configured`, `invalid_owner`) stays readable on the round and raises **nothing** (`telegramPostSignals.ts:10-17`); a successful post raises **nothing**. The same function pushes saved answers whose delivery needs verification (`:25-29`) | `src/lib/monitor/types.ts:205-207`; signals as cited | Row only |
| 4 | Lane and stage events | **Push** for terminal high-signal events of open lanes (`lane-event`), settled stages of the seat's own lanes (`own-lane-settled`) and stalls; **nothing** for routine progress (stage started, repair ready, resumed), which a check seals past silently. Events of a lane already terminal are excluded from the owed rule, except recent merges (`src/lib/monitor/seatTick.ts:341-354`). The seat polls `list_pipelines` by ids (200 calls measured) | `src/lib/monitor/seatTick.ts:341-354`, `:361`; `src/lib/monitor/types.ts:185-207` | Yes: lifecycle journal, projected from pipeline records (`src/lib/lifecycle/projector.ts:10-18`); the tick projects hot pipelines only (`src/lib/monitor/seatTickSources.ts:3496-3498`, `:3561-3569`); 2,000 events across all projects (`src/lib/lifecycle/journal.ts:56`). Every attempt stays in the lane record, which moves to the archive three days after it closes (`src/lib/pipelines/store.ts:1349`, `:1436-1454`) |
| 5 | Pull request merged | **Push**: `pipeline_merged` stays owed until a wake names it | `src/lib/lifecycle/vocabulary.ts:61-64`; `src/lib/monitor/seatTick.ts:337-354` | Yes (lifecycle) |
| 6 | Pull request left open by a finished lane; merge runner blocked | **Push** (`unmerged-pr`, `mergeBlocked`) | `src/lib/monitor/types.ts:704-720` | Row only (forge cache, pipeline `merge`) |
| 7 | Pull request checks | **Partly push** for lanes in a live merge-queue state: the runner reads the PR's checks every 60 s (`src/lib/forge/autoMerge.ts:61`), records the optional red checks (`:546-548`), names a blocking red check in `merge.reason` when it blocks (`:556`) and also while a branch update is outstanding with state `updating` (`:551-554`). Once blocked, `nextReadAt` is null (`:586-591`) and queue admission takes only live states (`:1850-1856`), so a blocked lane's checks are not read again. Optional red checks become a wake signal (`src/lib/monitor/seatTickSources.ts:1660-1667`) and a block reaches the seat as `mergeBlocked`. **Poll** for everything else: `gh pr view` and `gh run view` (126 calls measured). `pipeline_checks` is no reader: it configures where a lane's checks execute (`src/lib/mcp/bindings.ts:9599-9603`; `src/app/api/pipelines/[id]/checks/route.ts:25-41`) | as left | Row only (lane `merge`) for queued lanes; nothing for other pull requests |
| 8 | Pull request opened outside any lane (contributors) | **Nothing**. The sweep keeps every pull request of a swept repository, but writes each row over the previous one by number and drops `updatedAt` (`src/lib/forge/sweep.ts:302-306`); its full read marks the repository complete without checking whether the 5,000-row limit was reached (`:244-250`, limit `:30`); and the repository view offers lookups by number and head only (`src/lib/forge/workLinks.ts:97-110`). In the measured window the seat learned of four external pull requests from a relayed chat message | `src/lib/forge/sweep.ts:14-24` | Row only (forge cache) |
| 9 | GitHub issue opened, labelled, commented | **Nothing as a change.** Each sweep of a seated repository *replaces* one page of the 40 newest open issues (`src/lib/forge/sweep.ts:349-358`, cap `src/lib/forge/cache.ts:46`); a wake shows it only on a proposal or `autonomy-idle` wake. A label or comment on an open issue outside that page is invisible, and an issue pushed off the page by newer ones looks the same as one closed. Three of six stored pages are at the cap (§1.2) | `src/lib/forge/sweep.ts:352`; `src/lib/forge/cache.ts:49`; `src/lib/monitor/seatTickController.ts:1712-1714`, `:2472-2476`, `:2991-2998` | No |
| 10 | Task changes by others (operator, maintainer, other agents, linked boards) | **Partly push**: unstarted, overdue and waiting tasks appear on reminder pages; an edit is announced only when it creates a reminder. A title, priority or due-date change, a cleared hold or a status the operator moved is otherwise never named. The seat polls `list_tasks` and `get_task` (450 calls measured). Maintenance runs announce counts | `src/lib/monitor/seatTickReminders.ts:166`; `src/lib/monitor/types.ts:213` | Row only: «Board tasks keep no status history» (`src/lib/bridge/taskChanges.ts:14`). Every transport writes through `patchTask` (`src/lib/tasks/commands.ts:638`): the operator route passes `actor: "operator"` (`src/app/api/tasks/[id]/route.ts:66`), the MCP tool `actor: "agent"` with the caller's conversation (`src/lib/mcp/bindings.ts:2568`), internal callers nothing (for example `src/lib/forge/autoMerge.ts:2207`, `src/lib/cleaner/run.ts:56`). Status, hold, due date and note record an author; a hold cleared with `null` keeps none (`src/lib/tasks/hold.ts:36-37`), and priority keeps none (`src/lib/tasks/commands.ts:843-846`) |
| 11 | Worker asks, permission requests | **Push** (`worker-ask`, `permission-request`) | `src/lib/monitor/types.ts:215-224`; source `src/lib/monitor/seatTickSources.ts:883` | Row only (attention, operator asks) |
| 12 | Agent problem reports | **Push** as wake signals, read in full through `seat_tick_settings problemId` | `src/lib/memory/roleProblems.ts:97`; `src/lib/monitor/seatTickSources.ts:834` | Row only (role memory store) |
| 13 | Spawned children finished | **Push**: «Agent finished» notices (228 measured) and `child-terminal` | `src/lib/spawnNotice/sweep.ts:141`; `src/lib/monitor/types.ts:202-204` | Child ledgers (`seat-tick-v3`) |
| 14 | Messages from other projects' seats | **Push**: delivered as a message; a seat's cross-project writes are refused and must go this way | `src/lib/mcp/bindings.ts:6320`; refusal `:2170-2211` | Delivery receipts |
| 15 | Bridge directives (voice gateway) | **Push**: ordinary `send_message` with derived idempotent ids | `src/lib/bridge/directive.ts:3-15`; `src/lib/voiceCompanion/admission.ts:63` | Delivery receipts |
| 16 | Operator chat and relayed Telegram | **Push** as messages | `src/lib/orchestrator/relay.ts:131-142` | Delivery receipts |
| 17 | Deploys and releases | **Push** only for deploys the seat started (`deploy-settled`), automatic releases (`release-settled`, `release-blocked`), and a signal when the *latest* deployment ended other than `succeeded` (`src/lib/monitor/seatTickSources.ts:1678-1682`). An operator deploy that succeeds is never announced, and a failure followed within one check by a success is never seen (§1.2). The seat polls `deployment_status` (50 calls measured) | `src/lib/monitor/types.ts:208-214`; `src/lib/monitor/seatTickSources.ts:1291`, `:1766` | Two ledgers: runtime journal entities, read newest *started* first (`src/lib/runtime/deploymentLedger.ts:123-143`, order `:171-175`), and the checkout ledger file (`src/lib/selfUpdate/deployments.ts:6-12`). `deploy_*` lifecycle events are projected only when some caller runs `lifecycle_events` (`src/lib/mcp/bindings.ts:7985-7989`), carry only the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`), and the tick's event read filters by project (`src/lib/monitor/seatTickSources.ts:1943-1946`, `src/lib/lifecycle/journal.ts:724`); none exist in the retained window |
| 18 | Account and limit changes | **Nothing**, except the seat's own quota and credential incidents and lane pauses whose `account-usage` condition became true | `src/lib/monitor/seatQuotaRecovery.ts`; `src/lib/monitor/seatAuthIncident.ts`; `src/lib/monitor/seatTickSources.ts:1326-1346` | Quota observations in the registry; `limits_history` samples. Which accounts a project may use: `allowedAccountIdsForProject` (`src/lib/accounts/projectBindings.ts:440-453`) |
| 19 | Seat-tick setting changes | **Partly push**: operator instructions in full on every wake; the monitor note and the autonomy and Turbo overlays when they changed; on/off, cadence, auto-rotation, maintenance, curation and release settings only on the board card | `src/lib/monitor/report.ts:314`; `src/lib/monitor/types.ts:1345-1349`; fields `src/lib/monitor/seatTickSettings.ts:102-142` | Row with a row-wide author (`setBy`, replaced on every ordinary edit, `src/lib/monitor/seatTickSettings.ts:798-816`); nested settings and instruction lines keep their own authors (§4.4); autonomy and Turbo history |
| 20 | Disk and memory pressure, self-update, cleaner, maintenance | **Push** (signals and reasons) | `src/lib/monitor/types.ts:213`, `:225-229`; `src/lib/monitor/seatTickSources.ts:1752-1789` | Row only |

**The pattern.** Messages (rows 1, 13–16) are already pushed, durably and
idempotently. Owed outcomes (rows 4–6, 11–13, 17, 20) and failed publication
receipts (row 3) are already pushed by reasons and signals. The gap is every
change that is neither a message nor an obligation: rows 2, 3 (critic,
successful post), 4 (routine), 7–10, 17 (others' deploys), 18 and 19. Those
are exactly the rows behind the measured polling.

Every reason kind the tick has today (`src/lib/monitor/types.ts:231-250`)
stays a reason, and every signal stays a signal. The feed adds content to wakes
and one reason (§5.2); it replaces no reason and no signal. Where a signal
already pushes a change (row 3's failed receipt, row 7's optional red checks),
the feed's line for the same field is the routine record of the change and the
signal stays the obligation.

## 3. What the design builds on

- **Gathered sources.** A check loads the project's tasks and pipelines once
  (`prepareSeatTickProjection`, `src/lib/monitor/seatTickSources.ts:3256`), the
  forge cache view (`:2075`, `:3357`), the latest deployment (`:1678`), quota
  observations for paused lanes (`:1326-1346`), and the routed agenda with every
  open decision form and its stale evidence (`:3574-3589`). The feed's facts
  come from these objects plus reads named per source in §4.2 and §4.3: a
  deployment read in settlement order, archive reads by id for lanes that left
  the hot store, the decision rounds of in-scope tasks and seat rounds, and the
  feed's own rows. A check starts no subprocess and no network call; the one
  new network read (issues, §4.3) runs in the forge sweep.
- **Visible-line credit.** `visibleAgendaVersions` credits a frozen bullet only
  when its complete line is present in the frozen wake text
  (`src/lib/monitor/seatTick.ts:2580-2600`); `acknowledgmentLines` binds each
  credit to its line (`src/lib/monitor/types.ts:938-941`).
- **One landing transaction.** `settle` ends the outstanding wake inside one
  bounded patch, only while the wake still carries the expected key and
  dispatch token, and returns false otherwise
  (`src/lib/monitor/seatTickAccounting.ts:831-867`, transaction `:326-335`).
  The store lets that patch write a companion collection of the same database
  under both leases (`src/lib/state/sqliteStateStore.ts:3070-3076`) and checks
  write authority inside the transaction (`:3088`), which refuses writes during
  a release handoff (`:365-368`). Two limits matter here: the companion's
  `prepare` takes no argument and runs after *every* normal return of the
  operation, including `false` (`:3201-3206`), and `mergeRows` writes the
  records it is given without reading what the companion row holds
  (`:4287-4318`). Slice 2 changes both (§4.6).
- **Retirement.** A wake retired for a replaced seat moves to `retiredWakes`
  and its settlement credits nothing (`src/lib/monitor/seatTickAccounting.ts:773-824`).
- **Cursors that seal on first use** (`src/lib/monitor/seatTickSources.ts:1934-1942`).
- **Catch-up after outages** with a compact manifest and a separate transport
  budget (`docs/design/seat-tick-catch-up.md`, `src/lib/monitor/report.ts:427-430`).
- **Source gaps.** A failed source withholds only the reasons that rest on it
  and the wake names the gap (`src/lib/monitor/seatTick.ts:92-102`).
- **Project aliases.** `projectAliasKeys` returns every key that folds to a
  project through the alias map (`src/lib/projects/aliases.ts:92-96`).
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
| Deployments | P is one of the Viewer's own projects (`viewerOwnProjectKeys`, `src/lib/monitor/seatTickSources.ts:961-965`), the gate the deploy snapshots already use (`:924-926`) | every other project: the ledgers are installation-wide (`src/lib/runtime/deploymentLedger.ts:191-206`) |
| Settings | P's own row | — |
| Capacity | always: one entity per engine whose only value is a band (some account bound to P can take work, none can, unknown), computed from `allowedAccountIdsForProject` (`src/lib/accounts/projectBindings.ts:440-453`) | any account id, email, handle, plan or per-account number: the same disclosure as `hiddenAccountsSelectionRefusal` (`projectBindings.ts:540-551`), which any caller already receives. Per-account detail stays behind `account_limits`, read at the seat's request |

**Nothing a binding can withdraw.** Every admission rule above depends only on
the project key, the task's own record or static configuration, with one
exception the round-2 review found: per-account lines would have frozen an
account admitted under a binding that can be removed between preparation and
delivery (`src/lib/monitor/seatTickController.ts:2777-2802` re-reads the seat,
and the retry at `:1289-1310` resends `wake.text` unchanged). The capacity row
above removes that exception, so a revocation after preparation finds no
withdrawn detail in the frozen text. Legatus, whose scope can narrow, carries a
scope version checked at transport admission (§6).

Children stay with their existing ledger (`seat-tick-v3`); the feed does not
list them.

### 4.2 Three classes of record

The round-1 review showed that a net difference of current rows loses
outcomes; round 2 showed that a source window and a snapshot can each lose one
too. Each kind of record is assigned to one class, with its loss boundary.

**Transitions: captured once, kept until shown.** When a check first observes a
transition it writes a captured row (`t/`, §4.6) holding the minimised facts the
line needs (§4.10): the outcome enum, an 8-character revision, the instant, a
stage id and attempt number, an error hash. The line is rendered from that row,
never from the source, so a later eviction from a source window, a ledger page
or the hot store cannot take a captured transition away.

| Transition | Entity key | Source and why it is complete | Bound and its gap |
|---|---|---|---|
| A deployment settled | `deploy:<deploymentId>` | A read in **settlement order** with a keyset cursor per ledger, kept in the meta row: runtime journal rows by `(checkpoint_seq, id)`, where every write of an entity sets `checkpoint_seq` to the writing event's sequence (`src/runtime-host/journal.ts:3954`, `:3966-3973`); checkout rows by `(updatedAt, deploymentId)`, where every save sets `updatedAt` (`src/lib/selfUpdate/deployments.ts:30-40`). At most 20 rows per check; a 21st row proves more, the cursor stops at the 20th and the next check continues, so a burst is paged and nothing is skipped. Equal positions are ordered by id. Deployments seen nonterminal are also read by id until they settle (`ledgerDeployment`, `src/lib/runtime/deploymentLedger.ts:218`), at most 20, which covers a checkout clock that steps backwards | none while the ledger keeps the row. An unreadable ledger keeps its cursor and the wake names «deployments not read since <time>» |
| A stage attempt ended | `attempt:<lane>/<stage>/<n>` | the lane record keeps every attempt of every run (`src/lib/pipelines/types.ts:922`). Open and recently closed lanes are in the hot store the check loads; a lane the feed holds a baseline for that has left the hot store is read by id from the archive (`loadArchivedPipelinesForOwnership`, `src/lib/pipelines/store.ts:1403-1409`), at most 50 per check, and its attempts after the baseline are captured | a lane that *started and was archived* between two feed observations was never seen. Archival waits three days after a lane closes (`src/lib/pipelines/store.ts:1349`), so this needs two feed observations more than three days apart; the wake then names «lanes that started and closed between <t1> and <t2> may be missing; read list_pipelines state closed». Archived lanes not yet read are counted in the coverage line |
| A decision round ended (answered, skipped, rejected, withdrawn) | `form:<roundId>` | the round record (`decision`, `src/lib/prototypeReview/types.ts:72`, `:133`) and the dismissal record (`src/lib/prototypeReview/read.ts:26`); each round has its own key, so a round answered and its successor published are two entities | a round evicted from storage before any check saw it ended (`SEAT_ROUNDS_LIMIT`, `seatRounds.ts:22`): the eviction history names it, and the wake counts it |

**Forge snapshots: what two proven sweeps show.** The sweep reads one current
state per pull request and writes it over the previous row by number
(`src/lib/forge/sweep.ts:302-306`); the issue read of §4.3 does the same. A
snapshot cannot show a transition that two sweeps did not separate, and the
design promises exactly what a snapshot proves:

| Observation between two proven reads | Line |
|---|---|
| number unknown to the baseline, created after the previous proven read, now open | «opened» |
| the same, now closed or merged | «opened and closed between two sweeps» (or «… merged …»): the row's `createdAt` proves it opened, its state that it ended |
| state differs from the baseline | the new state: closed, merged, reopened |
| state equal, `updatedAt` moved | «updated <time>, still <state>»: this is how a comment, a label added and removed, or a close and reopen between sweeps reads |
| labels or title differ | the net change («labels +bug −triage», «title changed») |

Units come only from a read that proves coverage (§4.3): a page whose oldest
row reaches back to the previous proven read, or a full read that returned
fewer rows than its limit. An unproven read yields no unit and no departure;
the wake names the gap with its age. The coverage line always carries «forge
rows are sweep snapshots», so a seat never reads «updated» as «nothing
happened». Occurrence-level history (GitHub's issue events) is deferred (§10):
the requirement asks the seat to see what is new on an issue, which «updated»
with the current state delivers.

**Standing facts: compared with the value last shown; intermediate values
coalesce.** These are task fields, a lane's state and cursor, a round's
staleness, critic and publication state, settings and capacity bands. The
reason for each loss boundary: the seat acts on the current value, and an
intermediate value of these fields asks for no action the current one does
not. The loss is still made visible where the record allows it:

- **Edited and restored.** `patchTask` and the settings writer record, per
  changed field, who changed it and when (§4.4). A field whose last edit is
  newer than the value last shown while the value equals it renders as
  «priority edited and restored (operator, 10:41)».
- **Folded counts.** Lane state changes between checks are folded into the
  attempt transitions above, which carry the outcome.
- **No marker.** Capacity bands keep no edit history; an intermediate band is
  lost by design and the line shows the net difference.

### 4.3 Entities, facts and sources

A fact vector holds only fields a seat decides on. Volatile fields that move
with every heartbeat (liveness, progress estimates, token counts, the merge
runner's «waiting for …» list) stay out, so a check with no meaningful change
yields no line.

| Kind | Facts stored (minimised, §4.10) | Author source | Source time |
|---|---|---|---|
| task | status; hold kind, note hash, `until`; due date; priority; accepted (`chosen`); title hash; open lane count | per-field provenance (§4.4) | the field's own edit instant |
| lane | state; cursor stage; pause author and condition kind; PR number; merge state; `merge.reason` while the state is `updating` or `blocked`; sorted `optionalFailedChecks` | pause actor (`src/lib/pauseResumeActor.ts:1-5`) | attempt, pause or `merge.updatedAt` |
| attempt (captured) | verdict (passed, failed, needs decision, cancelled); stage id; attempt number | — | the attempt's end |
| form | phase (waiting, answered, skipped, rejected, withdrawn); sorted stale codes; critic outcome; Telegram receipt state; delivery phase | `decidedBy` (`src/lib/prototypeReview/types.ts:83`); dismissal `by` | the decision, dismissal, critic or receipt instant |
| pr (snapshot) | state; head (8 chars); title hash; lane link; `createdAt`; `updatedAt` | — | `mergedAt`, else `updatedAt` (kept by slice 3) |
| issue (snapshot) | state; sorted labels; title hash; `createdAt`; `updatedAt` | — | `updatedAt` |
| deploy (captured) | phase; revision (8 chars); error hash | — | `updatedAt` of the settled record |
| settings | enabled; wake interval; `until`; autonomy active and its end; Turbo active; releases enabled; auto-rotation enabled and threshold; maintenance enabled, interval and window hash; curation enabled and interval; instruction revision; monitor note revision | per-field provenance (§4.4) | the field's own edit instant |
| capacity | per engine: some bound account can take work, none can, unknown | — | observation instant |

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
  the wake names the gap. The Telegram receipt state is a fact for all three
  receipt cases of inventory row 3; the failed-receipt signal stays the
  obligation.
- **Pull requests.** Every row of P's repository in the forge cache. Slice 3
  adds a listing to the repository view (a read-time iterator over rows the
  view already indexes, `src/lib/forge/cache.ts:411-437`), keeps `updatedAt`
  where the sweep drops it today (`src/lib/forge/sweep.ts:302-306`), and
  records per read whether it proved coverage: a page that overlapped the
  previous read (`:231-243`) or a full read that returned fewer than
  `FORGE_FULL_LIMIT` rows (`:30`, `:244-250`). This record is separate from
  `completeSince`, whose meaning for the pull-request chips stays as it is.
  Measured: no repository is near the full-read limit today (largest 3,129,
  §1.2). Fresh when the repository's last proven read has no error and started
  within twice the live interval (6 minutes, `sweep.ts:24`); otherwise the wake
  names the gap with its age and the feed derives no change from that
  repository, including no departure.
- **Issues.** The 40-issue proposal page cannot carry changes (inventory row
  9), so slice 3 adds one read to the sweep of each seated repository: the issues
  of all states sorted by last update, newest first, 100 per page, with number,
  title, labels, state, `createdAt` and `updatedAt`. It uses the pull-request
  page's completeness proof: the page proves coverage when its oldest row
  reaches back to the previous proven issue read's start, or when it holds
  fewer than 100 rows. An empty page proves «nothing changed» only when no
  issue is known for the repository; once issues are known it proves nothing
  (a renamed repository answers an empty list, `sweep.ts:235-238`) and the
  window is a gap. An unproven page retries once with 1,000 rows (the search
  ceiling); a retry that returns 1,000 rows without reaching back also proves
  nothing and records the window as a gap. Each read records its start, its
  proof, its outcome and its error, also when it finds nothing, so a fresh
  empty read and a failed one are different records. Rows whose number is a
  known pull request are dropped. Freshness follows the pull-request rule. An
  issue leaves the scope only when a proven read shows it closed; absence from
  a page never counts as a departure.
- **Checks.** Covered for lanes in a *live* merge-queue state, where the runner
  reads the checks every 60 s: a required red check on an unchanged head names
  itself in `merge.reason` when the runner blocks (`src/lib/forge/autoMerge.ts:556`)
  and while a branch update is outstanding (`:551-554`), and an optional red
  check enters `optionalFailedChecks` (`:546-548`). Not covered, and named in
  the coverage line: (a) a lane in `blocked`, whose checks the runner stops
  reading (`nextReadAt` null, `:586-591`; queue admission of live states only,
  `:1850-1856`), so a rerun that turns green on the same head is invisible to
  every reader the feed has; the line names those lanes («checks not re-read
  since the block: lanes p1a2, p3b4») and the seat reads them itself; (b) pull
  requests outside the merge queue (external ones, and finished lanes whose
  merge policy is off). Reading either would put a per-pull-request network
  call into the sweep; §10 defers it.
- **Deployments.** The settlement-ordered read of §4.2, gated by §4.1. It
  replaces nothing the check already does: for Viewer projects the check
  already calls `ledgerDeployments(20)` (`src/lib/monitor/seatTickSources.ts:924-926`),
  which rebuilds a temporary start-time table over every deployment row on
  each call (`src/lib/runtime/deploymentLedger.ts:151-168`). The feed's journal
  read selects two columns of deployment rows through the `(kind, id)` primary
  key and decodes only the rows it returns; the checkout read parses the file
  the existing read already parses (0.59 ms for 252 rows, §1.3). The journal
  cost on an installation with many deployment rows is **inferred** from the
  query shape; this machine's journal holds none.
- **Capacity.** Quota observations of the accounts `allowedAccountIdsForProject`
  admits, read the way the pause conditions read them
  (`src/lib/monitor/seatTickSources.ts:1326-1346`) and folded into one band per
  engine; a stale observation reads `unknown` (`:1340`).

Transitions with no lasting entity state (a delivery held, a permission denied,
a CLI updated) keep travelling through the lifecycle journal and its owed-event
rule (`src/lib/monitor/seatTick.ts:341-354`).

### 4.4 Provenance and urgency

**Tasks.** Today a cleared hold keeps no author (`src/lib/tasks/hold.ts:36-37`
returns nothing for `null`, and the previous hold's `by` may name a different
actor), and priority, title and acceptance keep none at all
(`src/lib/tasks/commands.ts:843-846`). Slice 1 therefore records provenance
where every transport already passes its caller: `patchTask`
(`src/lib/tasks/commands.ts:638`). For each field in §4.3 that the patch
actually changes, it writes `fieldEdits[field] = { by, conversationId?, at }`,
with `by` taken from `options.actor` (`operator` from the board route, `agent`
with the conversation from the MCP tool) and `system` when the caller passes
none. `createTask` records the creator the same way.

**Settings.** The row-wide `setBy` and `updatedAt` are replaced on every
ordinary edit while unchanged fields are carried over
(`src/lib/monitor/seatTickSettings.ts:798-816`), so they prove who made the
*last* edit and nothing about any one field. The feed never derives a field's
author from them. It uses the authors that already exist per field: each
nested setting keeps its own `setBy` (maintenance and curation `:95-101`,
auto-rotation `:103-109`, autonomy `src/lib/monitor/autonomy.ts:16-25`, Turbo
`src/lib/monitor/turbo.ts:65-73`, releases `src/lib/release/settings.ts:3-5`),
and each instruction line its `author` and `at`
(`src/lib/monitor/seatTickInstructions.ts:5-9`). For the top-level fields
(`enabled`, `wakeIntervalMinutes`, `until`, `monitorPrompt`) slice 1 adds the
same `fieldEdits` map in `applySeatTickSettingsChange`
(`src/lib/monitor/seatTickSettings.ts:555`), the one writer, which already
holds `context.actor`. An older release normalises the row field by field and
drops what it does not know (`normalizeRow`, `:277-304`), so after a rollback a
top-level field can lose its entry; the rule below then lists it as «author
unknown», which is the safe side.

A differing field is classified from its provenance:

| Provenance of the field's last edit | Treatment |
|---|---|
| the current seat's own conversation, at or after the value last shown | **self**: credited at landing by proof (§4.6), counted, never listed |
| the seat's parallel self (`via.deputy` on settings; a deputy conversation on tasks) | listed, attributed to it, routine |
| `operator`, or settings actor kind `gateway` | listed, **urgent** |
| an earlier seat of this project | listed, attributed to it, routine |
| another agent's conversation (a worker, another project's seat writing under an operator-quoted `crossProjectRequest`), or settings actor kind `agent` | listed with that conversation's short id, routine |
| `system` | listed as «Delegatus», routine |
| none, settings actor kind `unidentified`, or an entry older than the value last shown (a writer that bypassed the recording function) | listed as «author unknown», **urgent**: the conservative rule |

Settings actor kind `manager` is the seat: self when the conversation and the
epoch match the wake's seat, otherwise an earlier seat. Slice 1 measures the
share of «author unknown» changes in shadow; above one per day per project it
names the writer that bypasses the recording function as a defect to fix.

### 4.5 What a change is; credit units

A **credit unit** is `(entity key, field, to-hash)`. A change of a standing
fact or a snapshot yields one unit per differing field; a captured transition
yields one unit for its occurrence. An entity that entered the scope yields one
`present` unit; one that left yields one `absent` unit. A unit carries the
author and source time from §4.3–4.4.

### 4.6 Store, cursor and acknowledgement

**Collection.** The feed keeps its rows in a new collection, `seat-feed`, of
`state.sqlite`. It cannot share `seat-tick-v3`: that collection decodes
strictly (`src/lib/monitor/seatTickAccounting.ts:269-270`), its decoder
accepts only known row kinds (`:82-93`), and a strict collection throws on a
row it cannot decode (`src/lib/state/sqliteStateStore.ts:3826-3836`), so an
older release reading a feed row there after a rollback would fail its whole
tick. Rows, all under the canonical project key:

- `b/<project>/<entity>`: the baseline, per field the hash last shown, the
  compact value needed to render a later `from`, and at most two `maybe` hashes
  (below); plus `shownAt`, the epoch of the seat that saw it, and `creditedBy`
  (the prepared revision of the plan that wrote it);
- `p/<project>/<entity>`: a pending marker for standing facts and snapshots,
  holding per differing field the instant a check first saw it differ and the
  hash it differed to; written by that check, trimmed as fields are credited,
  deleted when nothing differs;
- `t/<project>/<transition>`: a captured transition (§4.2) with its first-seen
  instant, author and renderable facts; deleted when credited;
- `w/<project>/<wake key>`: the frozen credit plan of a prepared wake (below);
- `m/<project>`: the meta row: seal instant, scope version, coverage counts
  (§4.9), the deployment keyset cursors and watched deployment ids, the issue
  and pull-request proven-read windows, the instant of the last feed
  observation, the fruitless-landing count and the `changes` wake instants of
  §5.2, and the dropped-transition counter of §4.9;
- `s/…`: the shadow namespace of slice 1 (§7.1), never read by delivery.

**Credit plan.** When a wake is prepared, the feed freezes its plan: for each
rendered line, the exact line and the credit units it renders; for self units,
the proof (field, provenance conversation, provenance instant, to-hash); the
prepared revision; the seat epoch; the scope version (Legatus, §6). The plan is
written as the `w/` row in the same transaction that makes the wake outstanding:
the accounting's `prepare` writes the wake in one bounded patch and returns
false when the row moved or already holds a wake
(`src/lib/monitor/seatTickAccounting.ts:652-666`, called at
`src/lib/monitor/seatTickController.ts:2755`). That patch carries the plan as
its companion write, written only when `prepare` returned true. The wake in
`seat-tick-v3` keeps its existing shape (`:139-148`), so an older release
decodes it unchanged. A line lists only the units whose field segment it
actually prints (§4.9).

**Store change (slice 2).** The companion's `prepare` gains two arguments: the
operation's return value, and a reader of the companion collection that reads
inside the same transaction and spends the same row budget. Today `prepare`
takes no argument and runs after every normal return
(`src/lib/state/sqliteStateStore.ts:3201-3206`), and `mergeRows` writes blindly
(`:4287-4318`). With the change, every conditional the feed needs is evaluated
inside the transaction that commits it.

**Landing.** The credit is the companion write of `settle`
(`src/lib/monitor/seatTickAccounting.ts:831-867`), so the landing record and
the feed rows commit together or not at all:

1. The feed's `prepare` returns an empty patch unless `settle` returned true.
   `settle` returns true only when the outstanding wake carries the expected key
   and, when given, the expected dispatch token, state and operation
   (`:833-836`). A wrong key or token, a superseded wake and a second settlement
   of the same wake therefore change no feed row: baseline, markers, captured
   transitions, cursors, counters and the plan row all stay as they were.
2. On `landed`, the plan row is read through the transaction. A line's units
   are credited when its complete line is present in the frozen wake text, by
   the rule `visibleAgendaVersions` uses (`src/lib/monitor/seatTick.ts:2580-2585`).
3. Self units are credited by their proof alone: the landing confirms the
   field's provenance still names the wake's seat conversation and epoch. The
   rendered count («4 changes you made are not listed») credits nothing, so a
   truncated count line changes no credit.
4. Each baseline row is read through the transaction and written only when the
   plan's prepared revision is newer than its `creditedBy`, so an older plan can
   never overwrite a newer credit. A credited field's `maybe` hashes are
   cleared.
5. Credited pending fields are trimmed, credited captured transitions deleted,
   the fruitless count and the dropped counter updated (§5.2, §4.9), and the
   plan row deleted.
6. On `unsent` (proven non-delivery), only the plan row is deleted; nothing is
   credited.
7. Write authority is checked inside the transaction
   (`src/lib/state/sqliteStateStore.ts:3088`); during a release handoff the
   write is refused (`:365-368`). A throw inside the transaction rolls both
   writes back, as any throw in `settle` does today (for example
   `seatTickAccounting.ts:842`); the check ends in error, the wake stays
   outstanding, and the next check observes its delivery again and calls
   `settle` (`src/lib/monitor/seatTickController.ts:1458-1462`). That retry
   path is inferred from the call site; slice 2's fault injection proves it.

The other accounting paths that end a wake carry the same companion and delete
the plan row without credit when they return true: `cancelUndispatched`
(`seatTickAccounting.ts:738-745`), `settleAbsent` (`:748-757`) and
`settleRetired` (`:817-824`). A retired wake's units therefore stay pending for
the successor.

**Orphaned plans.** A plan row whose wake key is neither the outstanding wake
nor a retired wake was ended by a release that does not know the feed (a
rollback between preparation and settlement): the older release decodes the
wake (`seatTickAccounting.ts:139-148`) and settles it without a companion
(`:831-867`). Whether its lines reached the seat is unknown. At the start of
each check, in one bounded patch, the feed reconciles each orphan:

- if the plan's seat epoch is the current seat's, every standing-fact or
  snapshot unit in it adds its to-hash to that field's `maybe` list on the
  baseline (at most two, newest kept). A field is pending while its current hash
  differs from the baseline *or* while `maybe` holds a hash other than the
  current one. A field that went from A (baseline) to B (shown by the orphaned
  wake) and back to A therefore renders once as «head a1b2c3d4 again (a wake
  may have shown e5f6a7b8)»;
- captured transitions in the plan stay pending and render again;
- the plan row is deleted. With a different epoch the plan row is deleted and
  nothing else changes, since the seat that may have seen it is gone.

Delivery stays at least once: the cost of an orphan is a repeated line.

**Seal.** The first check for a project writes the baseline from current facts
and shows nothing, as the lifecycle cursor seals
(`src/lib/monitor/seatTickSources.ts:1942`). A later release that adds an entity
kind raises the scope version and seals only the added kinds. A project seals
only when no key in `projectAliasKeys(P)` holds a meta row (§4.8).

### 4.7 Idempotency

- Same records, same baseline, same pending and captured rows: same lines,
  same plan.
- Settling the same landing twice: the second `settle` returns false and the
  feed's `prepare` writes nothing. Replaying a plan is refused row by row by
  `creditedBy`, read inside the transaction.
- A failed landing transaction leaves the wake outstanding and every unit
  pending; the next check settles it again.
- A capture is keyed by its transition, so observing the same settlement twice
  writes the same `t/` row.

### 4.8 Durability

- **Viewer restart and deploy.** Baseline, markers, captured transitions, plans
  and meta live in `state.sqlite`; standing facts are recomputed from durable
  records at the first check; the credit commits with the landing. The tick runs
  only in the release that owns traffic
  (`src/lib/monitor/seatTickController.ts:3089-3097`), and every feed write
  checks write authority inside its transaction (§4.6).
- **Rollback to a release without the feed.** That release never opens
  `seat-feed`. A wake it settles that the feed prepared leaves an orphaned plan,
  reconciled as §4.6 states. On roll-forward the baseline is older than the
  records and the first wake lists the net changes since, bounded by the scope;
  transitions that settled meanwhile are read by the keyset cursors from where
  they stopped.
- **Seat rotation.** The baseline belongs to the project. A successor sees the
  units pending since the last wake that landed with either seat. A per-seat
  baseline (the way `noteShown` resets, `src/lib/monitor/types.ts:1338-1345`)
  would hand each successor its whole board, about 650 entities here (§1.2),
  which is the bulk the rotation handoff exists to compress. A wake taken back
  from a revoked seat credited nothing (§4.6), so its units reach the
  successor's first wake.
- **Project succession.** A folder can change key (directory, local repository,
  remote repository; AGENTS.md), and the alias map can fold two keys that each
  already hold feed rows, for example a local repository acquiring the origin
  of a remote key another checkout already uses.
  `followProjectSuccessions` copies tick settings and state only when the new
  key has none (`src/lib/monitor/seatTickController.ts:3044-3062`), which would
  strand rows here, so the feed does not copy. It folds on read: every read of
  P's rows reads the prefixes of every key in `projectAliasKeys(P)`
  (`src/lib/projects/aliases.ts:92-96`). Per entity, a canonical-key row wins
  over an alias row, and between alias rows the later `shownAt` wins; pending
  markers merge per field with the earliest first-seen instant; captured
  transitions and plans are a union by key; cursors take the earlier position,
  so a ledger may be re-read and is never skipped; the capture is idempotent
  (§4.7). Every write goes to the canonical key and deletes the alias rows of
  the same entity in the same transaction. Nothing is moved in batches, so a
  restart has nothing half-done, and a rotation at the same time sees the same
  folded rows.
- **Outage.** The standing-fact difference is bounded by the scope; the
  transitions accumulated are bounded by their sources (§4.2) and by the
  feed's own retention (§4.9). An outage longer than the archive delay names
  its lane window (§4.2). A catch-up wake renders the feed in its compact
  manifest form within its own budget (`src/lib/monitor/report.ts:427-430`).

### 4.9 Size, order and guaranteed progress

- **Allowance.** The section has its own allowance of 2,400 UTF-8 bytes,
  added to the dynamic budget the way the task and form pages add theirs
  (`src/lib/monitor/report.ts:334-335`). A byte bound is also a character
  bound, since no character is shorter than one byte. It sits right after «Why
  you were woken», ahead of every section the length bound can cut. Inside it,
  fixed lines have fixed byte bounds: heading 120, overflow 160, self count 80,
  coverage 240, together 600. Item lines get the remaining 1,800 bytes: at most
  9 lines of at most 200 bytes each.
- **Lines.** One line per entity; the captured attempts of one lane render as
  segments of that lane's line. Its head (kind, id, a title cut to 60 bytes
  at a code-point boundary after redaction) is at most 100 bytes; each field
  segment is at most 100 bytes (a label list at most 6 names, then «+N»); so a
  head with one segment always fits in 200 bytes and every line carries at least
  one unit. Further segments are appended in a fixed order while the line stays
  within 200 bytes; segments that do not fit stay pending, and the plan names
  only printed segments. The bounds are in bytes, so a Ukrainian title (two
  bytes per Cyrillic letter) and an ASCII one obey the same arithmetic.
- **Order and the reserve.** Pending units are ordered by the instant they were
  first seen pending, then by entity key and field. The first 5 lines of a page
  are reserved: each serves the entity of the oldest unit no earlier line on the
  page serves, with that unit as its first segment. The remaining (at most 4)
  lines take urgent units, oldest first, then the oldest of the rest. Each
  landed page whose reserved lines are visible therefore credits at least the
  min(5, pending) oldest units, whatever arrives meanwhile, urgent or not. A
  unit with N older pending units is credited within ⌈(N + 1) / 5⌉ such pages.
  Later arrivals sort after it and can never take its place in the reserve.
- **Overflow.** One line counts the rest by kind with the oldest pending time.
  It credits nothing. While pending units older than the landed wake remain,
  `changes` is due again under the caps of §5.2. A catch-up wake carries compact
  feed lines within the manifest's own budget, which drains an outage's backlog
  in fewer wakes.
- **Coverage line.** Always present, within 240 bytes, with a stable version so
  it creates no pending unit and no wake by itself. It names sources in a gap
  (with age while it fits), what is uncovered by design (checks of blocked lanes
  and outside the merge queue), archived lanes not yet read, entities over the
  coverage cap, dropped transitions, and «forge rows are sweep snapshots». When
  it would exceed 240 bytes it drops ages first, then lists short source names
  and a count.
- **Coverage cap.** At most 3,000 entities per project are compared. Coverage
  is deterministic: kinds in the order form, lane, deploy, settings, capacity,
  pull request, issue, task, and newest first by creation within a kind. Over
  the cap, the rest are *uncovered*: no baseline row, no comparison, no line;
  the coverage line counts them and the contract treats them as unread (§5.5).
  An entity entering coverage is never sealed silently: one created after the
  previous feed observation renders as «new»; any other renders as «now
  covered; earlier changes not tracked» with its current values, as one
  `present` unit. A task displaced by the cap and later readmitted therefore
  shows its current state, and the seat is told that what happened while it
  was uncovered is unknown. The largest measured scope is about 650 entities
  (§1.2, inferred), well under the cap.
- **Captured transition retention.** At most 1,000 `t/` rows per project. At
  the bound the oldest is dropped, and the meta row's dropped counter records
  the count, the oldest instant and the kinds. The coverage line names «N
  transitions dropped before delivery since <t>; read deployment_status and
  list_pipelines» until a landed wake shows that line, which credits the
  counter.
- **Row size.** A baseline, marker or captured row holds enums, 16-hex-character
  hashes, identifiers, 8-character commits, instants, numbers and at most 6
  redacted label names of at most 32 bytes, so it stays under 512 bytes by
  construction. A value that cannot be bounded is stored as its hash and
  rendered as «changed». A plan row holds at most 9 lines of 200 bytes plus
  their unit keys and proofs: under 8 KB.
- **Budget of a landing.** A landing writes at most 9 lines' units plus at most
  200 self units, their pending trims and captured deletions, the meta row and
  the plan deletion; further self units wait for the next landing. The bounded
  patch allows 4,096 rows (`src/lib/state/sqliteStateStore.ts:3072`).

### 4.10 Privacy: what never enters the feed

Minimisation happens before a value is stored or truncated:

- Baseline, marker, captured and plan rows hold no free text except the exact
  rendered lines in a plan, which are produced by the rule below: task titles,
  hold notes, pull request and issue titles, and deployment errors are stored as
  hashes; label names pass the redactor first and any name it alters is stored
  as a hash.
- A line takes current text from the source record at render time, runs
  `redactMonitorText` over the whole first line (secrets, emails, paths,
  `src/lib/monitor/redact.ts:38`, `:45-57`) and only then bounds it, as
  `redactBounded` does (`:59`). A previous text is never rendered: a title
  change reads «title changed».
- Never in a line: transcript text, task `details`, attachments, operator chat,
  Telegram and relay message bodies, decision answers and comments (the answer
  arrives as its own message), issue bodies and comments, any account identity
  or per-account number (§4.1), credential detail, entities §4.1 does not
  admit, and fields a linked replica keeps local.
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
- deploy 1a2b3c4d failed (10:02)
- deploy 9e8f7a6b succeeded (10:06)
- pr #9001 opened and closed between two sweeps, outside any lane
- issue #9002 opened [bug]; issue #8890 updated 10:12, still open
(3 more pending since 09:58: lane 2, task 1. Next page at the next check.)
(4 changes you made are not listed.)
Coverage: all sources read; forge rows are sweep snapshots. Not covered: checks of lane p2c3 (blocked) and of pull requests outside the merge queue.
```

### 5.2 Immediate wake, deadline or the next tick

Checks keep running every five minutes
(`src/lib/monitor/seatTick.ts:146-153`); the existing reasons keep their rules.
The feed adds one reason kind, `changes`, to the stable list
(`src/lib/monitor/types.ts:231-250`). It is its own reason: it does not need
open work, which today's interval reason requires
(`src/lib/monitor/seatTick.ts:307-325`, `:1550-1563`). A pending unit becomes
due as `changes` by its kind:

| Kind of unit | Due | Deadline from the change to a wake carrying it (seat designated, tick on) |
|---|---|---|
| **Urgent**: attributed to the operator or to an unknown author (§4.4), a form round that turned stale, a form withdrawn by anyone other than the seat | at the next check | 5 minutes |
| **Routine, wake-capable**: lane and attempt transitions, form critic and publication, pull requests and issues opened or closed, deployments, settings changed by others | once the project's wake interval has passed since the last landed wake (one hour by default, `src/lib/monitor/seatTick.ts:123`) | the wake interval plus 5 minutes |
| **Ride**: capacity bands, issue labels, «updated» and titles, pull request head and title | when the oldest ride unit has waited 4 hours | 4 hours 5 minutes |
| **Backlog**: units older than a landed wake's preparation remain | at the next check after that landing | 5 minutes after the landing |

Any wake raised earlier for any reason carries pending units first, so these
are upper bounds. A quiet board with an enabled tick, an idle seat and no
prior landing therefore receives an issue comment («updated») and a label
change by the ride deadline, with no other wake and no discovery poll.

**Caps.** At most four `changes` wakes per rolling hour per project, all causes
together, and at most six non-urgent `changes` wakes (routine, ride, backlog)
per UTC day per project; the meta row keeps their instants. When the hourly cap
holds, due units wait for the next free slot, which adds at most one hour to any
deadline above. When the daily ceiling is spent, non-urgent units ride any other
wake and are otherwise due at the first check of the next UTC day, and the wake
that spent the ceiling says so in its coverage line. Six a day is the ride
deadline's own rate (one per 4 hours), so on a quiet board the ride deadline
holds unless routine or backlog wakes spent the day first. Urgent units are
exempt from the daily ceiling, because the operator's own edits are what the
requirement asks to reach the seat at once. A unit also waits its page turn
(§4.9): it is first shown by its deadline when it is among the five oldest
pending, otherwise within ⌈(N + 1) / 5⌉ landed pages. The caps bound the added
cost (§7.5).

**Off.** A project whose tick is off gets no wake; its units wait.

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
| Deployment-priority wake | `gatherSeatTickDeployInput` replaces the full gather (`seatTickController.ts:2538-2552`); it builds paused lanes only, no tasks, no events, `pullRequestsObserved: false` (`src/lib/monitor/seatTickSources.ts:3451-3465`), and skips the pre-dispatch refresh (`seatTickController.ts:2552`) | the feed computes nothing on this path and reads no source. The section renders only captured transitions already in `t/` rows, oldest first under the same reserve, and its coverage line reads «this deploy wake skipped the board read; changes since <last feed observation> arrive at the next check». Standing-fact markers and anything not yet observed stay pending or unobserved, so an operator task edit made meanwhile is neither sealed nor credited and reaches the next wake. The fast path keeps its speed: the added work is one prefix read of the feed's own rows |

On every other path the feed computes once per check, after the gather, from
the same task and lane objects the gather projected. The pre-dispatch refresh
(`refreshSeatTickEvidence`, `seatTickController.ts:2552`) does not recompute
it; a change landing between the feed's computation and dispatch is observed at
the next check.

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
kind over the cap, archived lanes not yet read, dropped transitions, the checks
of blocked lanes and of pull requests outside the merge queue.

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

**One switch.** Slices 4 and 5 ship dark. One per-project setting turns on the
`changes` reason and the new contract together, and turning it off restores
both. Added `changes` wakes therefore never run beside the board-pass clause,
and a source in a gap under the switch is read by the seat as the coverage line
directs, which costs what reading that source costs today. The switch's
enablement and stop rules are in §7.5.

## 6. Legatus

Legatus is one seat above every project of an installation
(`docs/design/legatus/build-plan.md`, slice 2). Its seat, its 30-minute tick and
its event wakes are open in PR #4535. Read at its head `283350e0`, four facts
decide how the feed serves it:

- **The agenda is an episode notification.** A trigger inserts one
  `legatus-question` entry when a form starts waiting and retires it when the
  round is answered, withdrawn or removed (`src/lib/monitor/seatAgendaSchema.ts:5-54`).
  `acknowledgeSeatAgenda` clears `pending` once a wake delivers the entry
  (`src/lib/monitor/seatAgenda.ts:61-73`), while the form may still wait. The
  agenda therefore says «a form started waiting» exactly once per episode.
- **The agenda has no recipient scope.** Every source project's question is
  stored under target `''` with the task's raw project in `source_project`
  (`seatAgendaSchema.ts:27-34`); `pendingSeatAgenda` selects `target = ''` with
  no predicate on the source project before its `LIMIT`
  (`seatAgenda.ts:48-57`), and the wake prints the project and the task
  (`src/lib/monitor/seatTick.ts:1171-1178`).
- **The Legatus gather is empty.** `gatherLegatusInput` passes no pipelines,
  tasks or signals (`src/lib/monitor/seatTickSources.ts:3491-3497` at that
  head), so no roll-up can come from reusing it.
- **Legatus decides on its own path.** `seatTickDecision` hands a Legatus
  project to `decideLegatus` (`seatTick.ts:1139-1140`), which wakes only for
  agenda entries or when its interval elapsed (`:1187-1199`).

**One authoritative scope.** Slice 6 computes the Legatus scope once per
check: the set S of project keys the Legatus owner's workspace principal may
read, by the filter the cross-project decisions read uses
(`docs/design/legatus/build-plan.md:312-318`), expanded through
`projectAliasKeys` because `source_project` holds raw keys. S is applied before
any limit and any storage to all three paths that can disclose a project:

1. the roll-up (below) builds entities for projects in S only;
2. `pendingSeatAgenda` for Legatus adds `source_project IN (S)` to its query
   before `LIMIT`, so a page of questions from projects outside S never
   starves a visible one and never prints;
3. installation facts: deployments only when S contains a Viewer project key
   (the §4.1 gate), and capacity as engine bands only.

The plan freezes a hash of S. Transport admission checks it on both send paths:
the initial path already passes an admission guard into delivery
(`src/lib/monitor/seatTickController.ts:2797-2801`), and the retry path, which
passes none today (`:1308-1310`), gains the same guard. A mismatch refuses with
a new permanent reason, `feed-scope-changed`, which joins
`SEAT_TICK_PERMANENT_REFUSALS`; a refusal that proves nothing actuated is
released under its key (`src/lib/monitor/seatTickRefusal.ts:68-73`;
`seatTickController.ts:1332-1343`), and the next check prepares a fresh wake
under the current S. Once delivery has admitted the message, the text has
reached the seat's queue, which is the boundary every message has today.

**Roll-up per project in S**, each with its adapter:

| Fact | Adapter |
|---|---|
| forms waiting on the operator: count and oldest age band | `operatorDecisions(project, tasks).decisions` (`src/lib/prototypeReview/read.ts:121-142`) filtered by `!round.decision`. That read also returns saved answers whose delivery needs attention (`:118-120`, `:127-130`, `:135-136`); those have a decision and so leave the count |
| lanes waiting on a decision | hot lanes of the project with state `needs_decision` |
| seat state: designated or none; credential incident open | `activeOrchestratorSeats` (`src/lib/orchestrator/seats.ts:1026`); the project's tick state `authIncident` (`src/lib/monitor/types.ts:1194`) |
| tick on or off; autonomy active | the project's settings row |

Installation facts, subject to rule 3: deployment settlements by the §4.2 read,
and engine capacity bands.

**Decision path.** `decideLegatus` gains the `changes` reason: after agenda
entries and before the interval test, urgent units (a deployment that failed or
rolled back, a credential incident opening on a project seat) wake an eligible
idle Legatus seat at the next check, under the cap of §5.2. Everything else in
the roll-up rides the agenda and interval wakes (30 minutes).

| | Project seat | Legatus |
|---|---|---|
| Scope | one project (§4.1) | S, applied to roll-up, agenda and installation facts |
| Entities | §4.3 | the roll-up above |
| Per-form notification | — | PR #4535's agenda, filtered by S; the feed lists no per-form entity, so a form is announced once |
| Left out | — | single task edits, routine lane progress, pull requests and issues: the project seats own them |
| Urgent | operator or unknown author | failed or rolled-back deployment; seat credential incident |
| Wake interval | project setting, default 1 h | Legatus setting, default 30 min |
| Cursor | baseline under the project key | baseline under the Legatus project key, independent of every project's baseline |

Cost of the Legatus gather: one roll-up read per project in S per Legatus
check, 14 seated projects measured (§1.2), every 30 minutes. Reading
`operatorDecisions` for each project reuses the tasks the read loads.

**Deferred for Legatus:** roll-ups across linked machines, the voice call's
spoken digest (a third, independent cursor keyed by the call's owner, reading
the Legatus baseline without advancing it), shadow-answer trust signals, a
machine load band and a count of answers awaiting delivery. The voice gateway
keeps speaking the reports seats file
(`src/lib/voiceCompanion/deliveryPaths.ts:22-23`).

## 7. Migration and rollout

### 7.1 Slices

Order: 1 → 2 → 3 → 4 and 5 (shipped dark) → the per-project switch (§5.5,
§7.5), then 6 after PR #4535 merges. Each slice runs only the test files it
touches, by path, with isolated `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and
`LLV_STATE_DIR`, and the Viewer control URL on a closed port (AGENTS.md).

**Slice 1: facts, provenance and a shadow diff.** A pure module
`src/lib/monitor/seatFeed.ts` (facts, hashes, units, order, render, plan), the
`seat-feed` collection, per-field provenance in `patchTask` and `createTask`,
and `fieldEdits` for the top-level settings fields in
`applySeatTickSettingsChange` (§4.4). The controller computes units at each
check from the gathered input in a timed phase `seat-tick.feed`. The shadow
lives in its own namespace `s/…` with its own seal; at each landed wake it
advances only the shadow baseline, as if the wake had carried the whole
section. Delivery never reads it. Wakes do not change.
Acceptance: identical inputs give byte-identical output; an edit and its revert
give «edited and restored»; a new process over the same state gives the same
pending set; a rotation keeps the baseline; a revoked wake advances nothing;
provenance: an operator clearing an agent's hold records `operator` for the
hold, an operator priority edit records `operator`, an edit by another seat
records that conversation, an internal caller records `system`; settings: the
operator changes the wake interval, then the seat changes only its monitor note,
and the shadow lists the interval change attributed to the operator, urgent,
and counts only the note as self; journal records carry no titles. Live shadow
numbers for 48 h, read read-only, per project: pending units and bytes per wake
(p50, p90), the self share, the «author unknown» share, the `changes` wakes the
§5.2 rules would have added by cause (urgent, routine, ride, backlog) after the
cap, and the `seat-tick.feed` phase time with p90 at or under 50 ms.

**Slice 2: deliver.** The store change (§4.6: the companion `prepare` receives
the operation's result and a transactional reader). The plan as the companion of
the preparation patch; the credit as the companion of `settle`, and plan
deletion on `cancelUndispatched`, `settleAbsent` and `settleRetired`; orphan
reconciliation; captured transitions with their retention; alias fold on read.
The real baseline seals when delivery is enabled for a project. That seal is the
feed's coverage boundary: the first section reads «Changes since <instant>, when
this feed started», and changes made during the shadow period are outside it,
because the seat was then still under the board pass contract. The section
(§5.1) on every wake path (§5.3), per-field credit, self units by proof, pages
with the reserve, the heading among the agenda-parse terminators.
Acceptance (controller tests over the real source paths):
- an operator edit to a task appears once; a change the seat made through
  `update_task` is counted and never listed;
- a line cut by the bound credits only its printed segments, and a lane line
  that shows its block reason but not its new head leaves the head pending; a
  truncated self-count line credits exactly the proven self units;
- fences: with a wrong key, a wrong token, a superseded wake and a second
  settlement of a landed wake, every `seat-feed` row is byte-identical before
  and after; an `unsent` settlement deletes only its plan row;
- a fault injected into the companion write leaves both the landing and the
  feed rows unwritten and the next check settles both;
- rollback: prepare a wake showing pull request head B over baseline A, admit
  it, settle it with the previous release's code (no companion), move the head
  back to A, then run the new release: exactly one pending unit renders the
  return to A, and with the head still at B the unit renders B again;
- retention: a deployment captured as settled stays pending across 25 newer
  deployments and a restart and renders its phase, revision and time; with
  1,001 captured transitions pending the oldest is dropped and the coverage
  line names it until a landed wake shows it;
- page arithmetic: 16 pending units on 16 entities with maximal 200-byte lines,
  with Cyrillic titles, plus continuous urgent arrivals at every check: each
  landed page stays within 2,400 bytes and credits the 5 oldest units, and the
  16th oldest is credited by the fourth landed page;
- a task displaced by the coverage cap and readmitted renders «now covered;
  earlier changes not tracked» with its current values;
- succession: two alias keys each holding baseline, pending and captured rows
  fold into one consistent set; a restart between two checks and a rotation at
  the same time change nothing in the result;
- a deployment-priority wake prints captured transitions only, keeps its speed,
  and leaves an operator task edit unobserved; the next ordinary wake lists it;
- a task edit made during shadow is never reported as delivered, and one made
  after activation is delivered, also across a rollback to shadow-only and
  back; a proposal wake and a catch-up wake carry and credit the section; the
  wake stays inside its payload bound.

**Slice 3: the missing sources.** The issue read in the sweep, the pull request
listing, `updatedAt` and the per-read proof (§4.3); the settlement-ordered
deployment read with watched ids, gated; archive reads by id for lanes that
left the hot store; capacity bands per engine; the full settings map with
per-field authors; form critic, staleness, publication and withdrawal; lane
merge facts.
Acceptance per source:
- a fixture change appears once; the check starts no `gh` process and makes no
  provider request;
- issues: a label change on the 41st newest open issue reaches the feed, and
  the 41st issue pushed off a page leaves no departure; an issue closed and
  reopened between two sweeps renders «updated …, still open»; an issue
  commented between two sweeps renders «updated»; a fresh empty read and a
  failed read are recorded differently, the first claims «nothing changed» only
  for a repository with no known issue and the second becomes a gap with its
  age;
- pull requests: an external pull request opened and closed between two sweeps
  renders «opened and closed between two sweeps»; one opened, then merged
  across two sweeps, appears as two units; a full read returning exactly 5,000
  rows yields no unit and a gap line;
- checks: on a queued lane with an unchanged head, a required red check during
  an outstanding branch update appears with its name (state `updating`), a
  required red check that blocks appears with its name, an optional one in
  `optionalFailedChecks`; a blocked lane whose rerun turns green on the same
  head stays named as «checks not re-read» and is never reported green;
- deployments: deployment A starts, 20 newer deployments start and stay
  running, then A settles: A is captured at the next check; two settlements
  with the same `updatedAt` are both captured in id order; 25 settlements
  between two checks are captured over two checks with no gap line; an
  unreadable ledger keeps the cursor and names the gap; a failure and a success
  inside one outage both reach the Viewer project's seat with their own
  settlement times, and an unrelated project receives neither;
- archived lanes: with the Viewer stopped for four days, a lane the feed holds
  a baseline for runs two failed attempts and a passing one, closes and is
  archived; after restart the three attempts are delivered from the archive by
  id. A lane that starts and is archived inside the same outage is not claimed:
  the wake names the outage window;
- forms: a still-open form turning stale with no new lane attempt is listed and
  is urgent; a failed, a configuration-refused and a successful Telegram receipt
  each change the form's receipt fact once, and only the failed one also raises
  the existing signal;
- privacy: two unrelated projects, a task with `runsOn`, two accounts bound to
  one project and not the other, and a synthetic title holding an email-shaped
  and a token-shaped string are checked across raw `seat-feed` rows, the frozen
  wake, the delivered transcript and the run journal: no foreign entity
  anywhere, no linked task anywhere, no account identity anywhere, the title
  present only as a hash in rows and redacted in text, counts only in the
  journal. A binding removed between preparation and delivery changes nothing
  in the delivered text because the text names no account.

**Slice 4: the `changes` reason** (shipped dark). Urgent, routine, ride and
backlog due rules; the hourly cap; the guard rule of §5.2. The reason joins the
panel's exhaustive reason map (`src/components/orchestrator/seatTickView.ts:57-79`),
whose words the panel shows (`:140-142`) on the desktop panel
(`SeatTickBody.tsx`, `SeatTickChip.tsx`) and the phone sheet
(`MobileSeatTickSheet.tsx`); `seatTick.reason.changes` is added in `en` and
`uk`.
Acceptance (with the switch on in the test): a board with no open work and one
operator edit wakes at the next check; a settings change by the operator wakes
at the next check and one by another agent within the interval; on an enabled,
sealed, empty board with an idle seat and no prior landing, an issue comment and
a label change wake the seat with both lines by 4 hours 5 minutes, with no
other wake; a capacity band change alone wakes by the ride deadline; a tick
that is off wakes nothing; five due causes inside one hour produce four wakes;
a seventh non-urgent due cause in one UTC day waits for another wake or the
next day while an operator edit still wakes at the next check;
a landed `changes` wake that credited units never counts toward the guard;
three landings that credited nothing hold `changes` and name the gap. Rendered
evidence: the kanban board driver
(`src/components/kanban/kanbanBoard.browser.test.tsx`) for the desktop panel and
the phone driver (`src/components/mobile/issue1671Evidence.browser.test.tsx`)
for the sheet, a last wake whose reasons include `changes` beside two others,
in en and uk, light and dark, each driver's widths, the reason words whole and
unclipped.

**Slice 5: the contract** (§5.5, shipped dark): the new clause, the compact
sentence, the supersession line for incumbents, the v55 section among the
shipped texts, the mandate version, and the per-project switch that turns on
slices 4 and 5 together.
Acceptance: an incumbent seat recorded with the old mandate and a new seat both
receive exactly one governing instruction on the ordinary, compact, catch-up,
proposal and deployment-priority paths; with the switch off, no `changes` wake
is raised and the old clause governs; with it on, the new clause governs and a
wake whose coverage line names a gap tells the seat to read that source.

**Switch rollout** (§7.5): this project first, as a bounded trial, then the
others.

**Slice 6: Legatus scope** (§6), after PR #4535 merges.
Acceptance: a form delivered to Legatus by the agenda and still waiting stays
counted in its project's roll-up after the agenda entry clears; answering or
withdrawing it lowers the count and retires the entry; a saved answer whose
delivery needs attention is not counted as waiting; one agenda notification
per waiting episode, and a reopened task's form is a new episode; with a
principal that cannot read project X, neither the roll-up nor the agenda nor
the installation facts mention X, and with 30 waiting questions from X ahead of
one from visible project Y, Y's question is delivered in the first wake; a
scope change between preparation and admission, on the first send and on a
retry, refuses with `feed-scope-changed` and the next wake is prepared under the
new scope; a failed deployment, and separately a credential incident opening on
a project seat, wake an eligible idle Legatus seat at the next check, before its
interval; a landing in Legatus leaves a project seat's pending units pending,
and the reverse.

### 7.2 Code reused and code replaced

Reused: the gather and projection, landing, retirement and its credit rules,
visible-line credit, the companion write, the redactor and bounded renderer,
the catch-up manifest, source-gap reporting, the forge cache and its overlap
proof, quota observations, the deployment ledgers and their by-id read, the
archive's by-id read, per-field authors already on settings and instruction
lines, the alias map, the permanent-refusal release, PR #4535's agenda. Changed
at their source: `patchTask`, `createTask` and `applySeatTickSettingsChange`
gain provenance; the state store's companion `prepare` gains the operation
result and a transactional reader; the accounting's wake-ending methods and its
preparation carry the feed companion; the sweep gains the issue read, keeps
`updatedAt` and records each read's proof; the repository view gains a listing;
the deployment ledger module gains the settlement-ordered read;
`pendingSeatAgenda` and `decideLegatus` gain the scope and the `changes` reason
(slice 6). Replaced: the contract's board-pass clause and compact sentence
(slice 5), under the switch. Nothing else is removed. The reminder pages, the
«Waiting on seat» roster and full instructions on every wake stay; trimming
them is deferred (§10).

### 7.3 Tests that assert today's behaviour

These read wake text, the contract, the swept cache, the store's companion
write or the agenda, and will need updates in the slice that changes them:
`src/lib/monitor/seatTick.test.ts`,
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
`src/components/orchestrator/seatTickView.test.ts` (reason keys),
`src/lib/runtime/deploymentLedger.test.ts`, the state store tests that cover
`boundedPatch`, and the forge sweep, task command and settings tests beside
`src/lib/forge/sweep.ts`, `src/lib/tasks/commands.ts` and
`src/lib/monitor/seatTickSettings.ts`. PR #4535 extends the reason list and its
panel strings too.

### 7.4 The requirement's examples through the slices

| Example | Today | After 2 | After 3 | Switch on |
|---|---|---|---|---|
| The operator answers a form | message (push) | plus «answered» line | same | same |
| A waiting form turns stale | seen when the form page cycles | line in next wake | same | due at next check; the seat no longer checks forms |
| A new GitHub issue | only the 40 newest, on a proposal wake | — | line in next wake | wakes within the interval; no `gh issue list` |
| A label or comment on an old issue | nothing | — | «updated» or label line in next wake | wakes by the ride deadline (4 h) on a quiet board |
| The operator clears a task's hold or edits its priority | nothing until polled | line in next wake, attributed | same | due at next check; no `list_tasks` sweep |
| A stage moves to review | nothing (routine) | lane line in next wake | same | within the interval; no `list_pipelines` by ids |
| A deploy fails and the retry succeeds within one check | the success only, if polled | — | two deploy lines with their times | within the interval; no `deployment_status` sweep |
| A required check fails on a queued lane | `mergeBlocked` reason | lane line | same, also during a branch update | no `gh pr view` for lanes in live queue states; blocked lanes and external pull requests still read by the seat, as the coverage line says |
| The operator changes the cadence while the seat edits its note | nothing | — | cadence line attributed to the operator; note counted as self | due at next check |
| No account can take work | nothing | — | capacity line | wakes by the ride deadline; no `account_limits` sweep |

### 7.5 Cost: rates, caps and the switch

Measured inputs, inferred results unless stated.

- **Tokens per wake.** The section is at most 2,400 UTF-8 bytes. At the
  measured ratio of wake characters to provider-reported tokens (about 2.2,
  4,250 chars for 1,935 tokens median, which includes harness attachments) a
  full section of ASCII text adds about 1,090 tokens to a wake that carries
  changes: an **estimate**; a typical section is shorter. The only bound the
  system can state is the byte allowance; a byte-level tokenizer emits at most
  one token per byte, which would bound the section at 2,400 tokens, and that
  property of the provider's tokenizer is an inference this design could not
  verify. Slice 2 measures the provider-reported prompt delta of wakes with and
  without the section.
- **Wakes added.** Measured rates today: this project 117 landed wakes in
  22.4 h, three other seated projects 60, 14 and 7, ten seated projects none
  (§1.2). Under the switch the feed adds urgent, routine, ride and backlog wakes,
  by construction at most four per hour per project and at most six non-urgent
  ones per UTC day (§5.2); urgent wakes follow the operator's own edits. Each
  added wake on
  this project costs about 3 model calls and 1.71 M cache-read tokens (median
  per wake turn, §1.1). The ten idle projects' context sizes are unmeasured;
  slice 1 measures their would-be wake counts after the cap.
- **Tokens avoided.** Sweep-only calls cost this project 157 M prompt tokens
  over 9.6 days, about 16 M a day, mostly cache reads. A 75 % drop saves about
  12 M a day, the cost of about 7 added wakes a day on this project at the
  median.
- **The switch, enabled per project, both parts together** (§5.5). Before the
  switch the feed only rides wakes the existing reasons raise, and its cost is
  the section's bytes on those wakes. The switch is enabled for a project when
  slices 2–5 are live and its shadow and delivered coverage lines named no gap
  other than the declared ones for 72 hours. Persistent gaps do not hold the
  switch off: under the switch the seat reads exactly the gap sources, which is
  less than today's whole-board pass.
- **Bounded trial on this project first.** Baseline: the 7 days before the
  switch, from recorded wakes, per day: `changes`-free wakes, model calls,
  prompt tokens split into cache read and uncached, sweep-only calls, and
  `seat-tick.feed` CPU. After 72 hours on, the same figures, read by the
  trial's owner (the project seat) with the slice 1 probe. Stop rule: if
  wake-turn prompt tokens per day rose against the baseline mean, the seat turns
  the switch off for this project, which restores today's contract and wakes
  while the section keeps riding them. The sweep ratio (sweep-only calls per
  wake from 0.36 to at most 0.1) is reported beside the totals and decides
  nothing alone.
- **Projects with no recorded wakes.** They have no baseline to save against,
  so the trial cannot use one; the requirement itself is what makes these wakes
  worth having, since a quiet board otherwise hides new issues and outside
  deployments indefinitely. Their bound is deterministic and needs no sample:
  the tick enforces the daily ceiling of six non-urgent `changes` wakes, and
  urgent wakes happen only when someone other than the seat edits that board.
  Their first 72 hours under the switch are measured per project (wakes, calls,
  tokens per wake turn) and reported. §11 item 2 leaves the ceiling to the
  operator.
- **CPU.** The feed hashes the facts of up to about 650 entities from objects
  the check holds, reads the project's rows (cached by collection revision),
  reads at most 21 deployment rows per ledger plus at most 20 by id (Viewer
  projects only), at most 50 archived lanes by id after a lane leaves the hot
  store, and writes markers and captured rows for new changes and the credited
  rows at landing: inferred well under 50 ms per check, against 48 s p50 per
  check for this project. The sweep's issue read is one `gh` call per seated
  repository per sweep (3 minutes for a live repository,
  `src/lib/forge/sweep.ts:24`), beside the existing pull-request and proposal
  reads.

### 7.6 Overlaps

PR #4535 changes `seatTick.ts`, `seatTickSources.ts`, `seatTickController.ts`,
`report.ts`, `types.ts`, `seatTickAccounting.ts`, `seatTickView.ts`,
`src/lib/tasks/commands.ts`, `src/lib/state/sqliteStateStore.ts` and the
reason-kind list. Slices 1–5 start after it merges, or rebase onto it before
review. PR #4306 (`seatTickSettings.ts`) touches a file slice 1 changes; its
change does not touch `applySeatTickSettingsChange`'s row assembly, and slice 1
rebases onto it. Rechecked on 2026-11-30 at about 09:33 UTC against the files
the revised slices change (67 open pull requests, every file list read in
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
| The seat sees its own writes echoed | Per-field provenance at `patchTask` and the settings writer; self units credited by proof and counted |
| Unattributed writers mark everything urgent | Measured in shadow; above one a day per project the bypassing writer is a defect to fix |
| A transition superseded or evicted between checks | Deployments read in settlement order with paging; archived lanes read by id; every transition captured into the feed's own rows until shown, with a reported retention bound (§4.2, §4.9) |
| A snapshot read as a full history | Forge lines say what two proven sweeps show, and the coverage line says the rows are snapshots (§4.2) |
| A crash between landing and baseline | One transaction (§4.6) |
| A stale or mismatched settlement writes feed rows | The companion receives `settle`'s result and writes nothing unless it is true; comparisons read inside the transaction (§4.6) |
| A rollback settles a feed wake without crediting it | Plans live in the feed's own collection; orphans become «may have shown» marks, so a reversion is reported (§4.6) |
| A stale or partial forge read taken as «no change» | Per-read proof, including the capped full read; departures only from an observed close (§4.3) |
| Backlog starves old changes | Five reserved oldest slots per page within a byte budget (§4.9) |
| Added wakes cost more than the sweeps saved | One switch ties added wakes to the contract that drops the sweeps; a capped rate; a measured trial with a stop rule (§7.5) |
| A withdrawn binding disclosed by a frozen wake | Project lines carry no account identity; Legatus checks its scope hash at transport admission (§4.1, §6) |
| A project changes key with rows on both keys | Alias fold on read, canonical writes (§4.8) |
| Two instructions for one seat | Supersession line and exact-match replacement (§5.5) |
| Concurrent work in the same files (PR #4535) | Sequencing in §7.6 |
| Rollback | A separate collection that older releases never open; orphan reconciliation |
| Hot path cost | No network or subprocess in a check; row reads cached by revision; ledger reads bounded per check; writes scale with changes |

## 9. Alternatives considered

| Option | What it is | Deletion check: what would be lost without it | Verdict |
|---|---|---|---|
| A. Emit an event at every writer | Instrument each task, lane, form and settings writer to append a feed event with its author | Precise intermediate history; but the task store alone has dozens of write paths, one missed writer loses changes silently, and the house style rejects it (`src/lib/lifecycle/projector.ts:10-18`). The provenance this design needs comes from the one command every transport already calls and the one settings writer | Rejected |
| B. Widen the lifecycle journal | Project task, form, issue and deployment changes into new event types | The journal is global and holds 2,000 events (91 h measured); its deployment events carry the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`) while the tick filters by project; diffing tasks still needs a stored previous state | Rejected |
| C. SQLite triggers on `state_rows` | Capture changes in SQL at write time, as PR #4535 does for waiting forms | Intermediate transitions; but forge cache, deployment ledgers and quota observations are outside `state_rows`, facts would be duplicated in SQL, and every pipeline write (about 1,045 revisions an hour sampled) would pay for it | Rejected for the general feed; Legatus keeps PR #4535's agenda |
| D. Cursor over `state_changes` | Read changed keys since a collection revision | Fewer facts to hash per check; but retention is 1,024 revisions (about 1 h for pipelines, 3.8 h for tasks sampled), carries no author or previous value, and a sleeping seat falls behind it | Deferred as an optimisation |
| E. A `what_changed` tool the seat calls | Pull a diff on demand | Nothing: forgetting to call tools is the defect the operator named | Rejected |
| F. The lifecycle relay digest | `lifecycle_events` digest mode with a subscriber cursor | Pull-based, lifecycle events only, rate-limited to one routine digest per five minutes (`src/lib/lifecycle/digest.ts:23-24`) | Rejected |
| G. Better prompts only | Tell the seat to poll more carefully | The contract already tells it to; the measurements show the cost | Rejected |
| H. Pure net diff of current rows (round 0 of this design) | One baseline per entity, latest deployment only, credit by entity | Loses superseded outcomes (§1.2), credits fields never shown, and splits landing and baseline into two writes | Replaced by I |
| I. Projection with captured transitions, snapshots and facts on the tick (chosen) | §4 | Deleting capture loses outcomes a source evicts; deleting per-field credit acknowledges unseen fields; deleting the conditional companion lets a stale settlement write; deleting plan rows loses reversions across a rollback; deleting the `changes` reason leaves changes on a quiet board waiting forever; deleting provenance makes every edit urgent or every operator edit silent; deleting the issue read leaves issues beyond the 40 newest invisible | Chosen |
| J. GitHub issue and pull request events (`/repos/{owner}/{repo}/issues/events`, timelines) | Occurrence-level history for every close, reopen and label | The intermediate «closed then reopened» that a snapshot reports as «updated»; but one more paginated network read per seated repository per sweep, and the requirement asks for what is new on an issue, which the snapshot delivers | Deferred (§10) |
| K. Per-account capacity lines with a binding version checked at admission | Account-level bands for every bound account | Which account is exhausted; but a frozen line can outlive the binding that admitted it, so every send path would need a revalidation, and `account_limits` already answers by id at read time | Replaced by engine bands (§4.1) |
| L. Copy rows to the new key on succession | Re-key the feed in batches, as tick settings are copied | Nothing the fold lacks; batches need a conflict rule when both keys hold rows and a resume rule after a restart | Replaced by fold on read (§4.8) |

Within I, these were cut by their own deletion checks: a new paging tool
(existing reads by id cover detail; overflow arrives at the next check), a seat
write ledger (per-field provenance covers it), agenda deduplication (it credited
fields a bullet never showed; a fact may now appear in an agenda bullet and a
feed line in the same wake), trimming the standing rosters (not required by
the requirement; see §10), and the Legatus machine load band and lanes-waiting
count (no adapter the roll-up needs).

## 10. Deferred — not currently justified

- **Turning the standing rosters into deltas.** 53.6 % of wake characters repeat
  the previous wake, mostly the «Waiting on seat» roster, the task page and the
  instructions. The task and form pages answer the operator's brief of
  2026-11-12 (`docs/design/seat-tick-waiting-overdue-forms.md`), and the
  instructions are delivered in full on every wake by design
  (`src/lib/monitor/report.ts:314`). The requirement here asks for changes to
  arrive and says nothing about removing standing reminders.
- **Check states of blocked lanes and of pull requests outside the merge
  queue.** No reader exists; one would add a per-pull-request network call to
  the sweep. Until it exists, the coverage line names them and the contract
  keeps the seat's own read (§5.5).
- **Occurrence-level forge history** (option J): GitHub issue events and
  timelines, issue comment bodies and authors, intermediate pull request heads.
  The forge read carries the current state, `createdAt` and `updatedAt`.
- **Per-account capacity lines** (option K). `account_limits` answers by id.
- **A `seat_changes` paging read.** Revisit if slice 1 shows the drain taking
  more than three pages in more than a few per cent of wakes.
- **Incremental facts from `state_changes`** (option D).
- **GitHub webhooks** to cut the sweep's latency.
- **Legatus roll-ups across linked machines, the voice call's spoken digest,
  shadow-answer signals, a machine load band, a count of answers awaiting
  delivery** (§6).
- **A cross-project feed for project seats.** A project seat acts only in its
  own project.
- **The existing `deploy` signal's recipients.** It reports the installation's
  latest deployment to every seated project
  (`src/lib/monitor/seatTickSources.ts:1678-1682`), wider than the snapshot gate
  beside it (`:924-926`). The feed applies the gate to its own deploy entities;
  changing the signal is outside this requirement.
- **An index for the settlement-ordered journal read.** The runtime journal has
  an index by start time only (`src/runtime-host/journal.ts:451`). Adding one is
  a runtime-host change (high risk, three review rounds) and is justified only
  if slice 3 measures the read above 5 ms on an installation with many
  deployment rows.

## 11. Decisions taken here, open to the operator

None blocks the design. Four defaults follow the requirement and stay easy to
change:

1. Operator-attributed and unattributed board edits wake the seat at the next
   check (up to five minutes). The alternative is to batch them into the next
   wake (up to an hour by default). Recommended: next check, because the
   operator asked for changes to reach the seat proactively.
2. Routine wake-capable changes alone wake a seat once per wake interval; ride
   changes (labels, «updated», capacity, pull request head and title) wake it
   once their oldest has waited 4 hours; at most six such non-urgent wakes a
   day per project. The alternatives are never to wake
   for routine changes, which hides a new issue on a quiet board indefinitely,
   or a different deadline and ceiling. Recommended as stated.
3. A backlog drains one page per check, under a cap of four `changes` wakes an
   hour for all causes. The alternative is one page per interval, which is
   cheaper and slower. Recommended as stated, because a backlog follows an
   outage or an activation and ends after a few pages.
4. The switch goes on for this project first, as a 72-hour trial against its
   own 7-day baseline, then for the others. Recommended, because this project
   has the measured sweep cost the switch is meant to remove.

## 12. Review round 1: findings and resolutions

| Finding | Resolution | Where | Evidence |
|---|---|---|---|
| P1 WRONG-PREMISE: a net diff loses superseded transitions; `deploy:latest` | Transitions keyed per occurrence and captured; deployments per id (round 2 reads them in settlement order); the journal backstop dropped | §4.2, §4.3, §1.2, slice 3 acceptance | `deploymentLedger.ts:123-143`, `:191-206`; `projector.ts:250-271`; `seatTickSources.ts:1943-1946`; 3 settlements under 5 minutes apart measured |
| P1: forge inputs cannot supply issues, external PRs and checks | New issue read with the PR overlap proof, recorded freshness and failure; PR listing and `updatedAt` kept; checks covered for live queue states and declared uncovered elsewhere, which constrains the contract | §4.3, §5.5, §10, slice 3 | `sweep.ts:231-250`, `:302-306`, `:349-358`; `workLinks.ts:97-110`; `autoMerge.ts:540-591`; `bindings.ts:9599-9603`; 3 of 6 issue pages at the cap |
| P1: entity-level dedupe credits unread facts | Credit per field unit, bound to the printed segment; agenda dedupe removed; self units by proof, independent of the count line | §4.5, §4.6, §5.1, slice 2 | `report.ts:180-191`; `seatTick.ts:2580-2585` |
| P1: landing and baseline split | Credit written as the landing's companion write in one transaction; `creditedBy` ordering; retired wakes credit nothing | §4.6, §4.7, slice 2 | `seatTickAccounting.ts:326-335`, `:817-867`; `sqliteStateStore.ts:3070-3088`, `:365-368` |
| P1: backlog has no guaranteed progress | Oldest first by persisted first-pending time with reserved slots (round 2 fixes the arithmetic), deterministic coverage cap with a standing line, its own guard rule | §4.9, §5.2, slices 2 and 4 | `seatTick.ts:1515-1534`, `:2436-2442`, `:1526-1527`; `seatTickSources.ts:3658` |
| P1: scope and text controls too late or wrong | Recipient policy per source (deploy gate, capacity without identities, linked tasks); hashes in rows, redact before bounding; write guard no longer cited as read authority | §4.1, §4.10, slice 3 | `seatTickSources.ts:924-926`, `:961-965`; `projectBindings.ts:440-453`, `:540-551`; `redact.ts:38-59` |
| P2: prototype coverage without a contract | Form facts from round records plus the agenda's stale predicate; critic, receipt, withdrawal named | §2 rows 2–3, §4.3, slice 3 | `needsYouProjection.ts:80-136`; `filesResponse.worker.ts:192-194`; `types.ts:130-154`; `read.ts:26` |
| P2: urgency cannot identify operator edits | Per-field provenance at `patchTask` and the settings writer; unknown authors urgent | §4.3, §4.4, slices 1 and 4 | `commands.ts:638`, `:843-846`; `hold.ts:36-37`; `route.ts:66`; `bindings.ts:2568`; `seatTickSettings.ts:79-142` |
| P2: no succession path | Alias fold on read (round 2) | §4.8 | `aliases.ts:92-96`; `seatTickController.ts:3044-3062` |
| P2: shadow acknowledgements suppress changes | Shadow in its own namespace; delivery seals at activation and declares the boundary | §4.6, slice 1, slice 2 | — |
| P2: contract slice misses paths; panel evidence | Three contract paths and five wake paths mapped; supersession for incumbents; one switch; panel evidence through the existing drivers | §5.3, §5.5, slices 4 and 5 | `report.ts:162-178`; `seatTickController.ts:1723-1779`, `:2538-2552`; `prompt.ts:282-291`, `:932-936`; `seatTickView.ts:57-79`, `:140-142` |
| P2: Legatus lacks a source and acceptance | Agenda kept as the episode notification, filtered by one scope; roll-ups from named adapters; independent cursors; acceptance added | §6, slice 6 | PR #4535 at `283350e0`: `seatAgenda.ts:48-73`, `seatAgendaSchema.ts:5-54`, `seatTickSources.ts:3491-3497`; `read.ts:121-142`; `seats.ts:1026` |
| P2: cost gate can pass while total cost rises | Gate on totals per project; in round 2 replaced by one switch, a cap and a measured trial | §7.5 | §1.1, §1.2 |

## 13. Review round 2: findings and resolutions

| Finding | Resolution | Where | Evidence |
|---|---|---|---|
| P1 WRONG-PREMISE: forge snapshots cannot supply occurrence-level transitions; the capped full read claims completeness | Pull requests and issues moved out of the transition class into a snapshot class that promises what two proven sweeps show: «opened and closed between two sweeps» from `createdAt` and the closed state, «updated, still open» for a close and reopen; the coverage line says rows are snapshots. Each read records its own proof, and a full read that reaches its limit proves nothing. Occurrence-level events deferred | §4.2, §4.3, §5.1, §9 J, §10, slice 3 acceptance | `sweep.ts:30`, `:231-250`, `:302-306`; `workLinks.ts:78-95` (stored `createdAt`); largest cache 3,129 rows (§1.2) |
| P1: the deployment cursor and the ledger order disagree; the window read scans every row | Read in settlement order with a keyset cursor per ledger: journal `(checkpoint_seq, id)`, checkout `(updatedAt, deploymentId)`; 20 per check, paged with no gap; watched nonterminal ids read by id; unreadable keeps the cursor and names the gap; cost stated against the existing per-check read | §4.2, §4.3, §1.3, slice 3 acceptance | `deploymentLedger.ts:128-143`, `:151-175`, `:218`; `journal.ts:3954`, `:3966-3973`, `:451`; `selfUpdate/deployments.ts:6-12`, `:30-40`; measured 252 rows, 0 ties, max 151.7 min to settle |
| P1: the archived-attempt fallback does not carry stage outcomes | A lane with a baseline that leaves the hot store is read by id from the archive, 50 per check, and its attempts captured; a lane started and archived between two observations more than three days apart is named with its window | §4.2, §4.8, slice 3 acceptance | `seatTick.ts:341-354`; `store.ts:1349`, `:1403-1409`, `:1436-1454`; `types.ts:922` |
| P1: an observed transition can disappear before acknowledgement; readmission seals silently | Captured transition rows (`t/`) hold their renderable facts until credited; retention 1,000 per project with a dropped counter the coverage line reports; an entity entering coverage renders «new» or «now covered; earlier changes not tracked» | §4.2, §4.6, §4.9, slice 2 acceptance | the scenario as reviewed; `deploymentLedger.ts:128-143` |
| P1: the acknowledgement does not survive an in-flight rollback | The plan is a `seat-feed` row written with the wake's preparation; a plan whose wake an older release ended is an orphan whose units become «maybe shown» hashes, so a return to the old value renders once | §4.6, §4.8, slice 2 acceptance | `seatTickAccounting.ts:139-148`, `:652-666`, `:831-867` |
| P1: the companion write is not fenced by settle's key check | The store's companion `prepare` receives the operation result and a transactional reader; the feed writes nothing unless `settle` returned true; every comparison reads inside the transaction; the other wake-ending methods delete only the plan | §3, §4.6, §4.7, slice 2 acceptance | `sqliteStateStore.ts:290-293`, `:3201-3206`, `:4287-4318`; `seatTickAccounting.ts:738-757`, `:817-836` |
| P1: the guaranteed drain rate does not fit the payload | Byte budget of 2,400 with fixed bounds per line kind; 9 item lines of 200 bytes; 5 reserved oldest lines; bound ⌈(N + 1) / 5⌉ landed pages; arithmetic holds for Cyrillic text and continuous urgent arrivals | §4.9, §7.5, slice 2 acceptance | `report.ts:334-335`; the counterexample as reviewed |
| P1 WRONG-PREMISE: quiet projects can miss issue news | `changes` is its own reason and needs no open work; ride units (labels, «updated», capacity) are due after 4 hours; deadlines stated per kind; the cost rule can no longer silence them, only the operator's ceiling in §11 | §5.2, §7.5, §11, slice 4 acceptance | `seatTick.ts:307-325`, `:1550-1563` |
| P1: a settings edit can acknowledge an operator's unrelated edit | The row-wide `setBy` is never a field's author; nested settings and instruction lines keep their own authors; the four top-level fields gain `fieldEdits` in the one writer; slice 1 acceptance reproduces the case | §4.4, slice 1 acceptance | `seatTickSettings.ts:95-109`, `:277-304`, `:555`, `:798-816`; `seatTickInstructions.ts:5-9`; `autonomy.ts:16-25`; `turbo.ts:65-73`; `release/settings.ts:3-5` |
| P1: the recipient policy misses transport admission | Project lines carry no account identity, so nothing a binding withdraws is in a frozen wake; Legatus freezes a scope hash checked by the admission guard on the first send and the retry, refusing with a permanent reason released as proven non-actuation | §4.1, §4.10, §6, slices 3 and 6 acceptance | `seatTickController.ts:1289-1310`, `:2777-2808`; `seatTickRefusal.ts:68-73` |
| P1: Legatus scope filtering leaves an agenda bypass | One scope S applied before any limit to the roll-up, the agenda query (`source_project IN (S)` through alias keys) and installation facts | §6, slice 6 acceptance | PR #4535 at `283350e0`: `seatAgendaSchema.ts:27-34`, `seatAgenda.ts:48-57`, `seatTick.ts:1171-1178` |
| P2: queue facts overstate check coverage | `merge.reason` kept while `updating` as well as `blocked`; blocked lanes named as «checks not re-read» and left to the seat | §2 row 7, §4.3, §7.4, slice 3 acceptance | `autoMerge.ts:546-556`, `:586-591`, `:1850-1856` |
| P2: the deployment-priority gather bypasses the feed's sources | The priority path computes nothing and prints only captured transitions with a skipped-read coverage line; unobserved edits stay unobserved; the refresh does not recompute the feed | §5.3, slice 2 acceptance | `seatTickController.ts:2538-2552`; `seatTickSources.ts:3451-3465` |
| P2: the Legatus slice has no path for two promised behaviours | Waiting predicate `!round.decision` named; adapters per roll-up fact named, two facts cut; `decideLegatus` gains `changes` for failed deployments and credential incidents | §6, slice 6 acceptance | `read.ts:118-142`; PR #4535 at `283350e0`: `seatTick.ts:1139-1140`, `:1187-1199`; `types.ts:1194` |
| P2: succession into an initialised key skips old feed state | Copying replaced by a fold on read over every alias key with a per-row precedence rule; writes go to the canonical key and delete alias rows in the same transaction; nothing is batched | §4.8, slice 2 acceptance | `seatTickController.ts:3044-3062`; `aliases.ts:92-96` |
| P2: the cost gate can ship added cost before savings exist | One per-project switch turns on the `changes` reason and the new contract together; caps of four `changes` wakes an hour and six non-urgent ones a day, enforced by the tick; a 72-hour trial on this project against its 7-day baseline with a stop rule; projects with no recorded wakes bounded by the caps without needing a cost sample, measured and reported | §5.5, §7.5, §11 | §1.1, §1.2 |
| P2: inventory misstates the prototype publication push | Row 3 separates the three receipt cases: failed or uncertain (pushed by signal), configuration refusal (nothing), success (nothing); the feed records all three as a form fact and keeps the signal as the obligation | §2 row 3, §4.3, slice 3 acceptance | `telegramPostSignals.ts:10-33`; `seatTickSources.ts:1646` |
