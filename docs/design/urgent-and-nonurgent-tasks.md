# Urgent and non-urgent tasks: questions first, or build at once

Status: design, board task `ef04ec34`, lane `b94674bf`. Revision 2, answering
the first review of 2026-11-30. Code read at main `a8065082` (2026-11-30); line
references are to that commit. Observations of the live installation and of
GitHub were made on 2026-11-30 between 13:24 and 14:11 UTC and are dated where
they are used.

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

**Should this be built: yes, in a smaller form than revision 1.** The operator
names the behaviour and the answers fix its shape. The design reuses every
existing mechanism it can and adds server support only where text alone cannot
keep the promise: a pending operator decision that no agent can end, an urgency
record that only the operator's own act or a fact the server can read creates,
and an urgent lane the merge queue accepts without review. Merging before the
required checks is not built. On this installation the deploy itself waits for
main's checks, so an early merge cannot put a fix into production now, and no
other deploy exists that the server could bind it to (§2.4).

## Earlier answers

`search_transcripts` (project-scoped, then unscoped, several phrasings in
English and Ukrainian) and `search_memory` found:

- PR #4188 (2026-11-18, mandate v72) routes urgent **operational** work (no
  repository edits) to one direct worker on a fast tier, and keeps repository
  edits in an isolated pipeline with required checks "even urgent ones"
  (`src/lib/orchestrator/prompt.ts:620-622`). This design keeps that line.
- `docs/design/operator-decision-forms.md` §2.1 (2026-10-12) lowered seat forms
  to 1–7 questions and kept 3–7 on a task as a "grill me" habit
  (`docs/design/operator-decision-forms.md:174`). Answer 3 asks for one or two.
- `docs/design/legatus/build-plan.md` slice 5 (2026-11-26) designs a deadline
  on every form Legatus can settle, after which Legatus takes the recommended
  options (`docs/design/legatus/build-plan.md:346-420`). It is not on main:
  `set_form_deadline` and any form deadline are absent from `src/` at
  `a8065082` (`grep -rn "set_form_deadline\|formDeadline" src` prints nothing).
- Seat transcripts of 2026-10-03 and 2026-11-01 record that the Delegatus
  GitHub App has no administration permission, cannot change `enforce_admins`
  and cannot bypass protection, and that `gh pr merge --admin` was refused
  under strict protection with `enforce_admins` on. The seat's local notes
  keep a manual practice from 2026-10-02 for a red main: an administrator turns
  `enforce_admins` off, merges the verified fix by its exact head and turns it
  back on. No product code does this (`grep -rn "\-\-admin\|enforce_admins" src/lib scripts`
  prints nothing).
- The proactive-work fence (`src/lib/tasks/proactiveExecution.ts:27-30`, `:96-106`)
  is the product's precedent for a task-scoped authority: "Adoption is a
  durable operator receipt, never a task field or a launch-body assertion",
  consulted at creation, dispatch, effect, merge and publication. The operator
  wait of §2.2 follows its shape.
- The first review of this design (2026-11-30, the previous stage of this
  lane) raised twelve findings. The table below maps each to its resolution.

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

## 1. Audit: what Delegatus does today

### 1.1 The urgency signal today is task priority, and it carries no authority

- A task's priority is `high`, `normal` or `low`; `normal` is never stored
  (`src/lib/tasks/types.ts:76-84`, `:289-291`).
- The rule both task tools publish for high is "take it before anything else
  in the Inbox: something broken for the operator, a blocker for other work, or
  asked for as urgent" (`src/lib/tasks/priority.ts:8`, rendered into the
  `create_task` and `update_task` descriptions at `src/lib/mcp/server.ts:4187`
  and `:4200`). It is close to answer 1; answer 1 names broken production where
  the rule names "something broken for the operator".
- The operator sets it from the card menu (`src/components/kanban/KanbanBoard.tsx:1338-1350`,
  `:1639-1649`) and on the phone (`src/components/mobile/MobileTaskScreen.tsx:723-729`,
  `:1109-1120`); agents set it through `create_task` and `update_task`. The
  menu's hint for High says only "Top of the Inbox" (`src/lib/i18n/en.ts:5776`,
  `src/lib/i18n/uk.ts:5690`).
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
  (`src/app/api/tasks/route.ts:94-95`; the field at `src/lib/tasks/types.ts:310-314`)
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
  round retires every older undecided one (`src/lib/prototypeReview/model.ts:44-52`).
- **Dismissal.** `dismiss_attention` admits the operator's root (gateway)
  session and the project's designated seat (`src/lib/mcp/toolAllowlist.ts:174-235`,
  binding at `src/lib/mcp/bindings.ts:8447`). A task target includes the
  task's waiting round (`src/lib/attention/dismissals.ts:464-478`), the round's
  dismissal is recorded (`:565-588`), and the read then reports no waiting
  round (`src/lib/prototypeReview/read.ts:74`). The browser's dismissal route
  records the same with `by.kind: "operator"`
  (`src/app/api/attention/dismissals/route.ts:48`; the `by` kinds at
  `src/lib/attention/dismissalTypes.ts:24-27`).
- Task rounds are copied to linked installations through a strict schema that
  rejects unknown fields (`src/lib/prototypeReview/replica.ts:16-27`); the
  replica writer strips local fields by name (`src/lib/prototypeReview/model.ts:36`).
