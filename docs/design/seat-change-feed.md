# Seat change feed: every change in a seat's scope rides the tick

Status: design for review (round 0 of 3). No product code changes with it.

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
needs, and it already has the hard parts of a feed: a delivery that credits
only the lines a landed wake visibly carried (`src/lib/monitor/seatTick.ts:2580`),
versions keyed by content hash (`src/lib/monitor/seatTick.ts:2522`), a durable
cursor that seals history on first use (`src/lib/monitor/seatTickSources.ts:1942`),
catch-up after outages and source-gap reporting. What it lacks is coverage. It
tells the seat what is *owed*, and says nothing about most of what *changed*:
task edits by the operator, new issues, external pull requests, deploys the
seat did not start, account limits, routine lane progress. The seat compensates
by polling. The design adds one projection: for every entity in the seat's
scope, a small vector of decision-relevant facts with its hash; a per-project
baseline of the facts last shown; and a wake section listing the net
difference, attributed where the record names its author. The baseline advances
only for lines a landed wake carried. Nothing new is emitted by producers,
nothing new runs on the network during a check, and the existing reasons keep
deciding when a seat wakes, with one added reason for pending changes. When the
feed covers every source, the seat contract drops its routine board pass.

## 1. Evidence base

Code was read at `1c128094f9` (main at stage start) on 2026-11-30 between 08:45
and 09:15 UTC. Records were read read-only: the seat's own transcripts (JSONL),
and `state.sqlite` opened with `readonly: true`. Probe scripts and their
aggregate outputs are in this lane's evidence folder (`$LLV_EVIDENCE_DIR`,
`seat-change-feed/`); they never wrote to live state. Heavy scans ran through
`scripts/gate-slot.sh`.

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

### 1.1 Measurements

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
No `deploy_*` and no `delivery_*` event exists in the retained window, while
the deployment ledger (`deployment_status`, read 2026-11-30 09:07 UTC) records
15 settled deployments inside it, 7 succeeded and 8 failed, between 2026-11-27
17:00 and 2026-11-30 03:02 UTC.

**Change log retention.** `state_changes` keeps 1,024 revisions per collection
(`src/lib/state/sqliteStateStore.ts:161`). Over a 9.2-minute sample (08:48:54 to
08:58:06 UTC) `tasks` advanced 41 revisions and `pipelines` 160, which puts
their retention near 3.8 h and 1.0 h. A short sample: read it as an order of
magnitude.

## 2. Inventory: what a seat must notice and how it learns of it today

«Push» means the change reaches the seat without a tool call: a wake item or
reason, or a message of its own. «Poll» means the seat must call a tool.
«Journaled» means an ordered, durable record with an identity a cursor could
read; «row only» means the current state is durable but its history is not.

