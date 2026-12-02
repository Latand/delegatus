# Legatus project authority

On 2026-12-02 the operator asked the installation coordinator to manage local
projects directly, keep its own work together and clear obsolete requests for
attention. The four Delegatus board tasks cover project authority, helper
launches, the service task list and Needs you. This extends the service seat
and installation switch introduced for epic #4485. [Legatus build plan](build-plan.md)

## A. One authority for local project management

Call the authority **Legatus project management**. Put its single decision in
`src/lib/orchestrator/legatusAuthority.ts`. Given a server-resolved caller, an
operation and its resolved targets, it returns the Legatus author and a live
assertion, or refuses. MCP and authenticated agent routes use that same function.
At present `refuseCrossProjectFromSeat` covers three creates, while
`boardReadProject` already makes a separate exception for Legatus list reads.
Neither establishes authority for an update by ID or a queued launch.

| Operation | MCP entry points | Corresponding HTTP surface |
|---|---|---|
| Read project work | `board_snapshot`, `list_tasks`, `get_task`, `list_pipelines`, `get_pipeline`, `list_conversations`, `get_conversation`, `conversation_messages`, `agent_activity` | Project-filtered GET on `/api/board`, `/api/tasks`, `/api/pipelines`, `/api/pipelines/[id]`, `/api/conversations`, `/api/activity`. Messages use the bounded MCP projection. |
| Manage tasks | `create_task`, `update_task`, `link_task_to_pipeline` | POST `/api/tasks`, PATCH `/api/tasks/[id]` and the lane's link-task action |
| Create and steer lanes | `create_pipeline`, `pipeline_action` | POST `/api/pipelines`, PATCH `/api/pipelines/[id]` |
| Launch a worker | `spawn_agent` | POST `/api/spawn` and its validation and recovery paths |
| Manage attention | `dismiss_attention` read, dismiss and undo | POST `/api/attention/needs-you` for reads. The operator's dismissal route retains its human actor. See D. |

Bindings that use stores directly check at the store boundary too. Authorized
operations need no `crossProjectRequest`. Lane steering admits
update-draft, start, set-position, pause, resume, retry-stage, resolve-decision
and link-task under their normal state, revision and actor checks. A running
attempt keeps its owner. A conflicting request goes to the project seat.
Lane dismiss and undismiss use D's mark and undo checks.

1. Extract the caller proof from `legatusDecisionCaller`. Resolve authenticated
   capability or verified native evidence on the server. Pin the direct conversation, current
   generation, `currentLegatusSeat` and seat epoch before the first await.
   Require an active seat and the existing, default-off `legatusDecisionsEnabled()`. Bind the switch
   revision (`changedAt`) so an off/on cycle invalidates an in-flight call.
   Role, cwd, project prefix, parent, deputy, relay text, client author and
   `crossProjectRequest` supply no proof. A failed Legatus check is final for
   this grant. Other seats keep their handoff rules and `legatus_decide` keeps its form eligibility checks.
2. Resolve local ownership from the records. Check every affected project,
   including nested IDs, aliases, selected context, task/lane links, launch
   defaults, expanded flows, and lexical and real cwd. A seated or seatless
   local project qualifies. Reject unknown, ambiguous, remote and replica
   targets. Intersect `legatusSeatProjectAccess` with the conversation's live
   workspace principal and the operation's team checks. The local designation
   admits its own service work. For a member-bound seat this also requires
   active membership and remaining workspace reach without adding the service key to a workspace.
3. Re-run the assertion after waits, under the writer's lock, at queued
   dispatch and before returning data. Serialize final admission against switch
   changes with `withLegatusDecisionSetting`. Capture proof ahead of unbound-principal
   shortcuts, name suggestions, receipt lookup/replay and cache hits. Bind
   cursors and receipts to caller, epoch, operation and targets. Recheck rows,
   links, counts and errors before compaction or serialization. Rotation,
   revoked membership, a project move or switch-off ends the grant. An
   unavailable authority store fails closed.
