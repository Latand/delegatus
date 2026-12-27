# «Новий агент» with a clean mode: three looks

**Requirement** (2026-12-24, the operator's request in a private chat, on the
task's card; paraphrased). Start an agent from «Новий агент» that begins like a
freshly opened Claude or Codex: none of our memory, none of our rules, so that
it explores more freely. The Delegatus tools stay, and this is a different thing
from Claude's safe mode. A role with its mascot can be added, and then that
role's memory goes in. Before the start a person can see what the agent will
receive and add a rule.

**Decided earlier** (forms of 2026-12-02 and 2026-12-25): the sidebar's button
opens a window of its own with one question field; the project is picked, and
with none picked the agent works in the home folder; unsent text stays; the
conversation goes on in the same window; «Новий агент» on a project's board
stays as it is.

**Decision (2026-12-27)** The window uses look 1, Faces. Clean starts leave
repository instructions off by default. Show a visible switch whenever a
project is selected. Hide it in the home folder.

## As built

The window is `src/components/newAgent/`:

| File | What it holds |
|---|---|
| `NewAgentHost.tsx` | the window and the phone's screen, the questions kept in this tab, the launch, the conversation after it |
| `FacesForm.tsx` | the two figures with the costumes, the question, the project, the agent, the line that says what goes in |
| `startParts.tsx` | the rows of that line: the learned rules, the person's own rules, the repository's switch |
| `ReadingList.tsx` | the box those rows are read in: whole lines over «More below», at a height that scrolling never changes |
| `useStartRules.ts` | the reading of `POST /api/spawn/context`, before the start and after it |
| `StartedConversation.tsx` | the conversation in the same window, with «Received» in its header |
| `newAgentDrafts.ts`, `AgentFace.tsx` | the kept questions with their choices, and the figure |

- `useDraftLaunch` (`DraftAgentPane.tsx`) starts the agent for a board's draft
  and for this window. The window adds `startContext` to its request.
- Until New agent is pressed the window reads nothing. The rules are asked for
  after it is on screen, and Start does not wait for them. A bare clean start
  has none to ask for.
- A kept question comes back with its choices. An empty one opens on the usual
  agent. A launch refused at once, and one that fails after its receipt, both
  bring the question back with the reason under it.
- Clean offers Claude and Codex. Another chosen engine gives way to Claude.
- The preview and the costumes belong to the owner. A workspace member gets the
  two figures, the repository's switch and their own rules.
- In a low window the figures shrink into the title's line while the list is
  open, so the question stays in sight. The list takes the height that is left,
  and the learned rules open with their row at its top when they do not fit
  under it. On the phone they shrink while the
  keyboard is open, and the started screen shows the figure at 40 px.
- On the phone the window is the `new-agent` screen of `mobileNav.ts`. Its lists
  are sheets, so Back closes them first. A reload returns to the conversation.
- Escape in the conversation's field leaves the field, and the next one closes
  the window. Closing gives the focus back to the control that opened it.

Every state is drawn by `captureNewAgentWindow`
(`src/components/kanban/issue1695BrowserHarness.ts`) in the board's and the
phone's browser drivers, at 1440x900, 1000x700 and 390x844, light and dark, en
and uk. `walkNewAgentRules` beside it reads the learned rules down and back, with
rules of 40 to 300 characters, and fails when the window moves, a line is never
whole or a gap opens.

[FEASIBILITY.md](FEASIBILITY.md) records the prototype experiments. The
prototype sources and rendering instructions below refer to PR #5610.

## The looks

| | 1. Faces | 2. Two halves | 3. One field |
|---|---|---|---|
| First thing seen | who will answer | the question and the load, side by side | the message |
| Mode | two figures, the chosen one steps forward | a switch at the head of the load, beside the figure | a switch in the message's foot; on the phone in the bar |
| Role | a row of costumes that dresses the figure | a field under the switch, dashed while empty | «Додати роль» among the attachments, then an attachment |
| What goes in | one line of the form that opens in place | the right half, always open | attachments on the message |
| Repository switch | under that line, always in sight | a row of the load | on its attachment |
| Started, desktop | «Отримав» in the header opens the list | the half stays beside the conversation | the attachments stay above the conversation |
| Started, phone | «Отримав» in the bar opens a sheet | a strip under the bar names the load and unfolds | the attachments stay above the conversation |
| Window | 560 px | 880 px | 680 px |

The figure means the same thing everywhere. Delegatus in the tuxedo is the usual
agent. The engine's own mark is a clean one: the feed already draws an answer so
when a conversation has no costume. A costume with the engine's mark at its foot
is a clean agent with that role's memory. Where the figure shrinks (a low window,
an open list, the phone's keyboard) it stays whole.

The signs mean one thing each:

| Sign | Meaning |
|---|---|
| struck through | stays out: «Пам’ять і правила» of a clean start |
| dashed | empty or switched off |
| ⌄ | choose or open |
| coloured «до 14 правил» | read the rules |
| + | add |

Shared behaviour:

- The window opens in the usual mode with the home folder. A role chosen in
  clean mode is kept, unused, while the mode is usual.
- «Пам’ять і правила» keeps its place in both modes and is struck through in
  the clean one, so the switch shows what the agent loses. The closed line of
  look 1 says it in words: «Лише інструменти Delegatus».
- The home folder has no repository, so its row is absent there.
- The repository's row names all that its switch brings: «CLAUDE.md, навички,
  хуки» for Claude, «AGENTS.md» for Codex. Its switch is drawn in clean mode
  alone; the usual mode always takes the repository's files.
- The number of rules is a ceiling before the start («до 14 правил») and exact
  after it («12 правил»).
- The started header holds the mode and the project. The composer names the
  model.
- The window keeps its top edge and its width when the agent starts and grows
  downwards.
- Permissions and review are as for every agent, so the window says nothing
  about them.

## Drawn by the product, and new

The product's own components over invented data: `Sidebar`, `OverviewBoard`, the
conversation with its composer (`BranchPane`), `MobileShell`, `MobileSheet`,
`DropMenu`, `SettingSwitch`, `RoleAvatar`, `EngineMark`, the models of
`listedModels`, the role names of `roleNameById`.

New, drawn with the product's tokens: the window (the recipe of
`src/components/navigation/NavWindow.tsx`, which is fixed at 440 px), the two
figures, the right half, the attachments, the started header, and the words in
`WORDS` of `data.ts`. The project and agent lines copied the window that stood
before this one.

