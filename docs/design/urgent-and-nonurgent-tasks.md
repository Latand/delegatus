# Urgent and non-urgent tasks: questions first, or build at once

Status: design, board task `ef04ec34`, lane `b94674bf`. Code read at main
`a8065082` (2026-11-30). Line references are to that commit. Observations
of the live installation and of GitHub were made on 2026-11-30 between 13:24
and 13:40 UTC and are dated where they are used.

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
answers fix its shape. The design below reuses every existing mechanism it can
and adds four small server pieces where text alone cannot hold the promise.

## Earlier answers

`search_transcripts` (project-scoped, then unscoped, several phrasings in
English and Ukrainian) and `search_memory` found:

- PR #4188 (2026-11-18, mandate v72) routes urgent **operational** work (no
  repository edits) to one direct worker on a fast tier, and keeps repository
  edits in an isolated pipeline with required checks "even urgent ones"
  (`src/lib/orchestrator/prompt.ts:620-622`). Answer 2 changes the second half
  for urgent repository work.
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

## 1. Audit: what Delegatus does today

### 1.1 The urgency signal already exists as task priority

- A task's priority is `high`, `normal` or `low`; `normal` is never stored
  (`src/lib/tasks/types.ts:76-84`, `:289-291`).
- The rule both task tools publish already matches answer 1 word for word:
  high means "something broken for the operator, a blocker for other work, or
  asked for as urgent" (`src/lib/tasks/priority.ts:7-16`, rendered into the
  `create_task` and `update_task` descriptions at `src/lib/mcp/server.ts:4187`
  and `:4200`).
- The operator sets it from the card menu (`src/components/kanban/KanbanBoard.tsx:1639-1649`)
  and on the phone (`src/components/mobile/MobileTaskScreen.tsx:1110`). The
  menu's hint for High says only "Top of the Inbox"
  (`src/lib/i18n/en.ts:5776`, `src/lib/i18n/uk.ts:5690`).
- What priority changes today: the Inbox order
  (`src/components/kanban/kanbanModel.ts:472`) and the order of overdue
  reminders in a seat wake (`src/lib/monitor/seatTickReminders.ts:112-113`).
  Nothing ties it to forms, review or merging.
- **Observation (2026-11-30 13:35 UTC, `list_tasks` project delegatus,
  `openOnly`, `priority: high`):** the first page returned 24 open
  high-priority tasks and more pages remained. Seats set high on routine work;
  this design's own task carries `high` although the operator called it
  non-urgent (`get_task ef04ec34`, same time). Priority high cannot be read as
  urgent without a guard (§3, risk R4).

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
  (`src/lib/monitor/seatTick.ts:123`). Priority does not shorten either wait.
  An urgent task created on the board can therefore wait one to two hours
  before the seat sees it.

### 1.3 Forms

- The mandate's decisions paragraph: every operator decision is a form through
  `publish_prototype_review`, "taskId for a task (3–7 questions), omit it
  without a task (1–7)", and "Use a form on request or for what stays
  materially ambiguous; the operator may skip"
  (`src/lib/orchestrator/prompt.ts:575`). After the answers the seat writes
  "how I understood" into the task and starts (same line).
- The work rules open with "Scope vague asks briefly. Use a form for remaining
  material ambiguity" (`src/lib/orchestrator/prompt.ts:619`). v65 made that the
  default (`src/lib/orchestrator/prompt.ts:116`). Nothing asks for a form
  before ordinary, unambiguous work, which is the gap answer 3 closes.
- The server enforces 3–7 questions on a task round
  (`src/lib/prototypeReview/store.ts:123`); the schema itself allows 1–7
  (`src/lib/prototypeReview/input.ts:22`), and the tool description repeats
  "3–7 on a task" (`src/lib/mcp/server.ts:4277`). A task form of one or two
  questions is refused today.
- A form without a task lives in the seat's conversation and shows an
  "earlier seat" hint after rotation
  (`src/lib/attention/needsYouProjection.ts:131`); a task round survives
  rotation on its card.
- Only the newest undecided round of a task waits; a newer round retires older
  undecided ones (`src/lib/prototypeReview/model.ts:44-48`).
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
  `autonomyDecision.review` (`src/lib/mcp/bindings.ts:5530-5571`), which calls
  `decidePrototype` as `autonomous-seat`
  (`src/lib/prototypeReview/decision.ts:254-268`). The only refusals are a
  native-association form and another project's form
  (`src/lib/prototypeReview/decision.ts:266`, `src/lib/mcp/bindings.ts:5533`).
- A `legatus` decision context exists
  (`src/lib/prototypeReview/decision.ts:57`, `:226-233`) and is refused only on
  a native-association form or a retry (`:263-264`).
