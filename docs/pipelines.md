# Pipelines

A pipeline runs one to eight stages in one dedicated git worktree; compose them as `run` stages. `next` is a stage's pass edge and `onFail` its fail edge; the pass graph is acyclic and cycles live only on fail edges. `review-loop` is a retired kind: a create or `add-stage` request that names one is refused with `STAGE_KIND_RETIRED`, and a stored one converts to run stages only through the explicit actions in [Legacy review-loop stages](#legacy-review-loop-stages). For the operator's view of a pipeline, read [Pipelines in depth](guide/pipelines.md) in the guide; this page is the stage contract, the HTTP API and recovery.

## Create and inspect

`GET /api/pipelines` returns `{ "pipelines": [...] }`. It filters by `project`, `state`, `includeClosed` and `limit`; unknown parameters are refused.

`GET /api/pipelines/<id>` returns `{ "ok": true, "pipeline": {...} }` with the full record for one pipeline, plus its `revision`, `stageDigests` and `graphDigest`.

A project folder can start without Git. Creation initializes a local repository on
`main` and makes one baseline commit authored by Delegatus before provisioning.
The board's directory check is read-only; creating the draft performs initialization.
The creation answer includes `repositoryInitialization`: the commit, committed
files, excluded paths and baseline ignore patterns. The project's bridge log
keeps the same inventory in a complete status report.

A `.git` directory left by a `git init` that never finished counts as no Git at
all: agents launch in that folder, and pipeline creation finishes the repository
with the same baseline commit. The old directory is kept as
`.git/delegatus-unfinished-git`. This applies only when `.git` holds no commit,
object, ref, index or `HEAD`. Any other `.git` that Git cannot open may hold
history. Launches and pipelines are then refused, the folder stays untouched, and
the refusal prints one `mv` command that sets the old `.git` aside beside the
folder. Run it and try again.

Delegatus appends exclusions to existing `.gitignore` files and preserves their
original rules. It omits environment files, credentials, keys, dependencies,
build outputs, links, nested repositories and files whose contents match the
secret detector. The default limits are 2 MiB per file, 32 MiB of inspected
file data and 2,000 directory entries. Configure them with
`LLV_PIPELINE_INIT_MAX_FILE_BYTES`, `LLV_PIPELINE_INIT_MAX_BYTES` and
`LLV_PIPELINE_INIT_MAX_FILES`, respectively. An individual file above its limit
is excluded. Exceeding the total size, entry limit or report path-list bound
refuses initialization before installing Git metadata or editing ignore files.
Generated ignore files also count toward the final commit's size and file limits.
The complete inventory must fit the bridge's 8 KiB report bound; path names
have an additional 4,000-byte aggregate bound.

The home directory itself, its ancestors, system paths and Delegatus state
roots are refused with a reason. A subfolder inside an existing repository is
refused with guidance to select its repository root. Initialization records the
directory-to-local-repository succession so the seat, tasks and conversations keep their project. The
repository remains local until a remote is explicitly added. Local lanes
complete on their lane branch through the existing no-origin behavior.

`POST /api/pipelines` accepts:

```json
{
  "task": "Implement and verify pipeline support",
  "spec": "AC1: every run stage ends with a structured verdict\nAC2: a review failure routes to a fix stage",
  "repoDir": "/absolute/path/to/repository",
  "src": "/absolute/path/to/the/launching/conversation.jsonl",
  "stages": [
    {
      "id": "plan",
      "kind": "run",
      "role": { "roleId": "architect" },
      "access": "read-only",
      "outputs": ["docs/design/pipeline-support.md"],
      "prompt": "Plan {{task}}. Use the pinned specification.",
      "next": "build"
    },
    {
      "id": "build",
      "kind": "run",
      "role": { "roleId": "builder" },
      "access": "read-write",
      "prompt": "Implement {{task}} using this prior output:\n{{prev.output}}",
      "next": "review"
    },
    {
      "id": "review",
      "kind": "run",
      "role": { "roleId": "reviewer" },
      "access": "read-only",
      "sandbox": "restricted",
      "prompt": "Review the full pinned task and acceptance criteria.",
      "next": null,
      "onFail": { "to": "fix", "maxRounds": 2 }
    },
    {
      "id": "fix",
      "kind": "run",
      "role": { "roleId": "builder", "params": { "mode": "apply-fixes" } },
      "access": "read-write",
      "prompt": "Fix the findings handed to this stage.",
      "next": "review"
    }
  ]
}
```

