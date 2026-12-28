# The board as a stage chain

The board is drawn as one system on the desktop and the phone: the task card,
the column header, the spend, the card's menu and the opened card all answer one
question about a task. **Where is the work?** This file is the design record of what was chosen and
built, and of where each function of the older card went.

## The closed card

- **The chain is the largest thing after the title.** It is the lead pipeline's
  stages. The dot stands on the stage the run has got to, and the state is
  written there. A paused lane stands at "Paused for 40 min", says who paused it
  beside that, and its stage is quiet ahead of it. A stopped merge stands at
  "Merge stopped 25 min ago", with the pull request, the reason and whose turn it
  is beside it. A builder that has finished stands at publishing,
  or in the CPU queue with its place and wait. Only a stage that really runs
  looks active.
- **The dot** is 8 px. Hover, focus or a press gives at most three short facts,
  inside its own card: in empty space when there is some, else over whole lines
  and never over the state they explain.
- **The spend** is the tokens beside the state. Its details fold out of the
  card's lower edge and move the cards under it down. They open when the pointer
  rests on the tokens or the button takes focus, and a press keeps them.
- **The ⋯** stands over the card's top edge under the pointer or the focus, and
  on the opened card. The right button opens the same menu. An open menu touches
  its card, which is outlined: to its right where there is room, else to its
  left (at 1024 px), else under its first line.
- A card that waits for your answer has the question's own reason and
  **Answer**; no other card has a button on its face.
- Each pipeline that is not over has its own chain, under its name where the card
  holds several things. A name that only repeats the title is left out. The conversations at work outside a pipeline follow, each
  with its time so far. At most three stand there in all. One line counts what is
  left out and what is over, a conversation that did not finish apart from the
  finished ones. A task with nothing under way shows the pipeline its state is
  about, or one plain line.

One module decides the state for the desktop and the phone: `cardState.ts` over
`src/lib/pipelines/laneStanding.ts`. `cardFace.ts` turns it into words and a
tone, `laneChain.ts` into places on the chain.

## The column

The header is a name, a count and one button, ⋯. A 2 px bar in it divides the
column: amber is only what waits for your answer, then what runs, what the
orchestrator sees to, what failed and what is paused. An empty column folds to a
strip that names itself. The cards that need you stay first, then the newest
work.

At 1440 px the shelves are 244 px and the work column 564 px, with one margin on
both sides of the board; at 1024 px the work column is 440 px and the next column
shows its edge. The columns scroll sideways where they do not fit, and at rest
the first shelf and the work column are whole. No row above them repeats their
names and counts: only the narrowest boards, one column at a time, have tabs.

Conversations and pipelines that no task holds stand in the Inbox under one
heading with their number, so the header counts tasks alone.

The column's menu is as wide as a narrow column, so it covers the cards under it
line by line.

## The opened card

The summary, the news, the images, **Ask** with **Files** beside it, the agents
and, folded, the technical details: description, agent notes, creation date,
checklist, waiting reason, priority, links and one row per pipeline with its own
menu (attach a pull request, checks, review changes, whether it finishes the
task). A pull request stands once, on its pipeline's row.

The news names a stage as the list does and leaves out what the list already
tells: a run that sent the work back has its own row there, and a merge that
stands stopped is in its pipeline's heading.

The board holds a light row of each task (`docs/design/board-cold-load-summary.md`),
so an opened card reads its task whole. Until the agent notes and the other
conversations arrive, the technical details say they are loading, or that they
could not be read, with one Retry.

### Who worked

Under the summary stands the work of the task's agents, pipelines first.

- **Each pipeline is a fold** with its name, what it does now and how many
  conversations it has. One without a name of its own is headed by its state: a
  few bold words, then the reason in regular grey. The pipelines stand in the
  order of the closed card and of the menu, those that are over last; a stopped
  merge is not over. One that runs, publishes, waits in a queue or asks is
  open; with none moving, the one the card's state is about is. The others are a
  line each. A pipeline that starts to move opens by itself, and what the
  operator folded stays folded.
- **Conversations outside a pipeline** follow in a fold of their own. A task
  with no pipeline groups them by day: the newest day is open, earlier ones are
  folded with their first start and their time in all.
  Those the board draws no tile for, because their host stopped or their work is
  over, are rows and counts like any other.
