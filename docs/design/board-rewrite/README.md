> Design record: the chosen layout is being built separately, and this branch is not meant for merging.

# The board from scratch: three directions

Five surfaces drawn again as one system: the task card, the column header, the
spend popover, the card menu and the phone board. Each variant answers one
question about a task and lets that question decide all five. They stand inside
the real Viewer, with its bar, sidebar, Orchestrator row and phone shell, and
change no product component.

The tasks are the same in all three and invented: 27 of them, with long
Ukrainian titles, a run of seven stages, a paused run, one that publishes, one
that queues for the CPU, one that waits for an answer, a failed check, a Done
column of 14 cards and an empty Waiting column.

## The variants

**1. Stage chain.** Where is the work?
The chain is the largest thing after the title: the dot stands on it where the run has got to, and the state is written there. A paused lane stands at "Paused", with its stage quiet ahead of it.
A 2 px bar in the header divides the column: amber is only what waits for your answer, then what runs, what the machine sees to, what failed and what is paused. The spend folds out of the card's lower edge and moves the cards under it down; the menu starts with the pipeline.

**2. What it needs.** What do I have to do?
A column is one sheet of short rows, and only a real question to you rises out of it, with Answer under it and one "needs you" number in the header that filters the column.
The working column is the widest, so the question, its answer and the rows under it stay in view together. Every other row says its state and what comes next, and names its stage once; the menu keeps one order for every card and lights the row that fits.

**3. Story.** What happened?
The newest event leads in larger type with its time and up to three pictures, except on a card with a question to you, where the question is larger; cards that changed since the last look are lighter than those already seen.
Opened, a card reads as a summary and then events, newest first; the header counts changes and the menu is the shortest of the three.

## What left the card, and where it went

The same in all three unless a column says otherwise.

| Today | New place |
| --- | --- |
| Rename by click on the title | Card menu, "Rename". A press on the title or the body opens the card in place. |
| Pin a column | Column ⋯, "Keep wide" |
| Widen a column | Column ⋯, "Widen column" |
| "+ Agent" on the face | Dropped from the card. "Ask" (opened card; menu in 2 and 3) opens the large window, where an agent is added. |
| Move status | Card menu, "Move", never in the first group. In 3 it is inside "Edit card". |
| Colour and icon pickers | Card menu, "Look". In 3, "Colour and icon" inside "Edit card". |
| Dates on the face | Dropped. An overdue date is a few words in the state line and never colours the card; the creation date is under "Technical details". |
| Timeline | Desktop: the bar's "Timeline", as today. Phone: the fifth tab. |
| Skip and retry a stage | 1 and 2: menu, "Retry or skip". 3: the large window, through "Open stages". |
| Close the pipeline | 1 and 2: last row of the menu. 3: the large window, through "Open stages". |
| Past attempts | The large window, through "Open stages" |
| Conversations, composer and graph in the card | The large window, from a stage's name, the conversations link or "Ask" |
| Status pill | An 8 px dot; hover or focus gives at most three short facts |
| ⋯ always on the face | Desktop: over the card's top edge under the pointer or the focus, and on the opened card; the right button opens the same menu. Phone: long press, or ⋯ on the opened card. |

## Choices worth judging

- **2: the column's ⋯ is hidden at rest.** It comes with the pointer or the focus, because the "needs you" number is the header's one button.
- **2: the chain stands at the row's left edge** as a thin joined line. It runs through the state dot in equal steps. The state names the stage, the foot the next one; the opened card lists them all.
- **3 has no pipeline controls but Pause in its menu.** That keeps the menu short and puts retry, skip and close one window further away.
- **Spend opens when the pointer rests on the tokens** and goes when it leaves the card; a press or a tap keeps it. It opens inside its own card in all three, so no other card loses its title.
- **An open menu touches its card,** which is outlined, with its ⋯ pressed. From
  the working column it stands to the right, over the empty Waiting strip and
  the Done column, so the question and its Answer stay in view.
- **The dot's popover stays inside its own card.** It takes empty space when there
  is some, else it covers whole lines and never the state it explains. It lies in
  one row or stands in three, whichever hides less. On the phone it may cover the
  title of a two-line row.
- **1 and 2: a closed phone card shows its first picture whole and their number;** 3 shows two. A card without pictures stays short.
- **1024 px with the sidebar open:** the columns scroll sideways, as they do today.
- Every link into the large window is drawn but leads nowhere here, and so are the menu's commands.

## Rendering

The kanban driver has one case for this page. It draws each variant's frames,
reads them for cut, overlapping or pale text, stray buttons, menu and popover
bounds, words a menu or popover cuts and a title that moves, and writes them to
`$LLV_EVIDENCE_DIR/board-rewrite/`:

```
LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_STATE_DIR=<private dir> \
  bash scripts/gate-slot.sh bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "board rewrite prototype"
```

Six frames per variant (`v1`, `v2`, `v3`) are kept beside this file in `frames/`,
which is not committed: `desktop-dark-uk`, `desktop-light-en` (one card opened),
`menu-dark-uk`, `spend-dark-uk`, `phone-dark-uk` and `phone-menu-dark-uk`. The
driver also writes three extras: the dot's popover, 1024 px and an opened phone card.

`prototype/board.fixture.tsx` is the entry and `?variant=1|2|3#p=atlas` picks the
variant. `boot.ts` empties the evidence fixture's own board, `data.ts` holds the
tasks, `parts.tsx`, `frame.tsx` and `menus.ts` what the variants share, and
`variant1.tsx` to `variant3.tsx` one direction each.

The opened card of variant 1, for a task with several pipelines or none, is drawn
in three ways in [`open-card/`](open-card/README.md).
