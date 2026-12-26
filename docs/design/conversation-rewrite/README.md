# The conversation, rewritten: "Timeline"

The design record of the new conversation: feed, message field, pictures and
the full-screen viewer, on the desktop and the phone. The operator chose
variant 3 of three prototypes in December 2026. The prototypes stay on their own
branch; only this record is here.

Status: built. The common ground is `src/components/feed/items/`, the feed
`src/components/feed/timeline/`, the field and its waiting pictures
`src/components/composer/`, the viewer `src/components/feed/Lightbox.tsx`.
Every conversation is drawn by them: the agent window, the orchestrator panel,
Legatus and the phone.

## What was chosen

A thin line with small dots runs through the agent's side. The person's own
messages interrupt it as full-width tinted blocks. Calls are points on the
line; opened work shows as nested points.

- **One feed for every engine.** Claude and Codex look and behave the same. An
  adapter per engine turns records into one set of items; the drawing never
  asks which engine it is.
- **Thoughts are plain text** in their place in time. They have no box, label
  or press, and never fold. An engine that gives no readable text leaves
  nothing, not even an empty row.
- **What was removed stays removed:** bubbles, tool icons, the eye chip over
  the field, the restore button after a finished turn, file names and bytes in
  the viewer, cards about delivery over the field.
- **A failed call** stays on the line with its whole cause, one Copy and ⋯.
- **Context size** stands beside the duration with its unit, in four colours. A
  folded block takes the colour of its heaviest call. `~` marks an estimate.
- **A started or messaged agent** is one link to its conversation and never
  folds away.
- **The place being read never moves** because of a new item, a fold or an
  opened row.
- **The phone's field** has a grip: a drag or a tap switches between medium and
  tall. Send is the only filled button; Stop is a separate button beside it,
  only while a turn runs.
- **Pictures** are always whole and numbered under or beside the picture, never
  on it. One is removed in the full-screen viewer.
- **"↓ 2 new"** is the only thing that floats over the feed, always in the same
  corner. The feed is clear under it: nothing is drawn or can be pressed there,
  and no row of the transcript is spent on it.
- **An unconfirmed message** has a dot and its state in words, and a press on them
  opens Send again, Discard and Copy.
  It never blocks the field.

## Which calls are folded

Decided by the operator on 2026-12-22. One rule for every conversation: agents,
orchestrators, Legatus, desktop and phone.

1. The last block of calls is seen in full, one line per call, while it is the
   last thing in the feed and the turn runs.
2. As soon as anything follows it (text, a thought, a message, another event),
   or the turn ends, the block folds into one line. A press opens it again.
3. Thoughts are text and never fold.

`markBlocks(items, running)` in `blocks.ts` is the whole rule. It reads the
order of the items and whether the turn runs, and nothing else.

The engines write their records in a different order, so the order is settled
first (`placeByStart`). Claude records a call when it starts and its result
later. Codex records an operation when it ends: 0.8% of 81,000 sampled calls
arrived after text that began later. Such a call goes back to where it began.
It joins the folded block there, and neither opens nor splits it. A block is
named after the item before it, so a late first call keeps the block the same.

A message with no record yet has only the browser's clock, which can be ahead of
the agent's machine. No call moves above such a message, and once its record is
here the record's time is used. Whether the message waits for a running turn is
noted when it is sent (`intoTurn` in the outbox), so no clocks are compared.

## The feed

`Timeline.tsx` draws a list of rows from the items; `LogFeed.tsx` keeps the
scroll, the outbox, the sender of each message and the reader's place.

- **Edges.** The column is at most 960 px and text lines at most 760 px; tables,
  code, pictures and figures take the whole column, by text and by a tool alike.
  A table up to 1.45 times wider than its place wraps its cells and is seen
  whole; a wider one scrolls. Rows are 28 px on the desktop and
  44 px on the phone, where text starts 32 px from the edge.
- **The head of an answer** stays in view while its answer is read. It names
  the engine, or "Orchestrator · parallel self" in a parallel self's block. The
  phone lays out every row, so there only the heads around the top edge are
  sticky (`timeline/stuckHeads.ts`); while the feed flies they are left alone.
- **A followed feed** never starts with a sliced line, at the edge or under a
  pinned answer head. It steps back into
  the blank under the last row, or a blank of at most one row pushes the slice
  out (`tailPlan` in `feedTopEdge.ts`).
- **A block keeps its element** while calls join it, when it folds, when an
  older page or a late call lands in front of it, and when Codex replaces a
  script by the calls it made. A live row keeps its element when its record
  arrives.
- **Folding while following** leaves the text where it is: the freed height
  stays as a blank under the last row and the next rows fill it. A block whose
  rows the reader is in stays open until the reader leaves it.
- **Opening while following** keeps the pressed row under the finger: what opens
  grows below it, and the feed stops following until the reader goes back down.
