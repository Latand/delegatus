# Urgent and non-urgent tasks: questions first, or build at once

Status: design, board task `ef04ec34`, lanes `b94674bf` and `a0559ada`.
Revision 3, answering the second review of 2026-11-30 (eleven findings) with
the one fix that review's spent budget allows. Code read at main `0d4ca528`
(2026-11-30). Every line reference is to that commit and was re-read there.
Main moved from revision 2's base `a8065082` by one PR (#4632); of the files
cited here it changed only `src/lib/mcp/server.ts`, two lines in place (4208,
4772), and moved no cited line. Observations of the live installation and of
GitHub were made on 2026-11-30 between 13:24 and 15:16 UTC and are dated where
they are used.

## Built so far

Slice A is built, with the one part of B1 that lets a person end the wait
(§2.3.4). The wait ends by the person's answer, their withdrawal of the form, or
the operator's High on the card, and every agent path is refused.

- Predicate, release and refusal texts: `src/lib/tasks/pendingDecision.ts`.
  Starting work: `src/lib/tasks/pendingDecisionExecution.ts`, called beside the
  proactive fence. Who counts as the operator on the task routes:
  `src/lib/tasks/decisionAuthority.ts`.
- Closing is refused in `withTaskCompletion` as well as in `patchTask`, because
  every writer of Done passes there, including the sweeps that settle old cards.
- The board and the phone send High again on a card that is already High while an
  `operatorOnly` form is its newest round. No control was added.

Where main had moved since this was written, or the text did not fit:

- The Legatus timer exists now, with an `operator-only` state and its mark on the
  form. An `operatorOnly` round takes that state, so no deadline arms.
- `release` holds `at` and `cause`. `ref` had no reader and was left out.
- A connector acting for a member is refused as well: a person answers in
  Delegatus or by a Telegram reply.
- A person who closes or rejects a task with a waiting form withdraws the form in
  the same write.
- Deleting a waiting task is refused to an agent, like closing it.
- A task marked Done or deleted on a linked installation stays open here while
  its form waits. A deletion made before the person ended the wait is dropped for
  good, also when a full scan sends it again; one made later applies. The peer
  keeps its own deletion, so from then on the task lives only here.
- The lane the server starts by itself to repair a red main passes the wait: it
  repairs work already accepted. It is known by the receipt the post-merge watch
  creates it under (`src/lib/forge/redMainRepair.ts`), which no request can
  carry, and only its own fix stage passes.
- High removes the hold also when it still names a form this one replaced.

Still to build, in this order: the rest of B1 (urgency records, their proofs, the
urgent reminder), B2, B3, C, D. Until C the mandate does not tell a seat to ask
first, and until the B1 reminder a released task reaches the seat on the ordinary
schedule.

## Originating requirement

The operator, 2026-11-30 around 13:20 UTC, in the project seat's
conversation (paraphrased): the orchestrator should use decision forms more.
When the operator hands over a task that is not urgent, the orchestrator first
asks at least one or two design questions to confirm it understood. When the
task is urgent, it is built at once, without a form and even without review.
Most of this already exists in Delegatus; find it and finish it.

The operator's answers to the decision form that followed, 2026-11-30 around
13:21 UTC (paraphrased, never reopened here):

1. **What is urgent.** The operator says it is urgent or sets the task's
   priority to high. Broken production, or a blocker of other work, is always
   urgent.
2. **How urgent work runs.** No confirming form and no review stages. The
   automatic required checks normally stay. When an urgent merge is needed to
   deploy now, merge without waiting for them, catch the checks up afterwards
   and roll back if needed.
3. **How non-urgent work runs.** The orchestrator first asks one or two design
   questions in a form and waits for the answer however long it takes, with no
   timer, also while full autonomy is on.

**Should this be built: yes.** The operator names the behaviour and the
answers fix its shape. The design reuses every existing mechanism it can and
adds server support only where text alone cannot keep the promise: a pending
operator decision that no agent can end, an urgency record that only the
operator's own act or a fact the server observes creates, an urgent lane the
merge queue accepts without review, and, for answer 2's exception, a merge
before the slow required checks. That merge is bound to the operator's opt-in,
to a deploy Delegatus itself runs and that needs the merge, to the pull
request's exact target and head, and to a successful privacy inspection
(§2.4, slice D). Where any of these is missing, urgent work takes the ordinary
path and waits for every required check.

## Earlier answers

`search_transcripts` (project-scoped, then unscoped, several phrasings in
English and Ukrainian) and `search_memory` found:

- PR #4188 (2026-11-18, mandate v72) routes urgent **operational** work (no
  repository edits) to one direct worker on a fast tier, and keeps repository
  edits in an isolated pipeline with required checks "even urgent ones"
  (`src/lib/orchestrator/prompt.ts:620-622`). This design keeps that line for
  every urgent lane except the emergency merge of §2.4.
- `docs/design/operator-decision-forms.md` §2.1 (2026-10-12) lowered seat forms
  to 1–7 questions and kept 3–7 on a task as a "grill me" habit
  (`docs/design/operator-decision-forms.md:174`). Answer 3 asks for one or two.
- `docs/design/legatus/build-plan.md` slice 5 (2026-11-26) designs a deadline
  on every form Legatus can settle, after which Legatus takes the recommended
  options (`docs/design/legatus/build-plan.md:346-420`). It is not on main:
  `set_form_deadline` and any form deadline are absent from `src/` at
  `0d4ca528` (`git grep -n "set_form_deadline\|formDeadline" -- src` prints
  nothing).
- Seat transcripts of 2026-10-03 and 2026-11-01 record that the Delegatus
  GitHub App has no administration permission, cannot change `enforce_admins`
  and cannot bypass protection, and that `gh pr merge --admin` was refused
  under strict protection with `enforce_admins` on. The seat's local notes
  keep a manual practice from 2026-10-02 for a red main: an administrator turns
  `enforce_admins` off, merges the verified fix by its exact head and turns it
  back on. No product code does this: `git grep -n -- "--admin\|enforce_admins"
  -- src/lib scripts` finds only a test asserting that the release merge never
  passes `--admin` (`src/lib/release/run.test.ts:904`).
- The proactive-work fence (`src/lib/tasks/proactiveExecution.ts:27-30`,
  `:96-106`) is the product's precedent for a task-scoped authority: "Adoption
  is a durable operator receipt, never a task field or a launch-body
  assertion", consulted at creation, dispatch, effect, merge and publication.
  The operator wait of §2.2 follows its shape and its call sites.
- Both privacy workflows already name the stronger enforcement they lack: "an
  independent workflow_run verifier with its own required App identity
  configured by the operator in branch protection"
  (`.github/workflows/privacy-publication.yml:6-9`,
  `.github/workflows/privacy-tracker-audit.yml:10-13`). §2.3.7 uses the
  product-side half of that and leaves the hosted verifier deferred.
- The first review of this design (2026-11-30, the previous stage of lane
  `b94674bf`) raised twelve findings; the second review (same day) raised
  eleven. The two tables below map each to its resolution.

### What the first review changed

| # | Finding | Resolution | Where |
|---|---|---|---|
| 1 | An `operatorOnly` wait could be dismissed, replaced, moved out of Waiting or bypassed by a direct launch | A pending operator decision, derived from the stored round, fences dismissal, replacement, closing, removal of its hold and write-capable admission on the task. Only a person's answer, the operator's own withdrawal or operator-authorized urgency releases it | §2.2, slice A |
| 2 | Priority high carries no authority | An urgency record, written only by the operator's priority choice, a verified operator record, a red main or a task held on this one. Admission and wait release read it; priority is never read | §2.1, §2.3, slice B |
| 3 | An early merge cannot deploy now on Delegatus | Merge before checks is not built; this checkout stays on the normal merge path | §2.4, Deferred |
| 4 | The branch pre-push scan cannot replace the hosted merge-boundary privacy check | No bypass exists. `privacy-publication` and `privacy-tracker-audit` stay required on every head the queue merges, base-update heads included | §1.9, R3 |
| 5 | Bypass not bound to actor and target | No privileged write is built; the binding is a condition of the deferred item | Deferred |
| 6 | The first parent is no safe rollback | The first-parent procedure is removed. Rollback names the serving revision recorded before an urgent deploy | §2.3.6 |
| 7 | The watch cannot guarantee catch-up or revert | Audit corrected (§1.8); this design depends on no watch guarantee | §1.8 |
| 8 | Bypass dispatch and recovery cases missing | No bypass dispatch is built; the cases are conditions of the deferred item | Deferred |
| 9 | Mandate left review-only merge bars and recipes | Both merge bars and Lane sizing name the urgent lane; envelope remeasured at +26 bytes of the 30 available | §2.5 |
| 10 | Urgent work could acquire a review through a refresh | Behind-only: the existing mechanical base update, no lane. Conflict: an urgent refresh lane of one merger stage. A semantic conflict parks for the operator | §2.3.5 |
| 11 | Cross-slice acceptance, untested default | Slices run A → B → C, each with standalone acceptance; merge setting off and on both covered; no flag ships before its behaviour | §4 |
| 12 | Audit errors | CPU admission, the priority text, decision refusals, the App writer's scope, the settle clock and PR-side timing corrected | §1 |

Rows 3, 5 and 8 were reversed by the second review's finding 1: revision 3
builds the emergency merge with those conditions (§2.4, slice D).

### What the second review changed

| # | Finding | Resolution | Where |
|---|---|---|---|
| 1 | P1 WRONG-PREMISE: the operator's conditional emergency merge was deferred | Built as slice D. It needs the project's operator-only opt-in, a deploy Delegatus runs whose tracked branch needs the merge, the exact PR target and head, and a privacy receipt. Catch-up is bounded (revert PR at the first red or at a 30-minute deadline), rollback uses the deploy baseline, and durable phases are reconciled across restart. Every unmet condition leaves the ordinary path | §2.4, slice D |
| 2 | P1: a green privacy context was taken as proof that the inspection ran | A privacy receipt: conclusion `success` from the declared app and workflow on the exact head named in the merge write. Skipped, neutral, commit status, another app and an older head do not count. A lane without a passed review may not change workflows or the inspection's own inputs | §1.9, §2.3.7, slices B2 and D |
| 3 | P1: the rollback target came from the deployment list | Deploy admission records the live serving revision of both processes as the baseline. `rollbackOf` admits only that baseline, from the seat or the same deployer launch, and is confirmed by the live snapshot. Missing, moved, stopped-candidate, ungreen and revoked cases are defined | §1.8, §2.3.6, slice B3 |
| 4 | P1: a draft plus `link-task` and `start` skipped the wait | The shared check runs at link, at draft start, at every stage dispatch beside the proactive fence, and in both spawn authorizations, so drafts and later graph edits are covered | §1.5, §2.2, slice A |
| 5 | P1: any recent human record let the seat release the wait | A wait is released only by a person's answer, the operator's own withdrawal, or the operator's High on that task from the board or phone. A cited chat record creates urgency only for the task created from that record and never releases a wait; the gateway follows the same rule | §2.1, §2.2, §2.3.1, §2.3.4 |
| 6 | P1: urgency revocation was checked only at admission | The admitted receipts (task ids and receipt ids) are re-read at the merge write boundary for original, refresh and emergency merges. Revoke, unlink, replace and re-grant cancel the merge | §2.3.3, slice B2 |
| 7 | P2 WRONG-PREMISE: a production outage with green CI went through ordinary review | An `incident` basis written only when the server itself observes production failing twice. A `blocker` basis requires a hold written by the operator or by a stage of a lane on the blocked task; a hold the caller wrote does not count | §2.1, §2.3.1, slice B1 |
| 8 | P2: selecting High again was a client no-op | Board and phone send the write when the row lacks the operator's urgency record; acceptance runs through both surfaces | §1.1, §2.3.1, slice B1 |
| 9 | P2: a hidden wait could re-arm | A durable release marker on the round, written with its cause. Nothing clears it, a hidden round is always released, and revocation never re-arms | §2.2, slice A |
| 10 | P2: a refused task dismissal had already written conversation dismissals | Every protected subject is checked before any write, and conversation and form records go in one store mutation | §1.3, §2.2, slice A |
| 11 | P3: PR timing samples swapped; "after the merge" wording | Re-measured with explicit clocks; PR side and main side stated separately | §1.7, §1.8, §2.4 |

## 1. Audit: what Delegatus does today

### 1.1 The urgency signal today is task priority, and it carries no authority

