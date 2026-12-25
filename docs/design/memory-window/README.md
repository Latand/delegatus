# The learned rules window

One window for what agents learned in a project. It opens on the rules in use;
the feed of changes, a rule, the topics and the memory profile are pages over
that list, each with one way back. A page keeps its place and what was open in
it while another stands over it. The reads behind it are in
[role-memory-panel-reads.md](../role-memory-panel-reads.md).

| Part | File under `src/components/roleMemory/` |
| --- | --- |
| Frame, pages, what stands above every page | `RulesWindow.tsx` |
| The first screen, search, a topic's rules | `RuleList.tsx` |
| An opened rule and a rule's page | `RuleDetails.tsx` |
| The feed, a curator run | `RuleFeed.tsx` |
| Topics and the short description | `RulesAbout.tsx` |
| Words and changed words | `ruleWords.ts` |

## Four decisions

1. **The window opens on the rules in use**, one list by role.
2. **The feed by day is its own page**, behind "Changes, removed rules and the
   curator". It says who added, reworded or removed which rule and why, with the
   changed words marked, and holds one entry for a curator run with one undo. A
   rewording inside a run is shown whole, with the curator's reason under it. A
   run that only settled marks or changed the order is an entry too, because it
   can be undone. The heading counts the week the way the
   entries do: a rule joined into another counts among those that left.
3. **The short AI description is one step away**, beside the topics, and says
   that it is for people. It is read only when that page opens.
4. **A rule is worth a check when it may hold private data or an agent reported
   that it misled. The curator settles it.** The rule goes first into the next
   run, which keeps, rewords or removes it and writes one line why. The window
   says what is doubtful and when the curator looks at it. After the decision
   that line stands in the opened rule; what the decision was and when is said
   beside the rule and in its life. While a rule stands open its doubts are said
   there alone, and in every order of the list its row names the curator. A
   mark set after the last decision is a new one. Nothing in the window asks a
   person to check a rule.

## The first screen

- Search, one choice of whom the rules are for, the order (by role, oldest
  first, newest first), the week in numbers, and apart from them the rules worth
  a check. New, reworded and worth a check narrow the list. Removed leads to the
  feed. For one role the row counts that role's own rules and leaves out what it
  has none of; Removed, which tells of the whole project, stands beside the whole
  list only.
- Two rules per level for this project and one for every project, until the
  level's name is pressed. What is new, reworded or doubtful stands first. A
  whole level comes in parts: what stands out, then the rest by the month each
  rule was added. A level says how full it is from 80 % of its limit.
- A rule opens where it stands: why, where it came from, when it was applied and
  how often it misled, the curator's line, Remove, Stop syncing when a memory
  profile exists, and its earlier wordings.
- A search looks through the rules in use and the removed ones, by text, reason
  or id. A rule removed from its results leaves its undo there.
- On a phone the header and the search stay while the list scrolls. A long
  project name gives way to the count in the header. The roles to choose from
  take the height that is left, and fade at the end while more of them follow.

**It is readable from the overview answer alone**: the total, the roles, the
levels with their counts and the week. A level's rules are read when it comes
into view, its other pages when it is opened, everything else when its page is.

## Where everything went

| In the window before | Now |
| --- | --- |
| Levels and their counts | The list itself; counts also in "For whom" |
| Topics, the short description | "Topics and summary for people" |
| Removed rules, restore | "All removed rules" in the feed, by the month they left, also those from before the feed kept what happened; search; the rule's page |
| Earlier wordings, return to one | In the opened rule and on its page |
| Delete with undo | In the opened rule; the undo stands in the rule's place |
| Curator runs, undo one, a failed run | Entries in the feed |
| Next and last run | Beside the feed; on a phone above it under "Removed and the curator" |
| Opening on one rule from a link | The rule's page opens, in use or removed |
| Paused by Settings | "These rules are paused" under the header, with the way to Settings |
| Switched off for the installation | "Rules are switched off on this installation", without a button |
| Exported profile, import, sync exclusions | "Move the memory" opens the same pages |
| Public rules of a role | One more level under the role, read only |

## Choices to keep

- **"New" follows the day a rule was created, "reworded" its last wording.** A
  rule that was only moved keeps the date of its words everywhere.
- **The window never says that an agent gets all these rules.** An agent receives
  a selection that fits its task; "in use" means that a rule can be chosen.
- **A rule nobody applied lately is not marked.** The warning colour is left for
  a real doubt.
- **A zero is no news.** A count of nothing goes away with its label. A project
  that never had a rule shows one sentence and no search, choice or order.
- **A role after "for" takes its case.** The product's own roles have a declined
  name in the dictionary (`rulesWindow.role.*`); a role a person made is named as
  it calls itself.
- **The bare-element styles of this window are in the base layer.** The memory
  profile's pages stand in the same window and are drawn with utilities, which
  an unlayered reset would beat.
- **An old description is not a fault.** One quiet line says which model wrote
  it, when, how many rules came since and that agents do not receive it.
- **A removal counts at once in every number**, and its undo takes it back in all
  of them. Removing asks nothing; the row says "Rule removed" until the next
  press.
- **Rule texts, reasons and the curator's lines stay in English**, as stored. The
  words around them follow the interface.
- **A moved rule names both levels**, the one it left and the one it is at now. A
  level of another project is only "another project".
- **A text that an import brought stands after the rule's own wordings.** It was
  in force on another install, so it changes no date, author or decision here.
- **A run of another project** is shown where it touched rules shared with this
  one, without an undo.

## Rendering

The frames are not committed. The kanban browser driver writes them into
`memory-window/` under `LLV_EVIDENCE_DIR`:

```
LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<chrome> LLV_EVIDENCE_DIR=<directory> \
  bash scripts/gate-slot.sh bun test --timeout=60000 \
  src/components/kanban/kanbanBoard.browser.test.tsx -t "learned rules window"
```

Give it a private `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR`.
`MEMORY_WINDOW_FRAMES="feed,marked@375"` draws only those states. Each frame is
read for cut and overlapping words, contrast, the size of what is pressed, what
the state exists to show, one scroller per pane and the window's own edges.
