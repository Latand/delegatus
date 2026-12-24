# Legatus: build plan after prototype round 2

Status: build plan, epic #4485. Code read at main `54802a6f` (2026-11-26).
Line references are to that commit unless another commit is named. The
accepted prototype is `docs/design/legatus/prototype/` at `c0f7da57` and
`docs/design/legatus/needs-you-restructure.md` at `564ab2b0`. Both sit on the
prototype lane's branch, which main does not contain yet; read them with
`git show c0f7da57:<path>`.
The in-chat research is `docs/investigations/in-chat-ui.md` at `54ad5dae` on the
research lane's branch.

## Originating requirement

The operator, 2026-11-25 (epic #4485): the design is roughly right, so begin
with a prototype, run the work as lanes, and open the issue and its
sub-issues. The design (private, kept outside the repository) defines
Legatus: one agent above every project orchestrator on every linked machine.
The orchestrators act as project managers. Legatus does the operator's own
work: it decides what the seats would bring to the operator, debugs Delegatus,
and keeps the machines loaded near 75–80 %.

Every decision record names its author. Operator decisions and Legatus
decisions have separate provenance, and text the operator typed by hand has
the greatest weight in role memory.

Operator answers that settle the shape (paraphrased, never reopened here):

| Date | Source | Decision |
|---|---|---|
| 2026-11-25 | operator, on the prototype's phone sheet | No decision-memory surface. Remembered decisions go into the existing role memory. #4487 and design §2.6–§2.8 move onto it, with no new decision store and no new UI. |
| 2026-11-26 | prototype round 1 (`pr_9ba6aecd`) | Orchestrators as a card grid. The phone's Legatus row shows a state dot and one question counter. «It's mine» and «Change» are 44 px text buttons. Legatus decides without proof: it takes the recommended option and weighs it itself. The operator sees a plain list of Legatus's decisions, with at most one line of reasoning from memory, collapsed by default. «Needs you» holds only the forms where the operator is really needed. |
| 2026-11-26 | operator, via the operator terminal | Every form shows an answer timer with its own deadline; after it Legatus decides by itself; the timer is good-looking, noticeable and animated. |
| 2026-11-26 | prototype round 2 (`pr_1fddb110`) | «Needs you» always opens the Legatus column: one list, no separate panel (variant 2). The ring's colour follows the minutes left only: accent, warning from 15 min, danger in the last 5, a pulse in the last minutes. «+30 min» is one tap; «Cancel» leaves «Restore the timer». At the deadline Legatus takes the recommended option; a draft counts only after «Answer». «Answered for you» carries no counter. |
| 2026-11-26 | operator, on the prototype review | Consider OpenAI-style interactive UI in chat. The investigation recommends a one-form pilot; this plan carries it as slice 7. |
| 2026-12-01 | operator | One installation-wide switch defaults to off and can be enabled in onboarding or settings. Once enabled, Legatus answers eligible seat forms directly. Shadow answers, agreement and trust scoring are dropped. |

The design's own open choices (R1–R13) were accepted with the design; this
plan takes each recommended option where a slice needs it and names it there.

**Earlier answers.** `search_transcripts` (project-scoped, then unscoped,
several phrasings) and `search_memory` found the prototype, critic and
publish lanes and no earlier build plan. The issue bodies #4485–#4494 are the
pre-prototype cut; this plan re-cuts them.

## How to read a slice

- **Engine.** UI on Claude Opus. Backend on Codex with the current registry
  model on a subscription account. Secret-adjacent or refusal-prone parts
  (remote access wrappers, provider spend) on Claude Opus.
- **Size.** S: under about 400 changed lines, one subsystem. M: 400–1200
  lines or two subsystems. L: larger, or a hot path or shared contract.
- **Checks.** Each lane runs the test files it touches, by path, with
  isolated `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR` (AGENTS.md).
  No full suite, `tsc` or build unless its brief names one.
- **Rendered evidence.** Only through the existing drivers: the kanban board
  driver (`src/components/kanban/kanbanBoard.browser.test.tsx`, one
  `describe` over `issue1695Evidence.fixture.tsx`, `LLV_KANBAN_BROWSER_TEST=1`),
  the phone driver (`src/components/mobile/issue1671Evidence.browser.test.tsx`,
  `LLV_SWIPE_BROWSER_TEST=1`) and the conversation window driver
  (`src/components/conversation/conversationWindow.browser.test.tsx`,
  `LLV_CONVERSATION_BROWSER_TEST=1`). No new driver file and no file named
  after an issue. The prototype's own `LLV_LEGATUS_PROTOTYPE` cases stay on
  its branch; the build draws the product components and compares against the
  prototype frames in the evidence folder.
- **Widths.** #4486 names 390, 768 and 1440. Every state of a UI slice renders
  at 1440, 1000, 768, 560 and 390, in uk and en, light and dark, with real
  values in every field.

## Order and parallelism

| # | Slice | Issue | Engine | Size | Depends on | Runs in parallel with |
|---|---|---|---|---|---|---|
| 1 | «Needs you» counts only waiting forms | new, under #4485 | Claude | M | — | 2, 3, 13, 14a |
| 2 | Legatus seat, preset, own tick and wakes | #4488 | Codex | L | — | 1, 3, 13, 14a |
| 3 | Legatus remembers through role memory | #4487, re-scoped | Codex | M | — (2 for live use) | 1, 2, 4 |
| 4 | Legatus screen, sidebar group, one «Needs you» list | #4486 build, #4490 UI | Claude | L | 1, 2 | 3, 5, 9 |
| 5 | Answer timer, backend | new, under #4485 | Codex | L | 2, 9 | 4 |
| 6 | Answer timer on every form, UI | new, under #4485 | Claude | M | 4, 5 | 8 (rebase) |
| 7 | In-chat form pilot | new, under #4485 | Claude | M | 5, 6 | 8 |
| 8 | «Answered for you» list | #4490, #4487 UI part | Claude | M | 3, 4, 9 | 6 (rebase), 7 |
| 9 | Legatus answers seat forms and has one installation switch | #4490 | Codex, Claude UI | M | 2, 3 | 4 |
| 10 | Dropped | #4489 | — | — | — | — |
| 11a | Deploy green main with rollback | #4491 | Codex, 3 review rounds | L | 9 | 11b, 11c, 12 |
| 11b | Read-only SSH diagnostics | #4491 | Claude Opus | M | 9 | 11a, 11c, 12 |
| 11c | Issues in this repository | #4491 | Codex | M | 9 | 11a, 11b, 12 |
| 12a | Detectors | #4492 | Codex | L | 2 (9 for actions) | 11, 12b, 12c |
| 12b | Capacity governor | #4492 | Codex | M | 2, 9 | 11, 12a, 12c |
| 12c | Spend tracking and runaway CI | #4492 | Claude Opus | M | 2, 9 | 11, 12a, 12b |
| 13 | Prerequisites: measure first | #4493 | Codex | S–M | — | everything |
| 14a | Avatar, icons, author mark | #4494 | Claude | S | — | everything |
| 14b | Telegram daily digest | #4494 | Codex | M | 8, 9 | 11, 12 |

Waves when slots allow: {1, 2, 3, 13, 14a} → {4, 9} → {5, 8} → {6} →
{7, 11a–c, 12a–c} → {14b}. Slices 6 and 8 both edit `DecisionColumn.tsx`; run
them together only if 8 rebases on 6 before its review.

---

## Slice 1 — «Needs you» counts and lists only waiting forms

**Goal.** The header's number is the number of decision forms that wait for
the operator. On 2026-11-26 that was 9 of 646; 631 were unacknowledged
«Done» items (`needs-you-restructure.md` §1.3). Every surface that names the
list says «Needs you» / «Потрібні ви».

**Today.** `Viewer.tsx:1118` builds the queue with `buildNeedsYouQueue`
(`src/components/attention/attentionQueue.ts:61-74`: conversations,
pipelines, forms through `prototypeReviewNotices`, the update decision), and
`Viewer.tsx:1125` adds `doneItems.length`. The panel draws `DoneSection`
(`AttentionPanel.tsx:263`) and so does the phone sheet
(`MobileAttentionSheet.tsx:210`). The column's tab says `decisions.tab`
(`DecisionColumn.tsx:165`) and its strip `decisions.waiting` (`:203`).

**Changes.**
- `waitingCount = needsYou.length`. The done feed keeps projecting for the
  cards and the deploy and limit fault sounds (`doneItems.ts`, `useWorkCues`).
- The queue keeps `prototype` and `update` entries. Conversation and pipeline
  waits stay only for a project with no designated seat
  (`src/lib/attention/routing.ts:111`, `:124` already route a seated
  project's waits to its seat); slice 9 hands seatless projects to Legatus.
  Questions in the operator's own sessions, stuck deliveries and failed
  launches leave the button and stay on their cards' state lines.
- `DoneSection` leaves both panels; form rows lose «Dismiss», «Dismiss all»
  and Undo, since a form is answered or withdrawn in the column.
- One name in uk and en for the header, the panel head, the column tab, the
  strip and the phone seat chip. At zero the header button stays, muted, with
  no number.
- The panel and the phone sheet stay until slice 4 replaces them with the
  Legatus column. This is sequencing only: it lets the count fix ship before
  the Legatus screen exists.

**Data and protocol.** None on the server.

**Tests.** These assert the old count or the Done section and must change:
`Viewer.needsYou.dom.test.tsx`, `AttentionPanel.dom.test.tsx`,
`MobileAttentionSheet.dom.test.tsx`, `doneItems.hidden.dom.test.tsx`,
`needsYouPanel.test.ts`, `attentionQueue.test.ts`; the onboarding walk's
«"Needs you" counts what waits on you» step reads the same queue. New case:
631 done items, 9 forms and a seated project's worker question give 9 on the
header, the tab title, the panel head and the phone badge; a seatless
project's worker question still counts; the fault sounds still fire.

**UI states.** Kanban driver: the header island at N and at zero, the panel
with form rows only. Phone driver: the ⚠ badge and its sheet. States normal,
empty, busy.

**Overlaps.** #4508 adds a `secret-request` queue kind (a form under this
rule: it counts) in `attentionQueue.ts`, `AttentionPanel.tsx`,
`MobileAttentionSheet.tsx`, `needsYouPanel.ts`; #4143 adds a refusal reason
(it follows the worker rows); #4444 and #4521 edit `Viewer.tsx`. Rebase after
#4508 and replay its tests.

---

## Slice 2 — Legatus seat, role preset, own tick and event wakes (#4488)

**Goal.** Legatus runs as the seat of a service project on each install,
with its own tick and event wakes, and never drives another seat's clock.

**Reuse.** Seats already allow no path (`seatRecords.ts:67`); designation
intents with idempotent replay (`seats.ts:576-620`); the orchestrator preset
as the model (`src/lib/roles/defaults.ts:242-267`); tick settings
(`seatTickSettings.ts:110-144`), the wake fence, coalescing
(`docs/design/seat-inbox-coalescing.md`), auto-rotation, host recovery and
handoff notes; seat messages through the seat channel.

**Data and protocol.**
- Service project key `legatus:<installId>`, from `readSelf`
  (`src/lib/links/self.ts:22-27`), minting the local identity when the
  install was never linked. It canonicalizes to itself, takes no alias or
  succession, has no board, and stays out of the rail's project sections.
- Role preset `legatus` beside `orchestrator`: Codex, effort high (design
  R12a), capabilities for any project's tick settings and seat messages.
  Later slices add their own capabilities.
- `SeatTickSettingsActor.kind` gains `legatus` (`seatTickSettings.ts:84`),
  derived on the server when the caller is the current Legatus seat; every
  tick change it makes is logged with that author.
- Legatus's own tick: 30 min by default, 5 min minimum (R13a). Event wakes:
  `legatus-question` (a form starts waiting in any project, raised where seat
  rounds and task rounds are saved) and `operator-launch`. Detector events
  come in slice 12.
- One clock per seat: a Legatus message to a seat is an agenda item for that
  seat's next ordinary wake; an urgent one goes as a queued delivery, which
  the seat tick counts as the wake. Legatus never writes another seat's
  wake schedule beyond its interval and on/off.
- Start: the Legatus screen offers one «Start Legatus» action while no seat
  exists (slice 4). An upgraded install starts no agent on its own. This
  plan picks that default because it is reversible and matches how a project
  seat is designated today.

**Tests.** Designation and replay for the service key; a Legatus change to
project X's interval leaves a history row with author `legatus`; a Legatus
message to a busy seat adds no seat turn; one unconfirmed Legatus wake at a
time; a form published in any project wakes Legatus once, coalesced. Tests
that designate a Legatus seat use a fresh state directory per file and a
project key of their own, so the seat store fixture's shared ids never carry
a Legatus seat into another test.

**UI states.** None; slice 4 draws the seat.

**Overlaps.** #4306 (`seatTickSettings.ts`), #4517 (`seatTickController.ts`,
`seatTickSources.ts`), #4479, #4268, #4167, #3762 and #3805
(`roles/defaults.ts`).

