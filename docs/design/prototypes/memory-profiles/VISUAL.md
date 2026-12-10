# Memory profiles prototype, round 2: visual direction

## Originating requirement

Operator, 2026-12-01 around 21:20 UTC, answering the review of the published
memory-profile prototype (board task 32fcd0d8). The answer is private, so this
is a paraphrase in English. The content answers stand: the v1 screens cover
v1, the merge-conflict review is clear, and slices S1 to S6 go ahead. The
visual design of every variant is rejected because everything is thrown
together on the screen and cluttered. The operator wants a different design
that is visually better and more worked out. The pinned specification of this
lane adds the visual bar and two look-alike labels to fix: "only on that
machine" against "only on this machine", and "would remove · 2" (merge
conflict frame 011).

An earlier answer points the same way. After choosing the rules window on
2026-10-07, the operator asked over its built frames for little text on it
(the header comment of `src/components/roleMemory/LearnedRules.tsx`). The
Settings redo was built on that principle and is the native precedent here
(`docs/design/settings-redo/build-brief.md` §3–§4,
`src/components/settings/settingsRows.tsx`).

This document gives one direction for the new round. The next stage builds a
new prototype from it, with nothing carried over from the old round's layout.
Content, states and flows stay as `docs/design/memory-profiles.md` §10
defines them; §4 below lists the only wording changes.

## 1. What made the rejected round cluttered

The rejected round was rendered with the existing driver (the
`memory profiles prototype` block of
`src/components/kanban/kanbanBoard.browser.test.tsx`, `LLV_KANBAN_BROWSER_TEST=1`,
an absolute `CHROME_BIN`, isolated state through `scripts/check-source.ts`,
`MEMORY_PROTOTYPE_ONLY` set to eight states) at 390, 820 and 1440 px. That
produced 145 frames in the stage's evidence directory, outside the repository,
under `rejected-round/memory-profiles-prototype/`. The run exited 0, and its
manifest records 0 failures. Every legibility reading passed, and the operator
still rejected the screens. Those readings cannot detect clutter, which is why
§5 adds clutter checks.

Seen and counted on the frames:

1. **Every fact and action is on the first level.** The synced profile panel at
   390 is 1504 px tall (1.8 phone screens) and stacks a status box with eight
   sections. It shows 7 outlined buttons at once: 4 × «Restore to here», 2 ×
   «Share again» and «Clean for sharing». A rare action such as restoring
   history sits beside every commit.
2. **Walls of identical controls.** The merge review at 390 is 2177 px (2.6
   screens). It holds 17 bordered controls: a Merge/Replace switch, three
   choice buttons and a link under the first conflict, two bordered radio
   cards, Keep/Delete, two selects, and 6 identical «Only on that machine»
   buttons, one per added rule.
3. **Boxes inside boxes.** Rule texts sit in tinted boxes inside sections.
   The publish diff at 390 is 2413 px (2.9 screens) with 16 tinted boxes, two
   per row, and 6 of them say only «The same text» or «Not in the copy».
   Every row also carries a «Remove from the copy» link.
4. **Run-on count lines.** The merge header packs four counts into one line
   that wraps at 390. The diff header does the same with four dispositions.
   The import dry run shows 42 labelled numbers, and 21 of them are 0.
5. **The same fact twice in different words.** Frame 011 says «Your rules it
   would remove: 2» and then «Your rules this change would remove · 2». The
   header pill «Profile: My memory · Private» is repeated by the pane title
   «Profile “My memory”». The conditional "would remove" (uk «прибрала б»)
   does not say whether anything has happened yet, or who removes.
6. **Two accent colours compete.** The brand fill marks the primary action,
   and indigo marks text links, the profile pill, «Back», «Resolved
   automatically», «Only on this machine», «Remove from the copy» and the
   stepper. The eye cannot tell which indigo item matters.
7. **A second task stays on screen.** At 1440 every profile screen opens in
   the right pane, and the levels column (summary, five levels, two topics)
   stays beside it. The primary action is a 36 px button in the pane's
   bottom-right corner: «Clean» on the setup screen sits about 650 px from the
   left edge where the choices it confirms start.
8. **Look-alike labels with opposite meanings.** «Only on this machine» under
   a conflict and «Only on that machine» under an added rule share one screen.
   In Ukrainian the storage choice «Лише на цій машині» is the same string as
   the rule mark «Лише на цій машині», with a different meaning.

## 2. The direction

**Each profile screen is one calm page.** It takes the whole body of the
memory window. The page holds one title, one short explanation and then
rows. The page's one action is the brand-filled button pinned at the page
foot. Everything else is a row that opens a secondary page, a collapsed row
that expands in place, or an item in the page's ⋯ menu. The grammar is the
Settings window's: chevron rows, a status dot with a short popover, one
collapsed «Details» row, and no bordered box inside the surface.

### 2.1 Page anatomy

