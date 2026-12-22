# The opened card: three ways to show who worked

The chosen direction, "Stage chain", answers where one pipeline stands. A task
can also have several pipelines, conversations outside any of them, and an order
in time. Here are three answers for the opened card, in the real Viewer, on the
parts of [variant 1](../prototype/variant1.tsx). Only the part under the summary
differs; the card's face, header, spend, menu and colours stay as chosen. No
product component changes.

## The variants

**1. Pipelines first.** Which line of work is this?
Each pipeline is a named heading that folds. The one that moves stands open as the chosen chain, with a row for every run of a stage; conversations outside a pipeline follow in a fold of their own, or by day when there is nothing else.
*Cost:* time restarts in every group, so two pipelines that ran side by side do not show it. A paused or finished one is one press further.

**2. One chronology.** What happened last?
Every conversation in one list, newest first. The pipelines stand above it as the heads of thin rails, and each row sits on its pipeline's rail; a press on a pipeline leaves only its rows.
*Cost:* the rows of one pipeline are scattered between others, and its order reads upwards. The rails take the left edge, and past four or five pipelines they take too much of a phone.

**3. Time track.** What went on at the same time?
Every conversation is a bar on one axis, so parallel work stands one bar over another. A folded pipeline shows all its bars in one line.
*Cost:* the tallest rows, and on the phone the fewest on one screen. A short run is a mark a few pixels wide, so its length is read from the figure. A column under 460 px gives the bars a line of their own, as the phone does. Hours without work are left out of the axis, so distance across a break means nothing.

## What is where

| | 1 | 2 | 3 |
| --- | --- | --- | --- |
| Order | Pipeline by pipeline, oldest run first; the rest newest first | Newest first | Pipeline by pipeline, newest run first |
| Open at rest | The pipeline that runs, today, conversations outside a pipeline | The newest eight, on the phone six | The pipeline that runs, conversations outside a pipeline |
| A long list | A pipeline keeps its newest eight runs, on the phone three; "3 more, from 13:20 to 14:05" stands before them | "8 more" with their times, after the newest | A group keeps its newest ten; "more" stands after them |
| What comes next | Last line of the open chain | In the pipeline's heading | In the pipeline's heading |
| Desktop window | The same groups in a list at the left, ‹ › in the header | The same list at the left, ‹ › in the header | The task's track over the conversation, each bar a press; ‹ and › name the neighbours |
| Phone window | ‹ and › name the neighbours, "6 of 16" opens the list | The same | The same |

The same in all three:

- **A row** says the role with its engine mark, the try when it is not the first,
  what the conversation was about, its start, its length and its result. The
  whole row opens the conversation in the large window, or full screen on the phone.
  Closing it leaves the card where it was.
- **A mark at the left** gives the state: a tick, a green dot for work, a ring for a
  pause, a turned arrow for a run that sent the work back, a cross for one that
  did not finish. The result says it in words.
- **The closed card** draws what is not over: each pipeline as its own chain under
  its name, then the conversations at work with their length so far. At most three
  stand there; the rest and what is finished are one line of counts.
- **The menu** of a task with several pipelines names each one that is not over,
  and its actions open under the name.

## The scenes

`parts` has three pipelines (one at its fourth stage after Design and Critic went
round twice, one paused, one merged) and two conversations outside them, 16 in all.
`receipt` has nine conversations over three days, two at work, and no pipeline.
`night` has two pipelines that run side by side. The rest of the board is the
prototype's. All of it is invented.

Every fact on a row is one the product already keeps: a stage's attempts with
their engine, start, end and reported result, and a conversation's title and
times. What the conversation was about in a few words is today the stage's name or
the conversation's title, so short names are the one thing code would have to add.

In the large window the conversation itself is a stand-in, and the menu's commands
lead nowhere here.

## Rendering

The kanban driver has a case for this page. It draws the frames, reads each one for
cut, overlapping or pale text and for marks over words, opens every fold and counts
the conversations, follows a row into the window and back, and writes the frames
to `$LLV_EVIDENCE_DIR/board-rewrite-open-card/`:

```
LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_STATE_DIR=<private dir> \
  bash scripts/gate-slot.sh bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "open card"
```

Nine frames per variant (`v1-`, `v2-`, `v3-`) are kept beside this file in `frames/`,
which is not committed:

| Frame | What it shows |
| --- | --- |
| `open-dark-uk`, `open-light-en` | Three pipelines, opened |
| `talks-dark-uk` | Conversations only, opened |
| `closed-dark-uk` | The closed cards |
| `phone-open-dark-uk`, `phone-agents-dark-uk` | Three pipelines on the phone, from the top and scrolled to the agents |
| `phone-talks-dark-uk` | Conversations only, on the phone |
| `window-dark-uk`, `phone-window-dark-uk` | After a press on a row |

`extra-phone-list-dark-uk` is the phone's list of the task's conversations, and
`v1-extra-phone-closed-dark-uk` the closed cards on the phone.

`board.fixture.tsx` is the entry: `?variant=1|2|3&first=parts|receipt|night#p=atlas`
picks the variant and the card at the top of its column. `boot.ts` adds the agents
at work, `data.ts` holds the scenes, `parts.tsx` the row, the closed card and the
menu, `window.tsx` the large window, and `variant1.tsx` to `variant3.tsx` one answer
each.
