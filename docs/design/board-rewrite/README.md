# The board as a stage chain

The board is drawn as one system on the desktop and the phone: the task card,
the column header, the spend, the card's menu and the opened card all answer one
question about a task. **Where is the work?** This file is the design record of what was chosen and
built, and of where each function of the older card went.

## The closed card

- **The chain is the largest thing after the title.** It is the lead pipeline's
  stages. The dot stands on the stage the run has got to, and the state is
  written there. A paused lane stands at "Paused", says who paused it, and its
  stage is quiet ahead of it. A builder that has finished stands at publishing,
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
- With several open pipelines the lead one is drawn and one line counts the
  others. With none, the state is one plain line.

One module decides the state for the desktop and the phone: `cardState.ts` over
`src/lib/pipelines/laneStanding.ts`. `cardFace.ts` turns it into words and a
tone, `laneChain.ts` into places on the chain.

## The column

The header is a name, a count and one button, ⋯. A 2 px bar in it divides the
column: amber is only what waits for your answer, then what runs, what the
machine sees to, what failed and what is paused. An empty column folds to a
strip that names itself. The cards that need you stay first, then the newest
work. The columns scroll sideways where they do not fit, without snapping.

The column's menu is as wide as a narrow column, so it covers the cards under it
line by line.

## The opened card

The summary, the news, the images, **Ask**, the agents and, folded, the
technical details: description, agent notes, creation date, checklist, waiting
reason, priority, links and one row per pipeline with its own menu (attach a
pull request, checks, review changes, whether it finishes the task).

### The agents' part

`TaskAgents` (`src/components/kanban/TaskAgents.tsx`) draws the task's stages and
conversations, and nothing else on the card knows how. It receives through its
props:

- `lanes`: every pipeline of the task, open ones first, with its stages and each
  attempt's `startedAt` and `completedAt`; `open` counts those still open;
- `talks`: the conversations outside a pipeline, each with its engine, state,
  `startedMs` and `endedMs` (null where no record says);
- `conversations`: how many the task has in all;
- `lead`: the pipeline the card's state is about, with the card's own dot;
- `under`: what a pipeline asks or offers under its stages;
- `onOpenStage`, `onOpenTalk`, `onOpenAll`: the ways into the large window.

Another drawing of the same facts replaces this one component. Today it is a
plain list of each pipeline's stages, the loose conversations under them and the
finished pipelines behind a count.

## The menu

Three groups: the pipeline, the task, and what takes the card away. "Retry or
skip", "Look" and "Move" open in place. A row that cannot be chosen says why in
its tooltip. The groups are plain data (`cardMenu.ts`), and the phone's sheet
draws the same ones.

## The phone

One column at a time, the same card stood up in it (`PhoneCard.tsx` over
`cardFace.ts`, `StageChain.tsx` and `OpenedCard.tsx`).

- **The tabs** carry the column's name, its count and the same 2 px bar as the
  desktop's header; an empty column says so. The timeline is the tab after the
  four columns, so the Overview, which has none, draws four.
- **The closed card** folds the stages already passed into a count and keeps the
  ones ahead in one line, with the place the lane stands at between them. A task
  with several open pipelines draws one short chain for each, under its name.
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
| A lane's optional failed checks, merge note and links | The lane's row in the technical details; the task's row above holds every link, so a lane names its own only beside other lanes or when it has no pull request |
| Conversations and the composer in the card | The large window, from a stage's name, the conversations link or "Ask" |
| Attach a link, checks, review changes | The pipeline's menu in the technical details |
| How often a finding was seen again, and when last | Technical details |
| Description, agent notes | Technical details; editing the description is also in the card menu |
| Progress estimate | A small bar beside the stage the task stands at, or beside the state line; its number, age and author are in the dot's facts. A finished chain keeps them only there. |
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
- A lane paused before pauses recorded their author says only "Paused".
- A conversation's start is the time the task took it on. A conversation the
  task holds without that record has no start.
- A model with no public API price is named in place of a sum.

## Rendering

The kanban driver has the cases:

```
LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_STATE_DIR=<private dir> LLV_EVIDENCE_DIR=<dir> \
  bash scripts/gate-slot.sh bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "stage chain board"
```

They draw the board at 1440 and 1024 px, light and dark, in both languages, and
fail on cut, covered or overlapping text, a menu or a flap that cuts a line, a
second button in a column's header, and a stage that looks active without
working. The phone driver draws the same scenes at 390, 320 and 430 px:

```
LLV_SWIPE_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_STATE_DIR=<private dir> LLV_EVIDENCE_DIR=<dir> \
  bash scripts/gate-slot.sh bun test src/components/mobile/issue1671Evidence.browser.test.tsx -t "stage chain board on the phone"
```

Back in the kanban driver, `-t "lane standing on the card"` holds the paused, queued and working
lanes on the desktop and the phone, on a fresh page and on one already open.
