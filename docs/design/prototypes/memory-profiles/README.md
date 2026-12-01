# Memory profiles: a clickable prototype of the v1 screens

This draws the four screens of `docs/design/memory-profiles.md` §10 inside the
memory window: the profile panel, export and import, the merge review with its
rollback, and the cleaner with its approval step. It is static HTML, CSS and
plain scripts. It changes no product code, stores nothing and reaches no
network (`index.html` sets a content security policy that allows only its own
files).

Every rule, machine, project, folder, address and time in it is invented.

## Open it

Open `index.html` in a browser. The bar above the window picks a screen, a
state, the language (Ukrainian or English) and the theme (as the system,
light, dark). The same choices are query parameters:

```
index.html?screen=merge&state=review&lang=en&theme=dark
```

`frame=1` hides the bar and stops the progress states from moving on by
themselves; the capture uses it.

Clicks follow the product's flows: the header's profile row opens the panel,
the panel leads to export and import, the reviews and the cleaner, and the
choices, ticks, confirmations and the actions between these screens answer.
Progress states move on after 1.8 s. A status dot opens its short popover;
Escape or a second press closes it. A confirmation makes the window behind it
inert. Buttons that would leave these screens do nothing: the file chooser,
«Open Settings», «Check for updates», «Share again», a rule's ×, the topics, the
public copy's link and the summary's «Refresh».

## Screens and states

`profile` is §10.1, `transfer` §10.2, `merge` §10.3 and `publish` §10.4. A
state marked with a section number is described in that section of the design
and is absent from its screen's table.

| Screen | State | What tells it apart (en) |
| --- | --- | --- |
| profile | `entry` | the header row «Profile: My memory · Private» over a level's rules, with «Only on this machine» on the open rule (§5.8) |
| profile | `entry-conflicts` (§5.5) | the same window while conflicts wait: the row's dot and «Conflicts: 2» |
| profile | `entry-popover` | the status dot's popover over the profile row |
| profile | `none` | No profile yet · Create from this machine · Join · Import from a file |
| profile | `choose-storage`, `choose-storage-remote` | Where to keep the profile? · This machine only (preselected) · Git repository with its address |
| profile | `checking` | Checking that strangers cannot read the repository… |
| profile | `other-host` | This server does not say who reads the repository · Only I control access |
| profile | `creating` | Writing the first commit… with the rule count |
| profile | `local` | This machine only · 3 commits in history, with «Record changes» as its action |
| profile | `synced` | Synced today at 14:20 |
| profile | `published` | the public copy with its link, Update and Stop publishing |
| profile | `syncing` | Syncing… |
| profile | `incoming` | New changes from another machine: 5 · Review |
| profile | `conflicts` | Conflicts: 2 · Resolve |
| profile | `public-stopped` | The repository is public — sync is stopped |
| profile | `unreachable` | Could not connect to the repository, with the git error class |
| profile | `not-delivered`, `not-delivered-switch` | Rules are not reaching agents: engine memory is on, or the kill switch |
| profile | `not-owner` | The installation owner manages the profile (read-only) |
| profile | `restore-confirm` (§5.6) | Restore the profile to a commit: the review comes first and the change reaches other machines |
| profile | `only-here-confirm` (§5.8) | Keep this rule on this machine only, with «Also remove it from the profile» ticked |
| profile | `stop-confirm` (§7.2) | Stop publishing: published copies may persist |
| transfer | `source`, `source-url` | File · Repository address; saving to a file with its note and the link to the cleaner |
| transfer | `reading` | Reading the profile… |
| transfer | `invalid`, `invalid-file` | This is not a Delegatus profile, or the invalid file's path |
| transfer | `newer-format` | A newer version of Delegatus is needed |
| transfer | `dry-run` | the per-level counts and «Next: review» |
| transfer | `folder-mapping` | Waiting for a folder: 4, with a folder picker per project |
| transfer | `exported` | File saved, with its size |
| merge | `computing` | Comparing rules… |
| merge | `identical` | The rules are already the same |
| merge | `review` | conflicts (a level conflict as two radio cards), added rules, duplicates and folders; Apply merge waits for every conflict |
| merge | `review-ready` | every conflict chosen, one rule left on the other machine and out of both «Added» counts, Apply merge enabled |
| merge | `replace` (§5.7) | Replace this machine's rules with the profile |
| merge | `applying` | Applying… |
| merge | `applied-join`, `applied` | Merged with its counts, with «Undo the join» for a join and «Undo» for a later sync |
| merge | `applying-replace`, `applied-replace` (§5.7) | Applying, then «This machine now holds the profile's rules» with «Undo the join» |
| merge | `unjoin-confirm`, `undo-confirm` (§5.6) | what each Undo does before it runs |
| merge | `undone` | Merge undone |
| merge | `join-undone` | Join undone: this machine's rules are restored |
| merge | `incoming`, `incoming-ready` | field-laptop undid changes: review them; this machine's own rules first, nothing preselected |
| merge | `applying-incoming` | Applying, after an incoming Undo |
| merge | `undo-partial` | Undone, except 2 rules changed later, with their list |
| merge | `stale` | Rules changed after the review · Compare again |
| merge | `sync-record` | Resolved automatically: 2, each with Return |
| publish | `setup` | level checkboxes with their defaults, the target and the licence |
| publish | `cleaning` | Cleaning: checks ✓ · agent… · gate |
| publish | `diff` | counts per disposition, private and public text, level, reason, held back; the whole address over «Publish 6 rules to delegatus-memory-garden» |
| publish | `nothing` | No rules are left after cleaning |
| publish | `gate-refused` | Refused by a check: 2, with reasons |
| publish | `target-private`, `target-not-public` | This is the private profile's address; The repository is not public |
| publish | `stale` | The profile changed after cleaning · Clean again |
| publish | `published` | Published today at 15:02, with the link |
| publish | `push-failed` | Could not publish, with the git error class |
| publish | `update` | the changes since the last published copy |

