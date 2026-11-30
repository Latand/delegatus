# Seat change feed: every change in a seat's scope rides the tick

Status: final design, revised after the terminal re-check that followed review
round 3. No product code changes with it. §12, §13 and §14 map each finding of
rounds 1, 2 and 3 and of the terminal re-check to its resolution; §15 states
the conclusions and the slice plan for the operator.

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
remembered on its entity by a capture watermark, so no replay delivers it
twice. A **standing fact** (a task's priority, a lane's state, the engine's
capacity) is compared with the value last shown; intermediate values coalesce,
with an "edited and restored" marker where per-field provenance proves an edit,
and the task store itself marks any write that changed a field without
recording who did it. A **forge snapshot** (a pull request or an issue) comes
from the feed's own walk of the repository's issue listing, addressed only by
the repository's numeric id, re-reading an overlap window and deduplicated per
row and version, never by cursor position; the latest snapshot it read is kept
beside the value last shown, so a landing can never leave the seat on a value
the repository has since left. Pending units are ordered by one durable
sequence the feed allocates, never by a clock. Each change is credited per
field, only for fields a delivered line printed, inside the landing's own
transaction, only when that landing matched its key and token and its plan was
written for the exact text that went out; an ending that cannot prove
non-delivery marks what may have been shown. Pending changes drain oldest
first, at least five units per landed page, within a byte budget that counts
every line terminator and the real length of every identifier. Lines carry the
exact identifiers the read tools take and no structured account fact; the few
free-text fields pass one text policy. The existing reasons keep deciding when
a seat wakes; one added reason, `changes`, gives every pending unit, and every
gap opening or closing in the feed's own sources, a deadline under a shared
hourly cap. One per-project switch turns on that reason and selects, wake by
wake, the contract that drops the routine board pass, so added wakes never
coexist with the old polling instruction and turning the switch off restores
it. Legatus receives the feed only while its seat holds installation-wide
authority.

## 1. Evidence base