Stage ids use letters, numbers, `_`, and `-`. They must be unique. `next` names the stage a passing stage hands to, or `null` to end the pipeline; the array order is presentation. `onFail` names where a `fail` verdict goes, how many reviewed rounds it may run (`maxRounds`) and what happens once they are spent (`onExhausted`: `advance`, `stop-after-fix` or `park`, see [review-loop.md](review-loop.md)). Beside `task`, `spec`, `repoDir`, `src` and `stages`, a request may carry `taskIds`, `finishesTask`, `autoStart`, `baseBranch`, `baseRef`, `publication` and `delivery`.

`access` controls repository mutation policy at settlement. It does not remove read tools, network access, SSH, GitHub CLI access, or worktree visibility. `sandbox` independently controls the engine's tool/network boundary. Every stage gets full host access by default; set `"sandbox": "restricted"` to keep the same repository policy inside the restrictive engine sandbox.

A read-only `run` stage may declare repository-relative `outputs`, such as a report or design document. The agent may write those files and scratch space. The controller verifies that the stage created no commit and touched no undeclared worktree path, then records the declared outputs itself. Unsafe paths, traversal, globs, duplicates, and `.git` are rejected at creation.

### Role references

`role` is optional. When present, `role.roleId` is a durable reference to one of ten pipeline roles: orchestrator, reviewer, verifier, builder, architect, cleaner, prod-auditor, deployer (release mode only), merger, visual-critic. `engine`, `model`, `effort`, and `access` live on the stage as explicit overrides.

Resolution follows this order for each runtime field: explicit stage value, referenced role preset, Builder preset from the shared role registry. The Builder row of the role registry (shown under **Agent mapping** in Settings, and read with `role_presets`) decides it. Pipeline creation fails closed when the registry cannot provide Builder, preventing a second embedded default from drifting away from the registry. A raw-prompt stage receives the task/spec context and structured verdict contract without a role scaffold. A referenced role receives its registry scaffold. Creation stores the effective role on each stage. The stage's own `engine`, `model` and `effort` hold only what its creator, or an accepted `override-stage`, named; a value that is absent there came from the role table. A stage that starts reads the table again for everything nobody named, so a change to the table reaches every stage that starts after it, a later review round included. The attempt then keeps a snapshot, which running work and its recoveries stay on. One rule decides which attempts read the table: an attempt that starts the stage's work reads it (the first launch, a later round, `retry-stage`, a retry of a launch that was cut before anything ran), and an attempt that continues work already begun keeps that work's runtime (a restart or provider recovery, the rerun of a read-only stage whose host was lost, a retry of a suspended or already delivered launch, a publication repair, the answer given through `resolve-decision`). `start` judges whether each engine is connected on the runtime the table gives now.

A role row may belong to one project. Launches in that project read it over the machine's row, until its end date when it has one. Choose **This project** under **Agent mapping**, or send `role_presets` with `overrides` and `project`; `null` clears the row. A `role_presets` write answers `plannedStages`: the stages that have not started and still name another runtime, for `override-stage` to change. Project rows live in `role-project-rows.json` in the state directory, which earlier releases leave alone.

### UI lane order

A lane whose diff touches UI runs, in order: a read-only brief stage that names the files, the states and the widths to check; a frontend **builder**; the review loop (a reviewer stage whose `onFail` edge leads to a fix stage); and a **visual-critic** stage last. The visual critic judges the rendered result — weight, wording, hierarchy — and its `fail` verdict returns the lane to the builder for another pass inside the edge's `maxRounds`. The mandate that composes this order is in `src/lib/orchestrator/prompt.ts`.

Blocking layout breakage is not the visual critic's private business. Every review scaffold carries the standing rule that rendered surfaces are part of correctness (`REVIEW_FRAME_RULES` in `src/lib/roles/defaults.ts`): a UI diff is reviewed against the rendered result as well as the code, evidence that skips a surface the requirement names is a finding on its own, and overflow, clipped or zero-width controls, overlap and unreadable states are severity-ranked findings carrying the viewport and the measured numbers, rendered from an export of the reviewed HEAD — never the live worktree, never the operator's Delegatus.

## Structured stage verdicts

A run stage reports its verdict through the `stage_report` tool (next section). When that call is unavailable or returned an error, the stage falls back to ending its finished turn with a fenced JSON block matching this contract; the controller reads the last well-formed block:

```json
{
  "status": "pass",
  "findings": [],
  "confidence": 0.9
}
```

