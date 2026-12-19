# Voice Delegatus across projects

Status: design, refreshed 2026-11-30 against `origin/main` at `8bb31262c3`. The
first version of this note was written on 2026-10-11 and reviewed then. This
revision rechecks every file, line, tool name and flow it cites, removes what
shipped or went obsolete, and keeps the implementation as small slices. A review
of that revision found eleven gaps; §10 says where each is answered. It changes
no product code.

## 0. Originating requirement

Operator, by voice, 2026-10-11 about 11:09 UTC. English paraphrase of the
relayed summary; the original wording stays private:

> The voice Delegatus should be able to start work in other projects: create an
> orchestrator there, give it a task, and set up the project folder or preset.
> The operator gives a project name and optionally a prompt or mandate, and the
> orchestrator launches at once. The voice also needs tools to list all projects
> with brief information, to read recent conversations of other projects'
> orchestrators only, and to message them. Assess feasibility, propose a design
> and name the permissions and constraints.

## 1. Decisions in one page

The operator answered four questions on 2026-10-11. The answers still govern
this design. Two of them changed in effect since then, and the table says how.

| # | Decision (2026-10-11) | Today |
| --- | --- | --- |
| D1 | **Bootstrap plus relay.** The voice creates the orchestrator after a spoken confirmation. That orchestrator creates the board task and starts the work. Voice never writes a board task itself; this keeps the 2026-10-10 decision that actions go through the orchestrator (`docs/design/voice-tools-and-spend.md:5`). | Holds. |
| D2 | **One default parent folder; the voice then proposes a child folder for a name-only project.** | Superseded by shipped work (§2): the server picks the folder from the name alone under a conventional parent. The voice asks for no folder and persists no parent choice. |
| D3 | **A supplied prompt is the operator's objective, appended to the standard mandate**, with its size checked before launch. | Holds. The measurements in §5 are redone. |
| D4 | **Any active team member may bootstrap by voice**, matching browser creation. | Narrowed by shipped work (§2): every voice route is owner-only, so a call belongs to the solo operator or the team owner. |

Feasibility: high for discovery, reads and messaging, and moderate for
bootstrap because a folder, a seat and a first message cannot be one atomic
step. A generic agent launcher, a project-template engine or a new orchestration
service would exceed the requirement and stay out.

## 2. Shipped since October, and what that removed

Every row was read in current `main`.