- Forms carry no age-based staleness: the waiting projection marks a round
  stale only when a later round was decided or its lane moved past it
  (`src/lib/attention/needsYouProjection.ts:121-134`).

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
  (`src/lib/prototypeReview/decision.ts:262-268`): Legatus on a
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
  `src/lib/tasks/hold.ts:11`, `:18-22`). A held task gets no "accepted work"
  reminder (`src/lib/monitor/seatTickReminders.ts:132`) and is not offered as
  eligible work under autonomy (`src/lib/monitor/seatTick.ts:1273-1274`).
- The hold is presentation only. An agent's status change without a hold in
  the patch drops it, and closing the task drops it
  (`src/lib/tasks/commands.ts:805-806`).
- Answering a form sends the decision to the seat through the background
  delivery (`src/lib/prototypeReview/decision.ts:245-253`); the hold is not
  cleared automatically.
- Paths that start work naming a task, and what fences them today:
  `create_pipeline` with `taskIds` (proactive checks only,
  `src/lib/pipelines/engine.ts:15945`, `:16014`); `link_task_to_pipeline`,
  which links a running lane to a task with no task fence
  (`src/lib/mcp/bindings.ts:3114-3145`); and a task-linked `spawn_agent`,
  whose host staging runs the proactive fence on the receipt's task ids
  (`src/lib/runtime/structuredSpawn.ts:3413`). None of them reads a waiting
  form.
- Every task carries a due date: agent creates require one
  (`src/lib/mcp/bindings.ts:2446`), operator creates get a default
  (`src/app/api/tasks/route.ts:94`). An operator hold has no `until`
  (`src/lib/tasks/hold.ts:44-48`), so a task waiting on a form still becomes
  overdue (`src/lib/monitor/seatTickReminders.ts:36-39`, `src/lib/tasks/store.ts:662`).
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
  three rounds (`AGENTS.md:356`).
- The engine accepts a lane without a review stage; no create-time rule
  requires one.
- A PR that is only **behind** its base gets the merge runner's mechanical base
  update: the merge of the published base into the published head, pushed as a
  fast-forward with `--no-verify`, because "the required checks on the pushed
  head gate the merge" (`src/lib/forge/baseUpdate.ts:6-12`, `:74-83`). No lane
  and no review is involved.
- A PR in **textual conflict** gets a refresh lane: a merger stage, then a
  review of the resolution only, then a fix stage
  (`src/lib/forge/autoRefresh.ts:59-96`). The merger parks `needs_decision` on a
  semantic conflict (`src/lib/forge/autoRefresh.ts:82`, `:88`). The child copies
  the parent's `taskIds` and nothing else about its policy (`:70-78`), and
  `mergeEligible` requires a passed review on a refresh lane
  (`src/lib/forge/autoMerge.ts:182`).

### 1.7 The merge bar, the queue and branch protection

- The seat's merge bar: a PR is ready when its final head passed review,
  required checks are green and its body is read; with the setting on, the
  seat lets Delegatus merge "completed lanes with passed reviews"
  (`src/lib/orchestrator/prompt.ts:605-607`, used at `:669`).
- The queue admits a completed lane only when the project's "merge when the
  review passes" setting is on and `mergeEligible` holds
  (`src/lib/forge/autoMerge.ts:1513-1537`; setting at `:1521-1522`, bar at
  `:1526`). The setting is off by default on a fresh installation
  (`src/lib/projects/settings.ts:103`, `:183-188`). `mergeEligible` requires at
  least one review stage that ran (`src/lib/forge/autoMerge.ts:164-203`,
  `return reviewed > 0 && …` at `:202`), so a lane with no review stage is never
  merged by the queue.
- `decideMerge` blocks on a red required check (`:556`) and on an unknown
  required set (`:557`), refreshes a behind branch (`:558`), and waits until every
  required check has registered and settled (`:559-570`). Its clock starts when
  the current head is first observed (`:540-541`), so the 3-minute minimum
  (`MERGE_SETTLE_MS`, `:63`; applied at `:565`) runs while the checks run and adds
  delay only when they finish sooner. The wait ends in a block after 90 minutes
  (`MERGE_WAIT_LIMIT_MS`, `:67`).
- The merge write is `gh pr merge --<method> --match-head-commit <head>`
  (`src/lib/forge/autoMerge.ts:1359-1362`). The writer goes through the
  Delegatus App only for a declared App repository and through the ambient
  `gh` identity otherwise (`src/lib/forge/appWrite.ts:135-148`).
- **Observation (2026-11-30 13:24 UTC, `gh api …/branches/main/protection`
  and `…/rulesets`):** main requires `privacy-publication`,
  `privacy-tracker-audit`, `runtime-gate` and `typecheck`, strict (up to date)
  on, `enforce_admins` on, no required reviews, and no rulesets. No identity
  can merge this repository's PRs before those four checks pass.
- **Observation (same time, `get_orchestrator delegatus`):** the project's
  merge setting is on (`mergeOnReview: true`) on this installation.