A `fail` or `needs_decision` block lists its findings in the same array, for example `"status": "fail", "findings": ["P1 — the retry path drops the second write"]`. Valid statuses are `pass`, `fail`, and `needs_decision`. Findings are optional, with at most 50 bounded strings. Confidence is optional and ranges from zero through one. A stage may include its own completion-evidence keys beside those controller fields; they remain in the canonical transcript while the controller persists only the bounded core verdict. The guard rejects invalid core fields, malformed JSON, conflicting statuses, a `pass` that carries findings, and a prose verdict marker that disagrees with the block. The block may also carry `blocked`, `blockedReason` and `rankedFindings`. Human-readable prose before the block becomes the stage output available through `{{prev.output}}`. A stage prompt (or role scaffold) that places the placeholder decides where the relay lands; one that never names it still receives the previous output, appended after the instruction as a labelled `Previous stage output` section, so a stage cannot lose its handoff to prompt authoring.

### The stage's own completion call

A run stage's attempt reports its completion through the Delegatus MCP tool `stage_report`: `{ verdict, findings: [{ severity, text }], summary, stageId?, blocked?, blockedReason? }` (a fix stage that cannot proceed returns `fail` with `blocked: true` and a non-empty `blockedReason`), where `severity` is `P0` through `P3`. The server resolves the calling conversation to the live attempt it is running, so a conversation that holds no live attempt, or that names a stage it does not hold, is refused and nothing is written; `stageId` is needed only to disambiguate a conversation holding more than one live stage. An attempt whose verdict has already been recorded — including one still committing that verdict — is settled for this purpose, since the graph has routed on it.

Provenance is collected by the server and never taken from the caller, and it is observed after the call, not during it. The call durably records the report with provenance in the `pending` state (head, uncommitted paths and pull request are `null`, each declared output has `present: null`) and answers at once, without waiting for git or the forge. A later controller tick reads the worktree HEAD, the uncommitted paths, the pull request the forge reports for the pipeline branch and whether each declared output is present (five seconds per git read, ten for the forge), and attaches the result to that report as `complete`. A read the server cannot make leaves the state `unknown` and the field `null` rather than refusing the report. The observation is fenced to the report it was admitted for: when the lane changed after admission, the attempt moved on, or a newer call replaced the report, the pending observation is recorded as `unknown` and never attached to a newer report. `get_pipeline` shows the `pending`, `complete` or `unknown` state on the attempt's report, and each entry in `stageReports` carries the same state.

The call records an intent. Its successful acknowledgement carries the pipeline and stage identity, attempt, replacement flag, report sequence and time, verdict status, finding count with severity counts, bounded provenance metadata, and call count. It does not echo the submitted finding text or summary. `get_pipeline` with the pipeline id and `stageId` reads the authoritative stored findings and summary in one follow-up call. Error, unknown-outcome, and refusal replies keep their recovery fields. The attempt settles when its turn completes, on the same lifecycle-aware path a fenced verdict settles on, so an attempt that reports and then keeps working does not settle early. A second call before settlement replaces the first; a call after it is refused. Both inputs run through one normaliser, so a call and a fenced block produce the same record, and the call wins when a turn carries both. Findings are recorded most severe first, rendered as `P1 — text`, so the relay, the park detail and the card all lead with the worst one; findings that carry no rank keep the order they arrived in, which is what every fenced verdict written before ranking existed carries. A rank is read from a leading `P1 — text`, `P1 - text` or `P1: text` and from nothing else, so a finding that merely opens on a severity (`P1-based scoring is wrong`) keeps the words it was written with. The 2000-character bound is on the rendered finding, so a text within five characters of it keeps its rank and loses that tail. Each accepted call is appended to the pipeline's `stageReports` with the calling conversation, the stage, the attempt and the time.

### Legacy review-loop stages

Review flows are retired ([design/retire-flows.md](design/retire-flows.md)). Compose new reviews as run stages ([review-loop.md](review-loop.md)).

`POST /api/pipelines` (and `create_pipeline`) with a `review-loop` stage answers 410 `STAGE_KIND_RETIRED` before anything is normalised, and `pipeline_action add-stage` refuses the same definition; nothing is converted implicitly. A stored pipeline that still carries a `review-loop` stage never runs it: a tick on that stage parks the pipeline with `STAGE_KIND_RETIRED`, and every action except `preview-legacy-review`, `convert-legacy-review`, `revert-legacy-review`, `remove-stage`, `attach-link` and `detach-link` is refused. To continue such a lane, call `preview-legacy-review` to see the reviewer and apply-fixes stages it would become (or the refusal codes, such as `no-implementer`, `unlimited-limit` or `stage-count`, that block it), then `convert-legacy-review` to replace the stage with that pair; `revert-legacy-review` restores the stored definition.

## Worktree, lineage, and recovery

