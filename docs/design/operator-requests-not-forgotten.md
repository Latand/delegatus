# Operator requests are not forgotten: ageing alarm, daily digest, rotation handover

Status: design for board task 1261677b, lane 1f8eb557. No product code changes
with it. Code read at main `4c6bb5cf` (2026-12-09). Board figures were read
read-only from this installation's state database on 2026-12-09 between 18:50
and 19:10 UTC; the ids below are board ids. Decisions D1–D4 were settled on
2026-12-09 (section Decisions); the slices below describe the chosen version
only.

## Originating requirement

Source: the operator's question to Legatus on 2026-12-09 at about 12:45 UTC,
relayed by Legatus to this project's seat and pinned to task 1261677b. The
conversation is private, so this document paraphrases it. The operator asked
what should change so that tasks stop being forgotten. Two examples came with
the question:

- slice 8 of the Legatus build plan (lane e56b3fb6) stood five days waiting
  for a machine window that nobody owned;
- an operator request filed on 2026-12-02 (task 7c67f534) never started.

Legatus proposed four items:

1. A lane waiting for a machine window always appears as a WORK queue entry
   with its age. These are slices S1–S3 of task 078ae609 (the
   WORK queue, designed in `docs/design/work-queue.md` on the 735c14bc design
   branch, commit `b66faf7c`). This document only connects to it.
2. Ageing alarm: a task that carries an operator request and shows no progress
   for more than 48 hours appears in the seat's wake and in Legatus's wake. The
   seat must queue it, close it, or put it to the operator as a form.
3. Daily operator digest: the operator's requests open for more than two days,
   each with its reason.
4. Seat rotation hands over the queue and the old requests explicitly.

The operator decided the same day, through Legatus, that a daily line in
Legatus's own instruction is enough for the interim, and that the seat's
monitor note (`monitorPrompt`) stays unchanged. That line is in Legatus's
monitor note today (read with `seat_tick_settings verbose` on 2026-12-09):
on the first wake after 06:00 UTC, collect from each seat its operator requests
open more than 48 hours without progress and every lane waiting for the
machine, then give each a queue slot, have the seat close it, or ask the
operator by form.

This document designs items 2–4 and their connection to item 1, and records
the four decisions settled on 2026-12-09. The final design changes no seat `monitorPrompt`: the
alarm is derived by the tick in code, beside the notes the seat and the
operator write.

### Earlier answers

`search_transcripts` (project-scoped, then unscoped; the task id, the wake's
"Tasks: overdue … unstarted … waiting" header, "operator requests digest daily
Legatus forgotten", and a Ukrainian phrasing about requests idle for 48 hours)
and `search_memory` (no hits) found:

- **The conversation monitor of #741** (`src/lib/monitor/requests.ts`,
  `classify.ts`) lifted operator requests out of transcripts and correlated
  them with board work by wording. Its CLI driver ended in #1261
  (`2b917cecb6`) and its runner was deleted as dead code in #1761
  (`1ec865d9ec`). `operatorRequestsFrom` (`requests.ts:88`) and
  `classifyRequest` (`classify.ts:163`) have no caller today. Its stall rule
  survives and the seat tick uses it: 48 hours (`classify.ts:19`,
  `evidenceStallReason` at `:137-150`).
- **`docs/design/seat-tick-waiting-overdue-forms.md`** (2026-11-12) built the
  wake's Tasks page: overdue, unstarted and waiting rows by id, paged with a
  24-hour ledger. Its deferred list keeps the reminder ledger across rotation
  on purpose, so a successor sees a row the predecessor was shown only after
  24 hours.
- **`docs/design/board-maintenance-report.md`**: the report a new seat epoch
  receives after its first turn, which today stands in for the handoff's task
  list.
- **`docs/design/orchestrator-reports.md`**: bridge reports, the seat-written
  status digest (R3) and the Telegram copy.
- **The WORK queue design** (078ae609, lane 735c14bc): entries carry a priority
  class `operator-request`; the operator's answer of 2026-12-08 (form question
  Q5) lets any seat set that class with a reason and lets Legatus or the
  operator lower it. The same task records how the interim queue, kept only
  in Legatus's context, lost task 1f83f256 (an operator request of
  2026-12-04) for four days.
- **`docs/design/seat-change-feed.md`** and its open PR #4757: per-field
  provenance on task writes. It records who changed a field and has no notion
  of the operator's own ask.
- The seat ran the interim collection by hand at about 13:27 UTC on
  2026-12-09 and sent Legatus its list (seat transcript).

## Decision in one paragraph

A task carries an operator request when it holds one new, server-checked
field, `operatorRequest`. The server stamps it on the three paths where it
already knows the operator is the author (the owner's board create, the
Telegram DM relay, a verified owner relay). On every other path the project's
seat or Legatus declares it with the operator's words and the time of the
ask, the same authority the operator gave seats for the WORK queue's
`operator-request` class. A marked task's clock counts from its last
**movement**: a linked lane created, a stage attempt started or finished, a
merge, a message delivered or a launch started for an assigned agent, or an
answered form. Notes, dates,
holds and other edits never move the clock. After 48 hours without movement and
without a live **choice** (a dated hold, a live WORK entry, or a waiting form on
the task), the request is *aged*. An aged request gets its own section in the
seat's wake, ahead of the Tasks page and its 290+ overdue rows, once a day per
request, until the seat chooses. Once a day Legatus receives one cross-project digest of every
marked request open more than two days, each with its state and reason, plus the
requests closed or unmarked since the previous digest. Legatus relays it to the
operator and pushes the seats that have recorded no choice. A new seat epoch's
board maintenance report opens with the project's operator requests and its
WORK entries, a section the byte bound never cuts. A new Legatus epoch gets
today's digest again. Four slices: the marker, the seat alarm, the Legatus
digest, the rotation section. The first two ship first, as one batch.

## 1. What exists today

### 1.1 The two examples, from the store

**Task 7c67f534** («show OpenAI and Gemini dictation while speaking»):

| Fact | Value |
|---|---|
| Created | 2026-12-03 04:26 UTC, status `inbox`, `chosen`, by an agent conversation |
| Details at creation | "Low priority, queue only" (paraphrased) |
| Hold | `worker` from 2026-12-03 05:38 UTC, "after lane be502521 merges"; `task` from 2026-12-09 12:41 UTC |
| Due | 2026-12-17, never moved (`dueHistory.slips` 0) |
| Lanes, assignments | none |
| Seen by the seat | named in the Tasks page as "waiting 4d 6h" and, a day later, "waiting 5d 6h" |
| Operator | asked again on 2026-12-09, saying they had asked long ago |

The wake did name it, once a day, as one of 43–45 waiting rows. Its hold had a
kind and a note, so the tick classed it as legitimately waiting
(`taskHasBlocker`, `src/lib/monitor/seatTickReminders.ts:38-42`). Nothing said
it was the operator's request, and nothing asked whether lane be502521 was
moving. Its due date was eight days out, so the overdue reason never fired.

**Slice 8, lane e56b3fb6**, task aa82f263: the visual critic's first attempt
parked the lane on `needs_decision` at 2026-12-04 10:09 UTC; its second
attempt started at 2026-12-09 13:10 UTC (lane runs in the store). The task had
no hold and a due date of 2026-12-10. The lane was one of 137–158 stopped lanes
in the wake's Stopped lanes page and board maintenance's list. This is item 1's
case: a machine window with no owner.

### 1.2 The seat tick's task reminders

The tick derives task reminders from one pass over the project's task inputs,
built in two places (`src/lib/monitor/seatTickSources.ts:3038-3043` and
`:3627-3636`) with `id, title, status, owned, updatedAt, dueAt, priority,
createdAt, dueHistory, accepted, hold, waitingSince` (type at
`src/lib/monitor/types.ts:670-696`).

