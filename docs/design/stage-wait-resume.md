# A stage that waits for a check resumes on its completion

Status: design only. Nothing here is built. Code references are to main at
`b8d2baf0` (2026-12-10).

## Requirement

Source: an operator decision of 2026-12-10, relayed by Legatus to the Delegatus
project seat and recorded on board task `90ef3cbc`. In paraphrase: while a
stage waits for tests or a similar check, the lane must stay on that stage, and
the seat must not be woken each time this happens. The priority and ultrafast
speed tiers stay as they are. The operator accepts their extra cost because
they shorten the work.

The outcome this document designs for:

1. A stage ends its turn while it waits for a background test, a `gate-slot`
   queue, a recorded check or another background command. The lane does not
   move to the next stage.
2. The wait wakes neither the seat nor Legatus.
3. The same attempt, in the same conversation, continues when the completion
   event arrives. That event is a gate exit record or the exit of a background
   command.
4. No agent polls for longer than about five minutes.
5. The priority and ultrafast tiers are unchanged.

The decision also asked for a check of the turn-silence guard from commit
`4c6bb5cf` (#4939). Part 1, section 1 answers it.

## Method and limits

- The code was read at `b8d2baf0`. Line numbers refer to that revision.
- The installation's `state.sqlite` was read once, read-only, at
  2026-12-10T13:45:22Z. Every count in this document comes from that read.
  Lane and attempt facts come from the pipeline records and stage
  conversations, read through the Delegatus MCP tools.
- No tests, builds, type checks or browsers were run.
- The counts of window waits come from a text match on attempt summaries.
  Section 9 explains how.

## Part 1. What exists and where it falls short

### 1. Turn-silence guard

`src/lib/runtime/turnSilence.ts:10` puts a 15-minute deadline
(`TURN_SILENCE_MS`) on an open turn. The guard holds while a foreground tool, a
background task, a permission request or a provider retry is outstanding
(`turnSilence.ts:398-406`). It stops when the turn ends
(`turnSilence.ts:225-226`). All four structured hosts create one:
`claudeStreamBrokerHost.ts:1182`, `codexAppServerHost.ts:1564`,
`copilotAcpHost.ts:408` and `antigravityAcpHost.ts:1080`.
`structuredControls.ts:416` reads its progress to recover stalled Claude API
requests. `engineHost.ts:137-140` carries Codex sleep receipts on host events.

Commit `4c6bb5cf` (2026-12-09, #4939) counts an in-progress Codex native
`sleep` as progress for up to `CODEX_SLEEP_MAX_MS`, three hours
(`turnSilence.ts:13`). The count survives adoption
(`turnSilence.ts:210-216`).

For this requirement the guard is correct within its scope. Its scope is too
narrow:

- It protects only a turn that is still open. A Codex stage that sleeps inside
  its turn is no longer cut at 15 minutes.
- It does nothing after the turn ends.
- It does not hold the pipeline controller.
- It does not decide whether the seat is woken.
- It keeps long in-turn sleep polling alive, and that polling is the waste
  measured in section 9.

`src/lib/monitor/seatWakeResponse.ts` and `docs/reports/seat-silent-turn.md`
come from the 14 November quota incident. They define how the seat must answer
a wake that has already been delivered. They do not decide whether a stage
wait produces a wake.

### 2. How a run stage settles when its turn ends without `stage_report`

The controller runs `tickRunStage` in `src/lib/pipelines/engine.ts` on a
30-second watchdog (`FLOW_PIPELINE_WATCHDOG_MS`, `controller.ts:94`). When a
stage turn has ended without a report, the controller tries these steps in
order:

1. a recorded report;
2. provider recovery;
3. the host-death path;
4. the background hold (`engine.ts:11987-11991`);
5. the fenced verdict parse (`engine.ts:11992-12001`);
6. a one-time verdict request (`requestStageVerdictOnce`,
   `engine.ts:12007`, #1756), which waits three minutes
   (`VERDICT_REQUEST_ANSWER_WAIT_MS`, `engine.ts:8645`);
7. `recordVerdictRecoveryMiss` (`engine.ts:12009`), which parks.

A park (`park`, `engine.ts:3735`, through `parkPipelineState` at `:3749`) sets
the attempt and the lane to `needs_decision`.

Suppose the turn ends while a check is running outside the Claude harness
ledger. Nothing then holds the attempt. If the last message holds a fenced
`pass` verdict, the stage settles (`engine.ts:11994-11999`) and the lane moves
on while the check is still running. Otherwise the controller asks once and
parks three minutes later.

### 3. Background commands: the Claude harness ledger

`src/lib/pipelines/backgroundTasks.ts` reads the Claude transcript for:

- `run_in_background` tasks;
- Monitor and ScheduleWakeup entries;
- `<task-notification>` records;
- `TaskStop` calls;
- notices of killed work.

`holdForBackgroundTasks` (`engine.ts:8717-8763`) holds the attempt while any
task is live and writes a `waiting: …` state detail. Two bounds apply in
`stepBackgroundWait` (`backgroundTasks.ts:316`):

- one hour of transcript silence (`BACKGROUND_TASK_WAIT_CEILING_MS`, `:288`);
- four hours in total (`BACKGROUND_TASK_WAIT_LIMIT_MS`, `:292`).

When a bound expires, the attempt parks with a note that the same generation
can still report (`engine.ts:8752-8755`, `:20336`, `:20342-20370`).
`stage_report` refuses every verdict while a harness task is live
(`backgroundWorkRefusal`, `engine.ts:20592-20610`).

The hold has three gaps:

- The one-hour silence bound parks a healthy wait on a queue or window that
  lasts longer than an hour.
- The hold is skipped when a restart cut the turn (`engine.ts:11990`).
- A Codex transcript produces no ledger entries, so the hold never engages
  on Codex.

### 4. Recorded gate runs and their waits

`bash scripts/gate-slot.sh --record LOG <command>` runs `recordGate`
(`scripts/gate-wait.ts:77`):

- `openGateRecording` (`:39`) creates `LOG.gate/` with `owner.json` and
  `completion.json`.
- The deadline is four hours (`COMPLETION_WAIT_MS`, `:20`) unless a manifest
  sets one.
- Before dispatch, the recorder publishes `<root>/.gate-runs/<runId>.json`
  (`publishGateRun`, `gateCheckRecord.ts:78`, called at `gate-wait.ts:71`).
  The root is the process `TMPDIR`, or `LLV_GATE_CHECK_ROOT` on native Codex
  (`recorderGatePaths`, `gateCheckRecord.ts:41-63`).
- The recorder prints the `runId` (`gate-wait.ts:125`) and stays in the
  foreground until the command ends.
- It publishes the exit code by renaming a file to `LOG.gate/exit`
  (`publishGateExit`, `:194-204`).
- SIGTERM and SIGINT cancel the run, and the exit is still written
  (`:145-160`).
- Without a manifest, the command may execute for 15 minutes by default
  (`LLV_OWNED_RUN_TIMEOUT_MS`, `:94-96`).

`resolveGateRun` (`gateCheckRecord.ts:86-97`) checks a record against its
root's identity, its log path and the digest of its completion ticket.

Two waits exist:

- `gate-slot --wait` is bounded at nine minutes (`MAX_WAIT_MS`,
  `gateWait.ts:9`).
- `waitForGateCompletion` (`gateWait.ts:125-132`) waits until the recorder's
  deadline plus `CUSTODY_CLEANUP_MS`, which is 65 seconds
  (`recordedChecks/wire.ts:14`). It watches the directory with `fs.watch` and
  rechecks every second. The recheck also notices a dead recorder
  (`gateWait.ts:58-100`).

`gateSnapshot` (`gateWait.ts:26-48`) reports the queue position, `running`, or
`finished exit=N`. When the recorder is dead and no exit was written, it
throws.

Codex has the native `wait_for_check` tool (`gateCheckTool.ts:9-13`,
`:108-127`). It runs `waitForGateCompletion` inside the turn. The host
persists the wait and restarts it on adoption
(`codexAppServerHost.ts:4926-4934`). This is the only path today where a stage
waits for a check without polling, without parking and without waking the seat.

Claude has no equivalent. The stage guidance sends Claude stages to "the
engine's background completion notification" (`testGuidance.ts:15`). That is
the harness ledger from section 3, with its one-hour silence bound.

The run record already holds what a controller needs to hold and resume an
attempt: an id, a log, the owner's identity and a deadline. No controller code
reads it today.

### 5. Recorded-check handoff

With `recorded_check` and a `buildManifest`, a stage can checkpoint
`needs_decision` with a custody receipt
(`docs/design/recorded-check-handoff.md`). `stage_report` refuses `pass` while
a receipt is pending (`engine.ts:20664-20668`). On completion, the observer
sends one keyed message to the project's current seat
(`recordedChecks/observer.ts:311-320`, recipient at `:353-357`). The stage
stays parked until the seat continues it, so this path wakes the seat by
design.

The live store holds 10 rows in `recorded_checks` and 159 in
`recorded_checks_history`. Every row was started between 31 October and
2 November. No stage has used the path since.

### 6. Restart continuation

A Viewer restart can cut a Claude stage turn. `continueRestoredClaudeStage`
then sends "A Delegatus restart interrupted this stage. Background commands may
have died…" (`engine.ts:8245-8246`). It waits three minutes for the delivery to
be accepted (`RESTORE_CONTINUATION_WAIT_MS`, `:8243`). An accepted
continuation that brings no report is sent again, up to three times in all
(`RESTORE_CONTINUATION_LIMIT`, `:8244`).

If the first delivery is not accepted before its deadline, the attempt parks
at once (`:8392-8393`). The park text is the refusal the delivery layer
reported through `onRefused` (`engine.ts:558-559`). With no refusal on record,
the text is the generic `RESTORE_DELIVERY_TIMEOUT` (`:8248`), with a hint to
ask the stage to report or to use retry-stage (`:8249`).

`reportablePark` (`engine.ts:20342-20370`) lets the same live generation
report out of such a park. The lane is already `needs_decision` by then, so
the seat has already been woken.

### 7. The seat-tick reasons that fire for a waiting stage

All four reasons start from a park:

- **Lane event.** `needs_decision` projects to `stage_blocked`
  (`lifecycle/projector.ts:22-26`). That type is high-signal
  (`lifecycle/vocabulary.ts:117-133`), and `isOwedEvent` treats it as owed on
  an open lane (`monitor/seatTick.ts:345-358`).
- **Own lane settled.** `OWED_LANE_STATES` maps `needs_decision` to `parked`
  (`seatTick.ts:1916-1922`). The candidate is added at `seatTick.ts:1441-1443`.
- **Worker ask.** A seat-owned lane in `needs_decision` becomes a
  `lane-decision` item (`attention/routeTypes.ts:85-90`,
  `attention/seatAgenda.ts:189-205`). It repeats at the seat's cadence until
  the lane leaves the seat (`seatTick.ts:1450-1462`).
- **Stalled.** `stalledLanes` (`seatTick.ts:441-467`) reports a parked lane
  through `evidenceStallReason`.

A lane that stays `running` while its stage waits produces none of these:

- A host that is alive with an ended turn is classified `waiting` /
  `host_alive_turn_idle` (`lifecycle/liveness.ts:704`).
- Agent activity is classified only for open turns (`liveness.ts:718-721`), so
  `verifiedIdle` never sees an ended turn.
- Board maintenance treats a lane with a live `backgroundWait` as in flight
  (`boardMaintenance/triage.ts:130`).

The wakes therefore come from the parks. Holding the lane in `running` is
enough to keep the seat quiet.

### 8. Coverage by case

| Case | What holds the lane today | What resumes the stage | Where it falls short |
|---|---|---|---|
| A. Codex records a check and calls `wait_for_check` in the same turn | The open turn. Turn silence holds for a foreground tool. | The tool returns the exit and the tail. | Covered. |
| B. Claude runs the recorder or a command as a harness background task | `holdForBackgroundTasks` | The harness task notification | Parks after one silent hour. A restart cut skips the hold, and the continuation parks if not accepted within three minutes. |
| C. Any stage starts `--record` detached and ends its turn | Nothing | Nothing | Fenced verdict parse, then a verdict request, then a park. A fenced `pass` advances the lane while the check runs. |
| D. Codex ends its turn while a run is pending | Nothing; the Codex ledger is empty | Nothing | As in C. |
| E. A stage checkpoints `needs_decision` to wait for a check window | A park, by design | A seat message or a new attempt in a new conversation | Wakes the seat every time. The context is lost on each new attempt. This is the dominant case (section 9). |
| F. Recorded-check handoff | A park, by design | The seat continues the stage | Wakes the seat by design. Unused since 2 November. |
| G. Codex polls with `sleep`/`wait` inside an open turn | Turn silence counts the sleep as progress (up to three hours) | The agent's own poll | No wake, but every poll re-reads the context (section 9). |

### 9. Evidence from lanes

**Lane `e56b3fb6`, visual stage, attempt 5 (Claude).** All times are UTC on
2026-12-10.

- 12:22:51. The stage started a background waiter: a sleep loop until a
  check window that Legatus had set for 13:45.
- 12:26:38. The controller opened `backgroundWait`, with `until` at 13:26:38.
  The one-hour silence bound alone would have parked the attempt 19 minutes
  before the window opened.
- 13:04–13:06. The Viewer was redeployed. The restart cut the turn at
  13:06:41.
- 13:08:32. The restore continuation was requested, with a deadline of
  13:11:32. It was never accepted. The lane parked with "continuation delivery
  did not complete before its deadline". No refusal reason was retained.
- 13:14:16. The seat had to message the stage and tell it to re-arm.
- 13:14:19. The agent saw its waiter reported as killed.
- 13:14:24. The agent re-armed the waiter.

The same stage's attempts 1–4 each ended with the stage's own
`needs_decision` while it waited for a window.

**Other lanes on the same day.**

- `e469e5a0`: build attempts 3–5 (Claude). Each ended `needs_decision`,
  asking for review and then for a check window of about 35–75 minutes.
- `4c429caa`: build attempts 2–4 (Codex). Each ended `needs_decision`,
  asking for a WORK admission from Legatus.
- `be502521`: build attempt 2 ended the same way.

Each new attempt runs in a new conversation, so its context starts again.

**Project count.** The Delegatus project had 184 stage attempts that started
from 2026-12-09T00:00Z up to the read. Of these, 77 ended with the stage's own
`needs_decision` verdict, and 73 of the 77 summaries mention a window, WORK or
Legatus. The match is on summary text (`вікн|window`, `WORK|Легат|Legatus`).
It can count a summary that mentions a window for another reason, so 73 is an
upper estimate. Across all projects on the machine there were about 187 such
verdicts in the same period.

**Waste.** The waste-analytics design (`docs/design/usage-waste-analytics.md`
at commit `72fea39fcc`, not yet on main) reports two cases:

- In lane `0aa8d03c`, a Codex builder spent 358.8 M of its 451.8 M tokens
  (79.4%) on 1,024 polls while it waited for a check window. There were 992
  `sleep` calls of 60 seconds and 32 `wait` calls.
- Lane `bb807c18` had 29 build attempts. Of these, 28 ended `needs_decision`,
  and 26 decision answers each granted a check window. The 28 asks cost
  101.8 M tokens.

**Summary of Part 1.** Two places can keep a waiting stage on its attempt
without the seat: the Codex native wait and the Claude harness ledger. The
first works only while the turn stays open. The second is bounded by one hour
of silence and does not survive a restart. Nothing holds an attempt on a
recorded run after its turn ends. The largest source of seat wakes is case E:
stages park on purpose to wait for a check window. That is a protocol that
agents follow. Product code has no notion of a window: `gate-slot` and
`cpu-admission` know about CPU pressure and slot caps, and `pipeline_checks`
only chooses between cloud and local checks.

## Part 2. Design

### The wait contract

A stage declares a wait by starting a recorded run under its own `TMPDIR`:

```
bash scripts/gate-slot.sh --record "$TMPDIR/<name>.log" <command>
```

A `--manifest` run counts the same way. The run record that the recorder
publishes before dispatch is the declaration. Claude harness background tasks
stay a declaration as they are today. The design adds no new tool, and the
agent writes no new field.

The controller finds the record without trusting a path from the agent. The
stage's `TMPDIR` is `<scratch>/tmp`, created at spawn
(`structuredSpawn.ts:229-244`). The scratch directory is registered in the
attempt temp ledger with its `launchId` and `pipelineId`
(`attemptTempRetention.ts:49-55`, inserted at `:302-303`). The ledger already
reads by pipeline (`:465`). The controller selects the row for
`attempt.launchId` and reads `<scratch>/tmp/.gate-runs/`. On Codex, a check
that sets its own nested `TMPDIR` still publishes at the launch root
(`gateCheckRecord.ts:38-63`). On Claude, a check that changes `TMPDIR` before
it calls `gate-slot` publishes elsewhere, and that run is not held.

**A pending run** is a record in that directory, at most the 32 newest by
modification time, that meets all of these conditions:

- `resolveGateRun(root, runId)` accepts it;
- `LOG.gate/exit` does not exist;
- the recorder identity in the record is not dead and has not exited
  (`cpuOwnerStatus` / `cpuOwnerExited`, as `gateSnapshot` uses them);
- `custodyClock()` is before `deadlineUptimeMs + CUSTODY_CLEANUP_MS`.

### The event that resumes it

The resume event is one of:

1. `LOG.gate/exit` appears;
2. the recorder is dead with no exit;
3. the deadline plus cleanup has passed.

The controller checks for it on its existing 30-second pass with a few `stat`
calls per held attempt. No agent polls.

On the event, the controller sends one continuation to the same conversation
through `ports.resumeSeveredTurn` (the port that provider recovery uses at
`engine.ts:4535`). The message key is
`stage-check-<pipeline>-<stage>-<attempt>-<runId>`. The text gives:

- the run id;
- its state (`finished exit=N`, or "recorder ended with no exit; result
  unknown");
- the log path relative to `$TMPDIR`;
- the `logTail` (`gateWait.ts:14-24`);
- a request to continue the stage from this result and to report with
  `stage_report`.

On Claude, the ledger may still have a live task, or a harness notification
the agent has not answered yet (`backgroundReportedAt` at or after
`lastAgentEventAt`). In that case the harness re-invokes the agent, and the
controller sends nothing. One completion therefore produces one turn.

### The bounded fallback

- A recorded run is held until its own deadline plus 65 seconds. The whole
  wait is capped at four hours from `openedAt`, the same cap as
  `BACKGROUND_TASK_WAIT_LIMIT_MS`.
- A wait that reaches the cap parks once and names the run. That park is the
  only point where the seat is woken.
- A delivery that is not accepted within three minutes is sent again under the
  same key, up to three times, while the attempt is current. After that the
  attempt parks with the recorded refusal.
- Harness-only tasks keep today's bounds of one silent hour and four hours in
  total.
- If no run is pending, no task is live and the turn ended without a report,
  today's path applies: a verdict request, then a park.

### What the seat sees

While an attempt is held, the seat sees nothing new. The lane stays `running`,
so the projector emits no `stage_blocked`, no worker ask is raised, and
section 7 shows that no stall reason fires. The card's state detail uses the
`waiting: ` prefix that the board already shows, for example:

```
waiting: recorded check 3f9a1c2e queued (position 2); resumes this stage when it exits; parks at 16:22 UTC
```

At the cap the lane parks once, and the normal wakes follow. When the resumed
attempt reports, the usual `stage_completed` follows.

### Slices

The slices touch the pipeline engine and its tests. None of them touches the
runtime host, deploys or the Bun pin.

#### S1. Hold an attempt on a pending recorded run

**Changes:**

- Extend `holdForBackgroundTasks` (`engine.ts:8717`) to read pending runs as
  defined above. The controller order stays the same: the hold still runs
  before the fenced verdict parse and the verdict request.
- Add a `recorded` task kind to `BackgroundWait`
  (`backgroundTasks.ts:300-306`, attempt field at `pipelines/types.ts:709`).
  For recorded runs, `until` is the run's deadline plus cleanup, capped at
  four hours.
- The run's liveness check replaces the one-hour silence bound for recorded
  runs. That bound also covered a dead host (`backgroundTasks.ts:283-287`).
  For recorded runs, a dead host is caught by the host-death step, which runs
  before the hold, and a dead recorder by the pending-run test.
- `backgroundWorkRefusal` (`engine.ts:20592`) refuses `pass` and `fail` while
  a run is pending, on every engine. It accepts `needs_decision`. The refusal
  tells the stage that SIGTERM to the recorder cancels the run and still
  writes an exit (`gate-wait.ts:145-160`).
- The state detail reads the run's state from `gateSnapshot`.
- Record one wait row per held run on the attempt:
  `{ runId, openedAt, settledAt, outcome }`, with outcome `resumed`,
  `reported`, `parked`, `interrupted` or `superseded`. S2, S3 and the
  measurement below read these rows.

Every consumer of `backgroundWait` keeps its meaning:

- `engine.ts:8717` (the hold) and `:9690` (delete);
- `engine.ts:20343` (`reportablePark`) and `:20705` (delete on report);
- `runtimeSwitch.ts:166` (delete on switch). The switch must first close the
  wait row as `superseded`.
- `boardMaintenance/triage.ts:130`, which keeps treating the lane as in
  flight.

Review flows keep their own copy (`reviewHistory/types.ts:218`) and are out of
scope.

**Acceptance.** These are behavioural tests over a fixture scratch root and
the real recorder running a short command:

1. A Claude attempt starts a detached recorder, then ends its turn with a
   fenced `pass` verdict. The attempt stays `running`, the lane stays on the
   stage, no lifecycle event is emitted and no verdict request is sent.
2. The same holds on Codex.
3. A run stays queued for 75 minutes with a silent transcript, which is longer
   than the one-hour silence bound. It is still held.
4. A run finishes in about two seconds, before the turn ends. Nothing is held,
   and the normal settle path runs.
5. A run passes its deadline plus cleanup with no exit. The lane parks once,
   with one `stage_blocked` that names the run id.
6. `stage_report` with `pass` while a run is pending returns 409 and records
   nothing. `needs_decision` is accepted.
7. A forged record holds nothing. The cases are a wrong root identity, a
   wrong completion digest and a log outside the root.
8. A runtime switch, retry-stage or a lane close during a hold closes the wait
   row as `superseded`.

#### S2. Continue the attempt on completion

Depends on S1.

**Changes:**

- On the resume event, send the keyed continuation described above through
  `resumeSeveredTurn`. Use `policy: "queue"`. Use a `continuationAllowed` that
  re-checks that the attempt is current and that the exit is unchanged. Use an
  `onRefused` that records the reason.
- Skip the send when the Claude ledger still owes a harness turn.
- Close the wait row as `resumed` when the delivery is accepted, or as
  `interrupted` when the recorder died without an exit.
- Pane attempts (`attempt.paneId`) have no resume port
  (`engine.ts:6422`). They keep the hold and fall back to the park at the
  bound.

**Acceptance:**

1. The exit lands while the attempt is held. Exactly one continuation is sent
   within one controller pass, and it carries the exit code and the tail. The
   agent's next `stage_report` settles the attempt. The seat receives no wake
   in between.
2. The Claude recorder also runs as a harness background task. The controller
   sends no continuation, and the harness notification drives the turn. The
   agent gets one turn.
3. The recorder is killed with SIGKILL and writes no exit. One continuation is
   sent, saying the result is unknown.
4. The delivery is refused. It is sent again under the same key. After three
   refusals the lane parks once, and the park text keeps the refusal.
5. Two runs are pending and one finishes. One continuation is sent for the
   finished run. If the agent then ends its turn, the hold continues on the
   other run.
6. The Viewer restarts between the exit and the next pass. The continuation is
   still sent exactly once.

#### S3. A wait survives a Viewer restart

Depends on S2.

**Changes:**

- Under a restart cut, read the pending runs before the restore continuation
  is chosen.
- If a run is still pending, defer the restore continuation. The S2
  continuation later says that a restart happened.
- If the recorder died in the restart, send one `interrupted` continuation
  that also carries the restart notice.
- When an attempt had a wait open at the cut and the restore delivery is not
  accepted before its deadline, send it again under the same key. Keep doing
  so while the conversation generation is current, using the same check as
  `reportablePark` (`engine.ts:20364-20369`), until the wait's bound.
- Park only at the bound, when the host is gone for good, or on operator
  control.
- Record the refusal reason. Next to each delivery attempt, record the time of
  the controller's first completed scan after startup (the "scan completed"
  diagnostic, `controller.ts:351`). The next restart incident can then be split
  at the point where startup finished.

**Acceptance:**

1. A restart happens while a run continues. No restore continuation is sent.
   The run's exit later produces one continuation that also notes the restart.
2. A restart kills the recorder. One continuation is sent, with the result
   unknown and the restart noted. The lane does not park.
3. Restore delivery is refused for five minutes and then accepted. The lane
   does not park, and the seat is not woken.
4. The host is gone for good. The lane parks through the host-death path, as
   it does today.
5. Restarts without an open wait behave as they do today.

#### S4. Stage guidance

Depends on S2 being deployed.

**Changes.** Update `testGuidance.ts:15` and the role prompts that point to
it:

- Start a long check with `--record` under `$TMPDIR`.
- On Codex, wait with `wait_for_check` and pass the run id.
- On Claude, end the turn, or keep the recorder as a harness background task.
- The stage resumes when the check exits.
- Do not checkpoint `needs_decision` to wait for a check, and do not poll.
- Keep the manifest and `recorded_check` handoff for the rare stage that must
  hand custody across a checkpoint.

**Acceptance.** Measured after deploy with the rows below. The stage's own
`needs_decision` verdicts that name a check wait fall. No test checks for
phrases in the guidance.

#### S5. Window admission (needs an operator decision)

S1–S4 cover tests that may start at once. They do not cover case E, where a
stage may not start its check until Legatus opens a window. On the evidence,
that case is 73 of the 77 parks. The window protocol is an operator rule, and
reading the 10 December decision literally would remove its decision request.
The design therefore stays on the existing protocol until the operator
chooses. The question is at the end of this document.

### Measurement

The wait rows from S1 are the record. Each row has `runId`, `openedAt`,
`settledAt` and `outcome`. The before-and-after comparison uses:

- `stage_blocked` lifecycle events per lane per day, for the Delegatus
  project;
- the stage's own `needs_decision` verdicts whose summary names a window or a
  check, using the same text match as section 9. The baseline is 77 of 184
  attempts, 73 of them naming a window, from 2026-12-09T00:00Z to the read;
- wait rows by outcome, and the time from exit to accepted continuation.

These cases produce no final row, or a late one:

- A run finishes while the Viewer is down. The row closes at the first pass
  after startup, so `settledAt` includes the downtime.
- A lane is deleted, as opposed to closed, while it is held. No close path
  runs, so the row is lost with the lane.
- An attempt record written by a version before S1 has no rows.

### Risks

- **A forged run record** can hold an attempt for up to four hours. Today's
  harness background tasks have the same bound. The record must also pass
  `resolveGateRun` against the attempt's own root.
- **An abandoned run** holds the attempt until its deadline. The refusal text
  tells the stage how to cancel it, and the cancelled recorder writes an exit.
- **A Claude recorder dies with its engine on restart.** The design makes no
  claim that it survives. S3 turns the death into one continuation.
- **A Codex host must not be retired during a hold.** `completedAt` stays
  unset during a hold, so the terminal-host reaper leaves the agent alone
  (`engine.ts:8714-8715`).
- **The attempt scratch must stay while the attempt is unsettled.** A running
  lane's root is `live` in the retention ledger
  (`attemptTempRetention.ts:1487`).
- **A harness notification and a controller continuation could both
  arrive.** The ledger check and the delivery key prevent it. S2 acceptance
  case 2 covers it.
- **A runtime switch deletes `backgroundWait`** (`runtimeSwitch.ts:166`). The
  next pass derives the hold again from disk.
- **Cost of the check.** It reads at most 32 records and a few `stat` calls per
  held attempt every 30 seconds.

## Deferred — not currently justified

- **A seat-tick stall exemption for held lanes.** Section 7 shows that a
  running lane with an ended turn never reaches `stalledLanes`.
- **Localising the `waiting:` detail.** It is English today for every
  background hold. Changing it is a separate board change.
- **Recorder survival across a Claude engine restart.** S3 turns the loss into
  one continuation. Survival needs process custody outside the engine.
- **Routing recorded-check handoff completions to the stage.** The handoff
  path has not been used since 2 November.
- **A tick driven by `fs.watch`.** The 30-second pass already meets the
  five-minute limit.
- **A new `stage_wait` MCP tool.** The run record already declares the wait.
- **CI and forge waits.** No evidence was found of stages parking on them.
- **Changing `stage_completed` wakes for stages in the middle of a lane.**
  They are not waits.
- **Changes to the priority or ultrafast tiers.** The requirement excludes
  them.
- **Timed window waiters.** These depend on the S5 decision.

## Validation against the requirement

| Requirement | How the design meets it | Slice |
|---|---|---|
| The lane does not move to the next stage while a check runs | The hold runs before the fenced verdict parse, and `stage_report` refuses `pass` and `fail` while a run is pending | S1 |
| The seat and Legatus are not woken | The lane stays `running`. No park means no `stage_blocked`, no worker ask and no stall | S1, S3 |
| The same attempt continues on the completion event | A keyed continuation to the same conversation on the exit or the recorder's death | S2 |
| It survives a restart | The wait is derived from disk again. A killed recorder becomes one continuation. Delivery retries in place of parking | S3 |
| No polling longer than about five minutes | Codex waits natively and Claude ends its turn. The controller's check costs a few `stat` calls every 30 seconds | S2, S4 |
| Tiers untouched | No slice reads or writes the service tier | all |
| Window waits (case E) | Not met until the operator answers the question | S5 |

### Walkthrough: lane `e56b3fb6`

**With S1–S4 and today's window protocol.** The stage is not allowed to start
its check before 13:45, so it starts a timed waiter, as it did. No recorded
run exists, so S1 does not engage. The harness hold still parks at 13:26:38.
S3 would have changed the restart part:

- An open wait existed at the 13:06:41 cut.
- The restore delivery would have been sent again past 13:11:32.
- The same conversation accepted the seat's message at 13:14:16, so the
  generation was current and a repeat delivery would most likely have been
  accepted then. The lane would not have parked, and the seat would not have
  stepped in.
- The waiter would still have parked the attempt at 13:26:38.

The requirement is not met for this lane until S5 is decided.

**With S1–S4 and option 3 below.**

- 12:22. The stage records its visual check with a manifest, and the run
  waits in admission for a Legatus grant. The stage ends its turn. S1 holds
  until the run's deadline plus cleanup, capped at 16:22.
- 13:06. The restart kills the Claude recorder. S3 sends one `interrupted`
  continuation and repeats the delivery until it is accepted. The agent
  records the run again, and S1 holds again.
- 13:45. Legatus grants the window and the run executes.
- On exit, S2 sends one continuation with the exit code and the tail. The
  agent reports, and the lane moves on.

Between 12:22 and the report, the seat receives no wake from this lane.

## Operator question: how a long check gets its window

Since 8 December, checks of 15 minutes or less queue in `gate-slot` without a
window. A longer check is expected to wait for a window from Legatus, and
today a stage waits by parking. That is case E, 73 of the 77 parks counted
above.

1. **Keep the window protocol as it is.** Build only S1–S4. Stages still park
   to ask for a window, so most of the seat wakes stay.
2. **Long checks queue at once behind one machine-wide hold that Legatus
   controls.** `gate-slot` admission obeys the hold. No check asks for its own
   go. This is the smallest change, but it removes the per-check go from the
   8 December rule.
3. **Long checks queue at once, and each waits in admission for a grant from
   Legatus.** Legatus reads the queue on its own tick and grants admission to
   a queued run. The grant is an admission event, so it wakes no seat, and the
   stage keeps its context through S1 and S2. A run declares that it is long
   through its manifest's `executionMs`. Without a manifest the execution
   allowance already defaults to 15 minutes (`gate-wait.ts:94-96`), so the
   15-minute line maps onto it. A queue wait that outlives the recorder's
   deadline ends in an unknown result. The stage records the run again, so the
   loop is bounded at four hours per round.

Recommendation: option 3. It keeps the rule from 8 December that a longer
check needs a go from Legatus. Only the way the go arrives changes: as an
admission, with no park and no seat wake. S1–S4 do not depend on the answer
and can be built now.
