# The installation’s Legatus task list

The December 2 request assigns this work to the service project in the existing SQLite task collection. Section C of the authority design (design revision `9599eb41`) reserves its view for Legatus. Rotation changes the reader and leaves the rows, due dates, progress, holds and revision tokens in place. The owner screen API is separate from task authority.

## Where a task crosses a boundary

Paths below are relative to `src/`. A list or index used internally for recovery is allowed to hold the original rows. Every projection that leaves that boundary must decide its audience.

| Operation | Decision |
|---|---|
| MCP and connector `list_tasks`, `get_task` | `lib/mcp/workspaceFence.ts` resolves the live principal before the unrestricted shortcut. `lib/mcp/bindings.ts` resolves the caller independently of role and route arguments. `lib/orchestrator/legatusSeat.ts` pins installation, active conversation, epoch, generation, switch revision and workspace reach. `lib/state/taskListIndexes.ts` excludes service keys on installation seeks. `lib/mcp/taskListPage.ts` checks keyed rows and the binding filters the in-memory fallback. |
| MCP `create_task`, `update_task`, including finding matches, refine, due edits and append recovery | `lib/mcp/bindings.ts` defaults to the current seat project, scopes receipts to its designation and rechecks under the task writer and switch fence. `lib/tasks/commands.ts` takes the service project from server dependencies, separately from submitted fields. `lib/tasks/store.ts` keeps the append answer in the same transaction. |
| MCP `link_task_to_pipeline` | `lib/mcp/bindings.ts` authorizes receipt claim, replay, assignment and disclosure. A denied task ID gets the missing-task result. The ordinary handoff still works. |
| MCP `board_snapshot`, attention targets, voice and connector summaries | Board reads use the filtered Files projection. `lib/mcp/bindings.ts` checks task targets, `lib/mcp/observer/tools.ts` filters holds, and `lib/attention/service.ts` and `lib/secretRequests/operatorRead.ts` use ordinary keyed reads. |
| HTTP `GET /api/legatus` | `app/api/legatus/route.ts` requires owner reach and `keysOwnerRequest` for tasks. `lib/orchestrator/legatusScreen.ts` returns 50 summaries and, when needed, `nextTaskAfter` for the next `taskAfter` request. The project index supplies the page. Members and agent credentials receive no tasks. |
| HTTP task list and writes | `app/api/tasks/route.ts` excludes service rows before time, cursor, count and work-link projection. POST, PATCH and DELETE pass no service grant to the command layer. The assignment and send routes check before effects and in the writer. Proactive decisions check the stored project. |
| HTTP attachments, task files, album, spend, prototypes and pipeline detail | `lib/taskFiles/dependencies.ts`, `lib/taskAlbum/world.ts`, `lib/activity/taskLimitSpend.ts`, `lib/tasks/store.ts` and `lib/pipelines/store.ts` omit private task evidence. `lib/team/workspaceRoute.ts` resolves ordinary task targets for member requests. |
| Pipeline creation, task links and stages | `lib/pipelines/store.ts` treats the service task as missing in link validation. `lib/pipelines/fromConversation.ts` and `lib/pipelines/stageInput.ts` restrict task payloads. Pipeline note and summary writers skip service rows. |
| Sidebar, counts, cold and warm Files responses | `lib/projects/projectKeyIndex.ts` filters after canonicalization. `app/api/files/response.ts` filters tasks before board and work-link joins and removes service catalog entries. `lib/scanner/summaryBootstrap.ts` invalidates older cached summaries. `lib/tasks/boardVisibilityMigration.ts` and `lib/tasks/waitingFormRefMigration.ts` preserve prior service rows. |
| Linked installations and relay | `lib/links/taskFeed.ts` excludes service rows on scans, deltas and omission recovery. `lib/links/taskApply.ts` rejects service input, `taskRepair.ts` skips it, and `agentFeed.ts` and `laneFeed.ts` keep those references out of related exports. `lib/externalRelay/dmTask.ts` excludes the service project from relay task selection. |
| Seat tick and queued delivery | `lib/monitor/seatTickSources.ts` checks the current grant and selects bounded overdue, released-hold and unstarted candidates. `seatTick.ts` and `seatTickReminders.ts` credit delivered work. `seatAgenda.ts`, `seatTickController.ts`, `lib/runtime/messageOrigin.ts` and `structuredDeliveryController.ts` carry the grant through recovery and recheck before dispatch. |
| Spawn validation, reservation, inheritance and recovery | `lib/agent/spawnAdmission.ts` hides the project in preflight. `lib/tasks/launchMembership.ts` checks the actual seat intent or incumbent, and `membership.ts` separates inherited service assignments. `lib/tasks/systemRun.ts` admits only the current curator pass and its designated host for private system work. The group is hidden, unplaced and done. |
| Project orders and decision forms | `lib/decisions/orderReads.ts` resolves ordinary task references. `lib/prototypeReview/world.ts` and `store.ts` check before admission and during publication. `legatusRead.ts` retains the historical refusal for a service-bound form found by review ID. `deliveryWorker.ts` skips those rows while advancing its scan cursor. Taskless seat questions retain their own authority. |
| Attention, report, completion and recovery summaries | `lib/attention/reconcileController.ts`, `needsYouRead.ts`, `routeOverlay.ts`, `lib/bridge/reportLog.ts`, `lib/done/world.ts`, `lib/monitor/seatTickReports.ts` and `lib/orchestrator/boardReportRun.ts` take the ordinary snapshot. `lib/tasks/attachments.ts` excludes service membership from limited image reach. Upload ownership stays independent. |
| Internal state and execution | Registry recovery, account migration, attachment cleanup and `lib/links/adoptionGuard.ts` retain the original assignments. `lib/projects/start.ts` checks the reserved task against its project and append receipt. `lib/tasks/accounting.ts` requires each referenced task to belong to the same project. `lib/tasks/proactiveExecution.ts` and `proactiveLane.ts` enforce existing pipeline custody. `lib/pipelines/engine.ts` checks links through `pipelineTaskLinkError` on both sides of reservation. |

