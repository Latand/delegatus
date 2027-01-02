# Keep queued text bound to the person who ordered it

## Admission inventory before editing, b9ee5ab352

Paths below are relative to src/lib except where prefixed with src/app. Line numbers in this table refer to the revision above. The row numbers group routes that share a writer.

| Rows | Order and first durable author | Copies, defaults and consumers |
|---|---|---|
| 1a–f, 5a | orchestrator/seatCommand.ts:177 and orchestrator/seats.ts:739 store intent.mandateOrigin for create and rotate by a person, agent or tick | seatRecords.ts:278,560, seatCommand.ts:1611,1818, agent/registry.ts:10374. Both adoption and spawn replay the intent. |
| 1g–h | No author on the carried parts in orchestrator/seatCommand.ts:2280 | handoffDigest.ts:163 splits history and notes, seatCommand.ts:2476–2487 summarizes or quotes them, including links. |
| 5b | No author update in orchestrator/seats.ts:688 | Refresh replaces an unreserved older mandate under the existing key. |
| 2a–f | Direct human and helper launches have no prompt author in agent/spawnCommand.ts:1047–1051. Only seats pass one. | agent/registry.ts:5787,10374 stores seat identity, launch authority and workspace. runtime/structuredSpawn.ts:2964 infers other authors at startup, hold and recovery. src/app/api/spawn/admission.ts:43 classifies by headers. |
| 2g | No author in pipelines/engine.ts:19809,19129,19278,23499 at create, add, reorder, remove and override, or :22137 for draft task and spec edits | Activation, runtime switch and receipt at :14247,12276,1106 use container lineage. legacyReviewDefinition.ts:341,385 replaces and restores definitions. |
| 2h | pipelines/engine.ts:20861,20906 stores the control actor. The member id stays outside that field. | :20917 renders input, :10299 resumes and :3529 supplies controller attribution. Continue-review at :21004–21012 only replays a prior grant or refuses, with no new text writer. |
| Flow | No live flow launch writer remains (docs/design/retire-flows.md). agent/registry.ts:640 retains legacy membership. | runtime/structuredSpawn.ts:2966 uses container kind alone. runtime/structuredRecovery.ts:936 resumes a host without ordering text. |
| 3a–c | runtime/http.ts:368,386 stamps verified board, phone and tool answers | Journal and ordinary delivery share the dispatch check. |
| 4a,c,d | orchestrator/relay.ts:152–161,268 sets the sender or voice origin and recovers original sends | seatChannel.ts:218,231,297–307 copies held, edited and journaled versions to the successor. Its :160 falls back to the predecessor’s latest writer. |
| 4b | orchestrator/deputyCommand.ts:335 stores human id and sender. No fixed member for an agent. | deputies.ts:219,354 reads and writes the ask. deputyCommandPorts.ts:125 recomputes agent attribution on delivery. |
| 5c–f | runtime/structuredMessageDelivery.ts:591,1624 and runtime/nativeQueueHttp.ts:124,290 store command origins | agent/registry.ts:3942,4504 reads and compares claims. team/authorship.ts:26 checks old submission keys against the recipient. runtime/structuredDeliveryQueue.ts:2166 and runtime/queuedAuthor.ts:16 check at dispatch and withdrawal. |
| 6a–d | src/app/api/tasks/[id]/send/route.ts:138–160 stamps sends. prototypeReview/decision.ts:357,420 records adoption and decisions. telegram/bot/reportReplies.ts:44,129 admits owner replies. | Controller notices, board, tick, deputy notes and recovery use the ordinary queue. runtime/agentMessageAuthor.ts:49 supplies controller identity. |

## Admission and recovery

The authenticated writer calls `admitTextAuthor` in `src/lib/runtime/messageOrigin.ts`. A named member and an explicit installation order have distinct representations. An agent acting for the owner keeps that fact through subsequent turns. Delivery reads stored origins. A legacy member claim must match the recipient. A successful lookup without proof refuses the message. An unavailable access check keeps accepted work pending. Failure to identify the sender before reservation leaves the request retryable.

- Launch and seat commands capture the order before handing it to the registry. A conversation capability takes precedence over browser headers. Replacing pending text replaces its author and associated seat authority together.
- Each rotation separates the new handoff from earlier sections. The history retains all contributing authors. Composition checks each source before summarization and checks again after it. An inseparable digest is omitted as a unit if any contributor loses access.
- Stage definitions retain the prompt author through graph edits, activation and runtime switches. A decision answer has its own actor and origin. Retried inputs keep their contributors. The controller supplies an origin for its own continuations.
- Dispatch and revocation use `queuedAuthorAccess` in `src/lib/runtime/queuedAuthor.ts`. Withdrawal uses the primary author. A contributor cannot withdraw the order. The existing seat, Telegram and account checks still apply.