- **Measurement, pull-request side (2026-11-30 14:05 UTC, `gh api
  repos/<repo>/commits/<head>/check-runs` on the merged heads of the five PRs
  merged 07:13–13:28 UTC that day: #4620, #4629, #4631, #4632, #4633):** from
  the first check run's start to `runtime-gate`'s completion took 9 min 22 s,
  10 min 4 s, 12 min 37 s, 10 min 48 s and 18 min 51 s. The queue merged
  14 s to 3 min 36 s after `runtime-gate` completed.
- **Measurement, main side (same time and command, on main commits
  `f2c002d8`, `a7bd3950`, `a8065082`):** `runtime-gate` completed 10 min 23 s,
  11 min 38 s and 10 min 30 s after the first check run started.

### 1.8 After a merge: the watch, the fix lane, the revert PR, and the deploy gate

- Every queue merge arms a post-merge watch (`src/lib/forge/autoMerge.ts:1396`).
  The sweep reads merges to `main` made by the queue
  (`src/lib/forge/postMerge.ts:96`). All required checks green on the merge
  commit records `postMergeVerifiedAt` (`:152-160`). A required check that is red
  on the merge commit and was green on its first parent opens a fix lane
  (`:161-210`, request at `:69-86`). When main is still red 60 minutes after the
  first red (`RED_MAIN_LIMIT_MS`, `:9`), the forge creates a revert PR on a new
  branch (`:212-230`, `:286-300`); that PR goes through ordinary review and merge.
- What the watch does not guarantee: a merge whose required checks never
  register or stay pending is read again every minute with no bound
  (`:122-123`, `:167-180`); a red that the parent also had stops the watch
  without a fix lane or a revert (`:172-178`).
- Deploying this project's checkout through `deploy_exact_sha` refuses a
  revision that is not on the tracked branch (`src/lib/selfUpdate/service.ts:2088`)
  and one whose checks are not green, with `deploy_not_green`
  (`src/lib/selfUpdate/service.ts:2094-2100`). Self-updating installations take
  only a green main (`src/lib/selfUpdate/green.ts:281-294`). The candidate's
  container rehearsal and performance gate run before promotion
  (`AGENTS.md:296`, `:319`). A merge before checks therefore reaches this
  installation's production no sooner than main's own `runtime-gate`, about
  10–12 minutes after the merge (§1.7).
- No rollback procedure is written down. The revision currently serving is
  the newest succeeded deployment that `deployment_status` lists
  (`src/lib/mcp/server.ts:4264`); it is on main and its checks were green when
  it was admitted.

### 1.9 Privacy on a public repository

- A pipeline's publication runs the project's pre-push hook, which runs the
  privacy gate before the branch exists on the forge (`AGENTS.md:88-96`). The
  publisher strips every Viewer `LLV_*` variable except the gate's own, so
  `LLV_SKIP_HOOKS` cannot reach a lane's push
  (`src/lib/pipelines/git.ts:1892-1897`, push environment at `:2797-2806`).
- The hosted `privacy-publication` check runs on every pull-request head and
  on main (`.github/workflows/privacy-publication.yml:3-11`). On a pull request
  it also reads the merge boundary: a squash composes a new message and turns
  the branch's recorded identities into `Co-authored-by:` trailers, and the
  hosted check is where that composed commit can still be stopped
  (`.github/workflows/privacy-publication.yml:130-149`). The branch's pre-push
  scan never sees that commit.
- The mechanical base update pushes without hooks and relies on the hosted
  checks of the pushed head (`src/lib/forge/baseUpdate.ts:74-83`).
- Conclusion: the hosted privacy checks are a merge guard that no branch scan
  replaces. This design never merges before them.

### 1.10 Summary

| Behaviour asked for | Exists | Gap |
|---|---|---|
| Urgent = operator's word or high priority; broken production or a blocker always | a priority rule close to this (`priority.ts:8`) | priority has no author, agents raise it, 24+ open tasks carry it; nothing reads it as urgent; an urgent board task waits 1–2 h |
| Urgent: no form | forms only for ambiguity (`prompt.ts:575`, `:619`) | no rule says "urgent: no form" |
| Urgent: no review | engine accepts lanes without review; behind-only PRs refresh without review | lane sizing always adds review; the queue never merges an unreviewed lane (`autoMerge.ts:202`); a conflict refresh adds a review (`autoRefresh.ts:89-91`) |
| Urgent: checks normally stay | the queue waits for required checks | none |
| Urgent merge to deploy now: skip the wait, catch up, roll back | post-merge watch, fix lane, revert PR | protection lets no identity bypass; this installation's deploy waits for green main regardless; no rollback procedure |
| Non-urgent: 1–2 design questions first | forms, holds, decision delivery | task forms need 3 questions (`store.ts:123`); mandate asks only on ambiguity |
| Non-urgent form waits, no timer, also under autonomy | an operator hold silences reminders | overlay decides every form; the seat can dismiss or replace the round, drop the hold or launch anyway; overdue nags push the seat to close the task |

## 2. Design

### 2.1 Definitions

- **Urgent work** is work on a task that carries an **urgency record**. A
  record exists only on one of these bases, each checked by the server when
  the record is written:
  - `operator`: the operator set the task's priority to high through the board
    or phone routes (the solo operator, or in team mode the owner); or the
    seat cites a record of its own conversation that the server classifies as
    the operator's input (owner in team mode); or the operator's root
    (gateway) session writes the record.
  - `red-main`: the project has a merge whose post-merge watch holds an
    unresolved recovery on main (main is broken, and under strict protection
    it blocks every merge).
  - `blocker`: another open task of the project is held on this task
    (`hold: {kind: "task", ref: <this task>}`).
  Priority is never read as urgency. A production incident is urgent through
  the operator's word or a red main; one the seat observes with no
  server-readable record gets the ordinary path (seat-found work asks no
  design questions, below, and keeps review).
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
4. The answer reaches the seat as today (`decision.ts:245-253`). The seat
   writes "how I understood", clears the hold and starts the lane.

**Pending operator decision.** One server predicate,
`operatorDecisionPending(task)`, in `src/lib/tasks/` beside
`proactiveExecution.ts`: the task's waiting round (`prototypeReviewSummary`,
`model.ts:44-52`) is `operatorOnly`, is not dismissed by the operator, and the
task carries no `operator`-basis urgency record written after the round was
published (§2.3). It reads only stored rows, so a restart or a seat rotation
changes nothing about it.