Code was read at `1c128094f9` (main at stage start) on 2026-11-30 between 08:45
and 09:35 UTC, again for round 2 between 09:40 and 10:30 UTC, for round 3
between 10:15 and 10:45 UTC, and for the terminal re-check between 11:10 and
12:30 UTC, when main was still `1c128094f9` and every line this revision adds
was read in this worktree; PR #4535 was read at its head `283350e0` (still
open at 11:15 UTC). Records were read
read-only: the seat's own transcripts (JSONL), `state.sqlite` opened with
`readonly: true`, the runtime journal and the checkout deployment ledger opened
read-only, the `deployment_status` tool, and, in round 3, read-only GitHub REST
reads of this repository's identity and public issue listing. Round-0 probe scripts and their
aggregate outputs are in the first lane's evidence folder (`$LLV_EVIDENCE_DIR`,
`seat-change-feed/`), round-3 ones in `seat-change-feed/round3/`, and the
terminal re-check's in the successor lane's folder under
`seat-change-feed/recheck/`; round-1 and round-2 probes ran from the stage's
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
| Open (not done) tasks per project, `tasks` rows read 2026-11-30 09:25 UTC | largest five 322, 284 (this project), 159, 107, 62; «no task carried `runsOn`» was read from a field raw rows never have, and §1.5 corrects it |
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
| Identifier lengths | task ids 36 characters (6,213 of 6,318 rows; this count also took in the collection's request and migration rows, corrected in §1.5); lane ids 8 (302 hot, 4,092 archived); decision round ids 35 (`pr_` and 32 hex digits, all 200 seat rounds); checkout deployment ids 45 (`checkout-` and 36); stage ids p50 5, max 25 (846 stages of the 302 hot lanes) |
| Runtime journal on this machine, 10:23 UTC | 20,000 events retained (sequence 20,826,579 to 20,846,578), spanning 41 minutes; entity counts: session 26,131, edge 20,885, attention 263, operation 68, deployment 0. Compaction keeps 20,000 events by default (`src/runtime-host/journal.ts:541`, `:2569-2598`) |
| Journal read shapes on synthetic journals: 47,000 other entities, 20,000 retained events of which 1 % are `deployment.state`, and 1,000 / 10,000 / 100,000 deployment entities; `bun:sqlite` on a scratch file; 40 repetitions each | **Round-2 keyset** `entities WHERE kind='deployment' AND (checkpoint_seq, id) > (?, ?) ORDER BY checkpoint_seq, id LIMIT 21`: plan `SEARCH entities USING INDEX sqlite_autoindex_entities_1 (kind=?)` then `USE TEMP B-TREE FOR ORDER BY`; cursor near head p50 0.16 / 6.5 / 111 ms; empty result p50 0.16 / 6.7 / 210 ms. **Event tail** `events WHERE seq > ? AND seq <= ? AND kind='deployment.state' ORDER BY seq LIMIT 21`: plan `SEARCH events USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)`; 2,500 events behind head (one check at the measured rate) p50 0.07 / 0.07 / 0.15 ms; empty under 0.01 ms. **Reconciliation page** `entities WHERE kind='deployment' AND id > ? ORDER BY id LIMIT 2000` at 100,000 deployments: plan `SEARCH entities USING INDEX sqlite_autoindex_entities_1 (kind=? AND id>?)`, no temporary sort; p50 3.1 ms, p90 4.4 ms |

### 1.5 Terminal re-check measurements

**Measured** 2026-11-30 between 11:20 and 11:35 UTC unless marked; scripts and
outputs in `seat-change-feed/recheck/`.

| Quantity | Value |
|---|---|
| Listing by numeric id, `GET repositories/<id>/issues?state=all&sort=updated&direction=asc&per_page=2&since=…`, read 11:24 UTC | HTTP 200; the `next` link again addresses `repositories/<id>`; every row's `repository_url` names the repository by owner and name |
| Row timestamps in that listing | `updated_at` and `created_at` carry whole seconds (`…T10:54:39Z`); the decoded continuation of the same page held 1796036079000 ms for that row, a sub-second part of 0: one sample, so the design assumes nothing finer than a second |
| Fields of a listing row that change with activity | `state`, `labels`, `title`, `comments` (a count), `pull_request.merged_at`, `updated_at`; every response carries a `Date` header in GitHub's clock, whole seconds |
| Task ids (`tasks` rows whose key starts `t:`, 11:40 UTC) | 6,225 task rows: 6,223 ids of 36 bytes and 2 of 51 bytes, none longer. The collection also holds 100 request rows (`r:`) and 7 migration rows (`m:`), whose keys reach 166 bytes and which round 3 counted as tasks. The store accepts any string as a task id (`src/lib/tasks/store.ts:243-250`), so the design bounds what it cannot rely on |
| Tasks run by another linked machine (raw `machine` field against this installation's own id, 11:40 UTC) | 2,274 of 6,225 task rows name a machine; 1,099 name another installation, 207 of them not done. Round 1's «no task carried `runsOn`» read a field raw rows never have (§4.1) |
| Stage ids | longest 25 bytes in the 302 hot lanes and 34 bytes in the 4,094 archived ones; the engine admits at most 64 (`src/lib/pipelines/engine.ts:15189`) |
| Lane keys | all 4,396 hot and archived keys are 8 bytes |
| Attempts | per stage at most 10 (hot) and 19 (archived); per lane at most 16 and 45; at most 8 stages per lane |
| Journal reads on synthetic journals (47,000 other entities, 20,000 retained events of which 1 % `deployment.state` with 1,500-byte payloads; 1,000 / 10,000 / 100,000 deployment entities; run through `scripts/gate-slot.sh` at a load average of 22, 40 repetitions for the tail and 10 for the others) | **Feed tail with payload decode**, including opening the read-only connection: p50 1.56 / 1.24 / 1.15 ms, p90 2.34 / 1.75 / 1.59 ms. **Reconciliation pass**, five 2,000-row pages decoding only rows past the cursor: p50 3.7 / 37 / 29 ms. **The check's existing `ledgerDeployments(20)` journal half** (temporary start-time table over every deployment row, `src/lib/runtime/deploymentLedger.ts:128-143`, `:151-175`): p50 9.9 / 103 / 1,000 ms, p90 16 / 148 / 1,192 ms. This machine's journal holds no deployment entity (§1.4), so the existing read costs nothing here today |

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
| 10 | Task changes by others (operator, maintainer, other agents, linked boards) | **Partly push**: unstarted, overdue and waiting tasks appear on reminder pages; an edit is announced only when it creates a reminder. A title, priority or due-date change, a cleared hold or a status the operator moved is otherwise never named. The seat polls `list_tasks` and `get_task` (450 calls measured). Maintenance runs announce counts | `src/lib/monitor/seatTickReminders.ts:166`; `src/lib/monitor/types.ts:213` | Row only: «Board tasks keep no status history» (`src/lib/bridge/taskChanges.ts:14`). Most transports write through `patchTask` (`src/lib/tasks/commands.ts:638`): the operator route passes `actor: "operator"` (`src/app/api/tasks/[id]/route.ts:66`), the MCP tool `actor: "agent"` with the caller's conversation (`src/lib/mcp/bindings.ts:2568`), internal callers nothing (for example `src/lib/forge/autoMerge.ts:2207`, `src/lib/cleaner/run.ts:56`). At least three writers bypass it: the linked-board merge assigns the status, look (priority) and text groups straight onto a clone of the local row (`src/lib/links/taskApply.ts:35-48`, `:57-108`); dismissing a launch that did not start can set status done (`src/app/api/tasks/[id]/assignment/route.ts:205-221`, `src/lib/tasks/commands.ts:1055-1074`); and the operator's rejection of invented work sets status done in its own transaction (`src/app/api/tasks/[id]/proactive/route.ts:47`, `src/lib/tasks/proactive.ts:259`, `:277-284`). Every writer reaches the rows through one task collection (`src/lib/tasks/store.ts:427-444`, `:603-616`). Status, hold, due date and note record an author; a hold cleared with `null` keeps none (`src/lib/tasks/hold.ts:36-37`), and priority keeps none (`src/lib/tasks/commands.ts:843-846`) |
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
  the raw decision rounds and dismissal records, and the feed's own rows. The
  feed's projection adds no subprocess and no network call to a check; the one
  new network read (the repository walk, §4.3) runs in the forge sweep. The
  check's existing reads stay as they are, including its `gh pr list` for the
  open pull requests of finished lanes (`src/lib/monitor/seatTickSources.ts:2271`
  through the seam at `:887`, `src/lib/monitor/githubEvidence.ts:302-314`) and
  its all-history deployment read (§1.5).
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
| Tasks | `canonicalProject(task.project) === P` and `runsHere(task)` on the raw row (`src/lib/links/linked.ts:69-71`, which reads the row's own `machine` field) | a raw task row that runs on another linked machine. The `runsOn` field (`src/lib/monitor/types.ts:661-663`) exists only on the tick's projected task (`src/lib/monitor/seatTickSources.ts:3537-3538`), so the feed never tests it |
| Lanes | the lane's project folds to P | — |
| Decision rounds | a round of an admitted task, or a seat round of P (`seat-decisions`, `src/lib/prototypeReview/seatRounds.ts:19-20`) | a round another installation owns (`prototypeReviewReplica`); a round of a task another machine runs, by the same `runsHere` test |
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
detail in the frozen text. Legatus receives the feed only under
installation-wide authority, which transport admission checks again (§6).

**A task that moves to another machine.** Which machine runs a task is a
routing rule, not a read boundary: the tick's own comment says «the guard is
the guarantee; this only saves wakes» (`src/lib/monitor/seatTickSources.ts:3537`),
the guard is `runsElsewhere`, which refuses a launch or a lane for such a task
(`src/lib/links/linked.ts:84-94`), and `get_task` reads the task on this board
without that test (`src/lib/mcp/bindings.ts:7077-7089`). The feed therefore
applies `runsHere` when it builds facts and adds no fence at transport. A task
transferred after a wake was prepared goes out in that wake as it stood at
preparation, which is true of that moment and readable by the seat; any action
the seat then takes on it meets the guard. The next check finds the task no
longer admitted and renders one `absent` unit, «now runs on another machine»
(§4.5), whose credit deletes the task's feed rows; a pending unit of that task
not yet shown is dropped with them. A task transferred back is a `present`
unit with its current values.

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
| Repository issue listing | Current state per issue and pull request | update time in whole seconds, then row id (§1.4, §1.5); the walk uses GitHub's continuation only to fetch the next page | nothing | a frontier in GitHub's own clock, an overlap re-read behind it, and deduplication per row and version (§4.3) |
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

**Capture records.** A capture and the source position that produced it commit
in one transaction: the journal cursor and the checkout map are installation
rows (`i/`, §4.6) that belong to no project, and the capture fans out to every
sealed project the source admits in that same transaction. The same
transaction advances the **capture record** on the entity's baseline row, which
says what has already been captured and is bounded by the shape of the source,
never by its history:

- a lane keeps, per stage, `capturedThrough`, the highest attempt number such
  that every ended attempt up to it has been captured or sealed, and
  `capturedAbove`, the ended attempts above it already captured. The engine
  numbers an attempt `run.attempts.length + 1` and appends it in order
  (`src/lib/pipelines/engine.ts:4767`, `:4806`), so `capturedAbove` holds only
  an attempt that ended after a later one started and is normally empty. With
  at most 8 stages per lane (§1.5) the record stays a few hundred bytes for any
  number of attempts;
- a deployment keeps the set of phases captured (at most the phase enum);
- a round keeps the set of phases captured (at most five).

Credit deletes the `t/` row; dropping a capture at the retention bound (§4.9)
deletes it and counts it. Neither touches the capture record, which already
holds the capture, so a re-read of the source, a restart or an alias fold
whose rows are older can never capture it again. A capture is skipped when the
record under any key of the project's alias fold holds it: the fold takes the
highest watermark per stage and the union of the sets (§4.8). An installation
position starts at its source's head (the newest event, every current checkout
row) when the first project that reads it seals, so a seal captures nothing
older. Installation positions are never rewound, and no project fold touches
them. A capture record is pruned only with its baseline row, and only when its
source can no longer produce the capture:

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
  attempts are sealed into its capture record without capture and it renders
  one «now covered; earlier changes not tracked» line. Either way it yields a line, so a
  clock that misjudges creation can only move a lane between those two lines;
- a round's baseline is pruned when its record leaves storage (a seat round
  beyond `SEAT_ROUNDS_LIMIT`, `seatRounds.ts:22`; a task round beyond the
  task's retained history), after which no read returns it.

**Forge snapshots: what the walk proves.** The walk of §4.3 sees every issue
and pull request whose update time reached its overlap window, with its current
state; it does not see the states in between two reads. The design promises
what that proves:

| Row read by the walk | Line |
|---|---|
| no baseline; created after the walk's previous frontier | «opened», or «opened and closed between two sweeps» (or «… merged …») when it has already ended |
| no baseline; created earlier | «updated <time>, now <state>» with its current labels: one `present` unit |
| state differs from the baseline | the new state: closed, merged, reopened |
| labels or title differ | the net change («labels +bug −triage», «title changed») |
| comment count differs | «+N comments» (or «−N» after a deletion) |
| state, labels, title and comment count equal | «updated <time>, still <state>»: an edited body or comment, a review, a push to a pull request, or a close and reopen between two reads all read this way |

Units come only from pages the walk proves (§4.3); an unproven page yields no
unit and the wake names the lag with its age. The coverage line carries «forge
rows are snapshots read up to <time>», so a seat never reads «updated» as
«nothing happened». Occurrence-level history (GitHub's issue events) is
deferred (§10): the requirement asks the seat to see what is new on an issue,
which «updated» with the current state delivers.

**The latest snapshot is kept beside the value last shown.** A forge row is
read only when its update time moves, so its pending state cannot be
recomputed at every check the way a task's is. Its marker (`p/`, §4.6)
therefore holds the full snapshot the walk last read (state, labels, title,
comment count, `createdAt`, `updatedAt`), not only the fields that differed,
and pending fields are always derived: a field is pending while the observed
value differs from the baseline. The landing credits the plan's units into the
baseline and, in the same transaction, derives the pending fields again from
the observed snapshot. Take an issue whose baseline is open: a sweep reads it
closed and a wake carrying «closed» is prepared; a second sweep reads it
reopened; the wake lands. The baseline becomes closed, the observed snapshot
still says open, so «reopened» stays pending and reaches the next wake with no
further edit on GitHub. A marker is deleted only when nothing differs. A row
over the forge baseline cap (§4.9) keeps its baseline while it has a marker,
which is what makes that comparison possible, and loses it once nothing
differs.

**A pull request linked to a lane.** Its state is rendered like any other
pull request's, with the lane named («pr #N «title»: merged (lane 9a8b7c6d)»),
unless the lane's own merge fact covers it: when the lane's `merge.state` is
`merged`, the pull request's merged state is listed in the plan under the lane
line's merge segment and credited with that segment, so one wake does not say
it twice. A lane gets a merge record only through the merge runner's admission
(`src/lib/forge/autoMerge.ts:1513-1524`, called at `:1692-1696`), and
`pipeline_merged` is projected only from `merge.state === "merged"`
(`src/lib/lifecycle/projector.ts:115-125`). A pull request merged by hand on a
lane whose project has automatic merge off, or one closed without merging,
therefore reaches the seat as the forge line's state.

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
| lane | state; cursor stage; pause author and condition kind; PR number; merge state; `merge.reason` while the state is `updating` or `blocked`; sorted `optionalFailedChecks`; capture record (§4.2) | pause actor (`src/lib/pauseResumeActor.ts:1-5`) | attempt, pause or `merge.updatedAt` |
| attempt (captured) | verdict (passed, failed, needs decision, cancelled); stage id; attempt number | — | the attempt's end |
| form | phase (waiting, answered, skipped, rejected, withdrawn); sorted stale codes; critic outcome; Telegram receipt state; delivery phase; capture record | `decidedBy` (`src/lib/prototypeReview/types.ts:83`); dismissal `by` | the decision, dismissal, critic or receipt instant |
| pr (snapshot) | state (open, closed, merged); sorted labels; title hash; comment count; lane link; `createdAt`; `updatedAt`; keyed by repository id and number | — | `updatedAt` |
| issue (snapshot) | state; sorted labels; title hash; comment count; `createdAt`; `updatedAt`; keyed by repository id and number | — | `updatedAt` |
| deploy (captured) | phase; revision (8 characters); error hash; capture record | — | `updatedAt` of the settled record |
| settings | enabled; wake interval; `until`; autonomy active and its end; Turbo active; releases enabled; auto-rotation enabled and threshold; maintenance enabled, interval and window hash; curation enabled and interval; instruction revision; monitor note revision | per-field provenance (§4.4) | the field's own edit instant |
| capacity | per engine: some bound account can take work, none can, unknown | — | observation instant |

How each source is read, and when it counts as fresh:

- **Forms.** Three reads, each of which either succeeds or throws: the raw
  task rows the gather already holds, with their `prototypeReviews` (the rounds
  of tasks §4.1 admits, `runsHere` included); `loadSeatRounds(P)` (`src/lib/prototypeReview/seatRounds.ts:194-199`);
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
  1. *Identity and binding.* Each sweep starts with `GET repos/{name}` for the
     name `taskRepository({ project })` gives, which returns the numeric `id`.
     The first successful read binds the repository: an installation row
     `i/forge/<repository id>` and, in the meta row of every sealed project
     mapped to that name, the bound id. Every listing request then addresses
     `repositories/<id>` (§1.5) and never the name, so no listing answer can
     belong to a repository other than the bound one, whatever the name
     resolves to between two requests. A new binding starts its frontier
     (below) at the identity answer's `Date`, so it reads nothing older, as a
     seal does. A failed identity read ends this sweep's walk and is a gap. A
     different id means the name now points at another repository: in one
     `seat-feed` transaction the feed rebinds every project mapped to the name,
     deletes those projects' forge markers and baselines of the old id (and the
     old id's version rows when no project remains bound to it), and records a
     `coverage` unit «repository changed at <time>; pending changes of the
     previous repository withdrawn» (§5.2). Forge entity keys carry the
     repository id, so rows of two repositories are never compared. A plan
     prepared before the rebinding may list a unit of the old repository; its
     rows are gone, so the landing credits nothing for it, and a same-key
     refresh renders without it.
  2. *Listing.* A walk starts at `since = F − M`, where F is the frontier
     (step 4) and M the overlap, 10 minutes:
     `GET repositories/<id>/issues?state=all&sort=updated&direction=asc&per_page=100&since=<F − M>`.
     Later pages follow the `next` link GitHub returns, which the walk uses
     only to fetch the next page. Measured on this repository (§1.4, §1.5): the
     listing holds issues and pull requests together in ascending update order,
     and its `next` link continues a keyset over (update time, row id). A page
     counts only when it answered 200 and its `next` link, when it has one,
     addresses the same id. No row is dropped for its position: every row a
     page returns is compared with what the feed holds for it.
  3. *Versions.* Per row (GitHub's row id), a version row
     `f/<repository id>/<row id>` holds the last processed `updatedAt`, a hash
     of the snapshot facts, and whether that version is **settled**. A row
     whose `updatedAt` and fact hash equal its version row yields nothing; any
     difference updates the observed snapshot in the marker of every bound
     project (§4.2) and the version row. This catches a row with a lower id
     updated within the same second as a row already read: its new version
     differs from the stored one wherever it sorts. A version is settled when
     the `Date` of the page that returned it is at least 2 seconds after its
     `updatedAt`. `updatedAt` has whole seconds (§1.5), so an edit later in
     the same second as a read keeps the row's `updatedAt`. When that edit
     changes a stored fact (state, labels, title, comment count), the fact
     hash shows it; when it changes none, the next read of a version that is
     still unsettled yields one «updated» unit marked «(may repeat)» and
     settles it. The rule costs at most one repeated «updated» line per row
     edited within two seconds of a read. Version rows with an `updatedAt`
     before `F − M` are pruned when a walk ends; a row read later without a
     version row is compared with its project marker's snapshot or with its
     baseline, so pruning loses nothing.
  4. *End and frontier.* A 200 page without a `next` link ends the walk. The
     new frontier F is the `Date` header of the walk's first page, in GitHub's
     clock, so no local clock enters the walk; `provenThrough` is F. The next
     walk re-reads every row stamped at or after F − M, whether it sorted
     ahead of the walk's position or became visible behind it while the walk
     ran. A write that became visible more than M after its own stamp, behind a
     walk that had already passed it, would be missed. GitHub documents no
     such visibility bound, so M is this design's stated assumption, and slice
     1's shadow measures it: it counts rows first read with an `updatedAt`
     before the previous frontier, with their lag, and when a lag exceeds M/2
     the overlap doubles, to at most 60 minutes, and the shadow names it. An
     empty first page with no `next` link on a bound id is a proof, also for a
     repository with no issue at all. A search answer proves nothing (§9 N).
  5. *Budget and catch-up.* At most 5 pages (500 rows) per sweep. When the
     budget ends before the listing does, the walk stores its `next` link and
     resumes there at the next sweep; the coverage line reads «issues and pull
     requests read up to <F>; catching up». If GitHub refuses a stored link,
     the walk re-reads from the `updatedAt` second of the last processed row,
     which the version rows deduplicate; if more rows than one sweep's budget
     share that second, the walk records exactly that second as a gap («rows
     updated at <second> not read; read the issue list») and moves past it. A
     burst of 1,001 updated rows takes three sweeps, 9 minutes at the live
     interval (`sweep.ts:24`), and loses nothing; a comment made after the
     burst is read by the walk that follows it.
  6. *Commit.* Each page commits in one `seat-feed` transaction: its version
     rows, the walk's stored link, and the markers of every sealed project
     bound to the repository. A page that fails ends the sweep's walk: the
     pages before it count, the frontier does not move, and the freshness rule
     below names the lag. A project's markers are bounded (§4.9).
  Fresh when `provenThrough` is within 6 minutes (twice the live interval) of
  the `Date` of the latest identity answer, so both ends are in GitHub's
  clock; otherwise the coverage line names the lag. A row never leaves the feed by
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
  (`src/lib/runtime/deploymentLedger.ts:128-143`, `:151-175`); that existing
  read grows with the history (p50 10 ms at 1,000 journal deployments, 103 ms
  at 10,000 and 1 s at 100,000 on synthetic journals, §1.5), the feed leaves it
  as it is, and changing it is outside this requirement. The feed reuses that
  parse for the checkout map; its journal read visits only the events since its
  cursor: 0.07 to 0.15 ms for the query alone (§1.4), and 1.1 to 1.6 ms p50
  with the payload decode and the read-only connection open, whatever the
  deployment history (§1.5). The reconciliation pass visits at most 10,000
  entity rows per check through the primary key, measured with its decode at
  29 to 37 ms p50 (§1.5), and runs only after compaction overtook the cursor:
  on this machine, after more than about 40 minutes without a check.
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
| `decideProactiveTask` (`src/lib/tasks/proactive.ts:250-289`), whose rejection sets status done and stamps the operator on `statusBy` (`:277-284`), called by the operator's route (`src/app/api/tasks/[id]/proactive/route.ts:47`) | `by: "operator"` for status, the author the function already writes |
| any other write: the **store hook** below | `by: "unknown"` for each tracked field it changed |

**The store hook: no write changes a tracked field silently.** The table above
names the writers known today; the round-3 table missed the third, which is
why the rule is enforced where every writer meets. Every task write reaches its
rows through one collection (`openTaskCollection`, `src/lib/tasks/store.ts:427-444`;
`taskCollection`, `:603-616`), and every collection write upserts through the
state store (`src/lib/state/sqliteStateStore.ts:1089`, `:1304`, `:1389`,
`:3452`, `:4142`, `:4246`, `:4307`), which already reads the held row before a
companion upsert (`mergeRows`, `:4287-4297`). Slice 1 adds one collection
option, `beforeUpsert(previous, next)`, applied on each of those paths inside
the writing transaction, and the task collection sets it: for every tracked
field (§4.3) whose value differs between the held row and the new one while
the new row's `fieldEdits` entry for it is unchanged from the held row's, the
hook writes `fieldEdits[field] = { by: "unknown", at, valueHash }`. A writer
that records its author changes the entry, so the hook leaves it alone; a
writer that does not is caught however it reached the store. The added cost is
one primary-key read per written task row where the path does not already hold
it; tasks advanced about 4.5 revisions a minute in the §1.1 sample.

An entry counts only while its `valueHash` equals the hash of the field's
current value. A field is **self** only when all three hold at landing: its
entry names the wake's seat conversation and epoch; its `valueHash` equals the
unit's to-hash; and it equals the current value's hash. A peer overwrite after
the seat's own edit therefore never earns self credit. An omitted writer that
moves the value from the seat's A to B and back to A no longer hides behind
the seat's entry either: each of its writes changed the field without touching
the entry, so the hook replaced the entry with `unknown`, and the field reads
«edited and restored (author unknown)», urgent. One residual stays: a release
older than slice 1 writes without the hook, so a change and restoration made
entirely under a rollback keeps the seat's entry; it is limited to the rollback
window and a rolled-forward check cannot detect it.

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
| `unknown` (written by the store hook), none, settings actor kind `unidentified`, an entry older than the value last shown, or an entry whose `valueHash` differs from the current value | listed as «author unknown», **urgent**: the conservative rule |

Settings actor kind `manager` is the seat: self when the conversation and the
epoch match the wake's seat, otherwise an earlier seat. Slice 1 measures the
share of «author unknown» changes in shadow; above one per day per project it
names the writer that bypasses the recording as a defect to fix.

### 4.5 What a change is; credit units

A **credit unit** is `(entity key, field, to-hash)`. A change of a standing
fact or a snapshot yields one unit per differing field; a captured transition
yields one unit for its identity. An entity that entered the scope yields one
`present` unit. An entity that left a project seat's scope through its own
record (a task moved to another project or to another machine, a lane
re-keyed) yields one `absent` unit that names no destination project. When a
Legatus seat stops holding installation-wide authority, every Legatus row is
deleted before any comparison and nothing renders (§6). A unit carries the
author and source time from §4.3–4.4.

**One order for every unit.** The feed allocates sequence numbers from one
installation row, `i/seq`, inside the transaction that writes the thing they
number: a pending field the moment it first becomes pending, a captured
transition, a plan. Pending units are ordered by `(sequence, entity key,
field)`; a field that changes again while pending keeps its number, so it
keeps its age. The order therefore survives restarts, owes nothing to any
clock, and is shared by every project key, so an alias fold (§4.8) merges two
keys' units without reordering them. Wall-clock instants are still recorded
beside each unit, for the deadlines of §5.2 and for the times a line prints; a
clock step can move a deadline by the size of the step and cannot reorder the
reserve of §4.9.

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
  (below); the capture record (§4.2); `shownAt`, the epoch of the seat that saw
  it, and `creditedBy` (the sequence number of the plan that wrote it);
- `p/<project>/<entity>`: a pending marker. For a standing fact it holds, per
  differing field, the sequence number and instant at which the field first
  became pending and the hash it differs to; for a forge row it holds the
  whole snapshot the walk last read, with its title and labels already through
  the text policy (§4.10), and pending fields are derived from it (§4.2).
  Written by the check or the walk that saw the change, rewritten at landing,
  deleted when nothing differs;
- `t/<project>/<identity>`: a captured transition (§4.2) with its sequence
  number, first-seen instant, author and renderable facts; deleted when
  credited or dropped;
- `w/<project>/<wake key>`: the credit plan of an outstanding wake (below);
- `m/<project>`: the meta row: seal instant, scope version, the bound
  repository id (§4.3), the state of each source for the `coverage` entity
  (§5.2), coverage counts (§4.9), the instant of the last feed observation,
  the instant of the last landed wake that carried the section, the
  fruitless-landing count and the guard's backoff step, the `changes` wake
  instants of §5.2, the forge overflow window and the dropped-transition
  counter of §4.9, and whether the last landed wake carried the change-feed
  contract (§5.5);
- `i/…`: installation rows that belong to no project: `i/seq` (the sequence
  counter above), `i/deploy/journal` (the event cursor and any reconciliation
  pass in progress), `i/deploy/checkout` (deployment id to last processed
  `revisionNumber`), `i/forge/<repository id>` (the frontier, the stored
  `next` link of a walk in progress, `provenThrough`, the overlap, the name
  last verified, last outcome and error);
- `f/<repository id>/<row id>`: the walk's version rows (§4.3), pruned behind
  the overlap;
- `s/…`: the shadow namespace of slice 1 (§7.1), never read by delivery.

**Credit plan, bound to the text.** Whenever a wake's text is written, the
feed writes the plan for exactly that text: the SHA-256 of the whole wake text
(`textHash`); for each rendered line, the SHA-256 of its bytes and the credit
units it renders; for self units, the proof (field, provenance conversation,
epoch, `valueHash`); its own sequence number (`planSeq`, §4.5); the seat
epoch; for Legatus, the authority kind it was rendered under (§6). The plan
holds no line text (§4.10). It is the companion of the write that stores the
text, written only when that write succeeds:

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
   plan's `planSeq` is greater than its `creditedBy`, so an older plan can never
   overwrite a newer credit. Both numbers come from the installation-wide
   sequence (§4.5), so the comparison holds across project keys: a baseline an
   alias key credited under any plan compares correctly with the canonical
   key's plans after a fold, however the two keys' accounting revisions
   differ. A credited field's `maybe` hashes are cleared.
6. Credited pending fields are trimmed, and a forge marker's pending fields are
   derived again from its observed snapshot against the new baseline (§4.2);
   credited captured transitions are deleted; the fruitless count, the guard
   step, the dropped counter and the instant of the last landed wake with a
   section are updated (§5.2, §4.9); the plan row is deleted.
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
- A transition is captured at most once per project: it is checked against
  the capture records of every alias key, and the source position and the
  capture record commit with the capture (§4.2). A restart before that
  transaction re-reads from the old position and captures it; a restart after
  it finds both the position and the record past it.
- A forge row is processed at most once per version: the walk compares each
  row with its version row whatever its position in the listing, and a version
  row commits with the markers it produced (§4.3). A re-read of the overlap, a
  refused continuation or a restart mid-walk changes nothing for a row whose
  version is already processed.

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
  (`src/lib/projects/aliases.ts:92-96`). Per entity, the baseline with the
  greater `creditedBy` wins, which is the one a later plan wrote, since plan
  numbers come from the one installation sequence (§4.5); capture records merge
  as the highest watermark per stage and the union of the sets, so a transition
  captured under any key is never captured again; pending markers merge per
  field with the lower sequence number, which is the older; captured
  transitions are the union by identity, minus any the merged record shows
  credited; plans are a union by wake key. Source positions are installation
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
  220, together 540. Item lines get the remaining 1,860 bytes: 8 lines of 230
  bytes when identifiers have their usual lengths, at least the 5 reserved
  lines whatever their lengths (below).
- **Lines and identifiers.** An item line has a head and segments. The head is
  `- `, the kind word, the entity's **exact identifier** as the read tools take
  it (§5.4: a task id, usually 36 bytes; a lane id, 8 bytes in all 4,396
  measured; a round id of 35 with its task id when it has one; a deployment id,
  45 bytes for a checkout deployment; an issue or pull request number), then,
  for tasks, issues and pull requests, a title through the text policy (§4.10)
  cut at a code-point boundary, and a colon. Identifiers are never cut. Task
  ids are not all 36 bytes (2 of 6,225 are 51), and the store accepts any
  string (§1.5); stage ids are at most 64 bytes by the
  engine's own check (§1.5). Two rules make every length fit. The title is cut
  so the head stays within the larger of 110 bytes and the head's length
  without a title. Segments are appended while the line stays within the
  larger of 230 bytes and the head plus 120 bytes. Each segment is at most 119
  bytes with its separator (a label list at most 6 names, then «+N»; a stage
  segment with a 64-byte stage id and its verdict stays under 110). So every
  line carries at least one unit. With usual identifiers a line stays within
  230 bytes; the longest possible head the guarantee covers, a task round's
  form line with a 200-byte task id, is 251 bytes, its line at most 371, and
  five such lines take 1,855 of the 1,860 item bytes. Further segments of the
  same entity are appended in a fixed order; segments that do not fit stay
  pending, and the plan names only printed segments. The bounds are in bytes,
  so a Ukrainian title (two bytes per Cyrillic letter) and an ASCII one obey
  the same arithmetic.
- **An identifier longer than 200 bytes.** None exists today (§1.5), but the
  task store does not forbid one. Such a line prints «(id longer than 200
  bytes; find it by this title with list_tasks query)» in place of the
  identifier, keeps the title (cut to 60 bytes), and credits normally;
  `list_tasks` with `query` matches the task's text literally
  (`src/lib/mcp/bindings.ts:7040`). For a deployment the line says «read
  deployment_status without an id», which lists the newest first. The line
  stays within the bounds above, since the replacement is shorter than a
  200-byte identifier.
- **Order and the reserve, by unit.** Pending units are ordered by their
  sequence number (§4.5), then by entity key and field. The first 5 item
  lines of a page are reserved: reserved line *k* starts with the oldest pending
  unit that no earlier line on the page prints, and may append further units of
  the same entity in the fixed order. Two reserved lines can therefore serve the
  same entity; a lane with 16 old attempts gets one reserved line per page for
  each of its oldest attempts that no earlier line printed. The remaining (at
  most 3) lines take urgent units, oldest first, then the oldest of the rest.
  Each landed page whose reserved lines are visible therefore credits at least
  the min(5, pending) oldest units, whatever arrives meanwhile and however those
  units are spread over entities. A unit with N older pending units is credited
  within ⌈(N + 1) / 5⌉ such pages. Later arrivals take later sequence numbers,
  whatever the clock says, so they sort after it and can never take its place
  in the reserve.
- **Overflow.** One line counts the rest by kind with the oldest pending time.
  It credits nothing. While pending units older than the landed wake remain,
  `changes` is due again under the caps of §5.2. A catch-up wake carries compact
  feed lines within the manifest's own budget, which drains an outage's backlog
  in fewer wakes.
- **Coverage line.** Always present, within 220 bytes, with a stable version so
  it creates no pending unit and no wake by itself. It names sources in a gap
  or behind (with age while it fits), blocked lanes whose checks are not re-read
  (by id), archived lanes not yet read, entities over a coverage cap, dropped
  transitions, the forge overflow window, and «forge rows are snapshots read up
  to <time>». The static exclusions are in the contract instead (§5.5). When
  the line would exceed 220 bytes it drops ages first, then lists short source
  names and a count. A gap opening or closing is also a unit of its own, so a
  quiet board learns of it (§5.2).
- **Coverage per kind.** Each kind has its own cap on the entities it compares,
  so no kind can crowd out another: tasks 1,000, lanes 500, forms 500,
  settings 1, capacity 3 (one per engine), issue baselines 1,000, pull request
  baselines 500. Tasks covered are those not done plus those holding a feed
  row; a task whose «done» was credited leaves coverage, and an edit that
  reopens it brings it back as a `present` unit with its author. Forge rows
  need no coverage to produce units, since every unit comes from the walk;
  the cap bounds only the baselines kept for net label and title differences
  (a row with a marker keeps its baseline until nothing differs, §4.2), and a
  row without a baseline renders its current values. Within a kind,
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
  the bound the oldest is dropped; its capture record already holds it, so no
  re-read captures it again; and the meta row's dropped counter records the
  count, the oldest instant and the kinds. The coverage line names «N
  transitions dropped before delivery since <t>; read deployment_status and
  list_pipelines» until a landed wake shows that line, which credits the
  counter.
- **Forge marker retention.** At most 2,000 forge markers per project. A
  project whose tick is off, or whose seat lands nothing, would otherwise
  collect up to 500 rows a sweep without bound. At the bound the walk writes no
  new marker for that project; markers it already holds keep being updated; and
  the meta row widens the project's **overflow window**: the first and last
  `updatedAt` of the rows not tracked and their count. The window is one
  `coverage` unit, «issues and pull requests updated between <t1> and <t2> not
  tracked (N rows); read them with gh issue list», routine (§5.2). Below 1,500
  markers new rows are tracked again. Rows inside the window are not revisited,
  so the window's line is their record; a row in it that changes again later
  is read again by the walk as usual.
- **What a check reads.** The feed reads the project's pending rows: covered
  entities' markers (at most 1,000 tasks, 500 lanes, 500 forms, 1 settings, 3
  capacity), forge markers (at most 2,000) and captures (at most 1,000), so at
  most about 5,000 rows of under 1 KB, cached by collection revision; and its
  installation rows. This bound holds however many baselines exist and
  however long the seat lands nothing. Slice 1 reports pending rows per project
  (p50, p90, maximum) beside the phase time.
- **Row size.** A baseline, marker or captured row holds enums, 16-hex-character
  hashes, identifiers, 8-character commits, instants, numbers, at most 6 label
  names of at most 32 bytes and, in a forge marker, one title of at most 60
  bytes. A capture record holds per stage one number and a normally empty set,
  at most 8 stages measured (§1.5), or a set of at most the phase enum. A row
  therefore stays under 1 KB for any number of attempts, retries included; the
  round-3 `done` list grew by one identity per attempt, about 30 bytes each.
  A value that cannot be bounded is stored as its hash and rendered as
  «changed». A version row holds a row id, an instant, a hash and a flag,
  under 100 bytes, one per row updated inside the overlap window. A plan row
  holds at most 8 line hashes plus their unit keys and proofs: under 8 KB. The
  installation row `i/deploy/checkout` holds one entry per deployment in the
  ledger, about 55 bytes each (about 14 KB at the measured 252 rows), never
  more entries than the ledger file it mirrors, and is rewritten only when a
  row changed.
- **Budget of a landing.** A landing writes at most 8 lines' units plus at most
  200 self units, their pending trims and forge marker rewrites, captured
  deletions, the meta row and the plan deletion; further self units wait for
  the next landing. The bounded patch allows 4,096 rows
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
| **Routine**: every other unit. This includes task and settings edits by the seat's deputy, by earlier seats, by other agents and by Delegatus itself (`system`); lane and attempt transitions; forms answered, skipped, rejected, criticised or published; forge rows opened, closed, merged or reopened; deployments; an entity entering or leaving coverage; and the `coverage` entity's units: a source's gap opening or closing, a repository rebinding (§4.3), the forge overflow window (§4.9) | once the project's wake interval has passed since the last landed wake that carried the section (one hour by default, `src/lib/monitor/seatTick.ts:123`) | the wake interval plus 5 minutes |
| **Backlog**: units older than a landed wake's preparation remain | at the next check after that landing | 5 minutes after the landing |

Any wake raised earlier for any reason carries pending units first, so these
are upper bounds. A wake exempt from the feed (§5.3) does not reset the
routine deadline. A quiet board with an enabled tick, an idle seat and no prior
landing therefore receives an agent's priority edit and a `system` status
change within the interval plus 5 minutes, and an issue comment and a label
change by the ride deadline, with no other wake and no discovery poll.

**Gaps reach a quiet board.** The coverage line reports a gap only on a wake
that something else raised, and a quiet board may raise none. So each source
the feed reads is a field of one `coverage` entity per project: the journal
and checkout deployment reads, the repository walk, the raw form reads, the
archive reads and capacity, with the value `ok` or `gap`. A source is in a gap
after it failed, or stayed behind its freshness bound, at two consecutive
checks; one failed check alone changes nothing, which keeps a transient error
from waking anyone. The field's change is a routine unit in each direction:
«forge walk failing since 10:40 (GitHub answered 502); read the issue list
yourself» and «forge walk recovered at 11:30; issues read again up to 11:28».
A failure before a newly opened issue reaches the feed therefore wakes an idle
seat within the interval plus 5 minutes, and its recovery the same way. A
source that keeps flapping is bounded by the two-check rule and the caps
below.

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
landings in a row (two by default, `src/lib/monitor/seatTick.ts:151`),
`changes` is held, but never indefinitely, since a hold could otherwise
silence the only wake able to report it. The hold backs off: the next
`changes` wake is allowed after 1 hour, then 4 hours, then every 24 hours,
each further fruitless landing moving one step, and any landing that credits a
feed unit, from any wake, resets it. Every wake allowed by the backoff leads
the section with the `coverage` unit «the change feed's last N wakes credited
nothing; read the board yourself». While the hold stands, the tick shows the
same `retry-guard` card the existing guard writes
(`src/lib/monitor/seatTick.ts:1529-1533`), so the operator sees it on the board
as well. The cost is bounded by one wake a day after the third step. An
unchanged over-cap scope creates no units (§4.9), so it cannot loop.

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
| task | `get_task` | `taskId`, printed whole up to 200 bytes (36 for all but 2 measured, which are 51); the read takes the exact key (`src/lib/mcp/bindings.ts:7077-7083`, `src/lib/tasks/store.ts:706-710`). A longer id is replaced by «(id longer than 200 bytes)» and the task is found with `list_tasks` `query` set to the printed title (§4.9) |
| lane, attempt | `get_pipeline` | the 8-character lane id and `stageId`, printed whole (at most 64 bytes) |
| form | `read_prototype_review` | `taskId` for a task's round; none for a seat's own round, which the tool reads as the seat's taskless questions; the round id picks the round in the returned history |
| deploy | `deployment_status` | `deploymentId`, which the read takes exactly (`bindings.ts:7271-7286`); two deployments of one revision carry two ids |
| issue, pull request | `gh issue view`, `gh pr view` in the project's repository | the number |
| capacity | `account_limits` | — |

Polling to *discover* changes is what the feed makes unnecessary; reading
detail about a change it lists stays the seat's choice.

### 5.5 The contract, incumbents and coverage

The tick contract asks the seat on every wake to «make ONE bounded pass over
this project's whole board» (`src/lib/orchestrator/prompt.ts:201-207`, current
text `:221-233`). It reaches a seat on three paths:

1. **The mandate's clock section**, for a seat whose recorded mandate states
   the contract (`orchestratorMandateCarriesTickContract`,
   `src/lib/orchestrator/prompt.ts:932-936`); the wake then carries only a
   pointer (`src/lib/monitor/report.ts:162`, `:175-176`).
2. **The clauses in the wake**, for any other seat (`report.ts:175-177`).
3. **The compact sentence** for a compact wake of such a seat
   (`report.ts:173-174`).

**The switch selects the contract, wake by wake; the mandate is not changed.**
No clock section is replaced, `SHIPPED_CLOCK_SECTIONS` (`prompt.ts:282-291`)
is untouched and the mandate version does not move, so every seat's mandate
keeps stating the board pass. When the project's switch is on at the moment a
wake is rendered, every path (ordinary, compact, catch-up, proposal,
deployment-priority, and the same-key refresh, which renders again under the
switch as it then stands) carries the change-feed contract in the wake itself,
opening with «For this wake, the clause below replaces the board pass of your
tick contract, in your mandate's clock section or in earlier wakes; the rest
of that contract stands.» A seat whose wakes carry the clauses (path 2) gets
the clause list with the board pass replaced; the compact wake gets one
compact sentence that says the same. When the switch is off, the wake carries
today's pointer or clauses (`report.ts:172-178`) unchanged. Since every
change-feed wake scopes itself to that wake, a wake without it is governed by
the mandate's board pass, with nothing stored to undo. To make the way back
explicit, the first wake rendered with the switch off after a landed wake
carried the change-feed contract (the meta row records it, §4.6) adds «The
change-feed clause of earlier wakes no longer applies; the board pass governs
again.», and the record clears when that wake lands. The same holds for an
incumbent seat, a new one and a seat with a reworded section, because none of
them depends on what its mandate says about the feed. A release without slice
5 renders today's pointer or clauses, which is the switch's off position.

The round-3 revision instead replaced the shipped clock section at mandate
delivery. A seat delivered that mandate would have kept stating the feed
contract after the switch went off, and the renderer has no reverse path: the
pointer is chosen by testing the mandate for the current clauses
(`prompt.ts:932-936`), and delivery replaces only shipped texts by exact match
(`:270-291`). The cost of the per-wake contract is its bytes: the opening line
and the clause, about 650 bytes on each wake while the switch is on, where a
seat whose mandate carries the contract receives one pointer line today
(`report.ts:162`), so about 290 tokens per wake at the ratio of §7.5
(**inferred**). The trial of §7.5 counts it. §9 S records the alternative.

The new clause: «Every change in this project since your last landed wake is
listed under Changes. Read detail by the identifier each line gives. Read
yourself only what the wake's Coverage line names, and these, which the feed
does not carry: a single required check's result while another required check
is still pending, checks of blocked lanes, checks of pull requests outside the
merge queue, and edits to tasks that are already done and stay done.» The
coverage line governs the rest, wake by wake: a source in a gap or behind, an
uncovered kind over its cap, archived lanes not yet read, dropped
transitions, the forge overflow window, blocked lanes by id. Tests check behaviour; no test asserts prompt
wording (AGENTS.md).

**One switch.** Slices 4 and 5 ship dark. One per-project setting turns on the
`changes` reason and selects the change-feed contract; turning it off stops
`changes` wakes and selects the board pass on the next wake rendered. Added
`changes` wakes therefore never run beside the board-pass clause, and a source
in a gap under the switch is read by the seat as the coverage line directs,
which costs what reading that source costs today. The switch's enablement and
stop rules are in §7.5.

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

**Authority: the seat's own reach, installation-wide only.** The round-3
revision took Legatus's scope from a cross-project read that exists only as a
plan (`docs/design/legatus/build-plan.md:312-318`): the decisions route in the
code requires one project (`src/app/api/projects/decisions/route.ts:7-12`,
`src/lib/prototypeReview/http.ts:231-238`), and PR #4535's Legatus seat lookup
proves the installation and the seat, not what the seat may read
(`src/lib/orchestrator/legatusSeat.ts:5-21` at `283350e0`). The authority the
code does keep is a conversation's **workspace reach**:
`conversationWorkspaceReach` (`src/lib/team/workspacePrincipal.ts:38-109`)
resolves it from the agent registry and the team store, and PR #4535
designates the Legatus seat through the ordinary designation
(`executeOrchestratorSeatRequest`, `src/lib/orchestrator/seatCommand.ts:1081`,
Legatus branch `:1152-1154`, at `283350e0`), which records the seat's
workspace from its admission, its trigger or its incumbent the way it does for
any seat (`seatWorkspace`, `:136-153` at that head). At each Legatus check
slice 6 resolves the reach of the Legatus seat's conversation and gets one of
three answers:

1. **Installation reach**: no principal. This is an installation-owned launch
   or designation, or an active owner (`workspacePrincipal.ts:65-66`, `:100`,
   `:105`, `:108`), and every solo installation. The feed serves Legatus with
   every project of the installation.
2. **A member's reach**: a principal, whose live access is
   `workspacePrincipalAccess` (`:134-139`), one workspace's projects at most,
   none once the member is revoked. The feed serves no such seat: it computes
   nothing for it, holds no Legatus row, and its wakes carry the coverage line
   «the change feed serves an installation-wide Legatus seat only». A
   member-scoped Legatus feed is deferred (§10): the requirement names the
   operator's own seats, and this cut removes the scope sets, scope hashes and
   per-project authority transitions the round-3 revision needed.
3. **Unknown**: the resolution throws, as it does when the seat map cannot be
   read for an unbound conversation (`:51-56`). The check computes, renders and
   credits nothing for Legatus and names the gap; the rows stay, since nothing
   was revoked.

When an answer moves from 1 to 2, which happens when the owner who designated
the seat is no longer an active owner (`:63-66`), the first check that sees it
deletes every Legatus feed row (baselines, markers, captures and plans) in one
bounded transaction before anything renders.

**At transport.** The plan records the authority kind it was rendered under.
The initial send already passes an admission guard into delivery
(`src/lib/monitor/seatTickController.ts:2797-2801`), which delivery runs before
recovery and again when it reserves the recovered or structured message
(`src/lib/delivery.ts:325-347`); the retry path passes none today
(`seatTickController.ts:1308-1310`) and gains the same guard. For Legatus the
guard also resolves the reach again and throws `DeliveryAdmissionRefusedError`
when it is no longer installation-wide. That is an ordinary refusal before
reservation and **not** a permanent one: `SEAT_TICK_PERMANENT_REFUSALS` holds
two delivery errors matched by their text (`src/lib/monitor/seatTickRefusal.ts:22-44`,
`:68-73`), so no refusal run starts (`:93-108`) and the three-refusal circuit
(`:50`) that blocks preparation (`seatTickController.ts:2739-2741`) cannot
open. The wake stays outstanding as refused; the next check takes the
same-key refresh (`seatTickController.ts:1266-1282`), which renders the wake
again under the reach it then resolves, without a feed section under answers
2 and 3. When nothing else remains to say, the refreshed payload is empty and
the wake is released as proven non-delivery (`settleAbsent` or
`cancelUndispatched`, `:1274-1277`). A reach that changes three times in a row
therefore costs three re-renders, and the first stable reach is delivered
without a settings edit or a rotation. That a refused first send reaches the
refresh path is read from the code (`:1258-1266`, the branch for a refused
dispatch whose holder keeps nothing); slice 6 drives it end to end.

**Rollback.** A release without slice 6 has no Legatus feed: it settles an
outstanding Legatus wake without a companion, which leaves an orphaned plan
(§4.6), and refreshes it with its own renderer, which has no feed section.
Every Legatus row was admitted under installation reach, so an older release
can disclose nothing through the feed that the reach did not admit. What an
older release does with PR #4535's own agenda for a seat of answer 2 is PR
#4535's behaviour, not the feed's: at `283350e0` the agenda read selects
`target = ''` with no source-project predicate (`src/lib/monitor/seatAgenda.ts:48-56`),
so a member-bound Legatus seat would receive every project's questions with
or without the feed. §11 states that open question.

**The agenda path: withdrawn entries are retired before the page is taken.**
PR #4535 takes the Legatus agenda page with a limit of six
(`seatTickController.ts:1841-1846` at `283350e0`: `itemsPerWake + 1`, with
`itemsPerWake` 5, `src/lib/monitor/seatTick.ts:152` at that head), so six
withdrawn entries ahead of a live one would hide it. Under answer 1, each
Legatus check, before it calls `pendingSeatAgenda`, reads every pending Legatus
entry, computes the set of rounds still waiting on the operator, and in one
`seat-agenda` transaction (the collection PR #4535 writes,
`seatAgenda.ts:69-72` at `283350e0`) retires every entry whose round is not in
it; only then is the page taken. The waiting set uses the predicate
`operatorDecisions` applies (`src/lib/prototypeReview/read.ts:117-141`): a
task round its dismissal hides (`:62`, `:130`) or whose summary carries a
withdrawal (`prototypeWaitsOnOperator`, `src/lib/prototypeReview/model.ts:106-114`)
is out, and so is a seat round with a dismissal record (`read.ts:132-133`),
filtered by `!round.decision`. Slice 6 evaluates it over
`readExistingPrototypeDismissals()`, which throws when the index cannot be
read (`src/lib/attention/dismissals.ts:248-250`), and not through
`prototypeDismissals`, which turns that failure into an empty index
(`read.ts:174-176`) and would show a withdrawn form as waiting. A failed
dismissal read retires nothing and renders no agenda line that check; the gap
is named and the next check tries again. Retirement no longer waits for a
landing, so a first page of withdrawn entries can never hide a live question,
and a later round on the same task is a new id and a new episode, announced
as usual.

**Roll-up per project of the installation**, each with its adapter:

| Fact | Adapter |
|---|---|
| forms waiting on the operator: count and oldest age band | the waiting set above. `operatorDecisions` also returns saved answers whose delivery needs attention (`read.ts:118-120`, `:127-130`, `:135-136`); those have a decision and so leave the count |
| lanes waiting on a decision | hot lanes of the project with state `needs_decision` |
| seat state: designated or none; credential incident open | `activeOrchestratorSeats` (`src/lib/orchestrator/seats.ts:1026`); the project's tick state `authIncident` (`src/lib/monitor/types.ts:1194`) |
| tick on or off; autonomy active | the project's settings row |

Installation facts: deployment settlements by the §4.2 read, and engine
capacity bands.

**Decision path.** `decideLegatus` gains the `changes` reason: after agenda
entries and before the interval test, urgent units (a deployment that failed or
rolled back, a credential incident opening on a project seat) wake an eligible
idle Legatus seat at the next check, under the cap of §5.2. Everything else in
the roll-up rides the agenda and interval wakes (30 minutes).

| | Project seat | Legatus |
|---|---|---|
| Scope | one project (§4.1) | every project of the installation, only while the seat holds installation reach; otherwise none, and its rows are deleted |
| Entities | §4.3 | the roll-up above |
| Per-form notification | — | PR #4535's agenda, with entries whose round no longer waits retired before each page; the feed lists no per-form entity, so a form is announced once |
| Left out | — | single task edits, routine lane progress, pull requests and issues: the project seats own them |
| Urgent | operator, linked or unknown author | failed or rolled-back deployment; seat credential incident |
| Wake interval | project setting, default 1 h | Legatus setting, default 30 min |
| Cursor | baseline under the project key | baseline under the Legatus project key, independent of every project's baseline |
| A message from the other | the urgent Legatus message wake is exempt from the feed (§5.3) | — |

Cost of the Legatus gather: one roll-up read per project per Legatus check, 14
seated projects measured (§1.2), every 30 minutes, plus one read of the pending
agenda entries. Computing the waiting set for each project reuses the tasks
the read loads.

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
render, plan), the `seat-feed` collection with its `i/seq` sequence,
per-field provenance with `valueHash` at every task writer of §4.4
(`patchTask`, `createTask`, `mergeRow`, `dismissUnstartedLaunch` and its route,
`decideProactiveTask`), the store hook `beforeUpsert` on every upsert path of
the state collection and its task-collection rule (§4.4), and `fieldEdits` for
the top-level settings fields in `applySeatTickSettingsChange` (§4.4). The
controller computes units at each check from the gathered raw rows, with
`runsHere` applied (§4.1), in a timed phase `seat-tick.feed`. The shadow lives
in its own namespace `s/…` with its own seal; at each landed wake it advances
only the shadow baseline, as if the wake had carried the whole section.
Delivery never reads it. Wakes do not change.
Acceptance: identical inputs give byte-identical output; an edit and its revert
give «edited and restored»; a new process over the same state gives the same
pending set; a rotation keeps the baseline; a revoked wake advances nothing;
provenance: an operator clearing an agent's hold records `operator` for the
hold, an operator priority edit records `operator`, an edit by another seat
records that conversation, an internal caller records `system`; the seat edits
a priority and a linked-board merge then writes another value: the shadow lists
it as «another machine», urgent, and never as self; the operator dismissing a
launch that did not start, and the operator rejecting invented work through
its own route, each record `operator` for the status; a test writer that
changes a priority through the collection without recording an author leaves
`unknown` with the new value's hash; the seat sets a priority, then that
unrecording writer moves it away and back: the shadow lists «edited and
restored (author unknown)», urgent, and never counts it as self; a raw task
row whose `machine` names another linked installation contributes no task or
form fact; settings: the operator changes the wake interval, then the seat
changes only its monitor note, and the shadow lists the interval change
attributed to the operator, urgent, and counts only the note as self; with the
clock stepped back between two edits, the later edit still sorts after the
earlier one; journal records carry no titles. Live shadow numbers for 48 h,
read read-only, per project: the admitted entity count per kind against its
cap (§4.9), pending rows (p50, p90, maximum), pending units and bytes per wake
(p50, p90), the self share, the «author unknown» share, the `changes` wakes the
§5.2 rules would have added by cause (urgent, routine, ride, backlog) after the
cap, and the `seat-tick.feed` phase time with p90 at or under 50 ms.

**Slice 2: deliver.** The store change (§4.6: the companion `prepare` receives
the operation's result and a transactional reader; `settle` receives the
settlement outcome; `retire` carries the companion). The plan bound to
`textHash` as the companion of the preparation and of the refresh's
`writeState`; the credit as the companion of `settle`; the endings table;
orphan reconciliation; capture records and captured-transition retention;
alias fold on read; per-kind coverage. The real baseline seals when delivery is
enabled for a project. That seal is the feed's coverage boundary: the first
section reads «Changes since <instant>, when this feed started», and changes
made during the shadow period are outside it, because the seat was then still
under the board pass contract. The section (§5.1) on every wake path (§5.3),
with the sources slice 1 already reads: tasks, lanes with their state, cursor,
pause and attempts (merge facts come with slice 3), and the top-level settings
fields; per-field credit, self units by proof, pages with the reserve by unit
in sequence order, exact identifiers with the length rules of §4.9,
`feedText`, the heading among the agenda-parse terminators. Every acceptance
below uses only those sources and the reasons that exist today; what needs a
slice-3 source or the `changes` reason is accepted in that slice.
Acceptance (controller tests over the real source paths):
- an operator edit to a task appears once; a change the seat made through
  `update_task` is counted and never listed;
- a line cut by the bound credits only its printed segments, and a task line
  that shows a cleared hold but not a priority change leaves the priority
  pending; a truncated self-count line credits exactly the proven self units;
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
- capture records: credit an attempt X, then fold in an alias key whose rows
  hold an older pending capture of X, and restart before and after the capture
  transaction: X never reappears, and an uncredited neighbouring attempt Y held
  only by the alias key renders once;
- retention: with 1,001 captured attempts pending, the oldest is dropped, a
  re-read of its lane does not capture it again because its capture record
  holds it, and the coverage line names it until a landed wake shows that line;
- a long-lived lane: one stage with 1,001 attempts, each captured and credited:
  the lane's baseline row stays under 1 KB;
- order: one unit pending since 10:05, then the clock steps back and eight
  newer units arrive stamped 10:04, and continuous newer arrivals follow on
  successive pages: the 10:05 unit leads the first reserved line; two alias
  keys whose accounting revisions are 900 and 12 fold, and the canonical
  key's next landing credits its units, the alias baseline neither blocking it
  nor overwriting a newer credit;
- page arithmetic: 16 pending attempts of one lane, one unit each, with
  continuous newer arrivals on distinct entities, urgent and routine, at every
  check: each landed page credits the 5 oldest units and the 16th oldest is
  credited by the fourth landed page; 16 entities with maximal lines and
  Cyrillic titles: the bytes the section adds to the wake, counting every
  terminator and the separating blank line, stay within 2,400 on every page;
  five pending tasks with 51-byte and 200-byte ids: all five reserved lines
  are printed whole and the section stays within 2,400;
- identifiers: a 36-byte and a 51-byte task id, and a lane id with a 64-byte
  stage id, rendered in a delivered line and copied verbatim, resolve the
  record through `get_task` and `get_pipeline` with no list or search before;
  a task with a 240-byte id renders «(id longer than 200 bytes)» and its
  printed title finds it through `list_tasks` `query`;
- privacy: task titles holding a plain `@handle`, an email, a token-shaped
  string and a path, with private text in the task's details: the delivered
  section shows `@…`, `[redacted-email]` and the redacted token and path, and
  the details text nowhere; none of the synthetic strings appears in the raw
  plan row JSON or the run journal;
- a task displaced by its kind's cap and readmitted renders «now covered;
  earlier changes not tracked» with its current values;
- succession: two alias keys each holding baseline, pending and captured rows
  fold into one consistent set; a restart between two checks and a rotation at
  the same time change nothing in the result;
- a deployment-priority wake prints captured transitions only (lane attempts
  in this slice), keeps its speed, and leaves an operator task edit
  unobserved; the next ordinary wake lists it;
- on a base containing PR #4535: an urgent Legatus message to the project seat
  while feed units are pending goes out with its own text, the Legatus origin
  and the `queue` policy, writes no plan and changes no feed row; the next wake
  an existing reason raises carries the pending lines, and the instant of the
  last landed wake with a section is unchanged by the message;
- a task edit made during shadow is never reported as delivered, and one made
  after activation is delivered, also across a rollback to shadow-only and
  back; a proposal wake and a catch-up wake carry and credit the section; the
  wake stays inside its payload bound.

**Slice 3: the missing sources.** The repository walk in the sweep (§4.3); the
deployment reads: the journal event tail with its reconciliation pass, and the
checkout map; archive reads by id for lanes that left the hot store; capacity
bands per engine; the full settings map with per-field authors; forms from the
raw rounds and dismissal records, with staleness from the agenda; lane merge
facts; the forge marker bound and overflow window; the transfer rule of §4.1
for forms.
Acceptance per source:
- every source: a fixture change appears once; the `seat-tick.feed` phase
  starts no `gh` process and makes no provider request, shown by a runner that
  fails on any call installed for that phase alone, while the check's existing
  `gh pr list` (§3) keeps its own runner; the walk runs in the sweep;
- walk:
  (a) a fixture repository with 3,129 pull requests (67 open) and the forge
  cache filled as today, plus one issue comment and one operator hold clear: the
  next wake lists both, no cached pull request becomes an entity, and the shadow
  reports the admitted count per kind;
  (b) a burst of 1,001 updated rows: the walk catches up over three sweeps with
  no gap line, and a comment made after the burst is delivered;
  (c) a refused stored `next` link with more than 500 rows sharing one second:
  exactly that second is named as a gap and later rows are delivered;
  (d) a failed identity read makes no listing request and advances nothing; a
  listing by id answered 404 or 410 is a gap and leaves the frontier; a page
  whose `next` link addresses another id is refused and leaves the frontier; a
  walk whose second page fails keeps the frontier, resumes from the stored
  link and names the lag; a bound repository with no issue records its
  frontier;
  (e) an issue closed and reopened between two sweeps renders «updated …, still
  open»; a commented issue renders «+1 comments»; a label change on an issue
  far beyond the 40 newest is delivered; an external pull request opened and
  closed between two sweeps renders «opened and closed between two sweeps»;
  (f) same second: rows 50 and 51 share one update second, row 51 is processed,
  then row 50 gets a comment within that second: row 50's new version is
  delivered on the next walk; a body edit to a row within the second of its
  read, changing no listed fact, is delivered once as «updated (may repeat)»;
  (g) late visibility: a row whose write becomes visible behind the walk's
  position while the walk runs, stamped inside the overlap, is delivered by
  the next walk; one made visible later than the overlap is counted by the
  shadow's lag measurement and doubles the overlap;
  (h) identity: the name resolves to repository A for the identity read and to
  B afterwards: the listing by A's id returns only A's rows; then the identity
  read itself returns B while a marker of A is queued: A's markers and
  baselines are deleted, one «repository changed» unit renders, and no title of
  either repository appears under the other's key;
  (i) reversion: baseline open; a sweep reads closed; a wake carrying «closed»
  is prepared; a sweep reads it reopened; the wake lands; with no further
  GitHub edit, the next wake renders «reopened»;
  (j) linked pull requests: a lane completed with automatic merge off and its
  pull request merged by hand renders «merged (lane …)» from the forge line; a
  lane whose merge runner merged it renders the merge once, on the lane line,
  and the forge unit is credited with that segment;
  (k) bound: with the tick off for a simulated week and 2,500 rows updated, the
  project holds 2,000 markers and an overflow window counting 500 rows, and the
  window renders as one routine unit once the tick is on;
- deployments, journal: A starts, 20 newer deployments start and stay running,
  then A settles: A is captured at the next check; 25 settlements between two
  checks are captured over two checks with no gap line; events compacted past
  the cursor during an outage: the reconciliation pass captures every deployment
  whose last write followed the cursor, each once; on journals of 1,000, 10,000
  and 100,000 deployment entities, the test records each read's query plan (the
  tail a rowid range, the pass the primary key with no temporary sort) and
  repeated latency with the cursor near the head and with an empty result,
  against §1.4 and §1.5;