---

## Slice 3 — Legatus remembers through role memory (#4487, re-scoped)

**Goal.** What Legatus knows of the operator's past decisions comes from the
existing role memory. The operator's hand-typed answers enter it first, and
the author of every rule stays visible.

**Cut from #4487.** The `operator_decisions` store, the `decision_history`
tool, a separate ingest pass, the backfill review form and every
decision-memory surface (operator, 2026-11-25).

**Reuse.** Rule sources already name their author kind: stage, seat, import,
operator, conversation (`src/lib/memory/roleTypes.ts:56-106`). The operator's
own root conversation writes project and machine rules
(`roleStore.ts:357-360`); operator corrections carry `operatorCorrection`
(`roleTypes.ts:120`); kept rules get a reserved band in selection
(`roleSelect.ts:26`); a cross-project role scope exists
(`roleStore.ts:153-155`); the curator's pass
(`src/lib/memory/curation/run.ts`, preset `defaults.ts:389-396`); the
delivery ledger (`deliveryLedger.ts`).

**Changes.**
- Legatus reads `readableScopes(project, "legatus")` and the cross-project
  `legatus` scope at start and rotation, as seats do
  (`docs/design/orchestrator-role-memory.md`), and `search_memory` per form.
- Legatus leaves lessons through the seat writer: `SeatRuleSource.roleId`
  widens to `"orchestrator" | "legatus"` (`roleTypes.ts:71-77`, writer
  `roleStore.ts:346-348`). Its rules read as Legatus's in the rules window.