| Area | What shipped | Effect on this design |
| --- | --- | --- |
| Project directory | `list_projects` is a voice read: name, handle, in-view flag, orchestrator flag and open-task count, with `all` to include projects that have no seat (`src/lib/voiceCompanion/boardReads.ts:12`, `src/lib/voiceCompanion/projectNames.ts:8`, `src/lib/voiceCompanion/tools.ts:80`, `src/lib/voiceCompanion/readSchemas.ts:24`). It arrived with the shared project resolution in PR #2845. The read stops at 3,200 bytes of rows, returns `more: true` and has no cursor (`boardReads.ts:111`–`116`; `readSchemas.ts:24` takes `all` only). A review probe in isolated state with `all: true` returned 31 of 50 projects. | The October proposal for a new `list_projects` tool is dropped, but the shipped read is not a complete directory: §5.1 adds a bounded continuation. A one-line description per project stays deferred. |
| Orchestrator reads | `orchestrator_messages` (PR #2681) and `orchestrator_actions` take a project name and read that project's seat only (`src/lib/voiceCompanion/tools.ts:89`, `src/lib/voiceCompanion/readPaths.ts:70`, `:84`). `show_orchestrator_message` and whole-reply reads came with `orchestrator_actions` in PR #2941, `reread_orchestrator_report` in PR #2752 (`src/lib/voiceCompanion/tools.ts:104`, `:132`). | Foreign seat reads need no new tool. Only the fence in §5.2 remains. |
| Delegation to a named project | `request_orchestrator_delegation` (the tool: PR #2642; the named-project parameter: PR #2752) accepts a project name and sends at once; asking first is the model's own exception through `confirmation_reason` (`src/lib/voiceCompanion/tools.ts:140`). The ask limit is 4,000 characters (`src/lib/voiceCompanion/liveGate.ts:11`). | The first-use foreign-target readback in §5.3 is still open. |
| Codex backend | The Codex adapter (PR #2706) gained its conversation tools in PR #2746 and the choice between the API and Codex V3 in PR #2767. It exports the whole registry as `dynamicTools`, delegation tools included, and dispatches `item/tool/call` into the same registry (`src/lib/voiceCompanion/codexProvider.ts:68`, `:152`). | The October prerequisite "Codex write-tool admission" is met. A new registry entry reaches both backends. |
| Extra MCP tools | Approved MCP servers join a call as extra tools, owner only (registry PR #3157, joining a call PR #3251; `src/lib/voiceCompanion/sessionConfig.ts:95`, `src/lib/voiceCompanion/server.ts:31`, `docs/design/voice-extensible-tools.md`). | No bootstrap tool is exposed through that path; first-party tools stay in the compiled registry. |
| Create a project by name (PR #3566) | `POST /api/projects/create` without a root calls `createProjectByName`: a slug of the name under `defaultProjectsParent()` (`$HOME/Projects`, or `$HOME/projects` when only that exists), an exclusive `mkdir`, a numeric suffix on collision (the loop advances on `EEXIST`, `src/lib/projects/createByName.ts:91`–`107`), and `DUPLICATE_NAME` when a visible project has the same name (`src/app/api/projects/create/route.ts:59`, `src/lib/projects/createByName.ts:60`, `src/lib/projects/suggestionRoots.ts:50`, `docs/design/create-project-by-name.md`; PR #3566). | Replaces the October folder-choice flow. The voice asks only for a name. The allocator has no operation key and runs `mkdir` before registration, so §5.4 and §5.6 add a readback rule and a durable claim. |
| Team workspaces | PR #3255. Every human route has a workspace decision. A member reaches only routes marked `project` or `collection` inside their workspaces (`src/lib/team/gate.ts:199`, `src/lib/team/workspaceRoutes.ts:1`). All voice routes are `owner` (`src/lib/team/workspaceRoutes.ts:263`, `:267`, `:270`), and an unknown route is owner-only (`:285`). | A voice call belongs to the solo operator or the team owner, who sees every workspace. The per-member authority rows of the October draft collapse (§4). |
| Seat rotation | A rotation with no requested mandate starts the successor on the current default core; an explicit mandate keeps its own core (`src/lib/orchestrator/seatCommand.ts:1773`–`1784`). Handoff history goes to a summarizer only when there is prior history or a prior handoff to compact; a first rotation renders without it (`seatCommand.ts:1946`–`1970`). | An objective cannot ride inside the incumbent's mandate text. It needs its own stored field (§5.5). |
| Prompt version | `ORCHESTRATOR_PROMPT_VERSION` is 73 (`src/lib/orchestrator/prompt.ts:125`). | The October byte figures are retired. |

No code for a voice `create_orchestrator`, a project objective field or a
foreign-target readback exists on `main` (searched `src` for `projectObjective`
and for any voice tool of that name; both absent).

## 3. Verified starting points

| Surface | Current behavior and constraint |
| --- | --- |
| Voice registry | `COMPANION_TOOL_REGISTRY` owns definitions, the execution allowlist and strict argument validation (`src/lib/voiceCompanion/tools.ts:98`, `:215`). The API backend sends `COMPANION_TOOLS` plus any added snapshot (`src/lib/voiceCompanion/sessionConfig.ts:95`). Voice has no tool that creates a seat or a project. |
| Project resolution | `resolveProject` (`src/lib/voiceCompanion/readPaths.ts:132`–`154`) tries, in order: the in-view project when its label (or an empty name) matches; a project handle; an exact presented-name match, filtered to seated projects only for the orchestrator tools; a duplicated display name with exactly one live-seat match, which selects that project; a single named match; and only then the shared resolver, which refuses unknown or ambiguous names with candidates. So an in-view match or a handle returns before any seat filter, and a duplicated label silently prefers its seated twin. Those preferences stay for reads. A bootstrap or a first send to another project adds a stricter step in §5.3 and §5.4. |
| Reads of other projects | Generic reads accept a project name and check only that a handle belongs to the named project (`src/lib/voiceCompanion/boardReads.ts:121`). `conversation_messages`, `search_transcripts` and `agent_activity` therefore read any worker conversation of another project, which is broader than "orchestrators only". |
| Admission | A delegation needs a recipient; a project without a seat refuses `no_orchestrator` before a proposal is stored (`src/lib/voiceCompanion/admission.ts:404`, `:411`). Confirmation rechecks expiry and the seat (`:445`). |
| Voice delivery | Delivery goes in-process through the conversation-host route as a server-derived actor (`src/lib/voiceCompanion/deliveryPaths.ts:32`). |
| Call identity | `companionStarter` yields a solo-operator marker or an active member id (`src/lib/voiceCompanion/http.ts:9`–`12`); the call stores only that (`src/lib/voiceCompanion/storage.ts:88`). The cookie session behind the request is not recorded. Sign-out revokes the session row only (`src/lib/team/members.ts:573`–`582`), so an owner whose starting session was signed out or revoked stays owner and active, and `server.ts:25`–`31` reads only the member. The gate already refuses non-owners. |
| Seat creation, MCP | `create_orchestrator` posts to the seat route with mandate, prompt version and a derived key (`src/lib/mcp/bindings.ts:6289`). `send_message_to_orchestrator` can create a missing seat first, with a derived key (`src/lib/mcp/bindings.ts:6373`). Voice delegation has no equivalent. |
| Seat route | The route rejects cross-origin requests, then requires operator authority before reading the body (`src/app/api/orchestrator/seat/route.ts:250`, `:257`). |
| Seat command | `executeOrchestratorSeatRequest` owns durable intent and replay (`src/lib/orchestrator/seatCommand.ts:1079`). The mandate is upgraded, then measured by `mandatePreflight` before any intent exists (`:1144`, `:1163`). An existing seat refuses replacement with `already_designated` (`:1323`). The launch folder (`resolveOrchestratorCwd`, `:300`–`314`, called at `:1435`) comes from, in order: an explicit request cwd; a non-empty `LLV_ORCHESTRATOR_CWD`, which is returned before any project lookup; the newest usable launch folder among the project's conversations; then `recordedProjectRoot`. A newly registered folder with no conversation resolves through the last of these, but only when the override is unset. |
| Folder registration | `createManualProject` bounds the target, checks the type and the duplicate identity (`src/lib/projects/curation.ts:101`). The create route owns the visible-name and alias checks that `createProjectByName` needs (`src/app/api/projects/create/route.ts:99`, `:118`); no in-process entry exists. |
| Worktree grouping | Discovery and launch folders keep using `projectInfoFromCwd` (`src/lib/scanner/describe.ts:862`). Observed order (`:883`–`907`): Claude scratchpad and handoff-digest recognizers, the OpenClaw workspace, then `worktreeFromPath`, `worktreeFromNested` and the live git-file pointer (`liveWorktree`) in that order; when none matched and the `.git` marker is gone, the recorded resolution and the persisted cwd map; and only last the bare Codex path hint (`worktreeFromCodexPath`). A Codex-shaped path with a live git pointer or a saved resolution therefore resolves through those, not through the path hint. The invariant of AGENTS.md ("Worktree → project grouping") is the acceptance, not this order: a deleted checkout still groups under its parent, and live and deleted checkouts of one repository resolve to one project. A key that changes later is joined by project succession (`src/lib/projects/succession.ts:84`, `:107`). |
| Presets | Orchestrator engine, model and effort come from the shared launch profile; role mappings are global. Folder registration creates no template or named preset. |

## 4. Authority

A voice call is startable only by the solo operator or by the active team
owner, so one rule covers every row of the October table.

| Caller | Reads, messages and bootstrap |
| --- | --- |
| Solo operator who started the call | Allowed after the bound confirmation. |
| Active team owner who started the call | Allowed after the bound confirmation. Authorship of delivery stays with that owner. |
| Ordinary member, revoked or downgraded owner, a signed-out, revoked or expired starting session, another call owner, anonymous client | Refused. The gate refuses voice routes for non-owners (`src/lib/team/workspaceRoutes.ts:263`), and the new tools recheck the owner-and-active predicate that owner-only voice features already use (`src/lib/voiceCompanion/server.ts:28`, `:31`). |
| Backing model, Codex thread, worker or service alone | No authority. Tool output is input to admission, never identity. A `startedBy`, `operator`, member id or capability inside arguments refuses. |

Rules that keep this true:

- Recheck the predicate before every effect and again after each await that
  precedes an effect. A store that cannot answer refuses and never falls back to
  solo authority.
- **Bind the originating session.** On a team install the call records the id
  of the cookie session that started it (the stored hash `requestSession`
  returns as `live.session.id`; the cookie value is never kept) beside the
  member id, so the owner predicate alone is no longer the only check. Before
  each new effect, and again after each await that precedes one, the predicate
  also requires that exact session row to exist, belong to that member, be
  unrevoked and be within its absolute expiry (`sessionIsLive` without the
  idle clock, which only browser requests advance and a call does not). Another
  live session of the same owner grants nothing. A solo install has no member
  session, so the rule applies to team installs only. Effects are a proposal
  commit, a confirmation, a folder claim, a seat command and a send; recovery of
  an intent or receipt that was already admitted needs no session and stays
  readable and replayable by its key, as §5.6 requires.
- Do not manufacture a same-origin HTTP request with omitted agent headers and
  call it human authorization. Add one small in-process admission function for
  the voice branch of the seat command. A caller cannot mint its proof; it
  consumes an admitted bootstrap proposal that belongs to the verified call.
- A project created by an owner with no workspace stays Unassigned and visible
  to the owner alone until the Team page places it
  (`src/lib/team/workspaces.ts:276`). Placement is not a voice action.
- Never expose account inventories, usage windows, routing bindings, secrets,
  member or session credentials, home paths or raw launch errors to either
  backing model or to speech. Apply field allowlists and credential masking
  before truncation and caching. Speak bounded errors such as "launch
  unavailable; open setup".
- A confirmed send authorizes that request only. It grants the receiving
  orchestrator no deploy, publication, deletion, account or service permission.

## 5. Design

### 5.1 Tools

Strict nullable schemas in the existing registry. Project names are selectors;
canonical keys and handles are internal and never spoken. Authority, operation
keys and account selection come from the server.

| Tool | Contract | Truthful result |
| --- | --- | --- |
| `list_projects` | Shipped, plus a nullable opaque `cursor` and a `next_cursor` in the reply. Rows keep one total order (folded display name, then handle). The cursor encodes the last row's sort key, not an offset, so a project added or removed between pages skips and repeats nothing. Each page keeps the 3,200-byte row budget; `more: true` always comes with a `next_cursor`. A cursor the server cannot read, or one from another call, refuses. A call follows at most eight pages for one question and then says how many projects it has read of the total. With `all: true` the walk reaches every visible project, seatless ones included. | Names, seat flag, open tasks, and the count read of the total. |
| `orchestrator_messages`, `orchestrator_actions` | Shipped, with the foreign-seat fence of §5.2. | Recent replies and actions of that project's seat. |
| `request_orchestrator_delegation` | Shipped, plus the first-use foreign-target readback of §5.3. The description names cross-project behavior. | Sent, queued, unknown, refused or awaiting confirmation, always naming the resolved project. |
| `create_orchestrator` (new) | Required `project` name and `target_kind` (`existing_project` or `new_project`); nullable `objective` and `initial_task`. | Prepares one bootstrap proposal, then reports awaiting confirmation, starting, ready, already exists, refused, partial or outcome unknown. Never rotates, adopts a worker or replaces a seat. |

Voice exposes no rotation, deletion, role-mapping, account or arbitrary
worker-send tool.

### 5.2 Foreign-seat read fence

For a project other than the call's start project, refuse `search_transcripts`
and `agent_activity` with a safe reason that points to `orchestrator_messages`.
`conversation_messages` accepts only that project's active seat handle. The
checks run right after project resolution and before any ledger lookup, in the
backend dispatch (`src/lib/voiceCompanion/liveSession.ts:1167`) and in the
registry read path (`src/lib/voiceCompanion/boardReads.ts:105`). Compare against the
project frozen at call start, so switching the browser view widens nothing.
Resolve the active seat before building the cache key, and discard a result
whose seat rotated while it was awaited. Local reads keep their scope.

### 5.3 Foreign-target readback

Today a send to a named project goes out at once (`tools.ts:140`). A misheard
name then reaches the wrong orchestrator. For each canonical project other than
the call's start project, the server forces the first send into the existing
confirmation proposal, even when `confirmation_reason` is null. The readback
names the resolved project and the whole request. A yes on a later turn sends;
no, cancel and expiry send nothing. Confirmed projects are stored in the call;
later sends to them go out at once, and the result names the destination.
Switching views, listing projects and reading a foreign seat grant nothing. A
creation confirmation that names the target also satisfies this rule.

Because shipped resolution prefers the in-view project, a handle and a seated
twin (§3), the readback does not rely on it. For a foreign send and for every
bootstrap, resolve with the exact canonical key, require that the spoken name
matches exactly one visible project by folded display name with no seat or view
preference, and otherwise ask with safe disambiguating labels. The proposal
stores the canonical key, and the confirmation names that project's display
label.

### 5.4 Bootstrap

`create_orchestrator` is a new proposal kind beside delegation. A proposal needs
a recipient today; a bootstrap has a project or folder target and no recipient
yet, so it gets its own discriminated record in call storage with the same
confirmation card, expiry and resolver.

- **Existing project.** Resolve the exact canonical project. An unknown name
  refuses with near matches and never proposes a folder. A project with a live
  or pending seat returns that state and allows a separate task or message
  request. **Launch folder.** The seat command's order has an escape that would
  bypass the target's record: a non-empty `LLV_ORCHESTRATOR_CWD` wins over every
  project lookup when the request carries no cwd (§3, "Seat command"). Voice
  therefore never leaves the cwd unset. It resolves the folder itself with the
  order minus the override (newest usable launch folder of that project, then the
  recorded root; for a project just created, the folder the creation returned),
  passes that as the explicit request cwd, which outranks the override, and
  checks that `projectInfoFromCwd` of the result names the target's canonical
  key before the seat command runs. A mismatch or no usable verified folder
  refuses. Never fall back to the Viewer's cwd.
- **New project.** Allowed only with explicit new-project intent. The name goes
  to the same creation logic as the create route: duplicate visible names refuse
  with the twin's name, and the server picks the folder, so no path or parent
  enters speech or provider prompts. Compare the name against known names with
  Unicode normalization, case folding and a small edit distance, and ask for
  clarification on a near match instead of creating a lookalike.
  `PARENT_IN_REPOSITORY`, `OUTSIDE_ROOTS` and `NO_FREE_FOLDER` become bounded
  spoken errors.
- **Readback and folder allocation.** The shipped allocator picks the first free
  slug or suffix at creation time and advances on `EEXIST` (`createByName.ts:91`
  –`107`). The confirmation therefore authorizes allocation by name, not a
  folder the readback promised. The readback says "new project <name>, the
  server picks its folder" and never names a candidate. After allocation the
  result reports the actual folder label (the final path segment only, no
  parent), including a suffix. A folder claimed by someone else between the
  readback and the yes moves the allocation to the next free name and is not an
  error; running out of names is `NO_FREE_FOLDER`. The readback also
  distinguishes "existing project <name>" from the new one and names the
  objective and any initial task.
- **Execution order:** validate authority and plan, await confirmation, revalidate
  (including the originating session, §4), claim and register the folder when
  new (§5.6), run the seat command once with a derived key and the explicit
  cwd, observe mandate settlement, then deliver the optional task request. Do not
  initialize git, clone, scaffold, install or create remote repositories. A plain
  directory is already a project; adding an origin later is handled by project
  succession.
- **Preset** means the existing default launch profile and account routing,
  including per-project account restrictions. Voice cannot change role presets
  or bindings.

### 5.5 Objective and size

The supplied objective is stored apart from the core, as optional
`projectObjective` on the pending and active seat record, beside the existing
`promptVersion` (`src/lib/orchestrator/seats.ts:595`, `:677`). The delivered
mandate is the approved core, a `\n\n## Project objective\n` separator (23
bytes) and the objective, composed on the server.

Rotation starts on the current default core (`seatCommand.ts:1778`), so the
objective survives rotation and standard-core upgrades only when composition
adds the stored field again, exactly once. Browser upgrade and rotate draft
(`src/components/orchestrator/seatState.ts:399`) use the same composition; an
explicit full custom-mandate replacement in the browser clears the field, and
voice offers no replacement. Seats without the field keep their behavior; never
infer an objective from old prose. A replay of an admitted intent keeps its
frozen core, version and objective.

Measured on `main` at `8bb31262c3` with `mandatePreflight` under isolated state
(2026-11-30): the delivered default is **30,299 bytes** and spawn launch
overhead **293 bytes**, against the **32,000-byte** structured envelope
(`src/lib/runtime/structuredContent.ts:40`, `src/lib/orchestrator/handoffDigest.ts:322`).
Spawn room is **1,408 bytes**, which leaves at most **1,385 bytes** of
objective after the separator, before any rotation reserve. The October rotation
figures are retired because the composer changed since (summarized history,
`renderRotationMandate`). Slice 5 remeasures them.

Objective ceiling: `min(1,000, spawnRoom − 23, mandatoryRotationRoom − 23)`
in UTF-8 bytes, clamped at zero, where the rotation room comes from the real
composer with no history, the largest mandatory handoff and the live role table.
The 4,000-character ask gate gives no byte guarantee, so a refusal returns the
actual limit and asks the operator to shorten the objective. Never truncate it
or edit the core to make it fit.

**Transforms that rewrite text.** Size is not the only way an objective loses
bytes. Delivery calls `orchestratorMandateForDelivery`, which strips every role
table from the mandate and re-renders one at the end: `withoutRoleTable` removes
text from `ORCHESTRATOR_ROLE_TABLE_HEADING` to the next blank line
(`src/lib/orchestrator/prompt.ts:754`–`761`, `:816`–`818`), so a short objective
with that heading followed by a goal line passed `mandatePreflight` in an
isolated probe and the goal line was gone from the delivered mandate. Rotation
splitting discards history and handoff headings the same way
(`src/lib/orchestrator/handoffDigest.ts:124`–`139`). The design refuses before
any effect an objective that contains a line equal to any heading those
transforms recognize: the role-table heading, `HISTORY_HEADING`,
`HANDOFF_HEADING` and the objective separator itself. The list is read from the
exported constants and from a single `reservedMandateHeadings()` the transforms
share, never copied. The alternative, composing the objective after the role
table, is rejected because it changes the delivered layout of every seat. The
refusal says which kind of line to remove, without echoing the objective.
Acceptance runs the real delivery and rotation transforms, not a stub.

### 5.6 Recovery

Folder registration and the seat store cannot be one transaction. Persist each
step's outcome and derived key before dispatch, and resume an unfinished step
with its original key. A launch failure after registration keeps the folder and
says what remains.

**Folder claim.** The shipped allocator has no operation key and no journal: it
runs `mkdir` and then `createManualProject` (`createByName.ts:21`–`33`,
`:98`–`107`), so a replay after a stop between the two sees `EEXIST` and takes
the next suffix, and a replay after registration meets the `DUPLICATE_NAME`
check (`:67`–`73`). The voice branch adds a durable claim in the call's step
journal, written in four steps: (1) `intent`, naming the operation key, the
normalized name and the candidate path, persisted before `mkdir`; (2)
`created`, recording the directory's device and inode read from the directory
this call made, before registration; (3) registration through
`createManualProject`; (4) `registered`, holding the project key. A replay with
the same key reads the claim first, before the name twin check, and acts on
what it can prove:

| Journal state at replay | Action |
| --- | --- |
| `registered` | Read the project back from the catalog by that key and report it. No allocation. |
| `created`, and the directory at the candidate still has that device and inode | Ours. If the catalog already holds a project rooted there, journal `registered` and report it; otherwise register and continue. |
| `intent` only, candidate exists | Ownership cannot be proved, because a peer may have made it. Report a partial outcome ("a folder may exist; nothing registered or adopted"), start no second folder, and require a new confirmation for another attempt. |
| `intent` only, candidate absent | Nothing was made; allocate again under the same key. |
| `created` but device or inode differs, or the folder is gone | Report partial and stop. Never adopt it. |

Acceptance for slice 4 stops the process after `mkdir` and before `created`,
after `created` and before registration, and after registration and before
`registered`. Each case also runs with a competing directory of the same name
created while the process was down. In every case there is at most one new
folder, no peer's folder is registered, and no `DUPLICATE_NAME` appears for the
operation's own project. Never delete an operator directory as compensation. A lost
launch or send answer recovers the recorded intent or receipt; never issue a
fresh key or resend to a successor while the first outcome is unknown. After
hang-up, receipts are read-only and no new step starts. "Starting", "mandate
delivered" and "task request queued" stay separate outcomes. Duplicates are
folded by call, originating turn and normalized target and content, across
provider call ids and reconnects.

### 5.7 Both backends

One registry entry feeds the API function tools, the speaking prompt's capability
lines and the Codex `dynamicTools` (`tools.ts:98`, `sessionConfig.ts:41`,
`codexProvider.ts:68`), so each slice below lands for both adapters at once. A
transport call id never becomes a logical-operation identity. Run identical
fixtures through each adapter. A schema either adapter cannot carry returns an
explicit unsupported result, with no silent provider switch.

## 6. Failure cases and required behavior

| Case | Required behavior |
| --- | --- |
| Duplicate or unclear project name | Safe disambiguating labels and a question; no folder, launch or send. |
| Misheard name resolves to another valid project | First send needs a later-turn yes; zero deliveries before it; the result names the project. |
| Unknown or near-miss name for an existing project | Refuse with candidates; never create a folder from it. |
| Same visible name as a project | `DUPLICATE_NAME` becomes "that project exists" with its name. |
| Preferred folder name already taken, also between readback and yes | The allocator takes the next free name; the result reports the actual folder label. Only exhaustion refuses (`NO_FREE_FOLDER`). |
| Stop between folder creation, registration and the stored outcome | The claim of §5.6 resumes with at most one folder, or reports a partial outcome when ownership cannot be proved; no peer folder is adopted. |
| Parent inside a repository, outside allowed roots, no free folder | Bounded spoken error; nothing created. |
| More projects than one page | Continuation by cursor; the answer says how many were read of the total. |
| Objective holds a reserved heading line | Refused before any effect, naming the kind of line to remove. |
| `LLV_ORCHESTRATOR_CWD` set to another project's folder | Voice passes its own verified cwd; a result that does not name the target's key refuses. |
| Existing or pending seat, concurrent browser creation | Return the existing or in-progress state; no rotation, no second mandate. |
| Objective too large | Refuse before folder or seat effects, with the byte limit. |
| Owner status, starting session or call ends while waiting | The next effect refuses, also while another session of the same owner stays live; an admitted receipt stays readable; identity never falls back to solo. |
| Repeated tool call, handoff or restart | Original keys recover at most one registration, launch and delivery. |
| Foreign worker handle, search, stale cursor or cached read | Refused before any read; rotated seat cursors refuse. |
| Task request accepted but no report | Say sent or queued, or outcome unknown. Never claim a task exists; only the proof of §7 (optional covers key) or an observed task allows it. |
| Deleted worktree or key succession | Discovery groups under the parent project key; launch needs a usable verified folder. |

## 7. Slices

Estimates are engineer-days for one engineer who knows this code, including
focused tests and review. Total: 8–9.5 days, the sum of the rows below. The
October draft said 7–10; discovery, the name-only folder flow and the Codex
write path shipped since, and this review added continuation, session binding,
the folder claim and the transform checks. Each touched test runs by explicit
path through `bash scripts/gate-slot.sh bun test <file>` with isolated HOME, XDG,
TMPDIR and `LLV_STATE_DIR`.

| Slice | Effort | Acceptance |
| --- | --- | --- |
| 1. Complete discovery and foreign-seat read fence | 1 day | A fixture with more projects than one 3,200-byte page (50 or more, some without a seat) reaches every visible project through `cursor` with `all: true`, on both adapters; a project added or removed between pages skips and repeats nothing; an unreadable or foreign cursor refuses; the walk stops at eight pages and says how many were read of the total. Foreign `orchestrator_messages` works. Foreign `search_transcripts`, `agent_activity` and a worker `conversation_messages` handle refuse before any read or ledger lookup, including with a preseeded cache. Switching the browser project does not widen the fence. Seat rotation invalidates old cursors and held reads. Local reads are unchanged. Tests: `tools.test.ts`, `boardReads.test.ts`, `readPaths.test.ts`, `liveSession.test.ts`. |
| 2. Foreign-target readback and session binding | 1.5 days | A first send to another project becomes a proposal despite a null reason; zero deliveries before a later-turn yes; cancel and expiry send nothing; later sends to the confirmed project go at once, also after seat rotation; a new call asks again. The readback resolves by exact canonical key and asks when a duplicated label or an in-view or seated preference would have chosen for it. Team installs: the call stores the originating session id; after that session is signed out, revoked or past its absolute expiry the next effect refuses, also when another session of the same owner stays live and the member row is still owner and active, and also when the revocation lands at each await before the effect; a receipt already admitted stays readable and replayable. Owner-and-active recheck before every effect. Tests: `admission.test.ts`, `delivery.team.test.ts`, `tools.test.ts`, `http.test.ts`. |
| 3. Bootstrap for an existing project | 1.5 days | `create_orchestrator` with `existing_project` yields one readback, a later yes, then one seat command with a derived key and an explicit cwd; an existing or pending seat returns its state; an unknown name never reaches folder creation; cancel, expiry and hang-up produce zero effects; a lost launch answer recovers the same intent. With `LLV_ORCHESTRATOR_CWD` set to another project's folder, and with a target that has no live checkout, the launch folder is the target's verified one, or the call refuses on a key mismatch. The optional initial task is sent once after mandate settlement and a usable seat. **Task creation is part of the happy path:** the recipient fixture is an orchestrator double that, on the delivered request, creates one task in the target project through the real task store and starts work on it; the test observes exactly one new task in that project and the start of that work. A second fixture accepts the delivery and creates no task; its outcome stays "delivered" or "queued", never "task created". Tests: `admission.test.ts`, `seatCommand.test.ts`, `orchestratorTools.test.ts`. |
| 4. New project in the same operation | 1.5–2 days | In-process creation shares the route's visible-name, alias and bound checks; a duplicate name, a near match and a repository parent each refuse with a bounded message and no side effect; a taken preferred folder allocates the next name, including when it is taken between readback and yes, and the result reports the actual label; the project comes out Unassigned when workspaces exist and the answer says so. The folder claim of §5.6 passes its three interruption points, each with a competing same-name directory: at most one new folder, no adoption of a peer's folder, and no `DUPLICATE_NAME` for the operation's own project. Tests: `createByName.test.ts`, `curation.test.ts`, plus the slice 3 files. |
| 5. Objective metadata and byte ceiling | 2–2.5 days | The field persists through pending intent, activation, storage round trip and original-key replay. A version bump marks the seat stale; rotation and browser upgrade recompose the new core with the stored objective exactly once. Re-measure the delivered default, spawn room and rotation room, and pin them in tests. The ceiling comes from the real composer across the readable-current, readable-ancestor and no-predecessor branches. A multibyte objective over the ceiling refuses; at the ceiling, first and repeated rotations with full history keep the objective byte for byte and report any history loss. An objective with a role-table, history, handoff or separator heading line refuses before any effect. The delivery and rotation fixtures run `orchestratorMandateForDelivery` and `renderRotationMandate` and compare the exact goal bytes plus exactly one standard role table in the delivered mandate. Tests: `seats.test.ts`, `seatCommand.test.ts`, `seatState.test.ts`, `prompt.test.ts`, `handoffDigest.test.ts`. |
| 6. Rendered confirmation and parity | 0.5–1 day | Run the same discovery, read, bootstrap, send and cancel fixtures through the API and Codex adapters. Extend the existing floating voice companion cases in `src/components/kanban/kanbanBoard.browser.test.tsx` for the foreign-target readback, the existing and new-project readbacks, and the waiting, cancelled, partial and failed states in en and uk, light and dark. No per-issue driver. |

Whether a task exists is a separate claim from the slice 3 fixture, which uses
a double. In production the reported outcome stays "request delivered" or
"queued" unless the seat's own report proves more. The proof is optional and
only used when the operator asks whether the task exists: ask the seat
to pass the new task id as a raw `covers` key
(`src/lib/mcp/bindings.ts:4384`). The bridge store hashes it with the report's
write-time project key (`src/lib/bridge/store.ts:151`, `:925`), and a report
correlates to the delivered request through `correlatesDirective`
(`src/lib/bridge/types.ts:194`). Accept "task created" only when exactly one
task in the target project, created between the delivered receipt's `settledAt`
(`src/lib/runtime/sendSettlement.ts:367`) and the report time, hashes into the
stored `covers`. Without it the orchestrator's own report tells the operator
what happened.

## 8. Deferred

Direct voice board-task writes; full replacement of the standard mandate;
arbitrary worker reads or sends across projects; predecessor-seat browsing;
automatic rotation or replacement; one-line project descriptions in
`list_projects`; workspace placement by voice; cross-machine provisioning;
per-project membership ACLs; account, limit or routing inspection; role-preset
or account mutation; cloning, git initialization, remote repositories and
framework templates; shell, files or general MCP access for the companion; a
workflow engine for a two-step bootstrap; automatic rollback; a provider
migration; folder cleanup after an unproved claim.

## 9. Verification of this revision

- Every `path:line` above was read in the checked-out tree at `8bb31262c3` plus
  this note on 2026-11-30. `origin/main` then stood at `93c3d0bb5a`; its one
  later change touches the guide and the landing page only (`git diff
  --name-only`), so no cited source file differs.
- The byte measurements came from one `mandatePreflight` call on the current
  default mandate in a private HOME, state directory and control URL. Nothing ran
  against a live installation, and no voice call was started. The 31-of-50
  discovery count, the allocator suffix result and the stripped-objective result
  come from the reviewer's isolated probes; this revision re-read the code each
  one depends on (`boardReads.ts:111`–`116`, `createByName.ts:91`–`107`,
  `prompt.ts:754`–`761`) and did not rerun the probes.
- Behavior claims describe source. No backend or browser rehearsal ran for this
  document; those belong to the slices.

## 10. Where each review finding is answered

| Finding | Answer |
| --- | --- |
| Discovery stops at 3,200 bytes, no continuation | §2 project directory row, §5.1 `list_projects`, slice 1. |
| Originating session not bound | §3 call identity, §4 session rule, §6, slice 2. |
| Folder readback against allocator | §5.4 readback and allocation, §6, slice 4. |
| No recovery at the filesystem boundary | §5.6 folder claim table, slice 4. |
| Objective lost in delivery transforms | §5.5 transforms, slice 5. |
| Bootstrap acceptance ends at the send | slice 3 task-creation fixtures. |
| `LLV_ORCHESTRATOR_CWD` bypass | §3 seat command, §5.4 launch folder, slice 3. |
| Worktree resolver order | §3 worktree grouping. |
| Project-name resolution preferences | §3 project resolution, §5.3. |
| Missing PR provenance, rotation qualifiers | §2 rows. |
| Rotation measurements in the wrong slice, estimate total | §5.5 (slice 5), §7 total. |