| # | Source | How the seat learns of it today | Code path | Journaled? |
|---|---|---|---|---|
| 1 | Decision form answered or skipped | **Push**: the delivery worker sends the decision text to the project's seat as a message, with retries; exhausted deliveries join the wake agenda. A skip is delivered as «Skipped by the operator … do not ask again». | `src/lib/prototypeReview/deliveryWorker.ts:12-25`; recipient `src/lib/prototypeReview/decision.ts:336`; skip text `decision.ts:74`, `:80` | Row only: rounds live in task rows (`prototypeReviews`) and the `seat-decisions` collection (`src/lib/prototypeReview/seatRounds.ts:19-20`) |
| 2 | Decision form opened, withdrawn, gone stale | **Partly push**: a wake page names up to 8 open forms in 750 chars, cycling with a cursor; a new round shows when the page reaches it, and a withdrawal shows only as a row missing from a later page | `src/lib/monitor/seatTickForms.ts:5-33` | Row only |
| 3 | Prototype rounds (critic, publish) | **Partly push**: through the lane's stage outcome (`own-lane-settled`) and the form page | `src/lib/monitor/types.ts:205-207` | Row only |
| 4 | Lane and stage events | **Push** for terminal high-signal events of open lanes (`lane-event`), settled stages of the seat's own lanes (`own-lane-settled`) and stalls; **nothing** for routine progress (stage started, repair ready, resumed), which a check seals past silently. The seat polls `list_pipelines` by ids (200 calls measured) | `src/lib/monitor/seatTick.ts:341-354`, `:361`; `src/lib/monitor/types.ts:185-207` | Yes: lifecycle journal, projected from pipeline records (`src/lib/lifecycle/projector.ts:10-18`); the tick projects pipelines only (`src/lib/monitor/seatTickSources.ts:914`); 2,000 events across all projects (`src/lib/lifecycle/journal.ts:56`) |
| 5 | Pull request merged | **Push**: `pipeline_merged` stays owed until a wake names it | `src/lib/lifecycle/vocabulary.ts:61-64`; `src/lib/monitor/seatTick.ts:337-354` | Yes (lifecycle) |
| 6 | Pull request left open by a finished lane; merge runner blocked | **Push** (`unmerged-pr`, `mergeBlocked`) | `src/lib/monitor/types.ts:704-720` | Row only (forge cache, pipeline `merge`) |
| 7 | Pull request checks | **Poll**: `pipeline_checks`, and `gh pr view` with `gh run view` (126 calls measured) | — | No |
| 8 | Pull request opened outside any lane (contributors) | **Nothing**. The forge sweep caches every open pull request of the repository, and nothing reads that for the seat; in the measured window the seat learned of four external pull requests from a relayed chat message | `src/lib/forge/sweep.ts:14-24` | Row only (forge cache) |
| 9 | GitHub issue opened, labelled, commented | **Nothing as a change.** The forge sweep stores one page of 40 open issues (number, title, labels, updatedAt) for seated repositories; a wake shows that snapshot only on a proposal or `autonomy-idle` wake. Comments have no reader; they move `updatedAt` only | `src/lib/forge/sweep.ts:352`; `src/lib/forge/cache.ts:49`; `src/lib/monitor/seatTickController.ts:1712-1714`, `:2472-2476`, `:2991-2998` | No |
| 10 | Task changes by others (operator, maintainer, other agents, linked boards) | **Partly push**: unstarted, overdue and waiting tasks appear on reminder pages; an edit is announced only when it creates a reminder (an assigned task nobody started, an overdue one); a title, priority or due-date change, a cleared hold or a status the operator moved is otherwise never named. The seat polls `list_tasks` and `get_task` (450 calls measured). Maintenance runs announce counts | `src/lib/monitor/seatTickReminders.ts:166`; `src/lib/monitor/types.ts:213` | Row only: «Board tasks keep no status history» (`src/lib/bridge/taskChanges.ts:14`); `state_changes` keeps identities for about 3.8 h. Per-field authors exist for status, hold, due date, progress and note (`src/lib/tasks/types.ts:5-14`, `:29-43`, `:260-264`) |
| 11 | Worker asks, permission requests | **Push** (`worker-ask`, `permission-request`) | `src/lib/monitor/types.ts:215-224`; source `src/lib/monitor/seatTickSources.ts:883` | Row only (attention, operator asks) |
| 12 | Agent problem reports | **Push** as wake signals, read in full through `seat_tick_settings problemId` | `src/lib/memory/roleProblems.ts:97`; `src/lib/monitor/seatTickSources.ts:834` | Row only (role memory store) |
| 13 | Spawned children finished | **Push**: «Agent finished» notices (228 measured) and `child-terminal` | `src/lib/spawnNotice/sweep.ts:141`; `src/lib/monitor/types.ts:202-204` | Child ledgers (`seat-tick-v3`) |
| 14 | Messages from other projects' seats | **Push**: delivered as a message; a seat's cross-project writes are refused and must go this way | `src/lib/mcp/bindings.ts:6320`; refusal `:2170-2211` | Delivery receipts |
| 15 | Bridge directives (voice gateway) | **Push**: ordinary `send_message` with derived idempotent ids | `src/lib/bridge/directive.ts:3-15`; `src/lib/voiceCompanion/admission.ts:63` | Delivery receipts |
| 16 | Operator chat and relayed Telegram | **Push** as messages | `src/lib/orchestrator/relay.ts:131-142` | Delivery receipts |
| 17 | Deploys and releases | **Push** only for deploys the seat started (`deploy-settled`), automatic releases (`release-settled`, `release-blocked`), and a signal when the latest deployment ended other than `succeeded`. An operator deploy that succeeds is never announced. The seat polls `deployment_status` (50 calls measured) | `src/lib/monitor/types.ts:208-214`; `src/lib/monitor/seatTickSources.ts:1291`, `:1678-1682`, `:1766` | Deployment ledger (row per deploy). `deploy_*` lifecycle events are projected only when some caller runs `lifecycle_events` (`src/lib/mcp/bindings.ts:7985-7989`); none exist in the retained window |
| 18 | Account and limit changes | **Nothing**, except the seat's own quota and credential incidents and lane pauses whose `account-usage` condition became true | `src/lib/monitor/seatQuotaRecovery.ts`; `src/lib/monitor/seatAuthIncident.ts`; `src/lib/monitor/seatTickSources.ts:1326-1346` | Quota observations in the registry; `limits_history` samples |
| 19 | Seat-tick setting changes | **Partly push**: operator instructions in full on every wake; the monitor note and the autonomy and Turbo overlays when they changed; on/off and cadence only on the board card | `src/lib/monitor/report.ts:314`; `src/lib/monitor/types.ts:1345-1349` | Row with author (`src/lib/monitor/seatTickSettings.ts:100`, `:107`) and autonomy history |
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
  forge cache view (`:2075`, `:3357`; proposal issues come from the same view,
  `src/lib/monitor/seatTickController.ts:2991-2998`), the latest deployment
  (`src/lib/monitor/seatTickSources.ts:1678`), quota observations for paused
  lanes (`:1326-1346`), decision forms and worker asks (`:3434-3440`). The
  feed's facts come from these objects. Its only new reads are its own baseline
  and, for the account bucket, quota observations of every bound account; it
  starts no subprocess and no network call.