- **`unstarted-task`** (`seatTick.ts:1508-1516`): an assigned task nobody
  started, while its `updatedAt` is younger than the backlog bound of three
  days (`isUnstarted`, `seatTick.ts:283-290`; bound at `:155`); older ones are
  counted as backlog the wake "no longer names" (`:1343`, `:1514`). An
  accepted (`chosen`) task in inbox or assigned without a lane or hold gets a
  reminder after one hour, repeated daily (`seatTickReminders.ts:175-187`,
  `SEAT_REMINDER_AFTER_MS` and `SEAT_REMINDER_REPEAT_MS` at `:9-10`).
- **`overdue-task`** (`seatTick.ts:1509`): a task past `dueAt` that is not
  done, runs here, and has no hold with a future `until`
  (`taskIsOverdue`, `seatTickReminders.ts:44-47`). The store returns at most 51
  rows per check (`src/lib/tasks/store.ts:650-662`). The reason tells the seat
  to start, finish, hold with an until, close with a note, or move `dueAt`
  with a reason (`seatTick.ts:1618`).
- **`stalled`** (`seatTick.ts:1491-1494`): about lanes only.
- **Waiting rows**: held or blocked tasks, once a day each
  (`seatTickTaskPage`, `seatTickReminders.ts:221-282`).

All three task classes share one page: at most 10 rows and 1,500 characters
(`seatTickReminders.ts:270`), ordered overdue, then unstarted, then waiting
(`:250-257`), with a header of counts (`:280`). The page rides wakes no more
often than the project's wake interval (`taskPageDue`, `seatTick.ts:1345`).
The wake message itself is bounded to 4,000 characters, pages added on top
(`src/lib/monitor/report.ts:125`, `:338`).

The wake delivered at 18:51:57 UTC on 2026-12-09 carried: "Tasks: overdue
290+, unstarted 40, waiting 45. This page: 5. Not yet named in the last 24 h:
237 more, on later wakes. Named in the last 24 h: 133." With 133 rows named a
day out of more than 370, a given row comes round roughly every two to three
days.

### 1.3 Legatus's wake

Legatus's tick wakes only for agenda rows and its own interval
(`decideLegatus`, `src/lib/monitor/seatTick.ts:1194-1207`). Agenda rows live in
`seat_agenda` (`src/lib/monitor/seatAgendaSchema.ts:49-56`) with kinds
`legatus-question`, `operator-launch`, `capacity-critical` and
`legatus-message` (`src/lib/monitor/seatAgenda.ts:20-31`); `agendaWake`
renders one item per row (`seatTick.ts:1174-1191`). Acknowledging a row erases
its text (`seatAgenda.ts:147`). On a new Legatus generation,
`reconcileLegatusFormAgenda` re-queues the waiting forms for the new seat
(`seatAgenda.ts:193-215`). Nothing about board tasks reaches Legatus's wake
today; the interim line makes Legatus ask each seat.

### 1.4 Task fields, and why none of them names an operator request

| Field | Writer | What it records | Measured on this board's 685 open tasks |
|---|---|---|---|
| `source` (`src/lib/tasks/types.ts:152-158`, `:274`) | only the inbox auto-capture curator (`src/lib/tasks/curator.ts:122`, `:282`, route `/api/tasks/curator`) | the user prompt behind an auto-captured card | 0 |
| `origin` (`types.ts:103-116`, `:276`) | launch admission placeholders | why a placeholder exists | 3 |
| `statusBy` (`types.ts:35-43`; create at `src/lib/tasks/commands.ts:608`) | the named writer of the current status | who put the task in its column; lost when an unnamed writer moves it | 1 operator, 286 agent, 398 none |
| `note` (`types.ts:217-218`, `:322-331`) | every writer, replaced each time | the current situation | authors: 318 orchestrator, 49 agent |
| `progress` (`types.ts:28-33`) | agents | an estimate; the seat writes it too | 209 |
| `dueAt`, `dueHistory` (`types.ts:258-266`) | create (now required, `src/lib/mcp/bindings.ts:2571-2580`) and moves | a promise date and its slips | 414 with a date |
| `hold` (`types.ts:5-14`) | agents, operator | what ends the wait; `until` only for `limit` and `postponed` (`src/lib/tasks/hold.ts:44-46`, `:63`) | 340 held: 100 postponed, 92 resource, 60 task, 24 worker, 23 external, 23 pr, 18 operator |
| `accounting.holds`, `readyAt` (`src/lib/tasks/accounting.ts:5-15`, `:46-55`) | `retainAccountingHold` on each hold transition | hold history and the ready instant | 335 |
| `prototypeReviews` (`types.ts:209`) | form publication and answers; each decision names `decidedBy` (`src/lib/prototypeReview/types.ts:81-83`) | forms on the task | 47 |
| text and details | everyone | prose; the seat often writes "Origin: operator …" | 502 mention operator, owner, Legatus or relay words |

None of these answers "is this the operator's own ask". `source` covers one
capture path that no seat uses. `statusBy` names the writer of the current
column and disappears on the next unnamed move. Prose matches three tasks in
four. Seat-to-seat and Legatus messages (`legatus-message` rows, 1,519 in the
table today) lose their text on acknowledgement and are not linked to the task
the seat then creates.

### 1.5 Where operator requests enter

| Path | Code | What the server knows |
|---|---|---|
| Owner creates a card on the board or phone | `src/app/api/tasks/route.ts:91-97` (`statusActor: OPERATOR_PAUSE_RESUME_ACTOR`) | the request's principal: the owner, or a team member |
| Owner's Telegram DM to the relay | `src/lib/externalRelay/dmTask.ts:426-431` (`actor: "operator"`, then `assigned`) | a verified owner-tier request; open PR #4924 reshapes this file |
| Verified owner relay calls `create_task` | `src/lib/mcp/bindings.ts:2618-2627` (`ownerRelayCaller`, `:9234-9238`, moves the task to `assigned`) | a live owner-tier relay |
| Owner relay or Legatus hands the ask to the seat | `send_message_to_orchestrator` (`src/lib/mcp/server.ts:4434-4436`) | the message's authorship; the task the seat creates afterwards carries none of it |
| Operator types to the seat | the seat's composer; the message carries `MessageOrigin` kind `operator` (`src/lib/runtime/messageOrigin.ts:23-34`) | the message's authorship; the task the seat creates carries none of it |
| Operator answers a form | `prototypeReviews[].decision.decidedBy` | the answer and its author |

The dominant path in this project is the fourth and fifth: the operator speaks
to Legatus or the seat, and the seat creates or updates the task. Only the seat
can link that task to the ask.

### 1.6 Bridge reports and the digest that exists

The seat files bridge reports through `bridge_report`; an interval wake asks
for one status digest when the board moved and nothing was reported for an
interval (orchestrator-reports R3). Deterministic outcomes are written by the
server as "rule reports" with stable keys (`ruleReports`,
`src/lib/monitor/ruleReports.ts:28-41`, appended by
`recordSeatRuleReports`, `src/lib/monitor/seatTickReports.ts:55-91`). Rule
reports go to the report log only; the Telegram copy is attached only on the
`bridge_report` tool path (`bindings.ts:4685-4763`). The project's Telegram
report chat is a group (`effectiveReportTelegram`,
`src/lib/projects/settings.ts:418-422`).

### 1.7 Rotation today

