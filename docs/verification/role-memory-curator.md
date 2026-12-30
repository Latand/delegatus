# Role memory curator timer

## Diagnosis for the pull request

The reproduction uses synthetic role-memory rows in isolated state. It does not classify individual production passes. Before this change, `curationStatus` selected a pass whenever active rules satisfied any of `!lastAt`, pressure, ten new lessons, or six elapsed hours. `claimPass` independently imposed only a 30-minute claim cooldown. A scope at least 90% full with one unseen rule therefore remained immediately due after a failed or successful no-op pass, and could claim again after 30 minutes. In the reproduction, the first pass takes the initial branch; subsequent passes take the pressure branch while the elapsed-time branch is false.

Pressure survives because ending a curator turn only settles its pass and advances `lastAt`. `applyCuration` stamps `curatedAt` on rules in the submitted scope orders. A failed turn, a successful turn that submits no scope changes, a partially processed scope, or rules added after a submitted scope leave unseen rules. As long as that scope remains at least 90% full, pressure stays true. The existing pressure regression on the base explicitly expected the restarted process to report `due: true` and another claim after the cooldown.

Every trigger now waits for the configured interval after the later persisted claim/end time. The claim transaction repeats that bound against the current project row, including aliased project history. Failure and no-op completion consume the interval, apart from the two short retries under “How a pass ends”; a restart cannot reset it. New lessons and pressure remain diagnostic facts and obey the same interval. There is no claim of a performance improvement.

## Behavior

The curator has an independent per-project `curation` block in `seat_tick_settings`: enabled by default, six hours by default, bounded to 1–168 whole hours. Its controls appear immediately after board maintenance in the existing tick panel. Both controls save through the same request as the rest of the panel. Last-run time, state, result counts and the conversation link come from persisted curation records. Turning wakes or role memory off also pauses curation.

## How a pass ends

Each pass records what its own tools did: the first answered read, the scopes its first list assigned, the scopes it read to the end with their revisions, refused edits and failed reads. A claim creates the empty record, so a pass claimed by an earlier release keeps that release's reading. `judgePass` (`src/lib/memory/curation/outcome.ts`) decides the end from this record and from the committed scope checkpoints:

| Outcome | Evidence | Stored state |
| --- | --- | --- |
| `changed` | every assigned scope is finished and a call changed rules | `succeeded` |
| `reviewed` | every assigned scope is finished and nothing changed | `succeeded` |
| `unread` | the agent existed and no read was answered, or the list was answered, a read failed, and no rule was read or changed | `failed` |
| `partial` | rules were read, or no read failed, and an assigned scope is still open | `partial` |
| `not-started` | no agent existed | `failed` |

An assigned scope is finished when this pass committed it, or read it to the end without a refused edit. A scope over its bound needs a commit. A small tidy scope that was read to the end is therefore a finished review. A turn cut short (`timed-out`, `host-died`, `turn-error`, `abandoned`) may have died between a read and its judgement, so there only a commit finishes a scope; a scope it had only read stays open and out of the checkpoint. A turn cut short after its last commit leaves the pass finished, unless import, decision or archive work with its own accounting was still open.

A `changed`, `reviewed` or `partial` pass whose turn ended by itself has reviewed the operator decisions it read, whether or not a rule scope is still open, and later passes are not offered them again. When it reviewed its whole batch and nothing more waits, the decision cursor moves to its claim. A turn cut short has reviewed only the decisions it turned into rules.

`unread` and `partial` passes run again 15 minutes after the first and 30 minutes after the second such end in a row. The third waits for the ordinary interval. A launch that fails during a retry spends that retry. The next pass takes over the checkpoint: scopes that were finished and have an unchanged revision are not assigned again. An `unread` or `partial` pass keeps the cause of its last failed read; the panel, the tool answer and the seat notice show it.

Two different passes in a row that fail the same scope, or the project's passes as a whole, raise one `curator-failing` signal in that project's seat tick. When the same thing works again the seat gets one `curator-recovered` signal, provided the first one was delivered. A delivered wake acknowledges each, for that seat's project only. A scope that every project reads keeps the seat of the project whose pass opened the episode until its recovery is acknowledged, whichever project hosts the later passes. Scopes of one episode that recover in different passes are reported separately. A missing account keeps its own notice, and a pass lost with its host opens none.

The service project cannot host a pass: it has no board for the hidden run task, and only the Legatus role may start there. Every other project's pass carries its scopes, as it carries `role:*:<role>`, and the finished pass is recorded as the service project's last pass too.

A sweep can run after the curator has finished. If the turn limit has
elapsed, use the terminal record for that conversation and launch to
determine whether it ended between launch and the deadline, inclusive.
The ordinary evidence checks still apply. A previous admission guard
cannot authorize another write after the deadline. A fresh check or the
next sweep settles the pass without starting it again.

## What the scope list reads