## Regression coverage

The matrix crosses revocation and loss of project access with waiting, boot and recovery. Each test checks the receipt and host writes. The queue tests use fixture hosts. No external agent starts.

| Rows | Evidence |
|---|---|
| 1a–f | Seat commands exercise new and existing targets. The journal matrix checks the resulting author shapes in all three phases. |
| 1g–h | Operator and tick successors omit inaccessible notes and history. Failed membership reads leave the previous order intact for retry. |
| 2a–f | Direct and nested launch tests submit conflicting body metadata, change who directs the parent, and replay receipts in a fresh executor. |
| 2g–h | `src/lib/pipelines/resolveDecision.test.ts` drives creation, edits and decisions through the engine and its production spawn adapter to reservation. The journal exercises the new attempt and the continuation port. Recovery here rebinds the queue. |
| 3a–c | Board and phone use the same answer handler. Tool answers carry the authenticated sender. |
| 4a–d | Relay, parallel question, voice and seat copies exercise journal delivery. `src/lib/orchestrator/seatChannel.test.ts` also redirects a member and an owner independently of the predecessor’s latest writer. |
| 5a–b | Reuse the same rotation key in both caller orders, with current and previous intent formats. |
| 5c–f | Cover a foreign key, restart, edited text, an old submission and an unresolved agent. |
| 6a–d | Task, form, prototype, Telegram and controller rows exercise their admitted origins at the journal boundary. |

The journal matrix lives in `src/lib/runtime/structuredDeliveryController.migration.test.ts`. Shared transport rows exercise delivery of the captured origin, without simulating each front end.

## Check for future writers

`src/lib/runtime/messageOrigin.test.ts` scans production source with the TypeScript parser. It checks admission arguments, launch records, deputy asks, decisions and stage edits. Forwarding adapters, client previews and host-only recovery are identified in the test. This is a structural check of known storage boundaries. Behaviour tests separately check which authenticated person each writer chooses.

In an isolated checkout the unmodified check passed. Adding one temporary
writer at a time produced the following failures. Each run exited with code 1.

| Temporary writer | Diagnostic |
|---|---|
| Structured message | `enqueueStructuredMessage requires origin` |
| First launch | `beginSpawnRequest requires promptOrigin` |
| Fixed operator on creation | `createPipelineFromRequest requires authenticated briefer` |
| Draft edit without a caller | `patchPipeline requires actor` |
| Card details included in stage input | `taskDetails requires author` |

## Upgrade and replay

The reader distinguishes an absent field from a person whose identity is missing.
Old stage definitions, answers, activations, launch receipts and seat orders can
lack an origin. Use the answer’s recorded member, the launch or lane workspace,
the seat binding or the deputy’s recorded member as applicable. With no person
evidence the installation ordered the work. This applies on solo installations
and on installations that added a team later. No store rewrite is required.

An explicit teammate mark survives a missing team store. Only a matching
submission and recipient can resolve an old human mark. A missing match gives
`message-author-not-found`. A read error defers the write. A known member who
lost access gives `message-author-access-lost`. Contributors need access too.
The queue checks again when it can write, including after a restart.

| Writer | Durable identity and delivery |
|---|---|
| Pipeline create, graph edit and MCP draft edit | The server resolves the caller. A patch carrying new text requires an actor. A changed field gets its own author. The launch uses the bound stage definition, task, spec and activation input. |
| Draft from a conversation | The captured conversation and the signed-in requester supply the member evidence. Rechecking the pinned source includes its member. The draft grants no creator authority to the source. |
| Local launch | The controller sends as an agent with role `pipeline`. The personal identity travels in `teammateId` and `contributors`. A legacy launch can recover its container from registry membership. |
| Cloud launch | `projectAuthorAccess` checks the same membership and project as local delivery before submission, after prompt preparation and at the transport guard. An interrupted Claude submission checks again before continuing. A complete journal can recover its receipt. |
| Decision and publication retries | The answer identity follows the input through cursor changes, adoption, provider replacement and both repair rounds. A later stage can return to the original producer. Each activation retains its client attempt id. A dispatching activation waits for its receipt and never gets a second launch permit. |

The writer test also rejects a fixed operator briefer, a text patch without
an actor and an untracked assignment of task details. Its controls exercise
each diagnostic independently. The MCP schema declares the shape of the
field. The existing assignment in `src/lib/pipelines/stageInput.ts` is the
one known exception for card details.

## Open paths

- **Finding 5** covers the task card title or text used to create a draft
  and the live card details joined by `stagePromptContext`. The task store
  and the stage join still need to retain the people who wrote those fields.
- **Finding 6** covers the note saved through `seat_tick_settings`. Its
  contents can still enter the wake message under the controller’s identity.
  The setting writer and the wake renderer need a shared author record.