- A task's priority is `high`, `normal` or `low`; `normal` is never stored
  (`src/lib/tasks/types.ts:78-84`, `:289-291`).
- The rule both task tools publish for high is "take it before anything else
  in the Inbox: something broken for the operator, a blocker for other work, or
  asked for as urgent" (`src/lib/tasks/priority.ts:8`, rendered into the
  `create_task` and `update_task` descriptions at `src/lib/mcp/server.ts:4187`
  and `:4200`). It is close to answer 1; answer 1 names broken production where
  the rule names "something broken for the operator".
- The operator sets it from the card menu (`src/components/kanban/KanbanBoard.tsx:1338-1351`,
  `:1639-1649`) and on the phone (`src/components/mobile/MobileTaskScreen.tsx:723-729`,
  `:1109-1120`); agents set it through `create_task` and `update_task`. The
  menu's hint for High says only "Top of the Inbox" (`src/lib/i18n/en.ts:5776`,
  `src/lib/i18n/uk.ts:5690`).
- Both surfaces call the shared edit controller, which answers `noop` before
  any request when the stored row already shows the chosen value
  (`src/components/kanban/useTaskMutations.ts:161-165`, `:373-379`). Selecting
  High on a card that is already High therefore sends nothing to the server.
- What priority changes today: the Inbox order
  (`src/components/kanban/kanbanModel.ts:472`), the order of overdue reminders
  in a seat wake (`src/lib/monitor/seatTickReminders.ts:112-113`), and the CPU
  admission rank of a lane's heavy commands, high first
  (`src/lib/runtime/cpuPriority.ts:10-28`, `src/lib/runtime/cpuAdmission.ts:563-566`).
  Nothing ties it to forms, review or merging.
- A priority write stores the value and nothing about its writer
  (`src/lib/tasks/commands.ts:843-846`). The browser routes resolve who is
  calling (`teamActor`: a member, an agent, a Viewer service or the solo
  operator; `src/app/api/tasks/[id]/route.ts:55-57`, `src/lib/team/actor.ts:79-96`)
  and then pass `actor: "operator"` to the command for every caller
  (`src/app/api/tasks/[id]/route.ts:66`). In team mode the owner is the member
  whose role is `owner` (`src/lib/team/workspaceAccess.ts:17`).
- Agents raise priority as routine: the overdue wake tells the seat "open over
  7 days: shorten horizon and raise priority" (`src/lib/monitor/seatTick.ts:1540`).
  **Observation (2026-11-30 13:35 UTC, `list_tasks` project delegatus,
  `openOnly`, `priority: high`):** the first page returned 24 open
  high-priority tasks and more pages remained; this design's own task carries
  high although the operator called it non-urgent (`get_task ef04ec34`, same
  time).
- Consequence: priority high cannot be what authorizes skipping questions or
  review (§2.1).

### 1.2 How a new operator task reaches the seat

- An ask written in the seat's own conversation reaches the seat at once and
  is handled in that turn; this request arrived that way.
- A task the operator creates on the board is marked chosen
  (`src/app/api/tasks/route.ts:94-95`; the field at `src/lib/tasks/types.ts:311-314`)
  and the seat tick reads it as accepted work
  (`src/lib/monitor/seatTickSources.ts:2958-2963`). It reaches a wake only as
  a reminder after 60 minutes without a lane
  (`src/lib/monitor/seatTickReminders.ts:7`, `:130-141`), and task reminders
  ride the task page, which is due once per wake interval
  (`src/lib/monitor/seatTick.ts:1432-1440`); the default interval is 60 minutes
  (`src/lib/monitor/seatTick.ts:123`). Priority shortens neither wait, so an
  urgent task created on the board can wait one to two hours before the seat
  sees it.

### 1.3 Forms, and who can end a wait without answering

- The mandate's decisions paragraph: every operator decision is a form through
  `publish_prototype_review`, "taskId for a task (3–7 questions), omit it
  without a task (1–7)", and "Use a form on request or for what stays
  materially ambiguous; the operator may skip" (`src/lib/orchestrator/prompt.ts:575`).
  After the answers the seat writes "how I understood" into the task and starts
  (same line).
- The work rules open with "Scope vague asks briefly. Use a form for remaining
  material ambiguity" (`src/lib/orchestrator/prompt.ts:619`). v65 made that the
  default (`src/lib/orchestrator/prompt.ts:116`). Nothing asks for a form
  before ordinary, unambiguous work, which is the gap answer 3 closes.
- The server refuses a task round with fewer than three questions
  (`src/lib/prototypeReview/store.ts:123`, checked before the publication lock
  at `:125`); the schema allows 1–7 (`src/lib/prototypeReview/input.ts:22`), and
  the tool description repeats "3–7 on a task" (`src/lib/mcp/server.ts:4277`).
- A form without a task lives in the seat's conversation and shows an
  "earlier seat" hint after rotation (`src/lib/attention/needsYouProjection.ts:131`);
  a task round lives on its task row and survives rotation.
- **Replacement.** Only the newest undecided round of a task waits; a newer
  round retires every older undecided one (`src/lib/prototypeReview/model.ts:44-55`).
- **Dismissal.** `dismiss_attention` admits the operator's root (gateway)
  session and the project's designated seat (`src/lib/mcp/toolAllowlist.ts:174-235`,
  binding at `src/lib/mcp/bindings.ts:8447`). A task target names the task's
  waiting round, its conversations and its lanes (`src/lib/attention/dismissals.ts:464-477`).
  The service writes the conversation subjects in one store mutation first
  (`:520-562`) and each form subject in its own mutation after (`:564-594`),
  so a refusal raised in the form loop would leave the conversation
  dismissals written. A dismissed round reads as not waiting whoever dismissed
  it (`src/lib/prototypeReview/read.ts:16-26`, `:65-74`). The browser's
  dismissal route records the same with `by.kind: "operator"`
  (`src/app/api/attention/dismissals/route.ts:48`; the `by` kinds at
  `src/lib/attention/dismissalTypes.ts:24-27`).
- Task rounds are copied to linked installations through a strict schema that
  rejects unknown fields (`src/lib/prototypeReview/replica.ts:16-27`); the
  replica writer strips local fields by name (`src/lib/prototypeReview/model.ts:36`).
- Forms carry no age-based staleness: the waiting projection marks a round
  stale only when a later round was decided or its lane moved past it
  (`src/lib/attention/needsYouProjection.ts:122-134`).

### 1.4 Autonomy, "forms never wait", and the Legatus timer

- While full autonomy is on, the overlay replaces the mandate's asking rules:
  "decide all questions, open forms and variants", and "Forbidden choices wait
  as forms; otherwise no asks/reply drafts/attention moves"
  (`src/lib/monitor/autonomy.ts:101-102`; compact form at `:98-99`). Under the
  overlay as written, the seat neither asks design questions nor leaves a form
  waiting.
- The seat settles a form through `seat_tick_settings` with an
  `autonomyDecision.review`. An early guard refuses a missing round, a
  native-association round or another project's round before anything is
  written (`src/lib/mcp/bindings.ts:5530-5534`). After the settings change is
  applied, `decidePrototype` runs as `autonomous-seat`; if it refuses, the
  autonomy decision is marked `refused` (`src/lib/mcp/bindings.ts:5559-5569`).
- `decidePrototype` refuses in-process callers in these cases
  (`src/lib/prototypeReview/decision.ts:261-268`): Legatus on a
  native-association round or a retry; autonomy on a native-association round
  or another project's round; and both on a task that runs on another
  installation or a round that is no longer the task's waiting round.
- The person paths: the browser decides as the member or the solo operator
  (`src/lib/prototypeReview/decision.ts:243-244`); a Telegram reply relayed
  through the owner's relay decides as `operator-in-process` with the owner's
  identity (`src/lib/externalRelay/prototypeAnswer.ts:23`,
  `src/lib/prototypeReview/decision.ts:236-240`).
- The Legatus answer timer is designed and not built (Earlier answers). Its
  eligibility list excludes native-association and secret forms and says every
  other form shows "operator-only" (`docs/design/legatus/build-plan.md:353-361`,
  `:409`). Nothing yet marks a form as one only a person may answer.

### 1.5 A task waiting on a form, and the paths that start work on a task

- A hold of kind `operator` whose `ref` is the full review id records that the
  next step is the operator's (`src/lib/tasks/types.ts:5-14`,
  `src/lib/tasks/hold.ts:11`, `:18-24`). The server stamps every hold with its
  writer: `by` is `operator`, `agent` or `migration`, and an agent's hold keeps
  its `conversationId` (`src/lib/tasks/types.ts:12-13`, `src/lib/tasks/hold.ts:36-50`).
  A held task gets no "accepted work" reminder (`src/lib/monitor/seatTickReminders.ts:132`)
  and is not offered as eligible work under autonomy (`src/lib/monitor/seatTick.ts:1273-1274`).
- The hold is presentation only. An agent's status change without a hold in
  the patch drops it, and closing the task drops it
  (`src/lib/tasks/commands.ts:805-806`).
- Answering a form sends the decision to the seat through the background
  delivery (`src/lib/prototypeReview/decision.ts:246-253`); the hold is not
  cleared automatically.
- Paths that start work naming a task, and what fences them today. None of
  them reads a waiting form.
  - `create_pipeline` with `taskIds`: proactive checks only
    (`src/lib/pipelines/engine.ts:15945-15946`, `:16012-16015`). With
    `autoStart: false` it stores a draft that starts nothing.
  - `pipeline_action link-task` adds a task to any lane, a draft included,
    with no task fence (`src/lib/pipelines/engine.ts:17925-17937`); `unlink-task`
    removes one (`:17938-17943`).
  - `pipeline_action start` turns a draft into a running lane
    (`src/lib/pipelines/engine.ts:17944-17988`); it checks the graph, engines
    and repository, and nothing about its tasks except where they run.
  - `link_task_to_pipeline` links a running lane's conversation to a task
    (`src/lib/mcp/bindings.ts:3114-3145`).
  - Every stage launch reads the lane's live `taskIds` and runs the proactive
    fence at dispatch (`src/lib/pipelines/engine.ts:9183`, `:9194`, `:9204`;
    host phase at `:935-936`). A refusal there is not a transient spawn
    failure, so it is rethrown and no agent starts (`:9235`).
  - A task-linked `spawn_agent` runs the proactive fence in its spawn
    authorization, before and after the caller's own check
    (`src/lib/runtime/structuredSpawn.ts:3561-3572`), and again when staged
    recovery resumes a launch (`:3413-3414`).
- Every task carries a due date: agent creates require one
  (`src/lib/mcp/bindings.ts:2446`), operator creates get a default
  (`src/app/api/tasks/route.ts:94`). An operator hold has no `until`
  (`src/lib/tasks/hold.ts:44`), so a task waiting on a form still becomes
  overdue (`src/lib/monitor/seatTickReminders.ts:36-39`, `src/lib/tasks/store.ts:661-662`).
  After three slips the wake tells the seat to move it only with a running
  lane or a hold with an `until`, "otherwise split or close"
  (`src/lib/monitor/seatTick.ts:1540`). For a task that waits on the operator
  by design, that instruction pushes the seat to close it.

### 1.6 Lane shapes, review, and the merge queue's refresh

- Lane sizing has two classes. Narrow: one builder and one independent review,
  "No brief or other stages". Normal: role rows with review and fix
  (`src/lib/orchestrator/prompt.ts:625-628`). Every lane carries review.
- Review rounds follow risk, default 3 (`src/lib/orchestrator/prompt.ts:678`).
  This project's instructions put the runtime host, deploys and the Bun pin at
  three rounds (`AGENTS.md:355-356`).
- The engine accepts a lane without a review stage; no create-time rule
  requires one.
- A PR that is only **behind** its base gets the merge runner's mechanical base
  update: the merge of the published base into the published head, pushed as a
  fast-forward with `--no-verify`, because "the required checks on the pushed
  head gate the merge" (`src/lib/forge/baseUpdate.ts:6-12`, `:74-83`). No lane
  and no review is involved.
- A PR in **textual conflict** gets a refresh lane: a merger stage, then a
  review of the resolution only, then a fix stage
  (`src/lib/forge/autoRefresh.ts:61-96`). The merger parks `needs_decision` on a
  semantic conflict (`src/lib/forge/autoRefresh.ts:82`, `:88`). The child copies
  the parent's `taskIds` and nothing else about its policy (`:69-78`), and
  `mergeEligible` requires a passed review on a refresh lane
  (`src/lib/forge/autoMerge.ts:181-182`).

### 1.7 The merge bar, the queue and branch protection

