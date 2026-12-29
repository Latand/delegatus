# Board cold load: a board-sized summary

**Operator requirement, 1 December 2026 (paraphrase), marked priority.** The operator asked what had happened to the board's cold load. Opening the board from the phone took one to two minutes. The work-machine operator terminal recorded the request together with a measurement. It read the requirement as follows. The summary carries only what the board draws: open tasks, tasks finished in about the last two days, and the fields a card face needs. Task details, assignments and admissions load when a card opens. Lanes become compact rows. Older finished tasks page in. The terminal set two targets: a cold summary under 1 MB and a first phone screen under 5 s, measured before and after on the same data. Source: the board task «Холодне завантаження дошки: зведення до 1 МБ, телефон до 5 с» and its pinned specification. Related work: the main-thread design (#4651, merged, [board-main-thread.md](board-main-thread.md)) and the saved first screen (#4444, an open PR).

**Decision.** In one build stage, the operator summary (`GET /api/files?view=summary`) becomes a board-sized projection of the same record types. It carries the tasks the board can draw and the lanes those tasks reference. Task and lane records keep their types. Fields that no card face reads are absent, and long free text is clipped to 600 characters. Every record that was cut carries an explicit marker. A card that opens reads its full task and lane through the existing `/api/tasks` and `/api/pipelines/:id` routes. Finished tasks past the board's retention window leave the summary. They page into the hidden tray and the phone's hidden sheet, which are their only readers today. A per-project count stands in for the omitted rows. On the work install's data, the model of these rules predicts **61.2 MB → about 8.1 MB decoded and 15.8 MB → about 1.56 MB gzip**. The phone's saved catalog starts working at that size: its 24 MB cap has refused every save on this install. The [measurement procedure](#measurement-before-and-after) decides whether the first phone screen meets 5 s. Strict "under 1 MB" needs compact card rows and a rewiring of the board model. That is a second slice, listed under [Deferred](#deferred--not-currently-justified) with its numbers. The [interpretation note](#the-1-mb-target) explains why this stage stops here.

## What the summary holds today

**Observation, 1 December 2026, about 18:15 Kyiv time.** The work install keeps its last operator summary in `board-summary-bootstrap.bin` in its state directory (`src/lib/scanner/summaryBootstrap.ts`). That artifact was copied read-only into stage scratch and split at its manifest. Body: 61,171,147 bytes; gzip in the artifact: 15,901,507 bytes. This was the same day as the operator's figures (58.3 MB / 15.2 MB). Byte counts below are compact UTF-8 JSON of each subtree.

| Part | Rows | MB | Largest members (MB) |
|---|---:|---:|---|
| tasks | 6,922 (5,693 done, 699 assigned, 433 inbox, 97 blocked) | 35.30 | details 12.21 · assignments 9.06 · text 3.16 · doneAdmissions 2.78 · note 0.92 · sync 0.86 · summary 0.74 · accounting 0.48 |
| pipelines | 253 (136 completed, 60 needs_decision, 50 paused, 7 running) | 20.52 | stages 7.52 (of which `effectiveRole.promptScaffold` 6.93) · runs 8.87 (attempt `accounting.spans` 2.73, `report` 2.21, `verdict` 0.83, `definition.prompt` 0.78, `publicationRepair` 0.75, `error` 0.40) · delivery 1.50 (`journal` 1.01, `operation` 0.42) · stageReports 1.16 · spec 0.57 |
| launchRoutes | 27,753 | 2.69 | only 829 resolve to a conversation in `files` |
| files | 1,057 conversations | 2.33 | no member above 0.25 MB |
| workLinks | 249 lanes, 534 tasks | 0.31 | |
| everything else | | 0.03 | |

Other facts from the same copy that shape the design:

- The board keeps a finished task on its columns for `DONE_TASK_BOARD_RETENTION_MS` = **3 days** (`src/lib/tasks/boardVisibility.ts:5`). The brief's "about two days" would hide cards the board draws today, so this design keeps the board's own constant. Done tasks within 24/48/72/168 h: 129/228/293/597.
- An expired finished task stays on the board only when `groupHideState` resurfaces it. That happens when it holds the seat, when a member asks a decision after expiry, or when it gains an assignment absent from `doneAdmissions` (`boardVisibility.ts:58-71`, `src/lib/tasks/groupHide.ts:139`). Every other expired task falls into the board model's `offBoard` list (`src/components/kanban/kanbanModel.ts:1094`). That list is all the desktop hidden tray (`HiddenTray.tsx:65`) and the phone's hidden sheet (`MobileKanban.tsx:1178`) read for those tasks. No search reaches them today: `cardMatches` filters drawn cards only (`kanbanModel.ts:481`, `:1039`).
- Board-visible tasks hold 9,747 assignment rows. Only 789 resolve to a conversation in `files`. The other assignment rows sit on 235 tasks with ten or more rows each, mostly the service-launch tasks; one of them has 854.
- Cards start closed (`src/components/kanban/cardOpenDefault.ts`). Opening one card is a single user act, so a per-card full read costs one request.
- JSON.parse on this machine (i9-12900K, Node 22.16, load average about 10.5, median of five) takes 142 ms for the 58 M-character body and 15 ms for the predicted 7.5 M-character body. Parse is a small share of the phone's minute. The larger costs are the 15 MB transfer, a server read the terminal timed at 12–28 s, and board derivation over 6,922 tasks (#4651 measured derivation growing with hidden history). A fourth cost is the saved catalog: `FILES_SNAPSHOT_MAX_BYTES` is 24 MB (`src/lib/client/filesSnapshotStore.ts:23`), so this install's body has never been saved and every phone cold start waits for the network.

## Every consumer of the summary

"Summary" here means the operator representation built by `buildFilesResponse` (`src/app/api/files/response.ts:1056`) through `projectionFor` with `summary = true` (`src/app/api/files/operatorProjection.ts`), including its saved artifact and its protocol-2 deltas.

| Consumer | Where it reads | What it reads from tasks and lanes | How it moves |
|---|---|---|---|
| Desktop board | `useFiles` → `ProjectDashboard` → `buildKanbanModel`, `overviewBands`, `KanbanCard`, `PipelineSection`, `taskChronology` | Card face: text, status, colour, icon, priority, progress, hold, steps, note, summary, groupHidden, board, assignments (identity, state, at, launchId, clientAttemptId, error), doneAt, doneAdmissions (resurfacing). Lanes: state, cursor, taskIds, stages (kind, role), every attempt's state, times and identity, the latest attempt's report and verdict, the latest stage report per stage, `definition.runtime` | Reads the board projection unchanged. The rules below keep every field a closed card reads. Opening a card reads full records, see [Card open](#card-open) |
| Phone board | `MobileKanban`, `overviewPhone`, `MobileFocusView` over the same `FilesData` | Same card fields | Same as desktop |
| Card open | Desktop expanded card (`KanbanCard.tsx:748-842`), `TaskSheet`, phone `MobileTaskScreen` (`:638`, `:1286`, `:1361`) | `details`, full note and summary, every attempt's findings and report, stage prompts | Lazy full reads, merged by revision |
| Details editor | `KanbanBoard.tsx:1154` `startEdit` seeds the draft from `task.details`. `saveText` (`:1181`) compares against it | `details` | Editing waits for the full record. Without that, the draft would start empty, see [Must not break](#what-the-build-must-not-break) |
| Stage prompt editor | `StagePlaceholderPane.tsx:122-220`, `stageDrafts.ts:170-206` build the new prompt from `stage.prompt` | `stage.prompt` | Editable stages retain their words for older tabs. The current editor, its preview and the menu's Edit wait for the full lane. See [Compact lane rows](#compact-lane-rows) |
| Hidden tray and phone hidden sheet | `model.offBoard`, `hiddenCount` (`KanbanBoard.tsx:2823`) | Title, status, revision of expired tasks | Carried rows plus server pages of older tasks, see [Paging](#paging-older-finished-tasks) |
| Board search | `cardMatches` over `searchText` (title, description, hold, steps, member titles, lane task) | Drawn cards only | No change. Every input field stays in the projection |
| Needs-you and attention (browser) | `Viewer.tsx:1139` `buildNeedsYouQueue` | Lanes' latest attempts, needs_decision report summary, findings, task prototype reviews and assignments | Unchanged inputs; clip cap matches the queue's own caps |
| Deep links and notices | `Viewer.tsx:739` (`#task` link), `:1122` (blocker names), `:1512` (notice titles), `overviewScreenProject` (`:389`, `:446`) | A task by id | Tasks named by notices and seat decisions are always carried. A task link or a restored phone screen with an uncarried id reads it with `/api/tasks?id=`, see [Card open](#card-open). Its notice shares one column with the release notice, under it, so neither covers the other. On a desktop the column floats under the top bar. On a phone it stands in the page above the top bar and pushes the screen down, so it never covers the column tabs |
| Timeline | `projectTaskTimelines` (`src/lib/board/taskTimeline.ts:154`) | Attempts' state, times, conversation, role and `definition.role.roleId` of lanes of active tasks | Attempt skeletons keep these fields. Settled tasks contribute no rows already |
| Seat tick sources | `operatorSeatAgenda` (`operatorProjection.ts:883`) → `seatAgendaInWorker` over `operatorBoardBody()`; `src/lib/monitor/seatTickSources.ts:893` | Open tasks and lanes of one project, latest needs_decision `report.summary` (`seatAgenda.ts:70`) | Reads the board projection. Every task it resolves (bound to an open lane, holding the seat, open) is carried |
| Needs-you read, reconciliation, MCP needs-you answers | `operatorBoardRepresentation` → `readNeedsYou` (`src/lib/attention/needsYouRead.ts:28`), `reconcileController.ts:75` | Same as the browser queue. Texts clipped by the queue at 600/400/160/140 characters (`needsYouProjection.ts:156-161`) | Reads the board projection. The 600-character projection clip is at or above every one of these caps, so the clipped rows match |
| Other MCP tools | `board_snapshot`, `operator_snapshot`, `list_tasks`, `get_task`, `list_pipelines`, `get_pipeline` (`src/lib/mcp/bindings.ts:6732`, `:7228`) | The completed file scan, registry and stores directly | Not consumers of `/api/files`; no change |
| Linked-install sync | `markBoardViewed` on GET and `?project=` HEAD (`operatorProjection.ts` `getFiles`, `src/lib/links/boardPresence.ts`) → sync schedule | Presence only. Remote tasks come from the local task store, carrying `machine` and `handover` | Presence calls stay. `machine` and `handover` stay on carried tasks. `sync` stamps leave the board read; nothing in the browser reads them |
| Team members | `createWorkspaceFilesResponder` → `workspaceFiles` (`src/lib/team/workspaceProjection.ts`) over the owner's representation | Allowlisted fields | The new `boardWindow` field is added to the allowlist. Its per-project counts are filtered with `keyed()` |
| Saved artifact and deltas | `writeSummaryBootstrap`/`bootstrapResponse`, `BoardEncoder`, `BoardHistory` | The body as a whole | `summaryBootstrap.ts` `VERSION` 1 → 2, so a saved 61 MB body is never served by the new build. Deltas apply to the new body unchanged |
| Browser saved catalog (#2071; #4444 builds on it) | `persistFilesSnapshot` in `src/hooks/useFiles.ts` | The body as a whole, if ≤ 24 MB | No code change. At about 8 MB the body is saved for the first time on this install |
| Candidate gates and benchmarks | `candidateStateRehearsal.ts:67`, `candidatePerformanceRun.ts:555/1011/1210`, `scripts/benchmark-viewer-workers.ts:131`, `scripts/benchmark-workspace-projection.ts:38`, `scripts/profile-reopen.ts:620` | Row counts, timings | They keep working. Their absolute figures move down; the rehearsal gains size fields, see [Measurement](#measurement-before-and-after) |

## The board projection

One function, `boardSummary(input)`, replaces `filesReadSummary` (`src/lib/filesReadSummary.ts`). It runs in `buildFilesResponse` when `view=summary`, after `finished.taskStatus`, prototype summaries and seat decisions are applied. Its input is the full in-memory objects, so it never re-parses a body. The full-catalog route (no `view`) is unchanged.

### Which tasks it carries

`retainedAt = buildTime − DONE_TASK_BOARD_RETENTION_MS`. The board's own clock can only move later, and an expired task cannot un-expire. A task carried at build time is therefore a superset of what the board can draw until the next revision.

A task is carried when any of these holds:

1. its status is not `done`;
2. it is done and `doneAt ?? updatedAt` ≥ `retainedAt`;
3. a resurfacing signal holds. That is a non-failed assignment whose admission key is missing from `doneAdmissions` (`admissionKeys`/`admissionSnapshot` in `groupHide.ts`), or a member conversation in `files` with a decision asked after expiry (`decisionAskedAt`);
4. it holds a project seat (`seatAssignment`) or `seatOnlyTask` would claim it;
5. it is bound to a carried lane that is not completed (`taskIds`, `finishesTaskIds`, `creationIntent.taskId`);
6. a carried task's `hold` or a step's `hold` names it (`kind: "task"`); a prototype review notice or a seat decision names it.

Rules 5 and 6 run once over the set from rules 1–4 and add tasks; they never iterate. The predicted set on this install is 1,546 of 6,922 tasks.

### Which lanes it carries

A lane is carried when it is not completed, when `closedAt` ≥ `retainedAt`, or when it is bound to a carried task. Prediction: 229 of 253.

### Task fields

| Field | Rule |
|---|---|
| id, project, status, statusBy, text, color, icon, priority, progress, hold, steps, note, summary, placement, pos, dueAt, dueTz, board, boardAutoHidden, boardChoice, groupHidden, prototypeReview, workLinks, machine, handover, origin, source, attachments, finding, findingKey, chosen, doneAt, createdAt, updatedAt, revision, pipelineIds | Kept. `note.text` and `summary.text` are clipped at 600 characters |
| details | Absent; `omitted.details: true` when the stored task has any |
| assignments | Pruned (below); `omitted.assignments: <count removed>`. A surface that counts assignments on a summary row adds this count (`TaskSheet.tsx`) |
| doneAdmissions | Filtered to the keys of the kept assignment rows. Resurfacing therefore compares like with like (`completion.ts:20`, `boardVisibility.ts:64`) |
| sync, accounting, dueHistory, proactive, prototypeReviewEvictions | Absent. The browser reads none of them; the timeline reads `dueHistory` only on an opened card's full record |

`revision` is the stored value (`src/lib/tasks/store.ts:324`), never recomputed. Every PATCH fence (`useTaskMutations.ts:422`, `commands.ts:714`) therefore works on a pruned row.

**Assignment pruning.** A task keeps an assignment row when any of these holds:

- its conversation id (canonical via `conversationAliases`), path or `spawn:<launchId>` resolves into `files` or a carried launch route;
- its state is not `linked` (spawning, failed, handoff, delivered);
- it is the newest row by `at`;
- it is the first row with its predicate signature: (state, has path, path starts with `spawn:`, has conversation id);
- the task is done and the row's admission key is absent from `doneAdmissions`;
- it is the seat's row;
- it names the transcript or conversation that a lane with no `taskIds` started from, which links the task to that lane (see [Card open](#card-open)).

The newest row keeps `needsYouProjection.ts:119`'s "newer work" test identical. The signature row keeps `some`/`every` predicates over states identical: `kanbanModel.ts:690`, `KanbanBoard.tsx:3037`. The optimistic hide snapshot (`useTaskMutations.ts:211`) builds its admitted set from the same kept rows, and the server writes its own snapshot from stored rows (`commands.ts:906`). Prediction: 2,310 of 9,747 rows on carried tasks.

### Lane fields

| Part | Rule |
|---|---|
| Top level | Kept except `spec`, `decisionAnswers`, `publicationRecovery`, `graphEdits`, `terminalReap`, `creationRequest`. Adds `boardRevision = pipelineRevision(stored lane)` (`src/lib/pipelines/store.ts:42`), the same value `GET /api/pipelines/:id` returns as `revision` |
| stages | Kept with `effectiveRole.promptScaffold: null` (no browser reader). `stageConfigurable` identifies stages an older tab can edit. They keep `prompt` including the wiring. Other stages use `""` until the full read |
| runs → attempts, every attempt | Skeleton: n, state, startedAt, completedAt, conversationId, agentPath, launchId, sessionId, effectiveRole (scaffold null), historical, legacyReview, suspension, error (clipped, except on the attempt the lane stands stopped on), activatedBy, launchedBy, accountId, executionRuntime, providerWait, backgroundWait, restartRecovery, `definition.{runtime, role}` |
| attempts, the latest per stage | Also `report` with status, at, result and verdict, plus `summary`. `summary` is complete when the attempt is `needs_decision`, clipped when only its verdict asks, and `null` otherwise. `provenance` is absent: only the server reads it, on the stored lane. The question line (`pipelineModel.ts:584`, `operatorAsk.ts:87`, `seatAgenda.ts:70`) therefore reads the author's whole text. Findings and `blockedReason` are clipped |
| the attempt a lane stands stopped on | `error` complete. It is the stage `laneStopKind` names, on a `needs_decision` or `needs_review` lane, at its latest operational attempt. The chronology's Details row opens that text in place with no further read (`taskChronologyModel.ts`, `TaskChronology.tsx`), the cause is usually its last line, and the stop's class is read from the producer's phrase wherever it stands in the text (`laneStop.ts`). `stateDetail`, the lane's own copy of the same words, was already carried whole |
| attempts, older | `verdict` keeps status and its `findings`/`rankedFindings` arrays at their length, with each text empty. `findingCount` (`taskChronologyModel.ts:89`) and the past-attempt rows count the same. The opened card reads the texts from the full record |
| attempts, all | `accounting` and `publicationRepair` absent (no browser reader). `verdict.frames` absent too: it lists a visual check's screenshots for the pull request, which reads the stored lane. `attempt.verdict` is dropped when `report.verdict` carries the same object, because the readers prefer the report's copy (`PipelineSection.tsx:93`) |
| delivery | `journal` absent. `operation` keeps `id`, `epoch`, `sha` and `state` (the stored record has no phase or kind) |
| stageReports | The latest entry per stage (`PipelineBlock.tsx:377`, `:727`, `:957`). `summary` is whole on the question a `needs_decision` lane waits on, `""` on any other entry that has one and `null` on an entry that has none. The report line reads the lane when it is not `null` |
| Marker | `omitted: { texts: true }` |

**Clip.** `clip(value, 600)` with the same definition as `needsYouProjection.ts:69`: `value.slice(0, 599) + "…"` when longer. Rows that need-you clips again at 400, 160 or 140 come out identical.

**Launch routes** keep the entries whose canonical target is a conversation in `files`. This is the rule `workspaceFiles` already applies to members (`workspaceProjection.ts:32`), and `resolveLaunchRoute` (`src/lib/accounts/identity.ts:229`) cannot resolve any other entry. Prediction: 829 of 27,753. **workLinks** keep carried lanes and tasks.

### What the summary says about what it left out

```ts
boardWindow: {
  retainedAt: string;                       // ISO; done tasks finished before this and not carried are omitted
  textClip: 600;
  omitted: Record<string, { tasks: number; set?: string }>; // per project, tasks not carried
}
```

`FilesResponse` and `FilesData` gain this field. `workspaceFiles` passes it with `omitted` filtered by `keyed()`. `useFiles` normalizes it beside `launchRoutes`.

`set` is a 64-bit fingerprint of the omitted tasks' ids and revisions, independent of their order. The count alone cannot say that one task left and another took its place. Every client that holds an omitted task (a paged row, an opened record, a lane's linked task) compares `set`, so it asks the server again exactly when the omitted tasks of that project changed and an update elsewhere costs no read. A body without `set` gives no such proof, and there every accepted catalog body counts as a change.

## Card open

The browser keeps one bounded map of hydrated full records in the files client cache: 32 tasks and 32 lanes, least recently used first, cleared on a scope or principal change with the rest of the cache. `FilesData.tasks`/`pipelines` returns the hydrated record in place of the projected one exactly when they agree:

- task: `full.revision === projected.revision`;
- lane: `full.revision === projected.boardRevision`.

A projected row with a newer revision displaces the hydrated one. The hook that asked for it reads again while the card is still open. Every consumer therefore sees full records for opened cards with no per-component merge: the card, `TaskSheet`, `MobileTaskScreen`, the timeline and needs-you. A record whose revision no longer matches is never shown over newer projected data.

- `useTaskRecord(id, wanted)` reads `GET /api/tasks?id=<id>`. That is the existing list route with one new repeatable `id` parameter. An id is compared exactly as the store holds it, surrounding whitespace included, so a legacy id and its trimmed sibling stay two tasks; only an empty id is refused. It applies the same workspace filter, `projectTaskPipelineIds` and prototype summaries, and strips prototype reviews for agent callers (`src/app/api/tasks/route.ts:37-61`). The lanes behind `pipelineIds` are filtered by the caller's workspace scope once, before both the id projection and `workLinks`, on the keyed, paged and plain list reads alike: a lane reaches a task by id alone and keeps naming it after the task moves to another project, so a member's answer names only the lanes that member reads.
- `usePipelineFullRecord(id, wanted)` reads the existing `GET /api/pipelines/:id` (`src/app/api/pipelines/[id]/route.ts:71-96`).
- Wanted means: a desktop card is expanded, `TaskSheet` is open, `MobileTaskScreen` is mounted, the details editor is starting, a `#task` link names an uncarried task, or a restored phone screen names one. For a lane, the card holding it is open, or its stage popover or prompt editor is open.
- The Details row draws when `task.details` is non-empty or `task.omitted?.details` is set, using the existing toggle. Until the record arrives, the row's body shows the existing loading treatment and the edit control is disabled. `startEdit("details")` seeds from the hydrated record only.
- A task read that fails leaves the projected card as it is. The Details body says the read failed, using the existing error line. No new surface is added. The full read of a carried task or lane runs under the same 20 s deadline as every other task read (`src/hooks/boundedRead.ts`), headers and body: an unanswered request ends as a failed read, and Retry sends a new one.
- A full answer at another revision than the row's is a read that succeeded: the task or the lane changed after the summary was built, or the catalog moved while the answer was out. It is never drawn over the row and never shown as a failed read. The surface keeps its loading line, the answer asks the catalog to refresh once (`requestFilesRefresh`, one request per read however many surfaces share it), and the row the catalog brings reads again under its own revision. Only a catalog that has not moved within the same 20 s ends the wait as a failed read; Retry then reads the record and asks the catalog again.
- A `#task` link to an uncarried task inserts the returned row into the hydrated map. The read model treats such a row as carried for that document, so the link lands on the hidden tray row the full catalog would have produced.
- A task link inside a conversation (`llv:mcp-navigate`) names its task by the id exactly as the link carries it. A carried task with that id opens as before. An id the catalog lacks goes to the same reader (`onOpenTaskLink` in `ProjectDashboard.tsx`, `conversationTaskLink` in `Viewer.tsx`) before any other lookup, because a summary may have left that very task out: the shell's link notice shows the read, Retry after a refusal and the gone line with Close, and when the record lands the link is sent again, so the dashboard opens the task as it opens a carried one, on the phone as its screen over the conversation and on the desktop in its owning project. The trimmed id, which links written before ids were compared exactly rely on, is tried only after the server answered that the exact id is no task: it opens from the catalog when it is carried and is read like the first otherwise. A refused read, an unanswered one and one a newer reader replaced say nothing about the task, so none of them moves the link on to the trimmed id; each keeps Retry for the id it asked. A task the server does answer, in a project this reader's catalog does not show, is a task all the same: the read ends `withheld` in the client cache (`readTaskRecord` in `useFiles.ts`), every surface reads it as missing, and the link stops on its gone line without trying the trimmed id (`absent` of `useTaskRecord` is true only for the server's own answer that the id is no task). A catalog without `boardWindow` leaves nothing out, so there the reader declines the link and the dashboard looks the trimmed id up in the catalog at once, as before.
- One link is looked up at a time, and the newest place the operator asked to go stands. The request belongs to the reader, the project and the phone screen it was made on; when any of them changes, a late answer opens nothing. On the desktop it is also retired by whatever the operator does next: opening a card, a lane or a conversation on the board (`onUserNavigate`), a requested focus, a change of address (`hashchange`) and Back or Forward. The notice leaves with the link at once, without waiting for the read, and the read's answer is dropped with it (`TaskLinkRead` is mounted for one link). A conversation's link in turn replaces a `#task` link still standing under the notice, and a `#task` link still being read is retired by the same board navigation and requested focus (`cancelPendingIntent` in `Viewer.tsx`), so its late answer opens nothing either.
- A link that names a task the board draws no card of lands on that task's row of the Hidden tray (`landOnTask` in `KanbanBoard.tsx`): a finished task past its retention, a task taken off the board and a task whose group is hidden. The tray opens under the control that leads to it with the keyboard on that row's Show. The link writes nothing: the stored `board` preference, the stored group hide and the browser's stored pins stay as they were, and Show on the row is the operator's own step, by the read described under [Paging older finished tasks](#paging-older-finished-tasks) for a task past its retention. A `#task` link to a task of the project already on screen is handed to its dashboard at once (`TASK_FOCUS_EVENT`).
- An inserted row has no revision in the catalog, so a changed catalog asks the server about it once more instead of dropping it. One check runs per row at a time and an update that arrives during a check asks for one more after it. A replacement revision replaces the row and an answer without the task or a 401, 403 or 404 evicts it. A failed check leaves the row while its project's `set` still stands, and evicts it once the `set` has moved.
- An inserted row and its links are drawn only while the project's `set` is the one its last answer was read under. The publish of a catalog that replaces the `set` already leaves them out of every scope, and they return only when a current read confirms the same record. A check that is slow, refused or unanswered exposes neither meanwhile. A catalog that sends no `set` fences the row on every accepted body, and a confirmed write that moves the task to another project asks about it there.
- A first read by id is shared by every caller and survives catalog updates. Its answer is drawn only if the project's `set` is the one the read left under. Otherwise the server is asked again before anything is drawn, at most three times in all, and a read that fails draws nothing.
- A saved edit updates the inserted row from the PATCH answer, with its assignment history and links kept. An older answer still in flight cannot undo it.
- The keyed and paged `/api/tasks` reads carry `workLinks`, the resolved PR and issue links of exactly the tasks they answer, so an older task opened by id shows its attached work. A lane contributes links only when the caller can read that lane's project, because a lane keeps naming a task after the task moves to another project. The client holds the links beside the inserted row until the catalog carries the task, and the publish that draws the row carries them in every scope. A link edit (`PATCH /api/tasks/:id` with `attachLinks` or `detachLinks`) reads the same scoped lanes for its repository inference, its automatic-link refusal and the `workLinks` it answers with, so an editor never receives, and is never refused over, a link that comes from a lane outside their projects.
- The stages window never waits on the full lane. The summary has the stages, attempts and conversation references, so the tab strip and the open stage's conversation stay mounted while the lane read is slow or refused; prompt previews, stage drafts and report bodies carry their own loader and retry.
- The phone lane menu lists the tasks its lane names (`taskIds`) that the summary left out through a bounded keyed read (`useTasksByIds`, at most 50 ids a request), so a completed lane keeps its Linked tasks entry and the normal task opener. An answer belongs to one opening of one lane: closing the menu, another lane or project, another id list, another reader or a moved `set` ends it, also while the menu stays open. The ids are read again and no earlier row is drawn or opens meanwhile. Until an answer lands, and after a refused read, the entry counts the tasks the lane names.
- A lane that names no task (`taskIds` empty, as lanes created before explicit task ids are) is linked to tasks by its own conversations: the transcript and conversation it started from, its attempts and their review flows (`pipelineLinkedTasks`). The summary keeps that relationship in two ways. A carried task keeps every assignment row that names one of those conversations, so the menu's own match over the board still finds it. A task the summary left out is named on the lane as `boardLinkedTaskIds`, a map from the task's project to its ids, and the menu reads those through the same keyed read. A member's catalog keeps only the projects that member reads (`workspaceProjection.ts`), and the keyed route applies its own scope to every id. The ids a lane names itself come first: a lane with `taskIds` gets no such map and lists those tasks alone.

## Compact lane rows

The compact row leaves out prompts of stages that cannot be configured, the pinned specification, report prose that asks nothing and report provenance. Tabs from before this change edit directly from the summary while a full read is pending or unavailable. Keeping editable prompts protects a tab across a release. Task rows keep their text, assignments and note, because search, the bands and the card face read them.

What each reader of a dropped field does now:

- **First-message editor and preview** (`StageDraft.tsx`, `StagePlaceholderPane.tsx`). They draw the lane's loading line or its error with Retry until the full lane is read, and never an empty message. An unsent draft stays visible and disabled while a newer row waits for its own read. The placeholder editor keeps the lane revision and original prompt with the draft. It rereads before saving, checks both, and submits the stage digest so that a concurrent change after that read also stops the write.
- **Edit the first message in a stage's menu** (`KanbanBoard.tsx`). It reads the lane and opens the editor on the stored words. A read that fails says so in a receipt with Retry.
- **What became of an edit the stage's start overtook** (`draftOutcome` in `stagesModel.ts`). A row without prompts answers `unread`, so the draft stays as it is while the board reads that lane, and only the full record says «delivered» or «not delivered».
- **Report line** (`StageReportLine`). It already read the lane for an entry with text or findings; the empty string keeps that signal.
- **Search, counts, filters, the hidden tray and task links** read none of these fields. The equivalence test holds their answers, the attention queue's, the seat agenda's and the timeline's against the full records.

The projection's version (`PERSISTED_PROJECTION_VERSION`) rises with the shape, so the first build after a deploy replaces the old rows. The start copy (`summaryBootstrap.ts`) keeps its version: a row it holds from the build before carries more than a new one, never less, and still says `omitted`. The first answer after a deploy therefore still comes from that copy.

## What the phone draws first

When a phone opens a project link, `ViewerStart.tsx` requests up to twelve card links from `GET /api/files?view=phone-cards` while the workspace check and dashboard download are in flight. The files worker uses the global summary it already holds, selecting the requested project and column with the board's grouping, order and visibility functions. Each link carries the title, colour, the place of the task's icon and the rows of the full card (`firstPhoneCardRows.ts`). The shell draws bars using the full card’s classes and words in the reader’s language. The browser wraps and clamps them as it does the full card, so a card keeps its place, its height and its title when the dashboard draws it. A linked machine's lane and the task's limit spend come from later reads and are not in these rows. Each link opens the task, pipeline or conversation by its existing hash. These rows live only in the loading frame. The regular summary still supplies search, counts, saved preferences and detail reads.

For a member, the worker verifies the reader and project against the workspace directory and passes the summary through the same `workspaceFiles` filter as the full board before grouping cards. The route checks access before and after the read and excludes delegated calls. The browser waits for the team and workspace answers to agree and checks the response’s authority stamp before showing any link. A stale board, a change in scope, a member’s overview or a restored scroll offset leaves loading to the regular board. Links to individual items go directly to their destination. Navigation, hiding the page and sign-out discard the short read.

On the dashboard, ordering and counts use the shared model. Each phone row computes its display details when drawn or opened. `phoneColumnFill.tsx` draws the cards covering the open column, gives the browser a frame, then requests the rest of that column and each other column in transitions. A touch between two steps is answered first, and every step only adds below what is drawn. A column still to come shows card placeholders. A board whose cards all fit one screen has nothing to spread and is whole in its first frame. A column opened at a kept offset is drawn whole at once, and a board this document has already drawn returns whole.

Leaving a column takes nothing off it: what it has drawn stays drawn while another column is open. A closed column's placeholders are too short to hold a kept offset, so the browser cuts its scroll position down. No scroll of a column is recorded until that column is whole, and it then stands at the offset it was left at (`cold board` cases of the phone driver, at 390×664 and 390×844 with the orchestrator card).

## Paging older finished tasks

The hidden tray keeps its current rows from `model.offBoard` and adds one section for the omitted count, using the existing section-head pattern. The phone's hidden sheet does the same:

- The header count becomes `hiddenGroups + offBoard + closed + boardWindow.omitted[project].tasks` (`KanbanBoard.tsx:2823`, `HiddenTray.tsx:34`, `MobileKanban.tsx:1178`).
- When the section scrolls into view (IntersectionObserver on its last row), the tray reads `GET /api/tasks?project=<p>&status=done&doneBefore=<retainedAt>&limit=50&cursor=<opaque>`, newest finished first.
- The page cursor is the JSON pair `[finish instant in milliseconds, id]`, base64url. JSON carries every id the store accepts, whatever characters it holds, and an instant in milliseconds is the same for a legacy offset timestamp, so the route accepts every cursor it issues. It refuses any text it would not have written itself.
- Rows already in the summary are dropped by id. The pages live in the tray component's state and are not merged into the board model, so they cannot change columns, counts or needs-you. The stored `board` preference cannot bring back a task past its retention, so Show on a paged tray row writes nothing: it reads the full record by id (`openOlderTaskRecord`), and the board draws that task's card in its column for this document (`opened` in the board model), through the Overview filter and the needs-you filter, with its completion date as stored. A task whose group the operator had hidden before it finished stands the same way: `opened` records the hide that Show found (`groupHidden.at`), the card stands over that one hide for this document, and the stored hide is not written. A hide recorded after the Show carries another instant and hides the group again. The receipt follows the card: a refused read says so with Retry, and a task the server no longer answers says so without one. The same holds for a finished task past its retention that stands among the tray's ordinary rows, as one does after a link or a lookup read its record: Show asks whether the task is past its retention (`finishedPastRetention` in `boardVisibility.ts`), whichever list drew the row, and reads the record. Every other row keeps the stored `board` preference and its write receipt.
- Show on a row of the phone's hidden sheet is the same read (`openOlder` in `MobileKanban.tsx`), never the stored `board` preference. The card stands in the Done tab, the Done window grows to reach it, the board turns to that tab, and the receipt follows the card. The phone's board leaves the screen whenever a task or a conversation opens over it, so its `opened` set lives beside the document, one per board (`src/components/mobile/phoneOpenedOlder.ts`), and the task screen reads the same set.
- The phone's Tasks list adds the same section after its rows (`TaskSheet.tsx`), leaving out the seat's own task, and a row opens the normal task screen.
- In all three lists (the tray, the phone's hidden sheet, the Tasks list) a loaded page row is drawn only while it stands confirmed under the current reader and `set`. When either changes, the rows leave, the section shows its loading line, and the loaded ids are asked about under the page's own filters. A row the server no longer answers is gone and the rest return with their fresh copy. A catalog change counts by the order it was seen in, so a catalog back at an earlier value still confirms the rows again.
- A listing keeps one `doneBefore` from its first page to its last, so a cursor never crosses two bounds, and a later summary that only moves the window forward restarts nothing. A listing that starts over takes the catalog's current `retainedAt`: the window moves every hour, and a task that joined the omitted ones can have finished after the bound the surface opened with, which the route's strict `doneBefore` filter would leave out.
- That check can only say which loaded rows stay. A task that joined the omitted ones, also at an unchanged count, is found by listing again: when the confirmed rows are fewer than the catalog counts and the listing began under an earlier `set`, the pages are read once more from the first, as the end of the section comes into view. The rows that listing answers lead in its order, ahead of loaded rows it has not reached again, so the open list ends as a reopened one would: as many rows as the header counts. A list that stands complete after its check reads no page, and one listing is started per changed `set`.
- A refused check, and a task read that stays unanswered for 20 s (`src/hooks/boundedRead.ts`), leave the rows out and offer Retry. Once the last page was read and every counted row stands, Retry asks for the check alone.
- The section's count line, its loading line and its failure line say something and are no row to act on: in the tray they take no hover fill (`.row.line` in `kanbanBoard.css`), which stays with the task rows.
- New `/api/tasks` parameters: `id` (repeatable, ≤ 50), `doneBefore` (ISO), `limit` (1–100, default unlimited only when none of the paging parameters is present, so existing callers keep their answer) and `cursor`. `LIST_PARAMETERS` and the refusal text grow with them. Each new parameter has a refusal test.

Search keeps today's contract: it filters drawn cards and none of its inputs changed. The brief asked for search to page older tasks in. Today no surface searches expired tasks, so that would be a new feature. It is listed under Deferred.

## The 1 MB target

The requirement as stated by the operator is the minute-long phone load. The 1 MB and 5 s figures are the terminal's targets for it. Predicted sizes on the copy (Python model of the rules, 18:14 artifact, compact JSON, gzip level 6):

| Variant | Decoded MB | gzip MB | Parse ms (desktop) | Build scope |
|---|---:|---:|---:|---|
| Today | 61.17 | 15.80 | 142 | — |
| Membership and launch routes only, all fields | 12.37 | 2.32 | — | Server only |
| **This design** (membership, pruning, skeletons, 600-character clip) | **8.09** | **1.56** | **15** | One stage |
| Brief's compact rows (first line, status, look, progress, hold, pipelineIds; lanes as id/state/cursor/latest attempt) | 3.52 | 0.55 | 6 | Board model, chronology, timeline, needs-you and seat agenda rewired to compact rows |

`files` alone is 2.33 MB decoded (0.26 MB gzip). No task or lane shape gets the decoded body under 1 MB while the conversation feed is untouched. Only the compact rows reach under 1 MB, and only on the wire. They change the input every board derivation, attention queue and seat agenda reads, so they cannot be one stage under the seat's one-review rule. This stage builds the type-preserving projection. The phone measurement below is its acceptance. A miss on the 5 s first screen is the evidence that starts the compact-row slice. The PR states the measured size against the 1 MB figure; it does not claim that target.

## Measurement before and after

All runs use one frozen copy of the work install's state. Nothing is measured against live state. Base: the merge base of the build (`e746be14` or later main). Candidate: the build's head. Both run from scratch worktrees under the stage's `TMPDIR`.

1. **Copy.** Run `copyCandidateState(<live state dir>, $TMPDIR/frozen)` from `scripts/candidate-state-rehearsal.ts` in a one-off Bun script. It copies `state.sqlite` and `agent-registry.sqlite` with `VACUUM INTO` and the registry JSON and scan snapshot with `COPYFILE_EXCL`, and writes the `.candidate-rehearsal` marker. Record the SHA-256 of every copied file. Confirm the copy's task and lane counts with a read-only SQLite query before any run. Each run gets its own `cp --reflink=auto` of `frozen` (writes from migrations stay out of the frozen copy) and deletes it afterwards. Re-hash `frozen` after every run; a changed hash voids the series.
2. **Server.** Use a private home, XDG roots, temporary directory and copy of the state for every run. Set `LLV_VIEWER_CONTROL_URL` to a closed port and `LLV_GATE_RUNNER=off`. Run `bash scripts/gate-slot.sh bun run src/runtime-host/candidateStateRehearsal.ts` in each worktree for cold and warm board times. For the phone comparison use the verified summary from the disposable state copy. Read it through `readSummaryBootstrap` and keep the decoded body in a private temporary directory for the driver. The rehearsal command does not export private bodies. Alternate base and candidate three times and record machine load for each pair.
3. **Phone.** Add one `cold-summary` scenario to `src/components/mobile/issue1671Evidence.browser.test.tsx`. Its fixture forwards `/api/files` and `/api/tasks` to the driver, the way `stale-working` does (`issue1671Evidence.fixture.tsx:1522`). The driver serves the recorded body from `LLV_COLD_SUMMARY_BODY` with its recorded ETag, gzip-encoded. It uses the existing 390×844 touch context, `uk`, CPU throttling ×4 (as in the runtime-idle case at `:953`), and `Network.emulateNetworkConditions` at 200,000 bytes/s each way with 150 ms latency (the 4G profile #4444 used). Readings: navigation to response start, transfer end, parse (`coldBoardEvidence`-style hook), first `[data-phone-card]` with a non-empty title, and the hidden-sheet count. Cold means a new browser context. Reload means the same context, so the saved catalog applies. Three cold and three reload runs per body. Each body is built by its own side's bundle in its own worktree. The scenario stays off unless `LLV_SWIPE_BROWSER_TEST=1` and the body variable are set. Run it through `scripts/gate-slot.sh` with a short Chrome `TMPDIR`.
4. **Report.** Commit aggregate numbers only to `evidence/board-cold-load/summary.json`: sizes, p50 and max of three, conditions, base and head commits, and frozen-copy hashes truncated to 12 hex. The bodies and traces hold private text and stay in `LLV_EVIDENCE_DIR`.

**Acceptance.** Candidate first phone card ≤ 5,000 ms p50 cold, and below the base on every run. Decoded and gzip sizes are reported against the 1 MB figure. Server cold and warm board read are no slower than base p50 + 10%. Counts in step 1 equal on both sides. The [equivalence test](#tests-the-build-adds) passes on a fixture derived from the same copy's shape.

### Result of the page, lane-row and first-screen work

On 25 December 2026, 09:33–09:49 UTC, two production builds made with Bun 1.4.0 and the same options ran on one prepared synthetic snapshot. The [aggregate readings](../../evidence/board-cold-load/phone-links.json) compare integration base `0001db4080` with the phone links and editor guards. Both catalogs held 1,803 tasks, 222 lanes and 690 conversations. The snapshot had 7,000 tasks, 250 lanes and 1,000 conversations. The registry indexes and server were warm. The release owner still needs to time a cold browser on the real board after deployment.

Chromium and each server shared the same two cores. After a warm-up pair, the job alternated the starting side and ran only the measured server. One-minute load ranged from 7.88 to 14.61. Each open started with an empty browser cache. The phone used Ukrainian, 390×844, touch and fourfold CPU slowdown. Each cell gives the median of five opens per side and profile. Parentheses give the range.

| Phone, milliseconds | Base, 5 MB/s, 20 ms | Branch, 5 MB/s, 20 ms | Base, 200 kB/s, 150 ms | Branch, 200 kB/s, 150 ms |
|---|---:|---:|---:|---:|
| Page download | 627 | 437 | 9,905 | 1,564 |
| Page start until first catalog request | 1,221 | 102 | 1,154 | 261 |
| Server and network until first byte | 24 | 313 | 263 | 397 |
| First catalog download | 527 | 2 | 11,819 | 46 |
| JSON parse | 83 | <1 | 58 | <1 |
| Drawing and other work until paint | 1,308 | 905 | 1,308 | 44 |
| **First titled card, estimated paint** | **3,843** (3,519–4,574) | **1,663** (1,558–2,027) | **24,665** (24,349–24,711) | **2,448** (1,957–2,599) |
| Dashboard column in the document | 3,794 | 3,274 | 24,606 | 16,884 |
| Last change in card count | 3,794 | 3,879 | 24,606 | 17,852 |

Page download ends at the last static response before the request. Drawing covers the time between the end of the first data transfer and a frame plus a task after a titled card appeared, less the timed parse. Medians are independent. The first nine linked cards matched the dashboard order on all ten branch opens. Both sides finished with 65 cards and a 390 px document. The first response went from 2,339,983 compressed bytes (9,458,250 decoded) to 873 (2,178 decoded). The subsequent summary still exceeded 1 MB at 1,456,379 compressed bytes on the slow profile (7,426,348 decoded).

| Production page | JS and CSS, gzip level 6, bytes | Unpacked JS, bytes |
|---|---:|---:|
| Base, both languages | 1,927,404 | 6,545,141 |
| Branch, English | 420,226 | 1,191,294 |
| Branch, Ukrainian | 458,909 | 1,465,486 |

The build totals count distinct scripts and styles named by the page plus the selected dictionary. The dashboard starts downloading in parallel. Including those requests, Chromium counted 1,887,740 → 1,324,647 compressed static bytes requested before the first phone card. Only the Ukrainian dictionary appeared on the branch throughout the Ukrainian runs.

**Desktop timing note.** On an unthrottled 1440×900 desktop the conversation view downloads on open alongside the transcript read. Neither of its two scripts was requested on the board in any of 28 pairs. Both arrived on opening. A link followed immediately after first paint (15 pairs) gave median first card 1,935 → 1,864 ms and first transcript row 754 → 819 ms (+8.6%). After the board settled (13 pairs), first card was 1,921 → 1,965 ms (+2.3%) and first row 261 → 359 ms (+98 ms, +37.5%). The settled first row exceeded the 10% goal. In a separate four-pair trace the loading frame appeared at 134 → 141 ms median.

### Earlier measurement before the phone links and editor guards

On 25 December 2026, 03:00–03:32 UTC, one job compared production builds of main `0001db4080` and the branch `cd22d6cf2f`. Both include the timeline conversation (#5430). The job pinned both sides and Chromium to the same two cores. Each server used a separate copy of one synthetic snapshot at the same path. It contained 7,000 tasks, 250 lanes and 1,000 conversations. Both catalogs carried 1,805 tasks and 222 lanes.

Each pair alternated which side went first and paused the other server. After one warm-up pair, each open used a fresh browser context with an empty cache. The one-minute load at the start of each measured open ranged from 6.32 to 9.99. The phone used Ukrainian, a 390×844 touch viewport and fourfold CPU slowdown. Each cell gives the median of five opens per side and network. Parentheses give the range.

| Phone, milliseconds | Main, 5 MB/s, 20 ms | Branch, 5 MB/s, 20 ms | Main, 200 kB/s, 150 ms | Branch, 200 kB/s, 150 ms |
|---|---:|---:|---:|---:|
| Page download | 741 | 721 | 9,909 | 7,062 |
| Page start until the catalog request | 640 | 760 | 804 | 525 |
| Server and network until first byte | 32 | 42 | 366 | 361 |
| Catalog download | 539 | 308 | 11,787 | 6,682 |
| Catalog parse | 65 | 88 | 63 | 40 |
| Working out and drawing the first card | 1,350 | 1,476 | 1,239 | 1,016 |
| **First card on screen** | **3,271** (3,183–4,108) | **3,126** (2,437–4,430) | **24,149** (23,872–25,783) | **15,633** (15,501–15,763) |
| Last change in card count | 3,215 | 3,712 | 24,098 | 16,333 |

Page download ends at the last static response before the catalog request. Drawing includes all time between the end of the catalog response and the first paint of a titled card except the timed JSON parse. Each row has its own median. On main all cards enter the document together before the first paint. The branch fills the other columns afterwards. Both ended with 65 cards and a 390 px document width in all ten phone opens per side.

Chromium reported 1.89 → 1.32 MB of compressed static resources requested before the first card and 2.34 → 1.33 MB of compressed catalog data (9.45 → 7.17 MB decoded). The browser counts only the files it requests. The build comparison below counts every script named by the page.

**Desktop.** At 1440×900 without throttling, seven pairs gave a median first card of 1,839 → 1,908 ms (+3.8%). Opening a conversation by link on the settled board gave a median first row of 281 → 293 ms (+4.3%). Both changes stayed within 10%. The [readings](../../evidence/board-cold-load/first-screen-after-review.json) include the range for each step. The [earlier run](../../evidence/board-cold-load/first-screen.json) predates #5430 and ran under much higher load.

**Server startup.** On the first attempt main exceeded the 30 s registry ending preparation deadline before serving a page. For the comparison, the job prepared the registry indexes once on the shared snapshot before copying it. The first successful catalog request after each server started took 37.1 s on main and 32.6 s on the branch, one observation each. The table measures a cold browser with the server already serving the board. It predates the separate server startup and gzip changes.

**What still stands before 5 s.** All five branch opens at 5 MB/s showed a card within 5 s. At 200 kB/s the page and catalog downloads alone took about 13.7 s combined. The catalog still exceeds 1 MB compressed. The next cuts are task rows and the shared board code. The release owner still needs to measure the deployed version on the real board.

### Earlier first download after the dialog changes

On 25 December 2026, two production builds compared main `0001db4080` with `cd22d6cf2f` on the same two cores. Both used Bun 1.4.0, `NEXT_PUBLIC_RUNTIME_UI=1 LLV_NEXT_BUILD_TYPES=off bun run build` and an isolated state directory. The compressed column sums the distinct scripts and styles named in the built `index.html`, each compressed separately at gzip level 6, plus the selected language when it loads separately. The script column excludes styles. Neither column includes HTML, response headers or the catalog.

| Build | Compressed bytes | Unpacked script bytes | Compressed bytes saved |
|---|---:|---:|---:|
| Main, both languages together | 1,927,394 | 6,545,141 | — |
| English | 1,317,068 | 4,159,246 | 610,326 |
| Ukrainian | 1,355,751 | 4,433,438 | 571,643 |

The shared files take 1,169,075 compressed bytes. English adds 147,993 and Ukrainian adds 186,676. The English saving reaches the 0.60–0.75 MB target. The Ukrainian saving falls 28,357 bytes short of 0.60 MB.

The footer row, the file link listener and the task album button stay on the page. Opening one draws its frame and downloads the Telegram panel, the document viewer or the album with its file list. A failed download offers Retry, or Reload if the server no longer has the file. The import guard in `src/app/firstLoad.test.ts` checks all three groups.

## Tests the build adds

All run by path through `scripts/gate-slot.sh` in isolated state (`HOME`, XDG, `TMPDIR`, `LLV_STATE_DIR`, closed `LLV_VIEWER_CONTROL_URL`).

- `src/lib/boardSummary.test.ts`: a synthetic corpus with every inclusion rule and its negative. Expired tasks with and without new admissions, a decision after expiry, a seat task, a task bound to an open lane, hold targets, notices, a lane completed inside and outside the window, an alias-mapped launch route. For each rule, one case where removing that rule changes the board, named after the branch it guards.
- **Equivalence** (same file, the important one): over that corpus at three clock instants (now, `retainedAt` + 1 min, now + 4 days):
  - `buildKanbanModel` over full input and over projected input yields identical columns, card ids, status, motion, reasons, chips, `past` length, finding counts, `hiddenGroups` and `resurfaced`;
  - `offBoard` (projected) + omitted count equals `offBoard` (full) in count;
  - `buildNeedsYouQueue`, `needsYouEntries` and the seat agenda (`seatAgenda.ts`) yield identical rows after the queue's own clips;
  - `projectTaskTimelines` yields identical rows.
- `src/app/api/tasks/route.test.ts`: `id`, `doneBefore`, `limit`, `cursor` happy paths and refusals, cursor tampering, workspace filtering of paged rows, unchanged answer with no parameters.
- `src/hooks/useFiles.test.ts`: the hydrated map is used only on matching revisions, a newer projected row displaces it, a scope change clears it, and the LRU bound holds.
- `src/lib/team/workspaceFilesResponse.test.ts`: `boardWindow.omitted` reaches a member only for their projects.
- DOM: `KanbanBoard` Details row and editor wait for the record and seed from it. A failed read leaves the card and disables the editor. `HiddenTray` and the phone hidden sheet show the omitted count and page on scroll.
- Existing `summaryBootstrap`, `route.test.ts` and `servedPayloadSecrets.test.ts` cases updated where they assert the old body.

## What the build must not break

- **A details save that erases text.** If `startEdit` seeded from the projected row, the draft would start empty and saving would overwrite the stored details. The editor seeds only from the hydrated record. A DOM test saves an edit on a card whose details were omitted and checks the request body.
- **A stage prompt edit on a lane whose prompt was cut.** Editors treat an omitted lane as incomplete even if an editable prompt is present for older clients. Every editor opens on the full lane, and a save reads the stored stage and sends its digest (`stageDrafts.ts`).
- **The PATCH fence.** `revision` stays the stored value. Recomputing it would refuse every edit.
- **Resurfacing.** `doneAdmissions` is filtered to kept rows, and every unadmitted row is kept. Dropping either would hide a finished task that gained new work.
- **Attention parity.** The browser queue and the server needs-you answer read the same body. Clipping below 600 characters would make the server's answers differ from the board.
- **Member privacy.** The new field passes `workspaceFiles` only filtered. An unfiltered count would reveal other projects' activity.
- **The saved catalog's owner.** The browser keeps the last certified catalog for the next document (`src/lib/client/filesSnapshotStore.ts`). Its session cookie can move to another member while a tab still shows the previous member's views. Every `/api/files` answer therefore names the scope it was served under in `x-llv-files-authority`: the member id and a fingerprint of their role, their workspaces and the projects they reach. The reach is part of it because a workspace manager also reads known projects no workspace holds: placing such a project elsewhere takes it from the manager while every workspace list stays as it was. The browser computes the same stamp from its own confirmed views (`src/lib/filesAuthority.ts`) and saves a catalog only while the two match. An answer without the header is never saved.
- **A catalog read the scope left behind.** Catalog reads run one after another, so a read that never ends would hold every later one. Each read owns an abort signal (`catalogReads` in `useFiles.ts`). A change of the reader's authority and the disposal of the cache abort the reads in flight, in the wait for headers and in the body alike, and cancel a body that arrives afterwards. The replacement read starts at once. The generation check after the body stays: an answer that still comes back from the earlier scope is neither drawn nor saved.
- **Old bodies.** The artifact version moves to 2. A tab open across the deploy receives deltas against its old full base until its next full read, then the projected body. That costs it older rows in the tray until reload, and nothing else.
- **Live state.** No part of the measurement or tests runs against the operator's state directory (AGENTS.md).
- **Tests of the old behaviour.** `route.test.ts` cases that read lane `runs` bodies, `stageReports` history or `tasks[].details` through `view=summary` move to the full route or the new lazy reads. `kanbanBoard.browser.test.tsx`'s cold-board block (`issue1695Evidence.fixture.tsx:128-143`) keeps reading `readProjection: "board-summary"`.

## Build plan

| File | Change |
|---|---|
| `src/lib/boardSummary.ts` (replaces `src/lib/filesReadSummary.ts`) | Inclusion, pruning, skeletons, clip, `boardWindow` |
| `src/app/api/files/response.ts` | Call it for `view=summary`. Compute workLinks over carried rows. Keep the full route unchanged |
| `src/lib/scanner/summaryBootstrap.ts` | `VERSION = 2` |
| `src/lib/types.ts`, `src/lib/tasks/types.ts`, `src/lib/pipelines/types.ts` | `boardWindow`, `omitted`, `boardRevision` (optional) |
| `src/lib/team/workspaceProjection.ts` | Pass `boardWindow` filtered |
| `src/app/api/tasks/route.ts` | `id`, `doneBefore`, `limit`, `cursor` |
| `src/hooks/useFiles.ts` | Normalize `boardWindow`; hydrated map; `useTaskRecord`, `usePipelineFullRecord` |
| `KanbanCard.tsx`, `KanbanBoard.tsx`, `TaskSheet.tsx`, `MobileTaskScreen.tsx`, `PipelineSection.tsx`, `Viewer.tsx` | Mark wanted records; Details row and editor gate; `#task` link fallback |
| `HiddenTray.tsx`, `MobileKanban.tsx` | Omitted count and paging section |
| `src/runtime-host/candidateStateRehearsal.ts` | Size and parse fields; optional body output |
| `issue1671Evidence.browser.test.tsx` / `.fixture.tsx` | `cold-summary` scenario |
| i18n (`en`, `uk`) | One section head and one count string for older finished tasks; one failed-read line if no existing key fits |

**Open PRs on the same files** (checked 1 December 2026):

- #4444 (saved first screen) changes `useFiles.ts`, `filesSnapshotStore.ts`, `MobileKanban.tsx`, `KanbanBoard.tsx` and `Viewer.tsx`. It does not reshape anything this design removes. Its saved catalog benefits from the smaller body.
- #4689 and #4319 change the `tasks:`/`summarizedTasks` lines of `response.ts` that this design wraps.
- #4579 parses `operatorBoardBody()` tasks in `operatorSeatAgenda` and resolves holds from the task store. Carried tasks include every hold target, so its lookup still finds them.
- #4143 adds a per-file field in `response.ts`.

The build rebases over whichever lands first. With `git merge-tree --write-tree` against each open head, it names the conflicting hunks in its report.

## Validation against the requirement

- One to two minutes on the phone: transfer falls about tenfold (15.8 → about 1.6 MB gzip). Derivation covers about 1,550 instead of 6,922 tasks. The saved catalog fits under its cap, so a phone's second cold open paints before the network. The phone measurement verifies the 5 s figure on the operator's own data.
- Card fields only, the rest lazily: done for every field no closed card reads. Assignments stay where the board needs them to place conversations and judge resurfacing.
- Lanes compact, the rest lazily: attempt bodies, prompts of locked stages, scaffolds, accounting and delivery journals leave the summary. Attempt skeletons stay because chronology, the timeline and chips read them.
- Remaining finished tasks page in: on scroll in the two surfaces that list them.
- Under 1 MB: not met by this stage (about 1.56 MB gzip, 8.1 MB decoded predicted). The compact-row slice and its numbers are below.

## A saved board is fetched, and its reader asked for, before the scripts

A saved board is drawn only after the server has confirmed the reader. The application used to ask for that in two steps, `GET /api/team` and then `GET /api/team/workspaces`, once its scripts had started and drawn, and it read the saved record, some 10 MB, from the browser's disk twice: once as its modules loaded, which was thrown away because nobody was confirmed yet, and once after the confirmation.

On every visible open of `/` the page head now asks `/api/team` and reads the record while the scripts download (`src/lib/client/earlyReader.ts`, `EARLY_RECORD_BOOT_SCRIPT` in `src/lib/client/filesSnapshotStore.ts`). As its modules load, the application sends the one request that decides, `/api/team/workspaces`. The catalog itself is still asked for by the application.

- **Who sees the record.** Whoever that one answer names, and nobody before it. The answer carries the member (`reader`) beside the lists they read, so the two can never be about two people, and the application asked for it itself, after the scripts arrived. The record's owner and signature must equal the ones computed from it (`browserCreationAuthority`, `restoreFilesSnapshot` in `src/hooks/useFiles.ts`). The document's own answer is as old as the download of the scripts, so it never lets a board onto the screen: a person who signed out, another account or a withdrawn project in that time is seen first.
- **What the document's answer is for.** It stands in for the application's `/api/team` when both name the same member with the same role, so the page needs no third request. When they differ, the older of the two is asked for again.
- **A catalog that says otherwise.** Every catalog names the reader it was served to. One that names somebody else after the workspaces were asked for makes them count for nobody until they are asked again, a late answer included. Its rows stay on the screen: they are the newest the server said.
- **Only a usable 200 is used.** A refusal, a failure, a body that is cut short, or one that names no reader is asked for again by the application. A bad later answer leaves the last good one standing.
- **A request that hangs.** Two seconds after the document's request, or half a second after its answer while the workspaces are still out, the application asks `/api/team` as well, and the first usable answer wins.
- **Age.** The document's answer is not used 10 s after its request, however late it arrived, and an unused record is let go after 10 s.
- **The disk.** The document undoes its open when there is no database yet, and the application creates it as before. When the document's read fails the application reads at once; when it stays silent the application also reads after half a second, and the first record wins. The list waits for the disk 1.5 s at most, as before.
- **Solo.** An installation without a team answers the same request with `mode: "solo"`: one small request more per open.

### Measured

Opens measured on 25 December 2026: Chromium at a phone's size, 4x CPU slowdown, 20 ms, 5 MB/s, a synthetic board of 9.9 MB, a signed-in owner. Each pair starts from an empty browser profile, opens once, closes the browser fully and opens again. "Before" is the same tree without this change. Nine pairs, load 1.9 to 4.6 on 16 cores. Seconds to the first card, median (range):

| | Before | After | Median paired difference |
|---|---|---|---|
| Reopen with a saved board | 1.47 (1.38-1.55) | 1.18 (1.14-1.23) | -0.28, faster in 9 of 9 |
| First open | 2.95 (2.81-3.21) | 2.79 (2.67-2.99) | -0.24, faster in 8 of 9 |

With a server that stops for 400 ms of every 600 ms, a model of a busy main process, a reopen went from 1.92 (1.86-1.96) to 1.76 (1.69-1.93) in 8 pairs: 0.15 less, faster in 8 of 8. The gain is smaller there because a saved board waits for the workspaces answer, which the application asks for once its modules have loaded. An earlier version drew the board on the document's answers alone and gained 0.36, but it could show one reader's board to the next. That is a model; the gain on a real installation shows in `phone-opens.jsonl` below.

### What is left of a reopen

Medians of the same nine reopens on a calm server, at the 4x slowdown. The time of the parse comes from the opens on the busy server:

| Until | s | What happens |
|---|---|---|
| 0.03 | 0.03 | the document |
| 0.48 | 0.45 | the scripts start, the reader is confirmed at 0.30, and the record arrives from the disk |
| 0.55 | 0.07 | the record is parsed |
| 1.18 | 0.63 | the board is worked out and drawn in one piece |

A CPU profile of the last row, taken on the earlier version (two opens, 1.04 and 1.07 s with the profiler on; the drawing itself has not changed since): 0.41 s goes into the board's derivations in `useMemo` (bands, membership, lane states, for every task and lane of the project), 0.13 s into the first layout, and most of the rest into React and the 55 cards of all four columns, 17 of them in the column on the screen.

The next single change is to take those derivations out of the first draw, by saving their result beside the record or computing them in a worker. At most 0.4 s of a reopen on this scale (an upper bound from the profile, not a measurement).

## What a phone open really was

The first card a person can see on a phone's board reports one row to `POST /api/view/phone-open`, once per page: `saved` (its rows came from the browser's saved board), `ms` (from the start of the navigation to the card's frame) and `hidden` (the page was in the background for a part of it). A card counts when its title stands inside the open column and the screen in that frame; one in another column, behind the timeline, under the fold or on a board taken down before the frame leaves the report to the next. The server adds the time and `owner` (yes or no) and keeps the newest 500 rows in `phone-opens.jsonl` in the state directory, about 40 KB. Opens that arrive while the file is being written share one write, so a burst loses none. No project, address, title, device or member is written, and nothing sends the file anywhere. An open that starts on a conversation or a task is not counted, and one abandoned before its first card leaves no row.

To read it: `jq -s 'map(select(.owner and (.hidden | not))) | group_by(.saved) | map({saved: .[0].saved, opens: length, medianMs: (map(.ms) | sort | .[length / 2 | floor])})' phone-opens.jsonl`

## Deferred — not currently justified

- **Compact card rows for tasks** (first line of the text, no assignments). This needs the board model, search, timeline and needs-you to accept compact rows and to hydrate. Lanes have theirs, see [Compact lane rows](#compact-lane-rows).
- **A smaller conversation feed in the summary** (`files`, 2.33 MB decoded, 0.26 MB gzip). This is the only route to under 1 MB decoded. It changes membership and lineage inputs the board groups by, so it needs its own consumer audit.
- **Searching older finished tasks from the board search box.** No surface searches them today. The tray's paging covers listing them.
- **Leaving out off-board open tasks** (hidden, memberless; 496 rows, about 0.17 MB gzip). The predicate must equal the board's visibility rule exactly, which the gain does not yet justify.
- `/api/runtime/snapshot` (1.5 MB, 5.9 s), `/api/telegram/bot` (4.8 s) and `/api/limits` (2.9 s) from the same cold load. They are separate requests, measured by step 3's network timings, and get their own lanes if they stay on the first screen's critical path.
- A worker for board derivation and incremental derivation (#4651 owns both).
