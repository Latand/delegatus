# The WORK queue: durable admission for heavy checks on a shared machine

Status: design, board task 078ae609. Code read at main `8078445a`
(2026-12-08). Line references are to that commit. No code, test, build or
browser ran for this document; every fact below comes from the source, git
history, board records and existing receipts.

## Originating requirement

The operator, 2026-12-08 about 12:10 UTC, in the Legatus chat (recorded on
board task 078ae609, paraphrased): the queue of heavy checks on the shared
machine must become a Delegatus feature, a change to the running system with
its own state, MCP tools, `gate-slot` admission, task holds and a place in the
interface. It must stop being a file that Legatus keeps or a list in Legatus's
conversation.

What prompted it, 2026-12-07 and 08 (from the task and the Legatus
transcript of 2026-12-08):

- Legatus kept the queue in its conversation. A context compaction or a seat
  rotation dropped an operator request (task 1f83f256, asked 2026-12-04, held
  "after #4791") for four days.
- Seats ask for windows by message. Messages arrive late and out of order;
  seats and Legatus re-send the same manifests; a stage held "waiting for
  Legatus's go" has no record anywhere.
- On 2026-12-08 at 12:07 UTC a stage of another project on this machine
  wrapped a check that ran on a remote server over SSH in
  `scripts/gate-slot.sh --record`, without a go. Its gate service lived for two
  seconds, and its ticket was enough for the watchdog of the running Delegatus
  release window to stop that window. Legatus counted it as the fourth
  unadmitted run that day.

The interim workaround is a queue file Legatus maintains under
`$HOME/.local/state/legatus-queue/` (Legatus rule r_98d492aabbdea61f). This
design retires both.

Acceptance (task 078ae609):

1. Rotating Legatus or compacting its context loses nothing.
2. A seat sees its position and ETA.
3. `gate-slot` without admission is refused.
4. The operator can see the queue.

Related tasks: 0a00057f (operator, 2026-12-08 10:54 UTC: the shared-machine
rules become Delegatus defaults for every installation; its item 3 asks that
a stage cannot start `gate-slot` without an admitted slot), 16707dbb
(publication reuses checks that already passed on the same tree), 446aa35e
(thermal thresholds per machine, derived from its hardware), c66c3532 (batch
branches), 5ecb7b71 (one tested tool for a guarded window, replacing stage
helper scripts), a897eede (check permits left behind by a refused pre-push).

### Earlier answers