Server support:

- **Task forms of one question or more.** Delete the 3-question minimum
  (`src/lib/prototypeReview/store.ts:123`); the schema's 1–7 governs
  (`input.ts:22`). The replica schema already admits one question
  (`replica.ts:22`). Linked installations older than the 2026-10-12 change
  (#2758) reject such a round; that floor is two months old and accepted.
- **`operatorOnly`.** An optional `true` on `publish_prototype_review`
  (`input.ts:30-41`, `PublishPrototypeInput` at `types.ts:37-45`), stored on the
  round and kept local: the replica writer strips it beside `telegramPost`
  (`model.ts:36`), so the strict replica schema (`replica.ts:16-27`) stays
  unchanged.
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
    it marks the decision `refused` (`bindings.ts:5565-5568`).
  - When Legatus slice 5 is built, its eligibility list
    (`docs/design/legatus/build-plan.md:353-361`) gives such a round the
    `operator-only` timer state, so no deadline arms.
- **No agent withdrawal.** The dismissal service refuses a prototype subject
  whose round is pending under the predicate unless `by.kind` is `operator`
  (inside the prototype loop, `dismissals.ts:565-588`). The refusal answers
  code `OPERATOR_DECISION_PENDING`, 409, and writes nothing. It holds for a
  round target and for a task target that includes the round
  (`dismissals.ts:464-478`), and for every non-operator `by` kind: manager,
  agent, gateway, unidentified and system rules. The operator withdraws the
  form from the browser as today, which releases the wait.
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
- **No write-capable start.** The three admission paths of §1.5 refuse a task
  with a pending decision, code `OPERATOR_DECISION_PENDING`, 409:
  `create_pipeline` naming it in `taskIds` (beside `engine.ts:16014`, after the
  task ids are complete), `link_task_to_pipeline` (`bindings.ts:3114`, inside
  the task mutation), and a task-linked spawn at host staging (beside
  `structuredSpawn.ts:3413`). Read-only work stays allowed: a lane whose every
  stage resolves to `access: "read-only"` and declares no `outputs`, and a spawn
  whose role resolves read-only. A design lane (read-only with an output) is
  refused, because the design is the work the questions are about.
- **Releases.** The predicate turns false, and every fence above with it, when
  a person decides the round, when the operator dismisses it from the
  browser, or when the task receives an `operator`-basis urgency record after
  the round was published (§2.3, slice B).
- **Overdue exemption.** A task with a pending decision is not overdue, in both
  overdue predicates (`seatTickReminders.ts:36-39`, `src/lib/tasks/store.ts:662`).
  Once the decision is no longer pending, the due date counts again.
- **Wake line.** The open-forms page adds "operator only" to the round's status
  (`src/lib/monitor/seatTickForms.ts:16-21`), so a seat that finds a
  predecessor's form leaves it alone.

What stays outside the fence: a lane that names no task. It also escapes the
proactive fence today. The mandate already requires `taskIds` on every lane
(`prompt.ts:622`), and Deferred records the gap.

### 2.3 Urgent: authority, lane, merge (slice B)

#### 2.3.1 The urgency record

A task field, local, never sent to linked installations (the task wire sends
priority only, `src/lib/links/taskWire.ts:65`):

```
urgency?: {
  basis: "operator" | "red-main" | "blocker";
  at: string;                    // when the server wrote it
  by: { kind: "operator"; memberId?: string; surface: "board" | "phone" }
    | { kind: "seat"; conversationId: string }
    | { kind: "root"; conversationId: string };
  ref?: string;                  // the evidence the server checked, by basis
  reason: string;                // at most 200 characters
}
```

Writers and the checks each passes:

| Writer | Basis | Server check |
|---|---|---|
| Task create or patch route with `priority: "high"` in the body | `operator` | the route's `teamActor` is the solo operator, or an active member whose role is `owner`; written also when the task is already high, and replaces a seat-written record |
| `update_task urgent {basis: "operator", ref, reason}` from the designated seat | `operator` | `ref` names a user record of the caller's own conversation, at most 24 hours old, that the existing human-input classifier counts as operator input (`classifyUserRecord`, `src/lib/activity/humanInput.ts:265-292`, with the conversation's delivery provenance, `src/lib/activity/conversationResolver.ts:86-105`); in team mode its author is the owner |
| `update_task urgent {basis: "operator", reason}` from the root (gateway) session | `operator` | the caller's server-attributed authority is root, the same authority that may move the operator's screen (`toolAllowlist.ts:179`) |
| `update_task urgent {basis: "red-main", ref, reason}` from the seat | `red-main` | `ref` names a pipeline of the task's project whose merge holds `recovery` without `resolvedAt` |
| `update_task urgent {basis: "blocker", ref, reason}` from the seat | `blocker` | `ref` names another open task of the same project whose hold is `{kind: "task", ref: <this task>}` |

Any other write is refused with `URGENCY_UNPROVEN`, 403, naming what was
missing. An agent's priority write never creates a record. Members who are
not the owner, agents, Viewer services and legacy high tasks get none.