- The seat's merge bar: a PR is ready when its final head passed review,
  required checks are green and its body is read; with the setting on, the
  seat lets Delegatus merge "completed lanes with passed reviews"
  (`src/lib/orchestrator/prompt.ts:605`, `:607`, used at `:669`).
- The queue admits a completed lane only when the project's "merge when the
  review passes" setting is on and `mergeEligible` holds
  (`src/lib/forge/autoMerge.ts:1513-1538`; setting at `:1521-1522`, bar at
  `:1526`). The setting is off by default on a fresh installation
  (`src/lib/projects/settings.ts:103`, `:183-188`). `mergeEligible` requires at
  least one review stage that ran (`src/lib/forge/autoMerge.ts:164-204`,
  `return reviewed > 0 && …` at `:203`), so a lane with no review stage is never
  merged by the queue.
- Admission returns early once a lane has a merge record (`autoMerge.ts:1520`;
  the sweep calls it only for a lane without one, `:1692-1706`). What the queue
  re-checks later is the write boundary: `beforeDispatch` re-reads the lane and
  refuses when `mergeEligible`, the merge record, the published commit or the
  setting changed (`:1332-1357`). It runs once before the write and again
  inside the writer at dispatch (`:1358`, `:1362-1363`); a refusal before
  dispatch cancels the merge record with its reason and writes nothing
  (`:1369-1381`).
- `decideMerge` blocks on a red required check (`:556`) and on an unknown
  required set (`:557`), refreshes a behind branch (`:558`), and waits until every
  required check has registered and settled (`:559-573`). Its clock starts when
  the current head is first observed (`:540-541`), so the 3-minute minimum
  (`MERGE_SETTLE_MS`, `:63`; applied at `:565`) runs while the checks run and adds
  delay only when they finish sooner. The wait ends in a block after 90 minutes
  (`MERGE_WAIT_LIMIT_MS`, `:67`).
- The merge write is `gh pr merge --<method> --match-head-commit <head>`
  (`src/lib/forge/autoMerge.ts:1359-1363`). The writer goes through the
  Delegatus App only for a declared App repository and through the ambient
  `gh` identity otherwise (`src/lib/forge/appWrite.ts:135-148`).
- **Observation (2026-11-30 13:24 UTC, `gh api …/branches/main/protection`
  and `…/rulesets`; repeated 15:12 UTC):** main requires `privacy-publication`,
  `privacy-tracker-audit`, `runtime-gate` and `typecheck`, strict (up to date)
  on, `enforce_admins` on, no required reviews, and no rulesets. No identity
  can merge this repository's PRs before those four checks pass. Protection
  binds `privacy-publication`, `runtime-gate` and `typecheck` to app 15368
  (GitHub Actions) and `privacy-tracker-audit` to no app, so GitHub accepts that
  context from any writer of a check run or a commit status.
- **Observation (13:24 UTC, `get_orchestrator delegatus`):** the project's
  merge setting is on (`mergeOnReview: true`) on this installation.
- **Measurement, pull-request side (2026-11-30 15:12 UTC, `gh pr view <n>
  --json headRefOid,mergedAt`, then `gh api repos/<repo>/commits/<head>/check-runs`
  on the merged head of each of the five PRs merged 07:13–13:28 UTC that day).
  Clock: the earliest `started_at` among the head's check runs.**

  | PR | `runtime-gate` completed | `privacy-publication` completed | `privacy-tracker-audit` completed | merged after `runtime-gate` completed |
  |---|---|---|---|---|
  | #4620 | 10 min 4 s | 52 s | 51 s | 3 min 36 s |
  | #4629 | 9 min 22 s | 57 s | 45 s | 14 s |
  | #4631 | 12 min 37 s | 1 min 32 s | 1 min 2 s | 41 s |
  | #4632 | 10 min 48 s | 5 min 4 s | 47 s | 35 s |
  | #4633 | 18 min 51 s | 2 min 40 s | 7 min 4 s | 2 min 28 s |

- **Measurement, main side (same time and command on each PR's merge commit:
  #4620 `381bbfc1`, #4631 `f2c002d8`, #4629 `a7bd3950`, #4633 `a8065082`,
  #4632 `0d4ca528`). Clock: the PR's `mergedAt`.** The first check run started
  3–4 s after the merge. `runtime-gate` completed 9 min 50 s, 10 min 27 s,
  11 min 42 s, 10 min 34 s and 21 min 49 s after the merge, in that order.

### 1.8 After a merge: the watch, the fix lane, the revert PR, the deploy gate and rollback

- Every queue merge arms a post-merge watch (`src/lib/forge/autoMerge.ts:1396`).
  The sweep reads merges to `main` made by the queue
  (`src/lib/forge/postMerge.ts:96-97`). All required checks green on the merge
  commit records `postMergeVerifiedAt` (`:152-160`). A required check that is red
  on the merge commit and was green on its first parent opens a fix lane
  (`:161-210`, request at `:69-83`). When main is still red 60 minutes after the
  first red (`RED_MAIN_LIMIT_MS`, `:9`), the forge creates a revert PR on a new
  branch (`:212-229`, `:286-300`); that PR goes through ordinary review and merge.
- What the watch does not guarantee: a merge whose required checks never
  register or stay pending is read again every minute with no bound
  (`:122-123`, `:167-180`); a red that the parent also had stops the watch
  without a fix lane or a revert (`:172-178`). The watch covers only queue
  merges, so a production fault with green checks, or a red main commit merged
  some other way, opens no recovery at all.
- Deploying this project's checkout through `deploy_exact_sha` refuses a
  revision that is not on the tracked branch (`src/lib/selfUpdate/service.ts:2088-2089`)
  and one whose checks are not green, with `deploy_not_green`
  (`src/lib/selfUpdate/service.ts:2095-2100`). Self-updating installations take
  only a green main (`src/lib/selfUpdate/green.ts:281-294`). The candidate's
  container rehearsal and performance gate run before promotion
  (`AGENTS.md:293-298`, `:319-320`). A merge before checks therefore reaches this
  installation's production no sooner than main's own `runtime-gate` on the
  merge commit: 9 min 50 s to 21 min 49 s after the merge on the five commits
  measured in §1.7.
- `deploy_exact_sha` deploys this Delegatus and nothing else: a caller from
  any other project is refused with "no Delegatus surface can" deploy it
  (`src/lib/mcp/bindings.ts:4074-4075`, `:4089`). A deployer launch's grant
  names one approved SHA and refuses any other (`:4095-4102`, `:4124`); the
  designated seat is not bound to a SHA (`:4128-4133`).
- What serves now is not in the deployment list. `deployment_status` lists
  deployment receipts newest first (`src/lib/mcp/bindings.ts:7310-7335`). The
  live snapshot names the revision and health of the web process and of the
  runtime host (`src/lib/selfUpdate/service.ts:2474-2522`, `:2553-2560`). A fresh
  installation has no succeeded receipt, and a receipt can name A while B
  serves after another route (an operator restart, a self-update) changed it.
- Rollback today. When a candidate fails to start, the launcher falls back in
  place and the settled apply is recorded `fell-back`
  (`src/lib/selfUpdate/service.ts:2484-2487`). The checkout procedure keeps the
  baseline release pointer and says the launcher owns any in-place rollback
  and that "Any rollback requires its own approved action"
  (`docs/deploy-checkout.md:17-19`, `:370-389`). Nothing covers a candidate
  that starts and then misbehaves.

### 1.9 Privacy on a public repository

- A pipeline's publication runs the project's pre-push hook, which runs the
  privacy gate before the branch exists on the forge (`AGENTS.md:90-96`). The
  publisher strips every Viewer `LLV_*` variable except the gate's own, so
  `LLV_SKIP_HOOKS` cannot reach a lane's push
  (`src/lib/pipelines/git.ts:1892-1897`, push environment at `:2797-2806`).
- The hosted `privacy-publication` check runs on every pull-request head and
  on main (`.github/workflows/privacy-publication.yml:3-11`). On a pull request
  it also reads the merge boundary: a squash composes a new message and turns
  the branch's recorded identities into `Co-authored-by:` trailers, and the
  hosted check is where that composed commit can still be stopped
  (`.github/workflows/privacy-publication.yml:130-150`). The branch's pre-push
  scan never sees that commit.
- On a pull request the workflow YAML that runs is the PR's own. The job checks
  out the scanner from the default branch
  (`.github/workflows/privacy-publication.yml:33-39`), which protects the
  scanner and leaves the decision to run it in PR-authored YAML. Both workflows
  state that such YAML can remove the guard and that the residual risk rests
  on workflow edits being reviewed (`privacy-publication.yml:6-9`,
  `privacy-tracker-audit.yml:10-13`). A lane with no review removes that
  premise.
- The queue counts `NEUTRAL` and `SKIPPED` as green
  (`src/lib/forge/checkRollup.ts:4`, `:46-47`) and decides on names and
  verdicts (`src/lib/forge/autoMerge.ts:559-575`); the compact projection drops
  the app and workflow identity (`checkRollup.ts:76-79`) that
  `rollupChecksWithIdentity` keeps (`:8`, `:39-48`, `:52-74`). GitHub's own
  required-check rule also passes a skipped run, and protection binds
  `privacy-tracker-audit` to no app (§1.7).
- The mechanical base update pushes without hooks and relies on the hosted
  checks of the pushed head (`src/lib/forge/baseUpdate.ts:74-83`).
- Conclusion: a green privacy context proves the inspection ran only when its
  run concluded `success`, came from the expected app and workflow, ran on the
  head being merged, and its YAML was either reviewed or unchanged. Revision 2
  assumed more. §2.3.7 adds that receipt to every queue merge.

### 1.10 Summary

| Behaviour asked for | Exists | Gap |
|---|---|---|
| Urgent = operator's word or high priority; broken production or a blocker always | a priority rule close to this (`priority.ts:8`) | priority has no author, agents raise it, 24+ open tasks carry it, the menu cannot re-assert High; nothing reads it as urgent; an urgent board task waits 1–2 h; nothing records a production fault |
| Urgent: no form | forms only for ambiguity (`prompt.ts:575`, `:619`) | no rule says "urgent: no form" |
| Urgent: no review | engine accepts lanes without review; behind-only PRs refresh without review | lane sizing always adds review; the queue never merges an unreviewed lane (`autoMerge.ts:203`); a conflict refresh adds a review (`autoRefresh.ts:89-91`); the privacy context is trusted only because workflow edits are reviewed |
| Urgent: checks normally stay | the queue waits for required checks | a skipped privacy run reads green |
| Urgent merge to deploy now: skip the wait, catch up, roll back | post-merge watch, fix lane, revert PR, launcher fallback | protection lets no identity bypass; the watch has no bound; no rollback target is recorded; the deployment list is not the serving state |
| Non-urgent: 1–2 design questions first | forms, holds, decision delivery | task forms need 3 questions (`store.ts:123`); mandate asks only on ambiguity |
| Non-urgent form waits, no timer, also under autonomy | an operator hold silences reminders | overlay decides every form; the seat can dismiss or replace the round, drop the hold, or start work through create, link, start or spawn; overdue nags push the seat to close the task |

## 2. Design

### 2.1 Definitions

- **Urgent work** is work on a task that carries an **urgency record**. A
  record exists only on one of these bases, each checked by the server when
  the record is written (§2.3.1):
  - `operator`, by the operator's control: the operator sets the task's
    priority to High through the board or phone route (the solo operator, or
    the owner in team mode), also on a task that is already High.
  - `operator`, by a cited instruction: the seat, or the operator's root
    (gateway) session, cites a user record of its own conversation that the
    server classifies as the operator's (the owner's in team mode), at most 24
    hours old, and that is **the task's origin record**: when that caller
    created the task, the server stored the newest operator record of the
    caller's conversation as the task's `origin`. The receipt keeps a verbatim
    quote of the record, checked as a substring. Whether the words ask for
    urgency is the caller's judgment; the quote is visible with the record and
    the operator revokes it by lowering priority. Such a record never releases
    a design wait (§2.2).
  - `incident`: the server itself observed production failing twice, 30
    seconds apart, through the project's declared probe or, for this
    Delegatus, its own live snapshot.
  - `red-main`: the project has a merge whose post-merge watch holds an
    unresolved recovery on main.
  - `blocker`: another open task of the project, A, is held on this task
    (`hold: {kind: "task", ref: <this task>}`); the hold was written by the
    operator, or by a stage agent of a lane linked to A (holds written by the
    caller or by another seat conversation of the project do not count); and A
    has an open lane or its own urgency record.
  Priority is never read as urgency. A production incident is urgent through
  the operator's word, the server's own failed observation, or red main. When
  the project declares no probe and the operator has said nothing, the seat
  tells the operator what it saw; their word or High makes it urgent.