- **Newest first, everywhere.** What waits to run next is the top line of a
  pipeline, over its newest run, and one line joins the marks from there down to
  the first run. Runs of an earlier day stand under that day's name. The order is
  named only where there is more than one conversation, and a lone fold leaves its
  number to the line above it.
- **A row** says the role with its engine mark, the try when it is not the first,
  the subject, the start, the length and the result. A mark at its left gives the
  state: a tick, the green dot of work, a ring for a pause or a wait, a turned
  arrow for a run that sent the work back, a cross for one that did not finish.
  The words are in the row's accessible name. An agent that waits on a check says
  so as its result; one gone quiet over an open turn has the ring and "Idle", since
  it has neither finished nor failed. A fact with no record has nothing in its
  place.
- **A press on a row** opens its conversation in the large window, on the phone
  full screen. The card holds no conversation text and no composer. A stage's
  name in the top line opens its first message; on the phone the whole line is one
  press, which opens the pipeline's stages.
- **A long list** keeps its newest eight rows, three in a card under 400 px. One
  line says how many stand below and from when to when, and a press shows them
  with the focus on the first. A single row left over is drawn, not counted.

`taskWork.ts` is the one model: `taskWork` for the opened card, the window and the
phone, `closedWork` for the closed card. It reads only records and holds the
order. `TaskWorkList.tsx` draws the first and `CardWork.tsx` the second, on the
desktop and the phone alike. What a pipeline asks or offers (a question's form, a
draft's Start) comes in through `under` and stands under its heading.

### Beside the conversation

The large window's left column is the same list: the task's name, where this
conversation stands ("6 of 16"), ‹ to the newer neighbour and › to the older one,
and every group, a name and a time to a row. A row with a × is a conversation
that is open; one that was only passed on the way leaves the open ones by itself.
A stage's first message stands under "First messages", and what is open from
other tasks under those. An agent with no card has the plain list of open agents.

On the phone a strip under the bar names both neighbours. Between them stand the
open run's role and try over its place, and a press there opens the list as a
sheet.

## The menu

Three groups: the pipeline, the task, and what takes the card away. "Retry or
skip", "Look" and "Move" open in place. A task with several pipelines that are
not over names each of them in the first group, one that stopped at its merge
too, and what can be done with a pipeline, closing it too, opens under its name.
A pipeline named as its task is "The task's pipeline" there.

The menu ends right after its last row in every state. A section opens under its
row and the ones above it stay open while the window has room, so the row stays
under the pointer. Without room only the pressed one is open, and the menu moves
with the row as far as the window allows. What the menu's edge cuts of a line on
a card behind it is painted over in that card's colour.

A row is one short label. Why it cannot be chosen, or the conversation and branch
"Pipeline from conversation" starts from, is in its tooltip. The groups are plain data (`cardMenu.ts`), and the phone's sheet
draws the same ones.

## The phone

One column at a time, the same card stood up in it (`PhoneCard.tsx` over
`cardFace.ts`, `StageChain.tsx` and `OpenedCard.tsx`).

- **The tabs** carry the column's name, its count and the same 2 px bar as the
  desktop's header; an empty column says so. The timeline is the tab after the
  four columns, so the Overview, which has none, draws four.
- **The closed card** folds the stages already passed into a count and keeps the
  ones ahead in one line, with the place the lane stands at between them. Several
  pipelines and conversations at work stand as on the desktop.
  The tokens share the state's first line where there is room and take a line of
  their own where there is not. Pictures are one row that opens the album; the
  picture is read only when the card comes near the screen.
- **A tap** opens the card in place, one more closes it, and the opened card's
  parts are mounted only while it is open. **A held finger** lifts the card to
  another tab or, let go in place, opens the menu as a sheet. The sheet adds
  "Open the whole task" and "Details"; the opened card has a ⋯ for the same
  sheet.
- **A conversation or a pipeline that no task holds** opens at once: its row has
  nothing to unfold.
- Every target is at least 44 px, some of it past the drawn box, and no control
  stands beside a card.

## What left the card, and where it went

| Before | New place |
| --- | --- |
| Rename by click on the title | Card menu, "Rename", or F2. A press on the title or the body opens the card in place. |
| Pin a column | Column ⋯, "Keep wide" |
| Widen a column | Column ⋯, "Widen column" |
| "+ Agent" on the face | Dropped from the card. The large window's ⋯ has it among its icons, "New agent"; a task with no conversation yet has no window, so its card menu has "Start an agent". On the phone it is on the task's screen. |
| Move status | Card menu, "Move", never in the first group. Dragging the card works as before. |
| Colour and icon pickers | Card menu, "Look" |
| Priority, waiting reason | Card menu, "Move"; both are written out in the technical details |
| Dates on the face | Dropped. An overdue date is a few words in the state line and never colours the card; the creation date is in the technical details. |
| Timeline | The bar's "Timeline". On the phone it is the tab after the columns; one task's own timeline stays on that task's screen. |
| Skip and retry a stage | Card menu, "Retry or skip" |
| Close the pipeline | Last row of the card menu |
| Past attempts, return counts, the graph | The large window, through "Open stages" |
| A stage's model, effort, place and next model | The tooltip of the stage's name; the large window shows them in full. On the phone the stage's row on the pipeline's screen has them. |
| A lane's optional failed checks, merge note and links | The lane's row in the technical details; the task's row above holds only the links no lane has |
| Conversations and the composer in the card | The large window, from a row of the opened card |
| Attach a link, checks, review changes | The pipeline's menu in the technical details |
| How often a finding was seen again, and when last | Technical details |
| Description, agent notes | Technical details; editing the description is also in the card menu |
| Progress estimate | A small bar beside the stage the task stands at, or beside the state line; its number, age and author are in the dot's facts. A finished chain keeps them only there, and so does a card whose state is told by who works on it. An opened card says them in its technical details. |
| Status pill | The dot, with its facts on hover or focus |
| Collapse the card | A press on the title or the body |
| ⋯ always on the face | Under the pointer or the focus, and on the opened card; the right button; on the phone a held finger |
| The phone card's own screen for a task | The sheet, "Open the whole task" |
| The phone card's Dismiss and Undo | The sheet's last group |

## What the product cannot show as drawn

- No record says in words what an agent is doing now. The chain names the stage;
  the news shows the task's note and events that were written.
- The summary, the progress estimate and a stage's result appear only when an
  agent wrote them.
- A lane paused before pauses recorded their author says that no author is on
  record.
- A run of a stage has no subject on record: its conversation is titled after the
  task and the stage, so the row says the stage alone. A conversation outside a
  pipeline has its title.
- A conversation outside a pipeline reports no result. While it works its row has
  the agent's own words about now, when the agent published any.
- Such a conversation ends with its last turn; nothing records a later end. One at
  work counts from its current turn, as it may have been taken up again after days.
- A run stopped by a pause has a length only when the stop was recorded. A round
  of a review loop from before reviews were stages has no length and no result.
- A model with no public API price is named in place of a sum.

## Rendering

The kanban driver has the cases:

```
LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_STATE_DIR=<private dir> LLV_EVIDENCE_DIR=<dir> \
  bash scripts/gate-slot.sh bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "stage chain board"
```

The opened card has its own scenes (`openedCard.fixture.ts`): three pipelines and
two loose conversations, nine conversations over three days, two pipelines side by
side and one of twenty runs. `-t "opened card's work"` draws them in either driver.

They draw the board at 1440 and 1024 px, light and dark, in both languages, and
fail on cut, covered or overlapping text, a menu or a flap that leaves part of a line in
view, a menu that runs on under its last row, a state line that reads as an error
message, a second button in a column's header, a first or a work column that meets the
window's edge at rest, and a stage that looks active without working. The phone driver draws the same scenes at 390, 320 and 430 px:

```
LLV_SWIPE_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_STATE_DIR=<private dir> LLV_EVIDENCE_DIR=<dir> \
  bash scripts/gate-slot.sh bun test src/components/mobile/issue1671Evidence.browser.test.tsx -t "stage chain board on the phone"
```

Back in the kanban driver, `-t "lane standing on the card"` holds the paused, queued and working
lanes on the desktop and the phone, on a fresh page and on one already open.
