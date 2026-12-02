# Memory profiles: a clickable prototype of the v1 screens

This draws the four screens of `docs/design/memory-profiles.md` §10 inside the
memory window: the profile pages, export and import, the merge review with its
rollback, and the cleaner with its approval step. Its look follows
`VISUAL.md` in this folder. It is static HTML, CSS and plain scripts. It
changes no product code, stores nothing and reaches no network (`index.html`
sets a content security policy that allows only its own files).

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

Clicks follow the product's flows. The profile row in the window's header
opens «My memory», whose rows lead to the other pages, and each page's back
row returns. Choices, ticks, «More choices», groups, «Leave out», the ⋯ menu
and the confirmations answer. Progress states move on after 1.8 s. A status
dot opens its short popover; Escape or a second press closes it. A
confirmation makes the window behind it inert. Buttons that would leave these
screens do nothing: the file chooser, «Open Settings», «Check for updates»,
«Add a git repository», a rule's ×, the topics and the summary's «Refresh».

## Screens and states

`profile` is §10.1, `transfer` §10.2, `merge` §10.3 and `publish` §10.4. A
state marked with a section number is described in that section of the
design.

| Screen | State | What tells it apart (en) |
| --- | --- | --- |
| profile | `entry` | the rules view with the profile row «My memory · Private» in the header |
| profile | `entry-conflicts` (§5.5) | the same view while conflicts wait: the row's amber dot and «Conflicts: 2» |
| profile | `entry-popover` | the status dot's popover beside the profile row's label (phone) or under the row (desktop) |
| profile | `entry-rule`, `entry-none` | an open rule on the machine level with «Stop syncing this rule» (§5.8); the row with no profile |
| profile | `none` | No profile yet · Join · Import from a file · Create from this machine |
| profile | `choose-storage`, `choose-storage-remote` | Where to keep the profile? · This machine (preselected) · Git repository with its address |
| profile | `checking` | Checking the repository, with its two steps |
| profile | `other-host` | This server does not say who reads the repository · Only I control access |
| profile | `creating` | Writing the first commit… with the rule count |
| profile | `local` | My memory · Stored on this machine, with «Record changes» |
| profile | `synced`, `published` | My memory · Synced today at 14:20, with Sync; the public copy row reads Published |
| profile | `syncing` | Syncing… with Sync disabled |
| profile | `incoming` | New changes from another machine: 5 · Review |
| profile | `conflicts` | Conflicts: 2. Other changes from this sync are applied · Resolve |
| profile | `public-stopped` | The repository is public — sync is stopped · Check again |
| profile | `unreachable` | Could not connect to the repository, with the git error class · Try again |
| profile | `not-delivered`, `not-delivered-switch` | Rules are not reaching agents: engine memory is on, or role memory is stopped |
| profile | `not-owner` | The installation owner manages the profile (read-only) |
| profile | `storage`, `storage-local` | Storage: the address and its confirmed visibility; This machine with «Add a git repository» |
| profile | `machines` | the two machines with their last sync |
| profile | `history`, `commit`, `commit-sync` | each sync as a commit; one commit with its counts and «Restore the profile to this point» |
| profile | `not-synced` | the rules that stay on this machine, each with «Sync again» |
| profile | `held` | a rule held back for reading, with «Add to the profile» |
| profile | `public-copy`, `public-copy-published` | Clean for sharing; the published copy's address with Update and «Stop publishing» |
| profile | `restore-confirm` (§5.6) | Restore the profile to a commit: the review comes first |
| profile | `only-here-confirm` (§5.8) | Stop syncing this rule? with «Also remove it from the profile» ticked |
| profile | `stop-confirm` (§7.2) | Stop publishing? Copies others already took may persist |
| transfer | `chooser` | Export and import: Save profile to a file · Import a profile |
| transfer | `save` | Save profile to a file, with the link to the cleaner |
| transfer | `source`, `source-url` | File · Repository address |
| transfer | `reading` | Reading the profile… |
| transfer | `invalid`, `invalid-file` | This is not a Delegatus profile; This file cannot be read, with its path |
| transfer | `newer-format` | A newer version of Delegatus is needed |
| transfer | `dry-run`, `dry-run-levels` | six counts without zeros; the «By level» page, one row per level |
| transfer | `folder-mapping` | Waiting for a folder: 4, with a folder picker per project |
| transfer | `exported` | File saved, with its size |
| merge | `computing` | Comparing rules… |
| merge | `identical` | The rules are already the same |
| merge | `review` | three conflicts as radio rows, then the collapsed groups; Apply merge waits for every conflict |
| merge | `review-more` | a conflict's «More choices» opened |
| merge | `review-added` | «New from field-laptop» opened, one rule unticked: «Not taken to studio», «Taken: 5» |
| merge | `review-menu` | the ⋯ menu with «Replace this machine's rules instead» (§5.7) |
| merge | `review-ready` | every conflict chosen, Apply merge enabled |
| merge | `replace` (§5.7) | Replace this machine's rules with the profile |
| merge | `applying`, `applying-replace`, `applying-incoming` | Applying the merge…; Replacing this machine's rules…; Applying the undo… |
| merge | `applied-join`, `applied`, `applied-replace` | the result with Done and «Undo the join» or «Undo this sync» |
| merge | `unjoin-confirm`, `undo-confirm` (§5.6) | what each Undo does before it runs |
| merge | `undone`, `join-undone` | Merge undone; Join undone: this machine's rules are restored |
| merge | `incoming`, `incoming-ready` | field-laptop undid changes: Keep or Remove for each rule written here, nothing preselected |
| merge | `undo-partial` | Undone, except 2 rules changed later |
| merge | `stale` | Rules changed after the review · Compare again |
| merge | `sync-record` | Resolved automatically: 2, each with «Use studio's wording again» |
| publish | `setup` | Step 1 of 3: level ticks, where the copy goes and the licence |
| publish | `cleaning` | Step 2 of 3: checks, agent and gate as three rows |
| publish | `diff`, `diff-left-out`, `diff-file` | Step 3 of 3: each change with its private text and «Leave out»; one left out; a file as the target |
| publish | `nothing` | No rules are left after cleaning |
| publish | `gate-refused` | Refused by a check: 2, with reasons |
| publish | `target-private`, `target-not-public` | the address refused under its field |
| publish | `stale` | The profile changed after cleaning · Clean again |
| publish | `published` | Published today at 15:02, with the address |
| publish | `push-failed` | Could not publish, with the git error class |
| publish | `update` | the changes since the copy published 30 Nov |

