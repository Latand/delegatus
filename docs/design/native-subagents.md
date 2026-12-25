# Subagents an engine starts itself, behind the engine icon

An agent can start helpers with its engine's own tool: Codex `spawn_agent`
threads and Claude Task/Agent subagents. They work inside the parent's turn.
This note says where the board shows them, and where their parent comes from.

## What the board shows

- **The engine icon opens the list.** On a task card it is the mark beside the
  token count (`TaskSpendMarks`); in the orchestrator's header and in the
  conversation window it is the engine's badge (`NativeSubagentsTrigger`). An
  agent that started none keeps the icon exactly as it was.
- **On the card the same press used to open the token numbers.** They follow the
  list in the same popover, and hovering still shows them alone, with one line
  that says the subagents are there. The closed card draws the marks it drew
  before: an engine whose tokens are not counted there has no mark, and its
  agent's subagents are behind the icon in that agent's conversation window.
- **A row** gives the name, the state and the model when the transcript names
  one, under the readable name the token numbers use. Working rows come first,
  then silent, then finished with the newest first, then unavailable. A press
  opens the transcript in the board's agent window; closing it returns focus to
  the icon.
- **A long list** is read in pages. Each starts and ends on a whole row or
  line, whether the line under it ("5 more below"), a key, the wheel or a finger
  turned it, and an engine's tokens stay with their models. The line under the
  list says how many rows are below and stays right under the text; the popover
  keeps its size until it closes. In a low window the popover takes the roomier
  side of the icon and never covers it.
- **States** use the words of `subagentTray.state.*`. A subagent has no process
  of its own, so one that is writing reads "working" whether or not a host is
  known. A finished one reads "done", the word its own window's header uses.
- **The icon at rest** carries the board's green working dot while a subagent of
  that engine works. Nothing else on the closed card changes.
- **No card, no count.** `buildTaskBands` keeps a native subagent off every
  card, `buildKanbanModel` leaves it out of a card's conversations, and
  `isWorkingAgent` out of every "N working". An agent that a subagent launched
  through Delegatus keeps the card of the nearest agent above it. The seat's
  worker number reads `viewer-spawn` edges only, so it never counted them.

`nativeSubagentFamilies` (`src/components/scheme/subagentBadgeModel.ts`) is the
projection. The phone's list in the conversation menu reads the same rows
through `subagentsOf` and stays as it is: its words, and the finished in the
order they were started.

`NativeSubagentList` knows nothing about where it is drawn. A redesign that
replaces the token popover with another surface puts the list in that surface.

## Where the parent comes from

Both engines write the parent into the subagent's own transcript: Claude by its
place, `<slug>/<session>/subagents/…`, and Codex by the parent thread id in the
first record. Four things used to lose it:

| Cause | Fix |
|---|---|
| `linkEntries` looked for a Claude parent in the default home only, so a subagent of any other account had none. | It looks in the root the transcript was found in, then for the same session id in any scanned root (`links.ts`). |
| `/api/files` read the parent from registry edges alone. An install whose inventory does not run, or a subagent seen before its admission, had no edge. | `overlayNativeSubagentLineage` reads the transcript's own parent when there is no edge. It never replaces an edge or a launch receipt. |
| The scan window is ordered by recency, so finished subagents left it while the parent stayed. | `nativeFamilies` (`discover.ts`) keeps a parent and its subagents together: the newest 40 per parent, 400 per scan. |
| A Codex subagent whose parent was outside the window got a task of its own. | `planAdmissions` gives a native subagent its parent's task or none. |

The parent is resolved to its **conversation** through the registry's
generations. A resume that starts a new thread, a fork and an account switch
all keep it. Every step is a session id or a root-relative name, so a macOS home
resolves the same way. A subagent whose tool call moved it to another folder
stays in its parent's project.

## Limits

- A parent with more than 40 finished subagents lists the newest 40.
- Background shell tasks are still matched in the default Claude home only.