| Part | Phone (`useIsMobile`: either axis under 640 × 600) | Desktop |
| --- | --- | --- |
| Window header | Window title and × only, 48 px. The subtitle and the curator strip hide while a page is open | Same, 48 px |
| Back row | Pinned, 44 px, «‹ {where it returns}», `--text-ui` 600, secondary | In flow, 32 px, at the column's left edge |
| Title | `--text-title` 15/20, 600, primary. One per page | Same |
| Explanation | `--text-body` 13/19, 400, secondary. At most 2 lines at 390 in both languages. A status page puts its dot and state words here | Same |
| Content | Rows at Settings sheet density: `min-h-11`, `px-4` | Rows at dialog density: `min-h-10`, `px-5` |
| Foot | Pinned. A hairline above. An optional one-line note (12/16, muted) above a full-width primary, 44 px | Pinned. Note on the left, primary on the right, both inside the column |
| ⋯ menu (only where named) | A bottom sheet with 44 px rows | A menu anchored to the button, product menu rows |

The column is 640 px wide, about the Settings window's 612 px content width,
and centred in the window body with at least 24 px on each side. The merge
review and the cleaner diff compare two texts, so their column is 864 px. Below 720 px of column width the two
texts stack. At 820 px the review column is 724 px, so the texts stand side
by side. Every text on a page starts on one left edge: the column edge plus
the row padding (16 phone, 20 desktop). Radio and checkbox bodies indent
24 px from that edge.

### 2.2 Type and spacing (tokens only)

| Role | Token | Size/line | Weight | Colour |
| --- | --- | --- | --- | --- |
| Page title | `--text-title` | 15/20 | 600 | `--color-primary` |
| Explanation, status line | `--text-body` | 13/19 | 400 | `--color-secondary` |
| Section head | `--text-body`, count in `--text-label` tabular | 13/18 | 600 | primary; count muted. A section head is never quieter than the collapsed groups under it |
| Row label | `--text-body` | 13/18 | 600 | primary |
| Row value, hint, foot note | `--text-ui` | 12/16 | 400 (value 500) | `--color-muted` |
| Rule text under review | `--text-body` | 13/19 | 400 | primary |
| Meta line (level, machine, time) | `--text-label` | 11/16 | 400 | muted |
| Buttons | `--text-ui` desktop, `--text-body` phone | — | 600 | — |
| Address | `--font-mono` at `--text-ui` | 12/16 | 400 | secondary, wraps only after «/» (`Literal`) |

Only the sizes 15, 13, 12, 11 and 10 (counts) appear. Spacing uses the 4 px
grid: 4 from title to explanation, 24 from explanation to content, 24 between
sections, 4 from a section head to its first row, and 16 above and below a
hairline between review items. Rows carry no dividers. Hairlines appear only
between review items, above «Details» and above the foot.

### 2.3 Colour

- The page sits on `--surface-canvas`. A row's hover and press use
  `--surface-sunken`. Hairlines use `--border-default`. No soft fill
  (`accent-soft`, `warning-soft`, tinted cards) appears on a page.
- **One accent: the primary action**, `bg-brand text-on-brand` (Settings
  `PRIMARY`, slate on light and cream on dark). On desktop it gets `px-4` and
  a minimum width of 128 px.
- A secondary button is Settings `BUTTON` (card, border, primary text). At
  most one is visible per screen. A rare action is a `TEXT_ACTION`
  (secondary, underlined) or a ⋯ menu item.
- Indigo `--color-accent` marks control state only: the checked radio,
  checkbox and switch, and the focus ring.
- A control's boundary (the unselected radio ring, the unticked checkbox
  edge, the off switch track) is drawn in `--color-muted`, which keeps the
  3:1 non-text floor against the page in both themes; `--border-strong` is a
  divider tone and falls to about 1.5:1. A switch that cannot move yet keeps
  that edge at full strength, and the hint under it says why.
- Dialogs, bottom sheets and menus sit on `--surface-raised`, which stands off
  the scrim in the dark theme.
- Status is carried by the 7 px `StatusDot` (`ok` success, `warn` warning,
  `off` hollow), and the words beside it stay in text colours. Red
  `--color-danger` appears only on a refusal line under the control that was
  pressed (`RefusalLine`). Diff dispositions are words without colour.
- Light and dark come from the tokens alone.

### 2.4 Controls and disclosure

- A choice is a radio row or a checkbox row with its text as the label. A
  pair such as Keep and Remove is two radios on one line, each with a 44 px
  target on the phone. The checkbox is drawn like the radio, so both themes
  show the same edge.
- A row with a status dot holds the dot in a 7 px slot before its label, as
  Settings `LinkRow` does; a status line wraps under its words, never under
  its dot. A still row with a value keeps the chevron's slot, so values in a
  list end on one edge.
- A list of rules that are not review items (inside a group, «Not synced»,
  «Undone, except…») reads as calm rows: 12 px between rules, 20 px between
  level groups, no hairlines.
- A collapsed group is a row with its label, its count and ⌄. It expands in
  place and keeps its count.