4. Refuse account and spending operations, operator limits, settings and
   sessions, secret values, deletion, history rewrites, public posts, remote
   machines and deployer launches. Apply this to bulk reads, full responses,
   task patches and effective launch roles, including inherited stages. Exclude
   raw log/files endpoints and operator-owned conversations even in a reachable project.
   Existing release, publication, operator-approval and stage-owner gates
   still decide their own operations. A forwarded request authenticates the
   original agent at the receiving route. A controller credential alone cannot exercise the grant.

Record each committed change with server author kind `legatus`, conversation,
seat epoch, project, operation, object ID and time. Give the destination
project's next ordinary wake a compact summary and references to all changes
since its last delivery. Use a project-addressed `seat_agenda` event keyed by
the durable mutation ID. Keep the audit after acknowledgment clears agenda
text. Commit the event with the change in SQLite. For a separate writer such
as spawn admission, persist the event intent with its receipt and reconcile
by the same key before reporting success. Replays produce one entry. Deliver
to the current destination seat, retaining pending events across absence,
rotation and restart. An accepted write is a fact about the project, so its
notice survives the writer's rotation and switch-off. The existing
`legatus-message` filter checks the current sender and cannot serve this case.

**A owns** the shared assertion, MCP wiring in `mcp/{bindings,workspaceFence,toolAllowlist}.ts`,
the common HTTP adapter in `team/workspaceRoute.ts`, ordinary task and lane
route handlers under `src/app/api`, `pipelines/{engine,creationQueue}.ts` and
`monitor/{seatAgenda,seatAgendaSchema,seatTickController}.ts` under `src/lib`.
Expose the assertion and write-event contract to B–D. Their domain modules
consume it. A wires their MCP entry points so the lanes can edit separate files.

## B. A working directory that retains its project

The Viewer creates `statePath("legatus", "work")` on demand at start, rotation
or first helper launch, outside any repository. Use it as the seat cwd and the
default for its helpers, including a seat originally launched in the home
directory. Reserve the exact normalized local root and its descendants in
`projectInfoFromCwd`, including cached-only resolution, ahead of repository
and directory fallbacks. Derive the key from `localLegatusProject()`. The
lexical check survives removal and cold rescan. Reject sibling-prefix matches,
foreign state roots and symlink escapes at launch. Leave repository grouping
and arbitrary worktree recovery to the existing recognizers.

Persist the service key and the verified launching seat as parent in the
launch receipt and conversation. The Legatus view groups these helpers under
their seat. An explicit ordinary project cwd groups a worker with that project.
Keep internal seat designation separate from worker admission. Helpers carry
the usual child capability, workspace restrictions and agent config sandbox.
Only the existing state owner provisions the directory.

**B owns** `app/api/legatus/route.ts` (start), `orchestrator/seatCommand.ts`,
`projects/serviceProject.ts`, `scanner/describe.ts`, `agent/spawnCommand.ts`
and helper grouping in `components/legatus/LegatusScreen.tsx`. A calls B's cwd resolver before
spawn preparation, workspace checks and recovery.

## C. Tasks belong to the service project

Store ordinary task rows under the exact local `legatus:<installId>` key in
the existing `tasks` collection in `state.sqlite`. In `createTask` replace
the blanket service-project refusal with a server-proved own-project command.
Check update, keyed create/replay, implicit launch tasks and direct-ID reads as well. Default the
seat's own task commands to that key. Use normal revisions, holds, progress,
due dates and reminders. A successor resumes the same list. Referenced
ordinary projects remain subject to live reach.