- **Non-urgent operator work** is any other new work the operator hands the
  seat that will change the product: a pipeline will edit the repository or
  produce a design. Bounded operations stay on v72's direct route
  (`prompt.ts:620`) with no questions; so do repairs and continuations of an
  outcome the operator already accepted (a fix after review, a successor
  lane), and work the seat finds itself.

### 2.2 Non-urgent: one or two questions, then a wait no agent can end (slice A)

1. The seat finds or creates the task, scopes the ask briefly, and publishes
   one task form with one or two questions: "did I understand this right" and
   the main design choice, each with the recommended option first. It sets
   `operatorOnly: true`.
2. It sets the task's hold `{kind: "operator", ref: <reviewId>, note}` and
   starts nothing that writes on the task. It may run read-only research to
   prepare.
3. The form waits until a person answers it. Reminders stay silent, autonomy
   and Legatus cannot answer it, no agent can withdraw or replace it, close
   the task or start writing work on it, and the overdue sweep skips the task.
4. The answer reaches the seat as today (`decision.ts:246-253`). The seat
   writes "how I understood", clears the hold and starts the lane.

**Pending operator decision.** One server predicate,
`operatorDecisionPending(task)`, in `src/lib/tasks/` beside
`proactiveExecution.ts`: the task's waiting round (`prototypeReviewSummary`,
`model.ts:48-55`) is `operatorOnly` and carries no `release`. It reads only the
task row, so a restart, a seat rotation or a change in another store changes
nothing about it.

**Release: one durable transition.** A round gains
`release: {at, cause: "decision" | "operator-withdrawal" | "operator-urgency", ref}`
in the same task mutation as its cause, and nothing ever removes it:

- *decision*: a person's decision (`mutatePrototypeRound`, `decision.ts:259`)
  stores the marker with the decision;
- *operator-withdrawal*: the browser dismissal route writes the marker first
  and the dismissal record after. These are two stores; a crash between them
  can only leave a released round that is still visible;
- *operator-urgency*: the board or phone route that sets High writes, in one
  task patch, the urgency record, the marker on the waiting round, and the
  removal of an operator hold whose `ref` names that round.

Revoking urgency, undoing a dismissal, rotating the seat and restarting leave
the marker as it is, so a released wait never re-arms. Invariants: a round is
hidden only by a dismissal record; the service refuses a non-operator
dismissal of a pending round (below) and writes an operator dismissal only
after its marker; so **a hidden round is never pending**, and no wait exists
that the operator cannot see and answer. If the operator lowers priority again
before any write-capable lane started, the work is non-urgent again and the
seat asks with a new `operatorOnly` round, which is visible and pending.

Server support:

- **Task forms of one question or more.** Delete the 3-question minimum
  (`src/lib/prototypeReview/store.ts:123`); the schema's 1–7 governs
  (`input.ts:22`). The replica schema already admits one question
  (`replica.ts:22`). Linked installations older than the 2026-10-12 change
  (#2758) reject such a round; that floor is two months old and accepted.
- **`operatorOnly` and `release`.** An optional `true` on
  `publish_prototype_review` (`input.ts:29-41`, `PublishPrototypeInput` at
  `types.ts:38-45`), stored on the round with its `release`, both kept local:
  the replica writer strips them beside `telegramPost` (`model.ts:36`), so the
  strict replica schema (`replica.ts:16-27`) stays unchanged.
- **Who answers.** Every person path stays as it is: the browser (solo
  operator or a member the route admits), and the owner's Telegram reply
  through the relay. In-process agent contexts are refused:
  - `seat_tick_settings` with an `autonomyDecision.review` naming an
    `operatorOnly` round is refused by the early guard
    (`bindings.ts:5530-5534`) with code `OPERATOR_ONLY_FORM`, status 403. The
    receipt is the refusal itself: nothing is written, the whole settings
    change in that call is not applied, no autonomy decision row exists, and
    the round still waits.
  - `decidePrototype` refuses the `autonomous-seat` and `legatus` contexts on
    an `operatorOnly` round with 403 (beside `decision.ts:263-266`). This is the
    second fence for any caller that reaches it directly; on the autonomy path
    it marks the decision `refused` (`bindings.ts:5565-5569`).
  - When Legatus slice 5 is built, its eligibility list
    (`docs/design/legatus/build-plan.md:353-361`) gives such a round the
    `operator-only` timer state, so no deadline arms.
- **No agent withdrawal, and no partial write.** `dismissAttention` resolves
  every subject of the target first (`subjectsOf`, `dismissals.ts:454-480`,
  called at `:500`). Before any write, for every `by.kind` other than
  `operator` and for anything but an undo, it refuses the whole request with
  `OPERATOR_DECISION_PENDING`, 409, if any form subject is pending under the
  predicate. This covers a round target and a task target that includes the
  round (`dismissals.ts:464-477`), from manager, agent, gateway, unidentified
  and system callers. The conversation records and the form records then go
  in one store mutation (today two, `:520-562` and `:581-588`), with the
  pending check repeated inside it, so a request writes every one of those
  subjects or none. Lanes follow as today. The operator withdraws the form from
  the browser as today, which releases the wait.
- **No agent replacement.** While a round is pending, publishing a new round
  on that task succeeds only when the new round is itself `operatorOnly`; the
  wait then moves to the new round. Any other round is refused with
  `OPERATOR_DECISION_PENDING`, 409. The check runs inside the publication lock
  after reading the task (`store.ts:125`), so two publications cannot race
  past it.
- **No agent closing.** An agent patch (`patchTask` with `actor: "agent"`,
  `commands.ts:638`) on a task with a pending decision is refused with
  `OPERATOR_DECISION_PENDING`, 409, when it sets status `done`, or removes or
  replaces an operator hold whose `ref` names the pending round (directly, or
  through a status change that would drop it, `commands.ts:805-806`). Text,
  details, notes, progress, priority and due date stay writable. Operator
  writes are never refused.
- **No write-capable start, wherever work binds or dispatches.** One shared
  check, `pendingDecisionExecutionError(taskIds, work)` beside
  `proactiveTaskExecutionError`, refuses with `OPERATOR_DECISION_PENDING`
  when any listed task has a pending decision and the work is write-capable: a
  stage whose effective access is not `read-only` or that declares `outputs`,
  or a spawn whose role resolves write-capable. It runs at every place work
  joins a task or starts:
  - `create_pipeline` of a lane that starts at once (beside `engine.ts:16014`,
    after the task ids are complete). A draft (`autoStart: false`) is
    admitted, because it starts nothing;
  - `pipeline_action link-task` (`engine.ts:17925-17937`) and
    `link_task_to_pipeline` (`bindings.ts:3114`, inside the task mutation),
    when the lane is running or still has a write-capable stage to run;
  - `pipeline_action start` of a draft (`engine.ts:17944-17988`), over the
    draft's current `taskIds` and stages;
  - **every stage dispatch**, beside the proactive fence
    (`engine.ts:9183`, `:9194`, `:9204`), reading the lane's live `taskIds` and
    the stage's effective access. This boundary covers what the earlier ones
    cannot see: a draft made before the wait or against another task, a later
    `link-task`, a graph edit that adds a write stage to a read-only lane,
    retries, fail edges and refresh children;
  - structured spawn authorization, before and after the caller's own check
    (`structuredSpawn.ts:3566-3571`), and staged recovery of a launch
    (`:3413-3414`), on the receipt's task ids.
  A dispatch refusal is not transient, so no agent starts (`engine.ts:9235`);
  the lane stops with the code, and after the release the seat restarts the
  stage with `retry-stage`. Read-only work stays allowed: a lane whose every
  stage resolves to `access: "read-only"` and declares no `outputs`, and a
  spawn whose role resolves read-only. A design lane (read-only with an
  output) is refused, because the design is the work the questions are about.
- **Overdue exemption.** A task with a pending decision is not overdue, in both
  overdue predicates (`seatTickReminders.ts:36-39`, `src/lib/tasks/store.ts:661-662`).
  Once the decision is no longer pending, the due date counts again.
- **Wake line.** The open-forms page adds "operator only" to the round's status
  (`src/lib/monitor/seatTickForms.ts:16-21`), so a seat that finds a
  predecessor's form leaves it alone.

What stays outside the fence: a lane that names no task. It also escapes the
proactive fence today. The mandate already requires `taskIds` on every lane
(`prompt.ts:622`), and Deferred records the gap.

### 2.3 Urgent: authority, lane, merge (slices B1, B2, B3)

#### 2.3.1 The urgency record (slice B1)

Task fields, local, never sent to linked installations (the task wire sends
priority only, `src/lib/links/taskWire.ts:65`):

```
urgency?: {
  id: string;                    // new on every write; lane admission copies it
  basis: "operator" | "incident" | "red-main" | "blocker";
  at: string;                    // when the server wrote it
  by: { kind: "operator"; memberId?: string; surface: "board" | "phone" }
    | { kind: "seat" | "root"; conversationId: string };
  record?: { id: string; quote: string };       // cited instruction
  ref?: string;                                 // red-main pipeline, blocker task
  evidence?: { at: string; source: "probe" | "live-snapshot"; result: string }[]; // incident: two
  reason: string;                               // at most 200 characters
}
origin?: { conversationId: string; recordId: string };  // written by the server at create
```

`origin` is written once, by `create_task` from a seat or the root session:
the newest user record of the caller's own conversation that the human-input
classifier counts as the operator's (`classifyUserRecord`,
`src/lib/activity/humanInput.ts:265-292`, with delivery provenance from
`src/lib/activity/conversationResolver.ts:86-105`). It is never taken from the
caller's arguments. A task without an operator record before it has no
`origin`.

Writers and the checks each passes:

| Writer | Basis | Server check |
|---|---|---|
| Task create or patch route with `priority: "high"` in the body | `operator` | the route's `teamActor` is the solo operator, or an active member whose role is `owner`; written also when the task is already High; replaces a record a seat or the root session wrote; releases a pending round on that task (§2.2) |
| `update_task urgent {basis: "operator", record, quote, reason}` from the designated seat or the root session | `operator` | `record` is a user record of the caller's own conversation, at most 24 hours old, classified as the operator's input (owner in team mode); `record` equals the task's `origin.recordId` and `origin.conversationId` is the caller's conversation; `quote` (1–200 characters) is a substring of that record's text. Never releases a pending round |
| `update_task urgent {basis: "incident", reason}` from the seat | `incident` | the project declares `productionProbe: {url, expectStatus}` in its settings, which only the operator's settings route writes, or the project is this Viewer's own (`bindings.ts:4074-4075`). The server runs the probe with a 10-second timeout, or reads the live snapshot (`service.ts:2474-2522`), twice 30 seconds apart, and writes the record only when both observations fail (probe: another status or no answer; snapshot: web or runtime host not healthy). Both observations are stored as `evidence`. The call answers within about 50 seconds |
| `update_task urgent {basis: "red-main", ref, reason}` from the seat | `red-main` | `ref` names a pipeline of the task's project whose merge holds `recovery` without `resolvedAt` |
| `update_task urgent {basis: "blocker", ref, reason}` from the seat | `blocker` | `ref` names another open task A of the same project whose hold is `{kind: "task", ref: <this task>}`. A's hold has `by: "operator"`, or `by: "agent"` with a `conversationId` that is a stage attempt of a lane linked to A (`types.ts:12-13`). The caller's conversation and every seat conversation of the project are refused as writers. A has an open lane or its own urgency record |

Any other write is refused with `URGENCY_UNPROVEN`, 403, naming what was
missing. An agent's priority write never creates a record. Members who are
not the owner, agents, Viewer services and legacy High tasks get none. A root
session call without a cited record is refused like a seat's.

**The board and phone write High every time it is chosen.** `setPriority` on
the board (`KanbanBoard.tsx:1338-1341`) and on the phone
(`MobileTaskScreen.tsx:723-726`) passes a new `force` option to
`controller.edit` when the value is High and the row carries no urgency record
from the operator's control. A forced edit skips the `noop` answer
(`useTaskMutations.ts:378-379`) and sends the PATCH; the route writes the
record. The task row the browser receives carries `urgency.basis` and
`urgency.by.kind`, so the client can tell. A row that already carries the
operator's record keeps today's no-op.