- **"Show less" stands under the text it folds**, so that control and what
  follows it stay where they were when it is pressed.
- **Away from the end the page keeps its first row**, however much arrives
  below, so the row being read is never dropped and "n new" counts them all.
- **One call is one line**, open or folded. A folded block names its work on
  the desktop, "3 reads, 2 changes, 1 task", and counts it on the phone, "3
  steps, 1 error". Its failed calls stay under it with their cause. Opened, its
  calls stand a step in from the line. On a narrow row the title gives way
  before the cause or "result unknown" does.
- **A figure shown by a tool** stands in its answer as one written in the text:
  no dot, the same distance to the words and to the next figure. The rows carry
  that as `data-next`; `:has()` there doubled the time older rows take to mount.
- **A message sent into a running turn** waits under the live calls and does
  not fold them, because the agent has not taken it yet.
- **The live point** ends the line: what the agent does and for how long this
  step runs. A press says in words how long the agent is at this message and on
  which account. It holds no command text.
- **"n new"** counts what arrived below the reader, without the reader's own
  messages.

The browser cases are in `conversationWindow.browser.test.tsx`, "the timeline
feed": one invented conversation written as Claude and as Codex records and
compared row by row, what a press opens, and a turn each engine really ran
(order, times and lengths only) played back with every painted frame checked.

| Removed | Its place |
| --- | --- |
| `FeedItem`, `ToolCard`, `CmdGroupCard`, `RecordCard`, `SysMsgCard`, `ImageCard`, `WakeupCard`, `OrchestrationCard`, `McpCallCard` | `timeline/TimelineRow.tsx`, `Calls.tsx`, `Messages.tsx`, `Pictures.tsx` |
| `LiveTurnRows`, `toolBlocks` | the same rows, from `items/live.ts` and `items/blocks.ts` |
| `TurnStatusBar`, the live-tail pill | `timeline/LivePoint.tsx` |
| `toolDisclosure` | `timeline/opened.ts` |

## The field

`ComposerBar.tsx` draws one field for a conversation, a draft of an agent and
a task's form. `field.css` holds its look; `composerScroll.ts` its heights.

**Desktop.** One frame with the text and a row of tools under it. At the left:
attach, the model with its reasoning as bars, the context mode. At the right:
the unconfirmed count, own-message steps, ⋯, dictation, Stop and Send. Nothing
stands between the feed and the field. The row is the same for Claude and Codex.
What Claude cannot do (context mode, a live voice conversation) keeps its place
and says so there and in ⋯.

- Send is the only filled button. Stop stands beside it only while a turn runs,
  and no menu repeats it. The phone's ⋯ has it only for a conversation without a
  field, or for a turn the host runs and the bar has not seen yet.
- Talking to the agent by voice starts from ⋯. Its End button is in the row only
  while the call runs.
- A pane under 640 px with undelivered messages, and any pane under 560 px,
  drops the words of Stop and Send. Under 460 px it drops the reasoning bars
  and the count beside the steps.

**Phone.** The field meets the feed on a hairline. The keyboard decides its
size:

- With the keyboard away the composer takes at most 40% of the conversation.
  The field grows with the text up to four lines.
- While the operator writes, the field has one of two fixed heights, so no
  typed, dictated or deleted line moves the page. The lower one shows five or
  six lines, the taller up to twelve; three lines of the feed stay in view.
- The grip changes the height by a drag, a tap or a key. It is not drawn where
  the screen has room for one height only, as at 320×568, nor in a draft or a
  task's form, which have no feed to share the screen with.
- **The row over the field** is 44 px high and holds the voice with its last
  words, the unconfirmed count and the own-message steps. It folds away while
  the operator writes, and on a short screen while pictures wait. During a call
  it stays.

**The voice head** stands in that row. A press opens its sheet: mute, end,
conversation, Hide. Outside a conversation, and where a sheet or a viewer lies
over a live call, it is the round head of
[phone-voice-head-build.md](../phone-voice-head-build.md).

**A message still on its way** shows all its words and says its state in words
beside its time, where a delivered message has the time alone: waiting for the
turn, not confirmed, not delivered. An unconfirmed one also has the amber dot. A
press on that line opens Send again, Discard and Copy: a menu on the desktop, a
sheet on the phone. The count
in the field goes to the next such message. A failed one says its cause in the
menu in plain words; the technical text is behind "Details". The menu floats and
moves no row. On the phone Copy always stands beside the message.

A message the feed has no row for (a record from another device, a send that was
refused before it had a row) is counted in the field, and a press opens the
list with Retry and Discard. Nothing is listed before that press.

**A failed dictation** leaves the text and the pictures in the field. **A
refused message** stays in the feed whole, with Send again, Discard and Copy
under its status line; what is refused before it became a message stays in the field.

## Pictures

