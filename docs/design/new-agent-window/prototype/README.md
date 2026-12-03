# «Новий агент» in the sidebar: a window with one question field

Screens for the operator's choice, as they stood before the build (`../README.md`
says what was built). No product code changes. The press on «Новий
агент» opens the window that shows several agents at once; it holds one
question field, the agent starts in it, and the conversation goes on there.
«Новий агент» on a project's board stays as it is.

The three variants differ in one thing: where the agent runs.

| Variant | In the window before Send |
|---|---|
| 1 | `Проєкт [clinic-site ⌄]`: the project opened last, named, changed with one touch |
| 2 | `[Оберіть проєкт ⌄]`: the same control, asking; the question can be typed or dictated first, Send waits for a choice |
| 3 | no project line; the agent starts in the home folder |

Before Send the window holds its title, its close button and the form. The list
of agents beside it and the status line come with the agent, from Send on.

## What the press does today

The sidebar row and the phone's row call one handler
(`src/components/ProjectRail.tsx:447`,
`src/components/mobile/MobileProjectSheet.tsx:359`). It takes the project on
screen, and on the Overview or the Legatus screen the first project of the
sidebar's order (`src/components/Viewer.tsx:1179`). It leaves a request
(`src/components/legatus/newAgentRequest.ts`) and moves the page to that
project's board, which opens a draft card
(`src/components/ProjectDashboard.tsx:1342`, `:1354`). So the press changes the
page and picks a project by a rule the screen never states.

## What each variant means, checked against the code

A launch always has a folder, and the folder decides the rest: `POST
/api/spawn` refuses a request without one
(`src/lib/agent/spawnCommand.ts:644`), and the project is read from it.

| | 1. Opened last | 2. Picker | 3. No choice, home folder |
|---|---|---|---|
| Folder | the project's root, as a board draft has it (`projectDraftWorkingDirectory`, `src/components/projectModel.ts:151`) | the chosen project's root, the same way | some folder still has to be sent. The frames send the home folder, `~`, which the route accepts (`spawnCommand.ts:17`) |
| Sidebar | under that project | under that project | «No project» does not exist: a folder outside any repository is its own project (`src/lib/scanner/describe.ts:912`), and the home folder's is named `home-<folder>` (`src/lib/projects/identity.ts:45`). Every such question lands in that one row, `home-demo` in the frames |
| Card | the launch makes a task named by the question on that project's board (`src/lib/tasks/launchMembership.ts:120`) | the same | the same, on the board of `home-demo` |
| Accounts | the project's account list applies (`src/lib/accounts/projectBindings.ts:440`) | the same | the home project has no list unless someone makes one, so any account |
| Who looks after it | below | below | below; `home-demo` has no orchestrator unless someone creates one |

Who looks after the agent is nearly the same in all three:

- **The operator answers it.** An agent the operator starts has no launcher, so
  its questions never go to the project's orchestrator first
  (`delegatedConversation`, `src/lib/attention/routing.ts:34`, used at `:113`).
  They come to the operator as «Потребує вас».
- **Legatus is told** that the operator launched an agent and in which project,
  when it is on and has a seat (`spawnCommand.ts:1225`,
  `src/lib/monitor/seatAgenda.ts:132`). That holds for the home folder too.
- **The project's orchestrator** gets no message. In variants 1 and 2 it can
  see the new task on its own board; in variant 3 there is usually nobody there.

One cost of variant 3 is in its frames: the agent starts in the home folder, so
its first step is to find where the site's code is.

**Recommendation: variant 1.** It is the only one where the press, the question
and Enter are enough and the agent still starts in the right code most of the
time; the line says which project it took, and one touch changes it.

## The states

| Frame | State |
|---|---|
| `0-press` | before the press (variant 1 only; the same for all) |
| `1-opened` | just opened, the cursor in the question field |
| `1b-projects` | the project list open (variants 1 and 2) |
| `1c-typed-first` | the question typed before a project is chosen: Send is off (variant 2) |
| `2-typed` | the question typed |
| `3-starting` | sent; the question is the first message, the agent is starting |
| `4-answer` | the first answer, in the same window, while the agent works on |
| `5-closed` | the window closed on the Overview: the conversation is a card in «У роботі» with its project's name, and that project's row in the sidebar (on the phone, in the project sheet) counts one agent at work |
| `5b-project-board` | that project's board (desktop): the same card, and «1 агент ⤢» in the header, which brings the window back |
| `6-failed` | the launch was refused: the text and the project are still there, the reason is under the field, the cursor is back in it |

On the phone `1-opened`, `1b-projects`, `1c-typed-first`, `2-typed` and
`6-failed` have a second frame, `<state>-keyboard`, with the keyboard open: the
page is 390×500 and the keyboard is drawn under it. Those are the frames in the
phone strips. Opening the project list takes the focus out of the field, so a
phone closes the keyboard there; the frame with it is the tightest case.