Two things differed from the product when the looks were drawn: a start closed
the window and opened the conversation on its project's board, and the phone's
row opened a draft on a board. Both work as decided now.

## Building it

1. **Clean launch.** One field in the start request and the launch profile, kept
   for every resume. Claude: `--setting-sources`, permissions copied, hooks that
   add text left out, the files of parent folders excluded. Codex: a clean home
   per account. A test with marked files against a stand-in model, both CLIs,
   both states of the repository switch.
2. **Role memory alone.** Separate switches for the engine's memory and the
   role's rules, the role's scopes only, the message sent without the role's
   instructions.
3. **What goes in.** One answer from the server for the window before the start,
   and the launch's own record after it, with the number of rules it sent.
4. **The window** in the chosen look, the conversation in it, the phone's screen.

Slices 1 to 3 are the same for every look. Each can ship alone behind the start
request, and the window comes last.

## Server contract for Faces

Send the same `startContext` in the preview and in the existing
`POST /api/spawn` body. Keep the question in `prompt`. Start with
`{"clean":false}`. Omitting the field preserves the existing launch behaviour.
The optional keys default to `repository: false`, `role: null` and `rules: []`.
Only clean Claude and Codex starts accept a costume or repository opt-in.
The seven costume keys are exported as `MEMORY_ROLES` in
`src/lib/agent/startContext.ts`. Leave the top-level role and parent fields
unset. Each mode accepts up to ten nonblank personal rules, each at most
1,000 UTF-16 code units. Use a fresh attempt ID after changing the choices.

The owner can preview with a same-origin JSON `POST /api/spawn/context`.
Supply the selected directory and optional project key as for spawn.
At home send `cwd: "~"`, omit the project and hide the repository switch.

```json
{"engine":"codex","cwd":"~","startContext":{"clean":true,"rules":["Use short paragraphs."]}}
```

Example response for this request