The list a pass opens with used to build the whole curator view of the project: every history entry of every scope, in turns of at most 16 entries. Each turn then waited behind the Viewer's other work, so the read's length was the number of turns times that wait. `scopeInventory` (`src/lib/memory/roleViewSource.ts`) reads one scope in one transaction instead: its row, its active rules, the count of left rules from the `role_memory_panel_left` index, and the budget archives. It opens the scope's history only when an operator correction was already reviewed and could be waiting again, and it never reads an undo payload (`u:` rows). A write to one scope no longer restarts the read of the others. The read of a single scope still needs its history; its turns now end after 12 ms instead of 16 entries.

Measured on 24 December 2026 on a private copy of live rows (32,733 rule and scope rows, 69,456 history rows, an 844 MB file), with the caches emptied before each read. “Loaded” runs eight other tasks that each hold the serving loop for 4 ms between turns.

| Read | Before | After |
| --- | --- | --- |
| Scope list, project A, 30 scopes, idle | 0.72 s | 0.22 s |
| Scope list, project B, 30 scopes, idle | 0.39 s | 0.20 s |
| Scope list, project A, loaded | 64.3 s | 0.64 s |
| One scope's first page, project A, loaded: median and longest | 6.1 s, 15.6 s | 2.7 s, 8.4 s |

Both versions gave the same scopes, counts and review order for both projects. Idle, one scope's first page stayed at 0.4–0.7 s median.

The set of active rules (1,603 rules with their texts and scopes) was identical before the change, after a pass under it, after a pass by the previous production release on the same rows, and after returning to the change.

## Contract paths checked

The stored block follows the settings normalizer, effective defaults, expiry reset, writes to other blocks, HTTP change parsing, MCP input schema and binding, and client draft/save/rollback. Maintenance and curator read-only MCP callers cannot use the new block to mutate scheduling. Runtime admission reads the chosen host project's switch again after liveness and at deferred spawn/recovery fences. The small admission edit is separate from the concurrent lane's registry snapshot changes; the launch edit is separate from the concurrent card-free system-run change.

Compact MCP reads omit untouched curator defaults to preserve the existing answer budget; `verbose: true` includes them. Configured timers, run results and errors are included in compact reads.

The panel reads the latest completed pass separately from a live pass without materializing every retained pass. A live pass has its own start-time row and conversation link; the previous completed result remains under “Last run.” Its operation is registered as `memory.curation-panel`. English and Ukrainian share the existing timer controls and layout.

## Verification

The original-base negative control at `de3b2e2c5` reports `due: true` at 31 minutes after a successful no-op pass, with zero new lessons. The fixed test refuses that claim and verifies the interval boundary in a restarted process. Failed-pass restart, disabled-timer restart, twelve-hour restart, deferred-launch revocation, result counts, HTTP/MCP parity, schema parity and panel DOM cases also pass.

Typecheck passes on the tree merged with `32e5a6e91824659604d54ac00dce19977f666c0e`. The full touched-tests comparator reports zero new failures; existing route/binding assertions reproduce on the base or are classified as flaky by its retries. All checks run in a scratch source export with frozen dependencies and private HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR. The Viewer control URL points to a closed port. `GATE_SLOT` names the installed gate wrapper.

```sh
bash "$GATE_SLOT" bun node_modules/typescript/bin/tsc --noEmit
bash "$GATE_SLOT" bun scripts/local-gate-tests.ts --base 32e5a6e91824659604d54ac00dce19977f666c0e \
  src/app/api/monitor/seat-tick/settings/route.test.ts \
  src/components/orchestrator/SeatTickChip.dom.test.tsx \
  src/lib/mcp/bindings.test.ts \
  src/lib/mcp/schemaParity.test.ts \
  src/lib/mcp/server.test.ts \
  src/lib/mcp/toolAllowlist.service.test.ts \
  src/lib/mcp/toolAllowlist.test.ts \
  src/lib/memory/curation/curation.test.ts \
  src/lib/monitor/seatTickSettings.sqlite.test.ts \
  src/lib/monitor/seatTickSettings.test.ts \
  src/lib/viewerLoopMonitor.test.ts
```

The existing kanban driver case `role memory curator in the seat tick panel` passes 444 expect calls across 72 frames: 1440×900, 1000×700 and 390×844, all six states, English and Ukrainian, light and dark. Every frame was visually inspected; each reading fits and records no page errors. Its record is `evidence/role-memory-curator/rendered.json`; frames stay in `.artifacts/role-memory-curator/panel/` for local review. Set `LLV_KANBAN_BROWSER_TEST=1` and `CHROME_BIN`, then run that driver by path with `--test-name-pattern "curation status and controls fit"` through the same wrapper. Chromium needs a short temporary path; this run used an owned cache temp directory.

The implementation commit passed the enabled pre-commit whitespace, privacy and lint hooks. Publication belongs to the pipeline.