A rotation composes the successor mandate from the core, one history section
and one fresh handoff (`composeSuccessorMandate`,
`src/lib/orchestrator/handoffDigest.ts:209`). The handoff header points at the
predecessor's last 40 user and assistant records through
`conversation_messages` (`predecessorReadCall`,
`src/lib/orchestrator/seatCommand.ts:1561-1563`; header at `:1783-1797`). Its
task line is a pointer to the board maintenance report
(`HANDOFF_BOARD_REPORT_POINTER`, `handoffDigest.ts:161`; for Legatus, "Resume
the installation agenda with the current project seats", `seatCommand.ts:1798`).

The report is sent once per new seat epoch after the first turn
(`seatCommand.ts:640-645`, `startBoardReport` at
`src/lib/orchestrator/boardReportRun.ts:148-156`). Operator requests have no
section of their own: they are rows of section 5, "Tasks with nothing
running", capped at 8 rows (`src/lib/orchestrator/boardReport.ts:29`) with
inbox rows placed last so the byte bound cuts them first (`:450-475`). Forty
records of a seat that is woken every few minutes cover a few hours, so a
request asked days earlier reaches a successor only if it is one of those 8 rows.

### 1.8 Measured on this board

Read-only query on 2026-12-09 at about 19:00 UTC, over this project's tasks
and lanes:

| Quantity | Value |
|---|---|
| Open tasks | 685 (374 inbox, 287 assigned, 24 blocked) |
| Open tasks whose text carries the seat's own provenance prose ("Origin: operator", "operator asked", "via Legatus" and the Ukrainian forms) | 69 |
| … of which no movement for more than 48 h (movement as defined in §3.1, lanes read from their attempts) | 46 |
| … their age since last movement | median 8.4 days, maximum 75 days |
| … their status | 25 assigned, 18 inbox, 3 blocked |
| … their hold | 12 postponed, 10 task, 7 resource, 2 operator, 2 external, 2 pr, 11 none |
| … with an open lane | 14 |
| Open tasks with no movement for more than 48 h, all | 606 |

The 69 is a prose proxy with unknown precision; it estimates the marked set
when every seat marks its requests. At the median the aged requests are a
week old, far past any threshold; the missing piece is a signal that separates
about 46 rows from about 600.

## 2. Identifying an operator request

### 2.1 Candidates

| Candidate | Reliability | False positives | False negatives | Verdict |
|---|---|---|---|---|
| `task.source` | exact where set | none | every path except inbox auto-capture; 0 of 685 | no |
| `statusBy.actor.kind = operator` | exact at the moment of writing | a member's board create counts as the operator | lost on the next unnamed status move; seat-created tasks; 1 of 685 | no |
| Prose in text or details | none | 502 of 685 match; any task that mentions the operator | tasks whose writer used other words | no |
| `legatus-message` agenda rows | durable until acknowledged | Legatus's own instructions to seats | text erased on acknowledgement (`seatAgenda.ts:147`); no link to a task | no |
| Operator messages in the seat transcript (`MessageOrigin`) | exact authorship | every chat line, including questions and thanks | the link to a task needs the seat; the transcript reader of #741 was removed as unmaintained | no |
| Form history (`decidedBy: operator`) | exact | an answer that says "drop it" or "not now" | most requests never pass through a form; 47 of 685 have forms | as a movement event only (§3.1) |
| **A marker the server stamps where it knows the author, and the seat or Legatus declares otherwise** | exact on stamped paths; a recorded claim with the operator's words elsewhere | a seat that marks its own idea | a seat that forgets to mark | **chosen** |

### 2.2 The marker

`BoardTask.operatorRequest` (`src/lib/tasks/types.ts`), local to this
installation and never sent to linked boards (the wire carries an explicit
field set, `src/lib/links/taskWire.ts:3`):

```ts
interface TaskOperatorRequest {
  /** When the operator first asked. Ageing never starts before it. */
  askedAt: string;
  /** A later repeat of the same ask. Shown in the digest; moves no clock. */
  lastAskedAt?: string;
  via: "board" | "telegram-dm" | "owner-relay" | "seat-chat" | "legatus";
  /** The operator's words, at most 280 characters, redacted on write.
      Read by get_task only; the board feed, lists and write answers omit it,
      and it is never rendered into wakes, reports or Telegram. */
  quote: string | null;
  markedBy: { kind: "server" } | { kind: "operator" } | { kind: "seat" | "legatus"; conversationId: string };
  markedAt: string;
  /** Set when the marker is removed; the field stays so the next digest can say so. */
  cleared?: { at: string; by: TaskOperatorRequest["markedBy"]; reason: string };
}
```

**Stamped by the server**, with no agent involved:

1. `POST /api/tasks` (`route.ts:91`) when the request's principal is the owner
   (the unrestricted tier) and the task is created in `assigned`; also on the
   owner's later move of a marked-free task from `inbox` to `assigned`
   (`/api/tasks/[id]`). The owner's own inbox cards stay unmarked: the
   board's contract is that the owner's move to assigned starts inbox work
   (`seatTick.ts:1518-1525`). A team member's create is never stamped.
   `via: "board"`.
2. `dmTask.ts:426` (Telegram DM to the relay). `via: "telegram-dm"`,
   `askedAt` = the DM's time. Only the owner's DM is stamped; a trusted
   requester's card, granted for one project, carries no mark.
3. `create_task` from a verified owner relay of the owner's tier
   (`bindings.ts:2621`). `via: "owner-relay"`. A trusted requester's relay
   marks nothing.

**Declared** through `create_task` and `update_task` with
`operatorRequest: { askedAt, quote, via? }`:

- by the project's designated seat (`via: "seat-chat"` by default) or by
  Legatus (`via: "legatus"`); the quote is required for both;
- by the operator's own session or the voice gateway (`markedBy: operator`);
- refused for every other caller (workers, stages, deputies, another
  project's seat, unidentified callers) with `TASK_INVALID_FIELD` on
  `operatorRequest`. The caller is the server's attribution
  (`attributionOf`, as `pauseResumeActorOf` uses it at `bindings.ts:1364-1373`);
  no argument can name it.

**Cleared** with `operatorRequest: null` plus `operatorRequestClearReason`
(at most 200 characters). The seat must give the reason; Legatus and the
operator may clear without one. Board maintenance, the curator, proactive
admission, notice cards, release and cleaner tasks never set or clear it
(`createTask` callers listed in §9.5).

**False positives of the choice.** A seat marks its own idea, or a request
that came from another seat. Bound: the declared marker carries the operator's
words, the digest shows every marked task to the operator daily, and Legatus or
the operator can clear it. A member-created card on the board is excluded by the
principal check. **False negatives.** A seat forgets to mark a request it
creates from chat or from a Legatus message. Bound: Legatus relays most
requests and can mark the task itself (Legatus has installation-wide reach,
`src/lib/orchestrator/legatusSeat.ts:30-32`, and `update_task` is not fenced
across projects, `bindings.ts:2216-2241`); the `create_task` and `update_task`
descriptions name the field; the one-time backfill of decision D4 (Legatus
asks each seat to mark its open requests) covers what exists today. Requests that reach a seat by chat and are answered in the same turn
need no task and no marker.

## 3. The ageing signal

### 3.1 What counts as movement

One pure function, `operatorRequestAgeing(task, lanes, forms, now)` in a new
`src/lib/monitor/operatorRequests.ts`, computes `movedAt` as the latest of:

| Counts | Source | Why |
|---|---|---|
| `askedAt` | the marker | the clock never starts before the ask |
| a linked lane created | `lane.createdAt`, lanes from `task.pipelineIds` or `lane.taskIds` | work was started |
| a stage attempt started or finished | `runs[].attempts[].startedAt`, `.completedAt` | the same stamps as the board report's `movedAt` (`boardReportRun.ts:182-184`) and `laneMovedAt` (`src/lib/pipelines/laneMovement.ts:13-25`) |
| a merge | `lane.merge.mergedAt` | delivered |
| a message delivered to an assigned agent | `task.assignments[].at` on a `delivered` row | the message carried the work |
| a launch started for an assigned agent | `task.assignments[].startedAt`, written by the controller's task reconcile once the launch's first message is confirmed, on marked tasks only (`src/lib/tasks/reconcile.ts`) | a reservation, a failed launch and text left in a composer carried nothing |
| an answered form on the task | `ownerAnswerAt(decision)` (`src/lib/prototypeReview/model.ts`): the answer of the operator, Legatus or the team's owner, proved by `byOwner` or, for an older record, by the member's role; an amendment by anyone else keeps the earlier time in `ownerAnsweredAt` | someone with the operator's authority moved it |

| Does not count | Why |
|---|---|
| `updatedAt`, note, text, details, priority, colour, icon | every touch bumps them; counting them would let a seat silence the alarm by editing the card |
| `dueAt` moves | a slip is the opposite of movement; `dueHistory` already counts slips |
| hold set, changed or cleared | a hold names a wait; §3.2 decides whether it is a choice |
| `progress` | the seat writes it too (on this board the seat wrote it on 078ae609); a stage's movement already counts through its attempts |
| `pausedAt`, `resumedAt`, `controllerWait`, `verdictRecovery` stamps | `laneMovedAt` includes the last two, and a recovery re-read advances them while nothing moves |
| a repeated ask (`lastAskedAt`) | a repeat is a sign of ageing |
| a status move other than to done | moving a card between columns starts nothing |

The function reads only rows the tick already holds: the project's task
inputs, the lanes it loads for the same check (`hotLanes` in
`seatTickSources.ts`) and the form rows on the task itself. One case reads
more: a member's form answer written without `byOwner`, newer than the rest of
the clock, looks up that member's role.

### 3.2 The seat's three choices, and how each is recorded

The alarm stops while one of these holds. Each is an existing field with its
author recorded, so no new disposition record is needed:

| Choice | Recorded as | Stops the alarm until |
|---|---|---|
| **Queue** | a `postponed` or `limit` hold with `until` and a note naming what it waits for (`hold.ts:44`); after WORK queue slice S4, a `work` hold whose entry is live | `until`, counted at most 7 days from the hold's `since`; for a `work` hold, while the entry is queued, admitted or running |
| **Ask the operator** | a waiting round on the task (`publish_prototype_review` with `taskId`; the round's undecided state is in the task row, `types.ts:209`) | the answer; the answer itself is movement (§3.1) |
| **Close** (D2) | status `done` with a note in the same call | while the task stays done; the next digest lists the closure with its note. The operator may reopen it by moving it out of done; the marker stays, the reopen is no movement, so an old request is aged again on the next check |

A hold without `until` is no choice for an operator request: `operator`,
`task`, `pr`, `issue`, `worker`, `resource`, `external` and `unstated` holds
silence an ordinary task for ever (`taskHasBlocker`,
`seatTickReminders.ts:38-42`), and that is how task 7c67f534 sat six days. An
`operator` hold without a form is the clearest case: the seat thinks the
operator owes a move and has not asked.

A seat decision form (`seat-decisions` rows) counts when its title, a
question, an option or a variant names the task's id (whole or its first eight
characters; the form's notice carries those ids) and the tick's form source was
read in this check (`seatTickFormPage`,
`src/lib/monitor/seatTickForms.ts:5-29`). A read served from a board body kept
from an earlier build counts as not read. A form published after the read waits
for the next check. A read that joins a board build
started for other inputs counts as not read. The same read
decides a round on the task: it counts while that source lists a waiting row
for the task, so a withdrawn round stops counting. When that source
was skipped, as in both wakes read on 2026-12-09, only the round on the task
row counts and the row says "form source not read".

**Escalation** (decision D3): once a request is 7 days past `askedAt` and no
lane was ever created for it, a dated hold no longer counts; only a form or a
close stops the alarm.

### 3.3 Why 48 hours

- It is the operator's own number in item 2 and "over two days" in item 3.
- It is the stall rule this codebase already applies to operator requests and
  lanes (`classify.ts:19`, used by the tick through `evidenceStallReason`,
  `seatTick.ts:449`).
- It lies inside the three-day backlog bound after which an untouched assigned
  task leaves the `unstarted-task` reason (`seatTick.ts:155`, `:283-290`), so
  a request is raised before the existing reason goes quiet about it.
- Heavy checks on this machine run in nightly WORK windows. A lane that misses
  one window legitimately waits up to 24 hours; 48 hours allows one missed
  window and raises the second.
- The measurement in §1.8 shows the aged requests are a week old at the median.
  A shorter threshold would mostly add noise from requests that move daily.

The threshold is a constant beside the ageing function, read once per check.

### 3.4 States

| State | Condition | Where it shows |
|---|---|---|
| `moving` | `now − movedAt ≤ 48 h` | digest (if open more than two days) |
| `aged` | more than 48 h since `movedAt` and no choice | seat wake, Legatus digest |
| `queued` | a choice of §3.2 "queue" in force | digest, with the date and the note |
| `asked` | a waiting form | digest, as "waiting for you since …" |
| closed | status `done` | the next digest, once |
| unmarked | `cleared` set | the next digest, once, with who and why |

## 4. Where the alarm appears

### 4.1 The seat's wake

A new section, **Operator requests**, rendered before the Tasks page in
`seatTickWakeMessage` (`report.ts:338`, beside `taskPage`, `lanePage` and
`formPage`):

```
Operator requests: 3 without movement over 48 h (no choice recorded), 2 queued, 1 waiting for the operator. For each row: queue it (postponed hold with until, at most 7 days; or a WORK entry), close it with a note, or ask the operator in a form (publish_prototype_review with taskId).
- 7c67f534-… | asked 2026-12-03 via legatus | no movement 6d | inbox | hold: worker, no date: after lane be502521 merges | Show OpenAI and Gemini dictation while speaking
- …
```

- At most 8 rows, and 1,200 characters for the whole section with its header;
  the header counts every state. A request no wake has named comes first,
  oldest movement first, then the one named longest ago. The stamps that record
  each naming are kept apart from the ledger's general history, so other items
  cannot push them out.
- A wake reason `operator-request` ("3 operator requests without movement
  over 48 h") is added to `SeatTickWakeReasonKind` and its list
  (`src/lib/monitor/types.ts:184-262`) and to the versioned reasons
  (`seatTick.ts:1589`). It is due under the same project interval as the Tasks
  page (`taskPageDue`, `seatTick.ts:1345`), so it adds no wake of its own when the
  interval has not elapsed, and it is a reason by itself when it has.
- Each row is credited only when a landed wake carried it, through the existing
  reminder ledger (`reminder:` versions, `seatTickReminders.ts:19-31`) under
  key `reminder:operator-request:<sha256(task id)>`, and comes back 24 hours
  later while it stays aged. A restart neither repeats nor drops it.
- Rows this section names are left out of the Tasks page (the same exclusion
  `seatTickTaskPage` applies to rows other sections carry, `:231-233`), so a
  request is never listed twice.
- The task input gains `operatorRequest` (`askedAt`, `via`) and the computed
  `ageing` (`state`, `movedAt`, `choice`), filled in both builders
  (`seatTickSources.ts:3038`, `:3627`).

### 4.2 Legatus's wake

Legatus learns of aged requests through the daily digest of §5: one agenda
row a day, kind `operator-requests`, which wakes Legatus like any agenda row.
Each row the digest names as `aged` also says how many days the seat has been
shown it without recording a choice, so Legatus knows which seat to push.
A per-request urgent row to Legatus is deferred: at the 48-hour scale a daily
read is enough, and Legatus already has 1,519 seat messages behind it.

### 4.3 Each branch, and its outcome

| Branch | Outcome |
|---|---|
| Seat busy | the wake is skipped as today; the section is due on the next check that lands; nothing is credited |
| Seat tick off for the project | no seat wake; the digest still lists the project's requests and says "tick off" |
| No designated seat | the digest lists the rows with "no seat" |
| Seat rotation | the board maintenance report lists every request (§6.1); the ledger keeps the 24-hour repeat, as it does for task rows |
| Viewer restart | the ledger and the marker are durable; the next check recomputes the same states |
| Legatus busy or its tick off | the agenda row stays pending until a wake lands |
| No Legatus seat | the row stays pending; nothing reaches the operator until a seat exists (a risk accepted with decision D1) |
| Legatus rotation | today's row is queued again for the new generation (§6.2) |
| Form source skipped this check | only task-row forms count as "asked"; the row says so |

## 5. The daily digest

### 5.1 Channel (decision D1)

Legatus relays. The server writes one cross-project agenda row a day for
Legatus; Legatus relays the list in its conversation with the operator and
pushes the seats that recorded no choice. One message covers every project, it
arrives where the operator asks, it continues the interim line, and Legatus acts
on it in the same turn. Accepted cost: an agent sits between the list and the
operator, and nothing reaches the operator while Legatus has no seat.

### 5.2 Timing and delivery

On the first Legatus check after 08:00 in the operator's time zone
(`operatorTimeZone()`; 06:00 UTC today, the interim's hour), the check inserts
`operator-requests:<YYYY-MM-DD>` into `seat_agenda` with target `''`
(Legatus), `ON CONFLICT DO NOTHING`, as `queueCapacityIncident` does
(`seatAgenda.ts:170-182`). The row's text stays empty; the list is rendered
when the wake is composed, from the live store, so a request closed at 07:55
does not appear and the acknowledgement, which erases text, loses nothing.
The wake renders it as its own page (the `formPage` pattern), at most 15 rows
and 2,400 characters, then "and N more: `list_tasks operatorRequest:true`".
The row is acknowledged only by a landed wake.

### 5.3 Shape

Agent-facing (the Legatus wake), state and reason first:

```
Operator requests, 2026-12-10 (all projects): 9 open over 2 days; 4 without movement and no choice, 2 waiting for the operator, 2 queued, 1 moving. Since yesterday: 1 closed, 0 unmarked.
Relay this to the operator in their language, then push the seats on the rows without a choice.
- delegatus · no movement 6 d, no choice, shown to the seat 3 days · asked 03.12 via Legatus · waits for lane be502521 (no date) · «Show OpenAI and Gemini dictation while speaking» · 7c67f534
- delegatus · waiting for the operator since 08.12 · form: which slice first · «…» · aa82f263
- celestia · queued until 12.12 · next WORK window · «…» · …
- delegatus · moving · lane 1a4b9af8 at fix · «…» · …
Closed since yesterday:
- stikon · closed by the seat: duplicate of 5b1c… · «…»
```

The relay Legatus writes to the operator follows the same order in the
operator's language: what is stuck and why, what waits for the operator, what is
queued with its date, what moved, what was closed. Quotes stay out of it.

## 6. Rotation handover

### 6.1 A project seat's successor

The board maintenance report gains a section **Operator requests**, placed
first in `composeBoardReport` (`boardReport.ts:325`) and never cut by the byte
bound (the header, gaps line and sections 1–3 are uncut today,
`docs/design/board-maintenance-report.md` §6):

```
0. Operator requests (5): 3 without movement over 48 h and no choice, 1 queued, 1 moving.
- task 7c67f534… [inbox] «…»: no movement 6 d since asked 03.12 via legatus; hold worker, no date
- …
WORK queue: 2 live entries for this project, oldest queued 31 h: wq_…, wq_….
```

- Every open marked task is listed, moving ones included, at most 12 rows,
  then "(k more: list_tasks operatorRequest:true)". The successor needs every
  open request, and the predecessor's 24-hour ledger would otherwise keep an
  already-shown row back for a day.
- The WORK line reads the queue through `work_queue` once 078ae609 S1 is on
  main and is omitted before that.
- The section is omitted when the project has no marked task, so a report for
  a project without requests stays byte-identical.
- `reportTaskFrom` (`boardReportRun.ts:211-226`) carries the marker and the
  ageing state.
- The handoff text stays as it is: its pointer already sends the successor to
  this report (`handoffDigest.ts:161`), and its 40-record read
  (`seatCommand.ts:1561-1563`) keeps the recent story.

### 6.2 A Legatus successor

`reconcileLegatusFormAgenda` (`seatAgenda.ts:193-215`) already re-queues the
waiting forms when the Legatus generation changes. It gains one more insert:
today's `operator-requests:<date>` row under the new generation's id when the
old row was acknowledged by the predecessor. The successor's first wake carries
the digest. The WORK queue's own Legatus block (078ae609 S2, §5.2 of its
design) carries the queue head on every Legatus wake.

## 7. Connection to item 1, the WORK queue

- **Choice "queue" for a machine wait.** Before 078ae609 S4, the seat records a
  machine wait as a `postponed` hold until the next window, with the window in
  the note. After S4 it records a `work` hold whose `ref` names a live entry,
  and the ageing function reads the tick's `workHold` flag (`live`, `missing`,
  `finished`; S4 §4.2 of the WORK design): `live` is a choice, the other two are
  not.
- **Priority.** When the seat enqueues work for a marked task, it sets the
  entry's priority class to `operator-request` with the reason "operator
  request of <date>", as the operator allowed (WORK form answer Q5). The marker
  is the evidence the reason names.
- **Age.** The WORK queue's stale rule (queued 24 hours without a move) and its
  Legatus block cover the age of the wait itself; this design adds the age of
  the request around it.
- **Rotation.** §6.1 lists the project's live WORK entries.

Under that design, slice 8 would have been a WORK entry with its age from
2026-12-04 10:09 UTC. Under this one, had task aa82f263 been marked, it would
have been aged on 2026-12-06 and shown to the seat once a day, and the next
morning's digest would have named it as waiting for a window with no date.

## 8. What `overdue-task` already covers, and what it misses

`overdue-task` is the closest existing mechanism to item 2. It already names
tasks by id, once a day each, with age, priority and slips, and tells the seat
to start, finish, hold or close. This design reuses its page discipline, its
ledger and its instruction style. Five gaps remain:

1. **It keys on the promise date.** A request whose due date lies ahead never
   appears, however long nothing moves: 7c67f534 was due 2026-12-17 and aa82f263
   2026-12-10, so neither was overdue while it stood (§1.1).
2. **It cannot tell operator requests apart.** 290+ overdue rows share one page
   with unstarted and waiting rows; 237 of them were "not yet named in the last
   24 h" on 2026-12-09, and priority is the only order (`seatTickReminders.ts:157-158`).
3. **A date move or a dated hold silences it.** Moving `dueAt` with a reason,
   or a hold with a future `until`, removes the row
   (`seatTickReminders.ts:44-47`; `store.ts:662`); the request ages unseen.
4. **It has no notion of movement.** "lane running" in the row means a lane
   exists, whether or not it moved this week.
5. **It never reaches Legatus or the operator.** It is a seat wake reason only.

Extending `overdue-task` to cover these would mean a second meaning for the
due date or a second ranking inside one shared page. The separate section is
smaller: about 150 lines over the same ledger, and the Tasks page keeps its
current behaviour for every task outside the aged operator requests.

## 9. Slices

S1 and S2 form package P1 and ship first. S3 and S4 follow, one pull request
each. Every lane runs only the test files its change touches, each by path
through `scripts/gate-slot.sh`, with private `HOME`, `XDG_CONFIG_HOME`,
`TMPDIR` and `LLV_STATE_DIR` and the Viewer control URL on a closed port.
Types, lint and the full checks run once at publication. Backend slices follow
the project's engine choice for backend work.

**Package P1: S1 + S2, ships first.**

- **One hand-off.** One builder lane, one pull request, two commits in order:
  S1, then S2. S1's tests pass at its own commit.
- **Why together.** The marker alone changes nothing a seat or the operator
  sees, and the alarm has no input without the marker.
- **Size.** About 1,000 lines: S1 about 400, S2 about 600.
- **Decisions it implements.** D2 (close with a note, reopen) in S1 and S2; D3
  (seven days from the ask) in S2. D1 belongs to S3; D4 needs no code.
- **Out of scope.** The Legatus digest (S3), the rotation section (S4), any
  backfill code, a board control to mark, and everything under "Deferred".
- **After deploy (D4, no code).** Legatus sends each project seat one message
  asking it to mark its open operator requests through `update_task` with the
  operator's words and the time of the ask. The interim line in Legatus's own
  note stays until S3 ships. A week later, compare
  `list_tasks operatorRequest:true` per project with the prose proxy of §1.8.

### 9.1 S1 — the marker (package P1, about 400 lines)

Files that change:

| File | Change |
|---|---|
| `src/lib/tasks/types.ts` | `TaskOperatorRequest` (§2.2) and the optional `BoardTask.operatorRequest` |
| `src/lib/tasks/commands.ts` | `createTask` (`:459`) and `patchTask` (`:679`): validate the declared input, apply the caller rule the call site passes as an option, stamp, clear with a reason, refuse a close without a note; a call that passes no caller rule refuses the field; the quote goes through `redactSecrets` (`src/lib/review.ts:67`) |
| `src/lib/tasks/store.ts` | row validation on read and write |
| `src/app/api/tasks/route.ts` | POST (`:72-97`): stamp `board` when `teamActor(req)` (`src/lib/team/actor.ts:79-95`) is the solo `operator` or a member whose role is `owner` (the check `accessKeyWithheld` makes at `actor.ts:128`) and the task is created in `assigned` |
| `src/app/api/tasks/[id]/route.ts` | PATCH (`:55-66`): the same principal check; stamp on the owner's move of an unmarked task from `inbox` to `assigned` |
| `src/lib/externalRelay/dmTask.ts` | stamp `telegram-dm` with the DM's time on the create at `:426-431` |
| `src/lib/mcp/bindings.ts` | `create_task` (`:2618-2627`): stamp `owner-relay` when `ownerRelayCaller` (`:9234-9238`) holds; the declared `operatorRequest` and `operatorRequestClearReason` on `create_task` and `update_task`; the caller rule from `attributionOf` (`:1319`); the `list_tasks` filter `operatorRequest: true`; compact rows carry `askedAt` and `via` and never the quote |
| `src/lib/mcp/server.ts` | input schemas and tool descriptions of `create_task`, `update_task` and `list_tasks` |

Caller rule, from the server's attribution only (no argument names the caller):

| Caller | How the server recognizes it | May |
|---|---|---|
| the designated seat of the task's project | attribution `manager` without `via`, and an authorized seat row for that project (`authorizedManagerSeats`, read as at `bindings.ts:1910`) | declare with a quote; clear with a reason |
| Legatus | `legatusSeatForProject(conversationId, project)` (`src/lib/orchestrator/legatusSeat.ts:35-38`) | declare with a quote; clear without a reason |
| the operator's own root session or the voice gateway | attribution `gateway`, which a root authority maps to (`bindings.ts:1307`) | declare (`markedBy: operator`); clear without a reason |
| every other caller: worker, stage, deputy, another project's seat, unidentified | — | nothing; `TASK_INVALID_FIELD` on `operatorRequest` |

Acceptance criteria:

- **A1.1** Over HTTP, an owner create in `assigned` carries `operatorRequest`
  with `via: "board"`, `markedBy: server` and `askedAt` equal to `createdAt`.
  A dated hold on that create stays with the task. An owner create in `inbox`,
  a team member's create, and an agent's or a service's create through the same
  route carry none.
- **A1.2** The owner's move of an unmarked task from `inbox` to `assigned`
  stamps it with the move's time; a member's move does not; a move of a marked
  task leaves its marker as it was.
- **A1.3** The owner's Telegram DM task carries `via: "telegram-dm"` with
  `askedAt` equal to the DM's time; a replay of the same DM yields one task with
  one marker. A trusted requester's DM task carries none.
- **A1.4** A `create_task` from a verified owner relay carries
  `via: "owner-relay"`; the same call from a trusted requester's relay or an
  ordinary agent carries none.
- **A1.5** Declarations follow the caller table. The seat and Legatus are
  refused without a quote. Every other caller is refused with
  `TASK_INVALID_FIELD` on `operatorRequest`, and the task is unchanged.
- **A1.6** An `askedAt` later than now, or a quote over 280 characters, is
  refused; a credential-shaped string in the quote is stored redacted.
- **A1.7** Clearing sets `cleared { at, by, reason }` and keeps the rest of the
  record. The seat's clear without `operatorRequestClearReason` is refused;
  Legatus's and the gateway's succeed without one.
- **A1.8** Close (D2): an `update_task` that moves a marked task to `done`
  without a `note` in the same call, also when that call clears the mark, is
  refused with `TASK_INVALID_FIELD` on `note`; with a note it succeeds and the marker stays on the done task. A
  later move out of `done` keeps the marker.
- **A1.9** `list_tasks operatorRequest:true` returns exactly the marked,
  uncleared tasks; its compact rows show `askedAt` and `via` and no quote;
  the board feed omits the quote; `get_task` returns the whole record.
- **A1.10** The field never appears on the linked-board wire
  (`src/lib/links/taskWire.ts:3`), and no writer of §9.5 can set or clear it,
  because a call without a caller rule refuses the field.
- **A1.11** A store row written before S1 reads unchanged, and a marked row
  survives a write and a read.

Tests (each by path):
- `src/lib/tasks/taskCreate.test.ts`: A1.2, A1.5 (quote), A1.6, A1.7, A1.8 and
  A1.10 at the command level.
- `src/app/api/tasks/route.test.ts`: A1.1 on the HTTP path for the owner, a
  member, an agent and a service.
- new `src/app/api/tasks/[id]/route.test.ts` (the item route has no test file
  today): A1.2 on the HTTP path for the owner and a member.
- `src/lib/externalRelay/dmTask.test.ts`: A1.3.
- `src/lib/mcp/taskDetails.integration.test.ts` (MCP SDK client against the
  real server on port 0): A1.4, A1.5 for a worker, a stage, a deputy and
  another project's seat, A1.8 and A1.9.
- `src/lib/tasks/store.sqlite.test.ts`: A1.11.
- `src/lib/links/taskWire.test.ts`: A1.10 for the wire.
- Dependent: `src/lib/mcp/schemaParity.test.ts`, `src/lib/mcp/server.test.ts`.

### 9.2 S2 — the seat alarm (package P1, about 600 lines)

Files that change:

| File | Change |
|---|---|
| new `src/lib/monitor/operatorRequests.ts` | `operatorRequestAgeing(task, lanes, forms, now)` (§3.1–§3.4); the constants 48 hours (§3.3) and 7 days (§3.2 and D3) beside it; the section's page builder (§4.1) |
| `src/lib/monitor/types.ts` | reason kind `operator-request` in `SeatTickWakeReasonKind` and its list (`:184-262`); `SeatTickTaskInput` (`:670-696`) gains `operatorRequest { askedAt, via }` and `ageing { state, movedAt, choice }`; the page type |
| `src/lib/monitor/seatTickSources.ts` | both task-input builders (`:3038-3043`, `:3627-3636`) fill the marker and the ageing state from the task row (its `assignments`, `prototypeReviews` and `pipelineIds`) and the lanes the check already loads (`sources.pipelines()`, `:886`) |
| `src/lib/tasks/reconcile.ts`, `src/lib/accounts/migration/controller.ts` | the persisted task reconcile records `startedAt` on a marked task's launch rows from the launch receipt |
| `src/lib/monitor/seatTick.ts` | the candidate reason and its page under `taskPageDue` (`:1345`); `operator-request` in `versionedReasons` (`:1589`) |
| `src/lib/monitor/seatTickReminders.ts` | rows the new section names are left out of the Tasks page, beside its existing exclusions (`:231-233`) |
| `src/lib/monitor/report.ts` | the section before the Tasks page in `seatTickWakeMessage` (`:338`) |
| `src/lib/monitor/seatTickController.ts` | the page travels beside `taskPage` into rendering (`:1777`) and into the commit plan (`:1827`), so its rows are credited only on landing |

Acceptance criteria:

- **A2.1** Movement (§3.1): each source advances `movedAt`. None of these does:
  note, text or details, `dueAt`, a hold set, changed or cleared, `progress`, a
  status move other than to done, the `pausedAt`, `resumedAt`,
  `controllerWait` and `verdictRecovery` stamps, `lastAskedAt`.
- **A2.2** A marked open task is `aged` when more than 48 hours have passed
  since `movedAt` and no choice holds; at exactly 48 hours it is `moving`.
- **A2.3** Choices (§3.2): a `postponed` or `limit` hold with `until` counts
  until the earlier of `until` and its `since` plus 7 days; a hold of any kind
  without `until` is no choice; a waiting form round on the task counts until
  it is answered; `done` takes the task out. When a choice lapses, the task is
  aged on the next check.
- **A2.4** Escalation (D3): once 7 days have passed since `askedAt` and the task
  never had a linked lane, a dated hold no longer counts; only a waiting form
  or a close stops the alarm.
- **A2.5** Reopen (D2): a marked task moved out of done is evaluated again; the
  reopen is no movement, so a request whose last movement is older than 48
  hours is aged on the next check.
- **A2.6** The seat's wake carries the section of §4.1 before the Tasks page: a
  header counting every state, then at most 8 rows, 1,200 characters with the
  header, in the order of §4.1. Each row gives the id, the ask's date and `via`, the days
  without movement, the status, the hold with its date or "no date", and the
  title. It never carries the quote.
- **A2.7** The reason `operator-request` is raised only when the Tasks page is
  due under the project's wake interval; it adds no wake inside the interval.
- **A2.8** A row is credited only when a landed wake carried it, under
  `reminder:operator-request:<sha256(task id)>`; it comes back 24 hours later
  while still aged; a Viewer restart between two wakes neither repeats nor
  drops it.
- **A2.9** A task the section names is absent from the Tasks page of the same
  wake.
- **A2.10** A project with no marked task gets a wake byte-identical to today's,
  and the Tasks page behaves as today for every unmarked task.
- **A2.11** The ageing reads only rows the check already holds; S2 adds no
  store read per check. A lane absent from the loaded list contributes no
  movement.
- **A2.12** A waiting seat decision form that names the task counts as "asked"
  only when the check read its form source (`seatTickFormPage`,
  `src/lib/monitor/seatTickForms.ts:5-29`); otherwise only rounds on the task
  row count, and the row says "form source not read".

Tests (each by path):
- new `src/lib/monitor/operatorRequests.test.ts`: A2.1 one case per source and
  per non-source; A2.2 at 48 hours and just past it; A2.3 each choice, its
  lapse, and an `until` beyond 7 days counting as 7; A2.4 at day 7 with and
  without a lane; A2.5; A2.12.
- `src/lib/monitor/seatTick.test.ts`: the real `seatTickDecision` →
  `seatTickWakeCommit` → `seatTickDecision` sequence for A2.7, A2.8 (landing
  and the 24-hour return), A2.9 and A2.10.
- `src/lib/monitor/report.test.ts`: A2.6 (position, bound, no quote) and the
  byte-identical wake of A2.10.
- `src/lib/monitor/seatTickSources.test.ts`: both builders carry the marker and
  the ageing state; A2.11 with a counting fake of the sources.
- `src/lib/monitor/seatTickController.agenda.test.ts`: A2.8 across a restart
  between two wakes.

### 9.3 S3 — the Legatus digest (M, about 400 lines)

Files: `src/lib/monitor/seatAgenda.ts` (kind, daily insert, requeue in
`reconcileLegatusFormAgenda`), `src/lib/monitor/seatTick.ts` (`decideLegatus`
and the page), `src/lib/monitor/report.ts`, the Legatus mandate in
`src/lib/orchestrator/seatCommand.ts` (`legatusMandate`, `:1119`), one
paragraph: relay the digest, push the seats on rows without a choice. After it
ships, Legatus removes the interim line from its own note.

Tests:
- `src/lib/monitor/legatusTick.test.ts`: one row a day after 08:00 operator
  time and none before; two projects in one digest; a task closed before the
  wake is listed under "closed" and absent from the open rows; the row is
  acknowledged only on landing; a new Legatus generation gets today's row
  again; no Legatus seat leaves it pending.
- `src/lib/monitor/seatTickController.agenda.test.ts`: the insert is
  idempotent under concurrent checks.

### 9.4 S4 — the rotation section (S, about 250 lines)

Files: `src/lib/orchestrator/boardReport.ts` (section 0),
`src/lib/orchestrator/boardReportRun.ts` (adapter, WORK line behind its
availability).

Tests:
- `src/lib/orchestrator/boardReport.test.ts`: the section is first; a report
  pushed past 6,000 bytes cuts other sections and keeps it; it is omitted on
  a board without marked tasks, so the existing heading assertions
  (`boardReport.test.ts:167-171`, `:390`) stay valid.
- `src/lib/orchestrator/boardReportRun.test.ts`: the adapter carries the marker
  and the ageing state.

S3 and S4 can run side by side after S1 and S2.

### 9.5 Shared paths and open pull requests

Writers of tasks that must leave the marker alone: board maintenance
(`src/lib/boardMaintenance/run.ts:98`), the curator (`curator.ts:282`),
proactive admission (`src/lib/tasks/proactive.ts:140`), notice cards
(`seatTickController.ts:451`, `:505`), the cleaner (`src/lib/cleaner/run.ts:51`,
`:66`), release (`src/lib/release/production.ts:400`), service runs
(`src/lib/tasks/systemRun.ts:22`), startup retries
(`src/lib/runtime/startupRowRetries.ts:249`), durability
(`src/lib/state/durability.ts:1540`), and the linked-board merge
(`src/lib/links/taskApply.ts`), which applies only wire groups. Readers: the
compact and full task projections, the tick, the board report, the digest.

Open pull requests that touch the same files, read 2026-12-09:

| PR | Files shared | Effect on this design |
|---|---|---|
| #4757 seat change feed, slice 1 | `tasks/types.ts`, `commands.ts`, `store.ts`, `seatTick*.ts` | adds per-field provenance; S1 rebases on it and records the marker's writes through the same provenance once merged |
| #4924 owner requests through the relay | `dmTask.ts`, `bindings.ts` | removes the project picker and adds a durable owner-request record (`ownerParked.ts`); S1's DM stamp goes where its create lands |
| #4831 canonical task revisions for the Legatus screen | `commands.ts`, `store.ts`, `seatTickReminders.ts`, `seatAgenda.ts` | rebase only |
| #4744 Legatus detectors, #4752 urgent Legatus messages, #4830 Legatus agenda lists only waiting forms | `seatAgenda.ts`, `seatTick.ts` | S3 adds a kind beside theirs; #4830 changes the requeue S3 extends |
| #4579 waiting routing for operator holds | `hold.ts`, `commands.ts` | no change to holds here; rebase only |
| #4931, #4912, #4930 | `seatTick.ts`, `seatTickSources.ts`, `types.ts` | rebase only |

No existing test asserts behaviour this design reverses: the Tasks page keeps
its classes, and the new sections are omitted when nothing is marked.

## 10. The two examples through each slice

**Task 7c67f534.**
- After S1: Legatus relayed the operator's ask on 2026-12-03, so the seat (or
  Legatus) marks it `via: legatus`, `askedAt` 2026-12-03 04:26 UTC.
- After S2: no lane, no delivery, no form; the `worker` hold has no date.
  Aged at 2026-12-05 04:26 UTC. The section names it on the next wake after the
  interval, and daily after that. The seat must choose: a `postponed` hold until
  a date with "after lane be502521 merges"; or a form ("lane be502521 has not
  merged; start now, keep waiting, or drop?"); or a close.
- After S3: the digest of 2026-12-05 shows it as "no movement 2 d, no choice";
  if the seat has not chosen, the digest of 2026-12-06 says "shown to the seat
  1 day" and Legatus pushes the seat. With D3, a dated hold stops counting on
  2026-12-10 unless a lane exists.
- After S4: a seat rotation in between lists it first in the board report.

**Slice 8, lane e56b3fb6, task aa82f263.**
- After S1: marked when the operator asked for slice 8.
- After S2: the lane's last movement is 2026-12-04 10:09 UTC; aged on
  2026-12-06 10:09 UTC. The seat queues it: a `postponed` hold until the next
  window, or, after WORK S4, a `work` hold on a live entry with class
  `operator-request`.
- After S3: the digest lists it as "queued until <date>, next WORK window", or
  as "no choice" if the seat did nothing.
- Item 1 (WORK queue): the entry shows its own age from 2026-12-04.

## 11. Risks

- **Seats mark nothing.** The alarm is silent for unmarked requests. Mitigation:
  the server stamps three paths; Legatus, which relays most requests, can mark;
  the digest shows the operator what is marked, so a missing one is visible to
  the person who asked. Measured adoption after a week: count of marked tasks
  against the prose proxy of §1.8.
- **Snoozing.** A seat renews a dated hold every few days. Each renewal shows
  in the digest with the request's full age; D3 caps it.
- **Duplicates.** When the seat merges a duplicate into another task, it marks
  the survivor with the original `askedAt`; the closure note names the survivor
  and the digest shows it.
- **Volume at rollout.** About 46 aged rows on this board: the 1,200-character
  section holds about 4 a wake, so hourly wakes name all within the first day,
  and daily wakes take about twelve days a round.
- **No Legatus seat.** The operator gets nothing until one exists; accepted
  with D1, whose reversal path covers it.

## Deferred — not currently justified

- **Agent turn activity as movement.** A lane-less worker assigned to a task and
  busy for 48 hours would count as aged. It needs a registry read per assigned
  conversation; deliveries and lanes cover the common case.
- **A per-request urgent Legatus row.** The daily digest names every aged row
  and how long the seat has ignored it.
- **A board or phone control to mark or unmark.** The operator can ask the seat
  or Legatus; the owner's own assigned creates are stamped.
- **`until` on every hold kind.** It would let a `task` or `pr` hold carry a
  date and keep its reference. The queue choice uses `postponed` with the
  reference in the note until a second need appears.
- **A text-based backfill page.** Not chosen in D4.
- **Telegram copies of rule reports.** Needed only if D1 is reversed.
- **Showing the marker on cards.** No surface in the requirement names it.
- **Inheriting the marker on `accounting.correctsTaskId`.** The seat marks a
  correction task itself.
- **Reviving the #741 transcript reader.** It was removed for want of a caller,
  and the seat's declaration links the ask to the task more directly.

## Validation against the requirement

| Requirement | Where it holds |
|---|---|
| Tasks stop being forgotten (the operator's question) | §2 makes the operator's requests a recognizable set; §3–§4 raise each one that stops moving; §5 shows the operator the whole set daily; §6 hands it over |
| (1) machine waits are WORK entries with age | 078ae609 S1–S3; §7 connects: `work` hold as the queue choice, `operator-request` class, WORK line at rotation |
| (2) more than 48 h without progress appears in the seat's and Legatus's wake | §3.1 movement, §3.3 threshold, §4.1 seat section and reason, §4.2 Legatus digest row |
| (2) the seat must queue, close or ask by form | §3.2 three choices, each an existing field with its author; nothing else stops the alarm |
| (3) daily digest of requests open more than two days, each with a reason | §5: daily, every marked request open more than two days, state and reason per row, closures and unmarkings |
| (4) rotation hands over the queue and old requests explicitly | §6.1 section 0 of the board report with the WORK line; §6.2 the Legatus successor gets the digest |
| Interim: seat `monitorPrompt` unchanged | the alarm is derived by the tick; no note changes |
| Examples | §10 walks both through each slice |

## Decisions

Settled on 2026-12-09. Decided by the project seat under the full autonomy the
operator granted; the operator may review any of them. Each is therefore kept
reversible, and each entry names its reversal. The options not chosen are kept
here so a review can pick one without re-deriving it.

**D1 — Where the daily digest reaches the operator.**
- **Decision:** Legatus relays it. Every morning Delegatus prepares one list
  across all projects; Legatus relays it in its conversation with the operator
  and pushes the seats on requests without a choice (§5.1).
- Not chosen: the report log and Telegram report chat of each project (no
  agent in between, but one message per project, and the operator's words
  cannot appear because those chats are groups); both channels (survives a
  missing Legatus seat, at the cost of two copies every morning).
- Reversal: add a per-project rule report with a Telegram copy (under
  "Deferred"). S3 renders the list from the live store in one function, so a
  second channel reuses it.

**D2 — Whether a seat may close an operator request on its own.**
- **Decision:** yes, with a note in the same call. The next digest lists the
  closure with its note. The operator may reopen the request by moving it out
  of done, or by asking Legatus or the seat; the marker stays, and the request
  is under the alarm again (A1.8, A2.5).
- Not chosen: closing only through a form the operator answers (nothing closes
  without the operator's answer; more forms).
- Reversal: one refusal in `patchTask` for a seat's close of a marked task
  that has no decided form; no stored data changes.

**D3 — How long a seat may keep a request queued without starting it.**
- **Decision:** seven days from the ask. After that, while no lane was ever
  created for it, only a form or a close stops the alarm (§3.2, A2.4).
- Not chosen: no limit (each dated hold stops the alarm until its date, and the
  digest shows the full age); fourteen days.
- Reversal: one constant beside the 48-hour threshold in
  `src/lib/monitor/operatorRequests.ts`.

**D4 — The requests already on the board.**
- **Decision:** after P1 is deployed, Legatus asks each seat once to mark its
  open requests, with no code; about 69 candidates on this board (§1.8, §9).
- Not chosen: Delegatus proposing candidates found by their text for the seat
  to confirm (more code, and the text match also finds tasks that only mention
  the operator; under "Deferred"); marking only new requests while the interim
  daily line covers the old ones until they close.
- Reversal: a wrong marker is cleared by Legatus or the operator without a
  reason, or by the seat with one.