```json
{
  "engine": "codex",
  "startContext": {"clean":true,"repository":false,"role":null,"rules":["Use short paragraphs."]},
  "engineMemory": false,
  "accountInstructions": false,
  "repositoryInstructions": false,
  "delegatusTools": true,
  "rules": [],
  "ceiling": 1
}
```

The flags describe enabled sources. The outer `rules` holds learned entries
with `id` and `text`. Personal rules live in `startContext.rules`. The total
includes both lists. A preview is an upper bound at the time of the request.
Refresh when choices change and discard stale responses.

After submission send just `{launchId}` from the spawn response to the same
read endpoint. A 202 with `pending: true` means the launch is still settling.
On success `count` replaces `ceiling`, using the actual selection recorded for
that launch. An unavailable historical wording yields `text: null` and still
counts. A failed launch returns 409. Keep the draft and show the start error.
The owner check also applies to reading a costume through a start.

## Opening the prototype

`prototype.fixture.tsx` lists its address: `?look=1|2|3`, `&state=…`,
`&engine=…`, `&repo`, `&theme=…`. The page works by hand: pick, type, start.

Build it with the evidence fixture builder from a checkout with dependencies:

```
bun src/components/kanban/buildEvidenceFixture.ts \
  docs/design/new-agent-window/clean-mode/prototype.fixture.tsx <out>
```

Compile `prototype.css` with `@tailwindcss/postcss` into `<out>/style.css`, add
an `index.html` that links it, holds `<div id="root">` and loads
`prototype.fixture.js` as a module, and serve `<out>` over local HTTP. Every
`/api/` read is answered inside the page.

## Rendering

Frames stay out of the repository. Each look has five states, at 1440×900 and
390×844, light and dark, in Ukrainian:

| Frame | State |
|---|---|
| `1-opened` | just opened: usual mode, home folder, empty field |
| `2-clean` | clean mode on, a project picked, the repository's file off |
| `3-role` | the architect added |
| `4-contents` | what goes in, opened, with a rule of the person's own |
| `5-started` | the conversation in the same window |

More frames, for the looks and widths where the state exists:

| Frame | State |
|---|---|
| `6-roles` | the role menu, looks 2 and 3 |
| `6-got` | what the started agent got, opened: look 1, and look 2 on the phone |
| `7-codex-repo-on` | Codex with the repository switch on |
| `8-keyboard` | the phone with its keyboard open |
| `9-between` | the opened list in a 1000×700 window |
| `10-writing-rule` | a rule being written |
| `11-home-folder` | clean mode in the home folder |
| `12-usual-project` | the usual mode with a project picked |
| `13-claude-repo-on` | Claude with the repository switch on |
| `14-change-role` | another role in place of the chosen one, looks 2 and 3 |

That makes 142 frames. Read on every one before it was kept:

- no text cut or outside its box, no sideways scroll, nothing cut in half by a
  scrolling area, no line that ends in a one-letter word;
- text at 4.5:1 or better, controls at least 24 px high on the desktop and 44 px
  on the phone, «Запустити» on the first screen;
- in clean mode with a project one repository switch in sight, and in looks 2
  and 3 «Пам’ять і правила» struck through in sight;
- «до 14 правил» before the start and no «до» after it, the model and the role
  each written once, two facts in the started header;
- in the 1000×700 window the question and the project in sight with the list
  open;
- a menu covers no part of a word and stays off «Запустити».

The phone with its keyboard open keeps the question, the project, the mode and
«Запустити» in sight; in look 2 the load is a scroll below. Each look was also
walked by clicks at both widths: usual to clean, a role, another role, another
engine, the repository switch, an own rule, back and forth between the modes, the
start.

## Deferred, not currently justified

- **The same question to a usual and a clean agent, side by side.** Mentioned as
  a later idea. It needs two starts and a view that compares them.
- **A clean mode for Copilot and Antigravity.** Neither has a way to leave the
  memory out in the launch code.
- **Keeping one's own rules for the next agent.** A rule here is for one agent;
  the product already has a place for lasting rules.
- **Several roles at once.** One figure answers.
- **«Чистий» for agents started from a board or a pipeline.** The request is
  about the sidebar's button.
