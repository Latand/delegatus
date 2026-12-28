# A tour of the interface

This page walks through the screens you work in, one piece at a time: the
board, **Needs you** and the Legatus screen, a card's ⋯ menu, the agent window, the sidebar,
conversations and the composer. For the ideas behind them, read
[Core concepts](concepts.md); for the things you do every day, read
[Everyday workflows](workflows.md).

## The board

The board shows every task in a project and what it is waiting for.

Each task is a card in one of four columns: Inbox, In progress, Waiting and
Done.

- **On the card.** Its title, then its pipeline as a chain of stages: the dot
  stands on the stage the work has got to, and beside it the card says whether
  the task is moving, waiting or stopped. Rest the pointer on the tokens to see
  what the task has spent.
- **On the column.** The bar under a column's name divides its cards: amber for
  those that wait for your answer, then running, waiting on the machine, failed
  and paused.
- **Status note.** Up to 280 characters, written by an agent, the orchestrator
  or a parked pipeline, saying what is happening now.
- **Order.** Inside a column the cards with the newest agent work come first.
  A task can be high, normal or low priority; in the Inbox, cards worked in the
  last three days stand above that queue.
- **An opened card.** A press on a card opens it in place: its summary, news and
  images, **Ask**, the stages and conversations, and **Technical details**. The
  timeline of all tasks is behind **Timeline** in the bar; on a phone a task's
  own timeline is on its screen.
- **Undo.** Ctrl+Z undoes your own moves, edits and hides on the board, and
  Ctrl+Shift+Z redoes them.

**Ask** on a card puts that task above the orchestrator's composer as a
chip, so your next message is about it. On a phone the button is on the
task's screen.

When the orchestrator starts a pipeline, launches a stage, creates a task or
moves one, a wire runs from the orchestrator to that card for about a minute
and then fades. Point at a wire to see its task's title, and click it to go
to the card. At rest the board draws nothing.