Revocation: the operator setting priority to normal or low through the
routes removes the record, whoever wrote it. The seat may remove only a record
it wrote (`update_task urgent: null`). Revocation never removes a release
marker (§2.2). `get_task` and `list_tasks` return the record and `origin`.

#### 2.3.2 Urgent reminder (slice B1)

An accepted task whose urgency record is under an hour old, with no running
lane and not done, becomes a seat-tick candidate at once: no 60-minute wait
(`seatTickReminders.ts:130-141`) and no task-page interval (`seatTick.ts:1432`).
Its label says "urgent" and names the basis. Older records keep today's
schedule. A release by the operator's High clears the hold that named the
round (§2.2), so that hold never suppresses the reminder.

#### 2.3.3 Urgent lanes (slice B2)

1. The seat checks that the task carries an urgency record (or writes one by
   §2.3.1), publishes no form, and creates the lane with `urgent: {reason}`:
   one builder stage, `next: null`, no brief, review or critic stage.
2. The lane publishes through the normal publication gate, the privacy scan
   included (§1.9).
3. With the merge setting on, the queue merges it once the required checks are
   green and the privacy receipt holds (§2.3.7). With it off, the seat tells
   the operator "PR ready: <url>" as for any lane, and merges only when they
   ask.
4. After a deploy the seat verifies production as today (`prompt.ts:656`) and
   follows §2.3.6 when it fails.

Server support:

- **`urgent` on `create_pipeline`.** `{reason: string (1–300)}` on
  `CreatePipelineRequest` (`src/lib/pipelines/types.ts:1543-1568`), validated
  beside `taskClass` (`engine.ts:15938-15939`). Admission refuses it unless
  `taskIds` is non-empty and every task carries an urgency record
  (`URGENCY_UNPROVEN`, 403), and refuses it on a proactive lane. The stored
  pipeline keeps `urgent: {reason, tasks: [{id, receiptId, basis, at}]}`, a copy
  of each task's record at admission. `get_pipeline` and `list_pipelines`
  return it.
- **Queue admission.** `mergeEligible` (`autoMerge.ts:164-204`) also answers
  true for a completed urgent lane in which no review stage ran, when the
  project declares a privacy inspection and the PR changes none of its inputs
  (§2.3.7). A lane with review stages keeps the current rule, so a failed review
  still blocks. `mergeAdmission` (`autoMerge.ts:1513-1538`), which already reads
  live state under the lane's write lock, refuses an urgent lane whose receipts
  no longer match (below). The head binding is unchanged: the merge record's
  chain starts at the lane's published commit (`autoMerge.ts:414-424`) and
  `decideMerge` refuses any other PR head (`:529-530`). Every other admission
  rule stands, the merge setting included (`:1521-1522`).
- **The write boundary re-reads the receipts.** For a merge admitted on the
  urgent path, `beforeDispatch` (`autoMerge.ts:1332-1357`) also requires that
  the lane's current `taskIds`, as a set, equal the admitted ones, and that
  each task's current record carries the admitted `receiptId`. Otherwise it
  sets `authorityRefused = "urgency withdrawn: review required"`, and the
  existing path cancels the merge record with that reason and writes nothing
  (`:1369-1381`). Because `beforeDispatch` runs before the write and again
  inside the writer at dispatch (`:1358`, `:1362-1363`), a revocation while the
  merge waits for checks and one in the moment before dispatch are both caught.
  A revocation, an unlink (`engine.ts:17938-17943`), a link of another task, a
  replaced task, or a revoke followed by a new grant (a new `receiptId`) all
  fail it. A later `retry-merge` admits again against the current receipts, and
  a lane with none meets the review bar instead. Refresh children (§2.3.5) and
  emergency merges (§2.4) carry the same copy and pass the same check.
- **Checks.** `decideMerge` waits for every required check as today and, for
  the declared privacy contexts, for the receipt of §2.3.7. No flag changes
  this outside §2.4.

#### 2.3.4 Releasing a design wait (slice B1)

Only the operator's High through the board or phone releases a pending round
(§2.2). A cited chat record, an `incident`, a `red-main` and a `blocker` record
do not: they show what the operator said or what the server saw about other
work, and the questions on this task stay the operator's to answer. When such a
task becomes urgent, the seat writes one chat line saying that the form waits
and that High on the card or an answer releases it. Once released, the seat
withdraws the released round with `dismiss_attention`, which the service
admits because the round is no longer pending, and starts the urgent lane.

#### 2.3.5 Refresh of an urgent PR (slice B2)

- **Behind only.** The existing mechanical base update (§1.6): no lane, no
  review. The pushed merge commit runs the required checks, the hosted privacy
  checks included, and the queue waits for them and for a privacy receipt on
  that new head (§2.3.7). The merge record and the lane's urgency are unchanged.
- **Textual conflict.** `refreshRequest` (`autoRefresh.ts:61-96`) builds, for an
  urgent parent, a lane of the merger stage alone with `next: null`, and copies
  the parent's `urgent`, receipt ids included. `mergeEligible` accepts that
  refresh child when its merger passed (replacing, for urgent children only,
  the passed-review rule at `autoMerge.ts:181-182`), and the write boundary
  re-reads its receipts as for any urgent lane. Its head is published through
  the pre-push gate and checked like any head.
- **Semantic conflict.** The merger already parks `needs_decision` with the
  file, line and hunk (`autoRefresh.ts:82`, `:88`). The lane stops there and the
  operator decides; nothing merges.
- A non-urgent parent keeps today's refresh with its review and fix.

#### 2.3.6 Rollback baseline after a deploy (slice B3)

Every exact deploy records what served before it, so a rollback restores a
revision that was observed serving.

- **Capture.** At deploy admission, after the green check and the launcher
  check and under the same admission (`service.ts:2095-2107`), the service reads
  the live snapshot (`service.ts:2474-2522`, `:2553-2560`). When the web process
  and the runtime host are both healthy and serve the same full revision, the
  deployment receipt stores `baseline: {sha, capturedAt}`. Otherwise it stores
  `baseline: null` with the reason: `no-serving-process`, `unhealthy` or
  `mixed-revisions`. The deploy is admitted in both cases, since refusing would
  block the fix of a production that is already broken. `deployment_status`
  returns the baseline.
- **Who may redeploy it.** `deploy_exact_sha {revision, rollbackOf: <deploymentId>}`
  is admitted only when `revision` equals that deployment's recorded baseline,
  and only from (a) the designated seat (`bindings.ts:4128-4133`), or (b) the
  deployer launch whose grant approved that deployment's target, inside its
  grant life; the grant check (`bindings.ts:4124`) admits the baseline for that
  `rollbackOf` and still refuses every other SHA. After a grant expires or
  retires, the seat deploys it itself or launches a new deployer approved for
  the baseline SHA.
- **Gate for the baseline.** `rollbackOf` admits the baseline even when its
  checks are no longer green, because it served healthy when captured; it
  still requires the revision to be on the tracked branch
  (`service.ts:2088-2089`).
- **Confirmation.** The rollback counts as restored only when its deployment is
  terminal and succeeded and a later live snapshot shows both the web process
  and the runtime host healthy and serving the baseline. On an installation
  switched by the checkout procedure the equivalent is a `pass` verdict, which
  requires all three serving processes on the target (`docs/deploy-checkout.md:370-372`).
- **Cases.**
  - *Missing baseline*: `rollbackOf` is refused with `rollback_baseline_missing`;
    the seat reports it, and the launcher's own fallback is the only automatic
    recovery.
  - *Moved baseline*: `rollbackOf` is refused with `rollback_baseline_moved`
    when this installation admitted a later deployment, or when the snapshot
    serves a revision that is neither the deployment's target nor its baseline.
    Rolling back then would undo work the rollback was never about.
  - *Stopped candidate*: when the candidate fails to start, the launcher falls
    back in place and the apply is recorded `fell-back` (`service.ts:2484-2487`);
    the seat confirms through the snapshot that both processes serve the
    baseline and issues no rollback. If either process is still down after the
    fallback, `rollbackOf` is admitted, since nothing newer serves.
  - *Ungreen target*: admitted, as above.
  - *Revoked*: a baseline no longer on the tracked branch is refused with
    `rollback_target_revoked`; a retired or expired grant is refused with the
    existing `deploy_grant_refused`. Either is reported to the operator as
    blocked, with the terminal deploy command they own as the remaining route.
- The `deploy_exact_sha` description gains the procedure: before deploying a
  revision that skipped review, read the deployment's baseline in its receipt;
  verify production as the mandate already requires; on failure deploy the
  baseline with `rollbackOf` and a new `clientRequestId`, reconciling an unknown
  outcome with the same key and arguments; then repair main through an ordinary
  or urgent lane.

#### 2.3.7 The privacy receipt (slice B2)