- «Details» is one collapsed row at the end of a page (Settings
  `DetailsRow`). It holds ids, formats, error codes, full addresses and
  timestamps that no decision on the page needs.
- A confirmation is the product dialog (window inert, 440 px on desktop, a
  bottom sheet on the phone). It has a question title and one sentence. Its
  two buttons are a secondary that names what stays («Keep the sync») and the
  brand confirm. A dialog has no bare «Cancel».
- Profile pages show no role costume marks. The level is a muted meta line.

## 3. Screens

The four screens of §10 each become a page. Wording that is not listed in §4
keeps the strings of §10 and the old round. Sample names are invented:
profile «My memory», this machine `studio`, the other machine
`field-laptop`, project `garden`.

### 3.1 Profile entry and panel (§10.1)

**Entry (the rules view).** The window stays as it is today, with one change.
On desktop the profile row sits in the header before ×, as a borderless
32 px button: dot, «Profile: My memory · Private», chevron, `--text-ui` 600
secondary. On the phone it is a full-width 44 px row under the header with a
hairline below. With attention the visibility word gives way to the
attention: «Profile: My memory · Conflicts: 2», with a `warn` dot. The dot's
popover follows Settings §4 (at most 240 px, two short lines) and its
placement order in `StatusDot.tsx`: between the label's words and the
chevron, over the row's muted line, under the row, above it, and only then
over the row. On the phone it opens beside the label; on a desktop, where the
header row has no room beside its label, it opens under the row. The dot, the
label and the chevron stay visible.

**Panel.** The task is to keep this machine's rules in the profile. The
primary action is «Sync», or «Record changes» for a profile kept on this
machine. At first glance the page shows the profile name, the state, and one
row each for storage, machines, history and the public copy. Secondary pages
hold commit lists and their restore, the machine list, the not-synced and
held-back rules, the published copy's update and stop actions, and export and
import. «Details» holds the format version, this machine's name and the base
commit.

```
390 × 844                                1440: same rows in a 640 px column, centred
┌──────────────────────────────────────┐  ┌─ Memory profile · garden ─────────────────── × ┐
│ ✳ Memory profile · garden         ×  │  │          ‹ Rules                               │
│ ‹ Rules                              │  │                                                │
│                                      │  │          My memory                             │
│ My memory                            │  │          ● Synced today at 14:20               │
│ ● Synced today at 14:20              │  │                                                │
│                                      │  │          Storage      Private repository  ›    │
│ Storage        Private repository ›  │  │          Machines                      2  ›    │
│ Machines                        2 ›  │  │          History                       5  ›    │
│ History                         5 ›  │  │          Not synced                    2  ›    │
│ Not synced                      2 ›  │  │          ● Held back for you to read   1  ›    │
│ ● Held back for you to read     1 ›  │  │          Public copy       Not published  ›    │
│ Public copy         Not published ›  │  │          Export and import                ›    │
│ Export and import                 ›  │  │          ───────────────────────────────────   │
│ ──────────────────────────────────── │  │          Apply changes automatically  [●─]     │
│ Apply changes automatically    [●─]  │  │          Conflicts, undo and restore wait.     │
│ Conflicts, undo and restore wait.    │  │          Details                          ⌄    │
│ Details                           ⌄  │  ├────────────────────────────────────────────────┤
├──────────────────────────────────────┤  │          Sends yours, pulls the others'. [Sync]│
│ Sends yours, pulls the others'.      │  └────────────────────────────────────────────────┘
│ [              Sync                ] │
└──────────────────────────────────────┘
```

The «Not synced» and «Held back» rows appear only when their count is above
0. The page fits one phone screen. The foot note and the switch hint read, in
full: «Sends your changes and pulls the others’.» / «Надсилає ваші зміни й
забирає чужі.» and «Conflicts, undo and restore always wait for you.» /
«Конфлікти, скасування й відновлення завжди чекають на вас.»

| State | Title · status line (defining words) | Primary | Notes |
| --- | --- | --- | --- |
| entry, entry-conflicts, entry-popover | rules view; the profile row | — | as above |
| none | «No profile yet» · one-sentence explanation | Create from this machine | rows «Join ›», «Import from a file ›» |
| choose-storage | «Where to keep the profile?» | Create profile / Check and create | name field; radio rows «This machine» (selected), «Git repository» (its address field appears only when chosen). The back row cancels |
| checking | «Checking that strangers cannot read the repository…» | — | two rows with dots: «Reading without any credentials · refused, as it should be», «What the server says · checking…»; text action «Stop» |
| other-host | «This server does not say who reads the repository» · one sentence | Only I control access | address and check results in Details |
| creating | «Writing the first commit…» · «214 rules» | — | |
| local | My memory · «Stored on this machine» | Record changes | History row shows 3; no Machines row; the Storage row has no value, since the status line already says where the profile is kept |
| synced | My memory · «Synced today at 14:20» | Sync | |
| syncing | My memory · «Syncing…» (`off` dot) | Sync, disabled | |
| incoming | My memory · «New changes from another machine: 5» (`warn`) | Review | Sync hidden until reviewed |
| conflicts | My memory · «Conflicts: 2» (`warn`) | Resolve | explanation: other changes are applied |
| public-stopped | My memory · «The repository is public — sync is stopped» (`warn`) | Check again | «Make it private on the server. Nothing was sent.» The Storage row reads «Public repository», and the automatic apply switch is not shown while sync is stopped |
| unreachable | My memory · «Could not connect to the repository» (`warn`) | Try again | second line: the git error class; the exit code in Details |
| not-delivered | My memory · «Rules are not reaching agents: engine memory is on» (or the kill switch) | Open Settings | the kill switch's variable name is in Details |
| not-owner | My memory · «The installation owner manages the profile» (`off`) | — | rows open read-only pages; no foot |