The Overview draws only cards with live work (`cardHasLiveWork`,
`src/components/kanban/kanbanModel.ts:490`), and its header has no «N агентів»
control; a project's board has both the card and the control after the agent
finishes. So the project's board is the place the conversation is always found.

## What is the product and what is new

Drawn by the product's own components over invented data:

- `ProjectRail` with its real «Новий агент» row, `OverviewBoard`, `KanbanBoard`
  (the project's board), and on the phone `MobileProjectSheet`, `MobileShell`
  and the bar titles of `MobileFocusView`;
- the window: `AgentWindow` with its list, mounted outside a board the way a
  relay's chats already mount it (`src/components/externalRelay/RelayChats.tsx:418`);
- the form: `DraftAgentPane`, the form a board draft uses today, whole: field,
  dictation, Send, images, and engine, model, reasoning and account behind the
  one runtime control;
- the conversation: `ReaderPortals` in the window, `BranchPane` on the phone;
- the project list: `KanbanMenu` on the desktop, `MobileSheet` rows on the
  phone; the control's face is the design system's select.

New: the project line; the words in `WORDS` (the field's placeholder, the line,
the refusal); the draft's header in the window, in the reader header's own
classes; the window without its list before Send. The answers, projects and
files are invented.

## What a build lane would change

1. `Viewer.tsx`: «Новий агент» opens the window over whatever is on screen and
   changes no page; `newAgentRequest.ts` and its use in `ProjectDashboard.tsx`
   go. On the phone it pushes a conversation screen.
2. A host for the window beside `main`, after `RelayChats`: the draft is its
   first occupant and the launched conversation takes its place under the same
   list. One unsent draft at a time: closing the window keeps typed text, and
   the next press brings it back. (The prototype starts empty each time.)
   `AgentWindow` gets a state without its list, named by its title.
3. `DraftAgentPane`: a slot above the field, a variant without the board card's
   rows and box (`prototype.css` shows which), the placeholder from its host
   and the conversation's own placeholder from Send on, the microphone and the
   picture button switched off with the field, and the cursor back in the field
   after a refusal (today it is lost when the field is disabled). Variant 2
   also needs Send held back without the line under the form and without the
   microphone going off with it (`ComposerBar.tsx:622` ties the two).
4. Variant 1 needs a record that does not exist. `llvProject` holds the page on
   screen, and opening the Overview or Legatus overwrites it
   (`Viewer.tsx:707`, `:720`), so «the project opened last» needs its own key,
   written when a project's board opens. A project that is archived or out of
   the chosen workspace is skipped; with none left the control reads «Оберіть
   проєкт», as in variant 2.
5. Closing hands the conversation to that project board's list of open agents
   (`src/components/kanban/readerMemory.ts`), which is what the «1 агент» in
   `5b-project-board` reads.
6. The refusal's words. The server's reasons are English sentences shown as
   they come (`src/lib/accounts/spawnHealth.ts:92`); the frame shows the
   account one in Ukrainian, which needs reason codes and both dictionaries.
7. Variant 3 only: which folder, and a name a person would recognise for the
   row it makes in the sidebar.
8. English strings in step; the prototype is drawn in Ukrainian only.

## Files

- `prototype.fixture.tsx`: the whole prototype, worked by hand: press, type,
  send, close. `?variant=1|2|3&theme=light|dark`, `&launch=hold` keeps the agent
  starting, `&launch=refused` refuses the launch.
- `prototype.css`: the product's `globals.css` plus this directory as a
  Tailwind source, and the rules the draft needs in the window.

## Rendering

The fixture builds with the evidence fixture builder the browser drivers use:

```
bun src/components/kanban/buildEvidenceFixture.ts \
  docs/design/new-agent-window/prototype/prototype.fixture.tsx <out>
```

Compile `prototype.css` with `@tailwindcss/postcss` into `<out>/style.css`, add
an `index.html` that links it, holds `<div id="root">` at `height:100dvh` in a
flex column and loads `prototype.fixture.js` as a module, and serve `<out>` and
`public/brand` over local HTTP. Every other `/api/` read is answered inside the
page, so no Viewer runs; `/api/task-icons` is the icon set's own drawing.

Frames: headless Chromium, 1440×900 and 390×844 (touch, scale 2), light and
dark, time zone Europe/Kyiv, reduced motion, one browser at a time through
`scripts/gate-slot.sh` with isolated state. Each state is reached with the real
controls. Names: `variant-<n>-<desktop|phone>-<light|dark>-<state>.png` in
`$LLV_EVIDENCE_DIR/new-agent-window/`, with `readings.json` beside them (focus,
the folder each launch sent, text outside the viewport or cut by a clipping
ancestor, targets under 24 px and 44 px, the titles, close buttons and status
text in the window, the form's controls and whether each is on) and one strip per variant, size and
theme. `checks-820/` holds the same walk at 820 px, light.