`search_transcripts` (project-scoped, then unscoped; "legatus queue manifest
go", "foreign ticket", "QUEUE.md") and `search_memory` found: the interim rule
r_98d492aabbdea61f (written 2026-12-08 12:01 UTC), the 08.12 Legatus thread
that diagnosed the unadmitted SSH run, and the seat audits of 08.12 that
listed every task waiting for WORK with its manifest. `docs/design/` holds no
earlier design of a WORK queue. The CPU admission queue
(`docs/design/cpu-placement.md`), recorded checks
(`docs/design/recorded-check-handoff.md`, `recorded-check-capacity.md`) and the
remote gate runner (`docs/design/remote-gate-runner.md`) are the mechanisms
this design builds on. Git history since 2026-11-20 shows the CPU queue being
hardened (#4592 nested slot reuse, #4437 publications from older lane
worktrees, #4711 and #4820 publication admission); none of it decides who may
use the machine.

## What exists today

| Mechanism | Where | What it decides | What it lacks for this requirement |
|---|---|---|---|
| CPU admission queue | `CpuAdmissionQueue` in `src/lib/runtime/cpuAdmission.ts:244`, file chosen by `cpuAdmissionFile` (`:211`): `$HOME/.cache/delegatus-cpu/admission.sqlite` for the live installation, `<state>/cpu-gate/` for every other instance (`src/lib/runtime/cpuAdmissionScope.ts:61-67`) | When one command may start: pressure, FIFO with task priority, six shared slots (`tickets`, `gate_slots`, `stage_admissions`, `suspended`) | Tickets live for one command and end with their owner. Nothing records who asked, why, for how long, or whether anyone agreed. Any process that runs `gate-slot.sh` gets a ticket. |
| Check permits | `CheckAdmission` in `scripts/check-admission.ts:37`, `$HOME/.cache/delegatus-cpu/checks.sqlite` | How many test or compiler processes run at once (cores minus headroom) | Same: capacity only. |
| `gate-slot.sh` | `scripts/gate-slot.sh`: `--record`/`--wait` hand-off (`:12`), nested `--reuse-slot` (`:167`), remote runner decision (`:176`), CPU wait and slot claim (`:271-324`), release (`:265`) | Admission to CPU and slots, then the owned runner | No notion of an approved window. |
| Recorder | `recordGate` in `scripts/gate-wait.ts`; terminal `result.json` and `exit` (`publishGateExit`) | One background run per log, its exit and cleanup receipt | The receipt belongs to the log; nothing ties it to a request. |
| Owned runner | `scripts/owned-runner.ts`: per-run `delegatus-gate-<uuid>.service` (`:410`), deadline `LLV_OWNED_RUN_TIMEOUT_MS`, slot lease (`:157`) | Containment, deadline, cleanup | Runs whatever reaches it. |
| Recorded checks | `RecordedCheckStore` in `src/lib/recordedChecks/store.ts:96` (state.sqlite), binding by project/pipeline/stage/attempt/launch (`:16`); MCP `recorded_check` (`src/lib/mcp/server.ts:4300`) | Custody of a manifest-bound run across a stage checkpoint | Starts only after the run started; no queue. |
| Caller identity of an agent | `LLV_SPAWN_CAPABILITY` set per launch (`src/lib/runtime/structuredSpawn.ts:217`), kept in every child environment by both engines (`src/lib/runtime/codexAppServerHost.ts:345`, `src/lib/runtime/claudeStreamBrokerHost.ts:546`); the registry stores its SHA-256 (`spawnCapabilityDigest`, `src/lib/agent/registry.ts:5303`) and resolves it (`conversationIdForSpawnCapabilityDigest`, `:8011`); each host's cgroup scope is recorded (`AgentScopeIdentity`, `src/lib/runtime/agentScope.ts:5`) and recognised from `/proc/<pid>/cgroup` (`agentScopeEngine`, `src/lib/runtime/unregisteredAgentProcesses.ts:90`) | Which launch a process belongs to | Not consulted by gates. |
| Publication proof | `recordPublicationLaunch` (`src/lib/runtime/cpuAdmission.ts:486`), env `LLV_GATE_PUBLICATION_LAUNCH_PROOF` | That a pre-push was started by the Viewer for a lane | Same. |
| Task holds | `TASK_HOLD_KINDS` (`src/lib/tasks/types.ts:1`), `readTaskHold` (`src/lib/tasks/hold.ts:36`; only operator/task/pr/issue/external keep a `ref`, `:49`, `:62`) | Why a task waits | A wait for WORK is written as `resource` or `external` with prose; it names nothing durable. |
| Seat agenda | `seat_agenda` in state.sqlite (`src/lib/monitor/seatAgendaSchema.ts`), kinds `legatus-question`, `operator-launch`, `capacity-critical`, `legatus-message` (`src/lib/monitor/seatAgenda.ts:21`); producers `queueCapacityIncident` (`:170`), `queueLegatusMessage` (`:227`); rendered by `agendaWake` (`src/lib/monitor/seatTick.ts:1174`) | Durable, idempotent wake items for a seat or Legatus | No WORK events. |
| Legatus seat | `currentLegatusSeat`, `legatusSeatProjectAccess`, `legatusReachableProjects` (`src/lib/orchestrator/legatusSeat.ts:22`, `:30`, `:47`); `legatus_decide` (`server.ts:4365`) | Who Legatus is and what it may reach | — |
| Capacity governor | `checkCapacity` / `evaluate` in `src/lib/monitor/capacityGovernor.ts`; temperature from hwmon (`src/lib/monitor/capacitySignals.ts`); critical at 90 °C, lower at 85 °C | Advisory raise/lower/critical for Legatus | Not an admission input. |
| Worker limit | `effectiveWorkerLimit` and `workerLimitAnswer` (`src/lib/operator/workerLimitView.ts`) | How many agents run | Counts agents; heavy checks are outside it. |
| Stage start under pressure | `ports.cpuPressureHold(cpuStageKey(pipeline), …)` in `src/lib/pipelines/engine.ts:9845`, key `stage:<state hash>:<pipeline>:<stage>:<attempt>` (`:9861`); the wait shows in `pipeline.stateDetail` | A pending stage start waits in the CPU queue | No approval step. |
| State ownership | `src/lib/stateOwnership.ts` (`STATE_OWNERS`, `:53`; `assertStateStartupMutation`, `:398`) | Only declared owners resolve the operator's state | Gate helpers run inside agent sandboxes and must not resolve it; the CPU queue file lives under the passwd home so sandboxed children and the Viewer container both reach it (`docs/design/cpu-placement.md`). |

Today's protocol, observed in the Legatus transcript of 2026-12-08: a stage
finishes `needs_decision` with a manifest in its scratch directory; its seat
relays "please go" with the manifest path, its sha, an estimate and a limit;
Legatus orders the request in its file and answers "go" by `legatus-message`;
the seat writes its own permission file, reads the machine back (gate services,
tickets, slots, live checks, load), retries the stage, and relays the receipt.
Every hop is a message, and the stage's scratch (where the manifest lives) is
deleted when the stage settles.

## The design in brief

1. A **queue entry** is a durable row in a new SQLite file beside the machine
   CPU queue, `work-queue.sqlite`. It records who asked, for which task, lane,
   stage and attempt, under which manifest (copied into evidence, with its
   SHA-256), the estimate and the hard limit, the CPU set, a priority class,
   and every transition with its time and actor.
2. Three MCP tools, served by a Viewer route: `work_queue` (read, with position
   and ETA), `work_queue_request` (seats and stages: enqueue, amend, withdraw,
   start, receipt) and `work_queue_decide` (Legatus and the operator: admit,
   reorder, cancel, extend).
3. `gate-slot.sh` binds every heavy run to an admitted entry before it takes a
   CPU ticket. The caller is identified by its spawn capability and by its
   agent cgroup scope. A Delegatus agent without an admitted entry is refused
   with exit 77 and takes nothing. Every run inherits a deadline no later than
   its entry's limit, so an entry ends on time without the queue stopping
   anything.
4. A new hold kind `work` names its entry. A `work` hold whose entry is missing
   or finished is flagged on the seat's tick.
5. Transitions write events; the seat tick turns them into `seat_agenda` rows
   (kind `work-queue`) for the requesting seat and for Legatus, and Legatus's
   wake carries the queue head and the stale entries. The pipeline engine
   starts a stage when its entry is admitted, so a go needs no message. The
   operator sees the queue in the Legatus screen's existing lines and on task
   and lane cards.
6. Admission checks a list of conditions; the thermal policy of 446aa35e is one
   of them.
7. Rollout in eight pull requests (S1–S7, with S6 in two parts), enforcement
   starting in an observe mode.

## 1. The queue entry and where it lives

### 1.1 Storage

The queue lives in `work-queue.sqlite` in the directory `cpuAdmissionFile`
chooses: `$HOME/.cache/delegatus-cpu/` for the live installation, the private
`<state>/cpu-gate/` directory for every test, staging or sandboxed instance,
and `LLV_GATE_LOCK_DIR` when that is set. One function,
`workQueueFile(isolatedStateDir?)` in a new `src/lib/workQueue/store.ts`,
returns `path.join(path.dirname(cpuAdmissionFile(isolatedStateDir)),
"work-queue.sqlite")`, and the Viewer opens it through the same scope rule as
`instanceCpuAdmissionFile()`.

Why this place:

- **Gate helpers can read it from inside an agent.** A stage's commands run
  with a sandboxed `XDG_CONFIG_HOME` and no state owner, so `stateDir()` never
  hands them the operator's state (`src/lib/stateOwnership.ts`). The CPU queue
  file is reachable from there by design (`machineHome()`), and so is its
  sibling. A check that needed the Viewer over HTTP would refuse every heavy
  start while the Viewer restarts and would add a network dependency to the
  gate path.
- **It is per machine.** Every release and every project on the machine that
  uses the live installation shares it, exactly as they share CPU tickets and
  slot locks. Tests and staging get private files through the existing rule,
  which `cpuAdmission.test.ts` and `cpuAdmissionScope.test.ts` already cover.
- **A separate file keeps contention off `admission.sqlite`.** That file
  serializes every waiting command's poll, and a 30-second lock wait on it
  already fails publications (task 8e2b4ff3). Queue transitions are rare and
  belong elsewhere. Nothing needs the two files in one transaction (§3.4).
- **It survives restart, rotation and compaction.** WAL with
  `synchronous=FULL`, as the CPU queue uses. Nothing in it depends on a
  conversation.

Options considered:

| Option | For | Against |
|---|---|---|
| Rows in the Viewer's `state.sqlite` | Same transaction as tasks and agenda; state backups | Unreadable from inside agent sandboxes; `gate-slot` would ask the Viewer over HTTP and fail closed on every restart |
| A table inside `admission.sqlite` | One file | Adds Viewer writes to a hot, contended lock; the file carries trigger-based compatibility with older releases that every schema change must respect |
| **`work-queue.sqlite` beside it** | Reachable by helpers, isolated for tests by the existing rule, no added contention | Outside state backups (as the CPU queue is today); the hold check and the agenda read a second file |

Delegatus's cleaner removes only the temporary-data classes of
`docs/design/temporary-data-lifecycle.md`, each after its proof; the CPU queue
directory belongs to none of them, so the queue file is as durable as the CPU
queue beside it. The manifest copies live in the lane's evidence folder and
follow its lifetime: 7 days after the lane finishes. A finished entry, kept 30
days (§1.6), can therefore outlive its manifest file; it keeps the SHA-256 and
the summary.

Writers: the Viewer (route handlers, the engine and the tick reconciler) for
every transition; gate helpers only for their own run rows (§3). Readers open
read-only connections with `busy_timeout=0` on hot paths, as `readCpuPriority`
does.

### 1.2 Schema

```sql
CREATE TABLE work_entries (
  id TEXT PRIMARY KEY,                 -- "wq_" + 12 lowercase hex
  seq INTEGER UNIQUE NOT NULL,         -- creation order
  install TEXT NOT NULL,               -- installation id of the writing Viewer
  project TEXT NOT NULL,               -- canonical project key
  task_ids TEXT NOT NULL,              -- JSON array of board task ids, may be empty
  kind TEXT NOT NULL CHECK (kind IN ('stage','launch','publication')),
  pipeline_id TEXT, stage_id TEXT,     -- required for kind stage and publication
  conversation_id TEXT,                -- target: set at enqueue for kind launch, at the go or start for a stage
  attempt INTEGER, launch_id TEXT,     -- filled when an attempt or launch binds
  capability_digest TEXT,              -- sha256 of the bound launch's LLV_SPAWN_CAPABILITY
  scope_unit TEXT, scope_boot TEXT,    -- the bound host's cgroup scope and boot
  manifest_ref TEXT NOT NULL,          -- evidence copy of the manifest
  manifest_sha256 TEXT NOT NULL,
  manifest_summary TEXT NOT NULL,      -- at most 500 characters: steps, files, modes
  tree TEXT,                           -- git tree the manifest runs on, when one exists
  estimate_ms INTEGER NOT NULL,
  limit_ms INTEGER NOT NULL,           -- hard limit, estimate_ms <= limit_ms <= 4 h
  start_window_ms INTEGER NOT NULL,    -- default 15 min from the go to the start
  cpu_set TEXT, workers INTEGER,       -- requested CPU list ("16-23") and worker cap
  priority TEXT NOT NULL CHECK (priority IN ('incident','operator-request','normal','low')),
  priority_reason TEXT,                -- at most 200 characters
  rank REAL NOT NULL,                  -- order inside the class; requested_at by default
  requested_at INTEGER NOT NULL,
  requested_by TEXT NOT NULL,          -- JSON {role, conversationId, project}
  supersedes TEXT,                     -- the entry this one replaces after expiry or refusal
  status TEXT NOT NULL CHECK (status IN ('queued','admitted','running','settled','refused','expired')),
  go_at INTEGER, go_by TEXT, go_reason TEXT,
  admit_by INTEGER,                    -- go_at + start_window_ms
  started_at INTEGER, ends_by INTEGER, -- started_at + limit_ms
  receipt TEXT,                        -- JSON, §1.5
  reason TEXT,                         -- JSON {code, text} for refused and expired
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX work_entries_live ON work_entries(status, priority, rank, seq)
  WHERE status IN ('queued','admitted','running');
CREATE UNIQUE INDEX work_entries_bound_capability ON work_entries(capability_digest)
  WHERE status IN ('admitted','running') AND capability_digest IS NOT NULL;
CREATE INDEX work_entries_bound_scope ON work_entries(scope_unit)
  WHERE status IN ('admitted','running') AND scope_unit IS NOT NULL;
CREATE UNIQUE INDEX work_entries_one_live_stage ON work_entries(pipeline_id, stage_id)
  WHERE status IN ('queued','admitted','running') AND pipeline_id IS NOT NULL;

CREATE TABLE work_runs (                -- one row per heavy command bound to an entry
  entry TEXT,                          -- NULL for an allowed unmanaged caller (§3.6)
  ticket TEXT NOT NULL PRIMARY KEY,    -- the gate-slot queue key
  owner TEXT NOT NULL,                 -- JSON process identity of the gate-slot shell
  caller TEXT NOT NULL,                -- JSON {via: capability|scope|publication|unmanaged, project?, pipeline?, stage?}
  run_id TEXT, log TEXT,               -- recorder run id and log, when recorded
  command_digest TEXT NOT NULL,
  bound_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
  exit INTEGER, released_at INTEGER
);
CREATE INDEX work_runs_entry ON work_runs(entry);

CREATE TABLE work_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry TEXT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  transition TEXT NOT NULL,            -- requested, amended, reordered, admitted, started, run-bound,
                                       -- run-released, settled, refused, expired, unadmitted-run, stale
  detail TEXT NOT NULL                 -- JSON, bounded to 1 KB
);
CREATE TABLE work_consumers (install TEXT PRIMARY KEY, event_seq INTEGER NOT NULL);
CREATE TABLE work_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('manual','auto')),
  enforcement TEXT NOT NULL CHECK (enforcement IN ('off','observe','enforce')),
  unmanaged TEXT NOT NULL CHECK (unmanaged IN ('allow','refuse')),
  concurrency INTEGER NOT NULL CHECK (concurrency BETWEEN 1 AND 4),
  changed_at INTEGER, changed_by TEXT
);
```

The settings live in this file because `gate-slot` must read the enforcement
mode without the operator's state. A new file starts with `mode=manual`,
`enforcement=off`, `unmanaged=allow`, `concurrency=1`, so creating it changes
no run. The operator changes them in the existing settings section that holds
the machine worker limit (`docs/design/machine-worker-limit.md`), or Legatus
changes them through `work_queue_decide settings` citing the operator's
answer (a settled form id); the event records both.

### 1.3 Statuses and transitions

```text
            enqueue                 admit (Legatus, operator, auto §6)
  (none) ───────────► queued ─────────────────────────► admitted
                        │  ▲ amend, reorder               │   │ start (stage, engine launch,
                        │  └────────┘                     │   │ or first bound run)
       withdraw/cancel  │                    admit_by     │   ▼
                        ▼                    passed       │ running ──receipt, attempt settled,──► settled
                     refused ◄────────────────────────────┘   │       release by Legatus
                                         expired ◄────────────┘ ends_by passed
                                            ▲
                     admitted ──────────────┘ (no start by admit_by)
```

- `queued → admitted`: an admit by Legatus or the operator, or the automatic
  controller (§6), after the conditions of §6 pass. The go records `go_at`,
  `go_by` and `admit_by = go_at + start_window_ms`.
- `admitted → running`: the first of `work_queue_request start`, the engine
  launching the bound attempt (§5.3) or the first heavy run bound to the entry.
  `started_at` starts the limit clock; `ends_by = started_at + limit_ms`.
- `running → settled`: a receipt from the stage, the engine settling the bound
  attempt while no bound run is live, or a release by Legatus.
- `admitted → expired` when `admit_by` passes; `running → expired` when
  `ends_by` passes. Expiry is evaluated on every read and bind, and written by
  the tick reconciler.
- `queued | admitted → refused`: withdrawn by the requester, cancelled by
  Legatus or the operator, or withdrawn by the reconciler because the task was
  done or the lane closed. `reason.code` is one of `withdrawn`, `cancelled`,
  `refused`, `superseded`, `task-done`, `lane-closed`.
- A request after expiry or refusal is a new entry with `supersedes` set. An
  entry never returns to `queued`.

Every transition is a compare-and-set on `revision` inside `BEGIN IMMEDIATE`,
appends one `work_events` row in the same transaction, and returns the new
revision. A caller that lost the race re-reads; it never overwrites.

At most one live entry exists per lane stage (`work_entries_one_live_stage`)
and per bound launch (`work_entries_bound_capability`) or conversation.

An entry belongs to a conversation; its launch can change. A resume gives the
same conversation a new launch and moves the capability to it, so a `launch`
entry stores only the target conversation at enqueue. The go and the start each
read that conversation's current launch and bind its capability and scope.
After a resume between the go and the start, the same conversation (and, for a
stage, the same attempt) starts the entry. Another conversation is refused,
including the next seat after a rotation: it can withdraw the entry and enqueue
its own. A resume while the entry runs leaves the recorded capability and scope
on the earlier launch; the bind step of §3.2 must read the current launch the
same way before it refuses a run.

A launch is over when its host row holds no process and is dead, or when the
process the row holds has exited. `hostExit` on the receipt alone does not say
so, since a host replaced on the same launch leaves its exit there. A go for a
conversation whose launch is over is refused and the entry keeps its place.

### 1.4 Order, position and ETA

Order: class (`incident` 0, `operator-request` 1, `normal` 2, `low` 3), then
`rank`, then `seq`. `rank` defaults to `requested_at`, so each class is FIFO;
a reorder writes the midpoint between the new neighbours. A seat may claim
`incident` or `operator-request` with a `priority_reason`; Legatus and the
operator may change any class, and the read shows who set it.

Position counts queued entries ahead in that order, after the admitted and
running ones. The ETA is a list schedule over `concurrency` lanes: each
running entry occupies its lane until `min(ends_by, started_at +
estimate_ms)` (or now, once past its estimate), each admitted entry until
`admit_by + estimate_ms` at most, then each queued entry ahead for its
estimate. The answer carries `etaStartAt`, `etaEndAt` and a one-line `basis`.
In `manual` mode the basis says that each start also waits for a go, whose
time the queue cannot know.

### 1.5 Receipt

```json
{ "exit": 0, "signal": null, "releasedAt": 1796700000000, "by": "stage|engine|expiry|legatus|operator",
  "runs": [{ "runId": "…", "log": "<evidence-relative>", "exit": 0, "releasedAt": 1796700000000, "commandDigest": "…" }],
  "summary": "≤ 500 characters from the stage", "thermal": { "policy": {…}, "reading": {…} } | null }
```

`exit` is the stage's stated exit, else the first non-zero run exit, else 0
when every run exited 0, else null. The run list comes from `work_runs`, so a
receipt exists even when the stage never sends one. Recorder run ids give
16707dbb the tree, command and verdict it needs to reuse a passed check.

### 1.6 Retention and cost

Settled, refused and expired entries, their runs and their events are kept 30
days, then deleted in bounded batches by the Viewer's maintenance pass. A
read of the live queue uses `work_entries_live` and returns at most 50 rows.
The tick reads events after its cursor (`work_consumers`), so its work scales
with what changed.

## 2. MCP tools and the route

The tools are bindings in `src/lib/mcp/bindings.ts` that post to one new Viewer
route, `src/app/api/work-queue/route.ts`, with the caller's spawn capability
header, as `recorded_check` does (`bindings.ts:9996`). The route resolves the
caller (`conversationIdForSpawnCapabilityDigest`), its role and project, and,
for a stage, its pipeline, stage and attempt (`callingAttempt` in
`src/lib/recordedChecks/service.ts:24` shows the existing resolution). The
operator reaches the same route from the interface with the team actor
(`src/lib/team/actor.ts`). Every mutation takes `clientRequestId`, and every
transition `expectedRevision`.

### 2.1 `work_queue` (read)

Anyone with an identified launch, and the operator. Arguments: `scope`
(`mine`, `project`, `machine`; default `mine` for a stage, `project` for a
seat, `machine` for Legatus and the operator), optional `entryId`,
`settled` (0–20 recent finished entries).

Answer: the machine (`mode`, `enforcement`, `concurrency`, the current
condition results of §6), the running and admitted entries with their
`endsBy`, the queued entries in order with `position`, `etaStartAt`,
`etaEndAt`, `basis`, `stale` flags (§5.2), and the caller's own entries.
Entries of projects the caller cannot reach (`legatusSeatProjectAccess`, the
team's project filter) show project display name, class, status, estimate and
position only: enough to explain a position, without their manifests.

### 2.2 `work_queue_request` (seats and stages)

| Action | Who | Effect |
|---|---|---|
| `enqueue` | a project seat for its project; a stage for its own pipeline and stage; Legatus for any reachable project | New `queued` entry. The route copies the manifest file (at most 256 KB, read from the caller's scratch or evidence) into `statePath("evidence", <pipeline or agents/…>, "work-queue", "<entry>.<ext>")`, verifies the supplied SHA-256, and refuses a mismatch. Estimate and limit in minutes. |
| `amend` | the requester, its seat | While `queued`: manifest, estimate, limit, CPU set, workers, a lower class. |
| `withdraw` | the requester, its seat | `queued`/`admitted → refused (withdrawn)`. |
| `start` | the bound attempt or launch | `admitted → running`; binds the current capability digest and scope of the entry's conversation; answers `endsBy`, `cpuSet` and the deadline to give the owned runner. |
| `receipt` | the bound attempt or launch, its seat | `running → settled` with exit, summary and run ids; optional thermal stop record (§6). |

A stage may act only on entries of its own pipeline and stage; a seat only on
its project's entries. A refusal names the rule and changes nothing.

### 2.3 `work_queue_decide` (Legatus and the operator)

| Action | Effect |
|---|---|
| `admit` | `queued → admitted` when the conditions of §6 pass; `force: true` (operator only) passes the concurrency condition, never the thermal one. If the entry's stage has an attempt that can still run, the route binds that launch now. A parked attempt stays unbound, and the retried attempt binds itself at `start`. |
| `reorder` | Moves the entry `before` or `after` another, or sets its class, with a reason. |
| `cancel` | `queued`/`admitted → refused (cancelled)`; for a running entry, no further run may bind and the entry settles when its live runs end. |
| `extend` | Once per entry, raises a running entry's limit by up to 50 % with a reason; bound runs keep their own deadlines, later runs get the new one. |
| `release` | `running → settled` on the requester's behalf, for example after a receipt that arrived by message. |
| `settings` | Mode, enforcement, unmanaged policy, concurrency: the operator, or Legatus with the operator's settled form id. Moving to `observe` needs no form, since it refuses nothing. |

The caller must be `currentLegatusSeat` for a project it reaches, or the
operator. Project seats are refused.

## 3. Admission binding

### 3.1 Who is calling

A new module `src/lib/workQueue/caller.ts`, used by `scripts/cpu-admission.ts`
and `scripts/owned-runner.ts`, resolves a gate caller in this order:

1. **Publication.** `LLV_GATE_PUBLICATION_LAUNCH_PROOF` whose digest the Viewer
   recorded in `publication_launch_proofs`, with `LLV_GATE_LANE_ID` and
   `LLV_GATE_PUSH_HEAD`.
2. **Agent scope.** `/proc/self/cgroup` contains a `delegatus-agent-*.scope`
   segment under `delegatus-agents.slice`. This is wider than
   `agentScopeEngine`, which matches only Claude and Codex host scopes: pane,
   headless and other engines' scopes (`docs/design/cpu-placement.md`, launch
   path table) count too. The kernel keeps the membership across `env -i`,
   `setsid` and reparenting. The seats' own manifests run their steps under
   `env -i`, so the environment alone cannot be the proof. A scope the
   registry never recorded for any entry, with no capability that names one,
   is refused.
3. **Spawn capability.** SHA-256 of `LLV_SPAWN_CAPABILITY`.
4. **Unmanaged.** None of the above: the operator's terminal, a systemd timer,
   another tool.

When both a scope and a capability are present, both must point at the same
entry.

### 3.2 The check in `gate-slot.sh`

One new step, after the remote runner has decided to run here (its block ends
at `scripts/gate-slot.sh:195`), right after the queue key is chosen (`:271`)
and before the CPU wait loop that follows it:

```bash
work=$("$gate_bun" "$admission" --work-bind "$queue_key" "$owner_pid" -- "$@") || exit $?
# prints: LLV_WORK_ENTRY=wq_… LLV_WORK_REMAINING_MS=…   (or LLV_WORK_ENTRY=unmanaged)
```

`--work-bind` in `scripts/cpu-admission.ts`:

1. Reads `work_settings`. With `enforcement=off` it prints nothing and exits 0.
2. Resolves the caller (§3.1) and finds the entry: status `admitted` or
   `running`, matching `scope_unit`, `capability_digest`, or, for a
   publication, `kind='publication'` and the lane.
3. With an entry: inserts a `work_runs` row (ticket key, owner identity,
   caller, command digest, recorder run id from `LLV_GATE_RECORD_RUN_ID`,
   `deadline_at = min(now + LLV_OWNED_RUN_TIMEOUT_MS, ends_by)`), moves an
   `admitted` entry to `running`, and prints the entry and the remaining time.
4. Without one, for an agent: under `observe` it binds a run row with
   `entry = NULL`, appends an `unadmitted-run` event and lets the run
   continue; under `enforce` it prints the refusal below and exits 77. A
   publication is treated as an allowed unmanaged caller until S6b gives
   publications their own entries, so switching to `enforce` never blocks a
   lane's push.
5. For an unmanaged caller: `unmanaged=allow` binds a run row with
   `entry = NULL` and an event; `refuse` exits 77.

The refusal text:

```text
gate-slot: refused: this run has no admitted WORK queue entry (project <p>, lane <pipeline>/<stage>@<attempt>).
Nothing started and no machine ticket was taken. Ask for a window with work_queue_request
and read your position and ETA with work_queue. A check that runs on another host needs no gate-slot.
```

Exit 77 is distinct from 75 (retryable capacity) and from 76 (expired
publication admission), so no caller retries a refusal as a transient fault.
The step adds one helper start per heavy command and one indexed read per
claim attempt; the CPU wait's polls do no queue work. No speed gain is claimed.

The rest of the path changes in three places:

- `run()` (`:111`) exports `LLV_OWNED_RUN_TIMEOUT_MS` as the smaller of its
  current value and `LLV_WORK_REMAINING_MS`, and exports `LLV_WORK_ENTRY` so a
  nested command and the owned runner see the binding. Every run therefore
  ends by its entry's `ends_by`, plus the owned runner's cleanup. The queue
  never stops a process itself.
- `--claim` re-reads the entry under the claim lock and exits 77 if it expired
  or was cancelled while the command waited for a slot.
- `run_claimed` passes the command's exit to `--release-slot`, which writes
  `exit` and `released_at` on the run row and appends `run-released`.

Paths that stay as they are: the recorder (`--record`, `--wait`) is never
admission; the child `gate-slot.sh` it starts is checked, and its refusal
becomes the recorder's terminal result with `dispatch: "not-started"`. A
nested call that proves its parent's slot (`--reuse-slot`) continues the
parent's binding. The pre-push parent (`pre_push_parent`) dispatches its
heavy halves through the checked path. The remote runner runs elsewhere and
loads nothing here; a fallback "here" reaches the check.

`scripts/gate-wait.ts` passes its `runId` to the child as
`LLV_GATE_RECORD_RUN_ID`, so the entry's receipt can cite it.

### 3.3 The owned runner

`scripts/owned-runner.ts`, client path (not `--service` and not the
namespace guardian): when the caller is an agent (§3.1) and neither a slot
lease (`inheritedCpuSlot`, `cpuSlotForOwner`, `:157`) nor `LLV_WORK_ENTRY`
proves that `gate-slot` admitted it, it performs the same bind and refuses
with 77 under `enforce`. An agent can no longer reach a gate service by
calling the owned runner directly.

### 3.4 Why two files need no shared transaction

The bind happens before the CPU ticket exists. If the entry expires between
the bind and the claim, the claim's re-read refuses. If it expires after the
claim, the run already carries a deadline at or before `ends_by`. The tick
reconciler compares `admission.sqlite` command tickets and gate slots with
`work_runs`: a ticket with no run row is an `unadmitted-run` event (an older
helper copy, or a path that bypassed the bind).

### 3.5 Today's incident under this design

The stage of the other project called
`gate-slot.sh --record <log> <remote wrapper> <script>`. With `enforce`:
`gate-wait.ts` started `gate-slot.sh`; the runner decision ran it here;
`--work-bind` found the caller's agent scope and capability with no admitted
entry and exited 77. No ticket row, no gate slot, no
`delegatus-gate-*.service`; the recorder wrote exit 77 with
`dispatch: "not-started"`; the release window's watchdog saw nothing foreign.
The refusal told the stage that remote work needs no wrapper. With `observe`:
the run proceeded, and Legatus got an `unadmitted-run` wake naming the
project, lane, stage and command digest within one tick.

### 3.6 Unmanaged callers

A process with no Delegatus agent identity is the operator or a machine
service. The default (`unmanaged=allow`, open question 2) lets it run and
records it as a run row the queue shows as occupying the machine; `refuse`
blocks it. Self-update compilation and release preparation do not pass
through `gate-slot` (they run in the release scope with immediate admission,
`docs/design/cpu-placement.md`), so deploys are unaffected. An agent that leaves its scope on purpose (`systemd-run --user` of
its own) is outside this threat model; slice 3's observe log shows whether
that happens.

### 3.7 Older helper copies

Stages run the `gate-slot.sh` of the installed release, and a lane's
publication runs the hooks of its own worktree, which can predate this change
(#4437 exists because Viewer-launched publications run from older lane
worktrees). An older helper does not call `--work-bind`. Its tickets appear in
`admission.sqlite` without a run row, and the reconciler reports them
(§3.4). A trigger in `admission.sqlite` that refuses such tickets would also
refuse those publications, so it is deferred.

### 3.8 Checks and tests stay isolated

Tests set `LLV_STATE_DIR` or `LLV_GATE_LOCK_DIR`; `workQueueFile` then names a
private file, and its default `work_settings` row is `enforcement=off`. The
gate harness tests opt into `observe` and `enforce` against their private file.

## 4. Task holds link to entries

### 4.1 A hold kind `work`

`TASK_HOLD_KINDS` gains `work`: "waiting for a WORK queue window". Its `ref`
is required and names an entry (`wq_` and 12 hex). On every write path
(`update_task`, `create_task`, the board's hold editor), `validateTaskHoldInput`
(`src/lib/tasks/hold.ts:18`) refuses a `work` hold whose entry does not exist
or belongs to another project, with `TASK_INVALID_FIELD` on `hold.ref`. A
missing entry is a fact about stored state; no prose is inspected.

A dedicated kind keeps the meaning structural. `resource` remains a shortage
of memory or disk, and `worker` a worker slot. The capacity governor's queue
(`src/lib/state/capacityQueue.ts`, holds `worker` and `resource`) keeps
excluding WORK waits, which a raised worker limit would not shorten.

Every producer and consumer of the kind list, checked for this change:

| File | Change |
|---|---|
| `src/lib/tasks/types.ts:1` | add `work` |
| `src/lib/tasks/hold.ts:49`, `:62` | `work` keeps its `ref`; the editor's ref kinds include it |
| `src/lib/tasks/hold.ts:18` | `validateTaskHoldInput` checks the entry (through a port, so the module stays pure) |
| `src/lib/mcp/server.ts:4666` | the hold kind description names `work` and its ref |
| `src/lib/tasks/steps.ts:62` | a `work` hold shows as "queued" |
| `src/lib/tasks/proactiveLane.ts:99` | `work` counts as accepted work waiting, as `resource` does |
| `src/lib/state/capacityQueue.ts` | unchanged: `work` stays out |
| `src/lib/boardMaintenance/guard.ts:78` | unchanged: only `operator` parks |
| `src/components/kanban/TaskHoldEditor.tsx`, `KanbanCard.tsx`, `TaskMotionLine.tsx`, `src/components/mobile/MobileTaskScreen.tsx` | label and the position line (§5.4) |
| `src/lib/i18n/en.ts:5736-5745`, `uk.ts` | `kanban.hold.kind.work` |

### 4.2 The flag on seat ticks

The tick's task input gains `workHold: "live" | "missing" | "finished" | null`
for tasks with a `work` hold, read from `work-queue.sqlite` by id (bounded by
the number of such tasks). The waiting sweep in
`src/lib/monitor/seatTickReminders.ts:233` ranks `missing` and `finished`
first and labels them "WORK hold names no live queue entry" or "WORK window
finished (settled/expired/refused) — update the hold". The seat acts on it;
nothing clears a hold automatically.

## 5. Wakes and the operator's view

### 5.1 Events become agenda rows

`SeatAgendaEntry.kind` (`src/lib/monitor/seatAgenda.ts:21`) and
`SeatTickWakeReasonKind` (`src/lib/monitor/types.ts:185`, list at `:238`) gain
`work-queue`. A new `reconcileWorkQueueAgenda` in `src/lib/workQueue/agenda.ts`
runs in each seat tick check beside `reconcileOperatorLaunchAgenda`
(`src/lib/monitor/seatTickController.ts:2579`); concurrent checks write the
same idempotent rows and advance the cursor monotonically. It reads `work_events` after
this installation's cursor, writes `seat_agenda` rows with id
`work-queue:<event seq>:<target>` (`ON CONFLICT DO NOTHING`, as
`queueCapacityIncident` does), then advances the cursor. A crash between the
two writes replays into the same ids.

| Event | Requesting seat | Legatus |
|---|---|---|
| requested | — | yes; urgent for `incident` |
| admitted | yes | — |
| expired | yes | yes |
| refused (cancelled, refused) | yes | — |
| settled | yes when the exit is not 0 | yes in `manual` mode: the machine is free for the next go |
| unadmitted-run | — | yes, urgent |
| stale (§5.2) | the owner of the stale entry | yes |

`agendaWake` (`src/lib/monitor/seatTick.ts:1174`) renders one line per row:
`WORK queue: wq_… <transition> — <project> <lane>/<stage>, position N, ETA HH:MM`.
The line carries identifiers; the seat reads current state with `work_queue`
and never relies on the order in which wakes arrive.

### 5.2 Legatus's wake shows the head and the stale entries

`decideLegatus` (`seatTick.ts:1194`) adds a bounded block to any Legatus wake
while the queue has live entries: the running entries with their `endsBy`,
the next three queued, and the count of stale entries. Stale means: queued
24 hours without a move; admitted and past half its start window; running
past one and a half times its estimate; bound to a task that is done or a
lane that is closed (the reconciler withdraws those and says so). The block is
read with `work_entries_live`, at most a few dozen rows.

### 5.3 The engine starts an admitted stage

A seat or a stage enqueues with `pipelineId` and `stageId`. While that
stage's start is pending, the engine holds it the way it holds a stage under
CPU pressure: `ports.workAdmissionHold` beside `ports.cpuPressureHold` in
`src/lib/pipelines/engine.ts:9845`. While the entry is queued the hold sets
`pipeline.stateDetail` to `WORK queue · 3rd · ETA 13:40` and polls with the
CPU stage cadence (`CPU_STAGE_POLL_MS`, five seconds), one indexed read per
poll. When the entry is admitted, the engine starts the attempt,
binds the launch's capability digest and scope unit to the entry as soon as
the registry records them, and adds one line to the attempt's brief: the
entry id, `ends_by`, the CPU set and the manifest reference. When the attempt
settles, the engine writes the receipt from the entry's run rows. A go
therefore reaches the stage through the engine, with no message.

Stages without an entry start as they do today. A stage already running when
its entry is admitted (an agent that waits inside its turn) binds with
`work_queue_request start`.

### 5.4 What the operator sees

No new screen and no new chrome:

- **Legatus screen.** `LegatusSeatLines` (`src/components/legatus/LegatusSeatLines.tsx`)
  already shows the next wake and the CPU and RAM meters under the Legatus
  seat, with «How far Legatus decides alone» as a closed row. The queue is one
  more closed row of the same kind: "WORK: <lane> until 13:40 · 4 waiting".
  Opened, it lists entries in order: position, project, task title (opens the
  task), stage, class word, estimate, ETA, status as a dot with a short
  popover (the operator's rule for status), and "stale" as a word. The same
  row appears on the Legatus phone card. It reads `GET /api/work-queue` every
  15 seconds, the cadence `LegatusSeatLines` uses for resources.
- **Task cards.** A `work` hold renders through the existing hold line:
  "WORK queue · 3rd · ≈13:40", or "WORK window until 13:40" when admitted.
- **Lane cards.** The engine's `stateDetail` (§5.3), already rendered.

Strings ship in English and Ukrainian. Rendered evidence goes through the
existing drivers only: the kanban board driver
(`src/components/kanban/kanbanBoard.browser.test.tsx`, a `describe` over
`issue1695Evidence.fixture.tsx`) for the card hold line and the Legatus
screen, and the phone driver
(`src/components/mobile/issue1671Evidence.browser.test.tsx`), in light and
dark, en and uk, at desktop and phone widths.

## 6. Admission conditions and the thermal hook

A new `src/lib/workQueue/conditions.ts` evaluates a list; each condition answers
`{ name, ok, reason }`, and the read shows all of them:

| Condition | Source | Passes when |
|---|---|---|
| `concurrency` | `work_settings.concurrency` | fewer running or admitted entries than the setting |
| `cpu-set` | running entries' `cpu_set` | the requested set is disjoint from theirs, or no set is requested and nothing else runs |
| `machine-idle` | `admission.sqlite` gate slots and tickets, `checks.sqlite` held permits of live owners only (dead owners' rows are what task a897eede found left behind), both reconciled against `work_runs` | no gate slot, ticket or held permit belongs to a run outside a live entry (the read-back seats do by hand today) |
| `pressure` | the CPU pressure check `cpu-admission.ts` already runs | pressure allows heavy work |
| `thermal` | the policy of 446aa35e when it ships; until then the capacity governor's last gauge (`capacityGovernor.ts`: lower at 85 °C, critical at 90 °C) no older than its five-minute period | the reading is below the policy's admission threshold and no thermal stop happened in the policy's stability window |

The admit tool and the automatic controller both evaluate the list. A thermal
refusal has no override; changing the threshold is the operator's policy edit
under 446aa35e.

With `mode=auto`, a controller admits the head entry whenever the list
passes, one admission per evaluation. It evaluates right after every
transition that frees capacity (settle, expire, refuse) in the same request,
and on each seat tick check as a fallback, so the next window starts without
waiting for a tick. Legatus keeps reorder, cancel and out-of-order admit. With `mode=manual`, nothing admits by itself;
Legatus's settled-entry wake says the machine is free.

A running entry's thermal stop is the watchdog's decision (task 5ecb7b71
builds that tool). The queue records it: the watchdog, or the stage, sends
`work_queue_request receipt` with `thermal: { policy, reading }`, and the
entry settles with that receipt, which 446aa35e asks every thermal stop to
carry.

## 7. Migration and rollout

### 7.1 From messages and the interim file

1. Slice 1 lands. Seats enqueue their WORK requests with the manifests they
   already listed in the audits of 2026-12-08. No parser reads the interim
   file; it is free text and private.
2. Legatus keeps its file in parallel until slice 2 lands, then treats
   `work_queue` as the source of truth and freezes the file. Legatus rewrites
   rule r_98d492aabbdea61f through its own rule tools; no product change.
3. Slice 4 lands; seats convert their WORK waits to `work` holds with entry
   refs. Tasks held as `resource` or `external` that wait for WORK are found
   by the seats' own judgment, as in the 2026-12-08 audits.
4. Until slice 5, admission wakes the requesting seat, which retries the stage
   with the entry id in its prompt; the go message disappears. After slice 5,
   the engine starts the stage itself.
5. When slice 3 deploys, Legatus sets `enforcement=observe` on this machine
   (it refuses nothing). After the observe period (open question 4) the
   operator switches it to `enforce`.

### 7.2 Slices

Each slice is one PR. Each lane runs only its changed test files and the
tests that depend on them, with isolated `HOME`, `XDG_CONFIG_HOME`, `TMPDIR`
and `LLV_STATE_DIR`, through `scripts/gate-slot.sh`; full types and the full
suite run once per batch at publication (rules of this machine and
AGENTS.md). Engine choice follows the operator's standing preferences: UI on
Claude Opus, backend on Codex. "WORK" is the estimated check time each slice
will request; "lane" is builder plus one review and one fix.

**S1. Store, route and tools (no enforcement, no UI).**
New `src/lib/workQueue/store.ts` (schema, transitions, compare-and-set,
order, ETA, retention), `src/app/api/work-queue/route.ts`; tool registration
in `src/lib/mcp/server.ts` (`MCP_TOOL_NAMES` at `:103`, `MUTATING_MCP_TOOL_NAMES`
at `:185`, descriptions, schemas), bindings in `src/lib/mcp/bindings.ts`, the
member fence's closed tool vocabulary `PROJECT_TOOLS` in
`src/lib/mcp/workspaceFence.ts:47`.
Tests: new `src/lib/workQueue/store.test.ts` (every transition, refused
compare-and-set, FIFO and class order, reorder midpoint, ETA with one and two
lanes, reopen after close keeps everything, expiry on read), new
`src/app/api/work-queue/route.test.ts` (stage limited to its stage, seat to its
project, Legatus to reachable projects, operator settings, manifest copy and
SHA mismatch, redaction of unreachable projects); dependent
`src/lib/mcp/server.test.ts`, `src/lib/mcp/schemaParity.test.ts`,
`src/lib/mcp/toolAllowlist.test.ts`, `src/lib/mcp/workspaceFence.test.ts`,
`src/lib/mcp/inputLimits.test.ts`. Size M. Lane ≈ 4 h, WORK ≈ 15 min.

**S2. Wakes.**
`work-queue` agenda kind and wake reason (`src/lib/monitor/types.ts`,
`seatAgenda.ts`, `seatTick.ts`), new `src/lib/workQueue/agenda.ts`, the call in the seat tick check
(`seatTickController.ts`), the Legatus queue block. Tests: new
`src/lib/workQueue/agenda.test.ts` (cursor replay after a crash between
writes, targets per event, urgent incident); dependent
`src/lib/monitor/seatTickController.agenda.test.ts`,
`src/lib/monitor/legatusTick.test.ts`, `src/lib/monitor/seatTick.test.ts`.
Size M. Lane ≈ 3 h, WORK ≈ 10 min.

**S3. Admission binding, observe and enforce.**
`scripts/gate-slot.sh` (`--work-bind`, deadline, exit to release),
`scripts/cpu-admission.ts` (`--work-bind`, claim re-read, release write), new
`src/lib/workQueue/caller.ts`, `scripts/owned-runner.ts` (direct path),
`scripts/gate-wait.ts` (run id to the child), the reconciler's ticket audit,
the AGENTS.md paragraph on `gate-slot`. Tests: new
`scripts/gate-slot.workAdmission.test.ts` (agent with and without an entry,
`env -i` caller caught by its scope, unmanaged allow and refuse, expiry while
waiting for a slot, deadline capped at `ends_by`, refusal leaves no ticket and
no unit, recorder terminal `not-started`), new
`src/lib/workQueue/caller.test.ts`; dependent `scripts/gate-slot.test.ts`,
`scripts/gate-slot.queue.test.ts`, `scripts/gate-wait.test.ts`,
`scripts/owned-runner.gate.test.ts`, `scripts/owned-runner.direct.test.ts`,
`src/lib/runtime/cpuAdmission.test.ts`. These are gate-harness files, so the
publication reserves its larger test budget. Size L. Lane ≈ 6 h, WORK ≈ 25 min.

**S4. The `work` hold and its flag.**
Files in §4.1, the tick input builder and `seatTickReminders.ts`. Tests:
`src/lib/tasks/taskHold.test.ts`, `src/lib/mcp/taskDetails.integration.test.ts`
(hold written through the tool; replace with the hold test that owns
`update_task` holds if the builder finds a closer one),
`src/lib/monitor/seatTick.test.ts` (flag and rank). Size M. Lane ≈ 3 h,
WORK ≈ 10 min.

**S5. The engine starts admitted stages and settles their entries.**
`ports.workAdmissionHold` and settlement in `src/lib/pipelines/engine.ts`,
launch binding (registry digest and scope into the entry), the brief line.
Tests: new `src/lib/pipelines/engine.workAdmission.test.ts` (held while
queued with the position in `stateDetail`, started on admission, bound at
launch, settled on attempt end with run receipts, stage without entry
unaffected); dependent `src/lib/pipelines/engine.cpuQueue.test.ts`,
`src/lib/pipelines/engine.cpuAdmissionPolling.test.ts`. Size L. Lane ≈ 6 h,
WORK ≈ 20 min.

**S6. Automatic admission, conditions and publication entries.**
S6a: new `src/lib/workQueue/conditions.ts` and `controller.ts`, the thermal
port (446aa35e's policy reader, or the governor's gauge until then). Tests:
new `conditions.test.ts`, `controller.test.ts`. Size M. Lane ≈ 4 h, WORK ≈
10 min. S6b: the publication enqueues itself before the push in
`src/lib/pipelines/git.ts` and binds by its launch proof. Tests:
`src/lib/pipelines/git.test.ts`, `scripts/local-gate.publication.test.ts`.
Size M; `git.ts` carries the 25-minute publication budget. Lane ≈ 4 h, WORK ≈
30 min.

**S7. The operator's view.**
The closed row and list in `LegatusSeatLines`, the phone card, the hold line
on task cards, en and uk strings. Tests:
`src/components/legatus/LegatusScreen.dom.test.tsx`, a new `describe` in
`src/components/kanban/kanbanBoard.browser.test.tsx` and in the phone driver.
A visual critic stage with a fail edge to a UI fix stage. Size M. Lane ≈ 5 h
with the critic, WORK ≈ 45 min (the board driver takes about 40 minutes per
run from a stage).

Order: S1 → S2 → S3 (observe) → S4 → S5 → S6a → S6b. S7 needs only S1's route
and can run beside S3. Following the batch rule of this machine, S1 and S2
publish as one batch, S3 and S4 as the next.

## Validation against the requirement

| Requirement (078ae609) | Met by |
|---|---|
| Durable entry with project, lane/task, stage/attempt, manifest ref and sha, estimate and limit, class, requested-at, status, go time, receipt | §1.2 schema; manifest copied into evidence; receipt §1.5 |
| Seats enqueue; Legatus reorders, admits, cancels; stages confirm start and receipt; reads for everyone | §2 |
| `gate-slot --record` refuses without an admitted entry for that lane and attempt; the entry expires at its limit | §3.2, §3.3; deadline capped at `ends_by`, expiry §1.3 |
| A hold waiting for WORK names its entry; one without is flagged | §4 |
| Legatus's tick shows the head and stale entries; the operator sees the queue | §5.2, §5.4 |
| Survives restart, compaction and rotation; delivery order independent of message lag | §1.1 storage; transitions ordered by revision; wakes carry ids and readers read state (§5.1); the engine starts stages on admission (§5.3) |
| Acceptance: rotation or compaction loses nothing | nothing lives in a conversation |
| Acceptance: a seat sees position and ETA | `work_queue`, lane `stateDetail`, card hold line |
| Acceptance: `gate-slot` without admission is refused | `enforce` (S3); `observe` first by design |
| Acceptance: the operator sees the queue | S7 |
| 0a00057f item 3: stages cannot start `gate-slot` without an admitted slot | §3 |
| 446aa35e: thresholds per machine feed admission and stop receipts | §6 |

## Deferred — not currently justified

- **A trigger in `admission.sqlite` refusing tickets from older helpers.** It
  would also refuse publications that run older lane hooks (§3.7). Revisit if
  the observe log shows unadmitted runs from older helpers after S6b.
- **A kernel fence for heavy work outside `gate-slot`** (a reduced CPU quota
  for agent scopes without an entry). 0a00057f lists such runs (a database
  dump, a history search) by another project; `gate-slot` cannot see them.
  Revisit when the observe log or Legatus reports them after S3.
- **Binding `checks.sqlite` permits to entries** (a `bun test` started outside
  `gate-slot`). Same trigger.
- **Stopping the runs of a cancelled running entry** (`revoke`). Runs already
  end by `ends_by`; Legatus asks the owner today.
- **Applying `cpu_set` to the gate unit as `AllowedCPUs`.** Manifests apply
  their CPU list today; the entry records it for the `cpu-set` condition.
- **Per-project fairness inside a class.** No starvation is recorded that a
  reorder by Legatus did not fix.
- **Operator actions in the interface** (admit, move, cancel), if open
  question 6 is answered "read-only".
- **Lane templates that enqueue heavy stages automatically** from a builder's
  manifest. Needs S5 in use first.
- **A view of every linked machine's queue in Legatus.** Each machine keeps
  its own queue; Legatus reads this one.
- **Batch entries for c66c3532.** A merger is a launch and uses kind
  `launch` until batch lanes exist.

## Open questions for the operator

1. **Who gives the go by default?** `auto`: Delegatus admits the head when
   the conditions pass; Legatus reorders, cancels and admits out of order.
   `manual`: every start waits for Legatus or you. *Recommendation:* `manual`
   until S6a ships, then `auto` on every machine, because 0a00057f asks for
   heavy runs without any manual go.
2. **Heavy commands from processes Delegatus did not launch** (your terminal,
   a timer): allow and record, or refuse? *Recommendation:* allow and record;
   the queue shows them as occupying the machine. Every agent without an entry
   is refused regardless, including an agent you talk to directly; with
   automatic admission its request starts at once when the machine is free.
3. **How many windows at once on this machine?** One, or two with disjoint CPU
   sets. *Recommendation:* one, adjustable per machine, which matches the load
   cap this machine keeps while you work.
4. **When does this machine switch from observe to enforce?**
   *Recommendation:* 48 hours after S3 deploys, if Legatus reports no
   unadmitted run it cannot explain.
5. **Who may mark a request `incident` or `operator-request`?**
   *Recommendation:* any seat, with a reason shown in the queue; Legatus and
   you can lower it.
6. **Should the interface let you act on the queue in the first version?**
   *Recommendation:* read-only first (S7), actions through Legatus; add buttons
   later if you find yourself asking for them.
7. **Other installations:** on by default for every installation (0a00057f)?
   *Recommendation:* on everywhere with `mode=auto` and `enforcement=observe`
   after S6a; `enforce` stays a per-machine switch until this machine has run
   a week enforced without a false refusal.

## Slice list

| Slice | What | Size | Lane | WORK | Depends on |
|---|---|---|---|---|---|
| S1 | Store, route, `work_queue` / `work_queue_request` / `work_queue_decide` | M | ≈ 4 h | ≈ 15 min | — |
| S2 | `work-queue` wakes for seats and Legatus, queue block in Legatus's wake | M | ≈ 3 h | ≈ 10 min | S1 |
| S3 | `gate-slot` and owned-runner binding, observe and enforce, ticket audit | L | ≈ 6 h | ≈ 25 min | S1 |
| S4 | `work` hold kind, validation, tick flag | M | ≈ 3 h | ≈ 10 min | S1 |
| S5 | Engine holds and starts admitted stages, settles entries | L | ≈ 6 h | ≈ 20 min | S1, S3 |
| S6a | Conditions, thermal port, automatic admission | M | ≈ 4 h | ≈ 10 min | S1, S2 |
| S6b | Publication entries | M | ≈ 4 h | ≈ 30 min | S3, S5 |
| S7 | Legatus screen row, phone card, card hold line (en, uk) | M | ≈ 5 h | ≈ 45 min | S1 |

Total about 35 hours of lane time and about 2 h 45 min of WORK, in four
batches: S1+S2, S3+S4+S7, S5+S6a, S6b.