Creation provisions a sibling worktree on `pipeline/<task-slug>-<id>`. Passed read-write stages commit pending work. For passed read-only stages, the controller commits only verified declared outputs. Both advance the saved `lastPassedCommit`. Retry runs `git reset --hard <lastPassedCommit>` plus `git clean -fd` inside the pipeline-owned worktree, and appends a fresh attempt.

The stage transcript artifact is the completion authority. When a durable read of the attempt's transcript shows a native terminal turn whose final assistant message contains a valid fenced verdict without a conflicting verdict fence, the attempt settles once from the last valid fence: the controller records the verdict, commits any pending work, advances `lastPassedCommit` to the actual stage HEAD, and schedules the next stage — even when the runtime session ledger is still reporting the turn as running, the scanner projection has transiently lost the transcript, or the host is already gone. A transcript whose turn is still open is mid-work: its messages are never verdict candidates, so a recovered idle host cannot terminalize the attempt.

A terminal parser miss starts up to three durable evaluations. Identical evidence is rechecked no more often than every 30 seconds, while a newer completed assistant message is evaluated immediately. The attempt receipt records the check count, selected assistant-message timestamp, and a content-free rejection reason. A newer valid completed turn in the same conversation settles immediately, including after restart, resume, generation rollover, transcript compaction, or exhaustion of the evaluation budget. Three failed checks settle into a durable `needs_decision` state naming the missing evidence. Retry and skip are refused for that recovery state because both actions clean the worktree; the operator can continue the same conversation or close the pipeline with its lineage and worktree intact. A pass that leaves the next stage pending wakes the controller itself instead of waiting for an unrelated tick.