## Reminder selection

`src/lib/state/taskReminderIndex.ts` keeps ordinary due dates in priority and date order. When a hold extends beyond the due date, the row enters the overdue queue at release and keeps its original due date for sorting. An elapsed hold can appear in the waiting queue only between release and the due date. A chosen task without a hold can appear in the unstarted queue before its due date, subject to the waiting threshold. Active assignments exclude both waiting queues.

SQLite stores each of these time ranges as disjoint intervals with power-of-two widths. An instant lies on one path of 55 nodes across the JavaScript date range. Each matching range intersects that path once. Each seek reads a bounded page in display order, skipping delivered keys from the seat ledger. The merge retains the repeat, discovery and sweep limits. Only delivery advances the cursors.

This trades additional index entries on writes for a fixed number of time probes per scope. The startup writer builds the projection from existing rows. SQLite triggers maintain it with task changes and the exact millisecond updates from `src/lib/state/taskTimes.ts`. The time readiness check and page read share a snapshot. Rotation checks the seat collection revision even when SQLite reuses the same space in the write-ahead log.

## Merge resolutions

| File | From the task branch | From the main batch |
|---|---|---|
| `src/app/api/files/route.test.ts` | Bootstrap file fixture | Workspace responder |
| `src/app/api/tasks/route.ts` | Service exclusion | Time bounds, paging, scoped lanes and work links |
| `src/lib/mcp/bindings.ts` | Seat guards and receipts | OAuth action authorship, notes, maintenance exit evidence and publication challenge |
| `src/lib/mcp/workspaceFence.ts` | Own-task grant and local machine | OAuth grant and remote-seat refusal |
| `src/lib/monitor/legatusTick.test.ts` | Service and delivery cases | Order, history, attention and compaction fixtures |
| `src/lib/projects/projectKeyIndex.ts` | Service removal | Per-collection revision cache |
| `src/lib/runtime/messageOrigin.ts` | Reminder grant and malformed-input refusal | Teammate and local urgency flags |
| `src/lib/runtime/structuredDeliveryController.test.ts` | Seat registry and stale grants | Registry normalization, migration, ledger and settlement cases |
| `src/lib/scanner/summaryBootstrap.ts` | Catalog exclusion | Assignment positions and lane revisions, combined in format 4 |
| `src/lib/scanner/summaryBootstrap.test.ts` | Version-independent incompatible fixture | Rejection of earlier format data |
| `src/lib/tasks/store.ts` | Scoped selectors and append guard | Shared reader, snapshot changes and lazy task commands |