- **Content-hash versions credited on visible delivery.** `agendaVersion` keys
  an item as `hash(kind, id)@hash(facts)` (`src/lib/monitor/seatTick.ts:2522-2550`);
  `mergeAgendaVersions` replaces an item's previous version and bounds history
  at 2,000 (`:2554-2570`); `visibleAgendaVersions` credits only complete lines
  present in the frozen text of the landed wake (`:2580-2600`).
- **A durable cursor that seals on first use.** The lifecycle cursor starts at
  the journal head for a project seen for the first time, so a first check owes
  no history (`src/lib/monitor/seatTickSources.ts:1934-1942`).
- **Landing and revocation.** A wake commits nothing until it lands; a revoked
  or dropped wake credits nothing (`src/lib/monitor/types.ts:925-960`,
  `:1622-1643`).
- **Catch-up after outages** with a compact manifest and a separate transport
  budget (`docs/design/seat-tick-catch-up.md`, `src/lib/monitor/report.ts:427-430`).
- **Source gaps.** A failed source withholds only the reasons that rest on it
  and the wake names the gap (`src/lib/monitor/seatTick.ts:92-102`).
- **House style: projection from durable records.** The lifecycle projector
  derives its events from the records the Viewer already keeps, so no mutation
  site has to remember to emit one (`src/lib/lifecycle/projector.ts:10-18`).

## 4. Model

### 4.1 Scope

A project seat's scope is its canonical project, the same scope the tick
already gathers:

- every task of the project's board whose status is not `done`, plus a task
  that reached `done` since the baseline last showed it (shown once, then
  dropped). Tasks that run on another linked machine stay excluded, as the
  reminders already exclude them (`src/lib/monitor/types.ts:661-663`);
- every open lane of the project, plus a lane that closed or completed since
  last shown;
- every decision form of the project: task rounds and seat rounds, open or
  decided since last shown;
- every open pull request of the project's repository in the forge cache, lane
  or not, plus one merged or closed since last shown;
- the proposal issue page of the repository (the 40 open issues the sweep
  stores);
- the latest deployment of this installation;
- the project's own tick settings;
- the accounts the project may run on (`account_project_binding`).

Children stay with their existing ledger (`seat-tick-v3`); the feed does not
list them.

The seat may only act inside its project (`src/lib/mcp/bindings.ts:2170-2211`),
so no entity of another project enters a project seat's scope.

### 4.2 Entities and their facts

A fact vector holds only fields a seat decides on. Volatile fields that move
with every heartbeat (`updatedAt`, liveness, progress estimates, token counts)
stay out, so a check with no meaningful change yields no line.

| Kind | Key | Facts | Author, where recorded | Source time |
|---|---|---|---|---|
| task | `task:<id>` | status; hold kind, note hash and `until`; due date; priority; accepted (`chosen`); first line of the text (hash, and the line itself bounded to 80 chars); open lane count | status: `statusBy.actor`; hold: `hold.by` and `conversationId`; due: `dueHistory.last.by`; note: `note.author` | the attributed field's own instant, else `updatedAt` |
| lane | `lane:<id>` | state; cursor stage; that stage's latest attempt number, state and verdict; `merge.state`; pause author and condition kind; pull request number | pause actor (`src/lib/pauseResumeActor.ts:1-5`) | attempt or pause instant |
| form | `form:<roundId>` | waiting, decided (answered, skipped, rejected), withdrawn; delivery state | `decidedBy` (`src/lib/prototypeReview/types.ts:83`) | decision instant |
| pull request | `pr:<number>` | open, draft, merged, closed; head commit (8 chars); title hash; lane link | — | `mergedAt`, else `updatedAt` |
| issue | `issue:<number>` | present on the open page; sorted labels; title hash; `updatedAt` | — | `updatedAt` |
| deploy | `deploy:latest` | deployment id, phase, commit (8 chars) | initiator when the ledger has it | settlement instant |
| settings | `settings` | enabled; interval; autonomy active; Turbo active; releases enabled; instruction revision | `setBy` | `updatedAt` |
| account | `account:<engine>:<id>` | availability bucket: available, at or above 80 % of a window, exhausted, credential failed, unknown | — | observation instant |

The account fact is a bucket so a percentage that drifts within a band is no
change. A stale observation reads `unknown`, the rule the pause conditions
already apply (`src/lib/monitor/seatTickSources.ts:1340`).