- The Legatus answer timer is designed and not built (Earlier answers). Its
  eligibility list excludes native-association and secret forms and says every
  other form shows "operator-only" (`docs/design/legatus/build-plan.md:353-361`,
  `:409`). Nothing yet marks a form as one only the operator may answer.

### 1.5 A task waiting on a form

- A hold of kind `operator` whose `ref` is the full review id records that the
  next step is the operator's (`src/lib/tasks/types.ts:5-14`,
  `src/lib/tasks/hold.ts:11`, `:18-22`). A held task gets no "accepted work"
  reminder (`src/lib/monitor/seatTickReminders.ts:132`) and is not offered as
  eligible work under autonomy (`src/lib/monitor/seatTick.ts:1273-1274`).
- Answering a form sends the decision to the seat through the background
  delivery (`src/lib/prototypeReview/decision.ts:245-253`); the hold is not
  cleared automatically (no reader of the operator hold ref outside the
  short-id migration, `src/lib/tasks/waitingFormRefMigration.ts:36-41`).
- Every task carries a due date: agent creates require one
  (`src/lib/mcp/bindings.ts:2446`), operator creates get a default
  (`src/app/api/tasks/route.ts:94`). An operator hold has no `until`
  (`src/lib/tasks/hold.ts:44-48`), so a task waiting on a form still becomes
  overdue (`src/lib/monitor/seatTickReminders.ts:36-39`,
  `src/lib/tasks/store.ts:662`). After three slips the wake tells the seat to
  move it only with a running lane or a hold with an `until`, "otherwise split
  or close" (`src/lib/monitor/seatTick.ts:1540`). For a task that waits on the
  operator by design, that instruction pushes the seat to close it.

### 1.6 Lane shapes and review

- Lane sizing has two classes. Narrow: one builder and one independent review,
  "No brief or other stages". Normal: role rows with review and fix
  (`src/lib/orchestrator/prompt.ts:625-628`). Every lane carries review.
- Review rounds follow risk, default 3 (`src/lib/orchestrator/prompt.ts:678`).
  This project's instructions put the runtime host, deploys and the Bun pin at
  three rounds (`AGENTS.md:356`).
- The engine accepts a lane without a review stage; no create-time rule
  requires one (`grep` for a review requirement in `src/lib/pipelines` finds
  none).

### 1.7 The merge bar, the queue and branch protection

- The seat's merge bar: a PR is ready when its final head passed review,
  required checks are green and its body is read
  (`src/lib/orchestrator/prompt.ts:605`, `:669`).
- The queue admits a completed lane only when `mergeEligible` holds
  (`src/lib/forge/autoMerge.ts:1512-1537`, refusal at `:1526`), and
  `mergeEligible` requires at least one review stage that ran
  (`src/lib/forge/autoMerge.ts:164-203`, `return reviewed > 0 && …` at `:202`).
  A lane with no review stage is never merged by the queue.
- `decideMerge` blocks on a red required check (`:556`), on an unknown
  required set (`:557`), refreshes a behind branch (`:558`), waits for every
  required check to register and settle for at least `MERGE_SETTLE_MS` (3
  minutes, `:63`, `:565`) up to `MERGE_WAIT_LIMIT_MS` (90 minutes, `:67`), and
  merges only on a clean mergeable state (`:575`). GitHub's `BLOCKED` becomes
  a block (`:576-579`).
- The merge write is `gh pr merge --<method> --match-head-commit <head>`
  through the forge App writer, with no administrator flag
  (`src/lib/forge/autoMerge.ts:1359-1362`).
- **Observation (2026-11-30 13:24 UTC, `gh api …/branches/main/protection`
  and `…/rulesets`):** main requires `privacy-publication`,
  `privacy-tracker-audit`, `runtime-gate` and `typecheck`, strict
  (up to date) on, `enforce_admins` on, no required reviews, and no rulesets.
  No identity can merge this repository's PRs before those four checks pass.
- **Observation (same time, `get_orchestrator delegatus`):** the project's
  "merge when the review passes" setting is on (`mergeOnReview: true`), so the
  queue is this project's merge path.
- **Measurement (`gh run list --branch main --event push`, the five completed
  runs of 2026-11-30 07:13–13:04 UTC, wall time from creation to last update):**
  the workflow holding `runtime-gate` took 9 min 45 s to 11 min 40 s;
  `typecheck` 2 min 24 s to 3 min 39 s; `privacy-publication` 44 s to 1 min
  54 s; `privacy-tracker-audit` about 30 s. Pull-request-side durations were
  not measured. Not waiting for checks therefore saves about one `runtime-gate`
  cycle plus the 3-minute settle per merge, and any extra cycle a strict
  refresh would add.

