# The conversation, rewritten: "Timeline"

The design record of the new conversation: feed, message field, pictures and
the full-screen viewer, on the desktop and the phone. The operator chose
variant 3 of three prototypes in December 2026. The prototypes stay on their own
branch; only this record is here.

Status: the common ground (`src/components/feed/items/`) and the feed
(`src/components/feed/timeline/`) are built. Every conversation is drawn by
them: the agent window, the orchestrator panel, Legatus and the phone. The
message field and the full-screen viewer are still to come.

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
- **"↓ 2 new"** is the only thing that floats over the feed.
- **An unconfirmed message** has a dot that opens Send again, Discard and Copy.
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

## The feed

`Timeline.tsx` draws a list of rows from the items; `LogFeed.tsx` keeps the
scroll, the outbox, the sender of each message and the reader's place.

- **Edges.** The column is at most 960 px and text lines at most 760 px; tables,
  code and pictures take the whole column. Rows are 28 px on the desktop and
  44 px on the phone, where text starts 32 px from the edge.
- **The head of an answer** stays in view while its answer is read. It names
  the engine, or "Orchestrator · parallel self" in a parallel self's block.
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
- **One call is one line**, open or folded. A block of several folds into
  "3 steps, 1 error", and its failed calls stay under it with their cause. On
  a narrow row the title gives way before the cause does.
- **A message sent into a running turn** waits under the live calls and does
  not fold them, because the agent has not taken it yet.
- **The live point** ends the line: what the agent does and for how long this
  step runs. A press says how long the turn runs and names the step.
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
| call: command | `Bash` | `CommandExecution`, `exec_command`, `local_shell_call` | Claude's description, else Command bun test | whole command, folder, output, exit code |
| call: web | `WebSearch`, `WebFetch` | `Extension` `web.*`, `WebSearch`, `web_search_call` | Web search "…", Open web page: … | request; results |
| call: MCP | `mcp__server__tool` | `McpToolCall`, `mcp_tool_call_*`, `function_call` with an MCP namespace | catalog: find item; a Delegatus call by what it did, without ids | arguments; result |
| call: agent | `Agent`, `Task`, `SendMessage`, Delegatus calls | `spawn_agent` and its family, `CollabAgentToolCall`, `SubAgentActivity`, Delegatus calls | Start agent: …, Message to agent: … | task; result; a link to the conversation |
| call: plan | `TodoWrite`, `Task*`, plan mode | `update_plan` | Update plan | the plan |
| call: picture | `Read` of a picture | `ImageView`, `view_image`, `ImageGeneration` | Look at picture: a.png | the picture |
| call: background | `Monitor`, `TaskOutput`, `TaskStop`, `ScheduleWakeup`, `Cron*` | `wait`, `write_stdin`, `Sleep` | Wait for command output, Wake up later: … | arguments; output |
| call: question, skill | `AskUserQuestion`, `Skill` | `request_user_input` | Question to you: … | arguments; answer |
| call: script | none | `exec` with no recorded operation, or failed by itself | Script: first step | source; output |
| call: unknown tool | any other name | any other name | Unknown tool: … | arguments; output |
| notice | `compact_boundary`, interruption text, `api_error`, `isApiErrorMessage`, other `system` text | `context_compacted`, `compacted`, `turn_aborted`, `task_complete` with an error, review mode, role developer | Context compacted, Turn stopped, … | summary or text, where there is one |
| card | review, quoted memory, long paste, mandate, voice turn | the same | its own | its own |
| unknown | any type outside the bookkeeping list | any type outside the bookkeeping list | Unknown record: … | the record |

A call ends as done, failed (with its cause), cancelled (refused, or stopped by
the person) or unknown (its turn ended and no result was recorded). Nothing is
"running" once its turn is over.

Bookkeeping is a closed list in each adapter: usage, settings, reminders added
to the prompt, stream deltas and tool definitions being loaded (`ToolSearch`,
`tool_search_call`). Neighbouring unknown records of one type are one item with
a count.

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