- the whole slice-3 check, before the switch is enabled anywhere: on identical
  recorded state with and without the feed, the check's elapsed time and CPU
  (p50, p90, at least 20 checks each) including the checkout parse, the journal
  tail with payload decode, the capture and marker writes and the check's
  existing reads, with two concurrent writers on `state.sqlite` and the same
  current work; the feed's share stays within slice 1's 50 ms p90, or the
  switch waits for the reason to be fixed;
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
  dismissal read withholds form facts and names the gap; the rendered round
  ids, with their task ids, copied verbatim resolve the round through
  `read_prototype_review` with no list before;
- transfer: a local task with a pending operator edit is transferred to
  another machine after its wake was prepared, once before the first send and
  once before a retry: each wake goes out as prepared; the next check renders
  one «now runs on another machine» unit, its credit deletes the task's rows,
  and no later wake mentions the task until it returns;
- checks: on a queued lane with an unchanged head, a required red check during
  an outstanding branch update appears with its name (state `updating`), a
  required red check that blocks appears with its name, an optional one in
  `optionalFailedChecks`, all required checks settling green moves the merge
  state; with two required checks pending on one head, one turning green yields
  no unit; a blocked lane whose rerun turns green on the same head stays named
  as «not re-read» and is never reported green;
- privacy: two unrelated projects, a raw task row whose `machine` names another
  linked installation, two accounts bound to one project and not the other,
  and synthetic titles, labels and check names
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
credited units never counts toward the guard; on a quiet board with no backlog,
the repository walk fails at two checks before a new issue reaches it: the
idle seat receives «forge walk failing» within the interval plus 5 minutes,
then «recovered» and the issue after the walk recovers, with no other wake
cause; a single failed check wakes nothing; two landings that credited nothing
hold `changes`, show the `retry-guard` card, and the next `changes` wakes come
1 hour, then 4 hours, then 24 hours later, each leading with «the change feed's
last N wakes credited nothing», until a landing credits a unit and resets the
step; on a quiet project, after an exempt urgent Legatus message (§5.3), the
next check without an urgent entry raises the `changes` wake that carries the
pending lines, and the routine deadline counts from the last landed wake that
carried the section. Rendered evidence: the kanban board
driver (`src/components/kanban/kanbanBoard.browser.test.tsx`) for the desktop
panel and the phone driver
(`src/components/mobile/issue1671Evidence.browser.test.tsx`) for the sheet, a
last wake whose reasons include `changes` beside two others, in en and uk,
light and dark, each driver's widths, the reason words whole and unclipped.