## Visual language

- `tokens.css` is `src/styles/tokens.css` with one change, `@theme static {`
  written as `:root {`.
- `art.js` holds the product's role costumes from
  `src/components/brand/roleCostumes.ts`, light and dark.
- `window.css` follows the measures of the memory window
  (`LearnedRules.tsx`, `MemoryProfile.tsx`), the Settings rows and switch
  (`settingsRows.tsx`, `ProjectSettingRow.tsx`) and the status popover
  (`StatusDot.tsx`). It adds no colour, font or radius.

The two generated files record the commit they were read at. Regenerate them
from those sources when the product's change.

## Where the design left room

These are the prototype's choices, for the review to accept or change:

1. All four screens open in the window's right pane, so the levels stay on the
   left. On a phone each is a screen with a back line.
2. The profile row sits in the header beside × on wide windows and on its own
   line under the header on a phone. A phone hides it while a profile screen
   is open, because that screen already names the profile.
3. A screen's one primary action is the filled brand button, pinned under the
   pane. The summary's «Refresh» is outlined, as the product draws it when the
   summary is fresh.
4. §7.1 says a profile kept on this machine has no sync, so the local panel's
   primary action reads «Record changes» and its note says the changes go to
   the history on this machine.
5. A state that asks for attention replaces the primary action with its own
   (Review, Resolve, Check again, Try again). «Sync» stays beside Review and
   Resolve.
6. A conflict over a rule this machine holds also offers «Only on this
   machine» (§5.8), and ticking it counts as that conflict's choice.
7. Counts read as «label: number», which stays grammatical in Ukrainian for
   every number.
8. The merge review offers «Merge» and «Replace» as one switch (§5.7), with
   «Merge» selected.
9. With a file as the cleaner's target, the primary action reads «Save 6 rules
   to a file».
10. In Ukrainian a later sync's Undo names what it undoes, «Скасувати
    синхронізацію», so «Скасувати» alone always dismisses.
11. The publication button names the repository; the whole address stands above
    it. An address wraps only after a «/», so its field is a one-value text box
    that can break there.
12. A folder waiting for a mapping is named by its project's display name. The
    folder key stays inside the profile.

The public catalog (§9) is a later phase and has no screen here. Nothing here
talks to git, so sizes, errors and times are fixed sample values.

## Frames

The capture is the `memory profiles prototype` block of
`src/components/kanban/kanbanBoard.browser.test.tsx`. From a scratch export,
with isolated state:

```
LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<absolute chromium path> \
LLV_EVIDENCE_DIR=<evidence directory> \
bash scripts/gate-slot.sh bun scripts/check-source.ts -- \
bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "memory profiles prototype"
```

It writes `memory-profiles-prototype/<screen>-<state>-<width>-<lang>-<theme>.png`
for 390 (touch), 820 and 1440 px, in `uk` and `en`, light and dark, plus a
`-full` frame where the content scrolls, and `manifest.json` with each frame's
readings. `MEMORY_PROTOTYPE_ONLY=merge,publish:diff` narrows a rerun.

For every frame the block checks that: the state's defining words are whole on
the first screen; no text runs past the window or a clipping edge; text runs
and the popover do not overlap; every part of an address stays on one line;
every control is at least 44 px on the phone and 24 px elsewhere; text meets
4.5:1; nothing scrolls sideways; at most one primary action is reachable; and
nothing is requested outside the files. It first plants defects in one state
and requires each reading to report them, and at the end it clicks through the
screens at 390 (uk) and 1440 (en).