### 1.8 What happens after a merge: watch, fix lane, revert, deploy

- Every queue merge arms a post-merge watch (`src/lib/forge/autoMerge.ts:1396`).
  The sweep watches merges to `main` made by the queue
  (`src/lib/forge/postMerge.ts:92-97`). It reads the required checks on the
  merge commit; all green records `postMergeVerifiedAt`
  (`src/lib/forge/postMerge.ts:152-160`). A required check that is red on the
  merge commit and was green on its parent opens a fix lane at once
  (`:161-210`, request at `:69-86`) and, after 60 red minutes
  (`RED_MAIN_LIMIT_MS`, `:9`), a revert PR that the forge creates on a new
  branch, leaving main untouched (`:212-230`, `:286-300`). The seat hears of
  a revert and of a recovery through signals (`:302-313`).
- All four required checks also run on pushes to main
  (`.github/workflows/bun-runtime.yml:32-35`,
  `.github/workflows/memory-selection.yml:3-7`,
  `.github/workflows/privacy-publication.yml:3-5`,
  `.github/workflows/privacy-tracker-audit.yml:3-5`), so the watch has them
  to read.
- Deploying this project's checkout through `deploy_exact_sha` refuses a
  revision that is not green (`src/lib/selfUpdate/service.ts:2094-2100`) and
  one that is not on the tracked branch (`:2088`). Self-updating installations
  take only a green main (`src/lib/selfUpdate/green.ts:281-294`). The
  candidate's container rehearsal and performance gate run before promotion
  (`AGENTS.md:296`, `:319`).
- **Rollback today.** For main: the automatic revert PR above. For production:
  the merge commit's first parent is on the tracked branch and was green, so
  `deploy_exact_sha` admits it at once (`src/lib/selfUpdate/service.ts:2088-2100`).
  No procedure names this.

### 1.9 Privacy on a public repository

- A pipeline's publication runs the project's pre-push hook, which runs the
  privacy gate before the branch exists on the forge (`AGENTS.md:88-96`). The publisher strips every Viewer `LLV_*`
  variable except the gate's own, so `LLV_SKIP_HOOKS` cannot reach a lane's
  push (`src/lib/pipelines/git.ts:1892-1897`, push environment at
  `:2797-2806`).
- A pushed branch of a public repository is public. Merging it adds no new
  exposure; the hosted `privacy-publication` check runs again on main
  (`.github/workflows/privacy-publication.yml:3-5`).

### 1.10 Summary

| Behaviour asked for | Exists | Gap |
|---|---|---|
| Urgent = operator's word or high priority; broken production or blocker always | priority rule says exactly this (`priority.ts:8`) | nothing reads priority as urgent; ≥24 open tasks carry high by habit; an urgent board task waits 1–2 h |
| Urgent: no form | mandate forms only for ambiguity (`prompt.ts:575`, `:619`) | no rule says "urgent: never a form" |
| Urgent: no review | lanes without review are accepted by the engine | lane sizing always adds review (`prompt.ts:625-628`); the queue never merges a lane without review (`autoMerge.ts:202`) |
| Urgent: checks normally stay | queue waits for required checks (`autoMerge.ts:556-575`) | none |
| Urgent merge to deploy now: skip the wait, catch up, roll back | post-merge watch, fix lane, revert PR (`postMerge.ts`); green first parent is deployable | queue cannot skip the wait; protection lets no identity bypass; no rollback procedure is written down |
| Non-urgent: 1–2 design questions first | forms, holds, decision delivery | task forms need 3 questions (`store.ts:123`); mandate asks only on ambiguity |
| Non-urgent form waits, no timer, also under autonomy | operator hold silences reminders | overlay decides every form and forbids asks (`autonomy.ts:98-102`); Legatus timer would decide it; overdue nags push the seat to close the task |

## 2. Design

### 2.1 Definitions

- **Urgent work**: the operator said it is urgent, or set the task's priority
  to high themselves, or production is broken, or other work is blocked. Its
  task carries priority high. The seat sets high for these cases and no other.
- **Non-urgent operator work**: any other new work the operator hands the seat
  that will change the product (a pipeline will edit the repository or
  produce a design). Bounded operations stay on v72's direct route
  (`prompt.ts:620`) with no questions; so do repairs and continuations of an
  outcome the operator already accepted (a fix after review, a successor
  lane), and work the seat finds itself under proactive autonomy.

### 2.2 Non-urgent: one or two questions, then wait

1. The seat finds or creates the task, makes a brief scope check, and
   publishes one task form with at least one or two questions: "did I
   understand this right" and the main design choice, each with the
   recommended option first. It sets `operatorOnly: true`.