**Slice 5: the contract** (§5.5, shipped dark): the per-wake change-feed
contract with its opening line and stated exclusions, its compact sentence,
the return line, the meta record of the last landed contract, and the
per-project switch that turns on slices 4 and 5 together. No mandate text,
shipped clock section or mandate version changes.
Acceptance: for an incumbent seat whose mandate carries the board pass, a new
seat, and a seat with a reworded clock section, on the ordinary, compact,
catch-up, proposal, deployment-priority and refreshed paths: with the switch
on, each wake carries exactly one governing instruction, the change-feed
contract, scoped to that wake; with it off, no `changes` wake is raised and
the board pass governs; on → off → on after a landed change-feed wake: the
first off wake carries the return line once, later off wakes carry today's
pointer or clauses, and the next on wake carries the change-feed contract
again; the same sequence across a rollback to a release without slice 5 and
back: the rolled-back release's wakes carry today's contract and the
rolled-forward wakes the one the switch selects; a wake whose coverage line
names a gap tells the seat to read that source.

**Switch rollout** (§7.5): this project first, as a bounded trial, then the
others.

**Slice 6: Legatus** (§6), after PR #4535 merges: the reach resolution and
its three answers, the Legatus roll-up, the admission guard on both send
paths, the agenda reconciliation before paging over a dismissal read that
fails loudly, and `changes` in `decideLegatus`.
Acceptance: a form delivered to Legatus by the agenda and still waiting stays
counted in its project's roll-up after the agenda entry clears; answering or
withdrawing it lowers the count and retires the entry; a form withdrawn before
its first Legatus wake produces no agenda line and no roll-up count, and a new
round on the same task afterwards is announced once; with six withdrawn
entries ahead of one live question, the live question is delivered in the
first wake; with the dismissal index unreadable, no agenda line renders, no
entry is retired, the gap is named, and the next check with a readable index
delivers the live question and not the withdrawn ones; a saved answer whose
delivery needs attention is not counted as waiting; one agenda notification
per waiting episode, and a reopened task's form is a new episode; authority:
a Legatus seat designated by a member holds no feed row and its wakes carry
the «installation-wide only» coverage line; an installation seat whose
designating owner is demoted, with pending and shown facts, loses every
Legatus row at the next check, also across a restart; with the seat map
unreadable, the check renders nothing for Legatus and names the gap; the reach
changes between preparation and admission, on the first send and on a retry,
three times in a row: each is refused before reservation, no refusal run
starts, each next check re-renders the wake under the current reach, and the
first stable installation reach is delivered without a settings edit or a
rotation; a rollback to a release without slice 6 while a Legatus wake with a
feed section is outstanding leaves an orphaned plan and a refreshed text
without the section; a failed deployment, and separately a credential incident
opening on a project seat, wake an eligible idle Legatus seat at the next
check, before its interval; a landing in Legatus leaves a project seat's
pending units pending, and the reverse.