### 4.3 What a change is

A **change** is an entity whose fact hash differs from its row in the
acknowledged baseline, or an entity that entered or left the scope. It carries
the fields that differ, as `from → to`, the author when the record names one,
and the source time. Several edits between two wakes collapse into one net
change; an edit that was reverted before any wake showed it yields nothing.

Transitions with no lasting entity state (a delivery held, a permission denied,
a CLI updated) keep travelling through the lifecycle journal and its existing
owed-event rule (`src/lib/monitor/seatTick.ts:341-354`). The feed does not copy
them.

### 4.4 Keys and order

- Change key: `<entity key>@<fact hash>`, the hash being SHA-256 over the
  canonical JSON of the facts (the same canonicalisation as
  `src/lib/tasks/revision.ts:7-17`). The key is a pure function of durable
  records, so two checks over the same records produce the same keys.
- Order inside a wake: urgent changes first (§5.2), then source time ascending,
  then kind in the table's order, then key. The order is total, so the rendered
  section is byte-identical for identical inputs.

### 4.5 Cursor and acknowledgement

The cursor is the **baseline**: one row per entity in a new `seat_feed`
collection of `state.sqlite`, keyed `b/<project>/<entity key>`, holding the
fact hash, the compact facts needed to render a later `from`, the instant and
the seat epoch of the wake that showed it. A meta row `m/<project>` holds the
seal instant and a scope version.

- **First check for a project**: seal. The baseline is written from current
  facts and nothing is shown, exactly as the lifecycle cursor seals
  (`src/lib/monitor/seatTickSources.ts:1942`). When a later release adds an
  entity kind (slice 3), the scope version moves and only the added kinds seal,
  so a new source never floods a wake with its whole current state.
- **Acknowledgement** happens only when a wake lands, and only for changes
  whose complete line is present in the landed wake's frozen text, using the
  same proof as `visibleAgendaVersions` (`src/lib/monitor/seatTick.ts:2580`).
  For each such entity the baseline row takes the facts the line showed; an
  entity that left the scope is deleted from the baseline.
- **A change the seat made itself** is acknowledged without a line when every
  differing field is attributed to the current seat's own conversation. The
  wake carries one count for these («4 changes you made are not listed»).
  Changes by the seat's parallel self are listed, attributed to it, because the
  main conversation never saw them (`src/lib/pauseResumeActor.ts:3-5`).
- Entities named by an agenda item in the same wake are not repeated in the
  feed section, and the landing credits them as shown.

### 4.6 Idempotency

- Same records, same baseline: same lines, same keys.
- Landing the same wake twice writes the same baseline rows (upserts of
  identical facts).
- The baseline is written after the landing's own commit, in its own bounded
  transaction. If that write fails, the next wake shows the same lines again:
  delivery is at least once and a change is never lost. A duplicate line costs
  one line; a lost change is the defect this design exists to remove.

### 4.7 Durability

- **Viewer restart and deploy.** The baseline lives in `state.sqlite`; facts are
  recomputed from durable records at the first check. Nothing lives only in
  memory. The tick runs only in the release that owns traffic
  (`src/lib/monitor/seatTickController.ts:3010`), so there is one writer.
- **Rollback to a release without the feed.** That release never reads
  `seat_feed`; on roll-forward the baseline is older than the records, and the
  first wake shows the net changes since then: bounded by the scope, never lost.
- **Seat rotation.** The baseline belongs to the project. A successor sees the
  changes since the last wake that landed with either seat. A per-seat baseline
  (the way `noteShown` resets, `src/lib/monitor/types.ts:1340-1345`) would hand
  each successor its whole board as changes, hundreds of lines, which is the
  bulk the rotation handoff exists to compress. A wake taken back
  from a revoked seat credited nothing, so its changes reach the successor's
  first wake (`src/lib/monitor/types.ts:1267-1270`,
  `docs/design/seat-single-channel.md`). The standing state reaches
  the successor through the rotation handoff and the agenda, as today.
- **Outage.** A net difference is bounded by the number of entities in scope,
  however long the outage was. A catch-up wake renders the changes in its
  compact manifest form within its own budget.

### 4.8 Size limits and summarisation

- The feed section has its own allowance of 1,500 characters, added to the
  dynamic budget the way the task and form pages add theirs
  (`src/lib/monitor/report.ts:334-335`; the form page is bounded at 750 and
  1,200 chars in `src/lib/monitor/seatTickForms.ts:22`, `:35`). At most 20
  lines, each at most 160 characters.
- Over the allowance: urgent changes first, then the newest; the rest become
  one line of counts by kind with the oldest pending time. Uncredited changes
  stay pending and appear in a later wake. The count line itself credits
  nothing.