## Visual language

`VISUAL.md` is the direction; this is what the files do with it.

- Each screen is a page over the window's body: a back row, one title, one
  explanation, then rows. The primary action is pinned at the foot with its
  note beside it (under it on a phone).
- On a desktop the content stays in one column of 640 px (864 px for the
  merge review and the cleaner's diff), and the primary ends on the column's
  right edge.
- Rows follow the Settings rows: a label, a muted value, a chevron when the
  row opens a page. A status is a coloured dot in a slot before its words; the
  dot opens a short popover placed as `StatusDot.tsx` places it: beside the
  label, over the row's muted line, under or above the row, and only then over
  it. Rules that are not review items read as rows 12 px apart.
- Sections are separated by space and hairlines. Nothing in a page sits in a
  bordered or tinted box; only fields, selects, checkboxes, radios, the
  switch, buttons and the dialog draw a border.
- The accent colour marks only selected radios, ticks and the switch. The
  filled brand button is the primary action, at most one per screen. Radio
  rings, checkbox edges and the off switch track use `--color-muted`, which
  keeps 3:1 against the page in both themes. Dialogs, sheets and menus sit on
  `--surface-raised`.
- Text uses the product's sizes: 15 px for the title, 13, 12, 11 and 10 px
  for the rest. Section heads are 13 px semibold, like the groups under them.
- `tokens.css` is `src/styles/tokens.css` with `@theme static {` written as
  `:root {`. `art.js` holds the role costumes for the rules view. `window.css`
  adds no colour, font or radius.

## Where the design left room

These are the prototype's choices, for the review to accept or change:

1. A profile screen replaces the rules view in the window's body. On a phone
   the back row is pinned above it; on a desktop it opens the column.
2. The profile row is a plain button in the header beside × on a desktop and
   a row under the header on a phone. A profile page hides it.
3. A screen's one primary action is pinned under the page, inside the column.
   The summary's «Refresh» stays outlined.
4. §7.1 says a profile kept on this machine has no sync, so the local page's
   primary action reads «Record changes».
5. A state that asks for attention replaces Sync with its own action (Review,
   Resolve, Check again, Try again, Open Settings).
6. A new rule from the other machine is a tick: unticked, it reads «Not taken
   to studio» and stays out of «Taken».
7. Counts read as «label: number» in titles and as a muted number after a
   section's name, which stays grammatical in Ukrainian for every number.
8. Replacing this machine's rules is in the merge review's ⋯ menu.
9. With a file as the cleaner's target, the primary action reads «Save 6 rules
   to a file».
10. A dismiss button names what stays: «Keep syncing», «Keep publishing»,
    «Keep the join», «Don't restore».
11. The publication button names the repository; the whole address stands
    beside it. An address wraps only after a «/».
12. A folder waiting for a mapping is named by its project's display name.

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

It writes `memory-profiles-prototype-v2/<screen>-<state>-<width>-<lang>-<theme>.png`
for 390 (touch), 820 and 1440 px, in `uk` and `en`, light and dark, plus a
`-full` frame where the content scrolls, and `manifest.json` with each frame's
readings. `MEMORY_PROTOTYPE_ONLY=merge,publish:diff` narrows a rerun.

For every frame the block checks that: the state's defining words are whole on
the first screen; no text runs past the window or a clipping edge; text runs
and the popover do not overlap, and the popover leaves its own row's dot,
label and chevron in view; every part of an address stays on one line; every
control is at least 44 px on the phone and 24 px elsewhere; text meets 4.5:1
and control boundaries 3:1; nothing scrolls sideways; at most one primary action is reachable; and
nothing is requested outside the files. It also reads the clutter limits of
`VISUAL.md` §5: at most one bordered secondary button on the first screen, no
box or soft fill around content, no accent-coloured text, only the product's
text sizes with one 15 px heading, an explanation of at most two lines at
390, no action label more than three times on the first screen, no count of
0 outside «Details», the full length of the panel, the dry run and its «By
level» page, the merge review and the diff at 390 in English, and the desktop
column. It first
plants defects and requires each reading to report them, and at the end it
clicks through the screens at 390 (uk) and 1440 (en).