### 7.2 Code reused and code replaced

Reused: the gather and projection, landing, retirement and its credit rules,
visible-line credit, the companion write, the redactor and bounded renderer,
the catch-up manifest, source-gap reporting, the checkout ledger parse, the
runtime journal's read-only connection and its event log, quota observations,
the archive's by-id read, the raw round and dismissal reads, per-field authors
already on settings and instruction lines, the alias map, `runsHere`, the
same-key refresh and the admission guard, `conversationWorkspaceReach`, the
`retry-guard` card, PR #4535's agenda. Changed at their source: `patchTask`,
`createTask`, `mergeRow`, `dismissUnstartedLaunch` with its route,
`decideProactiveTask` and `applySeatTickSettingsChange` gain provenance with
`valueHash`; the state collection gains the `beforeUpsert` option on its upsert
paths and the task collection sets it; the state store's companion `prepare`
gains the operation result and a transactional reader; `settle` gains the
settlement outcome; the accounting's preparation, `writeState` on the refresh
path, `retire` and the wake-ending methods carry the feed companion; the forge
sweep gains the repository walk; the deployment ledger module gains the
event-tail read, the reconciliation pass and the checkout map; the retry path
passes an admission guard; the Legatus check gains the reach resolution and
the agenda reconciliation before paging, and `decideLegatus` the `changes`
reason (slice 6). Under the switch the wake carries the change-feed contract
in place of today's pointer or clauses (slice 5); no mandate text changes.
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
`boundedPatch` and the collection's upsert paths
(`src/lib/state/sqliteStateStore.bounded.test.ts` and its siblings),
`src/lib/forge/sweep.test.ts` (its runner fixtures answer the calls the sweep
makes, and the walk adds two per seated repository),
`src/lib/links/taskSync.test.ts` (the linked-board merge),
`src/app/api/tasks/[id]/assignment/route.test.ts` and
`src/lib/tasks/membership.test.ts` (the launch dismissal),
`src/lib/tasks/proactive.test.ts` and
`src/app/api/tasks/[id]/proactive/route.test.ts` (the rejection of invented
work), and the task command and settings tests beside
`src/lib/tasks/commands.ts` and `src/lib/monitor/seatTickSettings.ts`. PR #4535
extends the reason list and its panel strings too, and its
`src/lib/monitor/legatusTick.test.ts` and agenda tests cover the paging slice 6
changes.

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
| A lane's pull request is merged by hand while the project's automatic merge is off | the `unmerged-pr` reason stops; no merge is announced | — | «merged (lane …)» line | within the interval |
| GitHub stops answering the walk | nothing; the seat's own `gh` calls fail when it makes them | — | the coverage line on any wake | «forge walk failing» wakes an idle seat within the interval, and «recovered» follows |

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
  section. Under the switch every wake also carries the change-feed contract,
  about 650 bytes, so about 290 tokens (**inferred**, §5.5), where a seat whose
  mandate states the contract receives one pointer line today; the trial below
  counts it with the rest.