Secondary pages, each with one task:

- **Storage.** Rows «Where», «Address» (mono) and «Visibility · Private ·
  confirmed today 14:20». A local profile shows the secondary button «Add a
  git repository».
- **Machines.** One row per machine: «studio · this machine», then
  «field-laptop» with the hint «synced today 09:05».
- **History.** One row per commit, «today 14:20 · studio», with the hint
  «added 3 · changed 1» (zero counts omitted). A row opens its commit page,
  whose title is the time and the machine. That page lists the counts and a
  «Resolved automatically: 2 ›» row when present. Its primary is «Restore the
  profile to this commit», which opens the §5.6 confirmation. Its one
  secondary is «Undo this sync» or «Undo the join».
- **Not synced.** The rules with a «Sync again» text action each.
- **Held back.** The rule, its privacy mark, primary «Add to the profile».
- **Public copy.** When not published: one sentence and primary «Clean for
  sharing». When published: the link (mono) and «Updated 30 Nov, 17:40»,
  primary «Update», and «Stop publishing» as a text action that opens the
  §7.2 confirmation.
- **Rules view, an open rule.** The rule expansion that already shows «Why»
  and the earlier texts gains one text action, «Stop syncing this rule». A
  rule with the mark shows «not synced» in its meta line.

Confirmations are restore-confirm (§5.6), only-here-confirm (now «Stop syncing
this rule?», §4) and stop-confirm (§7.2).

### 3.2 Export and import (§10.2)

The panel row opens a chooser page with no primary action. It holds two rows,
«Save profile to a file ›» (hint: with the «why» lines and every level, for
your own machines) and «Import a profile ›» (hint: from a file or a repository
address), then the text action «For another person: Clean for sharing».

| State | Title · explanation | Primary | First glance |
| --- | --- | --- | --- |
| source, source-url | «Import a profile» | Read profile | radio rows «File» (selected; a secondary «Choose a file» and the chosen name under it) and «Repository address» (its field when chosen) |
| reading | «Reading the profile…» · file name | — | |
| invalid | «This is not a Delegatus profile» · «Nothing was applied.» | Choose another source | the reason in Details |
| invalid-file | «This file cannot be read:» and the path (mono) · the reason | Choose another source | |
| newer-format | «A newer version of Delegatus is needed» · «The profile uses format 3; this version reads format 2.» | Check for updates | |
| dry-run | «Dry run: nothing is written yet» · «field-laptop-profile.bundle · 186 KB» | Next: review | six rows, label on the left and number on the right: New 6, Same 30, Duplicates merged 4, Conflicts 3, Waiting for a folder 4, Held back 1. Rows with 0 are omitted. A «By level ›» row opens the dry-run-levels page |
| dry-run-levels | «By level» · «What the import brings to each level. Nothing is written yet.» | Next: review | one row per level: the level's name as the row label, its counts other than 0 as one muted line («New: 2 · Same: 9 · Duplicates merged: 1 · Conflicts: 1 · Held back: 1»). It fits one phone screen |
| folder-mapping | «Waiting for a folder: 4» · one sentence | Next: review | one row per project («sketches · 3 rules») with its folder select (Settings `ChoiceRow`); «Skip for now» is the select's first option |
| exported | «File saved» · «garden-profile.bundle · 212 KB» | Done | |

The save page has the title «Save profile to a file», the §10.2 note as its
explanation, the file name row, primary «Save file», and the text action «For
another person: Clean for sharing».

### 3.3 Machine merge review with rollback (§10.3)

**Task:** choose an answer for each conflict, then «Apply merge». **First
glance:** the title, one explanation that names this machine, and the first
conflict with its options whole. On desktop all three conflicts are visible.
**Behind disclosure:** the added rules, merged duplicates and folder mapping
(collapsed groups), the option to stop syncing a rule («More choices» under a
conflict), «Replace» (the ⋯ menu) and the per-section ids (Details).