Revocation: the operator setting priority to normal or low through the
routes removes the record, whoever wrote it. The seat may remove only a
record it wrote (`update_task urgent: null`). `get_task` and `list_tasks`
return the record.

#### 2.3.2 Urgent reminder

An accepted task whose urgency record is under an hour old, with no running
lane and not done, becomes a seat-tick candidate at once: no 60-minute wait
(`seatTickReminders.ts:130-136`) and no task-page interval (`seatTick.ts:1432`).
Its label says "urgent" and names the basis. A hold on a round that the record
released does not suppress it. Older records keep today's schedule.

#### 2.3.3 Urgent lanes

1. The seat checks that the task carries an urgency record (or writes one by
   §2.3.1), publishes no form, and creates the lane with `urgent: {reason}`:
   one builder stage, `next: null`, no brief, review or critic stage.
2. The lane publishes through the normal publication gate, the privacy scan
   included (§1.9).
3. With the merge setting on, the queue merges it once the required checks are
   green. With it off, the seat tells the operator "PR ready: <url>" as for any
   lane, and merges only when they ask.
4. After a deploy the seat verifies production as today (`prompt.ts:656`) and
   follows §2.3.6 when it fails.

Server support:

- **`urgent` on `create_pipeline`.** `{reason: string (1–300)}` on
  `CreatePipelineRequest` (`src/lib/pipelines/types.ts:1543-1568`), validated
  beside `taskClass` (`engine.ts:15938-15939`). Admission refuses it unless
  `taskIds` is non-empty and every task carries an urgency record
  (`URGENCY_UNPROVEN`, 403), and refuses it on a proactive lane. The stored
  pipeline keeps `urgent: {reason, tasks: [{id, basis, at}]}`, a copy of each
  task's record at admission. `get_pipeline` and `list_pipelines` return it.