- **Wakes added.** Measured rates today: this project 117 landed wakes in
  22.4 h, three other seated projects 60, 14 and 7, ten seated projects none
  (§1.2). Under the switch the feed adds urgent, routine, ride and backlog wakes,
  by construction at most four per hour per project and at most six non-urgent
  ones per UTC day (§5.2), gap and guard units included, and after the guard's
  third step at most one fruitless `changes` wake a day; urgent wakes follow
  the operator's own edits and edits whose author is unknown. Each added wake
  on this project costs about 3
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
- **CPU per check, added by the feed.** The feed hashes the facts of the
  covered entities (tasks not done 323 at most, lanes 75 for this project,
  §4.9) from objects the check holds, reads the project's pending rows (at most
  about 5,000, cached by collection revision, §4.9), and for Viewer projects
  reads the journal event tail (1.1 to 1.6 ms p50 with its payload decode and
  connection open, whatever the deployment history, §1.5) and compares the
  checkout file the check already parses with its map. After compaction
  overtakes the journal cursor, the reconciliation pass adds 29 to 37 ms p50
  per check (§1.5) until it has visited every deployment entity: 10 checks at
  100,000 entities, one page on any installation measured so far. It reads at
  most 50 archived lanes by id after a lane leaves the hot store, and writes
  markers and captured rows for new changes and the credited rows at landing.
  The sum is **inferred** to stay well under 50 ms per check, against 48 s p50
  per check for this project; slice 1 measures the phase, and slice 3's
  acceptance benchmarks the whole check before any switch is enabled (§7.1).
  The check's own existing reads are not the feed's and are not counted here:
  its all-history deployment read alone grows to about 1 s per check at
  100,000 journal deployments (§1.5).
