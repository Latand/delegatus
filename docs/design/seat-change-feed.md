# Seat change feed: every change in a seat's scope rides the tick

Status: design for review, revised after review round 3 (of 3). No product
code changes with it. §12, §13 and §14 map each finding of rounds 1, 2 and 3
to its resolution.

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
decision round's end) is captured into the feed's own store from a source read
in an order no clock can reorder, kept until a landed wake shows it, and then
remembered as done on its entity, so no replay delivers it twice. A **standing
fact** (a task's priority, a lane's state, the engine's capacity) is compared
with the value last shown; intermediate values coalesce, with an "edited and
restored" marker where per-field provenance, bound to the value it wrote,
proves an edit. A **forge snapshot** (a pull request or an issue) comes from
the feed's own walk of the repository's issue listing in update order,
addressed by the repository's numeric id and resumed from a keyset cursor, and
says what that walk proves. Each change is credited per field, only for fields
a delivered line printed, inside the landing's own transaction, only when that
landing matched its key and token and its plan was written for the exact text
that went out; an ending that cannot prove non-delivery marks what may have
been shown. Pending changes drain oldest first, at least five units per landed
page, within a byte budget that counts every line terminator. Lines carry the
exact identifiers the read tools take and no structured account fact; the few
free-text fields pass one text policy. The existing reasons keep deciding when
a seat wakes; one added reason, `changes`, gives every pending unit a deadline
under a shared hourly cap. One per-project switch turns on that reason and the
contract that drops the routine board pass together, so added wakes never
coexist with the old polling instruction.

## 1. Evidence base

Code was read at `1c128094f9` (main at stage start) on 2026-11-30 between 08:45
and 09:35 UTC, again for round 2 between 09:40 and 10:30 UTC, and for round 3
between 10:15 and 10:45 UTC, when every line this revision cites was read
again; PR #4535 was read at its head `283350e0` (still open). Records were read
read-only: the seat's own transcripts (JSONL), `state.sqlite` opened with
`readonly: true`, the runtime journal and the checkout deployment ledger opened
read-only, the `deployment_status` tool, and, in round 3, read-only GitHub REST
reads of this repository's identity and public issue listing. Round-0 probe scripts and their
aggregate outputs are in this lane's evidence folder (`$LLV_EVIDENCE_DIR`,
`seat-change-feed/`), round-3 ones in `seat-change-feed/round3/`; round-1 and
round-2 probes ran from the stage's scratch directory. None wrote to live
state.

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
event wakes) touches the same files; §6 and §7.6 account for it. Round 3 searched
again for issue-listing cursors, journal deployment events and task field
provenance: only this lane's own earlier rounds matched, and `search_memory`
returned nothing. `docs/design/unified-owner-facts.md` ("record each fact where
its owner can first establish it") is the precedent §4.4 follows by recording
provenance at each writer.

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
| Forge cache | 8 repositories; cached pull requests per repository up to 3,129; open ones up to 67. Round 3 stops using this cache as a feed source (§4.3) |
| Stored proposal issue pages | 6 pages holding 40, 40, 4, 40, 0 and 18 issues: three at the 40-issue cap |
| Deployments, the 100 newest from `deployment_status` (settled 2026-11-02 00:54 to 2026-11-30 03:02 UTC) | 3 consecutive settlements less than 5 minutes apart (2.3, 3.4 and 3.7 min); 7 less than 15 minutes apart, 3 of them a failed or rolled-back deployment followed by a success |
| Entities a feed covers for this project, per kind | tasks not done 284; lanes 75; open pull requests 68 and open issues 496 hold forge baselines only once the walk has seen them change (§1.4, §4.9). The round-2 figure of about 650 counted open pull requests only, while its adapter admitted every cached one; round 3 replaces that adapter |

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
deployment settles after many newer ones started. Round 3 showed that the
checkout ledger's settlement time is the wall clock
(`src/lib/selfUpdate/deployments.ts:30-39`), so no time order is safe for it
either; §4.2 reads it by revision number instead.

### 1.4 Round 3 measurements

**Measured** unless marked; scripts and outputs in `seat-change-feed/round3/`.

| Quantity | Value |
|---|---|
| This repository's issue listing, `GET repos/{name}/issues?state=all&sort=updated&direction=asc&since=…&per_page=…`, read 2026-11-30 10:26 UTC | HTTP 200; issues and pull requests in one listing, ascending by update time; a pull request carries `pull_request.merged_at`. The `Link` header's `rel="next"` addresses the repository by its numeric id (`/repositories/<id>/issues`) and carries an `after` cursor that decodes to `cursor:v2:` followed by two integers: the row's update time in milliseconds and its row id, a keyset over (update time, id) |
| Rows of this repository updated in the 7 days before 10:25 UTC | 284: 245 pull requests (215 closed, 30 open) and 39 issues (10 closed, 29 open) |
| Open now in this repository | 496 issues, 68 pull requests |
| Tasks per project (`tasks` rows by raw project key, 10:25 UTC) | largest two: 2,293 rows (323 not done, 177 done and updated in the last 7 days) and 1,971 (284, 187) |
| Identifier lengths | task ids 36 characters (6,213 of 6,318 rows); lane ids 8 (302 hot, 4,092 archived); decision round ids 35 (`pr_` and 32 hex digits, all 200 seat rounds); checkout deployment ids 45 (`checkout-` and 36); stage ids p50 5, max 25 (846 stages of the 302 hot lanes) |
| Runtime journal on this machine, 10:23 UTC | 20,000 events retained (sequence 20,826,579 to 20,846,578), spanning 41 minutes; entity counts: session 26,131, edge 20,885, attention 263, operation 68, deployment 0. Compaction keeps 20,000 events by default (`src/runtime-host/journal.ts:541`, `:2569-2598`) |
| Journal read shapes on synthetic journals: 47,000 other entities, 20,000 retained events of which 1 % are `deployment.state`, and 1,000 / 10,000 / 100,000 deployment entities; `bun:sqlite` on a scratch file; 40 repetitions each | **Round-2 keyset** `entities WHERE kind='deployment' AND (checkpoint_seq, id) > (?, ?) ORDER BY checkpoint_seq, id LIMIT 21`: plan `SEARCH entities USING INDEX sqlite_autoindex_entities_1 (kind=?)` then `USE TEMP B-TREE FOR ORDER BY`; cursor near head p50 0.16 / 6.5 / 111 ms; empty result p50 0.16 / 6.7 / 210 ms. **Event tail** `events WHERE seq > ? AND seq <= ? AND kind='deployment.state' ORDER BY seq LIMIT 21`: plan `SEARCH events USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)`; 2,500 events behind head (one check at the measured rate) p50 0.07 / 0.07 / 0.15 ms; empty under 0.01 ms. **Reconciliation page** `entities WHERE kind='deployment' AND id > ? ORDER BY id LIMIT 2000` at 100,000 deployments: plan `SEARCH entities USING INDEX sqlite_autoindex_entities_1 (kind=? AND id>?)`, no temporary sort; p50 3.1 ms, p90 4.4 ms |

## 2. Inventory: what a seat must notice and how it learns of it today

«Push» means the change reaches the seat without a tool call: a wake item or
reason, or a message of its own. «Poll» means the seat must call a tool.
«Journaled» means an ordered, durable record with an identity a cursor could
read; «row only» means the current state is durable but its history is not.

| # | Source | How the seat learns of it today | Code path | Journaled? |
|---|---|---|---|---|
| 1 | Decision form answered or skipped | **Push**: the delivery worker sends the decision text to the project's seat as a message, with retries; exhausted deliveries join the wake agenda. A skip is delivered as «Skipped by the operator … do not ask again». | `src/lib/prototypeReview/deliveryWorker.ts:12-25`; recipient `src/lib/prototypeReview/decision.ts:336`; skip text `decision.ts:74`, `:80` | Row only: rounds live in task rows (`prototypeReviews`) and the `seat-decisions` collection (`src/lib/prototypeReview/seatRounds.ts:19-20`) |
| 2 | Decision form opened, withdrawn, gone stale | **Partly push**: a wake page names up to 8 open forms in 750 chars, cycling with a cursor, and marks a stale one `STALE` with its codes (`src/lib/monitor/seatTickForms.ts:5-33`). The open set and its staleness come from the routed agenda read, which returns projected rows, counts and asks only (`src/lib/filesResponse.worker.ts:192-204`; row shape `src/lib/attention/needsYouProjection.ts:145-162`); the stale codes are `task-done`, `later-round-decided` and `lane-moved-past` (`needsYouProjection.ts:80-136`). A withdrawal is an attention dismissal record (`src/lib/prototypeReview/read.ts:26`) and shows only as a row missing from a later page | as left | Row only |
| 3 | Prototype rounds: critic and Telegram publication | **Critic: partly push** through the lane's stage outcome (`own-lane-settled`); the round records its critic pass (`src/lib/prototypeReview/types.ts:130`; outcome `passed`, `fixed` or `skipped-by-operator`, `src/lib/prototypeReview/criticGate.ts:5-12`). **Publication receipt** (`types.ts:136`, `:147-154`), three cases: a `failed` or `uncertain` receipt whose reason is no configuration refusal is **pushed** as an actionable wake signal naming the review and the resend tool (`src/lib/prototypeReview/telegramPostSignals.ts:30-33`, called from `src/lib/monitor/seatTickSources.ts:1646`); a configuration refusal (`no_relay`, `paused`, `no_target`, `not_configured`, `invalid_owner`) stays readable on the round and raises **nothing** (`telegramPostSignals.ts:10-17`); a successful post raises **nothing**. The same function pushes saved answers whose delivery needs verification (`:25-29`) | `src/lib/monitor/types.ts:205-207`; signals as cited | Row only |
| 4 | Lane and stage events | **Push** for terminal high-signal events of open lanes (`lane-event`), settled stages of the seat's own lanes (`own-lane-settled`) and stalls; **nothing** for routine progress (stage started, repair ready, resumed), which a check seals past silently. Events of a lane already terminal are excluded from the owed rule, except recent merges (`src/lib/monitor/seatTick.ts:341-354`). The seat polls `list_pipelines` by ids (200 calls measured) | `src/lib/monitor/seatTick.ts:341-354`, `:361`; `src/lib/monitor/types.ts:185-207` | Yes: lifecycle journal, projected from pipeline records (`src/lib/lifecycle/projector.ts:10-18`); the tick projects hot pipelines only (`src/lib/monitor/seatTickSources.ts:3496-3498`, `:3561-3569`); 2,000 events across all projects (`src/lib/lifecycle/journal.ts:56`). Every attempt stays in the lane record, which moves to the archive three days after it closes (`src/lib/pipelines/store.ts:1349`, `:1436-1454`) |
| 5 | Pull request merged | **Push**: `pipeline_merged` stays owed until a wake names it | `src/lib/lifecycle/vocabulary.ts:61-64`; `src/lib/monitor/seatTick.ts:337-354` | Yes (lifecycle) |
| 6 | Pull request left open by a finished lane; merge runner blocked | **Push** (`unmerged-pr`, `mergeBlocked`) | `src/lib/monitor/types.ts:704-720` | Row only (forge cache, pipeline `merge`) |
| 7 | Pull request checks | **Partly push** for lanes in a live merge-queue state: the runner reads the PR's checks every 60 s (`src/lib/forge/autoMerge.ts:61`) and persists the check names, the names seen so far and the optional red checks, with no per-check verdict (`:542-548`); a required red check names itself in `merge.reason` when it blocks (`:556`) and while a branch update is outstanding with state `updating` (`:551-554`); while required checks are pending the state is `waiting-checks` with a «waiting for …» reason (`:562-571`). Once blocked, `nextReadAt` is null (`:586-591`) and queue admission takes only live states (`:1850-1856`), so a blocked lane's checks are not read again. Optional red checks become a wake signal (`src/lib/monitor/seatTickSources.ts:1660-1667`) and a block reaches the seat as `mergeBlocked`. **Poll** for everything else: `gh pr view` and `gh run view` (126 calls measured). `pipeline_checks` is no reader: it configures where a lane's checks execute (`src/lib/mcp/bindings.ts:9599-9603`; `src/app/api/pipelines/[id]/checks/route.ts:25-41`) | as left | Row only (lane `merge`) for queued lanes; nothing for other pull requests |
| 8 | Pull request opened outside any lane (contributors) | **Nothing**. The sweep keeps every pull request of a swept repository, but writes each row over the previous one by number and drops `updatedAt` (`src/lib/forge/sweep.ts:302-306`); its full read marks the repository complete without checking whether the 5,000-row limit was reached (`:244-250`, limit `:30`); and the repository view offers lookups by number and head only (`src/lib/forge/workLinks.ts:97-110`). In the measured window the seat learned of four external pull requests from a relayed chat message | `src/lib/forge/sweep.ts:14-24` | Row only (forge cache) |
| 9 | GitHub issue opened, labelled, commented | **Nothing as a change.** Each sweep of a seated repository *replaces* one page of the 40 newest open issues (`src/lib/forge/sweep.ts:349-358`, cap `src/lib/forge/cache.ts:46`); a wake shows it only on a proposal or `autonomy-idle` wake. A label or comment on an open issue outside that page is invisible, and an issue pushed off the page by newer ones looks the same as one closed. Three of six stored pages are at the cap (§1.2) | `src/lib/forge/sweep.ts:352`; `src/lib/forge/cache.ts:49`; `src/lib/monitor/seatTickController.ts:1712-1714`, `:2472-2476`, `:2991-2998` | No |
| 10 | Task changes by others (operator, maintainer, other agents, linked boards) | **Partly push**: unstarted, overdue and waiting tasks appear on reminder pages; an edit is announced only when it creates a reminder. A title, priority or due-date change, a cleared hold or a status the operator moved is otherwise never named. The seat polls `list_tasks` and `get_task` (450 calls measured). Maintenance runs announce counts | `src/lib/monitor/seatTickReminders.ts:166`; `src/lib/monitor/types.ts:213` | Row only: «Board tasks keep no status history» (`src/lib/bridge/taskChanges.ts:14`). Most transports write through `patchTask` (`src/lib/tasks/commands.ts:638`): the operator route passes `actor: "operator"` (`src/app/api/tasks/[id]/route.ts:66`), the MCP tool `actor: "agent"` with the caller's conversation (`src/lib/mcp/bindings.ts:2568`), internal callers nothing (for example `src/lib/forge/autoMerge.ts:2207`, `src/lib/cleaner/run.ts:56`). Two writers bypass it: the linked-board merge assigns the status, look (priority) and text groups straight onto a clone of the local row (`src/lib/links/taskApply.ts:35-48`, `:57-108`), and dismissing a launch that did not start can set status done (`src/app/api/tasks/[id]/assignment/route.ts:205-221`, `src/lib/tasks/commands.ts:1055-1074`). Status, hold, due date and note record an author; a hold cleared with `null` keeps none (`src/lib/tasks/hold.ts:36-37`), and priority keeps none (`src/lib/tasks/commands.ts:843-846`) |
| 11 | Worker asks, permission requests | **Push** (`worker-ask`, `permission-request`) | `src/lib/monitor/types.ts:215-224`; source `src/lib/monitor/seatTickSources.ts:883` | Row only (attention, operator asks) |
| 12 | Agent problem reports | **Push** as wake signals, read in full through `seat_tick_settings problemId` | `src/lib/memory/roleProblems.ts:97`; `src/lib/monitor/seatTickSources.ts:834` | Row only (role memory store) |
| 13 | Spawned children finished | **Push**: «Agent finished» notices (228 measured) and `child-terminal` | `src/lib/spawnNotice/sweep.ts:141`; `src/lib/monitor/types.ts:202-204` | Child ledgers (`seat-tick-v3`) |
| 14 | Messages from other projects' seats | **Push**: delivered as a message; a seat's cross-project writes are refused and must go this way | `src/lib/mcp/bindings.ts:6320`; refusal `:2170-2211` | Delivery receipts |
| 15 | Bridge directives (voice gateway) | **Push**: ordinary `send_message` with derived idempotent ids | `src/lib/bridge/directive.ts:3-15`; `src/lib/voiceCompanion/admission.ts:63` | Delivery receipts |
| 16 | Operator chat and relayed Telegram | **Push** as messages | `src/lib/orchestrator/relay.ts:131-142` | Delivery receipts |
| 17 | Deploys and releases | **Push** only for deploys the seat started (`deploy-settled`), automatic releases (`release-settled`, `release-blocked`), and a signal when the *latest* deployment ended other than `succeeded` (`src/lib/monitor/seatTickSources.ts:1678-1682`). An operator deploy that succeeds is never announced, and a failure followed within one check by a success is never seen (§1.2). The seat polls `deployment_status` (50 calls measured) | `src/lib/monitor/types.ts:208-214`; `src/lib/monitor/seatTickSources.ts:1291`, `:1766` | Two ledgers. The runtime journal holds deployment entities written only by `deployment.state` events (`src/runtime-host/journal.ts:3688-3691`), whose event rows are compacted to the newest 20,000 (§1.4); the existing reader orders them by start time after building a temporary table over every deployment row (`src/lib/runtime/deploymentLedger.ts:123-143`, `:151-175`). The checkout ledger file appends or replaces a row by id, never prunes, and stamps each save with the wall clock and a per-row `revisionNumber` (`src/lib/selfUpdate/deployments.ts:24-40`). `deploy_*` lifecycle events are projected only when some caller runs `lifecycle_events` (`src/lib/mcp/bindings.ts:7985-7989`), carry only the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`), and the tick's event read filters by project (`src/lib/monitor/seatTickSources.ts:1943-1946`, `src/lib/lifecycle/journal.ts:724`); none exist in the retained window |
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
  latest deployment (`:1678`), quota observations for paused lanes
  (`:1326-1346`), and the routed agenda with every open decision form and its
  stale evidence (`:3574-3589`). The feed's facts come from these objects plus
  reads named per source in §4.2 and §4.3: the deployment ledgers read in an
  order no clock decides, archive reads by id for lanes that left the hot store,
  the raw decision rounds and dismissal records, and the feed's own rows. A
  check starts no subprocess and no network call; the one new network read (the
  repository walk, §4.3) runs in the forge sweep.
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
  a release handoff (`:365-368`). Three limits matter here: the companion's
  `prepare` takes no argument and runs after *every* normal return of the
  operation, including `false` (`:3201-3206`); `mergeRows` writes the records it
  is given without reading what the companion row holds (`:4287-4318`); and
  `settle` learns only `landed` or `unsent` (`seatTickAccounting.ts:49`,
  called at `src/lib/monitor/seatTickController.ts:1458-1462`). Slice 2 changes
  all three (§4.6).
- **Retirement.** A wake retired for a replaced seat or on its age bound moves
  to `retiredWakes` and its settlement credits nothing
  (`src/lib/monitor/seatTickAccounting.ts:773-824`; reasons
  `src/lib/monitor/types.ts:1098`).
- **Cursors that seal on first use** (`src/lib/monitor/seatTickSources.ts:1934-1942`).
- **Catch-up after outages** with a compact manifest and a separate transport
  budget (`docs/design/seat-tick-catch-up.md`, `src/lib/monitor/report.ts:427-430`).
- **Source gaps.** A failed source withholds only the reasons that rest on it
  and the wake names the gap (`src/lib/monitor/seatTick.ts:92-102`).
- **Project aliases.** `projectAliasKeys` returns every key that folds to a
  project through the alias map (`src/lib/projects/aliases.ts:92-96`).
- **The monitor redactor** removes secrets, emails and paths
  (`src/lib/monitor/redact.ts:38-54`); `redactBounded` redacts before it bounds
  (`:59`), and the wake redacts the whole text before it truncates
  (`src/lib/monitor/report.ts:150-156`). It does not remove a plain `@handle`;
  §4.10 adds the feed's own policy on top.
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
| Pull requests and issues | rows of the repository named by `taskRepository({ project })`, as the sweep's demand uses it (`src/lib/forge/sweep.ts:137-138`), identified by its numeric id (§4.3) | a project with no repository has none |
| Deployments | P is one of the Viewer's own projects (`viewerOwnProjectKeys`, `src/lib/monitor/seatTickSources.ts:961-965`), the gate the deploy snapshots already use (`:924-926`) | every other project: the ledgers are installation-wide (`src/lib/runtime/deploymentLedger.ts:191-206`) |
| Settings | P's own row | — |
| Capacity | always: one entity per engine whose only value is a band (some account bound to P can take work, none can, unknown), computed from `allowedAccountIdsForProject` (`src/lib/accounts/projectBindings.ts:440-453`) | any account id, email, handle, plan or per-account number: the same disclosure as `hiddenAccountsSelectionRefusal` (`projectBindings.ts:540-551`), which any caller already receives. Per-account detail stays behind `account_limits`, read at the seat's request |

**Nothing a binding can withdraw.** Every admission rule above depends only on
the project key, the task's own record or static configuration, with one
exception the round-2 review found: per-account lines would have frozen an
account admitted under a binding that can be removed between preparation and
delivery (`src/lib/monitor/seatTickController.ts:2777-2802` re-reads the seat,
and the retry at `:1289-1310` resends `wake.text`). The capacity row above
removes that exception, so a revocation after preparation finds no withdrawn
detail in the frozen text. Legatus, whose scope can narrow, carries a scope
version and an authority transition (§6).

Children stay with their existing ledger (`seat-tick-v3`); the feed does not
list them.

### 4.2 Sources, classes and their loss boundaries

The round-1 review showed that a net difference of current rows loses
outcomes; round 2 showed that a source window and a snapshot can each lose one
too; round 3 showed that a wall-clock order and a deleted capture can each
lose or repeat one. Each source is read in an order that cannot reorder its
records, and each kind of record is assigned to one class.

| Source | Keeps every event, or current state | Read order the feed uses | What caps or evicts it | How the feed's read survives that |
|---|---|---|---|---|
| Runtime journal deployments | Both: every write is a `deployment.state` event; the entity row holds the current state (`src/runtime-host/journal.ts:3688-3691`) | event sequence, assigned inside the writing transaction (`seq INTEGER PRIMARY KEY`, `:576-583`) | events compacted to the newest 20,000 (`:541`, `:2569-2598`; 41 minutes measured, §1.4); deployment entities never (compaction deletes only `operation` entities, `:2641`) | an installation cursor over the event tail; when compaction overtook it, a bounded reconciliation pass over the entities |
| Checkout deployment ledger | Current state per deployment, with a per-row `revisionNumber` | none by time: `updatedAt` is the wall clock (`src/lib/selfUpdate/deployments.ts:30-39`) | never evicted; one row per deployment (`:24-29`) | the whole file, which the check already parses, compared with an installation map from deployment id to the last processed `revisionNumber` |
| Lane records | Every attempt of every run (`src/lib/pipelines/types.ts:920-923`) | attempt number per stage | hot store, then the archive three days after close (`src/lib/pipelines/store.ts:1349`) | hot lanes from the gather; lanes with a baseline read from the archive by id |
| Decision rounds and dismissals | Current state per round; dismissal records | — | seat rounds beyond `SEAT_ROUNDS_LIMIT` (`seatRounds.ts:22`), with an eviction history | raw rounds every check; an eviction before any observation is named from the history |
| Repository issue listing | Current state per issue and pull request | update time, then row id: GitHub's own keyset (§1.4) | nothing | the walk's keyset cursor per repository (§4.3) |
| Tasks, settings, capacity | Current state; per-field provenance (§4.4) | — | — | compared with the baseline at every check |

**Transitions: captured once, kept until shown, remembered after.** When a
check first observes a transition it writes a captured row (`t/`, §4.6)
holding the minimised facts the line needs (§4.10): the outcome enum, an
8-character revision, the instant, a stage id and attempt number, an error
hash. The line is rendered from that row, never from the source, so a later
eviction from a source window, a ledger page or the hot store cannot take a
captured transition away.

| Transition | Entity key and identity | Source read | Bound and its gap |
|---|---|---|---|
| A deployment settled | entity `deploy:<deploymentId>`; identity `deploy:<deploymentId>:<phase>` | **Runtime journal**: from the installation cursor `c`, `SELECT seq, scope, payload_json FROM events WHERE seq > c AND seq <= c + 50000 AND kind = 'deployment.state' ORDER BY seq LIMIT 21`. Each event carries the full status it wrote (`journal.ts:1950-1957`, `:3688-3691`). Twenty-one rows prove more: the cursor stops at the 20th and the next check continues; with fewer, it moves to the upper bound or the newest sequence. A sequence is allocated inside its writing transaction, so no row can become visible below one already read. When `c` is below the oldest retained event, compaction removed events after it: the read runs a **reconciliation pass** instead, `SELECT id, checkpoint_seq FROM entities WHERE kind = 'deployment' AND id > ? ORDER BY id LIMIT 2000`, at most five pages per check, decoding only entities whose `checkpoint_seq` exceeds `c` (every write sets it to the writing event's sequence, `:3954`, `:3966-3973`); when the pass ends, `c` moves to the newest sequence observed when it began. **Checkout ledger**: every row whose `revisionNumber` differs from the installation map, compared over the whole file; a terminal row whose phase differs from the phase last captured for it is a transition. No read uses a time order | none while the ledger keeps the row. A deployment whose intermediate states all fell in a compacted window shows its latest state. An unreadable ledger keeps its position and the wake names «deployments not read since <time>» |
| A stage attempt ended | entity `lane:<lane>`; identity `attempt:<lane>/<stage>/<n>` | the lane record keeps every attempt of every run (`src/lib/pipelines/types.ts:920-923`). Open and recently closed lanes are in the hot store the check loads; a lane the feed holds a baseline for that has left the hot store is read by id from the archive (`loadArchivedPipelinesForOwnership`, `src/lib/pipelines/store.ts:1403-1409`), at most 50 per check | a lane that *started and was archived* between two feed observations was never seen. Archival waits three days after a lane closes (`store.ts:1349`), so this needs two feed observations more than three days apart; the wake then names «lanes that started and closed between <t1> and <t2> may be missing; read list_pipelines state closed». Archived lanes not yet read are counted in the coverage line |
| A decision round ended (answered, skipped, rejected, withdrawn) | entity `form:<roundId>`; identity `form:<roundId>:<phase>` | the raw round records and dismissal index (§4.3) | a round evicted from storage before any check saw it end (`SEAT_ROUNDS_LIMIT`, `seatRounds.ts:22`): the eviction history names it, and the wake counts it |

**Done identities.** A capture and the source position that produced it commit
in one transaction: the journal cursor, the checkout map and the forge walk
cursor are installation rows (`i/`, §4.6) that belong to no project, and the
capture fans out to every sealed project the source admits in that same
transaction. Credit deletes the `t/` row and adds its identity to the `done`
list of the entity's baseline row in the landing transaction; dropping a
capture at the retention bound (§4.9) adds it there as `dropped`. A capture is
skipped when a `t/` row or a `done` entry with its identity exists under any
key of the project's alias fold (§4.8). An installation position starts at its
source's head (the newest event, every current checkout row, the walk's start
instant) when the first project that reads it seals, so a seal captures nothing
older. Installation positions are never rewound, and no project fold touches
them. A `done` list is pruned only with its baseline row, and only when its
source can no longer produce the identity:

- a deployment's baseline stays while either ledger holds the deployment.
  Neither prunes today (`src/lib/selfUpdate/deployments.ts:24-29`; journal
  compaction deletes only `operation` entities, `src/runtime-host/journal.ts:2641`), so these rows grow with the ledgers they
  mirror, about 200 bytes per deployment per Viewer project (**inferred** from
  the row's fields);
- a lane's baseline is pruned once the lane has left the hot store for the
  archive (`src/lib/pipelines/store.ts:1349`) and every attempt it holds is
  credited. A lane later found in the hot store without a baseline enters
  coverage (§4.9): if it was created after the project's previous feed
  observation, its attempts are captured as new; otherwise its present
  attempts join `done` as `sealed` without capture and it renders one «now
  covered; earlier changes not tracked» line. Either way it yields a line, so a
  clock that misjudges creation can only move a lane between those two lines;
- a round's baseline is pruned when its record leaves storage (a seat round
  beyond `SEAT_ROUNDS_LIMIT`, `seatRounds.ts:22`; a task round beyond the
  task's retained history), after which no read returns it.

**Forge snapshots: what the walk proves.** The walk of §4.3 sees every issue
and pull request whose update time moved past its cursor, with its current
state; it does not see the states in between two reads. The design promises
what that proves:

| Row read by the walk | Line |
|---|---|
| no baseline; created after the walk's previous proven end | «opened», or «opened and closed between two sweeps» (or «… merged …») when it has already ended |
| no baseline; created earlier | «updated <time>, now <state>» with its current labels: one `present` unit |
| state differs from the baseline | the new state: closed, merged, reopened |
| labels or title differ | the net change («labels +bug −triage», «title changed») |
| state, labels and title equal | «updated <time>, still <state>»: a comment, a review, a push to a pull request, or a close and reopen between two reads all read this way |

Units come only from pages the walk proves (§4.3); an unproven page yields no
unit and the wake names the lag with its age. The coverage line carries «forge
rows are snapshots read up to <time>», so a seat never reads «updated» as
«nothing happened». A pull request linked to a lane in scope reports only
«updated», labels and title: its state belongs to the lane's merge facts, which
the lane line carries. Occurrence-level history (GitHub's issue events) is
deferred (§10): the requirement asks the seat to see what is new on an issue,
which «updated» with the current state delivers.

**Standing facts: compared with the value last shown; intermediate values
coalesce.** These are task fields, a lane's state and cursor, a round's
staleness, critic and publication state, settings and capacity bands. The
reason for each loss boundary: the seat acts on the current value, and an
intermediate value of these fields asks for no action the current one does
not. The loss is still made visible where the record allows it:

- **Edited and restored.** The task writers and the settings writer record,
  per changed field, who changed it, when, and the value they wrote (§4.4). A
  field whose valid last edit is newer than the value last shown while the
  value equals it renders as «priority edited and restored (operator, 10:41)».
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
| task | status; hold kind, note hash, `until`; due date; priority; accepted (`chosen`); title hash; open lane count | per-field provenance bound to the value (§4.4) | the field's own edit instant |
| lane | state; cursor stage; pause author and condition kind; PR number; merge state; `merge.reason` while the state is `updating` or `blocked`; sorted `optionalFailedChecks`; `done` attempt identities | pause actor (`src/lib/pauseResumeActor.ts:1-5`) | attempt, pause or `merge.updatedAt` |
| attempt (captured) | verdict (passed, failed, needs decision, cancelled); stage id; attempt number | — | the attempt's end |
| form | phase (waiting, answered, skipped, rejected, withdrawn); sorted stale codes; critic outcome; Telegram receipt state; delivery phase; `done` identities | `decidedBy` (`src/lib/prototypeReview/types.ts:83`); dismissal `by` | the decision, dismissal, critic or receipt instant |
| pr (snapshot) | state (open, closed, merged); sorted labels; title hash; lane link; `createdAt`; `updatedAt` | — | `updatedAt` |
| issue (snapshot) | state; sorted labels; title hash; `createdAt`; `updatedAt` | — | `updatedAt` |
| deploy (captured) | phase; revision (8 characters); error hash; `done` identities | — | `updatedAt` of the settled record |
| settings | enabled; wake interval; `until`; autonomy active and its end; Turbo active; releases enabled; auto-rotation enabled and threshold; maintenance enabled, interval and window hash; curation enabled and interval; instruction revision; monitor note revision | per-field provenance (§4.4) | the field's own edit instant |
| capacity | per engine: some bound account can take work, none can, unknown | — | observation instant |

How each source is read, and when it counts as fresh:

- **Forms.** Three reads, each of which either succeeds or throws: the task
  rows the gather already holds, with their `prototypeReviews` (the rounds of
  admitted tasks); `loadSeatRounds(P)` (`src/lib/prototypeReview/seatRounds.ts:194-199`);
  and the dismissal index `readExistingPrototypeDismissals()`
  (`src/lib/attention/dismissals.ts:248-250`), whose records carry `at` and
  `by` per round. The feed does not use `prototypeDismissals`
  (`src/lib/prototypeReview/read.ts:174-176`), which turns a failed read into
  an empty map. Phase, decision author, critic, receipt and withdrawal come from
  these raw records, so a round answered and delivered normally, which the
  agenda no longer lists, still yields its «answered» and receipt units: the
  agenda returns projected rows, counts and asks only
  (`src/lib/filesResponse.worker.ts:192-204`; row shape
  `src/lib/attention/needsYouProjection.ts:145-162`). Staleness is the one fact
  taken from the agenda's form rows (`needsYouEvidence`,
  `needsYouProjection.ts:80-136`) and applies to waiting rounds only. A failed
  agenda read (`workerAsksObserved === false`,
  `src/lib/monitor/seatTickSources.ts:3590-3594`) withholds staleness alone and
  names that gap; a failure of any raw read withholds every form fact and names
  the gap. A waiting round that turns stale changes its stale codes, so the
  transition reaches the seat with no new lane attempt. The Telegram receipt
  state is a fact for all three receipt cases of inventory row 3; the
  failed-receipt signal stays the obligation.
- **Pull requests and issues: the repository walk.** Slice 3 adds one read per
  seated repository to each forge sweep, beside the existing pull-request and
  proposal reads, which keep their purposes and are not the feed's source:
  1. *Identity.* `GET repos/{name}` for the name `taskRepository({ project })`
     gives returns the numeric `id`. The first walk records it. A different id
     later means the name now points at another repository: the walk starts
     afresh for that id at that instant and the coverage line says so once;
     nothing is compared across the two. A failed identity read ends this
     sweep's walk.
  2. *Listing.* The first page is `GET repos/{name}/issues?state=all&sort=updated&direction=asc&per_page=100&since=<cursor time minus one second>`;
     later pages follow the `next` link GitHub returns. Measured on this
     repository (§1.4): the listing holds issues and pull requests together in
     ascending update order, and its `next` link addresses the repository by
     its numeric id and continues from a keyset over (update time in
     milliseconds, row id). A page counts only when it answered 200 and every
     `next` link names the recorded id. Rows at or below the cursor key
     `(updatedAt, row id)` are dropped, so whether `since` is inclusive does not
     matter.
  3. *End.* A 200 page without a `next` link, on a verified id, ends the
     listing and proves that every row updated before that page's request was
     read; the walk records that request's start as `provenThrough`. An empty
     first page with no `next` link is the same proof, including for a
     repository that has no issue at all. A search answer, a page from an
     unverified name and a page whose `next` link names another id prove
     nothing.
  4. *Budget and catch-up.* At most 5 pages (500 rows) per sweep. When the
     budget ends before the listing does, the walk stores the last `next` link
     and the last processed key and resumes there at the next sweep; the
     coverage line reads «issues and pull requests read up to <time>; catching
     up». If GitHub refuses a stored link, the walk resumes from the key with
     `since`, which re-reads only the rows of one second; if more rows than one
     sweep's budget share that second, the walk records exactly that second as
     a gap («rows updated at <second> not read; read the issue list») and
     moves past it. A burst of 1,001 updated rows therefore takes three sweeps,
     9 minutes at the live interval (`sweep.ts:24`), and loses nothing; a
     comment made after the burst is read by the sweep that reaches it.
  5. *Commit.* The walk cursor (`i/forge/<repository id>`) and the per-project
     markers it produces commit in one `seat-feed` transaction, for every
     sealed project that maps to the repository. A page that fails ends the
     sweep's walk: the pages before it still count, since every row at or below
     their last key was read, but `provenThrough` does not move and the
     freshness rule below names the lag.
  Fresh when `provenThrough` is within 6 minutes (twice the live interval);
  otherwise the coverage line names the lag. A row never leaves the feed by
  absence; its state change is itself the unit. Measured rate on this
  repository: 284 rows updated in 7 days (§1.4), so a sweep normally reads one
  short page.
- **Checks.** Exactly what the merge runner persists on a lane in a live
  merge-queue state, which it re-reads every 60 s (`src/lib/forge/autoMerge.ts:61`):
  the merge state (`updating`, `waiting-checks`, `checking`, `blocked`, merged),
  `merge.reason` while the state is `updating` or `blocked`, and the sorted
  optional red checks (`:546-548`). The reason texts are code constants and
  check names (`src/lib/forge/mergeReasons.ts:6-20`; `autoMerge.ts:515-517`).
  **Covered:** a required check turning red (it names itself in the block or
  update reason, `:551-556`); all required checks settling green (the state
  leaves `waiting-checks`, `:562-571`); an optional check turning red; the
  merge. **Not covered:** the result of one required check while another
  required check is still pending, because the runner keeps names and no
  per-check verdict (`:542-545`) and its «waiting for …» list is excluded as
  volatile (above); checks of a `blocked` lane, which the runner stops reading
  (`nextReadAt` null, `:586-591`; live states only, `:1850-1856`); checks of
  pull requests outside the merge queue. The contract states the three
  exclusions (§5.5); the coverage line names blocked lanes by id. Reading
  them would put a per-pull-request network call into the sweep; §10 defers it.
- **Deployments.** As §4.2, gated by §4.1. For Viewer projects the check
  already calls `ledgerDeployments(20)` (`src/lib/monitor/seatTickSources.ts:924-926`),
  which parses the checkout file and rebuilds a temporary start-time table over
  every journal deployment row on each call
  (`src/lib/runtime/deploymentLedger.ts:128-137`, `:151-168`). The feed reuses
  that parse for the checkout map; its journal read visits only the events since
  its cursor, measured at 0.07 to 0.15 ms whatever the deployment history
  (§1.4). The reconciliation pass visits at most 10,000 entity rows per check
  through the primary key (measured 3.1 ms per 2,000-row page at 100,000
  deployments, so about 15 ms per check, **inferred**), and runs only after
  compaction overtook the cursor: on this machine, after more than about 40
  minutes without a check.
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
(`src/lib/tasks/commands.ts:843-846`). Slice 1 records provenance at every
writer of the task fields in §4.3, as an entry per changed field:
`fieldEdits[field] = { by, conversationId?, at, valueHash }`, where `valueHash`
is the hash of the value that write stored.

| Writer | What it records |
|---|---|
| `patchTask` (`src/lib/tasks/commands.ts:638`), which every ordinary transport calls | `by` from `options.actor`: `operator` from the board route (`src/app/api/tasks/[id]/route.ts:66`), `agent` with the conversation from the MCP tool (`src/lib/mcp/bindings.ts:2568`), `system` when the caller passes none |
| `createTask` | the creator, the same way |
| the linked-board merge `mergeRow` (`src/lib/links/taskApply.ts:57-108`), which assigns whole groups from a peer's row onto a clone of the local one (`:35-48`, `:67`) | `by: "linked"` for every field a won group changed |
| `dismissUnstartedLaunch` (`src/lib/tasks/commands.ts:1055-1074`), which can set status done | the actor its route passes; the board route (`src/app/api/tasks/[id]/assignment/route.ts:205-221`) passes `operator`, as the task route does |

An entry counts only while its `valueHash` equals the hash of the field's
current value. A writer this table misses leaves the previous entry beside a
different value, so the field reads «author unknown», which is urgent. A field
is **self** only when all three hold at landing: its entry names the wake's
seat conversation and epoch; its `valueHash` equals the unit's to-hash; and it
equals the current value's hash. A peer overwrite after the seat's own edit
therefore never earns self credit, whether or not its path records an entry.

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
same `fieldEdits` map, with `valueHash`, in `applySeatTickSettingsChange`
(`src/lib/monitor/seatTickSettings.ts:555`), the one writer, which already
holds `context.actor`. An older release normalises the row field by field and
drops what it does not know (`normalizeRow`, `:277-304`), so after a rollback a
top-level field can lose its entry; the rule below then lists it as «author
unknown», which is the safe side.

A differing field is classified from its provenance:

| Provenance of the field's last valid edit | Treatment |
|---|---|
| the current seat's own conversation and epoch, value matching (above) | **self**: credited at landing by proof (§4.6), counted, never listed |
| the seat's parallel self (`via.deputy` on settings; a deputy conversation on tasks) | listed, attributed to it, routine |
| `operator`, or settings actor kind `gateway` | listed, **urgent** |
| an earlier seat of this project | listed, attributed to it, routine |
| another agent's conversation (a worker, another project's seat writing under an operator-quoted `crossProjectRequest`), or settings actor kind `agent` | listed with that conversation's short id, routine |
| `system` | listed as «Delegatus», routine |
| `linked` (the author on the other machine is not known here) | listed as «another machine», **urgent** |
| none, settings actor kind `unidentified`, an entry older than the value last shown, or an entry whose `valueHash` differs from the current value | listed as «author unknown», **urgent**: the conservative rule |

Settings actor kind `manager` is the seat: self when the conversation and the
epoch match the wake's seat, otherwise an earlier seat. Slice 1 measures the
share of «author unknown» changes in shadow; above one per day per project it
names the writer that bypasses the recording as a defect to fix.

### 4.5 What a change is; credit units

A **credit unit** is `(entity key, field, to-hash)`. A change of a standing
fact or a snapshot yields one unit per differing field; a captured transition
yields one unit for its identity. An entity that entered the scope yields one
`present` unit. An entity that left a project seat's scope through its own
record (a task moved to another project, a lane re-keyed) yields one `absent`
unit that names no destination. An entity that leaves because the recipient's
authority narrowed (Legatus, §6) yields nothing: its rows are removed before
any comparison. A unit carries the author and source time from §4.3–4.4.

### 4.6 Store, cursor and acknowledgement

**Collection.** The feed keeps its rows in a new collection, `seat-feed`, of
`state.sqlite`. It cannot share `seat-tick-v3`: that collection decodes
strictly (`src/lib/monitor/seatTickAccounting.ts:269-270`), its decoder
accepts only known row kinds (`:82-93`), and a strict collection throws on a
row it cannot decode (`src/lib/state/sqliteStateStore.ts:3826-3836`), so an
older release reading a feed row there after a rollback would fail its whole
tick. Rows, per project under the canonical project key:

- `b/<project>/<entity>`: the baseline: per field the hash last shown, the
  compact value needed to render a later `from`, and at most two `maybe` hashes
  (below); the `done` list of transition identities credited or dropped
  (§4.2); `shownAt`, the epoch of the seat that saw it, and `creditedBy` (the
  prepared revision of the plan that wrote it);
- `p/<project>/<entity>`: a pending marker for standing facts and snapshots,
  holding per differing field the instant a check first saw it differ and the
  hash it differed to, and for a forge row the title and labels its line
  renders, already through the text policy (§4.10); written by the check or the
  walk that saw it, trimmed as fields are credited, deleted when nothing
  differs;
- `t/<project>/<identity>`: a captured transition (§4.2) with its first-seen
  instant, author and renderable facts; deleted when credited or dropped;
- `w/<project>/<wake key>`: the credit plan of an outstanding wake (below);
- `m/<project>`: the meta row: seal instant, scope version and, for Legatus,
  the scope set (§6), coverage counts (§4.9), the instant of the last feed
  observation, the instant of the last landed wake that carried the section,
  the fruitless-landing count and the `changes` wake instants of §5.2, and the
  dropped-transition counter of §4.9;
- `i/…`: installation rows that belong to no project: `i/deploy/journal` (the
  event cursor and any reconciliation pass in progress), `i/deploy/checkout`
  (deployment id to last processed `revisionNumber`), `i/forge/<repository id>`
  (the walk's key, stored `next` link, `provenThrough`, recorded name, last
  outcome and error);
- `s/…`: the shadow namespace of slice 1 (§7.1), never read by delivery.

**Credit plan, bound to the text.** Whenever a wake's text is written, the
feed writes the plan for exactly that text: the SHA-256 of the whole wake text
(`textHash`); for each rendered line, the SHA-256 of its bytes and the credit
units it renders; for self units, the proof (field, provenance conversation,
epoch, `valueHash`); the prepared revision; the seat epoch; the scope hash
(Legatus, §6). The plan holds no line text (§4.10). It is the companion of the
write that stores the text, written only when that write succeeds:

- at preparation, the accounting's `prepare`, which writes the wake in one
  bounded patch and returns false when the row moved or already holds a wake
  (`src/lib/monitor/seatTickAccounting.ts:652-666`, called at
  `src/lib/monitor/seatTickController.ts:2755`);
- at the same-key refresh, which rebuilds the payload from fresh evidence
  (`refreshWake`, `seatTickController.ts:2466-2481`) and rewrites the
  outstanding wake's text and commit (`:1266-1282`) through `writeState`, which
  throws on a stale revision (`seatTickAccounting.ts:420-425`). The refresh
  renders the section from the feed rows as they stand at that moment by the
  same rules, and its plan replaces the earlier one in the same write. A value
  that moved from A to B between preparation and a retry is therefore shown and
  planned as B, and the retry dispatches exactly that text (`wake.text`,
  `seatTickController.ts:1310`).

The wake in `seat-tick-v3` keeps its existing shape (`:139-148`), so an older
release decodes it unchanged. A line lists only the units whose field segment
it actually prints (§4.9).

**Store change (slice 2).** The companion's `prepare` gains two arguments: the
operation's return value, and a reader of the companion collection that reads
inside the same transaction and spends the same row budget. Today `prepare`
takes no argument and runs after every normal return
(`src/lib/state/sqliteStateStore.ts:3201-3206`), and `mergeRows` writes blindly
(`:4287-4318`). `settle` gains the settlement's outcome as an argument, and
`retire` gains the feed companion. With these, every conditional the feed
needs is evaluated inside the transaction that commits it.

**Landing.** The credit is the companion write of `settle`
(`src/lib/monitor/seatTickAccounting.ts:831-867`), so the landing record and
the feed rows commit together or not at all:

1. The feed's `prepare` returns an empty patch unless `settle` returned true.
   `settle` returns true only when the outstanding wake carries the expected key
   and, when given, the expected dispatch token, state and operation
   (`:833-836`). A wrong key or token, a superseded wake and a second settlement
   of the same wake therefore change no feed row.
2. On `landed`, the plan row is read through the transaction, and the hash of
   the text of the wake `settle` is ending is compared with `textHash`. A
   mismatch is an uncertain ending (below); nothing is credited.
3. A line's units are credited when a line of the frozen text has the same
   SHA-256 as the plan's line, by the complete-line rule
   `visibleAgendaVersions` uses (`src/lib/monitor/seatTick.ts:2580-2585`).
4. Self units are credited by their proof alone (§4.4: conversation and epoch,
   `valueHash` equal to the to-hash and to the current value). The rendered
   count («4 changes you made are not listed») credits nothing, so a truncated
   count line changes no credit.
5. Each baseline row is read through the transaction and written only when the
   plan's prepared revision is newer than its `creditedBy`, so an older plan can
   never overwrite a newer credit. A credited field's `maybe` hashes are
   cleared; a credited transition's identity joins `done` (§4.2).
6. Credited pending fields are trimmed, credited captured transitions deleted,
   the fruitless count, the dropped counter and the instant of the last landed
   wake with a section updated (§5.2, §4.9), and the plan row deleted.
7. Write authority is checked inside the transaction
   (`src/lib/state/sqliteStateStore.ts:3088`); during a release handoff the
   write is refused (`:365-368`). A throw inside the transaction rolls both
   writes back, as any throw in `settle` does today (for example
   `seatTickAccounting.ts:842`); the check ends in error, the wake stays
   outstanding, and the next check observes its delivery again and calls
   `settle` (`src/lib/monitor/seatTickController.ts:1458-1462`). That retry
   path is inferred from the call site; slice 2's fault injection proves it.

**Every ending of a wake.** Today `settle` learns only `landed` or `unsent`
(`seatTickController.ts:1461`), so a clear whose delivery was never proved
reaches it as `unsent`, the same as a proven non-delivery. The feed classifies
by the settlement's own outcome instead:

| Ending | Where it happens | Feed treatment |
|---|---|---|
| Landed | `settle(…, "landed")` (`seatTickController.ts:1458-1462`) | credit as above |
| Proved not delivered: the dispatch expired with no reservation at the destination (`:1206-1208`); the holder settled it undelivered (`:1212-1214`); withdrawn from the queue (`:1220-1222`); refused before reserving anything (`settleAbsent`, `:1231-1236`, `seatTickAccounting.ts:748-757`); a permanent refusal released as proven non-actuation (`seatTickController.ts:1338-1344`); cancelled before dispatch (`cancelUndispatched`, `seatTickAccounting.ts:738-745`) | the plan is deleted; nothing else changes |
| Uncertain: ended without proof of arrival (`terminal-unverified`, `seatTickController.ts:1241-1254`); retired on its age bound in the same epoch (`unresolved-age`, `:901-912`; `retire`, `seatTickAccounting.ts:773-815`); a plan whose `textHash` does not match the ended text; an orphaned plan (below) | if the plan's seat epoch is the current one, every standing-fact or snapshot unit in it adds its to-hash to that field's `maybe` list, and its captured transitions stay pending and render with «(may repeat)»; with another epoch nothing else changes; the plan is deleted |
| Retired for a replaced seat (`seat-superseded`) | the plan is deleted; nothing else changes: the seat that may have seen it is gone, and the successor starts from the project's baseline |

A field is pending while its current hash differs from the baseline *or* while
`maybe` holds a hash other than the current one (at most two, newest kept). A
field that went from A (baseline) to B (shown by an uncertain wake) and back to
A therefore renders once as «priority high again (a wake may have shown
low)». Delivery stays at least once: the cost of an uncertain ending is a
repeated or qualified line.

**Orphaned plans.** A plan row whose wake key is neither the outstanding wake
nor a retired wake was ended by a release that does not know the feed (a
rollback between preparation and settlement): the older release decodes the
wake (`seatTickAccounting.ts:139-148`) and settles it without a companion
(`:831-867`). At the start of each check, in one bounded patch, the feed applies
the uncertain treatment above to each orphan.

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
- A transition is captured at most once per project: its identity is checked
  against the `t/` rows and the `done` lists of every alias key, and the source
  position that produced it commits with the capture (§4.2). A restart before
  that transaction re-reads from the old position and captures it; a restart
  after it finds the position past it.

### 4.8 Durability

- **Viewer restart and deploy.** Baselines, markers, captured transitions,
  plans, meta and installation rows live in `state.sqlite`; standing facts are
  recomputed from durable records at the first check; the credit commits with
  the landing. The tick runs only in the release that owns traffic
  (`src/lib/monitor/seatTickController.ts:3089-3097`), and every feed write
  checks write authority inside its transaction (§4.6).
- **Rollback to a release without the feed.** That release never opens
  `seat-feed`. A wake it settles that the feed prepared leaves an orphaned plan;
  a wake whose text it refreshes keeps a plan whose `textHash` no longer
  matches; both are uncertain endings (§4.6). On roll-forward the baseline is
  older than the records and the first wake lists the net changes since,
  bounded by the scope; transitions that settled meanwhile are read from the
  installation positions where they stopped.
- **Seat rotation.** The baseline belongs to the project. A successor sees the
  units pending since the last wake that landed with either seat. A per-seat
  baseline (the way `noteShown` resets, `src/lib/monitor/types.ts:1338-1345`)
  would hand each successor its whole board, several hundred entities here
  (§1.2), which is the bulk the rotation handoff exists to compress. A wake
  taken back from a revoked seat credited nothing (§4.6), so its units reach the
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
  over an alias row, and between alias rows the later `shownAt` wins; the
  `done` lists are the union across keys, so a transition credited under any
  key is credited; pending markers merge per field with the earliest first-seen
  instant; captured transitions are the union by identity minus every `done`
  identity; plans are a union by wake key. Source positions are installation
  rows and are not folded at all, so a fold never rewinds a cursor. Every write
  goes to the canonical key and deletes the alias rows of the same entity in
  the same transaction. Nothing is moved in batches, so a restart has nothing
  half-done, and a rotation at the same time sees the same folded rows.
- **Outage.** The standing-fact difference is bounded by the scope; the
  transitions accumulated are bounded by their sources (§4.2) and by the
  feed's own retention (§4.9). An outage longer than the journal's event
  retention runs the reconciliation pass; one longer than the archive delay
  names its lane window (§4.2). A catch-up wake renders the feed in its compact
  manifest form within its own budget (`src/lib/monitor/report.ts:427-430`).

### 4.9 Size, order and guaranteed progress

- **Allowance.** The section has its own allowance of 2,400 UTF-8 bytes, added
  to the dynamic budget the way the task and form pages add theirs
  (`src/lib/monitor/report.ts:334-335`). The 2,400 bytes count every byte the
  section adds to the wake: each line's terminator and the blank line that
  separates it from the section before. A byte bound is also a character
  bound, since no character is shorter than one byte. The section sits right
  after «Why you were woken», ahead of every section the length bound can cut.
  Each line kind has a fixed bound that includes its terminator: heading 100
  bytes (with the separating blank line), overflow 140, self count 80, coverage
  240, together 560. Item lines get the remaining 1,840 bytes: at most 8 lines
  of at most 230 bytes each.
- **Lines and identifiers.** An item line has a head and segments. The head is
  `- `, the kind word, the entity's **exact identifier** as the read tools take
  it (§5.4: a task id of 36 bytes, a lane id of 8, a round id of 35 with its
  task id when it has one, a deployment id of 45, an issue or pull request
  number), then, for tasks, issues and pull requests, a title through the text
  policy (§4.10), cut at a code-point boundary to whatever keeps the head
  within 110 bytes, and a colon. Identifiers are never cut; the longest head
  without a title, a task round's form line, is 87 bytes. Each segment is at
  most 119 bytes with its separator (a label list at most 6 names, then «+N»);
  a stage segment names the exact stage id (25 bytes at most measured, §1.4).
  A head with one segment therefore always fits in 230 bytes with its
  terminator, and every line carries at least one unit. Further segments of the
  same entity are appended in a fixed order while the line stays within 230
  bytes; segments that do not fit stay pending, and the plan names only printed
  segments. The bounds are in bytes, so a Ukrainian title (two bytes per
  Cyrillic letter) and an ASCII one obey the same arithmetic.
- **Order and the reserve, by unit.** Pending units are ordered by the instant
  they were first seen pending, then by entity key and field. The first 5 item
  lines of a page are reserved: reserved line *k* starts with the oldest pending
  unit that no earlier line on the page prints, and may append further units of
  the same entity in the fixed order. Two reserved lines can therefore serve the
  same entity; a lane with 16 old attempts gets one reserved line per page for
  each of its oldest attempts that no earlier line printed. The remaining (at
  most 3) lines take urgent units, oldest first, then the oldest of the rest.
  Each landed page whose reserved lines are visible therefore credits at least
  the min(5, pending) oldest units, whatever arrives meanwhile and however those
  units are spread over entities. A unit with N older pending units is credited
  within ⌈(N + 1) / 5⌉ such pages. Later arrivals sort after it and can never
  take its place in the reserve.
- **Overflow.** One line counts the rest by kind with the oldest pending time.
  It credits nothing. While pending units older than the landed wake remain,
  `changes` is due again under the caps of §5.2. A catch-up wake carries compact
  feed lines within the manifest's own budget, which drains an outage's backlog
  in fewer wakes.
- **Coverage line.** Always present, within 240 bytes, with a stable version so
  it creates no pending unit and no wake by itself. It names sources in a gap
  or behind (with age while it fits), blocked lanes whose checks are not re-read
  (by id), archived lanes not yet read, entities over a coverage cap, dropped
  transitions, and «forge rows are snapshots read up to <time>». The static
  exclusions are in the contract instead (§5.5). When the line would exceed 240
  bytes it drops ages first, then lists short source names and a count.
- **Coverage per kind.** Each kind has its own cap on the entities it compares,
  so no kind can crowd out another: tasks 1,000, lanes 500, forms 500,
  settings 1, capacity 3 (one per engine), issue baselines 1,000, pull request
  baselines 500. Tasks covered are those not done plus those holding a feed
  row; a task whose «done» was credited leaves coverage, and an edit that
  reopens it brings it back as a `present` unit with its author. Forge rows
  need no coverage to produce units, since every unit comes from the walk;
  the cap bounds only the baselines kept for net label and title differences,
  and a row without a baseline renders its current values. Within a kind,
  entities already holding a feed row keep coverage first, then the newest by
  last change. Over a cap, the rest are uncovered: no baseline, no comparison,
  no line; the coverage line counts them. An entity entering coverage is never
  sealed silently: one created after the previous feed observation renders as
  «new»; any other renders as «now covered; earlier changes not tracked» with
  its current values, as one `present` unit. Measured sizes against these caps
  (§1.2, §1.4): tasks not done 323 at most, lanes 75 for this project, seat
  rounds 200 stored in total, open issues 496 and open pull requests 68 in this
  repository. The round-2 single cap of 3,000 ordered pull requests ahead of
  tasks and issues; at this repository's 3,129 cached pull requests it would
  have covered no task and no issue.
- **Captured transition retention.** At most 1,000 `t/` rows per project. At
  the bound the oldest is dropped, its identity joins its entity's `done` list
  as `dropped`, and the meta row's dropped counter records the count, the oldest
  instant and the kinds. The coverage line names «N transitions dropped before
  delivery since <t>; read deployment_status and list_pipelines» until a landed
  wake shows that line, which credits the counter.
- **Row size.** A baseline, marker or captured row holds enums, 16-hex-character
  hashes, identifiers, 8-character commits, instants, numbers, at most 6 label
  names of at most 32 bytes and, in a forge marker, one title of at most 60
  bytes, so it stays under 1 KB by construction; a `done` list holds at most the
  attempts of one lane, the phases of one deployment or the phases of one round.
  A value that cannot be bounded is stored as its hash and rendered as
  «changed». A plan row holds at most 8 line hashes plus their unit keys and
  proofs: under 8 KB. The installation row `i/deploy/checkout` holds one entry
  per deployment in the ledger, about 55 bytes each (about 14 KB at the
  measured 252 rows), never more entries than the ledger file it mirrors, and is
  rewritten only when a row changed.
- **Budget of a landing.** A landing writes at most 8 lines' units plus at most
  200 self units, their pending trims, captured deletions and `done` entries,
  the meta row and the plan deletion; further self units wait for the next
  landing. The bounded patch allows 4,096 rows
  (`src/lib/state/sqliteStateStore.ts:3072`).

### 4.10 Privacy: what never enters the feed

The promise is narrower than round 2's and enforced where it is made.

- **No structured account fact, ever.** Account ids, emails, plans and
  per-account numbers from account records never become a field (§4.1).
- **Four free-text inputs, one text policy.** A line contains only enums,
  numbers, instants, the exact identifiers of §4.9 and text from four inputs:
  a task title's first line, an issue or pull request title, a label name, and
  a check name (in `optionalFailedChecks` or `merge.reason`, which composes
  check names with code constants, §4.3). Each passes `feedText` before it is
  stored or rendered: `redactMonitorText` (secrets, emails, paths,
  `src/lib/monitor/redact.ts:38-54`); then every `@` followed by one to 39
  letters, digits or hyphens and not preceded by a letter or digit becomes
  `@…`; then control characters and line breaks become spaces; then a cut at a
  code-point boundary to the field's byte bound. The handle step closes the gap
  the redactor leaves (it keeps a plain `@handle`, `redact.ts:38-54`). It can
  also shorten a token such as `@types/node` to `@…/node`; the identifier on
  the line still resolves the record. A bare name typed into a title without
  `@` matches no pattern and reaches the seat as `get_task` would show it,
  inside the same project scope: the feed promises no more than that.
- **No other source text is read.** Never in a line or a row: transcript text,
  task `details` and notes (stored as hashes), attachments, operator chat,
  Telegram and relay message bodies, decision answers and comments (the answer
  arrives as its own message), issue and pull request bodies and comments,
  deployment errors (hashed), credential detail, entities §4.1 does not admit,
  and fields a linked replica keeps local.
- **Rows.** Baselines and captured rows hold hashes, enums and identifiers; a
  forge marker holds its policy-filtered title and labels until credit. The
  **plan holds no text**: only the SHA-256 of each line, unit keys, hashes and
  proofs (§4.6), so landing compares hashes of the frozen text's lines.
- **The run journal** records counts only (pending, urgent, shown, self,
  bytes), as it does for items today (`src/lib/monitor/types.ts:1646-1666`).

## 5. Delivery

### 5.1 The wake section

The section follows «Why you were woken». Its heading joins the section
headings that end the agenda parse in `visibleWakeAcknowledgments`
(`src/lib/monitor/seatTick.ts:2615`), so feed lines are never read as agenda
bullets. A feed line credits feed units only; an agenda bullet about the same
entity credits nothing in the feed. A synthetic example, 1,041 bytes as the
wake would carry it; each identifier is a placeholder of its real length
(§1.4):

```
Changes since your last wake (9 of 13 shown; 2 by the operator):
- task task-id-0000000000000000000000000001 «Release notes for 2.4»: hold cleared (operator, 10:41)
- task task-id-0000000000000000000000000002 «Phone menu overflow»: priority edited and restored (operator, 10:39)
- lane 9a8b7c6d: stage build attempt 2 failed (10:21); stage build attempt 3 failed (10:30)
- lane 9a8b7c6d: stage review attempt 1 passed (10:36)
- form pr_00000000000000000000000000000001 (task task-id-0000000000000000000000000001): now stale, lane-moved-past (10:28)
- deploy checkout-deploy-id-00000000000000000000000001: failed, revision 1a2b3c4d (10:02)
- deploy checkout-deploy-id-00000000000000000000000002: succeeded, revision 1a2b3c4d (10:06)
- issue #9002 «Crash on empty board»: opened, labels bug
(4 more pending since 09:58: task 2, issue 1, pr 1. The next page comes at the next check.)
(4 changes you made are not listed.)
Coverage: all sources read; forge rows are snapshots read up to 10:40. Checks of blocked lane 2c3d4e5f not re-read.
```

The two lane lines show the reserve by unit (§4.9): the lane's two oldest
pending attempts lead two reserved lines.

### 5.2 Immediate wake, deadline or the next tick

Checks keep running every five minutes
(`src/lib/monitor/seatTick.ts:146-153`); the existing reasons keep their rules.
The feed adds one reason kind, `changes`, to the stable list
(`src/lib/monitor/types.ts:231-250`). It is its own reason: it does not need
open work, which today's interval reason requires
(`src/lib/monitor/seatTick.ts:307-325`, `:1550-1563`). Every pending unit
other than a self unit has exactly one due rule; a unit is urgent or ride by
the rules in those rows and routine otherwise:

| Kind of unit | Due | Deadline from the change to a wake carrying it (seat designated, tick on, switch on) |
|---|---|---|
| **Urgent**: a field whose valid author is the operator or the gateway, `linked`, or unknown (§4.4, including an entry whose value no longer matches); a form round that turned stale; a form withdrawn by anyone other than the seat | at the next check | 5 minutes |
| **Ride**: capacity bands; a forge row's «updated» with no state change; forge labels and titles | when the oldest ride unit has waited 4 hours | 4 hours 5 minutes |
| **Routine**: every other unit. This includes task and settings edits by the seat's deputy, by earlier seats, by other agents and by Delegatus itself (`system`); lane and attempt transitions; forms answered, skipped, rejected, criticised or published; forge rows opened, closed, merged or reopened; deployments; an entity entering or leaving coverage | once the project's wake interval has passed since the last landed wake that carried the section (one hour by default, `src/lib/monitor/seatTick.ts:123`) | the wake interval plus 5 minutes |
| **Backlog**: units older than a landed wake's preparation remain | at the next check after that landing | 5 minutes after the landing |

Any wake raised earlier for any reason carries pending units first, so these
are upper bounds. A wake exempt from the feed (§5.3) does not reset the
routine deadline. A quiet board with an enabled tick, an idle seat and no prior
landing therefore receives an agent's priority edit and a `system` status
change within the interval plus 5 minutes, and an issue comment («updated») and
a label change by the ride deadline, with no other wake and no discovery poll.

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
Units never placed in a plan are exempt, as unseen versioned items are
(`src/lib/monitor/seatTick.ts:1526-1527`). After `retryGuard` fruitless
landings in a row, `changes` is held and the wake names the gap «the change
feed could not deliver; read the board». An unchanged over-cap scope creates no
units (§4.9), so it cannot loop.

### 5.3 Wake paths and the feed

| Path | Today | With the feed |
|---|---|---|
| Ordinary wake | `seatTickWakePayload` (`src/lib/monitor/seatTickController.ts:1723-1762`) | the section, with its allowance |
| Compact wake (long tail) | contract clauses compacted (`src/lib/monitor/report.ts:173-174`) | the same section; slice 5 replaces the hardcoded board-pass sentence |
| Catch-up wake | compact manifest with its own budget (`report.ts:427-430`) | compact feed lines inside the manifest's budget, same plan and credit |
| Proposal (proactive) wake | a separate payload, `seatTickProposalMessage` (`seatTickController.ts:1763-1779`) | the same section; the commit plan is built for both payloads (`seatTickWakeCommitPlan`, `src/lib/monitor/seatTick.ts:2230`), and `visibleWakeAcknowledgments` skips proposal commits today (`seatTick.ts:2608`), so feed credit uses its own line check for them |
| Deployment-priority wake | `gatherSeatTickDeployInput` replaces the full gather (`seatTickController.ts:2538-2552`); it builds paused lanes only, no tasks, no events, `pullRequestsObserved: false` (`src/lib/monitor/seatTickSources.ts:3451-3465`), and skips the pre-dispatch refresh (`seatTickController.ts:2552`) | the feed computes nothing on this path and reads no source. The section renders only captured transitions already in `t/` rows, oldest first under the same reserve, and its coverage line reads «this deploy wake skipped the board read; changes since <last feed observation> arrive at the next check». Standing-fact markers and anything not yet observed stay pending or unobserved, so an operator task edit made meanwhile is neither sealed nor credited and reaches the next wake. The fast path keeps its speed: the added work is one prefix read of the feed's own rows |
| Same-key refresh before a retry | `refreshWake` rebuilds text and commit from fresh evidence (`seatTickController.ts:2466-2481`, deployment branch at `:2470-2471`) and rewrites the outstanding wake (`:1266-1282`) | the section is rendered again from the feed rows at that moment, by the path's own rule above, and its plan replaces the earlier one in the same write (§4.6) |
| Urgent Legatus message to a project seat (PR #4535 at `283350e0`) | `seatTickDecision` puts a queued urgent Legatus entry ahead of every other decision (`src/lib/monitor/seatTick.ts:1141-1146` at that head), and `alarmPayload` sends «A queued message from Legatus» with the Legatus agent origin and the `queue` policy, bypassing the standard renderer (`seatTickController.ts:1720-1736` at that head) | **exempt.** It carries no section, writes no plan, credits no feed unit and does not reset the routine deadline (§5.2); its origin and queue policy stay as PR #4535 sets them. Pending units wait for the next check in which no urgent Legatus entry is pending and are then due by §5.2. Feed lines inside a message that arrives under the Legatus origin would be attributed to Legatus |

On every path that computes the feed, it computes once per check, after the
gather, from the same task and lane objects the gather projected. The
pre-dispatch refresh (`refreshSeatTickEvidence`, `seatTickController.ts:2552`)
does not recompute it; a change landing between the feed's computation and
dispatch is observed at the next check.

### 5.4 How the seat reads more

Every line names the exact identifier an existing read tool takes; no line
abbreviates one, so the seat copies it into the read with no list or search
first. No new tool is needed.

| Line kind | Read | Argument copied from the line |
|---|---|---|
| task | `get_task` | `taskId`, the 36-character id; the read takes the exact key (`src/lib/mcp/bindings.ts:7077-7083`, `src/lib/tasks/store.ts:706-710`) |
| lane, attempt | `get_pipeline` | the 8-character lane id and `stageId` |
| form | `read_prototype_review` | `taskId` for a task's round; none for a seat's own round, which the tool reads as the seat's taskless questions; the round id picks the round in the returned history |
| deploy | `deployment_status` | `deploymentId`, which the read takes exactly (`bindings.ts:7271-7286`); two deployments of one revision carry two ids |
| issue, pull request | `gh issue view`, `gh pr view` in the project's repository | the number |
| capacity | `account_limits` | — |

Polling to *discover* changes is what the feed makes unnecessary; reading
detail about a change it lists stays the seat's choice.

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
listed under Changes. Read detail by the identifier each line gives. Read
yourself only what the wake's Coverage line names, and these, which the feed
does not carry: a single required check's result while another required check
is still pending, checks of blocked lanes, checks of pull requests outside the
merge queue, and edits to tasks that are already done and stay done.» The
coverage line governs the rest, wake by wake: a source in a gap or behind, an
uncovered kind over its cap, archived lanes not yet read, dropped transitions,
blocked lanes by id.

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
its event wakes are open in PR #4535. Read at its head `283350e0`, five facts
decide how the feed serves it:

- **The agenda is an episode notification.** A trigger inserts one
  `legatus-question` entry when a form starts waiting and retires it when the
  round's row is answered or removed (`src/lib/monitor/seatAgendaSchema.ts:5-54`).
  `acknowledgeSeatAgenda` clears `pending` once a wake delivers the entry
  (`src/lib/monitor/seatAgenda.ts:61-73`), while the form may still wait. The
  agenda therefore says «a form started waiting» exactly once per episode.
- **The agenda does not see a withdrawal.** Its triggers watch `tasks` and
  `seat-decisions` rows only (`seatAgendaSchema.ts:5-17`, `:35-54`); a
  withdrawal is a separate dismissal record (`src/lib/prototypeReview/read.ts:20-26`,
  `:62`), so it retires nothing.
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

**Authority transitions fail closed.** Legatus rows are keyed by source
project (`<kind>/<legatus key>/<source project>/<entity>`), and the meta row
keeps the set S′ the last check used. At the start of each Legatus check,
before any comparison, render or credit, the feed computes S; for every
project X in S′ and not in S, one bounded transaction deletes every Legatus row
of X (baselines with their `done` lists, pending markers, captured transitions)
and every unit of X from stored plans, and records S. The comparison then runs
over S alone, so X can yield no unit, its departure included (§4.5). A plan
prepared before the change carries the old scope hash and is refused at
admission (below), so its text never goes out; it held hashes and keys only
(§4.10). If X later returns to S, its roll-up renders «now in scope» with its
current values and no earlier history. A failed scope read is a gap: the check
renders and credits nothing for Legatus.

The plan freezes a hash of S. Transport admission checks it on both send paths:
the initial path already passes an admission guard into delivery
(`src/lib/monitor/seatTickController.ts:2797-2801`), and the retry path, which
passes none today (`:1308-1310`), gains the same guard. A mismatch refuses with
a new permanent reason, `feed-scope-changed`, which joins
`SEAT_TICK_PERMANENT_REFUSALS`; a refusal that proves nothing actuated is
released under its key (`src/lib/monitor/seatTickRefusal.ts:68-73`;
`seatTickController.ts:1332-1344`), and the next check prepares a fresh wake
under the current S. Once delivery has admitted the message, the text has
reached the seat's queue, which is the boundary every message has today.

**Withdrawal on the agenda path.** The Legatus check computes, per project in
S, the set of rounds waiting on the operator with the predicate the roll-up
counts: `operatorDecisions` (`src/lib/prototypeReview/read.ts:117-141`), which
leaves out a task round its dismissal marks hidden (`:62`, `:130`) or whose
summary carries a withdrawal (`prototypeWaitsOnOperator`,
`src/lib/prototypeReview/model.ts:106-114`) and a seat round with a dismissal
record (`read.ts:132-133`), filtered by `!round.decision`. An agenda entry whose
round is not in that set is never rendered; it is retired in the companion of
the next landing. A form withdrawn before its first Legatus wake therefore
produces neither an agenda line nor a roll-up count, and a later round on the
same task is a new id and a new episode, announced as usual.

**Roll-up per project in S**, each with its adapter:

| Fact | Adapter |
|---|---|
| forms waiting on the operator: count and oldest age band | the waiting set above. `operatorDecisions` also returns saved answers whose delivery needs attention (`read.ts:118-120`, `:127-130`, `:135-136`); those have a decision and so leave the count |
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
| Scope | one project (§4.1) | S, applied to roll-up, agenda and installation facts; a narrowed S deletes the departed projects' rows first |
| Entities | §4.3 | the roll-up above |
| Per-form notification | — | PR #4535's agenda, filtered by S and by the waiting set; the feed lists no per-form entity, so a form is announced once |
| Left out | — | single task edits, routine lane progress, pull requests and issues: the project seats own them |
| Urgent | operator, linked or unknown author | failed or rolled-back deployment; seat credential incident |
| Wake interval | project setting, default 1 h | Legatus setting, default 30 min |
| Cursor | baseline under the project key | baseline under the Legatus project key, independent of every project's baseline |
| A message from the other | the urgent Legatus message wake is exempt from the feed (§5.3) | — |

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
§7.5), then 6. Slices 1–5 start after PR #4535 merges or rebase onto it before
review (§7.6). Each slice runs only the test files it touches, by path, with
isolated `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR`, and the Viewer
control URL on a closed port (AGENTS.md).

**Slice 1: facts, provenance and a shadow diff.** A pure module
`src/lib/monitor/seatFeed.ts` (facts, hashes, units, order, `feedText`,
render, plan), the `seat-feed` collection, per-field provenance with
`valueHash` at every task writer of §4.4 (`patchTask`, `createTask`,
`mergeRow`, `dismissUnstartedLaunch` and its route), and `fieldEdits` for the
top-level settings fields in `applySeatTickSettingsChange` (§4.4). The
controller computes units at each check from the gathered input in a timed
phase `seat-tick.feed`. The shadow lives in its own namespace `s/…` with its
own seal; at each landed wake it advances only the shadow baseline, as if the
wake had carried the whole section. Delivery never reads it. Wakes do not
change.
Acceptance: identical inputs give byte-identical output; an edit and its revert
give «edited and restored»; a new process over the same state gives the same
pending set; a rotation keeps the baseline; a revoked wake advances nothing;
provenance: an operator clearing an agent's hold records `operator` for the
hold, an operator priority edit records `operator`, an edit by another seat
records that conversation, an internal caller records `system`; the seat edits
a priority and a linked-board merge then writes another value: the shadow lists
it as «another machine», urgent, and never as self; a value written by a path
that records nothing leaves a mismatched entry and reads «author unknown»; the
operator dismissing a launch that did not start records `operator` for the
status; settings: the operator changes the wake interval, then the seat changes
only its monitor note, and the shadow lists the interval change attributed to
the operator, urgent, and counts only the note as self; journal records carry
no titles. Live shadow numbers for 48 h, read read-only, per project: the
admitted entity count per kind against its cap (§4.9), pending units and bytes
per wake (p50, p90), the self share, the «author unknown» share, the `changes`
wakes the §5.2 rules would have added by cause (urgent, routine, ride, backlog)
after the cap, and the `seat-tick.feed` phase time with p90 at or under 50 ms.

**Slice 2: deliver.** The store change (§4.6: the companion `prepare` receives
the operation's result and a transactional reader; `settle` receives the
settlement outcome; `retire` carries the companion). The plan bound to
`textHash` as the companion of the preparation and of the refresh's
`writeState`; the credit as the companion of `settle`; the endings table;
orphan reconciliation; `done` identities and captured-transition retention;
alias fold on read; per-kind coverage. The real baseline seals when delivery is
enabled for a project. That seal is the feed's coverage boundary: the first
section reads «Changes since <instant>, when this feed started», and changes
made during the shadow period are outside it, because the seat was then still
under the board pass contract. The section (§5.1) on every wake path (§5.3),
with the sources slice 1 already reads (tasks, lanes and their attempts, the
top-level settings fields); per-field credit, self units by proof, pages with the reserve by
unit, exact identifiers, `feedText`, the heading among the agenda-parse
terminators.
Acceptance (controller tests over the real source paths):
- an operator edit to a task appears once; a change the seat made through
  `update_task` is counted and never listed;
- a line cut by the bound credits only its printed segments, and a lane line
  that shows its block reason but not its new head leaves the head pending; a
  truncated self-count line credits exactly the proven self units;
- fences: with a wrong key, a wrong token, a superseded wake and a second
  settlement of a landed wake, every `seat-feed` row is byte-identical before
  and after;
- endings, each through its real controller path: a landing credits; each
  proved-not-delivered ending of §4.6 deletes only its plan row; a
  `terminal-unverified` clear in the same epoch after the value went A → B
  (shown) → A yields exactly one qualified line «again (a wake may have shown
  …)», while the same sequence ended by proven non-actuation yields none; an
  `unresolved-age` retirement behaves as `terminal-unverified`; a
  `seat-superseded` retirement leaves every baseline unchanged;
- refresh: prepare a wake showing A, release it through the refused-absent
  path, change the source to B, and let the same-key refresh rewrite and
  dispatch it: the dispatched text shows B, the plan's `textHash` matches that
  text, and the landing credits B and not A; a wake prepared before dispatch
  that survives a restart is refreshed the same way and credits only what its
  final text printed; a self unit whose value another writer replaced between
  preparation and landing earns no credit;
- a fault injected into the companion write leaves both the landing and the
  feed rows unwritten and the next check settles both;
- rollback: prepare a wake showing a lane state B over baseline A, admit it,
  settle it with the previous release's code (no companion), move the state
  back to A, then run the new release: exactly one pending unit renders the
  return to A, and with the state still at B the unit renders B again; a text
  refreshed by the previous release leaves a `textHash` mismatch, treated the
  same way;
- `done` identities: credit an attempt X, then fold in an alias key whose rows
  hold an older pending capture of X, and restart before and after the capture
  transaction: X never reappears, and an uncredited neighbouring attempt Y held
  only by the alias key renders once;
- retention: with 1,001 captured attempts pending, the oldest is dropped, its
  identity joins `done` as `dropped`, a re-read of its lane does not capture it
  again, and the coverage line names it until a landed wake shows that line;
- page arithmetic: 16 pending attempts of one lane, one unit each, with
  continuous newer arrivals on distinct entities, urgent and routine, at every
  check: each landed page credits the 5 oldest units and the 16th oldest is
  credited by the fourth landed page; and 16 entities with maximal lines and
  Cyrillic titles: the bytes the section adds to the wake, counting every
  terminator and the separating blank line, stay within 2,400 on every page;
- identifiers: the task id, lane id with stage id, and form ids rendered in a
  delivered line, copied verbatim, resolve the record through `get_task`,
  `get_pipeline` and `read_prototype_review` with no list or search before;
- privacy: titles, labels and check names holding a plain `@handle`, an email,
  a token-shaped string and a path, with private text in the task's details:
  the delivered section shows `@…`, `[redacted-email]` and the redacted token
  and path, and the details text nowhere; none of the synthetic strings appears
  in the raw plan row JSON or the run journal;
- a task displaced by its kind's cap and readmitted renders «now covered;
  earlier changes not tracked» with its current values;
- succession: two alias keys each holding baseline, pending and captured rows
  fold into one consistent set; a restart between two checks and a rotation at
  the same time change nothing in the result;
- a deployment-priority wake prints captured transitions only, keeps its speed,
  and leaves an operator task edit unobserved; the next ordinary wake lists it;
- on a base containing PR #4535: an urgent Legatus message to the project seat
  while feed units are pending goes out with its own text, the Legatus origin
  and the `queue` policy, writes no plan and changes no feed row; the next
  check without an urgent entry raises the wake that carries the pending lines,
  and the routine deadline still counts from the last wake that carried the
  section;
- a task edit made during shadow is never reported as delivered, and one made
  after activation is delivered, also across a rollback to shadow-only and
  back; a proposal wake and a catch-up wake carry and credit the section; the
  wake stays inside its payload bound.

**Slice 3: the missing sources.** The repository walk in the sweep (§4.3); the
deployment reads: the journal event tail with its reconciliation pass, and the
checkout map; archive reads by id for lanes that left the hot store; capacity
bands per engine; the full settings map with per-field authors; forms from the
raw rounds and dismissal records, with staleness from the agenda; lane merge
facts.
Acceptance per source:
- every source: a fixture change appears once; a tick check starts no `gh`
  process and makes no provider request (the walk runs in the sweep);
- walk:
  (a) a fixture repository with 3,129 pull requests (67 open) and the forge
  cache filled as today, plus one issue comment and one operator hold clear: the
  next wake lists both, no cached pull request becomes an entity, and the shadow
  reports the admitted count per kind;
  (b) a burst of 1,001 updated rows: the walk catches up over three sweeps with
  no gap line, and a comment made after the burst is delivered;
  (c) a refused stored `next` link with more than 500 rows sharing one second:
  exactly that second is named as a gap and later rows are delivered;
  (d) a failed identity read with two successful empty listing answers, a 404
  identity, and a short page whose `next` link names another id: none advances
  the cursor or yields a unit; a walk whose second page fails keeps
  `provenThrough`, resumes after the first page and names the lag; a verified
  repository with no issue records `provenThrough`;
  (e) an issue closed and reopened between two sweeps renders «updated …, still
  open»; a commented issue renders «updated»; a label change on an issue far
  beyond the 40 newest is delivered; an external pull request opened and closed
  between two sweeps renders «opened and closed between two sweeps»; a lane's
  pull request reports «updated» and never its state;
- deployments, journal: A starts, 20 newer deployments start and stay running,
  then A settles: A is captured at the next check; 25 settlements between two
  checks are captured over two checks with no gap line; events compacted past
  the cursor during an outage: the reconciliation pass captures every deployment
  whose last write followed the cursor, each once; on journals of 1,000, 10,000
  and 100,000 deployment entities, the test records each read's query plan (the
  tail a rowid range, the pass the primary key with no temporary sort) and
  repeated latency with the cursor near the head and with an empty result,
  against §1.4;
- deployments, checkout: after a row settled at 10:05 is credited, the clock
  steps back to 10:02 and a deployment starts and settles between two checks
  without ever being seen running; another settles with `updatedAt` exactly
  10:05 and a lower id: both are delivered once, also across a restart; an
  unreadable ledger keeps the map and names the gap;
- deployments, both: a failure and a success inside one outage both reach the
  Viewer project's seat with their own settlement times, and an unrelated
  project receives neither; two deployments of one revision render two ids,
  each resolving through `deployment_status`;
- archived lanes: with the Viewer stopped for four days, a lane the feed holds
  a baseline for runs two failed attempts and a passing one, closes and is
  archived; after restart the three attempts are delivered from the archive by
  id. A lane that starts and is archived inside the same outage is not claimed:
  the wake names the outage window;
- forms: a seat round answered and delivered normally, and a successful
  Telegram receipt on it, both appear while the agenda returns no row for the
  round; a withdrawal appears with its author; a still-open form turning stale
  with no new lane attempt is listed and is urgent; a failed, a
  configuration-refused and a successful receipt each change the receipt fact
  once, and only the failed one also raises the existing signal; a failed
  dismissal read withholds form facts and names the gap;
- checks: on a queued lane with an unchanged head, a required red check during
  an outstanding branch update appears with its name (state `updating`), a
  required red check that blocks appears with its name, an optional one in
  `optionalFailedChecks`, all required checks settling green moves the merge
  state; with two required checks pending on one head, one turning green yields
  no unit; a blocked lane whose rerun turns green on the same head stays named
  as «not re-read» and is never reported green;
- privacy: two unrelated projects, a task with `runsOn`, two accounts bound to
  one project and not the other, and synthetic titles, labels and check names
  holding a handle, an email-shaped and a token-shaped string are checked across
  raw `seat-feed` rows, the frozen wake, the delivered transcript and the run
  journal: no foreign entity anywhere, no linked task anywhere, no account
  identity anywhere, free text only through `feedText`, counts only in the
  journal. A binding removed between preparation and delivery changes nothing
  in the delivered text because the text names no account.

**Slice 4: the `changes` reason** (shipped dark). The due rules of §5.2; the
hourly cap; the guard rule. The reason joins the panel's exhaustive reason map
(`src/components/orchestrator/seatTickView.ts:57-79`), whose words the panel
shows (`:140-142`) on the desktop panel (`SeatTickBody.tsx`,
`SeatTickChip.tsx`) and the phone sheet (`MobileSeatTickSheet.tsx`);
`seatTick.reason.changes` is added in `en` and `uk`.
Acceptance (with the switch on in the test): a board with no open work and one
operator edit wakes at the next check; with no other wake cause, an agent's
priority edit and a `system` status change both reach the enabled idle seat
within the wake interval plus 5 minutes; a settings change by the operator wakes
at the next check and one by another agent within the interval; on an enabled,
sealed, empty board with an idle seat and no prior landing, an issue comment and
a label change wake the seat with both lines by 4 hours 5 minutes, with no other
wake; a capacity band change alone wakes by the ride deadline; a tick that is
off wakes nothing; five due causes inside one hour produce four wakes; a seventh
non-urgent due cause in one UTC day waits for another wake or the next day while
an operator edit still wakes at the next check; a landed `changes` wake that
credited units never counts toward the guard; three landings that credited
nothing hold `changes` and name the gap. Rendered evidence: the kanban board
driver (`src/components/kanban/kanbanBoard.browser.test.tsx`) for the desktop
panel and the phone driver
(`src/components/mobile/issue1671Evidence.browser.test.tsx`) for the sheet, a
last wake whose reasons include `changes` beside two others, in en and uk,
light and dark, each driver's widths, the reason words whole and unclipped.

**Slice 5: the contract** (§5.5, shipped dark): the new clause with its stated
exclusions, the compact sentence, the supersession line for incumbents, the v55
section among the shipped texts, the mandate version, and the per-project
switch that turns on slices 4 and 5 together.
Acceptance: an incumbent seat recorded with the old mandate and a new seat both
receive exactly one governing instruction on the ordinary, compact, catch-up,
proposal, deployment-priority and refreshed paths; with the switch off, no
`changes` wake is raised and the old clause governs; with it on, the new clause
governs and a wake whose coverage line names a gap tells the seat to read that
source.

**Switch rollout** (§7.5): this project first, as a bounded trial, then the
others.

**Slice 6: Legatus scope** (§6), after PR #4535 merges.
Acceptance: a form delivered to Legatus by the agenda and still waiting stays
counted in its project's roll-up after the agenda entry clears; answering or
withdrawing it lowers the count and retires the entry; a form withdrawn before
its first Legatus wake produces no agenda line and no roll-up count, and a new
round on the same task afterwards is announced once; a saved answer whose
delivery needs attention is not counted as waiting; one agenda notification
per waiting episode, and a reopened task's form is a new episode; with a
principal that cannot read project X, neither the roll-up nor the agenda nor
the installation facts mention X, and with 30 waiting questions from X ahead of
one from visible project Y, Y's question is delivered in the first wake;
authority transition: project X observed with pending and shown facts is
revoked, the Viewer restarts, and the next wake under the narrowed scope
carries neither X's departure nor any of its data, in its text or in its plan,
and no Legatus row of X remains; a scope change between preparation and
admission, on the first send and on a retry, refuses with `feed-scope-changed`
and the next wake is prepared under the new scope; a failed deployment, and
separately a credential incident opening on a project seat, wake an eligible
idle Legatus seat at the next check, before its interval; a landing in Legatus
leaves a project seat's pending units pending, and the reverse.

### 7.2 Code reused and code replaced

Reused: the gather and projection, landing, retirement and its credit rules,
visible-line credit, the companion write, the redactor and bounded renderer,
the catch-up manifest, source-gap reporting, the checkout ledger parse, the
runtime journal's read-only connection and its event log, quota observations,
the archive's by-id read, the raw round and dismissal reads, per-field authors
already on settings and instruction lines, the alias map, the
permanent-refusal release, PR #4535's agenda. Changed at their source:
`patchTask`, `createTask`, `mergeRow`, `dismissUnstartedLaunch` with its route,
and `applySeatTickSettingsChange` gain provenance with `valueHash`; the state
store's companion `prepare` gains the operation result and a transactional
reader; `settle` gains the settlement outcome; the accounting's preparation,
`writeState` on the refresh path, `retire` and the wake-ending methods carry
the feed companion; the forge sweep gains the repository walk; the deployment
ledger module gains the event-tail read, the reconciliation pass and the
checkout map; `pendingSeatAgenda` and `decideLegatus` gain the scope, the
waiting-set filter and the `changes` reason (slice 6). Replaced: the
contract's board-pass clause and compact sentence (slice 5), under the switch.
Nothing else is removed, and the forge cache, its pull-request sweep and its
proposal page keep serving their current readers unchanged. The reminder
pages, the «Waiting on seat» roster and full instructions on every wake stay;
trimming them is deferred (§10).

### 7.3 Tests that assert today's behaviour

These read wake text, the contract, settlement outcomes, the store's companion
write, task writers, the sweep's runner calls, the ledgers or the agenda, and
will need updates in the slice that changes them:
`src/lib/monitor/seatTick.test.ts`,
`src/lib/monitor/seatTickController.test.ts` (settlement outcomes and the
refresh path),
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
`src/lib/runtime/deploymentLedger.test.ts`,
`src/lib/selfUpdate/deployments.test.ts`, the state store tests that cover
`boundedPatch`, `src/lib/forge/sweep.test.ts` (its runner fixtures answer the
calls the sweep makes, and the walk adds two per seated repository),
`src/lib/links/taskSync.test.ts` (the linked-board merge),
`src/app/api/tasks/[id]/assignment/route.test.ts` and
`src/lib/tasks/membership.test.ts` (the launch dismissal), and the task command
and settings tests beside `src/lib/tasks/commands.ts` and
`src/lib/monitor/seatTickSettings.ts`. PR #4535 extends the reason list and its
panel strings too.

### 7.4 The requirement's examples through the slices

| Example | Today | After 2 | After 3 | Switch on |
|---|---|---|---|---|
| The operator answers a form | message (push) | — | plus «answered» line, also once the agenda has dropped the round | same |
| A waiting form turns stale | seen when the form page cycles | — | line in next wake | due at next check; the seat no longer checks forms |
| A new GitHub issue | only the 40 newest, on a proposal wake | — | line in next wake | wakes within the interval; no `gh issue list` |
| A label or comment on an old issue | nothing | — | «updated» or label line in next wake | wakes by the ride deadline (4 h) on a quiet board |
| The operator clears a task's hold or edits its priority | nothing until polled | line in next wake, attributed | same | due at next check; no `list_tasks` sweep |
| Another agent or Delegatus edits a task | nothing until polled | line in next wake, attributed | same | due within the interval on a quiet board |
| A stage moves to review | nothing (routine) | lane line in next wake | same | within the interval; no `list_pipelines` by ids |
| A deploy fails and the retry succeeds within one check | the success only, if polled | — | two deploy lines with their ids and times | within the interval; no `deployment_status` sweep |
| A required check fails on a queued lane | `mergeBlocked` reason | — | lane line, also during a branch update | no `gh pr view` for lanes in live queue states; per-check progress, blocked lanes and external pull requests stay with the seat, as the contract says |
| The operator changes the cadence while the seat edits its note | nothing | — | cadence line attributed to the operator; note counted as self | due at next check |
| No account can take work | nothing | — | capacity line | wakes by the ride deadline; no `account_limits` sweep |

### 7.5 Cost: rates, caps and the switch

Measured inputs, inferred results unless stated.

- **Tokens per wake.** The section is at most 2,400 UTF-8 bytes including its
  terminators. At the measured ratio of wake characters to provider-reported
  tokens (about 2.2, 4,250 chars for 1,935 tokens median, which includes
  harness attachments) a full section of ASCII text adds about 1,090 tokens to
  a wake that carries changes: an **estimate**; a typical section is shorter,
  and full identifiers make a line longer than round 2's abbreviated ones, which
  is why the page holds 8 item lines instead of 9. The only bound the system can
  state is the byte allowance; a byte-level tokenizer emits at most one token
  per byte, which would bound the section at 2,400 tokens, and that property of
  the provider's tokenizer is an inference this design could not verify. Slice
  2 measures the provider-reported prompt delta of wakes with and without the
  section.
- **Wakes added.** Measured rates today: this project 117 landed wakes in
  22.4 h, three other seated projects 60, 14 and 7, ten seated projects none
  (§1.2). Under the switch the feed adds urgent, routine, ride and backlog wakes,
  by construction at most four per hour per project and at most six non-urgent
  ones per UTC day (§5.2); urgent wakes follow the operator's own edits and
  edits whose author is unknown. Each added wake on this project costs about 3
  model calls and 1.71 M cache-read tokens (median per wake turn, §1.1). The ten
  idle projects' context sizes are unmeasured; slice 1 measures their would-be
  wake counts after the cap.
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
- **CPU per check.** The feed hashes the facts of the covered entities (tasks
  not done 323 at most, lanes 75 for this project, §4.9) from objects the check
  holds, reads the project's rows (cached by collection revision), and for
  Viewer projects reads the journal event tail (0.07 to 0.15 ms measured,
  whatever the deployment history, §1.4) and compares the checkout file the
  check already parses with its map. After compaction overtakes the journal
  cursor, the reconciliation pass adds about 15 ms per check (**inferred** from
  the measured 3.1 ms per 2,000-row page) until it has visited every deployment
  entity: 10 checks at 100,000 entities, one page on any installation measured
  so far. It reads at most 50 archived lanes by id after a lane leaves the hot
  store, and writes markers and captured rows for new changes and the credited
  rows at landing: inferred well under 50 ms per check, against 48 s p50 per
  check for this project; slice 1 measures it.
- **Network.** The walk adds, per seated repository per sweep (3 minutes for a
  live repository, `src/lib/forge/sweep.ts:24`), one identity read and one
  listing page in the measured steady state (284 updated rows in 7 days on this
  repository, §1.4), at most five pages during catch-up. With 8 cached
  repositories that is at most 320 requests an hour in steady state, beside the
  existing pull-request and proposal reads; GitHub's REST budget for an
  authenticated user is 5,000 an hour (**inferred** from GitHub's published
  limits, not measured here).

### 7.6 Overlaps

PR #4535 changes `seatTick.ts`, `seatTickSources.ts`, `seatTickController.ts`,
`report.ts`, `types.ts`, `seatTickAccounting.ts`, `seatTickView.ts`,
`src/lib/tasks/commands.ts`, `src/lib/state/sqliteStateStore.ts` and the
reason-kind list. Slices 1–5 start after it merges, or rebase onto it before
review; §5.3 defines how the feed treats the urgent Legatus message it adds.
PR #4306 (`seatTickSettings.ts`) touches a file slice 1 changes; its change
does not touch `applySeatTickSettingsChange`'s row assembly, and slice 1
rebases onto it. Rechecked on 2026-11-30 at 10:29 UTC against every file the
revised slices change (68 open pull requests; the one list longer than 100
files read in full by paging):

- PR #4579 (`src/lib/tasks/commands.ts`, `src/lib/tasks/hold.ts`,
  `src/lib/prototypeReview/seatRounds.ts`) resolves short form ids and keeps a
  seat round an operator hold still references from eviction; a `null` hold
  still returns nothing, so the provenance gap of §4.4 stands, and the form
  adapter reads rounds by full id and is unaffected. Slice 1 rebases onto it.
- PR #4319 (`sweep.ts`, `cache.ts`, `workLinks.ts`, `commands.ts`) adds
  additions and deletions to stored pull requests; the walk is a separate read
  and is unaffected.
- PR #4197 (`autoMerge.ts`, `sqliteStateStore.ts`) resets
  `optionalFailedChecks` on one more path; the lane fact reads the field as it
  stands.
- PR #4143 (`needsYouProjection.ts`, `src/lib/lifecycle/vocabulary.ts`,
  `src/lib/attention/dismissals.ts`) adds a `refusal` reason kind; the
  prototype dismissal index and the stale predicate the feed reads are
  unchanged.
- PRs #4456, #4390, #4306, #4050 and #3668 touch `sqliteStateStore.ts`; slice 2
  rebases its companion change onto whichever have merged.
- No open pull request touches `src/lib/links/taskApply.ts`, the assignment
  route, `src/lib/runtime/deploymentLedger.ts`,
  `src/lib/selfUpdate/deployments.ts` or `src/lib/monitor/redact.ts`.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Noise from fields that change often | Facts keep decision-relevant fields only; the runner's waiting list is excluded; slice 1 measures lines per wake in shadow before any wake changes |
| The seat sees its own writes echoed | Per-field provenance bound to the written value at every task writer and the settings writer; self units credited by proof and counted |
| Unattributed writers mark everything urgent | A missed writer reads «author unknown»; measured in shadow; above one a day per project the bypassing writer is a defect to fix |
| A transition superseded or evicted between checks | Deployments read by event sequence and revision number, never by time; archived lanes read by id; every transition captured into the feed's own rows until shown, with a reported retention bound (§4.2, §4.9) |
| A transition delivered twice | Capture and source position commit together; credited identities stay in `done` on the entity; installation positions never rewind; folds union `done` (§4.2, §4.8) |
| A snapshot read as a full history | Forge lines say what the walk proves, and the coverage line says the rows are snapshots (§4.2) |
| A stale, renamed or partial forge read taken as «no change» | Repository identity by numeric id, end of listing from the absence of a `next` link, keyset resume; search answers and unverified pages prove nothing (§4.3) |
| GitHub changes the listing's order or continuation | The walk checks every page's `next` id and drops rows at or below its key; a change shows as a gap or as repeated rows, which the baseline compares away, and slice 3's fixtures pin the measured shape |
| A crash between landing and baseline | One transaction (§4.6) |
| A stale or mismatched settlement writes feed rows | The companion receives `settle`'s result and writes nothing unless it is true; comparisons read inside the transaction (§4.6) |
| The plan does not describe the text that went out | The plan carries the text's hash and is rewritten with every rewrite of the text; a mismatch credits nothing (§4.6) |
| An ending without proof erases what may have been shown | Endings classified by outcome; uncertain ones leave «may have shown» marks (§4.6) |
| Backlog starves old changes | Five reserved oldest units per page within a byte budget that counts terminators (§4.9) |
| Added wakes cost more than the sweeps saved | One switch ties added wakes to the contract that drops the sweeps; a capped rate; a measured trial with a stop rule (§7.5) |
| A withdrawn binding disclosed by a frozen wake | Project lines carry no account identity; Legatus checks its scope hash at transport admission and deletes a departed project's rows before any comparison (§4.1, §6) |
| Free text carries an identity | `feedText` on the four free-text inputs; plans hold hashes only; the promise is stated at what the policy can enforce (§4.10) |
| A project changes key with rows on both keys | Alias fold on read, canonical writes, `done` union (§4.8) |
| Two instructions for one seat | Supersession line and exact-match replacement (§5.5) |
| Concurrent work in the same files (PR #4535 and others) | Sequencing in §7.6 |
| Rollback | A separate collection that older releases never open; orphaned and mismatched plans are uncertain endings |
| Hot path cost | No network or subprocess in a check; row reads cached by revision; the journal read scales with events since the last check, the pass is paged; writes scale with changes |

## 9. Alternatives considered

| Option | What it is | Deletion check: what would be lost without it | Verdict |
|---|---|---|---|
| A. Emit an event at every writer | Instrument each task, lane, form and settings writer to append a feed event with its author | Precise intermediate history; but the task store alone has dozens of write paths, one missed writer loses changes silently, and the house style rejects it (`src/lib/lifecycle/projector.ts:10-18`). The provenance this design needs is one entry per field at the four task writers and the one settings writer, and a missed writer shows up as «author unknown» rather than silence | Rejected |
| B. Widen the lifecycle journal | Project task, form, issue and deployment changes into new event types | The journal is global and holds 2,000 events (91 h measured); its deployment events carry the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`) while the tick filters by project; diffing tasks still needs a stored previous state | Rejected |
| C. SQLite triggers on `state_rows` | Capture changes in SQL at write time, as PR #4535 does for waiting forms | Intermediate transitions; but forge rows, deployment ledgers and quota observations are outside `state_rows`, facts would be duplicated in SQL, and every pipeline write (about 1,045 revisions an hour sampled) would pay for it | Rejected for the general feed; Legatus keeps PR #4535's agenda |
| D. Cursor over `state_changes` | Read changed keys since a collection revision | Fewer facts to hash per check; but retention is 1,024 revisions (about 1 h for pipelines, 3.8 h for tasks sampled), carries no author or previous value, and a sleeping seat falls behind it | Deferred as an optimisation |
| E. A `what_changed` tool the seat calls | Pull a diff on demand | Nothing: forgetting to call tools is the defect the operator named | Rejected |
| F. The lifecycle relay digest | `lifecycle_events` digest mode with a subscriber cursor | Pull-based, lifecycle events only, rate-limited to one routine digest per five minutes (`src/lib/lifecycle/digest.ts:23-24`) | Rejected |
| G. Better prompts only | Tell the seat to poll more carefully | The contract already tells it to; the measurements show the cost | Rejected |
| H. Pure net diff of current rows (round 0 of this design) | One baseline per entity, latest deployment only, credit by entity | Loses superseded outcomes (§1.2), credits fields never shown, and splits landing and baseline into two writes | Replaced by I |
| I. Projection with captured transitions, snapshots and facts on the tick (chosen) | §4 | Deleting capture loses outcomes a source evicts; deleting `done` identities lets a fold or a replay deliver a credited transition again; deleting per-field credit acknowledges unseen fields; deleting the conditional companion lets a stale settlement write; deleting the text hash credits lines a retry never sent; deleting the ending classes erases what an unverified wake may have shown; deleting the `changes` reason leaves changes on a quiet board waiting forever; deleting provenance makes every edit urgent or every operator edit silent; deleting the walk leaves issues beyond the 40 newest invisible | Chosen |
| J. GitHub issue and pull request events (`/repos/{owner}/{repo}/issues/events`, timelines) | Occurrence-level history for every close, reopen and label | The intermediate «closed then reopened» that a snapshot reports as «updated»; but one more paginated network read per seated repository per sweep, and the requirement asks for what is new on an issue, which the snapshot delivers | Deferred (§10) |
| K. Per-account capacity lines with a binding version checked at admission | Account-level bands for every bound account | Which account is exhausted; but a frozen line can outlive the binding that admitted it, so every send path would need a revalidation, and `account_limits` already answers by id at read time | Replaced by engine bands (§4.1) |
| L. Copy rows to the new key on succession | Re-key the feed in batches, as tick settings are copied | Nothing the fold lacks; batches need a conflict rule when both keys hold rows and a resume rule after a restart | Replaced by fold on read (§4.8) |
| M. Feed from the forge cache's pull-request rows (round 2) | Every cached row of the repository, `updatedAt` kept, a per-read proof | Nothing the walk lacks: it admitted every historical pull request (3,129 here) into one coverage cap ahead of issues and tasks, its full read marks itself complete without a positive end (`src/lib/forge/sweep.ts:244-250`), and issues needed a second read anyway | Replaced by the walk |
| N. GitHub search for issues and pull requests (`updated:>=`) | A search per sweep, newest first or oldest first | Nothing the walk lacks: a search caps at 1,000 results, answers an empty list for a stale name (`sweep.ts:235-238`), and proves no repository identity | Rejected |
| O. Index `entities(checkpoint_seq) WHERE kind = 'deployment'` in the runtime journal | Make the round-2 keyset read indexed | An indexed read of the latest state per deployment; but a runtime-host schema change, which this repository treats as high risk with three review rounds (AGENTS.md), for a read the event tail already serves in 0.07 to 0.15 ms whatever the history (§1.4) | Rejected |
| P. Register the feed as a journal consumer (`consumer_cursors`) | Hold compaction until the feed has read every event | A lossless event tail; but a sleeping seat would hold compaction of every event kind (`src/runtime-host/journal.ts:2570-2576`), and it is a runtime-host change; the reconciliation pass covers the same window from the entities | Rejected |
| Q. Lines with identifiers and enums only | No free text at all, which enforces any identity promise structurally | Nothing in privacy; but the seat would have to read every task and issue to learn what a line is about, which is the polling the requirement removes | Rejected; titles pass `feedText` |
| R. Carry the feed on the urgent Legatus message wake | Render the section inside that message | Nothing: the message arrives under the Legatus agent origin with the `queue` policy, so feed lines there would be attributed to Legatus, and the next check carries them anyway | Rejected; exempt (§5.3) |

