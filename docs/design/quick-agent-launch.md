# Quick agent launch: what shipped, what is left, and the seat's watch

Implementation brief, 2026-12-06. Base: `origin/main` at `3c363d2e`
(2026-12-05). Lane be662164, the successor of draft lane ebd839af, which never
started. Line references are to that base unless a row says otherwise.

## Originating requirement

- **2026-11-25, about 14:20 Kyiv, the operator (paraphrased from Ukrainian).**
  Now that Delegatus has a meta layer, launching an agent on a task should get
  easier as well. The window should have nothing extra and be simpler than the
  orchestrator panel, while looking like it. It offers the agent, the engine
  and, optionally, the project. With no project, the agent goes to a default
  Delegatus folder where all other work lands. The project's orchestrators
  learn from their tick that the operator launched an agent in their project
  by hand. They look at it so that its work is not lost, put it on the board
  when needed, and can push it when it stops on a needless question.
- **2026-11-25, about 14:24 Kyiv, correction (paraphrased).** The current path
  is inconvenient because it has two levels, and one of them is «new agent».
  Make it a properly designed sidebar item with an icon, next to Overview and
  under Legatus.
- Sources: the feature's board task, and the approved Legatus design v2.4
  (private record, 2026-11-25, §5.4, §5.6, §7.1 and §7.2). Version 2.5 of the
  same day keeps their substance.

**Later operator answers.** A later answer from the operator outranks this
brief and the pinned specification:

1. **2026-10-06** (`docs/design/new-agent-redesign.md:26-45`). Roles belong
   to the orchestrator. A launch form has no role control.
2. **2026-12-02, about 12:10 Kyiv, through Legatus (paraphrased).** The
   sidebar press put a draft on the board of a project picked by a rule the
   operator could not see. Creating an agent on a board makes sense only when
   the operator presses the button on that board. The sidebar press should
   open a separate window like the agent window, with the simplest form: type
   the question, and the agent starts. Everything after that works as an
   existing surface does.
3. **2026-12-02 19:22 UTC, answer to the prototype form of #4747.**
   - The operator chose variant 2: the window asks for the project, and with
     nothing picked the agent starts in the home folder.
   - Unsent text stays for the next press.
   - A press while the first agent still works opens a clean window. The first
     conversation stays a card on its board.

## 1. What already exists (checked 2026-12-06)

| Part | State | Where |
|---|---|---|
| Sidebar group Overview → Legatus → New agent, desktop | on main since #4690 (2026-12-02) | See [Desktop rail group on main](#desktop-rail-group-on-main) |
| The same group on the phone | on main since #4690 | `src/components/mobile/MobileProjectSheet.tsx:327-362`. Overview keeps `Layers` (`:328`). Rows are 44 px `MobileSheetRow`. A divider follows the group (`:364`). |
| Legatus item | a real row with no placeholder: the seat, screen and tick shipped in #4535 and #4690 | `src/components/legatus/railSystem.ts:5-16` |
| Thin line between the group and the projects | phone on main; desktop added by this lane (B1) | The desktop group at `ProjectRail.tsx:429-455` had no line on the base. B1 adds `data-rail-system-divider` after it. The phone uses `MobileSheetDivider` (`src/components/mobile/MobileSheet.tsx:340-342`). |
| New agent press on main | interim: opens a draft on the project on screen, or on the first rail project when the press comes from Overview or Legatus | `src/components/Viewer.tsx:1177-1184`, `src/components/legatus/newAgentRequest.ts`, `src/components/ProjectDashboard.tsx:1356-1361` |
| The window | PR #4777, open. Head `711f4aeb` was pushed 2026-12-03. Its lane, a19e8388 on another installation, holds commit `3e2c59c7` (2026-12-03 06:40 +02:00), which is not pushed. That checkout has no uncommitted changes. | On the PR head: `src/components/newAgent/` (`NewAgentHost`, `ProjectLine`, `newAgentDrafts`) and `docs/design/new-agent-window/README.md` |
| Home folder default | in #4777 | The window sends `cwd: "~"`. `GET /api/spawn` gives the home project only to the owner. |
| Durable operator-launch record | on main since #4535 (2026-12-01) | §5 |
| Seat tick event, watch and nudge | absent: only Legatus receives the launch event | §8 |