```
390 × 844                                   1440: 864 px column
┌─────────────────────────────────────────┐  ┌──────────────────────────────────────────────────────────┐
│ ✳ Memory profile · garden            ×  │  │  ‹ My memory                                             │
│ ‹ My memory                             │  │  Merge with field-laptop                               ⋯ │
│ Merge with field-laptop              ⋯  │  │  You are on studio. Choose an answer for each conflict;  │
│ You are on studio. Choose an answer     │  │  everything else applies as listed.                      │
│ for each conflict; everything else      │  │                                                          │
│ applies as listed.                      │  │  Conflicts  3                                            │
│ Conflicts  3                            │  │  Builder · Every project · different text                │
│ Builder · Every project · different text│  │  ○ Keep as on studio          ○ Take as on field-laptop  │
│ ○ Keep as on studio                     │  │    Run each touched test        Run the test files a     │
│   Run each touched test file by path,   │  │    file by path, with its …     change touches by path…  │
│   with its own state directory, …       │  │  ○ Keep both                             More choices ⌄  │
│ ○ Take as on field-laptop               │  │  ──────────────────────────────────────────────────────  │
│   Run the test files a change touches   │  │  Different level                                         │
│   by path, each with isolated state.    │  │  Give a browser started from a task a short temporary…   │
│ ○ Keep both                             │  │  ○ Builder · Every project    ○ Machine                  │
│ More choices                         ⌄  │  │    Every builder in every       Every agent on every     │
│ ─────────────────────────────────────── │  │    project reads it.            machine of this profile  │
│ Different level                         │  │    As on studio.                reads it. As on field-…  │
│ Give a browser started from a task a    │  │  ──────────────────────────────────────────────────────  │
├─────────────────────────────────────────┤  │  Removed on studio, changed on field-laptop              │
│ Left to choose: 3                       │  │  ○ Keep on both machines      ○ Delete on both machines  │
│ [             Apply merge             ] │  │  ──────────────────────────────────────────────────────  │
└─────────────────────────────────────────┘  │  New from field-laptop  6               Taken: 6      ⌄  │
                                             │  Duplicates merged  4                                 ⌄  │
                                             │  Waiting for a folder  4                Skipped: 4    ⌄  │
                                             ├──────────────────────────────────────────────────────────┤
                                             │  Left to choose: 3                     [ Apply merge ]   │
                                             └──────────────────────────────────────────────────────────┘
```

- An option's label names its machine (13/600), and its text follows (13/400).
  No option has a box or a fill; the radio mark shows the state. Nothing is
  preselected.
- «More choices ⌄» reveals one more radio on a conflict over a rule studio
  holds: «Keep as on studio, and stop syncing this rule». Choosing it answers
  that conflict.
- «New from field-laptop» expands to rules grouped by a muted level line.
  Each rule has a checkbox, ticked by default. One hint above the list reads
  «Untick a rule to keep it off studio.» An unticked rule turns muted with
  the tag «Not taken to studio», and the group's value counts down («Taken:
  5»).
- At 390 the full page should come to about 1250 px with its groups
  collapsed (estimated from the row sizes in §2; §5 caps it at 1700).