![Three columns of a project's board: a task in Inbox; In progress with its working agents, a running pipeline's stages and a card that needs your answer, counted in the column's head; Waiting with a card that names what it waits for](../media/readme/board.svg)

## Needs you

When a task needs you, its card's state line says why and shows **Answer**.
It can be a question from an agent, a plan to approve, a permission prompt, a
message that did not arrive, or a stage waiting on your decision. A stop the
project's orchestrator can handle goes to it first, and the card says so; the
manual answers, such as skip and retry, are in the card's ⋯.

- **The counter.** **Needs you** at the top of the board counts what waits
  across all projects. The sidebar's **Legatus** row and the phone's ⚠ show
  the same number.
- **The list.** A press on **Needs you**, from any board, opens the Legatus
  screen with its column on **Needs you N**: every project's forms, each with
  who asked and from which project, then any other wait of a project with no
  orchestrator, which says how long it has waited and opens its card. A tool
  permission is answered on its row with **Allow once** or **Deny**. On a
  phone the ⚠ opens the same column as a sheet. A workspace member sees the
  forms of the projects their workspaces hold.
- **What it holds.** Only what waits on you. What a rule or the orchestrator
  settled goes to the Reports log as a completed line.
- **The filter.** While something waits, the **Needs you** filter beside the
  search (or the F key) dims every card that does not wait on you.

## Legatus

Legatus is the orchestrator above every project's orchestrator, on this
machine and on the machines you linked. The sidebar shows it after
**Overview**, with **New agent** under it.

- **Its screen.** Legatus's seat with its chat, its state and next wake, the
  machine's CPU and RAM against a 75–85 % target, and **How far Legatus decides
  alone**, closed. Beside the chat its column holds **Needs you N**,
  **Reports** and **Answered for you**. In a narrow window the column takes
  the chat's place, and the column's toggle in the seat's header brings the
  chat and its composer back. On a phone the column scrolls with the screen.
  Under the seat, one card per
  orchestrator on every machine; a card on another machine opens that
  machine's own Delegatus.
- **Not started.** An installation starts without Legatus. The screen says so
  and offers **Start Legatus**, which gives it a seat and a chat. The forms
  still wait in its column, and Legatus answers none of them for you.
- **For a workspace member.** Legatus is the owner's: the screen says so,
  shows no seat and no **Start Legatus**, and keeps the member's forms in its
  column.
- **New agent.** Opens a new agent on the board of the project you are on,
  or of the first project in the sidebar from the Overview or Legatus.

## A card's ⋯ menu

On the desktop a card's ⋯ holds three groups, top to bottom:

- **The pipeline.** Pause or resume it, **Open stages**, and **Retry or skip**
  the stage it stands on.
- **The task.** Rename it, edit its description, **Look** (colour and icon) and
  **Move** (another column, the waiting reason, the priority). Look and Move
  open in place.
- **What takes the card away.** Hide it, or close the pipeline.

The ⋯ appears over the card's top edge under the pointer or the keyboard focus,
and the right mouse button opens the same menu. An action that cannot be used
now says why in its tooltip. On a phone, a long press opens the card's menu.

A column's ⋯ widens the column, keeps it wide and hides its idle or finished
cards. The board's ⋯ keeps merging and the orchestrator's switches on pages of
their own.

![A task card's ⋯ menu beside its card: the pipeline first, then the task, then what takes the card away](../media/readme/card-menu.svg)

## The board header and the Overview

The Overview board shows what is running across all projects, and when a
conversation changes it redraws only that project's part.

The header is one row: find with its filter, **+**, the orchestrator panel,
recent agents under an icon, ⋯ and **Needs you**. Use **+** to add tasks and
start agents on them yourself. Tasks the board does not draw are under
**Hidden** in ⋯.

## The agent window

An agent you open, from a stage, a conversation row or a link, opens in one
window over the board, and the board keeps its layout. The window lists
every open agent on its left: click a row to read it, or press Alt+J and
Alt+K to step between them. Esc closes the window and a pill in the header
brings it back. The orchestrator's expand button opens it in the same
window.

## The sidebar

The left sidebar is one panel. Pinned projects come first, then the rest,
then an Archive fold, each section with its count.

- **A project row.** Its name, how many items wait on you, how many agents
  are working and how long ago something last happened. "Working" counts
  agents whose turn is running right now, the same rule the board uses.
- **The system block.** Below the list, every account with what is left of its
  weekly limit, Copilot and Telegram, then one line each for RAM, CPU and
  swap. An account's name opens the accounts window with each plan and every
  window's reset time; its percentage opens the chart. The RAM, CPU and swap
  lines open the running agent sessions, where you can stop one, the
  background work and the kept worktrees.
- **Low disk.** A "Disk" line shows free space and names what takes the most
  room. New lanes wait while it is critically low.

## Conversations

Delegatus shows every agent conversation on your machine as a readable chat,
whoever started it.

On start it reads the transcripts already in `~/.claude`, `~/.codex` and
`~/.copilot`, so your existing sessions show up right away. That covers
Claude Code sessions and their subagents, Codex rollouts and their
background shell tasks, and Copilot sessions.

Each tool call is a card.

- **Calls.** An edit shows as a diff, a command shows with its output, and an
  image the agent looked at shows as a thumbnail you can open full size. In
  the preview the wheel zooms about the cursor and a drag pans; on a phone
  two fingers zoom and one pans, and a sideways swipe steps to the next
  picture.
- **Summary line.** It groups the calls ("wrote 1 file · patched 1 file · ran
  1 command"); expand it to see each one.
- **Context cost.** Next to a call's duration, such as `352ms · 12.4k`, a
  number shows how many context tokens its result added, in four colour bands
  from quiet under 1 000 to red from 20 000.
- **Live.** New output streams in live, and every conversation has its own
  link.
- **Search.** Press `/` to search your messages across every project, engine
  and account, or switch the search to everything the agents wrote too.

![A Claude Code conversation: an edit shown as a diff, a test run with its output, and the answer](../media/readme/conversation.svg)

A card reads *working* while the agent is mid-turn and *done* once its final
answer lands, so you can tell a busy agent from one waiting for you. When an
agent stops on a question, you see the question with its options, and your
answer goes straight back to the agent.

A row above the composer steps between your own messages (**Previous mine**,
**Next mine**, or Alt+Up and Alt+Down), passing over wakes, notices and
relays. When Delegatus cannot confirm that a message you sent arrived, a
compact card above the composer says so and offers **Retry** and
**Discard**.

## Start and talk to an agent

Start a Claude Code, Codex or GitHub Copilot agent from a task or from **+**
in the board's header. The form is the composer itself: pick the engine, model
and reasoning in its runtime pill, type or dictate, and send; the pane then
becomes the conversation.

- **What you can send.** Messages, images and files from the same composer. A
  message too long for the engine goes as a `message.txt` attachment.
- **Switch a running stage.** In the conversation of a running pipeline stage,
  the runtime pill switches the stage itself to another model, effort, speed or
  account.
- **While the agent works.** **Stop** stands beside **Send**, and interrupt,
  compact, re-check and **Copy terminal command** are under **More actions**.
- **Codex context.** In a Codex conversation, the composer's **Context**
  toggle sends the draft into the running turn as context: Auto follows the
  turn, and a press overrides it for that card.
- **Service tier.** A Codex agent can run on a service tier you set per launch,
  stage or role.
- **Tools.** Agents use the bundled [MCP server](mcp.md) to reach the board,
  tasks, pipelines and each other's conversations. The orchestrator does its
  work through the same server.

## Activity

The **Activity** page, at the top of the sidebar's ⋯ menu, shows your time and your agents'
time, per day and per project. On a team install it counts each member's
own time; the owner can also filter by member or add everyone up.

## Where to go next

- [Everyday workflows](workflows.md#read-the-board) shows how to use the board
  day to day, and [the orchestrator in depth](orchestrator.md) covers the panel
  you talk to.
- [Accounts, limits and roles](accounts-and-roles.md) covers the account chips
  in the composer and the sidebar's limits.
- [From your phone](phone.md) covers where the phone layout differs.