### Desktop rail group on main

`src/components/ProjectRail.tsx:412-455`:

- Overview, `:413-428`: `LayoutGrid` at `:423`, selected style at `:418`,
  `aria-current` at `:416`.
- The group is a `role="group"` at `:430`.
- Legatus row, `:431-444`: avatar, and in `MarkColumns` the forms waiting for
  the operator and the orchestrators working. The tick dot sits in the age
  slot.
- New agent, `:445-453`: the Overview row's geometry, label `text-secondary`
  (`:451`), `MessageSquarePlus` in `text-accent` (`:452`). It has no
  `MarkColumns` and no `aria-current`.

### PR #4777 checks

The PR's required checks were green at `711f4aeb` when read on 2026-12-06:
privacy-publication, privacy-tracker-audit, typecheck and runtime-gate. The
`macOS app build` check failed; it is not required.

### What #4777 renders

Its browser evidence covers 1440, 820 and 390 px, in light and dark, uk and en.
It does not cover 768 px.

## 2. Decisions

**D1. Placement.** The group stays as shipped. It adds the desktop thin line
(B1). Legatus needs no placeholder because it is on main.

**D2. The sidebar opens one window. Every launch uses one form and one launch
path.**

- The sidebar row and the phone sheet row open the window from #4777.
- Two board launchers keep opening a draft on their own board (`addDraft`,
  `ProjectDashboard.tsx:1348-1355`), as answer 2 asks and #4777 keeps:
  - the board header's «+ Agent» (`src/components/kanban/KanbanBoard.tsx:3273-3279`);
  - the phone project menu's «New agent» (`ProjectDashboard.tsx:2043`).
- Both hosts render `DraftAgentPane` and launch through `draftSpawn` to
  `POST /api/spawn`. After Send, both show the conversation in the agent
  window. The operator meets one form and one flow.
- This departs from option R11(a) of the Legatus design, under which the board
  button opens the same window with the project filled in. Answer 2 came later.
  The operator gave it on frames whose README stated that the board button
  stays.

**D3. Fields.** The window has:

- the question, typed or dictated;
- the project: a picker, where empty means the home folder;
- the runtime pill: engine, model, effort and account
  (`src/components/draft/AgentLaunchControls.tsx`,
  `src/components/draft/DraftRuntimePill.tsx`).

The specification paraphrases the request as "agent (role)". This brief reads
"agent" as the engine choice, because:

- answer 1 removed roles from launch forms;
- `RoleSection` (`src/components/DraftAgentPane.tsx:162`) renders only in the
  pipeline stage editor;
- the frames chosen on 2026-12-02 have no role control.

The optional `role` field of `draftSpawn` stays unused
(`src/components/draftSpawn.ts:56-58`).

**D4. The default project is the home folder's project** (§4). Answer 3 named
the home folder, so the brief creates no new folder.

**D5. The durable record already exists** (§5). It needs no new field.

## 3. Reuse map (the window as #4777 builds it)

| Piece | Use |
|---|---|
| `AgentWindow` (`src/components/kanban/AgentWindow.tsx`) | The window frame. Before Send it shows no agent list. Answer 2 named this window as the model, so it takes the place of the orchestrator panel's styling. |
| `DraftAgentPane` with `window` set | The form: field, dictation, images, Send and the runtime pill |
| `AgentLaunchControls` / `useAgentLaunchDraft` | Engine, model, effort and account. The project's account bindings apply. |
| `src/components/draftSpawn.ts` | The launch request and its retry identity (`clientAttemptId`) |
| `src/components/launchedConversations.ts` | Keeps the launched reader at a steady height from Send |
| `src/components/kanban/readerMemory.ts` | On close, moves the conversation to its board's open agents («1 agent») |
| `MobileShell` screen and `MobileSheet` rows | Phone: the question is a screen in the stack, and the projects open as a sheet |
| `POST /api/spawn`, `GET /api/spawn` | Launch. Suggestions, plus the home project for the owner. |