| State | Title · explanation (defining words) | Primary | Notes |
| --- | --- | --- | --- |
| computing | «Comparing rules…» | — | |
| identical | «The rules are already the same» · «Both machines hold the same 214 rules.» | Done | |
| review | «Merge with field-laptop» · section «Conflicts 3» | Apply merge, disabled | foot note «Left to choose: 3», counting down |
| review-ready | same | Apply merge | foot note «Every conflict has a choice» |
| replace (⋯ «Replace this machine's rules instead») | «Replace this machine's rules with the profile» · one sentence | Replace the rules | groups «Taken from the profile 3 ⌄», «Added 6 ⌄», and «Leaving this machine 5», expanded because it is the consequence |
| applying, applying-replace, applying-incoming | «Applying the merge…», «Replacing this machine's rules…», «Applying the undo…» | — | |
| applied-join, applied | «Merged: +5, changed 2, removed 4» · «Recorded as one sync.» | Done | secondary «Undo the join» or «Undo this sync» |
| applied-replace | «This machine now holds the profile's rules» | Done | secondary «Undo the join» |
| unjoin-confirm, undo-confirm | dialog «Undo the join?» / «Undo this sync?» with the §5.6 sentence | Undo the join / Undo this sync | dismiss «Keep the join» / «Keep the sync» |
| undone | «Merge undone» · one sentence | Done | |
| join-undone | «Join undone: this machine's rules are restored» | Done | |
| incoming, incoming-ready | see below | Apply the undo | |
| undo-partial | «Undone, except 2 rules changed later» | Done | the two rules as rows, with who changed each and when as the hint |
| stale | «Rules changed after the review» · «Nothing was applied.» | Compare again | |
| sync-record | «Sync from field-laptop · today 09:05» · section «Resolved automatically 2» | Done | each row: the text now, «Earlier on studio:» and that text muted, text action «Use studio's wording again» |

**Incoming Undo (old frame 011).** The task is to keep or remove the rules
this machine wrote that the other machine's Undo would archive.

```
390 × 844
┌──────────────────────────────────────┐
│ ‹ My memory                          │
│ field-laptop undid changes           │
│ This removes rules you wrote on      │
│ studio unless you keep them.         │
│                                      │
│ Written on studio  2                 │
│ Builder · Every project              │
│ Name the export format in the first  │
│ line of the report.                  │
│ ○ Keep        ○ Remove               │
│ ──────────────────────────────────── │
│ Machine                              │
│ Check the sample colour before       │
│ saving.                              │
│ ○ Keep        ○ Remove               │
│                                      │
│ Other changes  3                  ⌄  │
├──────────────────────────────────────┤
│ Left to choose: 2                    │
│ [         Apply the undo           ] │
└──────────────────────────────────────┘
```

The count appears once, in the section head. «Other changes» stays collapsed;
inside, each row reads «Returns to the earlier text. Yours stays as a
version.» or «Written on field-laptop. It leaves.».

### 3.4 Cleaner: diff and approval (§10.4)

**Task:** approve the exact public copy. **First glance:** the rules the
cleaner changed (rewritten, moved), each with its public text, its private
text and the reason. The unchanged and removed rules and the ones held back by
checks are collapsed groups. **Primary:** «Publish 6 rules to
delegatus-memory-garden», with the whole address (mono) directly above it in
the foot.

```
390 × 844                                1440: 864 px column
┌──────────────────────────────────────┐  ┌──────────────────────────────────────────────────────────┐
│ ‹ My memory                          │  │  ‹ My memory                                             │
│ Step 3 of 3                          │  │  Step 3 of 3                                             │
│ Review the public copy               │  │  Review the public copy                                  │
│ Check each change. Private texts are │  │  Check each change. Private texts are shown only here.   │
│ shown only here.                     │  │                                                          │
│                                      │  │  Rewritten  2                                            │
│ Rewritten  2                         │  │  Public text                  Private text               │
│ Before review, fetch the base branch │  │  Before review, fetch the     Before review, fetch the   │
│ and merge it when it conflicts.      │  │  base branch and merge it     release branch the billing │
│ Private text: Before review, fetch   │  │  when it conflicts.           service ships from, and …  │
│ the release branch the billing …     │  │  Removed a fact about one project.                       │
│ Removed a fact about one project.    │  │  Builder · Every project                     Leave out   │
│ Builder · Every project    Leave out │  │  ──────────────────────────────────────────────────────  │
│ ──────────────────────────────────── │  │  …                                                       │
│ …                                    │  │  Moved to the machine level  1                           │
│ Moved to the machine level  1        │  │  Unchanged  3                                         ⌄  │
│ Unchanged  3                      ⌄  │  │  Removed  2                                           ⌄  │
│ Removed  2                        ⌄  │  │  Held back by checks  3                               ⌄  │
│ Held back by checks  3            ⌄  │  ├──────────────────────────────────────────────────────────┤
├──────────────────────────────────────┤  │  git.example.com/me/delegatus-memory-garden              │
│ git.example.com/me/delegatus-memory- │  │           [ Publish 6 rules to delegatus-memory-garden ] │
│ garden                               │  └──────────────────────────────────────────────────────────┘
│ [ Publish 6 rules to delegatus-      │
│   memory-garden ]                    │
└──────────────────────────────────────┘
```

- A changed row shows the public text (13 primary) first. «Private text:»
  follows, muted, with the private text (12 secondary). Then the reason (12
  muted), then the level change as a meta line («Builder · Every project →
  Machine»), with the text action «Leave out» at its right. A row you leave
  out turns muted with «Left out by you» and the text action «Put back». The
  primary's count updates.
- A row a check refused (gate-refused) shows its texts muted, because they
  will not be published, and its reason in the secondary colour.
- An unchanged row shows its text once. A removed row shows its private text
  and the reason only.
- Desktop puts the public and private text side by side under two muted
  column labels, which appear once per group.

| State | Title · explanation (defining words) | Primary | Notes |
| --- | --- | --- | --- |
| setup | «Step 1 of 3» · «Clean for sharing» · «Your private repository stays private. A cleaned copy goes to a separate one.» | Start cleaning | section «Levels» as checkbox rows with the count on the right (this project's levels unticked, hint «About this project»); section «Where» as radio rows «Public repository» (its address field when chosen) and «A file for one person»; «Licence» as a `ChoiceRow` with «CC BY 4.0» |
| cleaning | «Step 2 of 3» · «Cleaning the rules…» | — | three rows with dots: «Checks · passed, held back: 3» (`ok`), «Agent · reading 8 rules…» (`off`), «Gate · waiting for the agent» (`off`); what each check does in Details; text action «Stop cleaning» |
| diff | as above | Publish 6 rules to delegatus-memory-garden | with a file as the target: «Save 6 rules to a file» |
| nothing | «No rules are left after cleaning» · two rows: «Held back by checks 3», «Removed by the agent 8» | Change the selection | |
| gate-refused | the diff page with «Refused by a check 2» as the first group, expanded, each with its reason; explanation «The gate ran again on the rest and passed.» | Publish 4 rules to … | |
| target-private, target-not-public | the setup page; under the address field a refusal line «This is the private profile's address» / «The repository is not public» | Start cleaning, disabled until the address changes | |
| stale | «The profile changed after cleaning» · «Nothing was published. Your approval covers only the copy you saw.» | Clean again | |
| published | «Published today at 15:02» · «6 rules · CC BY 4.0» | Done | one link row with the address (mono) |
| push-failed | «Could not publish» · the git error class · «The public repository did not change.» | Try again | |
| update | «Step 3 of 3» · «Changes since the copy published 30 Nov, 17:40» | Publish 4 changes to … | groups «Added 2», «Changed 1», «Removed 1» in the diff row form |

## 4. Wording

Rules for every string: the other machine is always named. This machine is
named in the merge explanation and wherever a choice depends on it. A count
is «label: n» in a sentence and «label n» in a section head. A dismiss button names what stays. One fact appears once per
page.

**The look-alike labels named in the specification:**

| Where | Rejected | English | Ukrainian |
| --- | --- | --- | --- |
| Merge review, a rule new from the other machine | a button «Only on that machine» / «Лише на тій машині» on every row | a checkbox per row, ticked; hint «Untick a rule to keep it off studio.»; unticked tag «Not taken to studio»; group value «Taken: 6» | hint «Зніміть позначку, щоб правило не прийшло на studio.»; tag «Не прийде на studio»; value «Беруться: 6» |
| Merge review, a conflict over a rule this machine holds | a link «Only on this machine» / «Лише на цій машині» under each conflict | an extra radio under «More choices»: «Keep as on studio, and stop syncing this rule» | «Залишити, як на studio, і не синхронізувати це правило» |
| Incoming Undo (frame 011), title | «field-laptop undid changes: review them» | «field-laptop undid changes» | «field-laptop скасувала зміни» |
| Incoming Undo, explanation and count | «Your rules it would remove: 2 · Other changes: 3» and «Your rules this change would remove · 2» / «Ваші правила під вилучення: 2 · Інші зміни: 3» and «Ваші правила, які ця зміна прибрала б · 2» | explanation «This removes rules you wrote on studio unless you keep them.»; section «Written on studio 2»; choices «Keep» / «Remove»; foot «Left to choose: 2»; primary «Apply the undo» | «Ця зміна вилучить правила, які ви записали на studio, якщо ви їх не залишите.»; «Записані на studio 2»; «Залишити» / «Вилучити»; «Лишилося вибрати: 2»; «Застосувати скасування» |

**The same mark elsewhere (§5.8),** so that no string keeps two meanings:

| Where | English | Ukrainian |
| --- | --- | --- |
| Rule mark: the rules view meta line, then the panel row | «not synced» · «Not synced» | «не синхронізується» · «Не синхронізуються» |
| Action on an open rule | «Stop syncing this rule» | «Не синхронізувати це правило» |
| Its confirmation: title · sentence · tick · tick hint · dismiss / confirm | «Stop syncing this rule?» · «studio keeps it as it is. Machines that already received it keep it active.» · «Also remove it from the profile» · «Other machines archive it; studio keeps it.» · «Keep syncing» / «Stop syncing» | «Не синхронізувати це правило?» · «На studio воно лишиться як є. Машини, які вже його отримали, лишають його активним.» · «Також прибрати з профілю» · «Інші машини його архівують, studio лишає.» · «Синхронізувати далі» / «Не синхронізувати» |
| Undo the mark | «Sync again» | «Синхронізувати знову» |
| Storage choice | «This machine» · «No sync. History and saving to a file work.» | «Ця машина» · «Без синхронізації. Історія та збереження у файл працюють.» |
| Storage state | «Stored on this machine» | «Зберігається на цій машині» |

**Other labels made unambiguous:**

| Where | English | Ukrainian |
| --- | --- | --- |
| Text conflict choices | «Keep as on studio» · «Take as on field-laptop» · «Keep both» | «Залишити, як на studio» · «Взяти, як на field-laptop» · «Залишити обидва» |
| Removed here, changed there | «Removed on studio, changed on field-laptop» · «Keep on both machines» / «Delete on both machines» | «На studio вилучено, на field-laptop змінено» · «Залишити на обох машинах» / «Видалити на обох машинах» |
| Level conflict source tag | «As on studio.» | «Як на studio.» |
| Merge explanation | «You are on studio. Choose an answer for each conflict; everything else applies as listed.» | «Ви на studio. Виберіть відповідь для кожного конфлікту; решта застосується, як показано.» |
| Conflict item meta line | «Builder · Every project · different text» · «Different level» | «Білдер · Усі проєкти · різний текст» · «Різний рівень» |
| Conflict disclosure | «More choices» | «Інші варіанти» |
| Merge ⋯ menu | «Replace this machine's rules instead» | «Натомість замінити правила цієї машини» |
| Commit page | «Restore the profile to this commit» · dismiss «Don't restore» | «Відновити профіль до цього коміту» · «Не відновлювати» |
| Sync record row | «Use studio's wording again» | «Повернути формулювання studio» |
| Cleaner, a row you exclude | «Leave out» · «Left out by you» · «Put back» | «Пропустити» · «Пропущено вами» · «Повернути» |
| Cleaner steps and start | «Step 1 of 3» · «Start cleaning» · «Cleaning the rules…» · «Stop cleaning» | «Крок 1 з 3» · «Почати очищення» · «Очищую правила…» · «Зупинити очищення» |
| Cleaner diff | «Review the public copy» · «Check each change. Private texts are shown only here.» · «Private text:» | «Перегляньте публічну копію» · «Перевірте кожну зміну. Приватні тексти видно лише тут.» · «Приватний текст:» |
| Stop publishing dismiss | «Keep publishing» | «Публікувати далі» |
| Back rows | «Rules» (from the panel) · «My memory» (from its pages) | «Правила» · «Моя пам’ять» |

**Changes to `docs/design/memory-profiles.md` §10** that the prototype stage
makes with the build, since the specification allows only Screens wording:
the intro says the screens open as pages over the window's body. §10.1
changes «Лише на цій машині» to «Ця машина» (the storage choice) and to
«Зберігається на цій машині» (Local only), and names the rules row «Не
синхронізуються». §10.3 takes the conflict choices above, the per-rule tick
in place of «Лише на тій машині», Replace in the ⋯ menu, the incoming Undo
wording, and «Повернути формулювання {machine}» in place of «Повернути».
§10.4 takes «Очищую правила…» with its three rows. §10.3 records that the
§5.8 mark is labelled «Не синхронізується» in the interface.

## 5. Clutter checks for the visual critic

The rejected round passed every legibility reading, so this round adds
readings for clutter. Each one is measured per frame, at 390 and 1440 in en
and uk, light and dark:

1. Filled brand buttons reachable: exactly 1 where §3 names a primary, else 0.
2. Bordered secondary buttons on the first screen: at most 1. Choices are
   radio or checkbox rows.
3. Bordered or tinted boxes around content inside the page: 0. Only fields,
   selects, checkboxes, radios, the switch, buttons, the dialog and the window
   have a border; no page element uses a soft fill.
4. `--color-accent` as the computed text colour of any element: 0.
5. Text sizes: only 15, 13, 12, 11 and 10 px. Exactly one 15 px heading in
   the page body.
6. The explanation is at most 2 lines at 390 in both languages.
7. One action label repeated on the first screen: at most 3 times.
8. A count of 0 outside «Details»: none.
9. Full length at 390 en (the `-full` frame): panel, dry run and its «By
   level» page within one screen (844 px); merge review and diff within
   1700 px with groups collapsed.
10. Desktop: the content column is at most 640 px wide (864 on the merge
    review and diff), and the primary's right edge lies on the column's right
    edge.
11. Defining words are whole on the first screen, as the driver checks today.
12. Control boundaries (radio ring, checkbox edge, switch track, through any
    opacity) reach 3:1 against the surface behind them.
13. An open status popover crosses no words of another row and none of its
    own row's dot, label or chevron.

## 6. Notes for the prototype stage

- Rebuild `window.css`, `screens.js` and the README from this document.
  `tokens.css` stays a copy of `src/styles/tokens.css`. `art.js` serves only
  the rules view.
- The capture remains the existing driver block, and the prototype keeps
  `window.PROTOTYPE.states`, `data-defining`, `.btn.primary`, `.dialog` and
  `[data-scroller]`. The block's click path reads the merge header's count
  line (`.pane-head p[data-defining]`) and the «Only on that machine» presses
  (`[data-press='add0']`). Both are gone in this direction, so the stage moves
  that path to the group value and the checkboxes and adds the §5 readings in
  the same block.
- The old README's choices 1 (right pane), 2 (bordered profile pill), 5 (Sync
  beside Review), 6 (a visible «Only on this machine» under conflicts) and 8
  (Merge/Replace switch) are replaced here. Choice 3 stands with the foot
  inside the column, and §4 refines 7 (counts in section heads) and 10
  (dismiss buttons name what stays). Choices 4, 9, 11 and 12 stand.

## Deferred — not currently justified

- A one-conflict-at-a-time wizard. Three conflicts fit one page, and a wizard
  hides the overview.
- A graphic stepper for the cleaner. «Step n of 3» says the same in one line.
- Illustrations or empty-state art.
- A two-column profile panel on desktop. The rows fit one column.
- Sticky section navigation inside long reviews.
- Role costume marks on profile pages.
- The per-level dry-run table on the first screen. It stays behind «By
  level».