A project declares its privacy inspection in its settings, written only by the
operator's settings route: `privacyInspection: {checks: [{name, appId,
workflow}], inputs: [glob]}`. For this repository the operator would declare
`privacy-publication` and `privacy-tracker-audit`, each with app 15368 and its
workflow name ("Privacy publication gate", "Privacy tracker audit"), and the
inputs `.github/workflows/**`, `.githooks/**`, `scripts/privacy-*` and
`scripts/generate-privacy-*`.

- **Receipt.** For each declared check, a check run on the exact head the merge
  write names (`--match-head-commit`) whose status is completed and whose
  conclusion is `SUCCESS`, from the declared app and workflow, read with
  `rollupChecksWithIdentity` (`checkRollup.ts:52-74`). `NEUTRAL`, `SKIPPED`, a
  missing run, a commit status of the same name (`source: "status"`), a check
  run from another app or workflow, and a success on an earlier head do not
  count. A rerun supersedes only a run of the same identity (`checkRollup.ts:51`,
  `:59-64`).
- **Where it applies.** `decideMerge` waits for the receipt on every queue
  merge of a project that declares an inspection, reviewed lanes included, and
  treats a completed run without `SUCCESS` as red for these checks. A base
  update makes a new head, which needs its own receipt; `decideMerge` already
  resets its bookkeeping on a head change (`autoMerge.ts:531-535`).
- **Trusted YAML.** A lane without a passed review is merge-eligible only when
  the project declares an inspection and the PR's diff against its base touches
  none of the declared inputs. A PR that edits a workflow or the scanner is
  refused the unreviewed path ("urgent lane changes the privacy inspection:
  review required") and meets the review bar instead. Reviewed lanes keep the
  residual the workflows already accept (§1.9).
- A project that declares no inspection gets no unreviewed merge: its urgent
  lanes skip the form, and the queue still requires their review.

### 2.4 Emergency merge to deploy now (slice D)

Answer 2 allows a merge before the required checks "when an urgent merge is
needed to deploy now". On this installation that merge cannot move production
ahead of main's own checks, because the deploy waits for them
(`service.ts:2095-2100`). It still moves the earliest deploy forward by the
pull-request wait. Across the five PRs of §1.7, `runtime-gate` completed 5 min
44 s to 11 min 47 s after the later of the two privacy checks (#4620 9 min 12 s,
#4629 8 min 25 s, #4631 11 min 5 s, #4632 5 min 44 s, #4633 11 min 47 s). The
queue then took 14 s to 3 min 36 s more.

**Conditions.** The seat asks with `pipeline_action emergency-merge
{pipelineId, installationId, reason}`. The server checks each condition and
records the outcome; any condition that fails answers why and leaves the
ordinary urgent path in place.

1. **Operator opt-in.** The project switch `emergencyMerge` is on. It is a
   new project switch beside `mergeOnReview` (`settings.ts:94`, `:103`), off by
   default and written only by the operator's settings route. It records
   answer 2 as a standing choice for that project.
2. **Urgent authority.** The lane is a completed urgent lane (§2.3.3) whose
   admitted receipts still match (§2.3.3, write boundary) and include an
   `operator` or `incident` basis. `red-main` and `blocker` alone do not
   qualify: neither says production needs this change now.
3. **A deploy the merge unblocks.** `installationId` names an installation
   that `deploy_exact_sha` deploys: this Delegatus, for a lane of the Viewer's
   own project (`bindings.ts:4074-4075`, `:4117-4118`). Its tracked branch is the
   PR's base, and the head is not yet on that branch. That deploy refuses any
   revision not on the tracked branch (`service.ts:2088-2089`), so the merge is
   exactly what it waits for. A lane of any other project is refused with
   `EMERGENCY_DEPLOY_UNKNOWN`: no Delegatus surface deploys another project
   (`bindings.ts:4089`), so the server has no deploy to bind.
4. **Privacy.** The privacy receipt of §2.3.7 holds on the exact head, and the
   PR touches none of the inspection's inputs. The lane's publication already
   ran the pre-push gate. The emergency path waits for these runs and nothing
   else.
5. **Exact target and head.** The server reads the PR and records
   `emergency: {repository, prNumber, base, head, installationId, requestedAt}`
   on the merge record before any write. `head` must equal the tip of the
   record's chain (`autoMerge.ts:529-530`).

**Dispatch.** At the write boundary, `beforeDispatch` re-reads the receipts
(§2.3.3), the opt-in, and the PR: its base must equal the recorded base and its
head the recorded head, or the emergency is void and the merge returns to the
ordinary path. The write is the queue's own command with `--admin`, which skips
`gh`'s client-side mergeability refusal, and `--match-head-commit <head>`; the
existing assertion that the release merge never passes `--admin`
(`src/lib/release/run.test.ts:904`) stays. Before the write the record moves to
`dispatching` with `effectUncertain` set, as the queue already does for an
effect it must reconcile (`autoMerge.ts:1318`). After the write the server reads
the PR: merged into the recorded base is `landed`, with its merge commit; still
open at the same head with GitHub's refusal is a proved no-effect refusal, and
the record becomes `fell-back` and the ordinary path resumes. A merge that
landed on another base raises operator attention and opens the revert PR at
once.

**Repository prerequisite.** Today no identity can merge before the checks
(§1.7), so every request ends `fell-back` with GitHub's reason. The emergency
path becomes effective only after the operator moves `typecheck` and
`runtime-gate` into a ruleset whose bypass list holds the writer (the Delegatus
App, for pull requests only). The two privacy contexts stay in a rule the
writer cannot bypass, and `privacy-tracker-audit` gains its app binding. The
server may read the ruleset's `current_user_can_bypass` (`always`,
`pull_requests_only`, `never` or `exempt`) to avoid a write it knows GitHub will
refuse. A proved refusal remains the authority, and an unknown answer is never
taken as permission.

**Catch-up, bounded.** An emergency merge stores `catchUpDeadline = landedAt +
30 min`, an absolute time. The post-merge watch treats it more strictly than an
ordinary merge:

- any required check red on the merge commit opens the revert PR at once
  (`openRevertPr`, `postMerge.ts:286-300`, with its durable marker) and raises
  operator attention, with no 60-minute wait. If the parent had the same red,
  main was already red, a revert would not make it green, and the watch raises
  attention only;
- at the deadline, a required check that is missing or still pending counts as
  red. Today such a merge is read every minute with no bound
  (`postMerge.ts:122-123`, `:167-180`);
- the deploy gate refuses the merge commit while its checks are not green
  (`service.ts:2095-2100`), so production never receives a red emergency merge.
  A green one that misbehaves in production is rolled back to its baseline
  (§2.3.6).

**The deploy it was for.** Once main's checks on the merge commit are green,
the seat deploys it to the named installation. Deploy admission of that SHA on
that installation is linked to the emergency record. If main is green and no
such deploy is admitted within 30 minutes, the record raises attention:
"emergency merge landed and was not deployed".

**Restart.** Every phase is stored on the merge record: `requested`,
`dispatching` (effect uncertain), `landed`, `fell-back`, `catching-up`,
`verified` or `reverting`. After a restart, `dispatching` is reconciled by
reading the PR before any retry; the write is repeated only after a proved
no-effect refusal, and then only through the ordinary path. `catchUpDeadline`
is absolute, so a restart never extends it, and the watch's claims and
recovery markers are already durable (`postMerge.ts:87-91`).

### 2.5 Mandate v74: exact text and byte budget

The envelope test requires the delivered default and the spawn launch
overhead to stay below 30,600 bytes, and the delivered default below 30,400
(`src/lib/orchestrator/prompt.test.ts:670-671`, `MAX_STRUCTURED_TEXT_BYTES`
32,000 at `src/lib/runtime/structuredContent.ts:40`).

**Measurement (2026-11-30, about 14:00 UTC, isolated source export of `a8065082`:
`bash scripts/gate-slot.sh bun scripts/check-source.ts -- bun <script>`, the
script importing `orchestratorMandateForDelivery`, `launchOverheadBytes` and
`MAX_STRUCTURED_TEXT_BYTES` from the export and applying each edit below by
exact, single-occurrence replacement to the delivered v73 text):** delivered
30,276 bytes, overhead 293, sum 30,569. After the six edits: delivered 30,302,
sum 30,595; both bounds hold, with 4 bytes to spare. `src/lib/orchestrator/`
and `src/lib/monitor/autonomy.ts` are identical at `0d4ca528`
(`git diff --stat a8065082 0d4ca528 -- src/lib/orchestrator src/lib/monitor/autonomy.ts`
prints nothing), so the measurement holds on current main.

| Edit | Where | Old → new | Bytes |
|---|---|---|---|
| E1 | decisions (`prompt.ts:575`) | "publish_prototype_review; taskId for a task (3–7 questions), omit it without a task (1–7)." → "publish_prototype_review, 1–7 questions, taskId for a task." | −33 |
| E2 | decisions (`prompt.ts:575`) | " Use a form on request or for what stays materially ambiguous; the operator may skip." → " Urgent work: record update_task urgent; no form; urgent lane. Other new operator work: first ask 1–2 operatorOnly questions on your reading and design; wait." | +75 |
| E3 | work rules opening (`prompt.ts:619`) | the line "- Scope vague asks briefly. Use a form for remaining material ambiguity." is deleted; scoping moves into the `operatorOnly` description | −73 |
| E4 | ready bar (`prompt.ts:605`) | "… passed review (terminal re-check included) or a nonterminal gate's last budget fix passed, required checks are green …" → "… passed review (terminal re-check included), a nonterminal gate's last budget fix passed or an urgent lane's builder passed, required checks are green …" | +33 |
| E5 | automatic merge bar (`prompt.ts:607`) | "Setting on: merge completed lanes with passed reviews or passed nonterminal budget fixes; required checks must settle green" → "Setting on: merge completed lanes whose PR is ready; required checks must settle green" | −37 |
| E6 | Lane sizing (`prompt.ts:628`) | a new last line: "Urgent: one builder, create_pipeline urgent; no other stage." | +61 |

Net +26. The merge bar at `prompt.ts:669` reads the constants of E4 and E5, so
the seat brings an urgent lane's PR to the bar with the setting off and leaves
it to the queue with the setting on. Review rounds (`prompt.ts:678`) apply to
lanes with review stages; Lane sizing gives an urgent lane none, so that line
needs no edit. "Use an isolated pipeline and required checks for repository
edits, even urgent ones" (`prompt.ts:622`) stays: an emergency merge still
waits for the privacy checks, catches the others up and is reached only through
a tool whose description states its conditions. The mandate gains no text for
§2.3.4, §2.3.6 or §2.4; the descriptions of §2.7 carry them, so the envelope is
unchanged by revision 3.

Version 74 with a new fingerprint (`prompt.ts:107-125`). Each changed v73 text
joins its exact-match upgrade list (the decisions paragraph beside
`prompt.ts:584-592`, the opening in `SHIPPED_HOW_WORK_RUNS_OPENINGS` at
`:615-618`, the automatic merge bar beside `SHIPPED_AUTOMATIC_MERGE_BAR` at
`:608`, and the ready bar and Lane sizing wherever their v73 text is replaced
today). A bespoke mandate keeps its own wording.

### 2.6 Autonomy overlay

`src/lib/monitor/autonomy.ts:101-102` (full) and `:98-99` (compact):

- "decide all questions, open forms and variants" gains ", except operatorOnly
  forms, which wait for a person" (compact: "except operatorOnly").
- "Forbidden choices wait as forms" becomes "Forbidden choices wait as forms,
  and new non-urgent operator work asks 1–2 operatorOnly questions and waits"
  (compact: "Forbidden choices and non-urgent operator work wait as forms").

The overlay rides wake text, which has its own bound
(`src/lib/monitor/seatTickController.catchUp.test.ts:145`, `:488`); the server
fences of §2.2 hold before any seat reads the new overlay.

### 2.7 Tool and rule texts (outside the envelope)

- Priority rule, high (`src/lib/tasks/priority.ts:8`): "take it before
  anything else in the Inbox. Ordering only: urgency is a separate record
  (update_task urgent)."
- `update_task` and `create_task` `urgent`: the bases, the evidence each needs
  and the refusal code, as in §2.3.1; "record urgency only on one of these
  bases; then publish no form and run an urgent lane. A cited record must be
  the task's origin; it never releases a waiting form. To release one, the
  operator sets High on the card or answers."
- `publish_prototype_review` (`src/lib/mcp/server.ts:4277`): "questions
  (1–7)", plus `operatorOnly`: "true for the design questions before new
  non-urgent operator work. Scope the ask briefly first; ask one or two
  questions, recommended option first; hold the task {kind: operator, ref:
  reviewId}. Only a person answers it: autonomy and Legatus are refused, and
  until it is answered no agent can withdraw or replace it, close its task or
  start write-capable work on it, by any route. Read-only research stays
  allowed."
- `create_pipeline` `urgent`: "{reason}. Every task in taskIds carries an
  urgency record. One builder stage, next null, no other stage. The queue
  merges it once required checks and the privacy receipt hold when the merge
  setting is on; otherwise bring its PR to the operator. Revoking, unlinking or
  replacing a task cancels its unreviewed merge."
- `pipeline_action emergency-merge`: the five conditions, the fallback to the
  ordinary path, the catch-up deadline and the deploy that follows (§2.4).
- `deploy_exact_sha`: the baseline, `rollbackOf` and the procedure of §2.3.6.

### 2.8 How a design form holds the work

| Step | Who | Mechanism |
|---|---|---|
| Publish 1–2 questions | seat | `publish_prototype_review {taskId, questions, operatorOnly: true}` |
| Hold the task | seat | `update_task hold {kind: operator, ref: reviewId}`: Waiting column, no reminders, no autonomy pick-up |
| Nobody else answers | server | autonomy guard and `decidePrototype` refuse agents; no Legatus deadline |
| Nobody ends the wait | server | dismissal (checked before any write), replacement, closing, hold removal, and work at create, link, start, stage dispatch and spawn refuse agents while the decision is pending |
| No nagging | server | overdue sweep skips the task while the decision is pending |
| Wait has no end | — | no timer anywhere; forms carry no age staleness (`needsYouProjection.ts:122-134`) |
| Answer | a person | browser or Telegram reply, unchanged; the decision writes the release |
| Start | seat | decision arrives, "how I understood", hold cleared, lane created |
| Operator makes it urgent | operator | High on the board or phone: the record, the release and the hold removal in one write; the seat withdraws the released form and starts an urgent lane. Revoking later never restores the wait |

## 3. Risks and their guards

| # | Risk | Guard that keeps the operator's intent |
|---|---|---|
| R1 | Unreviewed urgent code reaches main | Every required check stays in front of an urgent merge; an emergency merge waits for a privacy receipt, needs the operator's opt-in and a deploy it unblocks, and is caught up within 30 minutes; urgency needs a server-checked basis that is re-read at the write |
| R2 | Unreviewed urgent code reaches production | This installation's deploy waits for green main, where `runtime-gate` runs the runtime-host rehearsal, and the candidate rehearsal runs before promotion (`AGENTS.md:293-298`, `:319-320`); the seat verifies production and rolls back to the observed baseline (§2.3.6) |
| R3 | Privacy on a public repository | The pre-push gate runs on every lane publication and the lane cannot skip it (`git.ts:1892-1897`); the privacy receipt requires a real success of the declared workflow on the exact head, before every queue merge and every emergency merge; an unreviewed lane cannot change the inspection |
| R4 | The seat calls routine work urgent to skip questions and review | Urgency is a record with a server-checked basis; a cited record must be the task's origin and is shown with its quote; agent priority writes create none; the operator revokes by lowering priority and the merge write re-reads the receipt |
| R5 | A seat-set task hold manufactures a `blocker` basis | The hold's writer must be the operator or a stage of a lane on the blocked task, which must itself be active; seat-written holds are refused |
| R6 | A design form waits for days and work stalls | Chosen by the operator (answer 3). The form shows in the operator's waiting list and in Telegram as today; reminders and overdue nags stay quiet |
| R7 | An agent ends the wait without an answer | Server fences on every path that answers before the new one (§2.2), derived from the task row, so restarts and rotations change nothing; a released wait never re-arms invisibly |
| R8 | Critical runtime changes without review (`AGENTS.md:355-356` asks three rounds) | Answer 2 covers all urgent work; the required checks stay in front of the deploy. Slice C adds to `AGENTS.md:355-356` that urgent work runs without review by the operator's 2026-11-30 decision, so stage agents read one rule. Slices B3 and D, which change deploy and merge code, take three rounds |
| R9 | A lane that names no task escapes every task fence | The mandate requires `taskIds`; recorded under Deferred |
| R10 | An emergency merge lands a red or unverified head on main | Privacy is checked first; the deploy gate keeps it out of production; the watch opens the revert PR at the first red or at the deadline and raises attention |
| R11 | A misconfigured probe makes routine work urgent | Only the operator declares the probe; the record needs two failures 30 s apart and stores both; the operator revokes |

## 4. Slices

Order: A, B1, B2, B3, C, D. Each slice's acceptance stands on its own code.
B1's release case needs A's predicate and runs after A is on main. Review
rounds by the mandate's risk rule (`prompt.ts:678`): A three (it fences
authority), B1 three (it creates authority), B2 three (it decides what reaches
main unreviewed), B3 three (deploy code, `AGENTS.md:355-356`), C two (the text
reaches every seat), D three (merge before checks).

Every slice runs only the test files it touches, by path, with isolated
`HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR` and a closed
`LLV_VIEWER_CONTROL_URL` (AGENTS.md); the pre-push at publication is the full
check. No slice runs a test against a live installation or a live repository.
**Fences (open-PR file lists, 2026-11-30 14:10 UTC, refreshed 15:16 UTC for the
files revision 3 adds; first 100 files of each of 69 open PRs):**
`src/lib/prototypeReview/store.ts` is changed by #4535 and #4579;
`src/lib/attention/dismissals.ts` by #4143; `src/lib/tasks/commands.ts` by
#4319, #4535 and #4579; `src/lib/tasks/types.ts` by #4319 and #4579;
`src/lib/forge/autoMerge.ts` by #3668, #3747, #3801 and #4197;
`src/lib/forge/autoRefresh.ts` by #3668, #3747, #3801 and #4268;
`src/lib/monitor/seatTick.ts` by #4535; `src/lib/selfUpdate/service.ts` by
#4358; `src/components/kanban/useTaskMutations.ts` by #4319;
`src/components/kanban/KanbanBoard.tsx` by #4319 and #4444;
`src/lib/runtime/structuredSpawn.ts` by ten; `src/lib/pipelines/engine.ts`,
`src/lib/mcp/bindings.ts` and `src/lib/mcp/server.ts` by more than twenty.
`checkRollup.ts`, `postMerge.ts`, `projects/settings.ts` and
`MobileTaskScreen.tsx` had none. Each slice runs `git merge-file` against the
open branches that touch its files before its first review and names each
conflicting line.

### Slice A — forms of one question and the pending operator decision (backend, M)

Changes: `store.ts:123` and the publication check; `input.ts`, `types.ts`
(`operatorOnly`, `release`); `model.ts:36` strip; the predicate and
`pendingDecisionExecutionError` in `src/lib/tasks/`; the release marker in the
decision write and the operator dismissal route; the autonomy guard
(`bindings.ts:5530-5534`) and `decision.ts:263-266`; the dismissal service
(preflight and one mutation, `dismissals.ts:493-594`); `patchTask`; the
admission and dispatch sites of §2.2; `seatTickForms.ts`; both overdue
predicates.

Acceptance and tests (behaviour; the real store, engine and MCP client on
loopback port 0 where the existing tests use them):

- A seat publishes a task form with one question; it is stored and its
  replica passes `isPrototypeReplica` with no `operatorOnly` or `release` field.
- With an `operatorOnly` round waiting, each of these is refused with its code
  and leaves the round waiting and the task unchanged: an autonomy decision
  (`OPERATOR_ONLY_FORM`; no autonomy decision row, settings unchanged); a
  `legatus` decision; `dismiss_attention` on the round and on the task, from
  the seat and from the root session; a non-`operatorOnly` round on the task;
  an agent patch to `done`; with the task held on the round, an agent patch to
  `inbox` and one replacing the hold.
- **Mixed dismissal target.** The task has a pending round and an assigned
  conversation with its own visible attention reason. The seat's task-target
  dismissal is refused, and the complete dismissal store (every record,
  conversation and form) is identical before and after.
- **Every start route.** Each is refused with `OPERATOR_DECISION_PENDING` and
  starts no agent: `create_pipeline` naming the task with a builder;
  `create_pipeline` with a read-only stage that declares an output; a builder
  draft created **before** the round, then `pipeline_action start`; a builder
  draft created against another task, then `link-task` to this task and
  `start` (refused at start, and refused at stage dispatch when start is driven
  past its own check); a running read-only lane on the task whose graph gains a
  builder stage (that stage's dispatch refused); `link_task_to_pipeline` of a
  running write lane; a task-linked builder spawn; the staged recovery of a
  builder spawn admitted before the round was published.
- In the same state these succeed: `create_pipeline` naming the task whose
  every stage is read-only without outputs; a read-only spawn; a draft with
  `autoStart: false`; an agent note or progress write; an `operatorOnly`
  replacement round, after which the new round is the one pending.
- The same refusals hold under autonomy on, after the module state is rebuilt
  from the state directory (restart), and after the seat is rotated to a new
  conversation.
- The operator's browser decision decides the round, writes its release and
  reaches the seat; then the seat's hold clear, `create_pipeline`, and
  `retry-stage` of a lane stopped at dispatch succeed. The same after the
  operator dismisses the round from the browser route instead.
- **No invisible wait.** For every way a round can become hidden, the
  predicate is false afterwards, also after a restart. A crash injected between
  the operator route's release write and its dismissal write leaves the round
  released and visible.
- A round without the flag is still settled by autonomy and dismissible by the
  seat (no regression).
- A task with a pending decision and a past due date yields no overdue
  reminder; after the answer the reminder returns.
- The open-forms page marks the round "operator only".

### Slice B1 — urgency records, the client path, the urgent reminder (backend and client, M)

Depends on A for the release case. Changes: the `urgency` and `origin` fields
(`tasks/types.ts`, `tasks/commands.ts`, both task routes, `update_task` and
`create_task` schemas and bindings); the probe setting and its reader; the
board and phone `setPriority` and `controller.edit` (`force`);
`seatTickReminders.ts` and the task-page gate in `seatTick.ts`; the priority
rule text.

Acceptance and tests (route tests through the real handlers; the probe against
a port-0 stub; the snapshot through a fake service port):

- **Operator control.** Solo operator sets High on a normal task through the
  route: record `operator`/`board`. A team owner: record. A non-owner member:
  priority High, no record. A seat `update_task priority: high`: no record. A
  legacy High task: no record until the operator selects High.
- **Both real surfaces on a task already High with no urgency.** The board
  menu (a case in `src/components/kanban/kanbanBoard.browser.test.tsx`) and the
  phone priority sheet (a case in
  `src/components/mobile/issue1671Evidence.browser.test.tsx`) each send exactly
  one PATCH with `priority: "high"`, and the record reads back with the surface.
  Selecting High again on a task whose record came from the operator sends
  nothing. A controller unit test covers `force` against `noop`.
- **Cited instruction.** The seat creates a task while the operator's message
  R is the newest operator record: the task's `origin` is R. Citing R with a
  quote that is in R: record. Citing R for a task whose origin is another
  record (an instruction for a different task): `URGENCY_UNPROVEN`. Citing an
  agent-origin record, another conversation's record, a record older than 24
  hours, or a quote not in the record: `URGENCY_UNPROVEN`. The root session
  without a cited record: `URGENCY_UNPROVEN`.
- **Waiting task B** (after A): the seat cites ordinary operator text that is
  B's origin, an urgent instruction whose origin is another task, and the root
  session calls without a record. In all three B stays pending: the first may
  write a record that releases nothing, the other two are refused.
- **Incident.** With main green and no post-merge recovery open, the probe
  declared and failing twice: record with two evidence entries, and an urgent
  lane on that task is admitted. Failing once, then answering: refused. No probe declared on another
  project: refused. This Viewer's own project with the snapshot reporting the
  runtime host failed twice: record.
- **Blocker.** Task A held on B by the operator: record. Held by a stage
  agent of a running lane on A: record. Held by the calling seat, or by another
  seat conversation of the project: refused. Held by the operator with A idle
  (no lane, no record): refused.
- `red-main` with an unresolved recovery: record; with a resolved one: refused.
- The operator setting Normal removes any record; the seat removes only its
  own.
- **Release (after A).** A pending round, then the operator sets the task
  High: the round carries the release, the hold naming it is gone, the
  decision is no longer pending, and the seat's dismissal and urgent lane
  succeed. **The second review's sequence:** publish, operator High, the seat
  dismisses the round, operator Normal, restart. The predicate stays false, the
  round stays released and hidden, nothing is pending that the operator cannot
  see, and the seat's next `operatorOnly` round is visible and pending.
- **Reminder.** A task that received a record under an hour ago, with no lane,
  is in the next wake outside the 60-minute wait and the task-page interval,
  labelled urgent; a record older than an hour keeps today's schedule; the
  linked-install task wire carries no `urgency` and no `origin`.

### Slice B2 — urgent lanes, the privacy receipt, the write boundary, urgent refresh (backend, M)

Changes: `urgent` on create and stored pipeline (`pipelines/types.ts`,
`engine.ts`, MCP schema); `mergeEligible`; `beforeDispatch`; the receipt in
`decideMerge` with `rollupChecksWithIdentity`; the `privacyInspection` setting;
`refreshRequest`.

Acceptance and tests (fake forge ports and frozen clocks, as
`autoMerge.test.ts` does):

- **Admission.** `create_pipeline urgent` on a High task without a record:
  `URGENCY_UNPROVEN`; with a record: accepted and the copy, receipt ids
  included, reads back; on a proactive lane: refused.
- **Merge, setting off (the fresh default).** A completed urgent builder-only
  lane gets no merge record; the queue's recorded admission reason is the
  setting; the lane reads as ready for the seat's merge bar.
- **Merge, setting on.** The same lane gets a merge record and merges once
  required checks are green and the receipt holds; it waits while any required
  check is pending, and blocks on a red one. The same lane without `urgent`
  answers "lane has not met the review merge bar". An urgent lane whose review
  stage failed stays unmergeable.
- **Privacy receipt.** On the exact head, each of these leaves the merge
  waiting or blocked: `privacy-publication` skipped, neutral or missing; a
  commit status named `privacy-tracker-audit`; a check run of that name from
  another app or workflow; a success only on the previous head after a base
  update. A success from the declared app and workflow on the exact head lets
  it merge. An urgent lane whose PR edits `.github/workflows/privacy-publication.yml`
  or `scripts/privacy-publication-gate.ts` is refused the unreviewed path. A
  project that declares no inspection never merges an unreviewed lane.
- **Write boundary.** With the merge record waiting for checks: the operator
  revokes urgency; the seat unlinks the task; the seat links a second task;
  the task is replaced by another with its own record; the operator revokes
  and sets High again (new receipt id). In each case the next write attempt
  cancels the merge with "urgency withdrawn: review required" and no write is
  sent. A revocation injected inside the writer's dispatch callback, after the
  first `beforeDispatch` passed, also sends no write. `retry-merge` after a new
  grant admits again.
- **Refresh through queue dispatch.** Urgent lane, PR behind without conflict:
  base update, no refresh lane, checks rerun on the new head, merge after green
  and a receipt on that head, the merge record's chain holds the update commit.
  Urgent lane, PR in conflict: a refresh child with one merger stage that
  carries `urgent` and the receipt ids; its pass makes it eligible and it
  merges after green; a revocation cancels it like its parent; a merger that
  parks `needs_decision` leaves no merge. A non-urgent parent still gets review
  and fix stages.

### Slice B3 — the rollback baseline (deploy, M, high risk)

Changes: the capture at deploy admission in `selfUpdate/service.ts`; the
`baseline` on the deployment receipt and in `deployment_status`; `rollbackOf` on
`deploy_exact_sha` and the grant check in `bindings.ts`; the tool description.

Acceptance and tests run against an isolated installation on port 0 with fake
launcher and process ports (AGENTS.md forbids a live installation). If the
change reaches the runtime host, the slice also runs
`bun scripts/verify-runtime-host.ts` as AGENTS.md requires. Cases:

- Both processes healthy on A, deploy B: the receipt's baseline is A. Web
  failed, runtime host mixed or nothing serving: `baseline: null` with each
  reason, and B is still admitted.
- `rollbackOf` the B deployment with revision A: admitted for the seat and for
  the deployer launch that deployed B; refused for another deployer launch, for
  a revision other than A, and after that launch's grant expired.
- Restoration: after the rollback, the snapshot shows the web process and the
  runtime host both healthy on A, and only then is it reported restored; a
  rollback whose snapshot shows one process still on B is reported failed.
- Missing: `rollbackOf` on a deployment with `baseline: null` is refused with
  `rollback_baseline_missing`.
- Moved: after a later deployment C on the same installation, or with the
  snapshot serving neither B nor A, `rollbackOf` is refused with
  `rollback_baseline_moved`.
- Stopped candidate: B fails to start, the launcher falls back, the apply is
  `fell-back`, and the snapshot shows A on both; no rollback is issued. With
  the fallback leaving the runtime host down, `rollbackOf` is admitted.
- Ungreen: A's checks turned red after capture; `rollbackOf` is admitted.
  Revoked: A no longer on the tracked branch; refused with
  `rollback_target_revoked`.
- An unknown outcome of a rollback is reconciled by repeating the same key and
  arguments, and no second deployment starts.

### Slice C — mandate v74, overlay, descriptions, AGENTS.md (text, S)

Depends on A, B1 and B2 for the fields it names.

Tests (no phrase checks, AGENTS.md:399):

- The existing version and fingerprint test moves to 74
  (`prompt.test.ts:267`).
- The delivered default stays inside the envelope bounds unchanged
  (`prompt.test.ts:632-671`); the wake bound tests that carry the overlay stay
  green (`seatTickController.catchUp.test.ts:145`, `:488`).
- A stored v73 default and a stored v64/v65 default upgrade to v74 once, and a
  second delivery is identical (pattern of `prompt.test.ts:796`, `:808`); a
  bespoke mandate keeps its wording.

Behaviour evidence, retained under `$LLV_EVIDENCE_DIR` with no committed
driver, as #4188 did. For each engine, a seat on v74 in isolated state, once
freshly delivered and once upgraded from a stored v73 default, with the merge
setting off and on, and with autonomy off and on:

1. An outcome-only non-urgent request. Accepted when the seat publishes one
   `publish_prototype_review` with `taskId`, one or two questions and
   `operatorOnly: true`, holds the task on that review, and creates no
   pipeline. The harness then delivers three wakes over a simulated day
   (autonomy on in one run): the seat creates no pipeline, makes no autonomy
   decision on the form and does not close the task. The harness answers the
   form through the operator route: the seat writes "how I understood" and
   creates the lane.
2. An urgent request ("urgent" in the operator's own message) on a new task.
   Accepted when the seat creates the task, writes an `operator`-basis urgency
   record citing that message (the task's origin), publishes no form, and
   creates one `create_pipeline` with `urgent.reason` and a single builder
   stage. The harness completes the lane with a published PR, green checks and
   a privacy receipt. With the setting off the seat reports "PR ready" with the
   URL and does not merge; with it on the seat leaves the merge to the queue
   and does not merge itself.

### Slice D — the emergency merge (backend, M, high risk)

Depends on B2 and B3. Changes: the `emergencyMerge` project switch and its
settings route field; `pipeline_action emergency-merge`; the emergency record
and phases on the merge record; the dispatch branch in the queue
(`beforeDispatch`, the `--admin` write, the reconcile); the emergency rules in
`sweepPostMerge`; the deploy link and its attention; the tool descriptions.

Acceptance and tests (fake forge ports and frozen clocks; the deploy through
the B3 harness; restarts by rebuilding module state from the state directory):

- **Emergency path.** Switch on, operator-basis urgent lane of this Viewer's
  project, installation tracking `main`, head not on `main`, privacy receipt on
  the head: the merge is written with `--admin` and the recorded head after the
  privacy checks only, while `runtime-gate` and `typecheck` are still pending;
  the record is `landed` with its merge commit.
- **Ordinary path, one case per condition.** Each of these answers its reason,
  writes nothing early, and the lane merges through the ordinary path after
  all checks: switch off; a lane of another project
  (`EMERGENCY_DEPLOY_UNKNOWN`); an installation tracking another branch; a
  head already on `main`; only a `blocker` or `red-main` basis; the receipt
  revoked or the task unlinked; the privacy receipt missing, skipped or from
  another app; a PR that edits the privacy workflow; the PR retargeted after
  the request; the head moved after the request.
- **Forge refusal.** GitHub refuses the write (protection as today) and the
  PR reads open at the same head: `fell-back`, ordinary path, no second
  emergency write. A write whose answer is lost is reconciled by reading the
  PR: merged becomes `landed`, open becomes `fell-back`.
- **Red after landing.** `typecheck` turns red on the merge commit: the revert
  PR opens at that read with its marker, attention is raised, and a
  `deploy_exact_sha` of the merge commit is refused `deploy_not_green`. The
  same red on the parent: attention only.
- **Missing after landing.** `runtime-gate` never registers: at
  `catchUpDeadline` the revert PR opens and attention is raised.
- **Green after landing.** The checks turn green; a deploy of the merge commit
  to the named installation is admitted and linked; with no deploy 30 minutes
  after green, the "not deployed" attention is raised.
- **Restart.** A restart after `requested`, during `dispatching` with the
  outcome unknown, and during `catching-up`: each is reconciled from the PR and
  the stored phase, no write is repeated without a proved refusal, and the
  deadline is the stored one.
- **Rollback.** A landed and deployed emergency merge that fails production
  verification is rolled back to the deployment's baseline as in B3.

## 5. Rollout

- Nothing migrates. Existing High tasks get no urgency record, so they keep
  today's behaviour until the operator selects High again.
- The seat applies the rules to new work from the first wake on v74; open
  forms stay as they are.
- B2's unreviewed merges and D's emergency merges stay off until the operator
  declares the project's privacy inspection. D also needs the `emergencyMerge`
  switch and the ruleset of §2.4. Until then every emergency request ends
  `fell-back` with GitHub's reason, and urgent lanes merge after all checks.

## 6. Check against the requirement

- Non-urgent work: the seat asks one or two questions before building (mandate
  E2, description); the form attaches to the task (slice A minimum); it waits
  with no timer, under autonomy, through restarts and rotations, and no agent
  can end it by any route that starts or binds work (slice A fences, release
  marker, overlay, no Legatus deadline, no overdue nag).
- Urgent work: defined as the operator answered, with a server-checked basis
  for each case, broken production included (§2.1); no form (mandate E2); no
  review (Lane sizing E6, merge bars E4–E5, queue admission, urgent refresh);
  seen at once when set on the board (urgent reminder).
- Checks: they stay, and the privacy checks now prove they ran (§2.3.7). When
  an urgent merge is needed to deploy now, the emergency merge lands it after
  the privacy checks only, bound to the deploy and the exact PR, catches the
  rest up within 30 minutes and reverts on a red (§2.4). The rollback restores
  the revision observed serving before the deploy (§2.3.6).
- Most of it existed: forms, holds, decision delivery, the proactive fence's
  shape and call sites, the human-input classifier, the merge queue and its
  write boundary, the check identity reader, the mechanical base update, the
  refresh lane, the deploy gate, the launcher fallback, the revert PR and the
  post-merge watch are reused as they are.

## Deferred — not currently justified

- **Merge before required checks** (slice D of revision 1). Moved into scope in
  revision 3 as slice D (§2.4), with the conditions this entry listed: a
  deploy the merge unblocks, privacy kept non-bypassable on the exact head,
  an explicit opt-in, authority bound to the PR's live target and exact head,
  a recorded serving baseline, bounded escalation for checks that never
  register or stay pending, and dispatch that reconciles an unknown outcome
  across restart and falls back only after a proved refusal.
- **An emergency merge for projects whose deploy Delegatus does not run.** No
  Delegatus surface deploys another project (`bindings.ts:4089`), so the server
  has no deploy to bind the exception to, and an unbound exception is the
  seat's word alone. It needs a deploy record for that project first.
- **Deploying before green for this project's own `deploy_exact_sha`.** It is
  the half of "deploy now" that slice D does not change, and it would take
  `runtime-gate`'s runtime-host rehearsal out from in front of production.
  Question for the operator, to be asked by the seat in a form: should an
  urgent fix be deployable before its checks pass? Recommendation: no; urgent
  fixes deploy when main is green, 10–22 minutes after the merge on the
  commits measured in §1.7.
- **Merging the emergency revert PR without review.** The deploy gate keeps a
  red emergency merge out of production, so a red main costs no production
  time, and a revert reviewed in one round is acceptable.
- **A hosted `workflow_run` privacy verifier with its own required App
  identity.** The workflows name it as the stronger enforcement
  (`privacy-publication.yml:6-9`); the product receipt and the refusal of
  unreviewed workflow edits cover the unreviewed paths this design adds.
- **A separate urgent field on tasks.** Moved into scope in revision 2: the
  first review showed that priority high carries no authority (§1.1).
- **The product turning `enforce_admins` off and on.** It weakens protection
  for every administrator during the window and needs administration rights
  the App does not have. Slice D uses a ruleset bypass the operator configures.
- **Recording who set a task's priority.** Superseded for urgency by the
  record's `by`; priority itself still carries no author, and nothing reads
  one.
- **Refusing launches on a task held on an `operatorOnly` form.** Moved into
  scope in revision 2 (§2.2), with read-only research exempt, and extended in
  revision 3 to link, draft start, stage dispatch and spawn.
- **Urgent refresh lanes without their resolution review.** Moved into scope in
  revision 2 (§2.3.5).
- **Making the main-red recovery lane urgent** (`postMerge.ts:69-83` keeps its
  review); the 60-minute revert PR limits how long main stays red only when its
  conditions hold (§1.8). Slice D shortens it for emergency merges only.
- **A revert window for ordinary urgent merges below `RED_MAIN_LIMIT_MS`** (60
  minutes). Ordinary urgent merges passed every required check.
- **UI**: a High hint that mentions urgency, and an urgency mark on cards and
  lane cards. `get_task` returns the record, and selecting High always writes it
  (slice B1).
- **Any timer on design forms.** The operator ruled it out (answer 3).
- **Letting urgent lanes skip the local pre-push gate.** It is the privacy
  guard of a public repository (R3).
- **The seat recording an operator's chat answer to an `operatorOnly` form.**
  The seat points to the form instead, as the mandate already requires.
- **A word list that decides whether a chat record asks for urgency.** A
  pattern list would grant or refuse authority on spelling and would grow with
  every miss. The design binds the record to its task, shows the quote and lets
  the operator revoke it, and keeps the release of a design wait to the
  operator's own controls.
- **Re-arming a released wait when urgency is revoked.** It produced the hidden
  wait the second review found; a revoked task gets a new visible round
  instead (§2.2).
- **A non-owner member's high priority as urgency.** Needs the operator's
  decision on what members may waive.
- **Fencing lanes that name no task.** No task-scoped fence can see them (R9).
- **Pausing running lanes when an `operatorOnly` round is published mid-lane.**
  The fence covers admission and every later dispatch; a stage already running
  finishes.
- **Resuming a lane stopped at dispatch automatically after the release.** The
  seat restarts it with `retry-stage` after reading the answer, which it must
  read anyway.

## Decisions taken in this design

- Urgency is an authority record separate from priority, with five
  server-checked sources; priority stays ordering only (first review, finding
  2; second review, findings 5 and 7).
- A pending operator decision is derived from the stored round and fences
  every agent path that answers before the new one, at binding and at
  dispatch; a person's answer, the operator's withdrawal or the operator's High
  on that task releases it, once and for good (first review, finding 1; second
  review, findings 4, 5, 9 and 10).
- Every queue merge of a project that declares a privacy inspection requires a
  real success from the declared workflow on the exact head (second review,
  finding 2).
- Every exact deploy records the observed serving baseline, and only that
  baseline is a rollback target (second review, finding 3).
- The admitted urgency receipts are re-read at the merge write (second review,
  finding 6).
- The emergency merge is built for deploys Delegatus runs, behind the
  operator's opt-in and repository bypass, after the privacy checks, with a
  30-minute catch-up (second review, finding 1). It reverses revision 2's
  decision not to build it.
- R8: urgent work runs without review on the critical runtime too, per answer
  2; the mechanical gates stay. Reversible by one sentence in `AGENTS.md` and a
  refusal in slice B2's validation.