`src/components/mobile/MobileOrchestratorSheet.tsx` is not reused, because
answer 2 picked the agent window as the model.

## 4. Default project: the home folder

- **Launch.** The window sends `cwd: "~"`. The route resolves it
  (`src/lib/agent/spawnCommand.ts:17-18`) and refuses an empty working
  directory (`:643-644`).
- **Identity.** The home folder is no repository, so its project is the
  directory project `dir-<digest of the real path>`, named `home-<folder>`
  (operator decision 2026-08-04; `src/lib/projects/identity.ts:39-46`,
  `src/lib/scanner/describe.ts:912-917`). The path is the same whether the
  folder exists or not, so no worktree recognizer is involved.
- **Creation.** Nothing is created in advance. The sidebar row appears with
  the first conversation. The launch's card lands on that project's board
  (`src/lib/tasks/launchMembership.ts:120`). The window labels the choice
  «Home folder» (`newAgent.home`, en and uk in #4777).
- **No new folder.** Nothing is added under the config or cache resolvers,
  because answer 3 chose the home folder. A dedicated folder is deferred.
- **Team.** #4777 offers the home project only to the installation owner. A
  workspace member picks one of the projects the workspace grants, and the
  route checks that access (`spawnCommand.ts:662`).
- **Oversight.** The home project has no seat. The follow-up sends its
  launches to Legatus (§8).

## 5. Durable record of an operator launch

This record exists, and the follow-up reads it.

| | |
|---|---|
| Field | `SpawnReceipt.operatorLaunchWake = { project, state: "reserved" \| "pending" \| "recorded" }` (`src/lib/agent/registry.ts:360-361`, validated at `:5169-5172`), stored beside the receipt's `launchId`, `conversationId` and `createdAt` |
| Store | The registry SQLite `receipts` collection, with a partial index on pending wakes (`src/lib/agent/sqliteRegistryStore.ts:498-499`, `:2035`) |
| Who writes | See [Who writes the record](#who-writes-the-record) |
| Outbox | `reconcileOperatorLaunchAgenda` copies each pending wake into the `seat_agenda` row `operator-launch:<conversationId>`. The row has kind `operator-launch`, target `''` (meaning Legatus), the `source_project`, and the conversation as `ref`. The function then marks the wake `recorded` (`src/lib/monitor/seatAgenda.ts:172-186`). |
| Covers | The sidebar window, the board draft and the phone menu, because all three send the same request |
| Leaves out | Launches by workspace members, agents launched by other agents, and resumes |
| Test | `src/app/api/spawn/route.test.ts:134` |

The follow-up needs no new field. The receipt already holds the project, the
conversation, the launch and the time.

### Who writes the record

1. For a direct operator launch, `POST /api/spawn` names the project
   (`spawnCommand.ts:1225-1232`) when all of these hold:
   - the request has no `src`, no `parent` and no parent conversation;
   - the project is not the Legatus service project;
   - `directOperatorActivityAuthority` holds
     (`src/lib/agent/operatorAuthority.ts:66-69`).
2. At reservation the registry writer admits the wake (`registry.ts:8951-8952`)
   only when the origin is the operator and the launch has no parent, no
   resumed conversation and no rejection.
3. The wake becomes `pending` when the structured payload commits (`:9111`).

## 6. This lane's build scope

These are the criteria left after #4777. Run heavy checks one at a time
through the gate wrapper. The pinned specification sends executable suites,
typecheck and builds to the cloud stage. No Delegatus server runs on the
operator's PC: the drivers use fixtures.

**B1. Desktop thin line.**

- Change: add a 1 px line between the system group and the first project
  section in `ProjectRail.tsx`, with the same token as `MobileSheetDivider`
  (`h-px bg-border`). The rows stay as they are.
- Acceptance:
  - the line is visible in light and dark;
  - all three rows keep one height and one left edge;
  - the Overview and Legatus numbers stay in the project rows' `MarkColumns`
    columns;
  - New agent never has `aria-current`;
  - filtering, pinning and dragging projects leave the group in place.

**B2. Rendered evidence for the group.**

- Driver: one case in the existing board driver
  (`src/components/kanban/kanbanBoard.browser.test.tsx`). The phone rows come
  from the phone driver (`src/components/mobile/issue1671Evidence.browser.test.tsx`).
- Widths: 390, 600, 768, 1100 and 1440 px. The layout switches to the phone
  below 640 px (`src/lib/attention/eligibility.ts:25`, `:37`).
- Variants: uk and en, light and dark, with synthetic data. Fill the Legatus
  counts, and use a long project name next to the group.
- Readings to measure:
  - row heights;
  - the line's box;
  - no clipped label, measured from text ranges;
  - icon colours;
  - `aria-current` on each row.

**B3. Window evidence at 768 and 600 px.** These cover the named width and a
phone width between 390 and 768. Add both to the `VIEWS` list of #4777's block
«New agent of the sidebar». §7 says which lane makes the change.

**B4. Record check for the window's request shape.** Add one route test case
beside `route.test.ts:134`. Use isolated `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and
`LLV_STATE_DIR`.

- A direct operator launch with `cwd: "~"` and no parent reserves exactly one
  `operatorLaunchWake`, and it names the home directory project.
- The same request with a parent reserves no wake.

### What this lane landed

| Item | Where |
|---|---|
| B1 | `src/components/ProjectRail.tsx`: a 1 px `bg-border` line after the system group, with 6 px above and below, as the phone's `MobileSheetDivider` draws it. The group's own bottom margin moved from 4 to 6 px for it. Overview, Legatus and the project rows share one column set, and Legatus's counts open its columns too. On the base, Legatus opened a working column of its own when no project in the list worked, and its waiting number stood 30 px left of the project rows' column. |
| B1 test | `src/components/ProjectRail.system.dom.test.tsx`: order, one line outside the group, no `aria-current` on New agent, filtering and pinning, uk and en, 1280 and 390 px. The numbers are read as the same slot sequence on Overview, Legatus and a waiting project row in four states: idle projects with Legatus working and waiting, idle projects with Legatus only working, everything idle, and a project working with Legatus idle. |
| B2, desktop | `src/components/kanban/kanbanBoard.browser.test.tsx`, the block «the sidebar group under Overview». It adds the fixture option `longName` to `src/components/attention/needsYouPanel.fixture.tsx`, which stamps the long name on the second project's conversations, as the scanner stamps `projectName`; the rail and the phone sheet title a project from those. The case reads the long row's own lines: at least two, inside the row, clear of its numbers, and the whole name in the row's title. A fourth state per frame adds the fixture option `idle`: no conversation on this machine works and Legatus counts the orchestrator working on a linked machine. Every frame reads the waiting and the working columns of Overview, Legatus and the project rows within 1 px. |
| B2, phone | `src/components/mobile/issue1671Evidence.browser.test.tsx`, the block «the sidebar group under Overview on the phone». The phone rows are read here, beside the Legatus screen's own case, over the same fixture. The long row's label stays inside the row and ends before its trailing words, and the row's accessible name carries the whole name. |
| B4 | `src/app/api/spawn/route.test.ts`, the two cases «a quick launch with no project…» and «the same quick launch under a parent…». The expected folder is the home the test process started with: Bun reads `HOME` once at startup, and the route expands `~` through `os.homedir()`. |
| B3 | Not done here. #4777 was open and unmerged when this lane built, and `NewAgentHost` is not on main, so its `VIEWS` list is not here to extend. The lane that merges second adds 768 and 600 px (§7). |

The evidence cases run under the drivers' own gates (`LLV_KANBAN_BROWSER_TEST=1`
and `LLV_SWIPE_BROWSER_TEST=1`, with `CHROME_BIN`), in the cloud and visual-review
stages. This lane's build ran none of them.

**Out of scope for this lane:**

- the window itself (#4777);
- the board launchers, which stay unchanged (D2);
- the follow-up described in §8.

## 7. Coordination with #4777 (lane a19e8388)

Neither lane edits the other's checkout. The seat passes B3 to lane a19e8388.

| Lane that merges second | Changes it makes |
|---|---|
| #4777 | Rebase onto B1. The lanes do not overlap in `ProjectRail.tsx` or `MobileProjectSheet.tsx`. Keep this lane's case in `kanbanBoard.browser.test.tsx` beside the block «New agent of the sidebar». Add 768 and 600 to that block's `VIEWS` (B3) and render again. |
| be662164 (this lane) | Rebase onto #4777. `newAgentRequest.ts` and the board's request hook are gone, so do not cite or restore them. If `VIEWS` lacks 768 and 600, add them and render again (B3). At 768 px, the B2 case also reads the window when it has just opened. |

If #4777 closes unmerged, this lane carries its contract forward from the
lane's last head and keeps answer 3 unchanged.

## 8. Follow-up lane: the seat's tick event and the nudge

This is the same task, a separate lane, and it follows Legatus design §5.4 and
§5.6. Its acceptance criteria are in [Follow-up acceptance](#follow-up-acceptance).

**F1. Who receives a launch.** Each launch has one receiver, chosen when the
reconcile runs:

| Launch project | Agenda row `operator-launch:<conversationId>` goes to |
|---|---|
| A project with an active seat whose tick is on | That seat: target is the canonical project |
| The home folder project, a project with no seat, or a seat whose tick is off | Legatus (target `''`), if a Legatus seat exists |
| No receiver | No row. The wake is marked `recorded`, and the operator watches the agent. |

Today every launch goes to Legatus. A seat whose tick is off never reads its
agenda (`src/lib/monitor/seatTick.ts:1152`).

**F2. The reconcile runs on every installation.**

- Today it runs only inside the Legatus project's check, and only while a
  Legatus seat exists (`src/lib/monitor/seatTickController.ts:2441-2449`). On
  an installation without one, every operator launch since #4535 keeps a
  pending wake.
- Change: run it once per sweep, whether Legatus exists or not.
- At the first reconcile, wakes older than 24 hours become `recorded` with no
  row. That way the backlog does not reach a seat as old news.

**F3. Delivery in the seat's next ordinary wake.**

- `pendingSeatAgenda` (`seatAgenda.ts:86`) already reads rows whose target is
  a project.
- `seatTickDecision` (`seatTick.ts:1140-1171`) adds them to a wake that is due,
  or to a quiet check whose interval has passed. The label is «Operator
  launched an agent in <project>» and the reason is `operator-launch`
  (`seatTick.ts:1174-1192`).
- `acknowledgeSeatAgenda` (`seatAgenda.ts:154`) clears the row once the wake
  lands.
- A launch adds no seat turn of its own: each seat keeps one clock (design
  §5.4).

**F4. The watch.**

- The seat's child accounting adds the conversation as a watched child, keyed
  by its launch, with the seat as owner. `stalledChildren` (`seatTick.ts:479-489`)
  then reports a stalled or gone turn. The terminal-outcome harvest reports
  when the agent finishes.
- The watch row lives in the seat-tick accounting collection
  (`src/lib/monitor/seatTickAccounting.ts`). A seat rotation carries it, as it
  carries children owned by earlier seats.
- Lineage stays accurate: the watch writes no `SpawnLineageEdge`
  (`src/lib/agent/registry.ts:548`). Children are discovered from edges whose
  parent is the seat (`sqliteRegistryStore.ts:5856`,
  `seatTickSources.ts:2620-2665`). An edge would make the operator's own agent
  a delegated child for every reader of `durableLineage`, including
  `delegatedConversation` (`src/lib/attention/routing.ts:34-38`).

**F5. Questions go to the seat first** (design §2.1).

- `conversationRoute` (`routing.ts:111-121`) sends the following to the seat
  that watches the conversation, as it already does for delegated children:
  - an ask;
  - a question;
  - a plan;
  - a memory kill;
  - a permission request.
- The seat answers with `send_message` or `conversation_action`, tools it
  already holds.
- Operator-level questions go up through the existing escalation form.
  Legatus answers it when its install switch is on; otherwise the operator
  does.
- If the operator replies before the seat's wake, the reason clears and the
  wake drops the item.

**F6. The board.**

- The launch already puts a card on its project's board
  (`launchMembership.ts:120`).
- The seat moves that card, links it to an existing task, or closes it with
  the result. This needs no new mechanism.
- Legatus creates no task on another project's board.

**F7. Who nudges the agent.**

| Case | Who nudges |
|---|---|
| A small next step in a project that has a seat | The seat |
| A question only the operator can decide | Legatus through the form, or the operator when Legatus's install switch is off |
| The home folder, or a project with no seat | Legatus |
| The seat missed the launch within its interval | The Legatus detector (Legatus build plan, slice 12). Deferred. |

### Follow-up acceptance

Every test uses its own state directory.

- One launch in a project with a seat creates exactly one row for that seat.
  The row is delivered in the seat's next ordinary wake with reason
  `operator-launch` and acknowledged once. It adds no seat turn, and
  replaying it changes nothing.
- A launch in the home folder creates a row for Legatus only.
- On an installation without a Legatus seat, the project's seat still gets its
  row. A wake older than 24 hours is recorded with no row.
- When the agent's turn stalls, `stalledChildren` names the agent once.
- The agent's ask goes to the seat, and the operator's «Needs you» list no
  longer shows it. An operator reply before the wake removes the item.

## Deferred: not currently justified

- **A dedicated "Delegatus default" folder under the config directory.**
  Answer 3 chose the home folder.
- **A role control in the window** (answer 1).
- **The board's «+ Agent» and the phone menu opening the sidebar window**
  (Legatus R11(a)). Answer 2 keeps the board draft.
- **A keyboard shortcut hint on the New agent row.**
- **Server refusal reasons in Ukrainian.** The window shows them in English,
  as a board draft does.
- **Operator-launch records for workspace members' launches.**
- **The Legatus detector for launches the seat missed** (Legatus build plan,
  slice 12).
- **Creating a seat automatically where the operator launched an agent.** The
  Legatus design and its build plan already defer this.
- **Recording the launch's engine choice in Legatus decision memory.** This
  belongs to the Legatus memory slices.

## Checks against the requirement

| Requirement | Where it is met |
|---|---|
| A quick, simple window like the orchestrator's | The #4777 window. Answer 2 named the agent window as the model (D2, §3). |
| Agent, engine and an optional project | The runtime pill, plus a picker that may stay empty (D3) |
| A default folder where everything else lands | The home folder project (D4, §4) |
| A sidebar item with an icon, under Legatus, on desktop and phone | On main (§1). B1 adds the line. B2 and B3 add the missing widths. |
| The existing «new agent» entry is redesigned into the sidebar item | The interim board-draft press is replaced by the window (#4777). The board launchers stay, by answer 2 (D2). |
| The seat learns from its tick, watches the agent and puts it on the board | F1–F4 and F6, which read the record from §5 |
| The seat can push an agent that is stuck | F5 and F7 |