- **Waiting pictures** stand in the field, each whole at its own proportions
  with its number beside it, in up to two rows. A conversation under 600 px
  shows one line with the numbers under the pictures. The head says how many
  there are and has "Clear all". Its words give way on a short screen.
- **Sent pictures** stand in their message, whole, with their numbers under
  them.
- **The viewer** is one component for every picture in the product. The top has
  the place among the pictures and ×; the bottom a track with a part per
  picture, up to ten, and one bar beyond that. A waiting picture has Remove at
  the top left, the only place it can be removed one by one. A picture's file
  name and size are not shown. A picture with a source (a task's album, a
  prototype's frame) says its source in a line of its own.
- **Moves:** arrows, a swipe or the track change the picture. `+`, `-`, the
  wheel or two fingers zoom about the cursor or the fingers; `0` returns to the
  whole picture; a double tap goes between whole and 200%. Escape, ×, a pull up
  or down and a press beside the picture close it.
- It opens above everything, takes the focus and gives it back.

## Where functions went

| Before | Now |
| --- | --- |
| Eye chip over the field | removed |
| Restore button after a finished turn | removed |
| File name and bytes in the viewer, zoom buttons | removed; the keys and fingers above |
| Cards about delivery over the field | the status line on the message and the count in the field |
| × on a waiting picture | Remove in the viewer |
| Arrow beside Send with the other ways to send | desktop: ⋯, "Send options"; phone: the model's sheet |
| Context mode on the phone | a switch at the top of the model's sheet |
| Opening in a terminal, compacting | desktop: ⋯ in the field; phone: ⋯ in the header |
| Floating voice head in a conversation | the row over the field; "Show voice" under ⋯ in the header |
| Agent's status over the field | the live point at the end of the line |
| Folder, exit code, start and end time on a command's card | the first row of the opened call, also when the command printed nothing |
| Replay and retryable marks on a Delegatus call | in its opened result |
| Card of a scheduled wake-up: the time | the call's line, "Wake up later: check CI · at 14:20" |
| The same card: its countdown, the mark that a later one replaced it, its own "wake-up plan" heading | removed; the reason and the prompt are in the opened call |

## Records and items

"Claude" and "Codex" name the record each engine writes. The title is in the
reader's language (`titles.ts`, en and uk).

| Item | Claude | Codex | Title | What opens |
| --- | --- | --- | --- | --- |
| message | `user` text and pictures; delivered messages by delivery evidence | `user_message`, `UserMessage`, `message` role user | its own text and pictures | nothing |
| answer | `assistant` `text` | `agent_message`, `AgentMessage`, `message` role assistant, `Plan` | its own text; the one that closed the turn has its duration | nothing |
| thought | `thinking` with text | `Reasoning` and `agent_reasoning` with text | its own text | nothing |
| call: read | `Read` | command `cat`, `nl`, `head`, `tail`, `sed -n` | Read bank.ts, lines 1–40 | path or command; content |
| call: search, list | `Grep`, `Glob`, or the command | command `rg`, `grep`, `ls`, `find`, `tree` | Search "paidAt" in src | pattern or command; matches |
| call: edit | `Edit`, `MultiEdit`, `Write`, `NotebookEdit` | `FileChange`, `apply_patch` | Edit bank.ts (+34 −12) | the changed lines |
| call: command | `Bash` | `CommandExecution`, `exec_command`, `local_shell_call` | Claude's description, else Command bun test | exit code, time, folder; whole command; output |
| call: web | `WebSearch`, `WebFetch` | `Extension` `web.*`, `WebSearch`, `web_search_call` | Web search "…", Open web page: … | request; results |
| call: MCP | `mcp__server__tool` | `McpToolCall`, `mcp_tool_call_*`, `function_call` with an MCP namespace | catalog: find item; a Delegatus call by what it did, without ids | arguments; result |
| call: agent | `Agent`, `Task`, `SendMessage`, Delegatus calls | `spawn_agent` and its family, `CollabAgentToolCall`, `SubAgentActivity`, Delegatus calls | Start agent: …, Message to agent: … | task; result; a link to the conversation |
| call: plan | `TodoWrite`, `Task*`, plan mode | `update_plan` | Update plan | the plan |
| call: picture | `Read` of a picture | `ImageView`, `view_image`, `ImageGeneration` | Look at picture: a.png | the picture |
| call: background | `Monitor`, `TaskOutput`, `TaskStop`, `ScheduleWakeup`, `Cron*` | `wait`, `write_stdin`, `Sleep` | Wait for command output, Wake up later: … · at 14:20 | arguments; output |
| call: question, skill | `AskUserQuestion`, `Skill` | `request_user_input` | Question to you: … | arguments; answer |
| call: script | none | `exec` with no recorded operation, or failed by itself | Script: first step | source; output |
| call: unknown tool | any other name | any other name | Unknown tool: … | arguments; output |
| notice | `compact_boundary`, interruption text, `api_error`, `isApiErrorMessage`, other `system` text | `context_compacted`, `compacted`, `turn_aborted`, `task_complete` with an error, review mode, role developer | Context compacted, Turn stopped, … | summary or text, where there is one; a failed Claude turn says Claude's own words on its row |
| card | review, quoted memory, long paste, mandate, voice turn | the same | its own; the one that closed the turn has its duration | its own |
| unknown | any type outside the bookkeeping list | any type outside the bookkeeping list | Unknown record: … | the record |

A call ends as done, failed (with its cause), cancelled (refused, or stopped by
the person) or unknown (its turn ended and no result was recorded). Nothing is
"running" once its turn is over. A turn can die with no record of its end: its
call is unknown from the next Codex `task_started`, or from the next Claude
message by its id, because Claude answers every call of one message before it
begins another. A message the person sends meanwhile ends nothing. A
`SendMessage` answered with `"success": false` is failed, with the reason it gives.

Bookkeeping is a closed list in each adapter: usage, settings, reminders added
to the prompt, stream deltas and tool definitions being loaded (`ToolSearch`,
`tool_search_call`), and the document a `Read` of a PDF gives the model. One the
person sent is named under their words. Neighbouring unknown records that say
the same are one item with a count; one that says something else has its own row.

A Codex script (`exec`) records each operation it ran as a call of its own. The
script's row would repeat them, so it gives them its place and its context
size, split by their estimates and marked `~`.

## The live turn

`live.ts` turns the engine's stream into the same items through the same
adapters. A live row and its record share one key, so nothing moves when the
record arrives. The stream carries text and calls. Thoughts come from the
transcript, which both engines write block by block during the turn.

## Where one engine gives less

Measured on recent transcripts, structure only, December 2026.

- **Thoughts.** Codex: none of about 30,000 reasoning records had readable
  text; they are encrypted and its reasoning summary setting is `none`. Claude:
  about 15% had text, the rest came empty.
- **What a command is for.** Claude describes most commands in words, in the
  language it chose. Codex gives only the command. A long script is titled by
  its first step after `set`, `cd` and `export`.
- **Reading and searching.** Codex does both through commands. A simple command
  gets the same title as Claude's tool; a compound one stays a command.
- **Task of a native agent.** Codex can encrypt it; the title is then the
  agent's name.
- **Edits.** Codex records no result for a file change, so its context size is
  unknown unless a script ran it. A live Codex edit has file names without line
  counts until it is recorded.
- **A failed turn.** Claude gives the message; for Codex the reader withholds
  it and shows the kind of failure.
- **Background agents of the engine itself** have an engine id and no Delegatus
  conversation, in both engines. Only agents started through Delegatus have a
  conversation to open.

## Cost

The last 6,000 lines of a generated 100 MB transcript, the window a pane keeps,
on a busy machine. The old feed reads the same lines in the same run.

| | Codex, feed | Codex, items | Claude, feed | Claude, items |
| --- | --- | --- | --- | --- |
| Opening, CPU, median (least) of 8–10 | 1,067 (794) ms | 1,002 (882) ms | 1,303 (1,069) ms | 1,344 (1,110) ms |
| Memory kept, same in 3 runs | 185.7 MB | 186.3 MB | 78.9 MB | 80.5 MB |
| One more line, CPU, median (least) | 973 (837) ms | 1,046 (831) ms | 2.0 (1.4) ms | 6.0 (3.1) ms |

Opening differs by less than the runs differ among themselves. One more line of
Claude costs 2–4 ms more. The items keep
0.6–1.6 MB more, because a row per call replaces a folded group. The Codex
append is slow in both: this generated window makes the reader start over when
it slides. `items.performance.test.ts` holds the opening time.

The whole conversation in Chromium, 5,000 lines in 1,500 rows, median of ten
paired runs against the feed and the field it replaced:

| | Before | Timeline |
| --- | --- | --- |
| Opening, 1440 px, main-thread time | 581 ms | 595 ms |
| Opening, 390 px | 1,000 ms | 830 ms |
| 90 frames of a fast scroll, 1440 px | 638 ms | 659 ms |
| 90 frames of a fast scroll, 390 px | 733 ms | 681 ms |
| Longest of 95% of those frames, 1440 / 390 px | 17.6 / 17.0 ms | 16.8 / 16.9 ms |
| Memory kept, 1440 / 390 px | 33.5 / 33.4 MB | 33.5 / 33.6 MB |

Single runs spread wider than these differences. A second probe of the phone
alone, eight paired runs, had the timeline busier: 934 ms against 723 ms over
the fast scroll, 421 ms against 376 ms over 120 frames at reading speed, with
the same 17 ms frames. So the phone's scroll drops no frames, and its
main-thread cost is level at best.