Within I, these were cut by their own deletion checks: a new paging tool
(existing reads by id cover detail; overflow arrives at the next check), a seat
write ledger (per-field provenance covers it), agenda deduplication (it credited
fields a bullet never showed; a fact may now appear in an agenda bullet and a
feed line in the same wake), trimming the standing rosters (not required by
the requirement; see §10), the Legatus machine load band and lanes-waiting
count (no adapter the roll-up needs), and round 2's watched list of nonterminal
deployment ids (the event tail and the checkout map see every state change
without it).

## 10. Deferred — not currently justified

- **Turning the standing rosters into deltas.** 53.6 % of wake characters repeat
  the previous wake, mostly the «Waiting on seat» roster, the task page and the
  instructions. The task and form pages answer the operator's brief of
  2026-11-12 (`docs/design/seat-tick-waiting-overdue-forms.md`), and the
  instructions are delivered in full on every wake by design
  (`src/lib/monitor/report.ts:314`). The requirement here asks for changes to
  arrive and says nothing about removing standing reminders.
- **Check states the runner does not persist.** A single required check's
  result while another is pending, checks of blocked lanes and checks of pull
  requests outside the merge queue. No reader keeps them; one would add a
  per-pull-request network call to the sweep. The contract names them (§5.5).
- **Edits to tasks that are done and stay done.** A done task leaves coverage
  once its «done» is credited (§4.9); an edit that reopens it returns. The
  contract names the gap (§5.5).