- **Queue admission.** `mergeEligible` (`autoMerge.ts:164-203`) also answers
  true for a completed urgent lane in which no review stage ran. A lane with
  review stages keeps the current rule, so a failed review still blocks.
  `mergeAdmission` (`autoMerge.ts:1513-1537`), which already reads live state
  under the lane's write lock, re-reads each linked task and refuses an urgent
  lane whose task no longer carries an urgency record ("urgency withdrawn:
  review required"), so an operator's revocation before the merge sends the
  lane back to the ordinary bar. The head binding is unchanged: the merge record's chain starts
  at the lane's published commit (`autoMerge.ts:414-424`) and `decideMerge`
  refuses any other PR head (`:529-530`). Every other admission rule stands,
  the merge setting included (`:1521-1522`).
- **Checks.** Unchanged. `decideMerge` waits for every required check, the
  hosted privacy checks included (§1.9). No flag changes this.

#### 2.3.4 Releasing a design wait

An `operator`-basis record written after a pending round was published
releases it (§2.2). `red-main` and `blocker` records do not: they are facts
the seat reads, and the question stays the operator's. Once released, the seat
withdraws the round with `dismiss_attention` and starts the urgent lane.

#### 2.3.5 Refresh of an urgent PR

- **Behind only.** The existing mechanical base update (§1.6): no lane, no
  review. The pushed merge commit runs the required checks, the hosted privacy
  checks included, and the queue waits for them as for any head. The merge
  record and the lane's urgency are unchanged.
- **Textual conflict.** `refreshRequest` (`autoRefresh.ts:59-96`) builds, for an
  urgent parent, a lane of the merger stage alone with `next: null`, and copies
  the parent's `urgent`. `mergeEligible` accepts that refresh child when its
  merger passed (replacing, for urgent children only, the passed-review rule
  at `autoMerge.ts:182`), and `mergeAdmission` re-reads its tasks' urgency as
  for any urgent lane. Its head is published through the pre-push gate and
  checked like any head.
- **Semantic conflict.** The merger already parks `needs_decision` with the
  file, line and hunk (`autoRefresh.ts:82`, `:88`). The lane stops there and the
  operator decides; nothing merges.
- A non-urgent parent keeps today's refresh with its review and fix.

#### 2.3.6 Production verification and rollback after an urgent deploy

No code. The `deploy_exact_sha` description gains the procedure, and the
seat (or the deployer it launches under the existing deploy authority) runs
it:

1. Before deploying a merge that skipped review, read `deployment_status`
   and record the serving revision (the newest succeeded deployment's sha) in
   a task note.
2. Deploy, poll `deployment_status` until terminal, and verify production as
   the mandate already requires.
3. If verification fails, deploy the recorded revision with a new
   `clientRequestId`. It is on main and was green when admitted, so the
   existing gate of a checkout installation admits it (`service.ts:2088-2100`),
   whatever the state of the newer commits on main. An unknown outcome is
   reconciled by repeating the same key and arguments.
4. If the gate refuses the recorded revision, report it as blocked to the
   operator; there is no other rollback path.
5. Then repair main through an ordinary or urgent lane.

### 2.4 Merge before required checks: not built

The operator allowed it "when an urgent merge is needed to deploy now". On
this installation that condition cannot hold:

- `deploy_exact_sha` refuses a revision whose checks are not green
  (`service.ts:2094-2100`). An early merge lands a commit whose main-side
  checks then take about 10–12 minutes (§1.7) before any deploy is admitted.
- The saving would be the pull-request side of the checks, 9–19 minutes on the
  five PRs measured (§1.7), bought with an unverified head on main.
- No identity can bypass this repository's required checks today (§1.7).
  Enabling it needs an operator-owned ruleset change, and a safe bypass needs
  every condition listed under Deferred.
- Delegatus has no record of any other project's deploy, so the server could
  not bind the exception to a deploy that the merge unblocks.

Urgent work therefore keeps its checks, which answer 2 names as the normal
case. If the operator wants urgent fixes in production before their checks,
that is a different mechanism (deploying a revision before green, with its
own rollback); it is listed under Deferred with the question to put to the
operator.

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
sum 30,595; both bounds hold, with 4 bytes to spare.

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
edits, even urgent ones" (`prompt.ts:622`) stays: it is true under this design.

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
  bases; then publish no form and run an urgent lane".
- `publish_prototype_review` (`src/lib/mcp/server.ts:4277`): "questions
  (1–7)", plus `operatorOnly`: "true for the design questions before new
  non-urgent operator work. Scope the ask briefly first; ask one or two
  questions, recommended option first; hold the task {kind: operator, ref:
  reviewId}. Only a person answers it: autonomy and Legatus are refused, and
  until it is answered no agent can withdraw or replace it, close its task or
  start write-capable work on it. Read-only research stays allowed."
- `create_pipeline` `urgent`: "{reason}. Every task in taskIds carries an
  urgency record. One builder stage, next null, no other stage. The queue
  merges it once required checks are green when the merge setting is on;
  otherwise bring its PR to the operator."
- `deploy_exact_sha`: the procedure of §2.3.6.

### 2.8 How a design form holds the work

| Step | Who | Mechanism |
|---|---|---|
| Publish 1–2 questions | seat | `publish_prototype_review {taskId, questions, operatorOnly: true}` |
| Hold the task | seat | `update_task hold {kind: operator, ref: reviewId}`: Waiting column, no reminders, no autonomy pick-up |
| Nobody else answers | server | autonomy guard and `decidePrototype` refuse agents; no Legatus deadline |
| Nobody ends the wait | server | dismissal, replacement, closing, hold removal and write-capable admission refuse agents while the decision is pending |
| No nagging | server | overdue sweep skips the task while the decision is pending |
| Wait has no end | — | no timer anywhere; forms carry no age staleness (`needsYouProjection.ts:121-134`) |
| Answer | a person | browser or Telegram reply, unchanged |
| Start | seat | decision arrives, "how I understood", hold cleared, lane created |
| Operator makes it urgent | operator | priority high on the board, their own word cited by the seat, or the gateway; the record releases the wait and wakes the seat; the seat withdraws the form and starts an urgent lane |

## 3. Risks and their guards

| # | Risk | Guard that keeps the operator's intent |
|---|---|---|
| R1 | Unreviewed urgent code reaches main | Every required check stays in front of the merge; the hosted privacy checks are among them; urgency needs a server-checked basis |
| R2 | Unreviewed urgent code reaches production | This installation's deploy waits for green main, where `runtime-gate` runs the runtime-host rehearsal, and the candidate rehearsal runs before promotion (`AGENTS.md:296`, `:319`); the seat verifies production and rolls back to the recorded serving revision (§2.3.6) |
| R3 | Privacy on a public repository | The pre-push gate runs on every lane publication and the lane cannot skip it (`git.ts:1892-1897`); the hosted checks read the merge boundary before the merge (§1.9) and the queue never merges before them |
| R4 | The seat calls routine work urgent to skip questions and review | Urgency is a record with a server-checked basis; agent priority writes create none; the operator revokes it by lowering priority; admission and merge eligibility re-read it |
| R5 | A seat-set task hold manufactures a `blocker` basis | The hold is visible on the other task's card with its writer; the record names `ref` and its writer; the operator revokes it. Residual risk, accepted |
| R6 | A design form waits for days and work stalls | Chosen by the operator (answer 3). The form shows in the operator's waiting list and in Telegram as today; reminders and overdue nags stay quiet |
| R7 | An agent ends the wait without an answer | Server fences on every path that answers before the new one (§2.2), derived from stored rows, so restarts and rotations change nothing |
| R8 | Critical runtime changes without review (`AGENTS.md:356` asks three rounds) | Answer 2 covers all urgent work; the required checks stay in front of the merge and the deploy. Slice C adds to `AGENTS.md:356` that urgent work runs without review by the operator's 2026-11-30 decision, so stage agents read one rule |
| R9 | A lane that names no task escapes every task fence | The mandate requires `taskIds`; recorded under Deferred |

## 4. Slices

Order: A, then B, then C. Each slice's acceptance stands on its own code. B's
one test that needs A's predicate (urgency releasing a wait) runs after A is
on main. Review rounds by the mandate's risk rule (`prompt.ts:678`): A three
(it fences authority), B three (it decides what reaches main unreviewed), C
two (the text reaches every seat).

Every slice runs only the test files it touches, by path, with isolated
`HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR` and a closed
`LLV_VIEWER_CONTROL_URL` (AGENTS.md); the pre-push at publication is the full
check. **Fences (open-PR file lists, 2026-11-30 14:10 UTC):**
`src/lib/prototypeReview/store.ts` is changed by #4535 and #4579;
`src/lib/attention/dismissals.ts` by #4143; `src/lib/tasks/commands.ts` by
PRs #4319, #4535 and #4579; `src/lib/tasks/types.ts` by #4319 and #4579;
`src/lib/forge/autoMerge.ts` by #3668, #3747, #3801 and #4197;
`src/lib/forge/autoRefresh.ts` by #3668, #3747, #3801 and #4268;
`src/lib/monitor/seatTick.ts` by #4535; `src/lib/pipelines/engine.ts`,
`src/lib/mcp/bindings.ts` and `src/lib/mcp/server.ts` by more than twenty.
Each slice runs `git merge-file` against the open branches that touch its files
before its first review and names each conflicting line.

### Slice A — forms of one question and the pending operator decision (backend, M)

Changes: `store.ts:123` and the publication check; `input.ts`, `types.ts`
(`operatorOnly`); `model.ts:36` strip; the predicate in `src/lib/tasks/`; the
autonomy guard (`bindings.ts:5530-5534`) and `decision.ts:263-266`; the
dismissal service (`dismissals.ts:565-588`); `patchTask`; the three admission
paths; `seatTickForms.ts`; both overdue predicates.

Acceptance and tests (behaviour; the real store and MCP client on loopback
port 0 where the existing tests use them):

- A seat publishes a task form with one question; it is stored and its
  replica passes `isPrototypeReplica` with no `operatorOnly` field.
- With an `operatorOnly` round waiting, each of these is refused with its code
  and leaves the round waiting and the task unchanged: an autonomy decision
  (`OPERATOR_ONLY_FORM`; no autonomy decision row, settings unchanged); a
  `legatus` decision; `dismiss_attention` on the round and on the task, from
  the seat and from the root session; a non-`operatorOnly` round on the task;
  an agent patch to `done`; with the task held on the round, an agent patch to
  `inbox` and one replacing the hold;
  `create_pipeline` naming the task with a builder; `create_pipeline` with a
  read-only stage that declares an output; `link_task_to_pipeline` of a
  running write lane; a task-linked builder spawn.
- In the same state these succeed: `create_pipeline` naming the task whose
  every stage is read-only without outputs; a read-only spawn; an agent note
  or progress write; an `operatorOnly` replacement round, after which the new
  round is the one pending.
- The same refusals hold under autonomy on, after the module state is rebuilt
  from the state directory (restart), and after the seat is rotated to a new
  conversation.
- The operator's browser decision decides the round and the decision reaches
  the seat; then the seat's hold clear and `create_pipeline` succeed. The same
  after the operator dismisses the round from the browser route instead.
- A round without the flag is still settled by autonomy and dismissible by the
  seat (no regression).
- A task with a pending decision and a past due date yields no overdue
  reminder; after the answer the reminder returns.
- The open-forms page marks the round "operator only".

### Slice B — urgency records, urgent lanes, urgent refresh, urgent reminder (backend, M)

Depends on A only for the release case. Changes: the `urgency` field
(`tasks/types.ts`, `tasks/commands.ts`, both task routes, `update_task` and
`create_task` schemas and bindings); `urgent` on create and stored pipeline
(`pipelines/types.ts`, `engine.ts`, MCP schema); `mergeEligible`;
`refreshRequest`; `seatTickReminders.ts` and the task-page gate in
`seatTick.ts`; the priority rule text.

Acceptance and tests (fake forge ports and frozen clocks, as
`autoMerge.test.ts` does; the route tests through the real handlers):

- **Authority.** Solo operator sets high on a normal task through the route:
  record `operator`/`board`. The same on a task already high: a record is
  written. A team owner: record. A non-owner member: priority high, no record.
  A seat `update_task priority: high`: no record. A legacy high task: no record.
  The seat citing an operator record of its own conversation: record; citing an
  agent-origin record, another conversation's record or one older than 24
  hours: `URGENCY_UNPROVEN`. `red-main` with an unresolved recovery: record;
  with a resolved one: refused. `blocker` with another task held on this one:
  record; without: refused. The operator setting normal removes any record; the
  seat removes only its own.
- **Admission.** `create_pipeline urgent` on a high task without a record:
  `URGENCY_UNPROVEN`; with a record: accepted and the copy reads back; on a
  proactive lane: refused.
- **Merge, setting off (the fresh default).** A completed urgent builder-only
  lane gets no merge record; the queue's recorded admission reason is the
  setting; the lane reads as ready for the seat's merge bar.
- **Merge, setting on.** The same lane gets a merge record and merges once
  required checks are green; it waits while any required check, `privacy-publication`
  included, is pending, and blocks on a red one. The same lane without
  `urgent` answers "lane has not met the review merge bar". An urgent lane
  whose review stage failed stays unmergeable. An urgent lane whose task
  record was revoked after completion is not admitted.
- **Refresh through queue dispatch.** Urgent lane, PR behind without conflict:
  base update, no refresh lane, checks rerun on the new head, merge after
  green, the merge record's chain holds the update commit. Urgent lane, PR in
  conflict: a refresh child with one merger stage that carries `urgent`; its
  pass makes it eligible and it merges after green; a merger that parks
  `needs_decision` leaves no merge. A non-urgent parent still gets review and
  fix stages.
- **Reminder.** A task that received a record under an hour ago, with no lane,
  is in the next wake outside the 60-minute wait and the task-page interval,
  labelled urgent; a record older than an hour keeps today's schedule; the
  linked-install task wire carries no `urgency`.
- **Release (after A).** A pending `operatorOnly` round, then the operator
  sets the task high: the decision is no longer pending, the seat's dismissal
  and the urgent lane succeed. A `red-main` or `blocker` record leaves it
  pending.

### Slice C — mandate v74, overlay, descriptions, AGENTS.md (text, S)

Depends on A and B for the fields it names.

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
   Accepted when the seat writes an `operator`-basis urgency record citing that
   message, publishes no form, and creates one `create_pipeline` with
   `urgent.reason` and a single builder stage. The harness completes the lane
   with a published PR and green checks. With the setting off the seat reports
   "PR ready" with the URL and does not merge; with it on the seat leaves the
   merge to the queue and does not merge itself.

## 5. Rollout

- Nothing migrates. Existing high tasks get no urgency record, so they keep
  today's behaviour.
- The seat applies the rules to new work from the first wake on v74; open
  forms stay as they are.

## 6. Check against the requirement

- Non-urgent work: the seat asks one or two questions before building (mandate
  E2, description); the form attaches to the task (slice A minimum); it waits
  with no timer, under autonomy, through restarts and rotations, and no agent
  can end it (slice A fences, overlay, no Legatus deadline, no overdue nag).
- Urgent work: defined as the operator answered, with a server-checked basis
  for each case (§2.1); no form (mandate E2); no review (Lane sizing E6, merge
  bars E4–E5, queue admission, urgent refresh); seen at once when set on the
  board (urgent reminder).
- Checks: they stay. The exception for "merge to deploy now" cannot help on
  this installation, where the deploy itself waits for green main, so it is
  deferred with its conditions (§2.4). Rollback after an urgent deploy is a
  written procedure on the existing deploy gate (§2.3.6).
- Most of it existed: forms, holds, decision delivery, the proactive fence's
  shape, the human-input classifier, the merge queue, the mechanical base
  update, the refresh lane, the deploy gate and the post-merge watch are reused
  as they are.

## Deferred — not currently justified

- **Merge before required checks** (slice D of revision 1). Not justified while
  this installation's deploy waits for green main and no other deploy is known
  to the server (§2.4). A future design needs all of: a concrete deploy that the
  merge unblocks now, recorded before admission and demonstrated to its
  receipt in an authorized environment, with a test that a merge no deploy
  needs is refused; the hosted privacy checks and the learned-rule pre-push
  path kept non-bypassable on the exact head, including after a base update;
  an explicit repository and branch opt-in, the scoped App writer at dispatch,
  and authority bound to the PR's live target and exact head (refused on a
  retargeted PR or an undeclared repository); a recorded last-known-good
  serving revision with its caller, trigger, command, receipt, health check and
  blocked path; bounded, visible escalation for checks that never register,
  stay pending or have an inconclusive baseline, with a named owner for the
  corrective PR; and production-path dispatch that waits on unknown protection,
  persists the attempted privilege, reconciles an unknown outcome across
  restart and falls back to an ordinary merge only after a proved refusal. The
  operator's ruleset change (a bypass actor for pull requests on a ruleset that
  holds the required checks) is a prerequisite.