Include those rows in scoped task tools, the owner's Legatus screen read
(GET `/api/legatus`) and its own tick. Feed due work and released holds into
`gatherLegatusInput` and `decideLegatus`, which currently supply an empty
task list and wake on agenda or interval. Use project-indexed selections.
Exclude the rows from ordinary board/overview counts, project catalogs,
desktop rail, phone picker, other seats' wakes and linked task exchange.
Keep `board/store.ts`'s empty service layout. The Legatus screen owns the list.

**C owns** `tasks/{commands,store,launchMembership}.ts`, `monitor/{seatTickSources,seatTick}.ts`,
`orchestrator/legatusScreen.ts` (task field), `app/api/files/operatorProjection.ts`
(ordinary task selection) and `links/{taskFeed,taskApply}.ts`. The follow-on
UI renders the task field in `components/legatus/LegatusScreen.tsx`.

## D. Read and clear Needs you

A targetless `dismiss_attention` by Legatus reads all reachable local projects
in panel order. An explicit project narrows the result. Share the operator's
`buildNeedsYouQueue` and `needsYouHolds` filter with `readNeedsYou`. Apply reach
before totals, paging and cleared history. Collect each source once under the
existing deadline and size bounds. A partial read labels omissions. Include
waiting task and seat forms, parked lanes with the reason they stopped, eligible
conversation waits, secret requests and the visible update decision.

For secret rows select only opaque request ID, project, requester, redacted
purpose, state, creation and expiry from request metadata. Select this source
also for a secret-only query. The operator notice contains a destination in
`target`. Construct the agent row before titles, evidence or links are
formatted. Exclude values, paths, variable names, destination revisions and
write links from every response shape. Keep `read_secret_request` caller-scoped.

For dismissal, resolve one projected row and its observed version again under
the write lock. Refuse a stale version. Require a nonblank redacted
one-line reason (at most 200 characters). Store an attention-only mark for
that occurrence with the Legatus author and time. Use the existing dismissal
store and its cleared projection. Apply the mark to the shared queue before
the header count, desktop column and phone list. Cover forms, secret notices and lane
movements there. Leave form decisions, timers, secret requests, lane state,
update approvals and report resolution to their owners. Show the mark, reason,
author and Undo on the operator's cleared list. The operator or currently
authorized Legatus can restore that mark. Record who restored it and when.
Repeated calls are idempotent. A newer occurrence is visible independently.

**D owns** `attention/{needsYouRead,needsYouProjection,dismissalTypes,dismissals}.ts`,
`secretRequests/operatorRead.ts`, `app/api/attention/needs-you/handler.ts`,
the operator undo adapter in `app/api/attention/dismissals/route.ts` and
`components/attention/{attentionQueue,needsYouPanel}.ts`. A routes MCP
attention actions and their lane aliases to D's guarded service.

## Acceptance on GitHub

- **A.** Extend `crossProject.test.ts`, `boardProjectReads.integration.test.ts`
  and `workspaceFence.test.ts`. Exercise each allowed operation through MCP
  and its HTTP counterpart, with and without a destination seat. Cover forged
  identity, mixed projects, every refused class and owner conflict. Revoke
  during a queued write, page read and receipt replay. Verify one attributed
  change in the next wake after retry, restart and seat rotation.
- **B.** In `seatCommand.test.ts` and `describe.test.ts` launch a helper, then
  remove the folder and rescan cold. Assert the same service key and parent,
  ordinary child authority, and ordinary grouping for a neighboring checkout.
- **C.** Exercise `taskCreate.test.ts`, `legatusTick.test.ts` and
  `legatusScreen.test.ts` with a due task and a held task through succession.
  Verify the positive reads, reminders and exclusions above.
- **D.** In `needsYouRead.test.ts` and `dismissals.test.ts` compare row IDs
  and counts with the operator queue restricted to reach. Check secret-only
  and full pages, park reasons, clear/retry/undo and a re-park race. Verify
  the underlying records and assert destination metadata never reaches output.

## Deferred — not currently justified

Cross-machine management, new installation controls, trial periods and a
separate service board or task store fall outside these four tasks.
