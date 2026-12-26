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

**Open, asked in [FORM.md](FORM.md):** which look, and whether the repository's
`CLAUDE.md` or `AGENTS.md` goes in. The looks draw it off, with a switch.

What the engines can and cannot do is in [FEASIBILITY.md](FEASIBILITY.md). No
product code changes here.

## The looks

| | 1. Faces | 2. Two halves | 3. One field |
|---|---|---|---|
| First thing seen | who will answer | the question and the load, side by side | the message |
| Mode | two figures, the chosen one steps forward | a switch at the head of the load | a switch in the message's foot; on the phone in the bar |
| Role | a row of costumes that dresses the figure | an empty place in the load, filled from a menu | the figure at the left opens a menu |
| What goes in | a line of the form that opens in place | the right half, always open | attachments on the message; a role's opens under them |
| Started | the header, with «Отримав» behind a press | the half stays beside the conversation | the attachments stay above the conversation |
| Window | 560 px | 880 px | 680 px |

The figure means the same thing everywhere. Delegatus in the tuxedo is the usual
agent. The engine's own mark is a clean one: the feed already draws an answer so
when a conversation has no costume. A costume with the engine's mark at its foot
is a clean agent with that role's memory.

Shared behaviour:

- The window opens in the usual mode with the home folder. A role chosen in
  clean mode is kept, unused, while the mode is usual.
- The home folder has no repository, so its row is absent there.
- The row names the file the chosen engine reads: `CLAUDE.md` or `AGENTS.md`.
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
`WORDS` of `data.ts`. The project and agent lines copy
`src/components/navigation/NewAgentWindow.tsx`, which exports none of its parts.

Two things differ from the product today, in every look:

- A start closes the window and opens the conversation on its project's board
  (`src/components/Viewer.tsx:2238`). The decided behaviour keeps the window.
  `src/components/externalRelay/RelayChats.tsx:147` already mounts `BranchPane`
  outside a board.
- The window is mounted on the desktop alone (`Viewer.tsx:2234`); the phone's
  row opens a draft on a board (`Viewer.tsx:1326`). The phone frames are a new
  screen.

## Building it

1. **Clean launch.** One field in the start request and the launch profile, kept
   for every resume. Claude: `--setting-sources`, permissions copied, hooks that
   add text left out. Codex: a clean home per account. A test with marked files
   against a stand-in model, both CLIs, both states of the repository switch.
2. **Role memory alone.** Separate switches for the engine's memory and the
   role's rules, the role's scopes only, the message sent without the role's
   instructions.
3. **What goes in.** One answer from the server for the window before the start,
   and the launch's own record after it.
4. **The window** in the chosen look, the conversation in it, the phone's screen.

Slices 1 to 3 are the same for every look. Each can ship alone behind the start
request, and the window comes last.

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

More frames: the role menu, what a started agent got, Codex with the
repository's file on, a rule being written, the home folder, a 1000×700 window,
and the phone with its keyboard open.

Read on every frame before it was kept: no text cut or outside its box, no
sideways scroll, text at 4.5:1 or better, controls at least 24 px high on the
desktop and 44 px on the phone, «Запустити» on the first screen. Each look was
also walked by clicks at both widths: usual to clean, a role, another engine, the
repository switch, an own rule, back and forth between the modes, the start.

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