- **Occurrence-level forge history** (option J): GitHub issue events and
  timelines, issue comment bodies and authors, intermediate pull request heads.
  The walk carries the current state, `createdAt` and `updatedAt`.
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

## 11. Decisions taken here, open to the operator

None blocks the design. Four defaults follow the requirement and stay easy to
change:

1. Operator-attributed and unattributed board edits wake the seat at the next
   check (up to five minutes). The alternative is to batch them into the next
   wake (up to an hour by default). Recommended: next check, because the
   operator asked for changes to reach the seat proactively.
2. Routine changes alone wake a seat once per wake interval; ride changes
   (labels, «updated», capacity, titles) wake it once their oldest has waited 4
   hours; at most six such non-urgent wakes a day per project. The alternatives
   are never to wake for routine changes, which hides a new issue on a quiet
   board indefinitely, or a different deadline and ceiling. Recommended as
   stated.
3. A backlog drains one page per check, under a cap of four `changes` wakes an
   hour for all causes. The alternative is one page per interval, which is
   cheaper and slower. Recommended as stated, because a backlog follows an
   outage or an activation and ends after a few pages.
4. The switch goes on for this project first, as a 72-hour trial against its
   own 7-day baseline, then for the others. Recommended, because this project
   has the measured sweep cost the switch is meant to remove.