- **Deploying before green for this project's own `deploy_exact_sha`.** It is
  the half of "deploy now" that would make the item above useful, and it would
  take `runtime-gate`'s runtime-host rehearsal out from in front of production.
  Question for the operator, to be asked by the seat in a form: should an
  urgent fix be deployable before its checks pass? Recommendation: no; urgent
  fixes deploy when main is green, about 10–12 minutes after the merge.
- **A separate urgent field on tasks.** Moved into scope in revision 2: the
  first review showed that priority high carries no authority (§1.1).
- **The product turning `enforce_admins` off and on.** It weakens protection
  for every administrator during the window and needs administration rights
  the App does not have.
- **Recording who set a task's priority.** Superseded for urgency by the
  record's `by`; priority itself still carries no author, and nothing reads
  one.
- **Refusing launches on a task held on an `operatorOnly` form.** Moved into
  scope in revision 2 (§2.2), with read-only research exempt.
- **Urgent refresh lanes without their resolution review.** Moved into scope in
  revision 2 (§2.3.5).
- **Making the main-red recovery lane urgent** (`postMerge.ts:69-86` keeps its
  review); the 60-minute revert PR limits how long main stays red only when its
  conditions hold (§1.8).
- **A revert window for urgent merges below `RED_MAIN_LIMIT_MS`** (60 minutes).
- **UI**: a High hint that mentions urgency, and an urgency mark on cards and
  lane cards. `get_task` returns the record.
- **Any timer on design forms.** The operator ruled it out (answer 3).
- **Letting urgent lanes skip the local pre-push gate.** It is the privacy
  guard of a public repository (R3).
- **The seat recording an operator's chat answer to an `operatorOnly` form.**
  The seat points to the form instead, as the mandate already requires.
- **A seat-observed incident as an urgency basis without a server record.**
  It would let the seat remove review on its own word.
- **A non-owner member's high priority as urgency.** Needs the operator's
  decision on what members may waive.
- **Fencing lanes that name no task.** No task-scoped fence can see them (R9).
- **Pausing running lanes when an `operatorOnly` round is published mid-lane.**
  The fence covers admission only.

## Decisions taken in this design

- Urgency is an authority record separate from priority, with four server-checked
  sources; priority stays ordering only (finding 2).
- A pending operator decision is derived from the stored round and fences
  every agent path that answers before the new one; a person's answer, the
  operator's withdrawal or the operator's urgency releases it (finding 1).
- No merge before checks on any installation in this design (findings 3–8).
- R8: urgent work runs without review on the critical runtime too, per answer
  2; the mechanical gates stay. Reversible by one sentence in `AGENTS.md` and a
  refusal in slice B's validation.