A stage spawn that fails after it reserved a launch consults the launch receipt before anything else. When the runtime host was unreachable or the account mutation lock was busy and the receipt has settled `failed` (the spawn layer's own retry-safe verdict), the engine claims that receipt for retry, retires the launch onto the attempt's `retiredLaunches`, and re-activates the same attempt on a bounded wall-clock wait with backoff: 30 seconds for a busy account, 10 minutes for an unreachable runtime host. While it waits the pipeline reads `stage spawn deferred: … ; retry at <time>`; exhaustion parks with the rounds, the seconds spent and the last failure. One wait keeps the largest budget any of its rounds asked for, so a busy-lock sighting a minute into a runtime-host outage does not end the host's ten minutes early, and every spawn call of the attempt, immediate handshake retries and retired launches included, consumes its own launch identity, counted before the call is made so that a call a restart interrupts keeps its identity away from the retry that follows. An attempt the engine before this count left waiting or mid-spawn resumes past every identity that engine could have spent: its booked rounds plus one activation's three calls. A receipt in any other state is a launch whose fate the engine cannot vouch for: nothing is re-dispatched, the attempt parks, and a receipt that completes after all is adopted by the next tick. A failed receipt that had staged a session identity for a read-write stage is not re-dispatched either, because the engine host may have edited the worktree before it was killed: the attempt parks naming `retry-stage`, whose reset runs first. A spawn a restart interrupted takes the same rule, with the budget starting at the recovering process's first sighting; a wait persisted from before the restart keeps its own start and its exhaustion still counts every round.

A first message fenced by the delivery journal as never executed gets up to
three automatic replacement launches in the same stage attempt, after 1, 5 and
15 seconds. Delegatus verifies the original message's operation, conversation,
key and terminal non-execution reason before claiming its launch and after
stopping its recorded host. A retry leaf, uncertain result, missing journal or
changed generation authorizes no resend. The attempt's `fencedMessageRetries`
counter survives controller restarts and successful spawn handshakes;
`retiredLaunches` records each replacement and `controllerWait.retryAfter`
records its next wake. A dispatch interrupted by a controller restart retains
the existing activation key and adopts its receipt. Exhaustion parks with the
retry count and delivery reason. Manual `retry-stage` of that exhausted launch starts a new attempt.
This recovery preserves the worktree and uses the ordinary stage admission
queue. It adds no timeout to an active stage turn.

A staged launch with no native turn gets a ten-minute recovery window, with at
most 16 checks and persisted backoff. If controller downtime consumes the window
before any check runs, the first real check opens a fresh window. At exhaustion,
Delegatus stops the silent host through its recorded
process identity, settles the original launch and its held first delivery, and
reserves one fresh attempt in the same worktree. Metadata alone is not a native
turn. A working native turn is adopted; changed or unreadable ownership retains
the original attempt. The replacement limit is recorded in attempt history and
survives controller restarts. If that replacement also stays silent, Delegatus
stops it and parks with a reason naming `retry-stage`. That action also accepts
an exhausted `spawning` attempt or an older spawn-recovery park with a
`path-pending` receipt; it preserves the worktree when replacing the silent
launch. A run stage that worked and was then parked can also hold a
`path-pending` receipt, when its transcript bound the attempt before the
receipt closed; `retry-stage` stops that attempt's host, refuses while the stop
is unconfirmed, and then starts the next attempt. Other retries keep the reset
behavior described above.

Run stages use Delegatus spawn receipts and conversation lineage. Stage zero descends from `src` when supplied. Later stages descend from the latest completed stage session. Each attempt persists its launch id, Delegatus conversation id, transcript path, native session id, pane id, output, verdict, and timestamps. Pausing holds coordinator transitions while preserving the active session for inspection and resume.

A task spawn reserves its linked draft pipeline after task admission and before pane actuation. The draft keeps a `task-spawn` creation intent keyed by task id and launch id, plus the reserved Delegatus conversation id. Transcript settlement fills the creator path through the same idempotent ensure operation. Controller recovery can fill the path from the conversation registry when the route process stops after launch settlement. Replays reuse the receipt and the task's linked draft, preserving one pane and one active pipeline.

Pipeline stages cannot create another pipeline. Every stage's prompt forbids it, and `create_pipeline` refuses reviewer, verifier, maintainer, merger, issue-reporter and visual-critic callers.

## Control

`PATCH /api/pipelines/<id>` accepts one of 30 actions. The route admits exactly the set declared in `src/lib/pipelines/types.ts`.

| Group | Actions |
| --- | --- |
| Draft and graph | `publish`, `takeover`, `start`, `update-draft`, `add-stage`, `remove-stage`, `reorder-stage`, `set-edge`, `set-src`, `delete` |
| Run control | `pause`, `resume`, `retry-stage`, `skip-stage`, `override-stage`, `close` |
| Decisions and review | `resolve-decision`, `continue-review` (always refused: a review budget is fixed at creation), `accept-head` |
| Legacy review | `preview-legacy-review`, `convert-legacy-review`, `revert-legacy-review` |
| Tasks and links | `link-task`, `unlink-task`, `attach-link`, `detach-link` |
| Board | `set-position`, `dismiss`, `undismiss` |
| Merge | `retry-merge` |

`set-position` persists `{ x, y }` as a board pin on the pipeline record. It is accepted for compatibility; no current interface sends it. The actions below need more than their name:

- `pause` — hold coordinator transitions.
- `resume` — return to the saved pipeline phase.
- `override-stage` — change a stage definition from its next attempt. For a running structured run stage, `applyNow: true` moves its runtime immediately while preserving its current attempt, worktree, branch and receipts. Only engine, model, effort, service tier and account may change now. While the stage's work is unfinished, an engine, model or effort that neither the request nor the stage names comes from that work, never from the present role table; the table applies to the next fresh start. The operator, creator or authorized project seat can request it; a stale stage digest, an already reported stage, or a conflicting open switch is refused before cutting the turn. For a same-engine account change, target migration directories are checked before admission. An unsafe directory answers 409 `RUNTIME_SWITCH_UNAVAILABLE` with repair guidance and leaves the stage definition and running attempt unchanged. Repair the directory or choose another account, then repeat the request. The provider checks again before copying history; a later filesystem change can still require rollback. `expectedAttempt` and `expectedConversationId` name the attempt and conversation the choice was made on; when a retry has started another agent since, the request answers 409 `STAGE_CHANGED` and changes nothing.
- `retry-stage` — retry the current stage. A pending run attempt with no start or launch wakes the same attempt and preserves its worktree. Its own and earlier activations retain custody until receipt reconciliation allows a launch; a paused pipeline stays paused. A passed stage waiting for publication retries verification and publication of its accepted work without launching another attempt.
- `resolve-decision` — answer a settled stage question, answer a stage that parked before it gave a verdict, or request a fresh run attempt after custody verification or publication of a passed stage parks. A stage parked without a verdict (a lost host, a restart continuation nobody took, a background wait that ran out) gets the answer in its own conversation and keeps its attempt. If that conversation cannot be resumed and its host is proven gone, one new attempt starts with the answer and the previous agent's last message. Supply `answer`, `expectedStageId`, `expectedAttempt`, `expectedRevision` and a stable `clientRequestId`. A repair continuation keeps the current checkout and carries the refusal output into its prompt. Pending publication, queued repair delivery, a busy producer or unresolved survivors prevent the new attempt.
- `skip-stage` — record an operator skip and follow `next`.
- `close` — close the pipeline while retaining history, the worktree, and any live stage panes for inspection. A close first asks the runtime host to end each resident stage host; when the calling process has no structured control channel at all (an MCP host process), it ends the host by the identity the registry recorded (pid, start identity, boot epoch). That path acts only on an attempt affirmatively bound to the row: the attempt names the conversation the row is the current generation of, and its launch has a receipt naming that same conversation; no launch, no receipt, or a receipt naming another conversation is unresolved ownership and nothing is signalled. The same authority (the row still naming that exact process for that conversation, no orchestrator seat) is asked again after every await inside the termination and one step before each signal. The report says which Delegatus generation started the host and whether it still exists. A signal that was sent and did not end the whole authorized tree — a survivor, a refused signal — leaves the close refused with the pids named, and the survivors' identities are kept on the attempt: until each is proven gone, no later close may terminalize the attempt on registry or transcript evidence, however dead the row looks.

A runtime switch is a durable record on the attempt. Same-engine moves interrupt the turn, apply the existing conversation reconfigure, and deliver one keyed continuation; account moves use the engine’s native fork/resume. An engine change first confirms the old host stopped, then starts a linked successor in the same stage slot with the bound brief and a bounded handoff. The tick replays persisted operation keys after restart. The switch records that it asked for the stop before it asks, so a stop that landed while its answer was lost reads as the switch's own and the move continues to its successor. A failed move reuses its held continuation on the original runtime; an unconfirmed cancellation or launch parks with its reason. A newer operator kill and a lane close fence continuation. After commitment, verdict evidence starts at the new turn, and the former conversation cannot report the attempt. Allowed account selection and the attempt’s access/sandbox remain in force: the project’s allowed accounts are asked again when the queued move runs, before the new runtime is created and before it is published, so a target revoked after the request launches nothing and the attempt continues on its previous runtime. The speed is written exactly as chosen, and a repeated identical request after the move settled starts nothing. The operator switches a running stage in the runtime pill of its conversation: a model, reasoning, speed or account row there applies now, and the pill shows the switch under way and, when it does not take, whether the stage stayed on its runtime, continued there after a rollback, waits for a decision, or was stopped. An engine change goes through MCP `pipeline_action override-stage`.

A recorded deploy, self-update or runtime-host restart cut automatically reserves
one fresh attempt for that interrupted turn, preserving the bound brief and
checkout. A later recorded cut of its replacement owes another fresh attempt;
re-reading the same cut creates no duplicate. A saved provider wait yields to
that restart when the restart ended the turn. A provider failure that ended the
turn before the restart retains its scheduled recovery. Codex settings replay
and native abort prose are bookkeeping; authenticated agent notifications keep
recovery automatic. Operator stop, pause, close and delivered operator messages
retain their cancellation fences. Unknown message authorship stays external.

A Claude stage whose turn had already ended when the restart came keeps its
attempt and its conversation:

- **It waited on a background task.** No notification comes once the process
  that started the task is gone. When that is proven, or a newer process holds
  the conversation, the lane stops waiting and resumes the conversation with a
  message that names the task and says how to check it. A task whose process
  cannot be proven gone is waited for as before.
- **A command outlived its host.** A background command is a process of its
  own. While it runs, no report settles, no fresh attempt starts and
  `retry-stage` is refused with the pid to wait for or stop. The wait is bounded
  like any other on background work; a lane parked by it goes on once the
  command ends.
- **The host dies after every continuation.** After three continuations in a
  row for lost background work, with none of that work finished in between, the
  lane parks with that cause. A finished task, a message or a decision renews
  the three.
- **The restart continuation.** It has three windows of three minutes. A window
  the agent never took repeats the same delivery key, so the message arrives at
  most once. When all three pass, the lane parks and says so.
- **A report on record.** A `stage_report` accepted before the restart settles
  the attempt, whatever the transcript looks like. A report refused with
  `STAGE_REPORT_BACKGROUND_TASK_RUNNING` is kept on the attempt. It counts if
  the task and its host are both gone and it was the agent's last word: no tool
  call, message or completion notice followed, the turn ended, and the head and
  the uncommitted files are unchanged. Otherwise the resumed agent is shown it,
  and so is any attempt that replaces this one, also after a pause.
- **A parked stage without a verdict** takes a message, `resolve-decision`,
  `retry-stage` or its own late `stage_report` for as long as its attempt is the
  current one. A message the conversation takes puts the lane back to running.
  A lane parked by provider recovery (a usage limit, a sign-in, a cut turn, or
  a retry somebody's word or a pause cancelled) stays parked after the message
  until a report, a decision or `retry-stage`.
  Once a newer attempt exists, the older conversation can no longer report.

A refused message, decision or report names the action that works from where the
lane stands.

A stage attempt Codex ends with its cybersecurity refusal is relaunched by the
controller once its host is idle: the controller stops that host, keeps the
checkout, and starts a fresh attempt. Refusals are counted per refused turn
across the stage's attempts in the lane, so a refusal of a turn the agent
continued after an earlier refusal counts too. The first refusal relaunches on
Codex. The second moves the stage to the role's Claude equivalent at Opus,
with the account chosen by the project's normal selection, and every later
attempt of the stage in that lane stays there. The move is a recorded
`override-stage` graph edit by the pipeline controller with the cause
`codex-cybersecurity-refusal`; the lane's graph-edit line names the controller
and that cause in the interface language, and the refused attempt's provider
recoveries show the switch. The lane parks for a decision if the move fails
or the Opus attempt cannot run.

During recovery the controller checks the refused attempt's launch, session
and transcript while the refusal remains unanswered. It tracks the same stop
across passes. After a restart, an empty operation journal allows the controller
to submit the same stop key again only for the original refusal, idle writer,
revision and processes. Exit checks resume from a saved cursor while the
registry evidence stays current. The controller checks again before reserving
the successor and retires the old writer in that reservation so the old host
cannot resume in the checkout. If exit remains unconfirmed after ten minutes, the lane parks
with the stage, attempt and reason. Cleanup keeps checking that host. Once
exit is confirmed, `retry-stage` can start a fresh attempt.

After a Delegatus restart, startup adoption consults the pipeline record before re-hosting a structured conversation: a conversation whose stage attempt has already settled (passed, failed, parked or skipped) is not resumed on the strength of its unfinished-turn claim alone, because no controller would accept its verdict or advance it. Work owed to it — a held delivery, a pending operation, an orchestrator recovery — can still make it eligible, subject to the evidence fences below.


A partial close retains the PID, process start identity and boot epoch of every
captured survivor on the attempt. Authority or identity loss after termination
starts preserves this evidence, including exceptions from authority or process
probes. Later partial stops merge survivors across host
generations; only a positive death observation removes an identity. A dead root
or terminal transcript cannot settle a close while any recorded survivor remains
alive or unverifiable. Retained identities provide evidence for refusing a close;
they do not grant permission to signal a detached survivor.
Every attempt's saved survivors are checked even when host deduplication or the
teardown deadline skips its stop call. An unconfirmed receipt and host
acknowledgement cannot clear that evidence.

Startup defers pipeline conversations when their pipeline records cannot be read
or an earlier termination has unresolved survivors. Pending work does not bypass
this fence. Deferred rows retain their recovery evidence and are excluded from
launch and skipped-host demotion. The startup pass still completes: the boot
reads ready, every unrelated host is published, and pending-spawn recovery runs
in the same pass unless a pending launch receipt is reserved for a fenced
pipeline conversation, in which case the whole recovery waits with the rows.
What startup repeats is the evidence read alone (the pipeline record and the
survivor process probes), on a backoff from one second to thirty; the adoption
pass runs again only when that evidence has moved, and a replacement becomes
eligible only after the evidence permits it under the existing adoption rules.
Startup reads this evidence after transcript refresh and holds the existing
pipeline mutation lease through adoption, demotion and publication. A concurrent
close either publishes its survivors before that read, or waits and checks the
host that startup publishes.

Retry, skip and subsequent pipeline ticks also check survivors on every retained
attempt, including older generations, before resetting a worktree, advancing or
creating another stage writer. Alive or unavailable identities refuse these
actions with no reset or launch.

When a park happened before the stage produced a verdict, `retry-stage` and `skip-stage` refuse with 409 while the attempt's pane still hosts a live agent — resetting the worktree under a mid-turn agent would let its strays land in the next stage commit. Wait for the agent to exit or kill the pane, then retry.

A writable producer may commit a repair after its pass was accepted. Publication
can advance to that head when the worktree is clean, the accepted head remains
an ancestor, and the attempt's creation receipts prove the new head and its
suffix. The next review receives that exact revision. A foreign head, a head
made only on main, a rewrite of accepted history or a changed observation parks
with the accepted commit preserved.

If a publication repair's writable producer has no host, confirmed by the
runtime, the controller can finish custody without a final producer answer. It
verifies any committed suffix, commits staged repair through the ordinary stage
committer, and restores tracked unstaged changes from the index, recording that
discard on the attempt. It rechecks the proved branch and head before restoring
files. Before committing, it records the branch, parent and staged tree. A
restart can retry unchanged staged work after a temporary refusal; recovering a
completed commit requires its exact parent, tree, paths and controller receipt.
An intent recorded while the producer was hosted can also recover after host
loss when its saved head is still the clean checkout head and the producer's
native creation receipts prove that head and its accepted ancestry. This path
adopts the existing commit without writing Git history; dirty work still needs
the exact custody checkpoint.
Changed custody preserves the checkout and accepted head for recovery.
Untracked files remain preserved and require staging before retry. The original
report and repair delivery remain history. The repaired head goes to the next
reviewer, or repeats the current review when it repaired an already reviewed
head; a stage without that review path parks. A parked lane uses `retry-stage`
for the same handoff. Running or unknown producer activity and outstanding
delivery keep the ordinary repair protocol.

A replacement after host loss also verifies the prefix left by the interrupted
attempt. It follows the recorded same-stage replacement links and checks exact
commit receipts from those launches, including output adopted from their scratch
worktrees. A fresh publication decision can carry the accepted producer's proof
the same way. Each launch's start must name this worktree; a new starting head,
shared Git identity or caller-supplied reflog text grants no creation proof.

The lane's accepted head (`lastPassedCommit` or durable `publishedCommit`) is a
custody boundary across attempts: its ancestors need no new creation receipts
when a later repair restores that history. A delivery tip that predates launch
has no proof on its own; settlement checks it against that accepted boundary,
predecessor attempt receipts or the verified base. New suffix commits still
need creation proof, and a tracking ref alone cannot authorize them.
The ordinary committer fences the head captured before custody verification,
so a later foreign tip cannot enter through the handoff after proof checking.

### Recover a passed stage after a commit custody refusal

Read the lane's `project` and current attempt with `get_pipeline` (`full: true`). Decision
authority follows the **target project's** current designated seat. A successor
on that same project can act. A successor on a different project that launched
the lane inherits no creator permission. The original creator conversation can
act only while authorized. Both HTTP and MCP block a superseded seat even when
the engine still recognizes the original cross-project creator.

If the target has no active seat and the creator was superseded, ask the
operator to act directly or designate a seat for the target project. If seat
status is unavailable, verify it first. A caller refused for lack of authority
should hand off the decision and avoid repeating the call. A superseded seat can
message only its own project's current seat, which can ask the target project's
seat or the operator to decide. The relay carries no creator rights.

A lane without a delivery remote refuses `publish` for every caller, and
repeating the call cannot succeed. Add a remote and run `set-delivery-remote`,
or use `resolve-decision` for a fresh run.

Once the producer has settled, the authorized decision maker can review the
diff, commit origins and published history. To accept that work in place on a
lane with a delivery remote, use `pipeline_action` or a direct operator
`PATCH /api/pipelines/[id]` with `action` set to `publish` and `acceptedSha`
set to the exact clean worktree HEAD. When a retry grant is required, this custody path
only accepts the passed commit. Request a fresh challenge from `get_pipeline`
with that full `publicationRetrySha` and supply the returned
`publicationRetryChallenge` with the same `acceptedSha` on `publish`.
The head must retain published history. Acceptance leaves publication checks
in force. Omitting the SHA or using `retry-stage` can rerun custody verification
and park again on the same missing proof.

For a fresh run instead, the same authority can use `resolve-decision` with the stage,
attempt and revision from `get_pipeline` to request a repair. The action retires
the parked attempt after verifying that its producer is inactive, preserves its
pass report and starts a fresh attempt in the current checkout. It does not
authorize missing creation receipts or reset accepted history. The repair's
settlement verifies the same custody chain again.

The pipeline tick runs in the same durable scanner-controller pass as the flow tick. `GET /api/files` remains a pure read and includes the current pipeline records for the project UI. The pipeline store fails closed on malformed or future-schema state, and that failure is contained: the files payload carries `pipelinesError` and serves everything else, and the shared tick skips pipelines while flows, workflows, and tasks keep running.

## Not supported

Not supported: parallel stages, fan-out and voting panels. One stage runs at a time.

## Out-of-memory recovery

A fatal host memory kill fails its attempt immediately with
`killed: out of memory (limit N GB)`, rather than missing-verdict recovery.
System-wide exhaustion names total RAM instead. Durable stage verdicts and
release-continuation obligations retain precedence.

The controller starts one fresh attempt in the same worktree after headroom
recovers. Its persisted input explains the prior kill and asks for smaller,
serial memory-heavy commands. Headroom is checked after 60 seconds with bounded
backoff up to five minutes, for at most 30 minutes. A second consecutive OOM or
an exhausted recovery wait parks the pipeline for an operator decision. Read-only
stages follow the same rule without spending their host-loss rerun budget.
A memory Needs-you item names the stage and limit and can be dismissed; a new
kill raises a new item.