## 12. Review round 1: findings and resolutions

Historical: §12 and §13 record each round's resolutions as written then. Round 3
replaced several of them (the settlement-ordered deployment cursors and the
watched ids, the forge cache as the pull-request source, the single coverage
cap, deleting a credited capture); §14 names each replacement.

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

## 14. Review round 3: findings and resolutions

| Finding | Resolution | Where | Evidence |
|---|---|---|---|
| P1 WRONG-PREMISE: the coverage estimate counted open pull requests while the adapter admitted every cached one, ahead of issues and tasks under one 3,000-entity cap | The forge cache is no longer a feed source: forge units come from the repository walk, which starts at the seal and sees only rows that change, and coverage has a cap per kind, so no kind can crowd out another; slice 1's shadow reports the admitted count per kind before enablement; slice 3 replays 3,129 cached pull requests beside one issue comment and one operator hold clear | §4.2, §4.3, §4.9, §9 M, slices 1 and 3 | 3,129 cached rows (§1.2); 284 rows updated in 7 days, 496 open issues, 68 open pull requests, 323 tasks not done at most (§1.4) |
| P1: an over-cap issue read could disable issue delivery permanently | Ascending keyset walk with GitHub's own `next` continuation, five pages per sweep, resume from the stored link or the key; the only declared loss is one exact second holding more rows than a sweep's budget; a 1,001-row burst takes three sweeps and a later comment is delivered | §4.3 (walk 2–4), slice 3 (b), (c) | listing shape and keyset cursor decoded (§1.4) |
| P1: the checkout cursor used the wall clock and could skip a row | The checkout ledger is compared whole, every check, with an installation map from deployment id to `revisionNumber`; no time order is used; both counterexamples are slice 3 tests | §4.2, §4.6 (`i/deploy/checkout`), slice 3 | `selfUpdate/deployments.ts:24-40` (append or replace by id, wall-clock stamp, `revisionNumber + 1`); `deploymentLedger.ts:128` (file already parsed) |
| P1: deleting a credited capture removed the deduplication record while the source could replay it | Credited and dropped identities stay in the entity's `done` list; capture and source position commit together; source positions are installation rows that no fold touches; folds union `done` | §4.2 «Done identities», §4.6, §4.7, §4.8, slice 2 | the alias fold of §4.8 (round 2) was the replay path |
| P1: the stored plan could diverge from the retried text | The plan carries the hash of the exact text and is rewritten as the companion of every write of that text, including the same-key refresh; landing credits only on a matching hash; the self proof is bound to the written value | §4.4, §4.6, §5.3 (refresh row), slice 2 | `seatTickController.ts:1266-1282`, `:2466-2481`, `:1310`; `seatTickAccounting.ts:420-425` |
| P1: an unverified clear erased the only record that a value may have been shown | Every ending is classified by the settlement's own outcome; `terminal-unverified`, same-epoch `unresolved-age` retirement, a text-hash mismatch and an orphan all leave «may have shown» marks; `settle` gains the outcome and `retire` the companion | §4.6 «Every ending of a wake», slice 2 | `seatTickController.ts:1206-1254`, `:1338-1344`, `:1458-1462`, `:901-912`; `seatTickAccounting.ts:49`, `:738-824` |
| P1: the oldest-first guarantee failed when old units shared an entity | The reserve is by unit: each reserved line starts with the oldest unit not yet printed, so two reserved lines may serve one entity; the budget counts every terminator and the separating blank line (8 lines of 230 bytes, fixed lines 560) | §4.9, §5.1, slice 2 | `pipelines/types.ts:920-923` (attempts per lane); the example measures 1,041 bytes |
| P1: third-party task edits had no due rule | Routine is now every unit that is neither urgent nor ride, named explicitly for agents, earlier seats, the deputy and `system`; the routine deadline counts from the last landed wake that carried the section | §5.2, slice 4 | `seatTick.ts:123`, `:307-325` |
| P1: feed text could carry account identities | The promise is restated at what can be enforced: no structured account fact; four free-text inputs through `feedText`, which adds a handle mask to the redactor; plans hold line hashes, never text; slices 2 and 3 test handles, emails, tokens, paths and private details text across delivered text, plan JSON and the journal | §4.10, §9 Q, slices 2 and 3 | `redact.ts:38-54` and `hardenedRedact` (`src/lib/view/compactText.ts:47-66`): secrets, tokens, emails and paths, no handle rule |
| P1: Legatus could render a revoked project's departure under a valid narrowed hash | Authority transitions fail closed: rows of every project that left S are deleted in one transaction before any comparison; authority departures yield no unit; slice 6 tests revocation with pending and shown facts across a restart | §4.5, §6, slice 6 | PR #4535 at `283350e0` as reviewed |
| P2: forge completeness inferred from row count | Proof is a verified numeric repository id plus a page with no `next` link, or a keyset continuation; search answers, unverified names and foreign `next` ids prove nothing; a verified empty repository records its proof | §4.3 (walk 1–3), §9 N, slice 3 (d) | `sweep.ts:231-250`; measured `next` link by numeric id (§1.4) |
| P2: task provenance covered one writer | `valueHash` on every entry; the linked-board merge and the launch dismissal record entries; any missed writer reads «author unknown»; self requires the value to match | §2 row 10, §4.4, slice 1 | `taskApply.ts:35-48`, `:57-108`; `assignment/route.ts:205-221`; `commands.ts:1055-1074` |
| P2: the form adapter's cited interface did not expose round records | Raw rounds from task rows, `loadSeatRounds` and `readExistingPrototypeDismissals`, each failing loudly; staleness alone from the agenda; forms move to slice 3 and §7.4 claims answers only from there | §4.3 Forms, §7.4, slice 3 | `filesResponse.worker.ts:192-204`; `needsYouProjection.ts:145-162`; `seatRounds.ts:194-199`; `dismissals.ts:248-250`; `read.ts:174-176` |
| P2: live merge-queue check coverage overstated | Covered and not covered stated exactly; a single required check's result while another is pending is excluded and named in the contract; slice 3 asserts no unit for it | §4.3 Checks, §5.5, §10, slice 3 | `autoMerge.ts:542-548`, `:551-572` |
| P2: the runtime ledger read scaled with deployment history | Event tail by rowid from an installation cursor, plus a bounded reconciliation pass by primary key after compaction; both plans and latencies measured on 1,000 to 100,000 deployments; slice 3 repeats the comparison | §1.4, §4.2, §4.3, §7.5, §9 O and P | `journal.ts:541`, `:576-583`, `:2569-2598`, `:3688-3691`; measured 0.07–0.15 ms against 111–210 ms |
| P2: the Legatus dependency adds an unlisted wake renderer | The urgent Legatus message is exempt: no section, no plan, no credit, no reset of the routine deadline; origin and queue policy kept; slice 2 tests it on a base containing PR #4535 | §5.3, §6, §9 R, slice 2 | PR #4535 at `283350e0`: `seatTick.ts:1141-1146`, `seatTickController.ts:1720-1736` |
| P2: the Legatus agenda did not implement withdrawal | Agenda entries pass through the roll-up's waiting set, which excludes withdrawn rounds; a non-waiting entry is never rendered and is retired at the next landing | §6, slice 6 | `seatAgendaSchema.ts:5-17`, `:35-54` at `283350e0`; `read.ts:62`, `:117-141`; `model.ts:106-114` |
| P2: sample identifiers could not be passed to the named tools | Every line carries the exact identifier; §5.4 maps each kind to its read and argument; lengths measured; slices 2 and 3 copy rendered identifiers into the reads, including two deployments of one revision | §4.9, §5.1, §5.4, slices 2 and 3 | `bindings.ts:7077-7083`, `:7271-7286`; `store.ts:706-710`; identifier lengths (§1.4) |