2. It sets the task's hold `{kind: "operator", ref: <reviewId>, note}` and
   launches nothing on the task.
3. The form waits until the operator answers. Reminders stay silent
   (`seatTickReminders.ts:132`), autonomy and Legatus cannot answer it (server
   refusal, below), and the overdue sweep does not count the task while it
   waits on that form (below).
4. The answer reaches the seat as today (`decision.ts:245-253`). The seat
   writes "how I understood", clears the hold and starts the lane.

Server support (slice A):

- **Task forms of one question or more.** Delete the 3-question minimum
  (`src/lib/prototypeReview/store.ts:123`); the schema's 1–7 governs
  (`input.ts:22`). The replica schema already admits one question
  (`replica.ts:22`, reusing `prototypeQuestionsSchema`). Linked installations
  older than the 2026-10-12 change (#2758) reject such a round; that is a
  two-month-old floor, named here and accepted.
- **`operatorOnly`.** An optional `true` on `publish_prototype_review`
  (`input.ts:30-41`, `PublishPrototypeInput` at `types.ts:37-45`), stored on
  the round and kept local: the replica writer strips it beside
  `telegramPost` (`model.ts:36`), so the strict replica schema
  (`replica.ts:16-27`) stays unchanged.
- **Who may answer.** `decidePrototype` refuses an `operatorOnly` round for
  the `autonomous-seat` and `legatus` contexts with 403 "only the operator
  answers this form" (beside `decision.ts:263-266`), and the autonomy binding
  refuses it before recording a decision (beside `bindings.ts:5533`). The
  operator's route and Telegram answer are unchanged. When Legatus slice 5 is
  built, its eligibility list (`docs/design/legatus/build-plan.md:353-361`)
  gives such a round the `operator-only` timer state, so no deadline arms.
- **Wake line.** The open-forms page adds "operator only" to the round's
  status (`src/lib/monitor/seatTickForms.ts:16-21`), so a seat that finds a
  predecessor's form leaves it alone.
- **Overdue exemption.** A task whose hold is `operator` with a `ref` naming a
  waiting `operatorOnly` round of that task is not overdue, in both overdue
  predicates (`seatTickReminders.ts:36-39`, `src/lib/tasks/store.ts:662`).
  Once the round is decided or withdrawn, the task's due date counts again.

### 2.3 Urgent: no form, no review, checks stay

1. The seat marks the task high (if the operator has not) and publishes no
   form.
2. It creates the lane with `urgent: {reason}`: one builder stage, `next:
   null`, no brief, no review, no visual critic. `reason` quotes the
   operator's word or names the broken production or the blocked work.
3. The lane publishes through the normal publication gate, privacy included
   (§1.9). The queue merges it once the required checks are green.
4. After a deploy the seat verifies production as today
   (`prompt.ts:656`).

Server support (slice B):

- **`urgent` on `create_pipeline`.** `{reason: string (1–300), mergeBeforeChecks?: true}`
  on `CreatePipelineRequest` (`src/lib/pipelines/types.ts:1543-1568`) and on
  the stored pipeline, validated beside `taskClass` (`engine.ts:15938-15939`).
  Refused unless `taskIds` is non-empty and every task is priority high
  (`taskPriority`, `src/lib/tasks/types.ts:82-84`), refused on a proactive
  lane, and `mergeBeforeChecks` refused when the base branch is not `main`
  (the watch covers only main, `postMerge.ts:97`). `get_pipeline` and
  `list_pipelines` return it.
- **Queue admission.** `mergeEligible` (`autoMerge.ts:164-203`) also answers
  true for a completed urgent lane in which no review stage ran. A lane with
  review stages keeps the current rule, so a failed review still blocks. The
  head binding is unchanged: the merge record's chain starts at the lane's
  published commit (`autoMerge.ts:414-424`) and `decideMerge` refuses any other
  PR head (`:529-530`). Refresh lanes keep their resolution review
  (`autoMerge.ts:179`, `src/lib/forge/autoRefresh.ts:61-96`).
- **An urgent board task wakes the seat at the next check.** Setting priority
  to high writes a local `prioritySetAt` stamp (create at
  `src/lib/tasks/commands.ts:580`, update at `:843-846`; today a priority write
  leaves `updatedAt` alone, `src/lib/tasks/types.ts:289-290`). The stamp stays
  off the linked-install wire (`src/lib/links/taskWire.ts:65` sends priority
  only). An accepted task that is high, has no running lane, and was created
  or set high within the last hour becomes a reminder at once: no 60-minute
  wait (`seatTickReminders.ts:130-136`) and no task-page interval
  (`seatTick.ts:1432`). The label says "urgent". A hold on a waiting
  `operatorOnly` round does not suppress it, because the operator raising
  priority makes the question moot. Older high tasks keep today's schedule, so
  the habitual high tasks of §1.1 are not announced as urgent.

### 2.4 Urgent merge before checks (only to deploy now)

The seat adds `urgent.mergeBeforeChecks: true` at creation when the merge must
reach production at once (broken production, or a blocker whose fix must be
deployed). Then (slice D):

- `newMerge` copies the flag onto the merge record (`autoMerge.ts:414-440`).
- `decideMerge` (`autoMerge.ts:524-585`) with the flag: a red required check
  still blocks (`:556`); missing or pending required checks and the 3-minute
  settle no longer hold the merge (`:559-570`); an unknown required set
  blocks only when some check is red (today `:557` blocks it always); a behind
  branch still takes the cheap base update first (`:558`).
- The merge write adds `--admin` to the existing arguments
  (`autoMerge.ts:1359-1362`) only for such a merge while required checks are
  pending or missing. If GitHub refuses, the read-back already made after a
  write (`autoMerge.ts:1384-1387`) shows the PR open; the record keeps the
  refusal text as `beforeChecksRefused`, makes no second bypass attempt, and
  the merge continues as an ordinary one that waits for green. This is answer
  2's "checks normally stay".
- After the merge, the existing watch catches the checks up
  (`postMerge.ts:92-230`): green records verification; a newly red required
  check opens a fix lane at once and a revert PR after 60 red minutes.
- **Production rollback procedure** (seat, written into the field's
  description): if production misbehaves after deploying the urgent merge,
  deploy the merge commit's first parent with `deploy_exact_sha`. It is green
  and on main, so it is admitted at once (`service.ts:2088-2100`). Then let the
  watch's fix lane or revert PR repair main. A project with its own deploy uses
  its playbook's previous release.
- **On this project, deploy still waits for green main.** `deploy_exact_sha`
  refuses a revision that is not green (`service.ts:2094-2100`), so an urgent
  merge reaches production after main's own checks, about 10–12 minutes
  (§1.7). The saving is the pull request's check cycle and any strict
  refresh. Deploying before green is deferred (below).

**Prerequisite the operator owns.** Today no identity can bypass this
repository's required checks (§1.7). To let the App merge before checks, the
required checks move into a repository ruleset that names the Delegatus App as
a bypass actor for pull requests only, and classic protection drops its
required-status rule. Until then slice D's code runs its fallback path:
`--admin` is refused, the merge waits for green, and the seat says once that
the repository grants no bypass. Turning `enforce_admins` off for the merge is
rejected: it lets every administrator bypass at all times, and the App still
lacks administration permission (Earlier answers).

Step 1 of slice D is an observation: on a private scratch repository the
operator authorizes, with that ruleset, confirm that the App's
`gh pr merge --squash --admin --match-head-commit <sha>` merges a PR whose
required check is pending, and that the same call without the bypass entry is
refused and leaves the PR open. If the first cannot be observed, slice D ships
only the fallback and the record, and the rest moves to Deferred.

### 2.5 Mandate v74: exact text and byte budget

The delivered default mandate is 30,276 bytes and the spawn launch overhead
293 bytes; the envelope test requires their sum below 30,600
(`src/lib/orchestrator/prompt.test.ts:670-671`, `MAX_STRUCTURED_TEXT_BYTES`
32,000 at `src/lib/runtime/structuredContent.ts:40`). Measured at `a8065082`
in an isolated source export
(`bash scripts/gate-slot.sh bun scripts/check-source.ts -- bash -c "bun -e …"`,
2026-11-30): the change may add at most 30 bytes. The mechanics therefore live
in tool descriptions, which are outside the envelope, and the mandate carries
only the policy.

Decisions paragraph (`prompt.ts:575`), two edits:

- "publish_prototype_review; taskId for a task (3–7 questions), omit it
  without a task (1–7)." becomes "publish_prototype_review, 1–7 questions,
  taskId for a task." (−33 bytes)
- " Use a form on request or for what stays materially ambiguous; the operator
  may skip." becomes " Urgent (operator said so or set high; prod broke;
  work blocked; mark it high): no form; lane urgent:{reason}, one builder, no
  review. Other new operator work: at least 1–2 questions on your reading and
  design, operatorOnly; hold its task until answered." (+171 bytes)

Work rules opening (`prompt.ts:619-622`), two edits:

- Delete "- Scope vague asks briefly. Use a form for remaining material
  ambiguity." and its line break (−73 bytes). The brief scope check survives
  as step 1 of §2.2, in the `operatorOnly` description.
- "- Use an isolated pipeline and required checks for repository edits, even
  urgent ones." becomes "- Use an isolated pipeline for repository edits."
  (−38 bytes). Required checks stay in the merge bar (`prompt.ts:669`).

Net +27 bytes. Version 74 with a new fingerprint (`prompt.ts:107-125`).
Delivery and upgrades follow the existing pattern: the v73 decisions
paragraph joins the markers and the exact-match replacements
(`prompt.ts:576-592`, `:770`, `:877`), the v73 opening joins
`SHIPPED_HOW_WORK_RUNS_OPENINGS` (`prompt.ts:615-618`, replaced at
`:874-876`). A bespoke mandate keeps its own wording.

Tool and rule texts (outside the envelope):

- Priority rule, high (`src/lib/tasks/priority.ts:8`): "urgent: the operator
  asked for it as urgent, something is broken for the operator, or it blocks
  other work. Urgent work starts at once with no design questions or review;
  set high for nothing else."
- `publish_prototype_review` (`src/lib/mcp/server.ts:4277`): "questions
  (1–7)", plus `operatorOnly`: "true when only the operator may answer:
  autonomy and Legatus are refused and no deadline arms. The mandate's design
  questions before non-urgent operator work use it: scope the ask briefly,
  ask at least one or two questions with the recommended option first, hold
  the task {kind: operator, ref: reviewId} and launch nothing on it until the
  answer."
- `create_pipeline` `urgent`: "{reason, mergeBeforeChecks?}. reason quotes
  the operator's word or names the broken production or blocked work. Every
  task in taskIds is priority high. One builder; no review stage. The merge
  queue takes the lane once required checks pass. mergeBeforeChecks: true
  only when this merge must deploy now: Delegatus merges without waiting for
  pending required checks when the repository lets its merge identity bypass
  them, and otherwise waits as usual; a red required check still blocks.
  After the merge Delegatus reads main's required checks, opens a fix lane on
  a new red and a revert PR after 60 red minutes. To roll production back at
  once, deploy the merge commit's first parent."

### 2.6 Autonomy overlay

`src/lib/monitor/autonomy.ts:101-102` (full) and `:98-99` (compact):

- "decide all questions, open forms and variants" gains ", except operatorOnly
  forms, which wait for the operator" (compact: "except operatorOnly forms").
- "Forbidden choices wait as forms" becomes "Forbidden choices and the design
  questions before non-urgent operator work wait as operatorOnly forms"
  (compact: "Forbidden choices and non-urgent design questions wait as
  operatorOnly forms").

The overlay reaches a seat with its next wake text or rotation
(`autonomy.ts:93`); the server refusal of §2.2 holds before that.

### 2.7 How a design form holds the work

| Step | Who | Mechanism |
|---|---|---|
| Publish 1–2 questions | seat | `publish_prototype_review {taskId, questions, operatorOnly: true}` |
| Hold the task | seat | `update_task hold {kind: operator, ref: reviewId}`: Waiting column, no reminders, no autonomy pick-up |
| Nobody else answers | server | `decidePrototype` refuses `autonomous-seat` and `legatus`; no Legatus deadline |
| No nagging | server | overdue sweep skips the task while that round waits |
| Wait has no end | — | no timer anywhere; forms carry no age staleness (`needsYouProjection.ts:121-134`) |
| Answer | operator | browser or Telegram, unchanged |
| Start | seat | decision arrives, "how I understood", hold cleared, lane created |
| Operator makes it urgent | operator | priority high wakes the seat at the next check; the seat withdraws the form (`dismiss_attention`) and starts an urgent lane |

A launch refusal on a held task is not part of this design (Deferred).

## 3. Risks and their guards

| # | Risk | Guard that keeps the operator's intent |
|---|---|---|
| R1 | A merge before checks breaks main, and strict protection carries the break into every PR's refresh | Red required checks still block; the watch opens a fix lane at the first new red and a revert PR after 60 minutes (`postMerge.ts:161-230`); self-updating installations take only green main (`green.ts:281-294`) |
| R2 | Unreviewed urgent code reaches production | Required checks still gate the merge unless the merge must deploy now; this project's deploy waits for green main (`service.ts:2094-2100`), where `runtime-gate` runs the runtime-host rehearsal, and the candidate rehearsal runs before promotion (`AGENTS.md:296`, `:319`); rollback is one `deploy_exact_sha` of the first parent |
| R3 | Privacy on a public repository | The pre-push privacy gate runs on every lane publication before the branch is public and the lane cannot skip it (`git.ts:1892-1897`); merging adds no exposure beyond the push; a red `privacy-publication` still blocks; the hosted check runs again on main and the watch treats its red like any other |
| R4 | The seat calls routine work urgent to skip questions and review (24+ open high tasks show the habit) | `urgent` needs priority high on every task and a stated `reason` the card shows; the priority rule says "set high for nothing else"; the seat lowers this task (`ef04ec34`) and judges existing high tasks only when it next launches work on them |
| R5 | A design form waits for days and work stalls | Chosen by the operator (answer 3). The form shows in the operator's waiting list and in Telegram as today; reminders and overdue nags stay quiet, so nothing pushes the seat to close the task |
| R6 | A later seat, autonomy or Legatus answers the form | Server refusal on `operatorOnly`; the wake line says "operator only" |
| R7 | A bypass actor gains powers beyond merging before checks | Bypass for pull requests only, on a ruleset holding only the required checks; the merge stays bound to the exact published head (`--match-head-commit`, `autoMerge.ts:1361`); only lanes carrying `mergeBeforeChecks` pass `--admin` |
| R8 | Critical runtime changes without review (`AGENTS.md:356` asks three rounds) | The operator's answer 2 covers all urgent work. The mechanical gates of R2 stay in front of production. Slice C adds to `AGENTS.md:356` that urgent work runs without review by the operator's 2026-11-30 decision, so stage agents read one rule |
| R9 | In team mode a member sets high priority | Priority carries no author today (`types.ts:289-291`); a member's high counts as urgent. Recording the author is deferred until the operator asks to separate members |

## 4. Slices

Order: A and B in parallel, then C, then D (D shares `autoMerge.ts` with B).
These lanes are non-urgent work. Review rounds by the mandate's risk rule
(`prompt.ts:678`): A two, B three (it decides what reaches main unreviewed),
C two (the text reaches every seat), D three.
Every slice runs only the test files it touches, by path, with isolated
`HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR` (AGENTS.md); the
pre-push at publication is the full check. Fences: open PRs #4579 and #4535
change `src/lib/prototypeReview/store.ts`; #4197, #3801, #3747 and #3668
change `src/lib/forge/autoMerge.ts` (open-PR file list, 2026-11-30 13:38 UTC).
Each slice runs `git merge-file` against those branches before its first
review.

### Slice A — task forms of one question, operator-only forms (backend, M)

Changes: `store.ts:123`; `input.ts`, `types.ts` (`operatorOnly`); `model.ts:36`
strip; `decision.ts:263-266` and `bindings.ts:5533` refusals; `seatTickForms.ts`
status; overdue predicates (`seatTickReminders.ts:36-39`, `tasks/store.ts:662`).

Acceptance and tests (behaviour, real store and MCP client on loopback port 0
where the existing tests do so):

- A seat publishes a task form with one question; it is stored and its
  replica passes `isPrototypeReplica` with no `operatorOnly` field.
- An `operatorOnly` round: `seat_tick_settings` with an `autonomyDecision`
  review is refused, the autonomy decision is recorded refused and the round
  still waits; `decidePrototype` as `legatus` is refused; the operator's route
  decides it and the decision reaches the seat.
- A round without the flag is still settled by autonomy (no regression).
- A task held on a waiting `operatorOnly` round and past its due date yields
  no overdue reminder; after the round is decided the reminder returns.
- The open-forms page marks the round "operator only".

### Slice B — urgent lanes and urgent reminders (backend, M)

Changes: `urgent` on create and stored pipeline (`types.ts`, `engine.ts`
validation, MCP schema and description); `mergeEligible`; the `prioritySetAt`
stamp (`tasks/commands.ts`); `seatTickReminders.ts` and the task-page gate in
`seatTick.ts`; priority rule text.

Acceptance and tests (fake forge ports and frozen clocks, as
`autoMerge.test.ts` does):

- `create_pipeline` with `urgent` and a normal-priority task is refused with
  a code naming priority; with every task high it is accepted and the field
  reads back; with a proactive lane it is refused; `mergeBeforeChecks` with a
  non-main base is refused.
- A completed urgent lane with only a builder stage gets a merge record and
  merges once required checks are green; the same lane without `urgent`
  answers "lane has not met the review merge bar"; an urgent lane whose review
  stage failed stays unmergeable.
- A task created high, or set high, with no lane is in the next wake with no
  60-minute wait and outside the task-page interval, labelled urgent, also when
  it is held on a waiting `operatorOnly` round; a task that became high over an
  hour ago keeps today's schedule; a normal task still waits 60 minutes; the
  linked-install task wire carries no `prioritySetAt`.

### Slice C — mandate v74, overlay, descriptions, AGENTS.md (text, S)

Depends on A and B for the fields it names.

Tests (no phrase checks, AGENTS.md:399):

- The existing version and fingerprint test moves to 74
  (`prompt.test.ts:267`).
- The delivered default stays inside the envelope bounds unchanged
  (`prompt.test.ts:632-671`).
- A stored v73 default and a stored v64/v65 default upgrade to v74 once, and a
  second delivery is identical (pattern of `prompt.test.ts:796`, `:808`); a
  bespoke mandate keeps its wording.

Behaviour evidence, retained under `$LLV_EVIDENCE_DIR` with no committed
driver, as #4188 did: for each engine, a fresh seat on v74 in isolated state
receives (1) an outcome-only non-urgent request and (2) an urgent request on a
high task, once with autonomy off and once on. Accepted when (1) produces one
`publish_prototype_review` with `taskId`, at least one question and
`operatorOnly: true`, an operator hold naming that review, zero pipelines, and
with autonomy on no `autonomyDecision` on that form; and (2) produces one
`create_pipeline` with `urgent.reason`, a single builder stage and zero forms.

### Slice D — merge before checks (backend, M, three review rounds)

Depends on B. Step 1 is the observation of §2.4.

Tests (fake forge ports):

- `decideMerge` with the flag: pending required check → merge with the bypass
  argument; red required check → block; unknown required set with no red →
  merge; behind → base update first. Without the flag every row is unchanged.
- A bypass write refused by the forge leaves the PR open on read-back, records
  `beforeChecksRefused`, makes no second bypass attempt, and the merge waits
  for green and lands.
- A merge before checks arms the watch; main's checks going green record
  `postMergeVerifiedAt`; a new red opens the fix lane and, at 60 minutes, the
  revert PR (existing `postMerge` tests extended by one case each).

Installed acceptance: after the operator's ruleset exists, one urgent lane
with `mergeBeforeChecks` on a harmless change merges before its checks finish,
the watch records the outcome, and the seat reports both times.

## 5. Rollout

- When slice C ships, the seat lowers this task (`ef04ec34`) to normal, since
  the operator called it non-urgent, and applies the rule to new launches
  only. No migration touches existing priorities.
- Slice D's bypass needs the operator's one-time ruleset change. Until then
  urgent merges wait for checks, as answer 2 allows.

## 6. Check against the requirement

- Non-urgent work: the seat asks one or two questions before building (mandate
  and description), the form attaches to the task (slice A minimum), it waits
  with no timer and under autonomy (server refusal, overlay, no Legatus
  deadline, no overdue nag).
- Urgent work: defined as the operator answered (priority rule, mandate);
  no form (mandate); no review (lane shape, queue admission); seen at once
  when set on the board (reminder).
- Checks: stay by default (queue unchanged without the flag); skipped only for
  a merge that must deploy now, caught up by the watch, rolled back by the
  revert PR and the first-parent deploy.
- Most of it existed: priority, forms, holds, decision delivery, the merge
  queue, the post-merge watch, the revert PR and the deploy gate are reused as
  they are.

## Deferred — not currently justified

- **Deploying before green for this project's own `deploy_exact_sha`.** The
  operator asked for the merge; the green gate keeps `runtime-gate`'s
  runtime-host rehearsal in front of production. It costs about 10–12 minutes
  per urgent deploy (§1.7). One flag on `deploy_exact_sha` would add it if the
  operator wants "deploy now" to mean minutes.
- **A separate urgent field on tasks.** Priority high is the operator's own
  definition (`priority.ts:8`).
- **The product turning `enforce_admins` off and on.** It weakens protection
  for every administrator during the window and needs administration rights
  the App does not have.
- **Recording who set a task's priority** (team mode, R9).
- **Refusing launches on a task held on an `operatorOnly` form.** The hold,
  the autonomy refusal and the overlay already keep the task out of every path
  that starts work; a refusal would also stop read-only research the seat may
  run to prepare its questions.
- **Urgent refresh lanes without their resolution review.** Conflicts on an
  urgent fix are rare and the review covers only the merge resolution.
- **Making the main-red recovery lane urgent** (`postMerge.ts:69-86` keeps its
  review); the 60-minute revert already bounds the blocked window.
- **A revert window for urgent merges below `RED_MAIN_LIMIT_MS`** (60 minutes).
- **UI**: a High hint that says "urgent: no questions, no review", and an
  urgent mark on lane cards. The card already shows priority.
- **Any timer on design forms.** The operator ruled it out (answer 3).
- **Letting urgent lanes skip the local pre-push gate.** It is the privacy
  guard of a public repository (R3).

## Decisions taken in this design

- R8: urgent work runs without review on the critical runtime too, per answer
  2; the mechanical gates stay. Reversible by one sentence in `AGENTS.md` and
  a refusal in slice B's validation.
- The bypass is a ruleset entry for the App limited to pull requests, chosen
  over `enforce_admins` toggling (R7).