- **Network.** The walk adds, per seated repository per sweep (3 minutes for a
  live repository, `src/lib/forge/sweep.ts:24`), one identity read and one
  listing page in the measured steady state (284 updated rows in 7 days on this
  repository, §1.4; the 10-minute overlap re-reads the rows updated in the
  last 10 minutes, a fraction of one page), at most five pages during
  catch-up. With 8 cached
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
| Unattributed writers mark everything urgent, or hide behind the seat's own entry | The store hook marks any write that changed a field without recording its author, so a missed writer reads «author unknown» and can never restore the seat's value unseen; measured in shadow; above one a day per project the bypassing writer is a defect to fix (§4.4) |
| A transition superseded or evicted between checks | Deployments read by event sequence and revision number, never by time; archived lanes read by id; every transition captured into the feed's own rows until shown, with a reported retention bound (§4.2, §4.9) |
| A transition delivered twice | Capture, capture record and source position commit together; the record outlives credit and drop; installation positions never rewind; folds take the highest watermark and the union of the sets (§4.2, §4.8) |
| A snapshot read as a full history | Forge lines say what the walk proves, and the coverage line says the rows are snapshots (§4.2) |
| A stale, renamed, foreign or partial forge read taken as «no change» | Every listing addressed by the bound numeric id, never by name; a rebinding withdraws the old repository's rows; end of listing from the absence of a `next` link; search answers prove nothing (§4.3) |
| A forge edit lost to the listing's order, its one-second timestamps or late visibility | No row is dropped for its position; each row is deduplicated by its own version; every walk re-reads a 10-minute overlap behind a frontier in GitHub's clock; an unsettled version yields one «updated (may repeat)»; the visibility bound is an assumption the shadow measures, and the overlap widens when it is exceeded (§4.3) |
| A crash between landing and baseline | One transaction (§4.6) |
| A landing leaves the seat on a forge value GitHub has since left | Each forge marker keeps the latest snapshot read, and the landing derives pending fields from it again (§4.2) |
| Order depends on a clock | Pending units ordered by one installation-wide sequence; clocks set deadlines only (§4.5) |
| Storage or per-check reads grow without bound | Capture records instead of identity lists; forge markers capped at 2,000 per project with an overflow window; pending reads bounded at about 5,000 rows (§4.9) |
| A source fails on a quiet board and nobody learns | Gap opening and closing are routine units; the fruitless guard backs off instead of holding forever and shows its card (§5.2) |
| A stale or mismatched settlement writes feed rows | The companion receives `settle`'s result and writes nothing unless it is true; comparisons read inside the transaction (§4.6) |
| The plan does not describe the text that went out | The plan carries the text's hash and is rewritten with every rewrite of the text; a mismatch credits nothing (§4.6) |
| An ending without proof erases what may have been shown | Endings classified by outcome; uncertain ones leave «may have shown» marks (§4.6) |
| Backlog starves old changes | Five reserved oldest units per page within a byte budget that counts terminators (§4.9) |
| Added wakes cost more than the sweeps saved | One switch ties added wakes to the contract that drops the sweeps; a capped rate; a measured trial with a stop rule (§7.5) |
| A withdrawn binding or authority disclosed by a frozen wake | Project lines carry no account identity; Legatus is served only under installation reach, re-checked at transport admission, where a change re-renders the wake rather than opening a refusal circuit, and a lost reach deletes every Legatus row (§4.1, §6) |
| Free text carries an identity | `feedText` on the four free-text inputs; plans hold hashes only; the promise is stated at what the policy can enforce (§4.10) |
| A project changes key with rows on both keys | Alias fold on read, canonical writes, merged capture records, an ordering shared by every key (§4.5, §4.8) |
| Two instructions for one seat, or no way back | The switch selects the contract wake by wake; the mandate is never changed; a return line follows the first off wake (§5.5) |
| Concurrent work in the same files (PR #4535 and others) | Sequencing in §7.6 |
| Rollback | A separate collection that older releases never open; orphaned and mismatched plans are uncertain endings |
| Hot path cost | The feed adds no network call or subprocess to a check; row reads cached by revision and bounded; the journal read scales with events since the last check, the pass is paged; writes scale with changes; the whole check is benchmarked before any switch is enabled (§7.1) |

## 9. Alternatives considered

| Option | What it is | Deletion check: what would be lost without it | Verdict |
|---|---|---|---|
| A. Emit an event at every writer | Instrument each task, lane, form and settings writer to append a feed event with its author | Precise intermediate history; but the task store alone has dozens of write paths, one missed writer loses changes silently, and the house style rejects it (`src/lib/lifecycle/projector.ts:10-18`). The provenance this design needs is one entry per field at the five task writers and the one settings writer, plus one hook where every task write meets the store, so a missed writer shows up as «author unknown» rather than silence | Rejected |
| B. Widen the lifecycle journal | Project task, form, issue and deployment changes into new event types | The journal is global and holds 2,000 events (91 h measured); its deployment events carry the current phase and no project (`src/lib/lifecycle/projector.ts:250-271`) while the tick filters by project; diffing tasks still needs a stored previous state | Rejected |
| C. SQLite triggers on `state_rows` | Capture changes in SQL at write time, as PR #4535 does for waiting forms | Intermediate transitions; but forge rows, deployment ledgers and quota observations are outside `state_rows`, facts would be duplicated in SQL, and every pipeline write (about 1,045 revisions an hour sampled) would pay for it | Rejected for the general feed; Legatus keeps PR #4535's agenda |
| D. Cursor over `state_changes` | Read changed keys since a collection revision | Fewer facts to hash per check; but retention is 1,024 revisions (about 1 h for pipelines, 3.8 h for tasks sampled), carries no author or previous value, and a sleeping seat falls behind it | Deferred as an optimisation |
| E. A `what_changed` tool the seat calls | Pull a diff on demand | Nothing: forgetting to call tools is the defect the operator named | Rejected |
| F. The lifecycle relay digest | `lifecycle_events` digest mode with a subscriber cursor | Pull-based, lifecycle events only, rate-limited to one routine digest per five minutes (`src/lib/lifecycle/digest.ts:23-24`) | Rejected |
| G. Better prompts only | Tell the seat to poll more carefully | The contract already tells it to; the measurements show the cost | Rejected |
| H. Pure net diff of current rows (round 0 of this design) | One baseline per entity, latest deployment only, credit by entity | Loses superseded outcomes (§1.2), credits fields never shown, and splits landing and baseline into two writes | Replaced by I |
| I. Projection with captured transitions, snapshots and facts on the tick (chosen) | §4 | Deleting capture loses outcomes a source evicts; deleting capture records lets a fold or a replay deliver a credited transition again; deleting the shared sequence lets a clock step reorder the reserve; deleting the observed forge snapshot leaves a seat on a value GitHub has left; deleting the version rows and the overlap loses same-second and late edits; deleting per-field credit acknowledges unseen fields; deleting the conditional companion lets a stale settlement write; deleting the text hash credits lines a retry never sent; deleting the ending classes erases what an unverified wake may have shown; deleting the `changes` reason leaves changes on a quiet board waiting forever; deleting provenance makes every edit urgent or every operator edit silent; deleting the walk leaves issues beyond the 40 newest invisible | Chosen |
| J. GitHub issue and pull request events (`/repos/{owner}/{repo}/issues/events`, timelines) | Occurrence-level history for every close, reopen and label | The intermediate «closed then reopened» that a snapshot reports as «updated»; but one more paginated network read per seated repository per sweep, and the requirement asks for what is new on an issue, which the snapshot delivers | Deferred (§10) |
| K. Per-account capacity lines with a binding version checked at admission | Account-level bands for every bound account | Which account is exhausted; but a frozen line can outlive the binding that admitted it, so every send path would need a revalidation, and `account_limits` already answers by id at read time | Replaced by engine bands (§4.1) |
| L. Copy rows to the new key on succession | Re-key the feed in batches, as tick settings are copied | Nothing the fold lacks; batches need a conflict rule when both keys hold rows and a resume rule after a restart | Replaced by fold on read (§4.8) |
| M. Feed from the forge cache's pull-request rows (round 2) | Every cached row of the repository, `updatedAt` kept, a per-read proof | Nothing the walk lacks: it admitted every historical pull request (3,129 here) into one coverage cap ahead of issues and tasks, its full read marks itself complete without a positive end (`src/lib/forge/sweep.ts:244-250`), and issues needed a second read anyway | Replaced by the walk |
| N. GitHub search for issues and pull requests (`updated:>=`) | A search per sweep, newest first or oldest first | Nothing the walk lacks: a search caps at 1,000 results, answers an empty list for a stale name (`sweep.ts:235-238`), and proves no repository identity | Rejected |
| O. Index `entities(checkpoint_seq) WHERE kind = 'deployment'` in the runtime journal | Make the round-2 keyset read indexed | An indexed read of the latest state per deployment; but a runtime-host schema change, which this repository treats as high risk with three review rounds (AGENTS.md), for a read the event tail already serves in 0.07 to 0.15 ms whatever the history (§1.4) | Rejected |
| P. Register the feed as a journal consumer (`consumer_cursors`) | Hold compaction until the feed has read every event | A lossless event tail; but a sleeping seat would hold compaction of every event kind (`src/runtime-host/journal.ts:2570-2576`), and it is a runtime-host change; the reconciliation pass covers the same window from the entities | Rejected |
| Q. Lines with identifiers and enums only | No free text at all, which enforces any identity promise structurally | Nothing in privacy; but the seat would have to read every task and issue to learn what a line is about, which is the polling the requirement removes | Rejected; titles pass `feedText` |
| R. Carry the feed on the urgent Legatus message wake | Render the section inside that message | Nothing: the message arrives under the Legatus agent origin with the `queue` policy, so feed lines there would be attributed to Legatus, and the next check carries them anyway | Rejected; exempt (§5.3) |
| S. Put both contracts in the mandate and select one with a short line per wake | A new mandate version stating the board pass and the change-feed contract, each wake naming the one in force | About 600 bytes per wake while the switch is on; but it needs a mandate delivery to every seat, a rule for a wake that names neither (every wake of a release without the feature, or after a rollback), and a seat with a reworded section would not get it at all | Rejected; the per-wake contract needs none of that (§5.5) |
| T. Legatus scoped to a member's workspace: scope set, scope hash, per-project authority transitions, a permanent refusal on mismatch | The round-3 Legatus design | A Legatus seat bound to a member could receive the feed for that member's projects; but the requirement names the operator's own seats, the cross-project read it relied on exists only as a plan, the permanent refusal could close the circuit on three races, and PR #4535's own agenda is unscoped for such a seat anyway | Cut: installation reach only; member reach deferred (§6, §10) |
| U. Keyset cursor with rows at or below it dropped (round 3) | Resume from GitHub's (update time, id) key and drop anything not above it | Nothing the overlap and version rows lack: REST timestamps have whole seconds, so a lower-id row updated within the second of a row already read sorts below the key and was dropped, and a late-visible write behind the position was lost | Replaced by the frontier, overlap and version rows (§4.3) |
| V. Bind task provenance to a write version without a store hook | Each entry records a row version and counts only while the row's version matches | Nothing: if the version is the row's store revision, any later write to any field invalidates the entry, so every recording writer must re-certify the other fields' entries and an unrecording write to an unrelated field still turns the seat's own edit into «author unknown»; if it is a version the writers keep, an unrecording writer never moves it, and an A→B→A sequence passes | Replaced by the store hook (§4.4) |

Within I, these were cut by their own deletion checks: a new paging tool
(existing reads by id cover detail; overflow arrives at the next check), a seat
write ledger (per-field provenance covers it), agenda deduplication (it credited
fields a bullet never showed; a fact may now appear in an agenda bullet and a
feed line in the same wake), trimming the standing rosters (not required by
the requirement; see §10), the Legatus machine load band and lanes-waiting
count (no adapter the roll-up needs), and round 2's watched list of nonterminal
deployment ids (the event tail and the checkout map see every state change
without it). The terminal re-check cut two more: the Legatus scope machinery
(option T) and the replacement of the shipped clock section in mandates
(option S's predecessor in round 3).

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
  The walk carries the current state, the comment count, `createdAt` and
  `updatedAt`.
- **Per-account capacity lines** (option K). `account_limits` answers by id.
- **A `seat_changes` paging read.** Revisit if slice 1 shows the drain taking
  more than three pages in more than a few per cent of wakes.
- **Incremental facts from `state_changes`** (option D).
- **GitHub webhooks** to cut the sweep's latency.
- **Legatus roll-ups across linked machines, the voice call's spoken digest,
  shadow-answer signals, a machine load band, a count of answers awaiting
  delivery** (§6).
- **A Legatus feed for a seat bound to a member's workspace** (option T). The
  feed serves a Legatus seat only while it holds installation reach (§6). A
  member-bound Legatus seat needs the cross-project decisions read the Legatus
  build plan describes, which does not exist yet, and a scoped agenda in PR
  #4535 first (§11).
- **The check's own all-history deployment read.** `ledgerDeployments(20)`
  grows to about 1 s per check at 100,000 journal deployments (§1.5); it is
  today's read, not the feed's, and this machine's journal holds none.
- **A cross-project feed for project seats.** A project seat acts only in its
  own project.
- **The existing `deploy` signal's recipients.** It reports the installation's
  latest deployment to every seated project
  (`src/lib/monitor/seatTickSources.ts:1678-1682`), wider than the snapshot gate
  beside it (`:924-926`). The feed applies the gate to its own deploy entities;
  changing the signal is outside this requirement.

## 11. Decisions taken here, open to the operator

None blocks the design. Four defaults follow the requirement and stay easy to
change, and three questions stay open because no evidence available here can
settle them:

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

Open questions, each with the decision it needs and what the design does
until then:

5. **PR #4535's agenda for a member-bound Legatus seat.** At `283350e0` the
   agenda read takes every project's questions with no source-project
   predicate (`src/lib/monitor/seatAgenda.ts:48-56` at that head), and a
   Legatus seat can be designated with a member's workspace (§6). That
   exposure is PR #4535's, with or without this feed, and only that pull
   request's owner can decide it. The decision needed: before PR #4535 merges,
   either refuse to designate a Legatus seat without installation reach, or
   filter its agenda by the seat's live reach. Recommended: refuse the
   designation, the smaller change, consistent with this design serving
   installation reach only. Until it is decided, slice 6 serves no member-bound
   seat and adds no scope machinery.
6. **How late GitHub can make a write visible.** GitHub documents no bound,
   and none could be measured from outside. The decision needed: the overlap
   M. The design starts at 10 minutes, measures late arrivals in slice 1's
   shadow, doubles M up to 60 minutes when a lag exceeds M/2, and names any
   such event; it needs no operator input unless the shadow finds lags beyond
   60 minutes, in which case the choice is a longer overlap (more re-read rows
   per sweep) or GitHub's issue events (option J).
7. **Edits made while an older release runs.** A release without slice 1 writes
   tasks without the store hook, so a value changed and restored entirely
   under a rollback keeps the seat's entry (§4.4). No record left by that
   release can show it. The design accepts this rollback-window residual; the
   alternative, distrusting every entry older than a rollforward, would turn
   the seat's own recent edits into «author unknown» after every deploy.

## 12. Review round 1: findings and resolutions

Historical: §12, §13 and the first table of §14 record each round's
resolutions as written then. Round 3 replaced several of round 2's (the
settlement-ordered deployment cursors and the watched ids, the forge cache as
the pull-request source, the single coverage cap, deleting a credited
capture), and the terminal re-check replaced several of round 3's (`done`
identity lists, the keyset cursor that dropped rows below it, ordering by
first-seen instant, the Legatus scope set and its permanent refusal, the
replacement of the shipped clock section, the suppression of a linked pull
request's state); the table that names each replacement follows the round it
replaced.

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

### 14.1 Terminal re-check after round 3: findings and resolutions

The review stage's last recorded attempt (its fourth, on head `15b5d735`)
re-checked round 3's revision and left 17 findings with the review budget
spent. Each is resolved below; where a finding rests on a fact no available
evidence settles, the open question and the decision it needs are in §11.

| Finding | Resolution | Where | Evidence |
|---|---|---|---|
| P1 WRONG-PREMISE: the GitHub cursor dropped every row at or below its key, so a lower-id row edited within the same second, or a write made visible behind the walk, was lost while the walk claimed completeness | No row is dropped for its position. Each row is deduplicated by its own version row; every walk re-reads a 10-minute overlap behind a frontier taken from GitHub's own `Date` header; whole-second timestamps are covered by the comment count as a fact and by unsettled versions, which yield one «updated (may repeat)»; the visibility bound is a stated assumption that slice 1 measures and that widens the overlap | §4.3 walk 2–4, §4.7, §9 U, §11 item 6, slice 3 (f), (g) | REST `updated_at` in whole seconds, continuation's sub-second part 0, `comments` in every row (§1.5) |
| P1: the first forge page could be accepted for the wrong repository | Every listing addresses `repositories/<id>` from the binding; the name serves only the identity read; a rebinding deletes the old id's markers and baselines in one transaction and renders one unit; forge entity keys carry the id | §4.3 walk 1, §4.6, slice 3 (h) | listing by id answered 200 and paged by id; rows name the repository by name (§1.5) |
| P1: a forge reversion during a queued wake left the seat permanently stale | A forge marker keeps the latest snapshot read; pending fields are derived from it against the baseline, again inside the landing transaction | §4.2, §4.6 (landing step 6), slice 3 (i) | the reviewed sequence, worked through in §4.2 |
| P1: a linked pull request merged by hand lost its only merge notification | A linked pull request's state is rendered unless the lane's own merge fact says merged, in which case it is credited with the lane's merge segment | §4.2, §7.4, slice 3 (j) | `autoMerge.ts:1513-1524`, `:1692-1696`; `projector.ts:115-125` |
| P1: the task and round scope tested `runsOn`, which raw rows lack, and could go stale before sending | `runsHere` on the raw row's `machine` field for tasks and their rounds; a transfer is a routing rule enforced by the launch guard, so the prepared wake goes out as it stood and the next check renders one «now runs on another machine» unit and deletes the task's rows | §4.1, §4.3 Forms, §4.5, slices 1 and 3 | `linked.ts:69-71`, `:84-94`; `seatTickSources.ts:3537-3538`; `bindings.ts:7077-7089` |
| P1: Legatus had no concrete authority source or rollback boundary | Authority is the Legatus seat conversation's workspace reach; the feed serves installation reach only, treats an unreadable reach as a gap, and deletes every Legatus row when the reach is lost; a rollback can disclose nothing the feed admitted; PR #4535's own unscoped agenda for a member-bound seat is an open question for that pull request | §6, §10, §11 item 5, slice 6 | `workspacePrincipal.ts:38-139`; `decisions/route.ts:7-12`; `http.ts:231-238`; `legatusSeat.ts:5-21`, `seatCommand.ts:136-153`, `seatAgenda.ts:48-56` at `283350e0` |
| P1: a scope change treated as a permanent refusal could disable Legatus wakes after access stabilised | No permanent reason is added: a reach mismatch at admission is an ordinary refusal before reservation, the next check's same-key refresh renders under the current reach, and the retry path gains the guard | §6 «At transport», slice 6 | `seatTickRefusal.ts:22-50`, `:68-108`; `seatTickController.ts:1258-1282`, `:1308-1310`, `:2739-2741`, `:2797-2801`; `delivery.ts:325-347` |
| P1: withdrawn rows could starve live Legatus questions, and a failed dismissal read could show a withdrawn form | Non-waiting entries are retired before the page is taken, in one agenda transaction, over a dismissal read that throws; a failed read retires nothing and renders no agenda line | §6 agenda path, slice 6 | `seatTickController.ts:1841-1846` and `seatTick.ts:152` at `283350e0`; `read.ts:117-141`, `:174-176`; `dismissals.ts:248-250` |
| P1: coverage gaps stayed invisible on a quiet project, and the guard could silence its own report | A `coverage` entity per project whose gap opening and closing are routine units, after two failed checks; the fruitless guard backs off (1, 4, 24 hours), shows the existing `retry-guard` card and leads each allowed wake with its own unit | §4.9, §5.2, slice 4 | `seatTick.ts:151`, `:307-325`, `:1529-1533` |
| P1: the five-oldest guarantee rested on wall time | Units are ordered by one installation-wide sequence allocated in the writing transaction; clocks set deadlines only | §4.5, §4.9, slice 1 and slice 2 (order) | the reviewed counterexample |
| P2: the stale-plan comparison had no ordering domain across a fold | `creditedBy` and `planSeq` come from the same installation sequence; a fold keeps the baseline with the greater `creditedBy` | §4.6 (landing step 5), §4.8, slice 2 (order) | per-project accounting revisions start at zero (`seatTickAccounting.ts:326-342`, `:652-663`) |
| P2: exact identifiers and the fixed line bound could not both hold | Head and line bounds grow with the identifier up to 200 bytes; the coverage line shrinks to 220 bytes so five worst-case reserved lines (1,855 bytes) fit the 1,860 item bytes; a longer id prints «(id longer than 200 bytes)» and is found through `list_tasks` `query` | §4.9, §5.4, slice 2 | 2 of 6,225 task ids longer than 36 bytes, longest 51; request rows of the same collection reach 166 (§1.5); `store.ts:243-250`; `engine.ts:15189`; `bindings.ts:7040` |
| P2: storage and per-check reads excluded the data that grows | Capture records bounded by stages and phases replace identity lists; forge markers capped at 2,000 per project with an overflow window that is itself a unit; pending reads bounded at about 5,000 rows; slice 1 reports pending rows | §4.2, §4.9, slices 1–3 | `engine.ts:4767`, `:4806`; at most 19 attempts per stage and 45 per lane measured (§1.5) |
| P2: the writer seams were incomplete, and an A→B→A write could pass as the seat's | `decideProactiveTask` records the operator; a store hook on every upsert path marks a field changed without its entry as `unknown`, so A→B→A reads «edited and restored (author unknown)»; the rollback-window residual is stated | §2 row 10, §4.4, §9 V, §11 item 7, slice 1 | `proactive.ts:250-289`; `proactive/route.ts:47`; `store.ts:427-444`, `:603-616`; `sqliteStateStore.ts:1089`, `:1304`, `:1389`, `:3452`, `:4142`, `:4246`, `:4287-4307` |
| P2: the switch had no reverse mandate transition | No mandate text changes; the switch selects the contract for each wake as it is rendered; the first off wake carries a return line; a rolled-back release renders today's contract | §5.5, §9 S, slice 5 | `prompt.ts:270-291`, `:932-936`; `report.ts:162-178` |
| P2: slice 2's acceptance relied on capabilities that ship later | Slice 2 accepts only tasks, lanes without merge facts, the top-level settings and today's reasons; merge, form, forge, label and check cases moved to slice 3, the quiet-project `changes` wake after an exempt message to slice 4 | §7.1 | slices 2–4 as revised |
| P2: the cost claim and the zero-process acceptance were wider than what was measured | The claim covers the feed's projection only; the acceptance installs a failing runner for the feed's phase alone; the tail is measured with its payload decode; the existing all-history read is measured and named as today's; the whole check is benchmarked before any switch | §3, §4.3 Deployments, §7.5, slice 3 | `seatTickSources.ts:887`, `:2271`; `githubEvidence.ts:302-314`; `deploymentLedger.ts:128-143`, `:151-175`; §1.5 |

## 15. Conclusions and the slice plan

**Conclusion.** Build it, in the six slices below. The requirement is that the
orchestrator seat, and later Legatus, receive every change in their work with
the tick instead of remembering to poll for it. The existing tick already has
the hard parts of a feed: durable wakes, visible-line credit, a landing
transaction and gap reporting. What it lacks is coverage of what *changed*.
The design adds one projection on the tick:

- **What the seat gets.** A «Changes since your last wake» section on every
  wake, up to 2,400 bytes, oldest first and at least five changes per landed
  page. It covers task edits with their authors, lane and attempt outcomes,
  decision forms (answered, withdrawn, stale, critic and Telegram receipt),
  deployments of the Viewer, new and changed issues and pull requests, the
  merge queue's check results, tick settings, engine capacity, and the feed's
  own gaps. Each line carries the exact identifier an existing read tool
  takes, so reading more is one call with nothing to search.
- **What it does not carry, said in the contract.** A required check's result
  while another required check is pending, checks of blocked lanes and of
  pull requests outside the merge queue, and edits to tasks that are done and
  stay done.
- **When it arrives.** On every wake the existing reasons raise, and through
  one new reason, `changes`: the operator's edits and edits by an unknown
  author at the next check (5 minutes), other changes within the wake interval,
  labels, comments and capacity within 4 hours, under caps of four `changes`
  wakes an hour and six non-urgent ones a day per project.
- **One switch per project** turns on `changes` and replaces the "one bounded
  pass over the whole board" instruction, wake by wake; turning it off
  restores today's behaviour on the next wake. The mandate is not edited.
- **Legatus** gets a per-project roll-up, with failed deployments and seat
  credential incidents waking it at once, while its seat holds
  installation-wide authority.
- **Cost.** The section costs about 1,090 tokens at most on a wake that
  carries changes, and the per-wake contract about 290 more, both
  **estimates**. The feed adds an **inferred** under 50 ms per check, and one
  GitHub identity read plus usually one listing page per repository per sweep.
  The saving to beat is this project's sweep-only calls: 6.7 % of wake-turn
  prompt tokens, about 16 M a day (§1.1, §7.5). A 72-hour trial on this
  project with a stop rule decides whether the switch stays on.

**Slice plan.** Slices 1–5 start after PR #4535 merges, or rebase onto it
before review (§7.6).

| Slice | What ships | What the seat sees | Gate before the next |
|---|---|---|---|
| 1 | Facts, per-field provenance at every task writer and the store hook, the sequence, a shadow diff | nothing | 48 h of shadow numbers per project: «author unknown» at most one a day, the feed phase's p90 at most 50 ms, pending rows, would-be wakes |
| 2 | Delivery: plans bound to the text, credit inside the landing, every wake ending, rollback and alias fold; tasks, lanes and top-level settings | the section on wakes today's reasons raise | slice 2's controller tests (§7.1) |
| 3 | The repository walk, deployments, archived lanes, capacity, forms, merge facts | the full section | per-source tests, and the whole check benchmarked with and without the feed |
| 4 | The `changes` reason, shipped dark | nothing until the switch | panel evidence in en and uk, light and dark |
| 5 | The per-wake contract and the switch, shipped dark | nothing until the switch | on → off → on and rollback tests |
| switch | This project first: 72 hours against its 7-day baseline, stop rule on wake-turn prompt tokens; then the other projects | changes pushed; no board pass | the trial's figures (§7.5) |
| 6 | Legatus, after PR #4535 merges | the roll-up and urgent wakes for an installation-wide Legatus seat | slice 6's tests |

**Open before slice 6.** PR #4535 lets a Legatus seat be designated with a
member's workspace, and its agenda then serves every project's questions.
That pull request's owner should decide this before it merges; recommended:
refuse to designate a Legatus seat without installation-wide authority
(§11 item 5). Two other open items are measured rather than decided (§11
items 6 and 7).
