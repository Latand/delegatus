# The sidebar and the Overview: the state board

The desktop's left sidebar and the Overview of all projects, drawn anew. Three
variants were prototyped; the operator chose the first, the state board, with
one addition (search in the project list) and a new order of the projects. This
file is the record of that choice. The sidebar is built
(`src/components/navigation/`); the Overview follows on the same parts.

The phone keeps its own navigation and is not part of this.

## The Overview

Every live card of every project stands in one wide column, newest first, with
the project as its first line; the questions stand beside it. The columns are
states: Needs you, In progress, Stopped. Stopped work is folded into a strip
with its count and a chevron; it has no buttons and says that the orchestrator
is handling it.

Empty columns speak only for themselves. The whole view says that nobody works
only when no agent works in any project. A card from a worktree stands under its
parent project; the popover of its dot names the copy.

Cost: a project's cards are spread over the board, and rows move as work moves.

## The sidebar

From top to bottom: the mark, `⋯` and the hide control; New agent; Overview and
Legatus; the project list with its filter; the system block.

- **Width.** 240 px, 8 less than before. At 1440 px the project board has the
  1200 px at which it shows all four columns instead of scrolling sideways
  (`kanbanLayoutMode`, `src/components/kanban/kanbanLayout.ts`).
- **Hiding.** The whole panel goes (button, or `B`). One small control stays at
  the head of the page's bar and takes the keyboard's focus.
- **New agent** is the only filled button. While its window is open the fill
  passes to the window's Start.
- **Legatus** carries the number of open forms with a ringed dot, and nothing
  while there are none. A press leads to the one Legatus list.
- **The filter** at the head of the list names the workspace on show. Its menu
  holds All, each workspace, Unassigned and, last and under a rule,
  Archive. An installation with one choice shows the word Projects instead.
- **System** has a line per account with what is left of its week, and one for
  memory and processor. The 5-hour amount and the reset time are in the popover
  of the account's mark. The block folds to one row without numbers.

### The project list

- **Order.** Projects with an open question to the operator first, then the
  pinned ones, then the rest by latest work. A line divides the first two groups
  from the rest.
- **A row** at rest is a dot, the name in full (a long one takes the lines it
  needs) and at most one number: the agents working in it. `⋯` takes the number's place under the pointer or
  the keyboard's focus. It and a right click open the project's menu
  (`ProjectRowMenu`), Archive and Delete last.
- **The dot** is 8 px and differs in shape as well as colour: ringed for a
  question, full for working, half for stopped, an empty ring for quiet. Hover,
  focus or a press says it in words, in one line past the sidebar's edge. The
  popover opens at the nearest height where it keeps 4 px from every word; when
  that is not the row's own height, a thin line leads from the row to it.
- **Whole rows.** The list stops at a whole row, and a line under it says how
  many projects are below.
- **Two projects of one name** say where each lives, on a second line.
- **Search.** While the list does not fit in full, a magnifier stands beside the
  folder control at its head. A press, or typing while the list has the focus,
  turns that row into a search field in place. It matches names in every
  workspace, and archived projects under a heading of their own. The arrow keys
  move, Enter opens; Escape, or an empty field that loses the focus, closes it.
  When the whole list fits there is no magnifier.

### The New agent window

It asks for the question, names the project and the agent. The home folder is
chosen until another project is; a workspace member has no home folder to use
and picks a project first. Enter starts, Shift+Enter makes a new line. Closing
the window keeps the unsent text for the next press. A start goes on behind a
closed window, and a refusal then says itself in a notice and in the window when
it is opened again. A started conversation opens on its project's board.

The window has no dictation and no choice of effort or account; a draft on a
project's board has them.

## One count

A working agent is one whose turn is running now; a form is one the operator
has not answered. `src/components/navigation/fleet.ts` counts both, per project
and in all, once per snapshot. The sidebar reads it, and the Overview reads the
same object. The dots (`StateDot.tsx`), their words (`stateWords.ts`) and the
popover (`Hint.tsx`) are shared parts too, as is the menu that opens under a
control (`DropMenu.tsx`) and the list that stops at whole rows
(`WholeRows.tsx`).

## Dropped and moved functions

| | Function | Now |
|---|---|---|
| S1 | workspace switch in the header | the filter at the head of the project list; workspaces are created and edited on the Team page (`⋯` → Team) |
| S2 | hide, `B` | stays |
| S3 | the `⋯` menu | stays |
| S4 | project filter field | dropped; the search in the list finds a project by name |
| S5 | create-project square and its inline form | the folder control at the head of the list; the form opens in a window |
| S6 | numbers on the Overview row | dropped; the Overview shows them |
| S7 | working count and tick dot on the Legatus row | dropped; both are on the Legatus screen |
| S8 | New agent as a plain row | the filled button on top |
| S9, S10 | section headings | dropped; the order and one line replace them |
| S11 | amber pill, age and conversation count on a project row | dropped; the dot's popover has the questions, the working agents or, where nobody works, the last activity |
| S12 | the row's menu | stays |
| S13 | Archive section | the last choice of the list's filter |
| S14 | loading and failure states | stay |
| S15 | Windows + priority and the Compact switch | dropped; the block has one form, open or folded |
| S16 | swap, Delegatus's own memory, service weights, pressure notices | the head of the cleanup window the memory line opens; a pressure warning colours that line |
| S17, S18 | burndown and the accounts switch | the panel an account's line opens; every account has its line |
| S19 | Telegram row | `⋯` → Settings → Telegram, which holds the personal account with its reports and the bot |
| O1, O3 | two stacked bars, long status sentence, task count | dropped; one 48 px bar |
| O2, O5 | message search button and board search field | one field for projects, tasks and messages |
| O4 | floating Needs you control and funnel | dropped; questions stand on the Legatus row and in the first column |
| O6 | row of reason filters | one Filter menu: agent, stopped work |
| O7 | Hidden | the project's own board |
| O8 | Inbox and Done columns | dropped; the project's own board has them |
| O9 | ratio, counters and `⋯` in a column's head | dropped; a head is a name and one number |
| O10 | the empty column that spoke for the whole view | a text per column |
| O11 | icon picker, rename, fold, `⋯`, drag, stage pills and spend on a card | the project's own board; a card opens there |
| O12 | Legatus recovery alarm | kept, one line under the bar |
| O13–O15 | first run, no projects, loading and failure states | kept as they are |
| O16 | no way to start work from the Overview | New agent in the sidebar |

The S rows are built; the O rows are the Overview's.

## What the product cannot show as drawn

- GitHub Copilot reports a monthly allowance, and for the active account alone.
  Its other accounts have words in place of an amount.
- Antigravity reports no weekly amount. Its line says how its sign-in stands,
  or what is left of its 5-hour window while one is used up.
- An account whose week was never read says «no data».
- The processor's figure is the load average over the number of cores, so it can
  pass 100 %.

## Checking it

```
LLV_KANBAN_BROWSER_TEST=1 bash scripts/gate-slot.sh bun test \
  src/components/kanban/kanbanBoard.browser.test.tsx -t "where to go, what waits there"
```

The case draws every state of the sidebar at 1440×900 and 1280×720, in light and
dark, English and Ukrainian, over invented projects. It fails on cut words, half
rows, a count that does not match the rows below it, a popover within 4 px of a
word, and a page that scrolls sideways. `SIDEBAR_FRAMES_ONLY=<pattern>` narrows
it to some states; frames go to `SIDEBAR_FRAMES_DIR` and are not committed.