- The curator's brief gains the operator's answered forms and the operator's
  messages to Legatus since its last pass, bounded (50 per pass, newest
  first), typed text first, then non-recommended clicks, then recommended
  clicks. The curator writes abstract rules into the `legatus` scope (or the
  form's project scope) with a new source `{ origin: "decision", project,
  reviewId | messageRef, author }`.
- The server sets `author`: `typed` only when the rule's cited quote is a
  literal substring of the round's `comment`, `customText` or
  `originalReply` and the round was decided by the operator or a member
  (`src/lib/prototypeReview/types.ts:83`), or of a message with operator
  origin; `voice` when that message came by the voice channel; otherwise
  `clicked`. A round decided by an agent, a seat or Legatus is refused as
  evidence.
- Selection puts typed operator rules in the kept band (`roleSelect.ts:26`).
- A Legatus decision may cite one rule (slice 8's «Why» line). The server
  accepts the id only if the rule is active, readable for Legatus in that
  project, and was delivered to or opened by that Legatus conversation (the
  same ledger check stages use, `roleStore.ts:382`).

**Tests.** An agent claiming an operator author is stored with its own
source; a quote that is not literal yields `clicked`; a replayed pass writes
nothing new; evidence from a Legatus-decided round is refused; a Legatus
lesson lands in the `legatus` scope; citing an undelivered rule is refused;
privacy hints still run on every new rule.

**UI states.** None new. The existing rules window shows the new source.

**Overlaps.** #4306 (`roleStore.ts`).

---

## Slice 4 — Legatus screen, sidebar group, one «Needs you» list (variant 2)

**Goal.** The prototype's Legatus surfaces on real data, and a press on
«Needs you» opens Legatus's column from every screen.

**Reuse** (the prototype mounts each; README table at `c0f7da57`):
`ProjectRail` Overview row (`ProjectRail.tsx:406-419`, `MarkColumns`
`:141`), `MobileProjectSheet` (`:316-328`), `KanbanSeat`
(`KanbanSeat.tsx:51`) → `OrchestratorPanel` (`OrchestratorPanel.tsx:180`) →
`OrchestratorConversation` (`:32`), `MobileSeatCard` (`:120`), `DecisionList`,
`DecisionTabs`, `DecisionColumn`, `DecisionStripLine`
(`DecisionColumn.tsx:45`, `:148`, `:172`, `:191`), `DecisionSheet`
(`DecisionSheet.tsx:24`), `ReportLog` (`ReportLog.tsx:96`), the card parts
(`CardStateLine`, `SeatTickChip`, `EngineBadge`, `WorkerLimitChip`,
`KanbanMenu`) and `AttentionIsland` (`AttentionIsland.tsx:40`).

**Changes.**
- Sidebar system group after Overview, desktop and phone: **Legatus** (the
  word then the Landmark mark, bold when selected; columns: waiting forms
  across projects and orchestrators working on all machines; Legatus's tick
  dot in the age slot; no menu, pin, rename or drag) and **New agent** (an
  action with the accent `MessageSquarePlus`, no columns; it opens the launch
  window of its own lane, and today's board launch until that lands).
- The Legatus screen: the board's header bar with only the needs-you island;
  `KanbanSeat` of the Legatus seat titled «Legatus», its header at most two
  rows: the state word, then one facts row as on the phone (the tick's
  schedule, the engine, the workers), with the model, account, tick, reports,
  Rotate and Stop host behind one settings button; under the header the
  next wake with its interval in one line, the CPU and RAM gauge against the 75–80 % band, the
  chat and the
  decisions column with «Needs you N», «Reports» and «Answered for you»
  (slice 8 fills the last); the orchestrator grid.
- The incident is its own danger-coloured section under the seat's header (on
  the phone under the card's action): since when, what happened, what Legatus
  does, and a link that opens the blocking form. While it is open the seat's
  word and dot say «incident». It renders when its data exists
  (`LegatusScreenRead.incident`, written by slice 12a). The driver draws it
  from fixture data now.
- Orchestrator grid: one collapsed `.kb .card` per seat on any machine (one
  row on a desktop, as many 220 px columns as fit, two cards on a phone, then
  «All N (M more)»); seats whose tick is on first, the shortest wake interval
  first, then the most recently active, every one of them shown without «All N»,
  then the seats with no active tick by recent activity (only the owner's read
  carries the tick, so a member's cards order by activity); a remote card has the remote look,
  one plain line with a lock saying its tick is set there (no box: the
  machine is named on the line above), and opens that machine's own Delegatus; a
  local card opens the project's board with its seat. Its count badge is
  named «Needs you N» for a screen reader.
- «Needs you», from any screen, opens the Legatus screen with its column on
  «Needs you N», every project's forms in one list; the phone's ⚠ opens the
  Legatus `DecisionSheet`. `AttentionPanel`, `MobileAttentionSheet` and their
  dismissal code go with their tests. Toasts and phone notices stay.
- One author badge component with a word on it: «Legatus», «Orchestrator»,
  «You · typed». `source()` in `DecisionCard.tsx:37-43` gains a source word
  for Legatus's forms.
- The not-started state with «Start Legatus» (slice 2).

**Data and protocol.**
- Cross-project decisions: `operatorDecisions` (`read.ts:119-140`) without
  the project filter, behind `scope=all` on the existing workspace route
  (`src/app/api/projects/decisions/route.ts:7-12`), filtered by the
  workspace principal exactly as the project read is. `useOperatorDecisions`
  (`useOperatorDecisions.ts:28`) takes it and polls only while the column is
  visible (`DECISIONS_POLL_MS`, `:10`). Counts keep coming from the board
  read, which already carries every project's seat notices
  (`src/app/api/files/response.ts:970`).
- Orchestrators: one read of active seats (`seats.ts:1013`) with health
  (`src/lib/orchestrator/health.ts`), tick settings, the worker limit view and
  open form counts, plus linked peers' seats from link board presence
  (`src/lib/links/boardPresence.ts`) as remote cards. Bounded by seat count.

**Tests.** The rail's Legatus row, the header island, the column tab and the
phone ⚠ show one number; a press opens the column from a project board and
from Overview; the cross-project read refuses what the project read refuses
and hides projects outside the member's workspace; a remote card's menu
opens the peer; `DecisionColumn.dom.test.tsx` covers the cross-project list.

**UI states.** Kanban driver, a `describe` for the Legatus screen over
`issue1695Evidence.fixture.tsx`: normal, empty, busy, incident and
not-started, each with chat, decisions (all folded), needs (pressed from a
project board) and form. Phone driver: the switcher's Legatus row, the seat
card, the sheet, the chat screen. Readings: counters equal, the list holds N
rows, no «Done» text anywhere, phone targets of 44 px.

**Overlaps.** #4508 (`DecisionColumn.tsx`, `DecisionCard.tsx`,
`useOperatorDecisions.ts`, `KanbanSeat.tsx`, both attention panels): rebase
after it and run `git merge-file` over the planned edits first. #4444 and
#4371 (`KanbanSeat.tsx`, `MobileSeatCard.tsx`, `OrchestratorPanel.tsx`),
#4319 (`ProjectRail.tsx`).

---

## Slice 5 — Answer timer (backend)

**Goal.** Each form Legatus can answer carries its own deadline, set by
Legatus. At the deadline Legatus takes the form's recommended answers under
its own name. The operator extends, cancels and restores the timer in one
tap. Deadline decisions use the decision log from slice 9.

**Which forms get a timer.** A form Legatus can settle with recommendations
alone: questions only and no variants (a variant has no recommended flag,
`types.ts:13-19`); exactly one recommended option per question, which
publication already enforces (`src/lib/prototypeReview/input.ts:16-28`); no
native association (autonomy is refused there, `decision.ts:244`, `:250`);
no secret request (#4508); owned by this install; the installation's Legatus
switch on; a Legatus seat on this install. Every other form says that only
the operator can answer it.

**Data and protocol.**
- A local `deadline` record per review id, kept out of the replica
  (`replica.ts:32`; older linked installs reject unknown round fields,
  `input.ts:21`): `{ at, basis, state: running | cancelled, remainingMs?,
  extendedMs, history[≤ 20]: { at, by, action: set | extend | cancel |
  restore } }`, written under the round's decision lock (`decision.ts:200`).
- `set_form_deadline { reviewId, at, basis }`, for the current Legatus seat
  only (caller attribution as `seatProject` does, `http.ts:93-97`); `at`
  between now + 5 min and now + 7 days; refused on a cancelled timer and on a
  form without a timer.
- Operator actions on the existing route: `POST /api/projects/decisions`
  `{ reviewId, deadline: extend | cancel | restore }`, behind the same
  operator check (`http.ts:253-258`, agent credentials and the spawn
  capability refused). Extend adds 30 minutes; cancel stores the time left;
  restore re-arms now plus that time, as the prototype's toggle does.
- One clock for the nearest armed deadline, re-armed on each change and read
  back at boot, beside the delivery worker (`deliveryWorker.ts:237-240`). A
  fire touches the expired forms only; nothing scans the store per tick.
- The deadline decision uses the Legatus context in `decidePrototype`
  from slice 9, with `skip: true` taking `recommendedAnswers`. It extends the
  saved author with a deadline marker. The waiting and ownership checks
  still apply when the timer fires.
- Delivery by kind of form: a seat's own form goes to that project's seat
  (`decision.ts:313`); a question-only task round goes to the project's seat
  with its task header; a Legatus form goes to Legatus (slice 9); a project
  without a seat keeps the answer saved in `waiting-seat`; another install's
  round never arms.
- Add a deadline marker to the slice 9 log. «It's mine»
  (`POST /api/legatus/decisions/<id>/mine`, operator only) records adoption
  and keeps the cited rule (`keptByOperatorAt`, `roleTypes.ts:143`).
  The record retains Legatus's authorship. «Change» uses the existing
  operator amendment path in `decision.ts`.
- View contract, fixed here so slice 6 can start on fixtures:
  `OperatorDecisionView.timer: { state: "running" | "cancelled", at,
  remainingMs?, extendedMs, basis, takes: [{ questionId, label }] } |
  { state: "operator-only" }`; the same `state` and `at` on
  `PrototypeReviewNotice` (`types.ts:194-212`) for counts and order; the
  round view exposes `author: operator | legatus | seat` (the view hides
  `decidedBy` today, `types.ts:163`).

**Tests.** A deadline fires once and decides with the recommended answers,
author Legatus, also after a Viewer restart (same message key); an operator
answer a moment earlier wins and the fire changes nothing; an unsent draft
changes nothing; extend, cancel and restore are recorded with the operator;
an agent credential or the spawn header is refused on every timer action and
on «It's mine»; a caller other than the Legatus seat is refused by
`set_form_deadline`; each delivery kind above reaches its recipient, and a
round owned elsewhere never arms; the replica carries no deadline; with
10,000 decided rounds and 3 armed, a fire reads 3; the log stays bounded and
pages newest first.

**UI states.** None; slice 6 draws them.

**Overlaps.** #4508 (`types.ts`, `http.ts`, `useOperatorDecisions.ts`).

---

## Slice 6 — Answer timer on every form (UI)

**Goal.** The prototype's timer on the real forms, folded rows, strip and
phone chip.

**Reuse.** `DecisionCard` (`DecisionCard.tsx:152-205`, questions at `:226`),
`DecisionRow` (`:102`), `DecisionRecord` (`:278`), `DecisionStripLine`
(`DecisionColumn.tsx:191-207`), `MobileSeatCard`'s chip, the browser drafts
(`src/components/prototypeReview/decisionDrafts`), the accent, warning and
danger tokens. The prototype's `TimerRing` (fixture at `c0f7da57`,
`prototype.fixture.tsx:992-1008`) is the reference.

**Changes.**
- One row above the questions: the ring, the time left in words, «+30 min»
  and «Cancel». The line under it names the outcome («at 12:10 Legatus picks
  «…»»), adds «you extended it by 30 min» once extended, and «your draft
  counts only after «Answer»» while the card holds an unsent answer.
  Cancelled: «No deadline» with «Restore the timer». A form without a timer:
  «Only you can answer this», with no ring.
- Tone by minutes left on one scale: accent above 15, warning from 15,
  danger in the last 5 with a soft pulse; under `prefers-reduced-motion`
  nothing moves and only the colour changes. The countdown runs from the
  server's `at` on the client clock and re-reads on every poll.
- Folded rows: two lines, author badge with «project · machine» and «blocks
  work», then the title with a small timer at its end («extended» once
  extended).
- Every list runs soonest deadline first and «No deadline» last, replacing
  `newestDecisionsFirst` (`DecisionColumn.tsx:35`); the column opens the
  soonest form.
- Out of the column's sight, the strip and the phone seat chip carry the
  nearest deadline in its tone («next deadline in 4 min»); the chip shows no
  number.
- «Withdraw the form» moves into the open card's footer under «Answer», and
  an orchestrator's one-question form shows its options straight under the
  timer (prototype README, "Still missing").

**Tests.** `DecisionColumn.dom.test.tsx`: order by deadline, the actions'
requests, the draft line only with a held draft, the operator-only state,
the reduced-motion class, unchanged counts after an extension.

**UI states.** Calm (41 and 52 min), last 15 minutes (12), last minutes (3),
extended, cancelled and operator-only, each open and folded; the strip and
the phone chip with the nearest deadline; reduced motion emulated (no ring
animates) and allowed (exactly the danger rings pulse). Kanban and phone
drivers at every width, language and theme.

**Overlaps.** #4508, #4261 (`SeatTickBody.tsx`).

---

## Slice 7 — In-chat form pilot

**Goal.** The operator expands one question-only form at its settled tool
row, in the conversation that asked it, and answers it there with the same
timer. The Legatus column stays the main surface (`in-chat-ui.md`,
Recommendation).

**Reuse.** The settled row's pointer (`FeedItem.tsx:359`, target
`DecisionPointer.tsx:27-39`, the button `:117-131`); `DecisionCard`,
`DecisionQuestions` (`src/components/prototypeReview/DecisionQuestions.tsx:45`)
and `DecisionRecord`; draft retention; the operator POST and background
delivery (`http.ts:253-278`); the one-round read (`decisionsUrl(project,
review)`, `useOperatorDecisions.ts:12`); slice 6's timer row.

**Changes.**
- The pointer gains «Answer here» beside «in the column». It expands only
  when the round, read through the workspace-scoped GET, is a taskless
  question-only form that still waits and whose saved
  `source.conversationId` (`types.ts:126`) is the conversation on screen.
  Otherwise the pointer stays as it is, or the read-only record shows.
- The inline first answer carries `expect: "waiting"`, checked inside the
  persisted mutation (`decision.ts:241`). A round decided meanwhile (column,
  Telegram, deadline) answers 409 with the saved outcome, and the card shows
  that record; it never turns into an amendment.
- One cache per review id for the column, the sheet and the inline card, so
  an answer in one closes the others.
- No new dependency: no ChatKit runtime, no MCP Apps host, no iframe.

**Tests.** Forged assistant text, a lookalike server name and a fabricated
tool result render the ordinary row; another workspace's review id and an
agent-credential POST are refused; a withdrawn or expired round shows its
record; a simultaneous column answer gives 409 and the record; a double
click saves once; a refused save keeps the draft; Claude and Codex
transcripts both work, live and after reload.

**UI states.** Conversation window driver: the pointer, the expanded card
with its timer, the draft line, the sent receipt and the conflict record; by
keyboard and touch; every width, language and theme; scroll and focus kept;
the composer still usable; production JS and CSS bytes compared with the
base.

---

## Slice 8 — «Answered for you»: Legatus's decisions as a plain list

**Goal.** A log the operator may read and never has to clear.

**Reuse.** `DecisionTabs` (`DecisionColumn.tsx:148-170`) and the phone
sheet's tabs; slice 9's log read, slice 5's log actions and slice 4's author badge.

**Changes.**
- The tab «Answered for you» after «Needs you N» and «Reports», with no count.
- One compact row per decision, newest first: the «Legatus» badge, the time,
  `project › card` (or the machine when no card exists) and «Why ›»; what was
  decided; «Chosen: …» («Chosen after the deadline: …» with a timer mark),
  then «It's mine» and «Change» as quiet text buttons, 44 px under a coarse
  pointer and nowhere else on any surface.
- «Why» is closed by default. Open, it adds one line: the cited rule's words
  and date, or «The form's recommended option».
- «Change» opens a form decision prefilled for the operator's amendment; on
  a decision without a form it puts a draft naming that decision into the
  Legatus composer, so the change the operator types is the operator's own.
- In Legatus's chat each decision is one line («Decided · project › card:
  …», or «Decided after the deadline …») ending in «in the list ›». The line
  is a feed row merged by time from the open log read into Legatus's feed;
  the transcript is untouched.

**Tests.** No count on the tab; every row has the badge; every «Why» starts
closed; the two buttons exist only here; «Change» opens the right surface.

**UI states.** `answered` (every «Why» closed), `answered-why` (one open),
empty («Nobody has answered anything for you yet»), busy (seven rows, two
after the deadline, two without a memory line), and the chat lines; kanban
and phone drivers at every width, language and theme.

**As built.** `src/components/decisions/AnsweredForYou.tsx` reads
`GET /api/legatus/decisions` on opening, on a board change and every 15 s
while the page is visible, with «Show older» on the log's cursor. The read
adds three fields so a row never says something false: each choice's
`recommended` («Why» names the form's recommendation only when every option
Legatus took was the recommended one, else «No reason recorded»), the card's
`taskTitle`, and `current` when the operator or a member changed the decision
afterwards (the row then shows that choice and drops «It's mine»). «Change»
reads the one round and opens its questions under the row, held in the row's
own state because the draft store drops drafts of decided rounds, with the
shared comment seeded from the decision and «Save change» held until the
answers pass the server's own check («Other» needs the comment). A round that
is gone (404 or no round), replaced or has variants becomes the composer draft;
a failed read says so on the row and «Change» tries again. A saved change shows
on its row at once, on any page shown. A member is not
offered the tab, because the read answers the owner alone; a refused read says
so apart from the empty list. The chat lines moved to slice 7, which owns
Legatus's feed.

---

## Slice 9 — Direct answers and the installation switch (#4490)

The December 1 decision brings direct answers forward. The operator enables
one switch for the whole installation in onboarding v2 or in Settings. New and
existing installations start with the switch off. After deployment, enabling
it remains the operator's action.

- One row, `src/components/settings/LegatusRow.tsx`, is the control. Settings
  → Roles shows it under the worker limit, and the setup guide's Orchestrator
  step shows the same row under its facts, next to the line about forms in
  "Needs you". The per-project seat tick panel keeps its per-seat draft and
  Save, so the installation switch does not live there. A write from a page
  without the owner's session is refused and the row says that only the owner
  can change it. When a read fails, the row shows the error and offers a retry.

- `GET /api/operator/settings` exposes `legatus: null` until the first
  explicit write, or `legatus: { enabled, changedAt, changedBy }`. Both
  controls use `PUT /api/operator/settings` with `{ legatusEnabled: boolean }`.
  The same-origin operator or team owner session supplies the actor. Agent
  credentials and the spawn capability are refused. The switch is local to
  the installation and excluded from settings transfer.
- `legatus_decide { reviewId, answers | skip, ruleId? }` uses the ordinary
  MCP request key. It uses `decidePrototype` in
  `src/lib/prototypeReview/decision.ts` with `decidedBy: { kind: "legatus",
  conversationId }` and an optional validated rule citation. The designated
  Legatus seat can answer across reachable local projects. Its wake includes
  waiting form ids and asks it to consult role memory and take the form's
  recommendations by default.
- Legatus may answer waiting question-only forms routed to a project seat.
  Native associations, secret requests, explicit operator approvals, variant
  reviews, foreign rounds and settled forms stay with their existing workflows.
  An operator answer already saved takes precedence. A later operator answer
  from the web or an authenticated Telegram reply can amend Legatus's choice.
  Local reads include the author kind. The decision delivery worker presents
  the saved Legatus author and message key when it sends or recovers the answer.
  A successor Legatus seat inherits pending form notifications and delivery
  acknowledgements. Each wake checks the current form and project access when
  it is composed and again at delivery. A taskless question that a Legatus
  seat, current or former, put to the operator stays in the operator's column
  and wakes no Legatus; only its own answer timer can settle it.
- `GET /api/legatus/decisions?limit=50&before=` is an operator-only log of
  Legatus's own decisions. It returns newest entries first, with a cursor
  in `nextBefore`, each answer's selected labels and its attributed author.
  The same SQLite transaction records the form decision and its log entry.
  Retention caps the log at 2,000 decisions and the read window at 90 days.
  Operator amendments preserve the original Legatus entry.
- The Legatus screen's «How far Legatus decides alone» block states the
  switch's mode from `GET /api/operator/settings` (a failed read is
  «unknown», never «off»). Off: it says so and names the switch
  (Settings → Roles and workers). On with a running seat: it explains that
  Legatus answers waiting forms, that an earlier operator answer stands, and
  what stays with the operator (prototype variants, secrets, app approvals,
  issue reports, forms of another machine). On with no seat: it says both
  facts and leaves «Start Legatus» in place. It is closed on arrival in
  every state; its summary names the mode, so with no seat «Legatus is not
  running» and «… · on» stand together, and an open body would push the
  first waiting form out of the fixed-height placeholder. While the
  issue-report policy of #4739 is on, it names that exception: Legatus may
  approve a report for Delegatus's own repository once the preview is clear
  of privacy hints; reports for any other repository stay with the operator.
  Opened, it counts the log's rows whose author is Legatus (the last 90 days,
  newest 2,000 rows; the count is the log walked to its end in pages of 100,
  and a count cut at the log's limit or at the 20-page bound is drawn as
  «at least N»). The block lists none of the answers: slice 8's «Answered
  for you» shows them under it. The log is the owner's: a
  refused read leaves the count out. Stopped agents, redelivery, open
  questions and the operator's own answers add nothing to the count; an
  answer the operator changed afterwards still counts.

**Tests.** Prove the default and operator-only switch, each refusal, the
operator-first race, delivery to the seat and an independently retained log
entry. Both controls persist through the same API. Render them in both
themes on phones and desktop with the existing browser drivers.

The timer remains in slices 5 and 6. Legatus publishing its own forms,
Telegram presentation, and changes to existing seat autonomy are separate work.

---

## Slice 10 — Dropped (#4489)

The December 1 decision drops shadow answers, agreement tracking, trust
scoring and their disclosure. Slice 9 supplies the opt-in for direct answers.

---

## Slice 11 — Legatus duties (#4491)

**11a. Deploy green main with rollback** (Codex, L, three review rounds:
deploys and the runtime host are high risk). The Legatus seat becomes this
install's deploy caller (`src/lib/orchestrator/seatDeployments.ts`); automatic
updates stay on (`src/lib/selfUpdate/auto.ts`,
`docs/design/self-update-auto.md`); a 30-minute watch after each deploy
reads loop pauses (`viewerLoopMonitor.ts:100`), start errors and host health;
a regression rolls back to the previous release
(`src/runtime-host/hostRelease.ts:33-41`) and opens a fix lane through the
Delegatus seat. Acceptance: a regression inside the window gives a rollback
and a fix lane; an automatic update that turned itself off comes back after
the fix. Each install deploys itself; there is no remote deploy.

**11b. Read-only SSH diagnostics** (Claude Opus, M). One key per machine; the
remote side admits only a forced-command wrapper with an allowlist, each
command under `timeout`, `nice` and `ionice`; the target comes from the link
registry. Installing the key is a one-time operator action Legatus proposes
in its form (R10a). Acceptance: the remote refuses a command outside the
list and stops a long one by its own timeout.

**11c. Issues in this repository** (Codex, M). `issue_report`'s approval
gate can accept Legatus as author for this repository under a separately
defined approval policy. A privacy hint keeps the issue in the approval flow.

---

## Slice 12 — Detectors, capacity governor, spend (#4492)

**12a. Detectors** (Codex, L). In the five-minute check that calls no model
(`seatTick.ts:57`, child stalls `:476-492`): memory leak from the heap series
(`src/lib/heapSeries.ts:6-28`), disk headroom, loop lag
(`viewerLoopMonitor.ts`), a hung or silent seat, an auth failure at host
start, account limits. Each finding is a Legatus wake event with one incident
and one lane per problem; it fills slice 4's incident section.

**12b. Capacity governor** (Codex, M). Worker limits
(`src/lib/operator/workerLimit.ts:71-113`) with a new actor kind `legatus`
(`:12-17`); signals from CPU pressure (`src/lib/runtime/cpuPressure.ts:30`),
available memory and swap, `/proc/stat` and hwmon; the design's raise, hold,
lower and critical table; heavy gates serialised through `gate-slot.sh`. A
limit the operator set stays. The local Legatus check publishes the latest
CPU and RAM percentages, pressure, swap, temperature and decision through the
owner's screen read. Check admission under load, including the gate-slot part
of this slice, is covered by the separate gate admission lane.

**12c. Spend tracking and runaway CI** (Claude Opus, M: it reads provider
billing). AI credits (`src/components/AccountSpendCredits.tsx`), task spend,
CI minutes from the forge API; a daily pace above three times the 30-day
median, or a month forecast above the budget the operator names, raises an
incident and a Telegram message; runaway CI runs are cancelled. Acceptance:
a simulated runaway produces the alert and the cancellation.

---

## Slice 13 — Prerequisites (#4493): measure before building

- **Container self-publication.** The 900-second limit in the issue predates
  the current budgets (`src/lib/pipelines/gateBudget.ts`: 15, 25, 30 and 45
  minutes) and the remote gate runner (`docs/design/remote-gate-runner.md`).
  Run 24 hours of lanes on the constrained machine and build only the gap the
  run shows.
- **Cross-machine seat messages already exist**
  (`src/lib/links/seatMessages.ts:1-2`, durable one-hop messages over the
  linked-board exchange). Verify that a message to a seat on another linked
  machine is accepted and delivered; Legatus-to-Legatus messages use the same
  class (R4a).
- **Memory across installs.** Role memory moves with its sources through the
  install transfer (`src/lib/transfer/`); check that the new `decision`
  source keeps its author, and add replication only if that check fails.

---

## Slice 14 — Identity and Telegram (#4494)

**14a. Avatar, icons, author mark** (Claude, S). A crested-helmet costume in
the existing costume rules (`src/components/brand/roleCostumes.ts:83-181`,
`RoleAvatar.tsx:29`), a `--rf-legatus` token beside the others
(`src/styles/roleFrames.css:34`) at 3:1 or better in both themes, the Landmark
icon for Legatus's cards, a 14 px mark beside the badge word. Until it lands,
slice 4 uses the Landmark. Acceptance: readable at 14, 18, 26 and 64 px in
both themes.

**14b. Telegram daily digest** (Codex, M). One message a day, edited in
place: Legatus's decisions with links, forms waiting with their deadlines,
and spend once slice 12c exists. A reply is recorded as
the operator's typed text. Acceptance: a quiet day sends nothing.

---

## Shared files and open pull requests

| Open PR | Files it shares with this plan | Slices that rebase after it |
|---|---|---|
| #4508 secret input | `Viewer.tsx`, `AttentionPanel.tsx`, `MobileAttentionSheet.tsx`, `attentionQueue.ts`, `needsYouPanel.ts`, `DecisionCard.tsx`, `DecisionColumn.tsx`, `useOperatorDecisions.ts`, `KanbanSeat.tsx`, `prototypeReview/types.ts`, `prototypeReview/http.ts` | 1, 4, 5, 6, 9 |
| #4444 board first screen | `Viewer.tsx`, `KanbanSeat.tsx`, `MobileSeatCard.tsx`, `OrchestratorPanel.tsx` | 1, 4 |
| #4371 seat transcript | `MobileSeatCard.tsx`, `OrchestratorPanel.tsx` | 4 |
| #4319 chat relationships | `ProjectRail.tsx`, `FeedItem.tsx` | 4, 7 |
| #4143 destructive guard | `attention.ts`, `attention/decision.ts`, `operatorAsk.ts` | 1 |
| #4261 seat header overlaps | `Viewer.tsx`, `SeatTickBody.tsx` | 6, 9 |
| #4306 tick settings reads | `seatTickSettings.ts`, `roleStore.ts` | 2, 3, 5 |
| #4517 disk self-care | `seatTickController.ts`, `seatTickSources.ts` | 2, 12a |
| #4521 relay tasks | `Viewer.tsx` | 1 |
| #4479, #4268, #4167, #3762, #3805 | `roles/defaults.ts` | 2 |

Each slice that shares a file with an open branch runs `git merge-file` on
scratch copies of the base and both sides with its planned edits before it
starts, and runs the other branch's tests on the combined tree.

## Deferred — not currently justified

- The `operator_decisions` store, the `decision_history` tool, a separate
  ingest pass, the backfill review form, and any decision-memory tab, filter
  or strike-out control (operator, 2026-11-25).
- Precedents, weights, confidence, trust level or class on a form, in chat or
  in the list (round 1).
- A separate needs-you panel (round 2, variant 2).
- A counter on «Answered for you» (round 2).
- ChatKit, an MCP Apps host, iframe widgets and interactive history in chat;
  a second slice of the pilot waits until the first proves itself
  (`in-chat-ui.md`, Deferred).
- Paging «Answered for you» past the log's bound.
- Removing the «Done» store and projector; withdrawing stale forms (a Legatus
  duty once slice 9 exists).
- Remote control of other machines beyond read-only diagnostics and the link;
  changing another machine's tick from a remote card; creating a seat
  automatically where the operator launched an agent; a second Legatus card
  on Overview; voice summaries; Legatus editing code itself; a separate
  "chronicler" role (design's own deferred list).
- Changing the board's "only who waits for me" filter: it keeps its
  card-level reasons.

## Validation against the requirement

- A meta-orchestrator doing the operator's work: slices 2, 9, 11 and 12 give
  it a seat, decisions, duties and detectors.
- Installation-wide opt-in for direct answers: slice 9, off by default.
- Operator and Legatus decisions have separate provenance: `decidedBy` names
  Legatus (slice 9), rule sources name their author and the server sets it from
  proof (slice 3), «It's mine» marks a record without changing its author
  (slices 5 and 8).
- Hand-typed text weighs most: literal-quote proof and the kept band in
  selection (slice 3).
- Remembered decisions live in the existing role memory, with no new
  surface: slice 3.
- «Needs you» holds only real questions, one list, opening the Legatus
  column: slices 1 and 4.
- A plain list of Legatus's decisions, one collapsed memory line: slice 8.
- A timer on every form, its own deadline, Legatus deciding after it, a
  noticeable animated ring: slices 5 and 6; forms Legatus may not answer say
  so in words.
- OpenAI-style interactive UI in chat: slice 7, with the column kept as the
  main surface.