- Baseline bound: 3,000 rows per project, facts at most 512 bytes per row. A
  project above the bound keeps the newest rows and reports the overflow as a
  source gap (`src/lib/monitor/seatTick.ts:1030`).

### 4.9 Privacy: what never enters the feed

- transcript text, task `details`, attachments, operator chat, Telegram and
  relay message bodies;
- decision answers and comments (the answer already arrives as its own message;
  the feed says only «answered» and who answered);
- issue bodies and comments (an issue says «updated» with its time);
- account emails, handles or credential detail (accounts appear by the id the
  seat already reads through `account_limits`, with a bucket);
- another project's entities;
- fields a linked replica keeps local.

Every line passes the existing redactor before it is bounded
(`src/lib/monitor/report.ts:150-157`). The run journal records counts only
(pending, urgent, shown, bytes), as it does for items today
(`src/lib/monitor/types.ts:1646-1666`), so it stays publishable.

## 5. Delivery

### 5.1 The wake section

The section follows «Why you were woken». Its heading joins the list of section
headings that end the agenda parse in `visibleWakeAcknowledgments`
(`src/lib/monitor/seatTick.ts:2615`), so feed lines can never be read as agenda
bullets. A synthetic example:

```
Changes since your last wake (7; 2 by the operator):
- task t1a2b3c4 «Release notes for 2.4»: hold cleared (operator, 10:41)
- task t5d6e7f8 «Phone menu overflow»: status inbox → assigned (operator, 10:39)
- lane p9a8b7c6 build: attempt 2 failed → review attempt 1 running (10:30)
- form r_0f1e2d (task t3c4d5e6): answered (operator, 10:28); the answer came as its own message
- pr #9001 opened outside any lane, head 1a2b3c4d
- issue #9002 opened [bug]; issue #8890 updated 10:12
- account codex:B weekly ≥80 % → exhausted
(3 more: lane 2, task 1. They stay pending for the next wake.)
(4 changes you made are not listed.)
```

### 5.2 Immediate wake or the next tick

Checks keep running every five minutes
(`src/lib/monitor/seatTick.ts:146-153`); the existing reasons keep their rules.
The feed adds one reason kind, `changes`, to the stable list
(`src/lib/monitor/types.ts:231-250`):

- **Urgent, due at the next check**: any change attributed to the operator
  (they act on the board when they want the seat to act), and a new task the
  operator created. Owed outcomes keep their own reasons.
- **Routine, batched**: everything else rides the next wake that happens for
  any reason. If none happens within the project's wake interval (one hour by
  default, `src/lib/monitor/seatTick.ts:123`), the pending changes are
  themselves due as `changes`, once per interval. Today the interval wake needs
  open work (`src/lib/monitor/seatTick.ts:307-325`, `:1550-1563`); pending
  changes count as such work.
- A `changes` wake discharges itself on landing, because the landing advances
  the baseline; the retry guard (`src/lib/monitor/types.ts:1227-1228`) never
  sees it repeat over unchanged evidence.
- An overflow left behind by a landed wake waits for the interval unless an
  urgent change arrives, so a backlog cannot start a wake storm.
- A project whose tick is off gets no wake; its changes accumulate as a net
  difference and arrive when the tick is back on.

### 5.3 How the seat reads more

Every line names an id that an existing read tool takes: `get_task`,
`get_pipeline` with `stageId`, `read_prototype_review`, `deployment_status`
with `deploymentId`, `account_limits`, `gh issue view` and `gh pr view`. No new
tool is needed. Polling to *discover* changes is what the feed makes
unnecessary; reading detail about a change it lists stays the seat's choice.

### 5.4 The contract

The tick contract asks the seat, on every wake, to «make ONE bounded pass over
this project's whole board» with `list_pipelines`, `agent_activity` and open
tasks (`src/lib/orchestrator/prompt.ts:201-207`, current text `:221-233`).
Once the feed covers every source (slice 3) and routine changes are guaranteed
to arrive (slice 4), the contract replaces that clause: every change in scope
since the last landed wake is listed; read detail by id; no routine pass. The
mandate version moves, and earlier contract texts stay recognised the way
v21, v29 and v30 are (`src/lib/orchestrator/prompt.ts:215-226`).

## 6. Legatus

Legatus is one seat above every project of an installation
(`docs/design/legatus/build-plan.md`, slice 2). Its seat, its 30-minute tick and
its event wakes are open in PR #4535, which adds a `seat_agenda` table filled
by SQLite triggers when a decision form starts waiting, plus operator-launch and
Legatus-message entries. The feed engine is the same; the scope function and
the facts differ:

| | Project seat | Legatus |
|---|---|---|
| Scope | one project's entities (§4.1) | every seated project of the installation, as roll-ups |
| Entities | task, lane, form, pull request, issue, deploy, settings, account | form waiting on the operator (any project); per project: seat state (active, stalled, rotating, credential failed), lanes parked on a decision (count), lanes waiting on the seat (count), tick on or off, autonomy on or off; deploy and release; account buckets; machine load bucket |
| Left out | — | single task edits, routine lane progress, pull requests and issues: the project seats own them |
| Urgent | operator-attributed changes | a form starting to wait (already an event wake in PR #4535), a seat's credential failure, a failed deploy |
| Wake interval | project setting, default 1 h | Legatus setting, default 30 min |

The Legatus form events come from PR #4535's agenda when it lands; the feed
reads that agenda as its form source and projects forms only once.

**Deferred for Legatus:** roll-ups across linked machines, a spoken digest for
the voice call («what changed since we last spoke», a read over the same
baseline keyed by the call's owner), and shadow-answer trust signals. The voice
gateway keeps speaking the reports seats file (`src/lib/voiceCompanion/deliveryPaths.ts:22-23`).

## 7. Migration and rollout

### 7.1 Slices

Order: 1 → 2 → 3 → 4 → 5, then 6 after PR #4535. Each slice runs only the test
files it touches, by path, with isolated `HOME`, `XDG_CONFIG_HOME`, `TMPDIR`
and `LLV_STATE_DIR`, and the Viewer control URL on a closed port (AGENTS.md).
No slice changes UI, so none owes rendered evidence.

**Slice 1: facts, baseline and a shadow diff.** A pure module
`src/lib/monitor/seatFeed.ts` (facts, hash, delta, order, render) and the
`seat_feed` collection. The controller computes the delta at each check from
the already gathered input, in a timed phase `seat-tick.feed`, and records
counts in the run journal. The baseline seals on the first check and advances
at each landed wake as if every pending change had been shown. Wakes do not
change.
Acceptance: identical inputs give byte-identical output; an edit and its revert
give nothing; a new process over the same state gives the same pending set; a
rotation keeps the baseline; a revoked wake advances nothing; journal records
carry no titles. Live shadow numbers for 48 h, read read-only: pending changes
and bytes per wake (p50, p90), the share attributed to the seat itself, and the
`seat-tick.feed` phase time, with p90 at or under 50 ms.

**Slice 2: deliver.** The wake section (§5.1) with its allowance; credit by
visible lines; self-attributed changes counted; agenda dedupe; the heading
added to the agenda-parse terminators.
Acceptance (controller tests over the real source paths): an operator edit to a
task appears once; a change the seat made through `update_task` with a
recorded author does not appear and is counted; overflow shows counts and the
rest arrives at the next wake; a line cut by the bound stays pending; the wake
stays inside its payload bound.

**Slice 3: the missing sources.** Pull requests outside lanes and the proposal
issue page from the forge cache; the latest deployment whoever started it;
settings changes by other authors; account buckets from quota observations.
The tick's own lifecycle projection also passes held deliveries and
deployments, so `deploy_*` and `delivery_*` events stop depending on someone
calling `lifecycle_events` (`src/lib/monitor/seatTickSources.ts:914` against
`src/lib/mcp/bindings.ts:7985-7989`).
Acceptance per source: a fixture-driven change appears once; the check starts
no `gh` process and makes no provider request; an issue or an external pull
request reaches the feed within the sweep interval (3 minutes for a seated
repository, `src/lib/forge/sweep.ts:24`, `:139`, `:154-155`) plus the wake rule; a forge cache older than its
sweep interval is named as a gap with its age, and the feed claims nothing from
it (`src/lib/forge/sweep.ts:24-28`).

**Slice 4: the `changes` reason.** Urgent changes are due at the next check;
routine changes wake once per interval when nothing else does.
Acceptance: a board with no open work and one operator edit wakes at the next
check; a label change alone wakes at most once per interval; a tick that is off
wakes nothing; a landed `changes` wake does not repeat.

**Slice 5: the contract.** Replace the board-pass clause (§5.4) and bump the
mandate version, keeping earlier texts recognised.
Acceptance is a measurement on recorded wakes, repeated with the slice 1 probe
over 72 h after deploy: sweep-only calls per wake fall from 0.36 (378 of 1,059)
to at most 0.1, and their share of wake-turn prompt tokens from 6.7 % to at
most 2 %. Tests check behaviour; no test asserts prompt wording (AGENTS.md).

**Slice 6: Legatus scope** (§6), after PR #4535 merges: a second scope
function over the same engine, reading PR #4535's agenda for forms.

### 7.2 Code reused and code replaced

Reused: the gather and projection, landing and revocation, visible-line
credit, the redactor and bounded renderer, the catch-up manifest, source-gap
reporting, the forge cache, quota observations, the deployment ledger and the
per-field author records. Replaced: the contract's board-pass clause
(slice 5). Nothing else is removed. The reminder pages, the «Waiting on seat»
roster and full instructions on every wake stay; trimming them is deferred (§10).

### 7.3 Tests that assert today's behaviour

These read wake text or the contract and will need updates in the slice that
changes them: `src/lib/monitor/seatTick.test.ts`,
`src/lib/monitor/seatTickController.test.ts`,
`src/lib/monitor/seatTickController.agenda.test.ts`,
`src/lib/monitor/report.test.ts`, `src/lib/monitor/seatTickReports.test.ts`,
`src/lib/monitor/childFinalMessage.test.ts`,
`src/lib/monitor/workerLimitWake.test.ts`,
`src/lib/monitor/seatTickMachineLine.test.ts`,
`src/lib/monitor/seatTickSources.test.ts`, `src/lib/monitor/autonomy.test.ts`,
`src/lib/monitor/turbo.test.ts`, `src/lib/orchestrator/prompt.test.ts`,
`src/lib/activity/tokenReport.test.ts`,
`src/lib/runtime/nativeQueueHost.integration.test.ts`. The reason-kind list
also has panel strings (`seatTick.reason.*`) that PR #4535 extends; slice 4
adds one.

### 7.4 The requirement's examples through the slices

| Example | Today | After 2 | After 3 | After 4 | After 5 |
|---|---|---|---|---|---|
| The operator answers a form | message (push) | plus «answered» line | same | same | same |
| The operator withdraws a form | seen when the form page cycles | line in next wake | same | due at next check | seat no longer checks forms |
| A new GitHub issue | only on a proposal wake | — | line in next wake | wakes within the interval | no `gh issue list` |
| The operator clears a task's hold | nothing until polled | line in next wake | same | due at next check | no `list_tasks` sweep |
| A stage moves to review | nothing (routine) | lane line in next wake | same | within the interval | no `list_pipelines` by ids |
| The operator deploys | nothing on success | — | deploy line | within the interval | no `deployment_status` sweep |
| An account is exhausted | nothing | — | account line | within the interval | no `account_limits` sweep |

### 7.5 Cost

Measured inputs, inferred results:

- **Tokens added per wake.** The section is at most 1,500 characters. The
  measured ratio of wake characters to prompt tokens is about 2.2 (4,250 chars
  for 1,935 tokens, median), so the section adds at most about 680 tokens to a
  wake that carries changes.
- **Tokens avoided.** A sweep-only call re-reads the whole context: median
  390,957 prompt tokens. Removing one sweep-only call pays for the feed text of
  roughly 570 wakes. Over the measured 9.6 days sweep-only calls cost 157 M
  prompt tokens, about 16 M a day. A 75 % drop (slice 5's target) saves about
  12 M prompt tokens a day, mostly cache reads, against at most about 75,000 a
  day of feed text at 4.6 wakes an hour.
- **Context growth.** Sweep results averaged about 2,690 characters per wake;
  the section is at most 1,500. If the sweeps stop, the transcript grows more
  slowly and rotations come later.
- **CPU.** The feed hashes the facts of a few hundred entities from objects the
  check already holds, reads the project's baseline (cached by collection
  revision) and writes only the rows a landing credits. Inferred well under the
  50 ms target of slice 1, against a check that takes 48 s p50 for this
  project; slice 1 measures it. Viewer CPU spent answering the avoided sweeps
  is not measured here; slice 5 reports it from MCP operation timings if they
  separate cleanly.

### 7.6 Overlaps

PR #4535 changes `seatTick.ts`, `seatTickSources.ts`, `seatTickController.ts`,
`report.ts`, `types.ts`, `seatTickAccounting.ts` and the reason-kind list. Slices
1–4 start after it merges, or rebase onto it before review. PR #4306
(`seatTickSettings.ts`) and PR #4143 (`src/lib/lifecycle/vocabulary.ts`) touch
files the feed reads and do not conflict with it. 67 pull requests were open on
2026-11-30 at about 09:00 UTC; all were read.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Noise from fields that change often | Facts keep decision-relevant fields only; slice 1 measures lines per wake in shadow before any wake changes |
| The seat sees its own writes echoed | Attributed fields (status, hold, due date, note, pause) are credited silently and counted. Unattributed task edits (title, priority) are rare. Lane changes the seat caused (retry, create, resume) are listed, which also confirms they took effect. A write ledger is deferred until slice 1 shows the need |
| A seat rotates right after a wake showed a change it had not acted on | The change is still standing state: a cleared hold becomes an unstarted-task reminder, a parked lane stays on the agenda; the successor reads the predecessor's last turns through the handoff |
| A stale cache read as «no change» | Each source carries its observation time; past its interval it becomes a named gap (`src/lib/monitor/seatTick.ts:92-102`) |
| Backlog after an outage | Net difference bounded by scope; counts line; catch-up manifest |
| The seat keeps polling out of habit | Slice 5 changes the contract and measures the drop on recorded wakes |
| Two lines for one fact (agenda item and feed) | Agenda dedupe; one fact per wake |
| Baseline write fails after a landing | At-least-once: the lines repeat; nothing is lost |
| Concurrent work in the same files (PR #4535) | Sequencing in §7.6 |
| Rollback | Older releases ignore `seat_feed`; roll-forward shows the net change |
| Hot path cost | No network or subprocess in a check; baseline read cached by revision; writes scale with credited lines |

## 9. Alternatives considered

| Option | What it is | Deletion check: what would be lost without it | Verdict |
|---|---|---|---|
| A. Emit an event at every writer | Instrument each task, lane, form and settings writer to append a feed event with its author | Precise authors for every field; but the task store alone has dozens of write paths, one missed writer loses changes silently, and the house style rejects it (`src/lib/lifecycle/projector.ts:10-18`) | Rejected |
| B. Widen the lifecycle journal | Project task, form and issue changes into new event types | The journal is global and holds 2,000 events (91 h measured); task churn would shorten that window for every consumer, and diffing tasks still needs a stored previous state, which is the baseline anyway | Rejected |
| C. SQLite triggers on `state_rows` | Capture changes in SQL at write time, as PR #4535 does for waiting forms | Intermediate transitions; but forge cache, deployment ledger and quota observations are outside `state_rows`, facts would be duplicated in SQL, and every pipeline write (about 1,045 revisions an hour sampled) would pay for it | Rejected for the general feed; Legatus keeps PR #4535's agenda |
| D. Cursor over `state_changes` | Read changed keys since a collection revision | Fewer facts to hash per check; but retention is 1,024 revisions (about 1 h for pipelines, 3.8 h for tasks sampled), carries no author or previous value, and a sleeping seat falls behind it | Deferred as an optimisation |
| E. A `what_changed` tool the seat calls | Pull a diff on demand | Nothing: forgetting to call tools is the defect the operator named | Rejected |
| F. The lifecycle relay digest | `lifecycle_events` digest mode with a subscriber cursor | Pull-based, lifecycle events only, rate-limited to one routine digest per five minutes (`src/lib/lifecycle/digest.ts:23-24`) | Rejected |
| G. Better prompts only | Tell the seat to poll more carefully | The contract already tells it to; the measurements show the cost of doing so | Rejected |
| H. Projection diff on the tick (chosen) | §4 | Deleting the baseline removes the cursor; deleting the `changes` reason leaves routine changes waiting for an unrelated wake that may never come; deleting the self-attribution count would list the seat's own writes (about 2.6 writes per wake measured: 1,565 `update_task`, 936 `pipeline_action`, 181 `create_pipeline`, 69 `create_task` over 1,059 wakes) | Chosen |

Within H, three parts were cut by their own deletion checks: a new paging tool
(existing reads by id cover detail; overflow arrives in later wakes), a seat
write ledger (attributed fields cover the common writes; slice 1 measures the
rest) and trimming the standing rosters (not required by the requirement; see
§10).

## 10. Deferred — not currently justified

- **Turning the standing rosters into deltas.** 53.6 % of wake characters repeat
  the previous wake, mostly the «Waiting on seat» roster, the task page and the
  instructions. The task and form pages answer the operator's brief of
  2026-11-12 (`docs/design/seat-tick-waiting-overdue-forms.md`), and the
  instructions are delivered in full on every wake by design
  (`src/lib/monitor/report.ts:314`). The requirement here asks for changes to
  arrive and says nothing about removing standing reminders.
- **A `seat_changes` paging read.** Revisit if slice 1 shows overflow lines in
  more than a few per cent of wakes.
- **A seat write ledger** keyed by task revision, to suppress echoes of
  unattributed fields. Revisit if slice 1 shows such echoes above one line per
  wake.
- **Incremental facts from `state_changes`** (option D).
- **Check states of pull requests outside lanes, issue comment bodies, issue
  authors.** The forge cache does not hold them, and reading them would put
  network calls into the sweep or the check.
- **GitHub webhooks** to cut the sweep's latency.
- **Legatus roll-ups across linked machines, the voice call's spoken digest,
  shadow-answer signals** (§6).
- **A cross-project feed for project seats.** A project seat acts only in its
  own project.

## 11. Decisions taken here, open to the operator

None blocks the design. Two defaults follow the requirement and stay easy to
change:

1. Operator-attributed board edits wake the seat at the next check (up to five
   minutes). The alternative is to batch them into the next wake (up to an
   hour by default). Recommended: wake at the next check, because the operator
   asked for changes to reach the seat proactively.
2. Routine changes alone wake a seat at most once per wake interval. The
   alternative is never to wake for routine changes. Recommended: once per
   interval, because otherwise a quiet board hides changes indefinitely.
