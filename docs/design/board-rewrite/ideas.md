# Board Rewrite from Scratch — Five System Directions

- **Status:** Idea generation (Stage 1). No product code changes. The next stage builds three numbered prototypes on real components in dark and light themes, Ukrainian and English, at `1440×900` and `390×844`.
- **Grounded on:** `main` at `f3250887` (2026-12-21), plus the paused fix-lane commits on local branches for board state (`4616b2a7`), README interface flaws (`ca449411`), and spend-popover placement (`63bbc9c4`).
- **Scope:** Five surfaces redesigned together as one system:
  1. Desktop task card (title, state, pause, publication, stages, CPU queue)
  2. Desktop board column header
  3. Spend popover opened from the card
  4. Task card menu (`⋯`)
  5. Phone board (columns and cards)

## Originating Requirement

- **Date:** 2026-12-21
- **Source:** Operator decision in the project seat chat and follow-up scope form (private session; paraphrased here for the public repository).
- **Requirement:** The current board surfaces are overcrowded and fragile enough that incremental patches are no longer worth shipping. Redesign the desktop task card, column header, spend popover, task card menu, and phone board from scratch as cohesive prototypes so the operator can inspect and pick a direction before any product code is built. Superfluous controls may be removed, provided every dropped or moved function is named per variant. Each rewrite must also resolve the user-visible defects from the paused fix lanes by construction:
  - A paused lane shows the pause and never an active `Build` stage or green working mark (including on an already-open page).
  - A finished builder whose lane is publishing or waiting in the CPU queue states that plainly rather than showing green `Working` or `Stopped, no reason given`.
  - Only a stage that is genuinely running looks active.
  - The spend popover never overlaps the column header action button or forces the board to jump-scroll at `1440×900`.
  - A phone card never prints a bare age such as `1m` alone on its own line.
  - An empty desktop column in Overview names itself rather than claiming no agent works in any project while adjacent columns are active.

## Non-Negotiable Design Rules

All five directions follow the pinned specification and product design tokens (`src/styles/tokens.css`):

1. **Status indicator:** A `6–8 px` dot with a short popover, never a text pill (desktop and phone alike). Colour never stands alone; every state carries plain words.
2. **Surfaces:** Solid product tokens (`--surface-canvas`, `--surface-board`, `--surface-card`, `--surface-raised`, `--surface-sunken`, `--surface-quiet`, `--border-default`, `--shadow-1`, `--shadow-2`). No liquid glass or `backdrop-filter` translucency.
3. **Controls:** No rows of identical buttons; no cards inside cards; one obvious primary action (`--color-brand` / `--color-on-brand`, used for `Answer` / `Відповісти` when the operator owes a reply).
4. **Typography and themes:** Product fonts (`--font-sans`, `--font-mono`) and type ramp (`--text-caption` 10 px through `--text-title` 15 px), in both dark and light themes and both Ukrainian and English, with zero clipped or overlapping text at `1440×900` and `390×844` (and intermediate widths).
5. **Prototype labelling:** Every rendered frame prints its variant number using sentence-case fraction wording (`Варіант 1 / 3`, `Variant 1 / 3`) so digits never collide with uppercase Cyrillic letters.

---

## Part 1 — Today's Five Surfaces and What Parallel-Lane Operators Need

### 1.1 Inventory of Today's Surfaces

#### 1. Desktop Task Card
- **Files:** `src/components/kanban/KanbanCard.tsx:451–1070`, `CardStateLine.tsx:1–231`, `cardState.ts:1–291`, `TaskMotionLine.tsx:1–40`, `TaskProgressBar.tsx:1–67`, `TaskMeta.tsx:1–34`, `src/components/pipelines/PipelineBlock.tsx:1–500`, `kanbanBoard.css:418–547`.
- **What it shows today (closed by default):**
  - 3 px left colour stripe (`.label`, amber when attention is needed).
  - Optional Overview project chip.
  - Header row: task icon button (opens icon picker), 2-line title button (**clicking starts inline rename**), and a row of **three identical icon buttons** (`⌄` expand/collapse, `×` hide or lock glyph, `⋯` card menu).
  - State line (`CardStateLine`): status dot (hover/click opens popover with owner + duration + optional progress estimate), animated progress capsule bar, clickable state sentence (toggles expand/collapse) + age, interactive `TaskSpendMarks` (engine icon + token count per engine), and priority arrow (`↑`/`↓`).
  - Meta line (`TaskMeta`): emoji deadline (`⏰`) + overdue text + image count (`📎`).
  - Optional `Answer` (`Відповісти`) button row when operator owes a reply.
  - One-line stage chain (`PipelineBlock` at `card` density): outlined stage pills (`pb-pill`) with model glyphs, `→` arrows, folded counts (`✓3`, `+2`), age, PR chip, and `+N lanes`. Clicking a stage pill with an agent opens that agent directly without expanding the card (operator decision, 2026-10-16).
- **What it shows when expanded:** Up to 15 stacked blocks inside the narrow column (summary, steps, hold editor, status note, work links, description, duplicate full status note at `KanbanCard.tsx:759`, tick notice button, finish-wait notice, collapsible agent details, chronology, full pipeline rows, folded completed pipelines, remote lanes, loose conversation tiles, remote agents, drafts, helper attempts, unstarted launches, cross-card mirrors, and a footer with age, counts, Prototype button, Album button, `Ask`, and `+ Agent`).
- **Key defects today:**
  - **Fragmented state truth:** `cardState`, `TaskMotionLine`, and `PipelineBlock` read separate fields. A lane paused during `committing` kept a green working dot and active `Build` pill; a finished builder publishing or waiting on a CPU slot fell back to `Stopped, no reason given` (`Без руху, причину не вказано`) or false green `Working`. An already-open page did not refresh until a files revision arrived.
  - **Competing click targets:** Clicking the title enters rename mode instead of opening/expanding the card; expanding is split between the chevron and the state line; three identical icon buttons sit in the corner.
  - **Visual pile-up on closed cards:** Six unrelated micro-widgets (dot, progress bar, state sentence, spend icons, priority arrow, stage pills) pack into ~95–130 px of height across narrow 232–280 px shelves.

#### 2. Desktop Column Header
- **Files:** `src/components/kanban/KanbanBoard.tsx:3657–3702`, `kanbanLayout.ts:1–81`, `kanbanBoard.css:320–381`.
- **What it shows and does today:** Sticky one-line flex bar containing column title (`Вхідні` / `Inbox`, `У роботі` / `In progress`, `Очікують` / `Waiting`, `Готові` / `Done`), total count (or `{shown} з {total}` when filtered), green working counter, amber `⚠N` needs-you counter, muted `stopped` counter (In progress), muted `no reason` counter (Waiting), spacer, and up to **three identical icon buttons**: Pin wide (`Pin`), Widen/Narrow (`Maximize2`/`Minimize2`), and Column actions (`⋯` → Hide idle / Hide finished / Show hidden). Hover-dwell (`useColumnDwell`) animates a line under the header and auto-widens narrow columns.
- **Key defects today:**
  - **Cryptic narrow symbols:** Below `300 px` (every shelf column at `1440×900`), CSS (`kanbanBoard.css:366–380`) collapses text to unexplained symbols (`●3 ⚠2 ■4 ⏸1`).
  - **Button cluster & layout jitter:** Three icon buttons crowd a 232 px header, and dwell-widening shifts neighboring columns under the cursor.
  - **Overview empty column copy:** Desktop `OverviewKanban` omits the per-column empty copy that `MobileKanban` passes, so an empty column claims no agent is working anywhere while adjacent columns are active.

#### 3. Spend Popover
- **Files:** `src/components/kanban/TaskSpend.tsx:1–435`, `spendPopoverPlacement.ts`, `src/lib/i18n/{uk,en}.ts` (`taskSpend.*`).
- **What it shows and does today:** Triggered by hover, focus, or click on `TaskSpendMarks` at the right end of `CardStateLine`. Displays title (`Витрати задачі` / `Task spend`), optional combined token total, one block per provider (engine mark, provider name, token count, `≈$X.XX` API-equivalent or partial/unpriced note, per-model sub-lines, pre-counting floor or historical coverage warnings), and a dated comparison footnote.
- **Key defects today:**
  - **Over-engineered collision & scroll jiggling:** To prevent the wide popover (`~467×114 px` in compact 2-provider mode) from covering foreign card text or headers, `TaskSpend.tsx:215–385` runs multi-task DOM text-range scans (`windowTextScanner`) and programmatically scrolls the column up and down searching for a clean gap — and still collided with the column `⋯` button on the lowest card at `1440×900` (`63bbc9c4`).
  - **Hover fragility:** Moving the card under a stationary cursor creates displaced-hover edge cases that require global pointer-tracking workarounds (`displacedHover`).

#### 4. Task Card Menu (`⋯`)
- **Files:** `src/components/kanban/compactMenu.tsx:1–322`, `compactMenuModel.ts:1–224`, `KanbanBoard.tsx:1550–1850`.
- **What it shows and does today:** A 300 px floating menu capped at 360 px height that mixes **four different UI metaphors** in one popup:
  1. 4-column segmented status row (`Move to`: Inbox / In progress / Waiting / Done).
  2. 4-cell icon grid (`Rename ↵`, `Describe E`, `Attach`, `Hide H`) with multi-line footnotes printed underneath (`Hide: 2 agents keep working`).
  3. Optional full-width `Stop flagging` / `Flag again` row.
  4. 3-column segmented priority row (`High / Normal / Low`) with footnotes (`Top of Inbox` / `Bottom of Inbox`).
  5. Optional `Pipeline from conversation` row.
  6. Expand-in-place `Appearance` accordion (9 colour swatches + `Icon…`).
  7. Drill-down `Pipelines` subpage (paginated when tall, leading to per-lane actions: Expand stages, Attach PR, Pause/Resume, Retry stage, Skip stage, Finishes the task, Close pipeline, Checks).
  8. Expand-in-place `More` accordion (`Set waiting reason`, `Collapse/Expand card`).
- **Key defects today:**
  - **Operational actions buried, decorative/duplicate controls promoted:** Rename, Describe, Collapse, Icon, and Hide already exist directly on the card, yet they occupy prime top space while daily 5–10-lane controls (Pause/Resume, Retry/Skip, Set waiting reason) sit behind drill-downs and accordions.
  - **Visual noise and hidden probe layout:** Renders every hidden accordion/subpage into an invisible `.cm-probe` DOM tree on open just to pre-measure height.

#### 5. Phone Board (Columns and Cards)
- **Files:** `src/components/mobile/MobileKanban.tsx:1–1467`, `phoneKanbanModel.ts:1–303`, `mobileBoardModel.ts`.
- **What it shows and does today:** Top 5-column tab strip (4 status columns + `Timeline`, each ~74 px wide at `390 px`, stacking label + count + green working dot + amber `⚠N`) above a horizontal scroll-snap pager. Needs-you cards pin to the top of each column. Each card is a full-width `<button>` showing optional project label, icon, 2-line title, priority arrow, **rounded-full status text pill (`NeedBadge`)**, `CardStateLine` (passive dot + progress bar + state sentence + passive spend marks), meta line, steps, status note, card-density `PipelineBlock` (using coordinate hit-testing `stageAt` to fake stage taps inside a `<button>`), ask/loose line, `AgentsLine`, cleared line, and remote line. Beside/under the button, a wrapper frame bolts on a `44×44` `✓` dismiss button, optional Undo row, Prototype review row, and full-width `Answer` button. Long-press lifts the card over a bottom 4-column dock or opens `CardSheet` (Move to 3 cells, Hide, Dismiss, Open first agent).
- **Key defects today:**
  - **Double status & text pills:** `NeedBadge` draws a filled text pill beside the title while `CardStateLine` draws a status dot right below it — violating the dot-only status rule and eating title width at `390 px`.
  - **Orphaned bare `1m` age:** When `motion` already counts working agents, `AgentsLine` (`MobileKanban.tsx:480–492`) drops its word and renders a bare `1m` alone on its own line (`ca449411`).
  - **Crowded 5-tab strip:** Five tabs at `390 px` squeeze Ukrainian column names (`Вхідні`, `У роботі`, `Очікують`, `Готові`, `Таймлайн`) and multi-part counters.
  - **Bolted-on frame buttons:** Side `✓` button steals 44 px from every flagged card's title and state line.

### 1.2 Prior Operator Preferences Preserved (or Flagged for Decision)

From `docs/design/calm-task-cards-build.md` and `docs/design/compact-card-menu.md`:
- **Preserve:** Cards closed/calm by default; tapping a stage that has an agent opens that agent directly without expanding the card; orchestrator handles stops by default while manual Retry/Skip stay reachable in `⋯`; menus never scroll vertically off-screen; a pipeline's own menu and a stage's own menu remain untouched.
- **Explicitly presented for operator choice in prototypes:** Removing redundant card header icons (`⌄`, `×`), removing Pin/Widen header icons, dropping or relocating rare appearance controls (colour swatches, custom icons), and simplifying the 5-tab phone strip.

### 1.3 What a Person Running 5–10 Parallel Agent Lanes Scans For

When supervising 5–10 simultaneous lanes on a `1440×900` desktop or a `390×844` phone, an operator glances at the board for 2–3 seconds to answer four questions in strict priority order:

| # | Operator question | What the UI must make unmistakable in < 3 seconds |
|---|---|---|
| 1 | **What waits for me?** | Amber `6–8 px` dot + exact short reason + **one obvious primary `Answer` / `Відповісти` button**. Must never be confused with something the orchestrator is already resolving. |
| 2 | **What is stuck and why?** | Distinct, truthful wording and dot tone for **Paused** (no active stage), **Publishing** (builder passed, pushing), **CPU queue** (waiting for a local/remote slot), **Account limit retry**, and **Stopped / failed**. |
| 3 | **What works?** | Green `6–8 px` dot + **only the genuinely active stage** highlighted, with elapsed time so a silently hung 45-minute run stands out from a 4-minute run. |
| 4 | **What did it cost?** | Quiet token footprint on the card so runaway spend is visible while scanning, plus an instant, predictable breakdown popover (tokens + API-equivalent USD per engine/model) that never hides neighboring buttons or scrolls the board. |

---

## Part 2 — Five Distinct System Directions

All wireframes below use invented tasks (`Оплата рахунків через webhook` / `Invoice webhook retries`, `Експорт звіту за квартал` / `Quarterly report export`, `Оновити парсер накладних` / `Update receipt parser`, `Перевірка підпису запитів` / `Verify request signatures`), invented PRs (`#412`, `#418`, `#421`, `#425`), and invented metrics.

---

### Direction 1: Signal Ledger (*Журнал сигналів*)

**Thesis:** Signal Ledger treats the board as a calm, typographic operations ledger built on a strict two-band card grid: the top band carries identity and right-aligned tabular telemetry (cost + age), and the bottom band pairs a `7 px` status dot and plain verb-first state phrase with an unboxed typographic stage trace (`✓ Plan · ● Build · ○ Review`). Every surface drops decorative chrome — card headers lose the `⌄ × ⋯` button trio in favour of click-to-expand and a single `⋯` menu, column headers split into a clean two-tier strip with plain dot counters instead of mystery narrow glyphs, the spend popover anchors flush to a compact `240 px` tabular grid that flips cleanly away from column headers without scanning or scrolling, the card menu replaces the mixed icon-grid/accordion popup with one flat operational list plus a single `Налаштувати ›` sub-view, and the phone board removes the 5th Timeline tab so all four status columns breathe comfortably at `390 px`.

#### ASCII Wireframes — Direction 1

**Desktop Card — (a) Working**
```
┌──────────────────────────────────────────────────────────┐
│ Оплата рахунків через webhook               1.4M · 4 хв ⋯│
│ ● Працює · Build                 ✓ Plan · ● Build · ○ Rev│
└──────────────────────────────────────────────────────────┘
  ▲ 7px green dot (hover: "Працює 4 хв · оцінка ≈60%")
```

**Desktop Card — (b) Paused (mid-committing — no active Build)**
```
┌──────────────────────────────────────────────────────────┐
│ Експорт звіту за квартал                    920K · 12 хв ⋯│
│ ● Пауза · коміт Build            ✓ Plan · ✓ Build · ○ Rev│
└──────────────────────────────────────────────────────────┘
  ▲ 7px muted dot (hover: "На паузі 12 хв"); Build is NOT active
```

**Desktop Card — (c) Publishing & Queued for CPU**
```
┌──────────────────────────────────────────────────────────┐
│ Оновити парсер накладних                    680K · 1 хв ⋯│
│ ● Публікується · PR #418         ✓ Plan · ✓ Build · ○ Rev│
└──────────────────────────────────────────────────────────┘
  ▲ 7px teal dot (hover: "Публікується 1 хв"); Build is passed

┌──────────────────────────────────────────────────────────┐
│ Оновити парсер накладних                    680K · 3 хв ⋯│
│ ● Черга CPU · після Build        ✓ Plan · ✓ Build · ○ Rev│
└──────────────────────────────────────────────────────────┘
  ▲ 7px muted dot (hover: "У черзі CPU 3 хв"); Build is passed
```

**Desktop Card — (d) Waiting for the operator**
```
┌──────────────────────────────────────────────────────────┐
│ Перевірка підпису запитів                   1.1M · 8 хв ⋯│
│ ● Чекає вас: питання Build              [ Відповісти ]   │
│   ✓ Plan · ! Build · ○ Review · PR #421                  │
└──────────────────────────────────────────────────────────┘
  ▲ 7px amber dot; single filled brand button [Відповісти]
```

**Desktop Column Header (Wide ~460 px & Narrow Shelf ~232 px)**
```
Wide (~460 px):
┌──────────────────────────────────────────────────────────┐
│ У роботі  8                                             ⋯│
│ ● 4 працюють · ● 2 чекають вас · ● 1 пауза · ● 1 без руху│
└──────────────────────────────────────────────────────────┘

Narrow shelf (~232 px):
┌─────────────────────────────┐
│ Вхідні  5                  ⋯│
│ ● 1 працює · ● 2 чекають    │
└─────────────────────────────┘
```

**Spend Popover (240 px fixed, anchored directly under/above `1.4M`, never scrolls board)**
```
                     ┌──────────────────────────────┐
                     │ Витрати задачі         1.4M  │
                     ├──────────────────────────────┤
                     │ Claude   1.1M       ≈$2.80   │
                     │   Opus 5.6 · 1.1M            │
                     │ Codex    300K       ≈$0.45   │
                     │   GPT-5.4 · 300K             │
                     ├──────────────────────────────┤
                     │ Оцінка API · ціни 20 груд    │
                     └──────────────────────────────┘
```

**Card Menu (`⋯`, 244 px wide, max 300 px tall — flat operational list)**
```
┌────────────────────────────────┐
│ [Вхідні|Робота|Чекає|Готово]   │  ← single inline status bar
├────────────────────────────────┤
│ Пауза лінії                    │
│ Відкрити етапи (Build)         │
│ Вказати причину очікування     │
│ Сховати з дошки              H │
├────────────────────────────────┤
│ Налаштувати                  › │  ← Rename, Desc, Priority,
└────────────────────────────────┘    Colour, Icon, Links
```

**Phone Board (`390×844` — 4 tabs + cards)**
```
┌────────────────────────────────────────────┐
│ Вхідні 5 │ У роботі 8 │ Очікують 2│ Готові │
│  ●1 ●2   │   ●4 ●2    │    ●1     │   14   │
├──────────┴────────────┴───────────┴────────┤
│ ┌────────────────────────────────────────┐ │
│ │ Перевірка підпису запитів        1.1M  │ │
│ │ ● Чекає вас: питання Build · 8 хв      │ │
│ │ ✓ Plan · ! Build · ○ Review · PR #421  │ │
│ │ [            Відповісти              ] │ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ Оплата рахунків через webhook    1.4M  │ │
│ │ ● Працює · Build · 4 хв                │ │
│ │ ✓ Plan · ● Build · ○ Review · PR #412  │ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ Експорт звіту за квартал         920K  │ │
│ │ ● Пауза · коміт Build · 12 хв          │ │
│ │ ✓ Plan · ✓ Build · ○ Review            │ │
│ └────────────────────────────────────────┘ │
└────────────────────────────────────────────┘
```

#### Exact Label Texts — Direction 1

| Surface / Slot | Ukrainian (`uk`) | English (`en`) |
|---|---|---|
| Columns | `Вхідні`, `У роботі`, `Очікують`, `Готові` | `Inbox`, `In progress`, `Waiting`, `Done` |
| Column telemetry | `{n} працюють`, `{n} чекають вас`, `{n} пауза`, `{n} без руху` | `{n} working`, `{n} need you`, `{n} paused`, `{n} idle` |
| Card state — working | `Працює · {stage}` | `Working · {stage}` |
| Card state — paused | `Пауза · {stage}` | `Paused · {stage}` |
| Card state — publishing | `Публікується · PR #{pr}` / `Публікується` | `Publishing · PR #{pr}` / `Publishing` |
| Card state — CPU queue | `Черга CPU · після {stage}` | `CPU queue · after {stage}` |
| Card state — needs you | `Чекає вас: {why}` | `Needs you: {why}` |
| Card state — idle fallback | `Оновлено · {age}` / `Активність · {age}` | `Updated · {age}` / `Activity · {age}` |
| Primary action | `Відповісти` | `Answer` |
| Spend popover title & note | `Витрати задачі` / `Оцінка API · ціни {date}` | `Task spend` / `API estimate · prices {date}` |
| Card menu items | `Пауза лінії`, `Відновити лінію`, `Відкрити етапи`, `Причина очікування`, `Сховати з дошки`, `Налаштувати` | `Pause lane`, `Resume lane`, `Open stages`, `Set waiting reason`, `Hide from board`, `Configure` |

#### Functions Dropped or Moved — Direction 1

| Function today | Action | Where it goes & why |
|---|---|---|
| Card header `⌄` collapse & `×` hide buttons | **Dropped from header** | Clicking the card body toggles expand; Hide stays in `⋯` and `H`. Eliminates the 3-button corner cluster. |
| Click-title-to-rename | **Moved** | Moves to `⋯ → Налаштувати → Назва` (and `Enter` when card focused), ending accidental edits when clicking a card. |
| Column header `Pin` and `Maximize/Minimize` buttons | **Moved** | Column widen/narrow moves into column `⋯` (`Розширити колонку` / `Widen column`); `Pin` dropped (widened column simply stays wide until narrowed). |
| Inline progress capsule bar next to dot | **Moved** | Kept as the second line inside the status dot's hover popover (`Оцінка ≈60%`) to declutter the state line. |
| Card menu 4-cell icon grid + 2nd segmented priority bar | **Moved** | Rare metadata (Rename, Description, Priority, Colour, Icon, Links) folds into one `Налаштувати ›` sub-view so live lane controls sit on level 1. |
| Phone `NeedBadge` text pills & side `✓` dismiss button | **Dropped from face** | Replaced by `7 px` dot + plain state line; Dismiss moves to card long-press sheet. |
| Phone 5th `Timeline` tab | **Moved** | Moves into the phone top bar's view toggle so the 4 status tabs fit cleanly at `390 px`. |

#### Risks — Direction 1
- **Two-line column header height:** Adds ~18 px to sticky column headers compared to one-line headers, slightly reducing vertical card real estate on `900 px`-tall screens.
- **Typographic stage trace on narrow 232 px shelves:** Putting state phrase and stage trace on the same bottom band can squeeze long Ukrainian stage names in narrow shelves unless the stage trace drops to a third line below `280 px` container width.
- **Hover-to-discover spend:** Because cost sits in the top-right beside `⋯`, narrow cards with long titles need strict truncation so `1.4M · 4 хв` never collides with the title.

---

### Direction 2: Stage Rail (*Рейка етапів*)

**Thesis:** For an operator supervising 5–10 parallel lanes, pipeline progress *is* the primary mental model. Stage Rail anchors every card with a dedicated `16 px` left status gutter holding the `8 px` status dot aligned beside a full-width, unboxed horizontal stage rail (`✓──●──○`) that sits directly under the title — only a genuinely running stage illuminates its node and model mark, while paused, publishing, and CPU-queued lanes render the finished builder as `✓` and print the standing reason right below the rail. Column headers replace noisy narrow-mode counter glyphs with a continuous `2 px` proportional activity hairline along their bottom edge; the spend popover opens as a **card-docked flush flap** directly below the card's bottom border (zero collision with column headers and zero board-scrolling gymnastics); the card menu uses a **fixed-height two-tab layout (`Керування | Картка` / `Run | Task`)** with zero drill-downs; and the phone board mirrors the exact left-gutter + stage-rail + tab-activity-bar grammar.

#### ASCII Wireframes — Direction 2

**Desktop Card — (a) Working**
```
┌──────────────────────────────────────────────────────────┐
│ ●  Оплата рахунків через webhook                        ⋯│
│    ✓ Plan ────── ● Build (Claude) ────── ○ Review        │
│    Працює · 4 хв                           PR #412 · 1.4M│
└──────────────────────────────────────────────────────────┘
  ▲ 8px green dot in 16px left gutter; Build node lit
```

**Desktop Card — (b) Paused (mid-committing — no active Build)**
```
┌──────────────────────────────────────────────────────────┐
│ ●  Експорт звіту за квартал                             ⋯│
│    ✓ Plan ────── ✓ Build ────── ○ Review                 │
│    Пауза (після Build) · 12 хв                      920K │
└──────────────────────────────────────────────────────────┘
  ▲ 8px muted dot; Build shows ✓ (passed), NO active highlight
```

**Desktop Card — (c) Publishing & Queued for CPU**
```
┌──────────────────────────────────────────────────────────┐
│ ●  Оновити парсер накладних                             ⋯│
│    ✓ Plan ────── ✓ Build ────── ○ Review                 │
│    Публікується результат · 1 хв           PR #418 · 680K│
└──────────────────────────────────────────────────────────┘
  ▲ 8px teal dot; Build shows ✓, publishing sits on the edge

┌──────────────────────────────────────────────────────────┐
│ ●  Оновити парсер накладних                             ⋯│
│    ✓ Plan ────── ✓ Build ────── ○ Review                 │
│    Черга CPU · очікує слот · 3 хв                   680K │
└──────────────────────────────────────────────────────────┘
  ▲ 8px muted dot; Build shows ✓, CPU queue named explicitly
```

**Desktop Card — (d) Waiting for the operator**
```
┌──────────────────────────────────────────────────────────┐
│ ●  Перевірка підпису запитів                            ⋯│
│    ✓ Plan ────── ! Build ────── ○ Review                 │
│    Чекає вас: питання Build · 8 хв        [ Відповісти ] │
└──────────────────────────────────────────────────────────┘
  ▲ 8px amber dot; single filled brand button [Відповісти]
```

**Desktop Column Header (Wide ~460 px & Narrow Shelf ~232 px)**
```
Wide (~460 px):
┌──────────────────────────────────────────────────────────┐
│ У роботі  8    ● 4 працюють · ● 2 чекають вас           ⋯│
╞═══════════════╤═════════╤════════════════════════════════╡
  ▲ green (50%)  ▲ amber   ▲ muted (remaining) — 2px bar

Narrow shelf (~232 px):
┌─────────────────────────────┐
│ Вхідні  5      ● 1  ● 2    ⋯│
╞══════╤════════════╤═════════╡
  ▲ 2px proportional bar stays legible at 220px without glyphs
```

**Spend Popover (Card-docked flush flap — 100% card width, never overlaps column header)**
```
┌──────────────────────────────────────────────────────────┐
│ ●  Оплата рахунків через webhook                        ⋯│
│    ✓ Plan ────── ● Build (Claude) ────── ○ Review        │
│    Працює · 4 хв                         PR #412 · [1.4M]│
├──────────────────────────────────────────────────────────┤
│ Витрати задачі · 1.4M                                  × │
│ Claude   1.1M   ≈$2.80   Opus 5.6                        │
│ Codex    300K   ≈$0.45   GPT-5.4                         │
│ Оцінка за цінами API (20 груд), не фактичний рахунок     │
└──────────────────────────────────────────────────────────┘
  ▲ Opens docked flush under card (or above footer if last in
    viewport); width = card width, height ~92px, zero scroll!
```

**Card Menu (`⋯`, 264 px wide, fixed two-tab layout — zero subpages)**
```
┌────────────────────────────────────┐
│ [ Керування ]   Картка             │  ← 2 tabs (no back arrows)
├────────────────────────────────────┤
│ Перенести:                         │
│ [ Вхідні | Робота | Чекає | Готово]│
├────────────────────────────────────┤
│ Пауза лінії                        │
│ Відкрити етапи                     │
│ Повторити етап   (when stopped)    │
│ Пропустити етап  (when stopped)    │
│ Причина очікування                 │
│ Зняти позначку   (when flagged)    │
└────────────────────────────────────┘

Tab 2 ("Картка" / "Task"):
┌────────────────────────────────────┐
│   Керування   [ Картка ]           │
├────────────────────────────────────┤
│ Перейменувати                    ↵ │
│ Опис задачі                      E │
│ Прикріпити PR або issue            │
│ Пріоритет: [Вис | Звич | Низ]      │
│ Колір: ○ ● ● ● ● ● ● ● ●          │
│ Іконка задачі                    I │
├────────────────────────────────────┤
│ Сховати з дошки                  H │
└────────────────────────────────────┘
```

**Phone Board (`390×844` — 4 tabs with 2 px activity bar + rail cards)**
```
┌────────────────────────────────────────────┐
│ Вхідні 5 │ У роботі 8 │ Очікують 2│ Готові │
│═══╤═══╤══│═════╤══╤═══│══╤════════│════════│
├──────────┴────────────┴───────────┴────────┤
│ ┌────────────────────────────────────────┐ │
│ │ ● Перевірка підпису запитів            │ │
│ │   ✓ Plan ─── ! Build ─── ○ Review      │ │
│ │   Чекає вас: питання Build · 8 хв      │ │
│ │   [           Відповісти            ]  │ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ ● Оплата рахунків через webhook        │ │
│ │   ✓ Plan ─── ● Build ─── ○ Review      │ │
│ │   Працює · 4 хв          PR #412 · 1.4M│ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ ● Нова задача без лінії                │ │
│ │   Активність · 1 хв              210K  │ │
│ └────────────────────────────────────────┘ │
└────────────────────────────────────────────┘
```

#### Exact Label Texts — Direction 2

| Surface / Slot | Ukrainian (`uk`) | English (`en`) |
|---|---|---|
| Columns | `Вхідні`, `У роботі`, `Очікують`, `Готові` | `Inbox`, `In progress`, `Waiting`, `Done` |
| Card state — working | `Працює · {age}` | `Working · {age}` |
| Card state — paused | `Пауза (після {stage}) · {age}` / `Пауза · {age}` | `Paused (after {stage}) · {age}` / `Paused · {age}` |
| Card state — publishing | `Публікується результат · {age}` | `Publishing result · {age}` |
| Card state — CPU queue | `Черга CPU · очікує слот · {age}` | `CPU queue · waiting for slot · {age}` |
| Card state — needs you | `Чекає вас: {why} · {age}` | `Needs you: {why} · {age}` |
| Card state — no lane | `Активність · {age}` / `Оновлено · {age}` | `Activity · {age}` / `Updated · {age}` |
| Primary action | `Відповісти` | `Answer` |
| Spend popover title & note | `Витрати задачі` / `Оцінка за цінами API ({date}), не фактичний рахунок` | `Task spend` / `API price estimate ({date}), not billed amount` |
| Card menu tabs | `Керування`, `Картка` | `Run`, `Task` |
| Card menu actions | `Перенести`, `Пауза лінії`, `Відновити лінію`, `Відкрити етапи`, `Повторити етап`, `Пропустити етап`, `Причина очікування`, `Зняти позначку`, `Перейменувати`, `Опис задачі`, `Прикріпити PR або issue`, `Сховати з дошки` | `Move to`, `Pause lane`, `Resume lane`, `Open stages`, `Retry stage`, `Skip stage`, `Waiting reason`, `Stop flagging`, `Rename`, `Description`, `Attach PR or issue`, `Hide from board` |

#### Functions Dropped or Moved — Direction 2

| Function today | Action | Where it goes & why |
|---|---|---|
| Outlined stage pills (`pb-pill`) with fill/border | **Replaced** | Replaced by a clean node-and-hairline stage rail; clicking any node with a conversation still opens that agent directly. |
| Card header task icon button, `⌄`, and `×` | **Dropped from card face** | Left gutter holds the status dot (not a decorative icon); clicking card body expands; icon and hide move to `Картка` tab in `⋯`. |
| Left 3 px card colour stripe | **Moved** | Dropped from closed-card left edge so the `8 px` status dot owns the left margin without competing hues; task colour becomes a subtle tag inside expanded view / `Картка` tab. |
| Column `Pin`, `Widen`, `stopped` & `no-reason` text counters | **Simplified** | Widen/narrow moves into column `⋯`; `Pin` dropped; stopped/no-reason fold into the muted segment of the 2 px bar (full counts in header tooltip & `⋯`). |
| Async DOM collision scanner + auto-scrolling spend popover | **Dropped** | Replaced by a card-docked flush popover flap anchored to the card's own width and bottom/top edge. |
| Card menu icon-cell row & nested drill-down accordions | **Replaced** | Replaced by two flat tabs (`Керування` / `Картка`). Multi-pipeline cards add a compact lane selector at the top of `Керування`. |
| Phone `NeedBadge` pill, side `✓` button, 5th Timeline tab | **Dropped / Moved** | Status dot owns urgency; Dismiss lives in long-press sheet; Timeline moves to header overflow. |

#### Risks — Direction 2
- **Long pipelines (6+ stages) on narrow 232 px shelves:** The horizontal rail must fold passed stages into a single `✓3` node and future stages into `+2` so the current stage node never truncates on `232 px` or `390 px`.
- **Tasks with no pipeline (Inbox):** Cards without a pipeline omit the rail row and sit shorter than pipelined cards; spacing must stay visually rhythm-matched.
- **Docked spend flap on the lowest visible card:** If the last card sits flush against the bottom edge of the column scroll container, the flap must dock upward *over the card's own lower half* (never above the card's top border into the column header), keeping the column header completely unobstructed.

---

### Direction 3: Attention Triage (*Тріаж уваги*)

**Thesis:** Attention Triage flips the traditional card hierarchy upside down to match how an operator actually triages 5–10 parallel lanes: **status and reason come first** on a top eyebrow line (`●` dot + plain reason + age), the task title sits immediately underneath, and a single quiet footer carries stage progress and spend. Inside each column, cards separate cleanly into calm flat bands (`Чекають вас` → `Активні` → `Пауза й черга` → `Без руху`) with thin hairline labels instead of visual clutter; column headers replace static counters with **interactive filter dots** (clicking `● 2` filters that column to needs-you cards in place); the spend popover is a tight, column-width-bounded `2-column` grid (`<= 92 px` tall) that fits cleanly inside even the tightest bottom-card gap at `1440×900`; the card menu is **context-first**, placing the 1–2 actions relevant to *this card's current state* on rows 1–2 above move/edit; and the phone board brings the exact state-eyebrow hierarchy to `390 px` with calm dot-only inactive column tabs.

#### ASCII Wireframes — Direction 3

**Desktop Card — (a) Working**
```
┌──────────────────────────────────────────────────────────┐
│ ● Працює · Build · 4 хв                                 ⋯│
│ Оплата рахунків через webhook                            │
│ ✓ Plan → Build (2/4) · PR #412                      1.4M │
└──────────────────────────────────────────────────────────┘
  ▲ 7px green dot leads Line 1 (status + reason first)
```

**Desktop Card — (b) Paused (mid-committing — no active Build)**
```
┌──────────────────────────────────────────────────────────┐
│ ● Пауза · зупинено перед публікацією · 12 хв            ⋯│
│ Експорт звіту за квартал                                 │
│ ✓ Plan · ✓ Build (готово) · ○ Review                920K │
└──────────────────────────────────────────────────────────┘
  ▲ 7px muted dot; explicit pause wording, Build marked done
```

**Desktop Card — (c) Publishing & Queued for CPU**
```
┌──────────────────────────────────────────────────────────┐
│ ● Публікується · Build завершено · 1 хв                 ⋯│
│ Оновити парсер накладних                                 │
│ ✓ Plan · ✓ Build → публікація · PR #418             680K │
└──────────────────────────────────────────────────────────┘
  ▲ 7px teal dot; Builder done, publishing in progress

┌──────────────────────────────────────────────────────────┐
│ ● Черга CPU · чекає вільний слот · 3 хв                 ⋯│
│ Оновити парсер накладних                                 │
│ ✓ Plan · ✓ Build → черга CPU                        680K │
└──────────────────────────────────────────────────────────┘
  ▲ 7px muted dot; Builder done, waiting on CPU slot
```

**Desktop Card — (d) Waiting for the operator**
```
┌──────────────────────────────────────────────────────────┐
│ ● Чекає вас · Build поставив питання · 8 хв             ⋯│
│ Перевірка підпису запитів                                │
│ ✓ Plan · ! Build · PR #421                 [ Відповісти ]│
└──────────────────────────────────────────────────────────┘
  ▲ 7px amber dot + subtle amber top-left accent; one primary CTA
```

**Desktop Column Header (Wide ~460 px & Narrow Shelf ~232 px)**
```
Wide (~460 px):
┌──────────────────────────────────────────────────────────┐
│ У роботі  8              [● 2 чекають]  [● 4 працюють]  ⋯│
└──────────────────────────────────────────────────────────┘
  ▲ Clicking [● 2 чекають] filters this column in place

Narrow shelf (~232 px):
┌─────────────────────────────┐
│ Вхідні  5       ● 2   ● 1  ⋯│
└─────────────────────────────┘
  ▲ Dot + count buttons only (green / amber), hover gives label
```

**Spend Popover (Column-bounded, `min(252px, colWidth - 16px)`, max 92 px tall)**
```
┌──────────────────────────────────┐
│ Витрати · 1.4M                   │
│ Claude  1.1M (Opus 5.6)   ≈$2.80 │
│ Codex   300K (GPT-5.4)    ≈$0.45 │
│ API-ціни на 20 груд              │
└──────────────────────────────────┘
  ▲ Single compact line per provider (model inline in parens);
    <= 92px tall fits above lowest card without touching header
```

**Card Menu (`⋯`, 252 px wide — Context-first dynamic top rows)**
```
Example A — when card is Paused:
┌──────────────────────────────────┐
│ Відновити лінію                  │  ← state-specific top action
│ Відкрити етапи                   │
├──────────────────────────────────┤
│ [Вхідні|Робота|Чекає|Готово]     │
│ Сховати з дошки                H │
├──────────────────────────────────┤
│ Редагувати картку              › │  ← Rename, Desc, Priority,
└──────────────────────────────────┘    Hold, Links, Colour, Icon

Example B — when card Waits on operator:
┌──────────────────────────────────┐
│ Відповісти                       │  ← state-specific top action
│ Зняти позначку                   │
│ Повторити етап (вручну)          │
├──────────────────────────────────┤
│ [Вхідні|Робота|Чекає|Готово]     │
│ Сховати з дошки                H │
├──────────────────────────────────┤
│ Редагувати картку              › │
└──────────────────────────────────┘
```

**Phone Board (`390×844` — calm dot tabs + state-eyebrow cards)**
```
┌────────────────────────────────────────────┐
│ Вхідні ● │ У роботі 8 │ Очікують ● │ Готові│
│          │ ────────── │            │       │
├──────────┴────────────┴────────────┴───────┤
│ ── Чекають вас · 1 ─────────────────────── │
│ ┌────────────────────────────────────────┐ │
│ │ ● Чекає вас · питання Build · 8 хв     │ │
│ │ Перевірка підпису запитів              │ │
│ │ ✓ Plan · ! Build · PR #421       1.1M  │ │
│ │ [            Відповісти              ] │ │
│ └────────────────────────────────────────┘ │
│ ── Активні · 4 ─────────────────────────── │
│ ┌────────────────────────────────────────┐ │
│ │ ● Працює · Build · 4 хв                │ │
│ │ Оплата рахунків через webhook          │ │
│ │ ✓ Plan → Build (2/4) · PR #412   1.4M  │ │
│ └────────────────────────────────────────┘ │
│ ── Пауза й черга · 2 ───────────────────── │
│ ┌────────────────────────────────────────┐ │
│ │ ● Черга CPU · 3 хв                     │ │
│ │ Оновити парсер накладних               │ │
│ │ ✓ Plan · ✓ Build → черга CPU     680K  │ │
│ └────────────────────────────────────────┘ │
└────────────────────────────────────────────┘
```

#### Exact Label Texts — Direction 3

| Surface / Slot | Ukrainian (`uk`) | English (`en`) |
|---|---|---|
| Columns | `Вхідні`, `У роботі`, `Очікують`, `Готові` | `Inbox`, `In progress`, `Waiting`, `Done` |
| Column filter triggers | `{n} чекають`, `{n} працюють` | `{n} need you`, `{n} working` |
| Sub-band dividers | `Чекають вас`, `Активні`, `Пауза й черга`, `Без руху` | `Needs you`, `Active`, `Paused & queued`, `Idle` |
| Card eyebrow — working | `Працює · {stage} · {age}` | `Working · {stage} · {age}` |
| Card eyebrow — paused | `Пауза · {where} · {age}` | `Paused · {where} · {age}` |
| Card eyebrow — publishing | `Публікується · {stage} завершено · {age}` | `Publishing · {stage} done · {age}` |
| Card eyebrow — CPU queue | `Черга CPU · чекає вільний слот · {age}` | `CPU queue · waiting for slot · {age}` |
| Card eyebrow — needs you | `Чекає вас · {why} · {age}` | `Needs you · {why} · {age}` |
| Card eyebrow — quiet task | `Оновлено · {age}` / `Без агентів · {age}` | `Updated · {age}` / `No agents · {age}` |
| Primary action | `Відповісти` | `Answer` |
| Spend popover title & note | `Витрати · {total}` / `API-ціни на {date}` | `Spend · {total}` / `API prices {date}` |
| Card menu items | `Відновити лінію`, `Пауза лінії`, `Відкрити етапи`, `Зняти позначку`, `Повторити етап (вручну)`, `Сховати з дошки`, `Редагувати картку` | `Resume lane`, `Pause lane`, `Open stages`, `Stop flagging`, `Retry stage (manual)`, `Hide from board`, `Edit card` |

#### Functions Dropped or Moved — Direction 3

| Function today | Action | Where it goes & why |
|---|---|---|
| Card header icon, `⌄`, `×` | **Dropped from card face** | Only `⋯` sits at top-right of the eyebrow; clicking the card expands it. |
| Column `Pin`, `Widen`, dwell auto-widen | **Dropped / Moved** | Dwell auto-widen removed (stops layout jumps); manual widen lives in column `⋯`. |
| Separate `stopped` and `no-reason` header counters | **Moved** | Replaced by explicit in-column `Пауза й черга` and `Без руху` sub-band dividers with counts. |
| Per-model multi-line rows in spend popover | **Condensed** | Top model per provider prints inline (`1.1M (Opus 5.6)`); full multi-model table opens inside expanded card when needed — cutting popover height below `92 px`. |
| Card menu static icon grid & permanent Priority row | **Moved** | Moves into `Редагувати картку ›` so the top of `⋯` adapts immediately to what this card needs right now. |
| Phone inactive-tab numeric counters + `NeedBadge` pills | **Dropped** | Inactive phone tabs show only a `6 px` amber/green dot (total count shows on the active tab); eliminates 390 px tab overcrowding. |

#### Risks — Direction 3
- **Sub-band dividers add vertical height:** In a column with 1 card in each of 4 bands, band headers take ~96 px of vertical space; omit any band header that has 0 cards, and omit band headers altogether when a column holds only 1 band.
- **Muscle memory in dynamic menus:** Changing the top 1–2 rows of `⋯` based on state speeds up triage but slightly reduces fixed-position muscle memory; keep the status bar and `Hide` in stable positions below the first hairline.
- **Long Ukrainian eyebrows on 232 px shelves:** Eyebrow strings like `Пауза · зупинено перед публікацією · 12 хв` will wrap or truncate at `232 px`; keep narrow-shelf eyebrows to `{state} · {age}` (`Пауза · 12 хв`) and show the detail on the footer line.

---

### Direction 4: Compact Console (*Компактна консоль*)

**Thesis:** Compact Console is built for the operator who has 10 parallel lanes running and wants to see **all 10 in one glance without scrolling**. It replaces tall 120 px cards with crisp, 2-line tabular rows (`58–66 px` tall) that pair `--font-sans` task titles with `--font-mono` numeric telemetry (`2/4 Build`, `4 хв`, `1.4M`, `#412`). Column headers slim down to `32 px` IDE-style bars; the spend popover becomes a tight monospace receipt (`<= 86 px` tall) with aligned numeric columns; the card menu strips out decorative appearance chrome (task colour swatches and custom task icons) in favour of a fast, flat 3-group keyboard menu; and the phone board abandons heavy shadowed cards with 12 px gaps in favour of hairline-separated full-width console rows that show 8–9 tasks per `390×844` screen.

#### ASCII Wireframes — Direction 4

**Desktop Card — (a) Working**
```
┌──────────────────────────────────────────────────────────┐
│ ● Оплата рахунків через webhook                  #412   ⋯│
│   Працює · 2/4 Build                        4 хв · 1.4M  │
└──────────────────────────────────────────────────────────┘
  ▲ 6px green dot; ~58px total height; monospace numbers
```

**Desktop Card — (b) Paused (mid-committing — no active Build)**
```
┌──────────────────────────────────────────────────────────┐
│ ● Експорт звіту за квартал                              ⋯│
│   Пауза · після Build (2/4)                12 хв · 920K  │
└──────────────────────────────────────────────────────────┘
  ▲ 6px muted dot; Build NOT active; plain monospace step
```

**Desktop Card — (c) Publishing & Queued for CPU**
```
┌──────────────────────────────────────────────────────────┐
│ ● Оновити парсер накладних                       #418   ⋯│
│   Публікується · Build ✓                    1 хв · 680K  │
└──────────────────────────────────────────────────────────┘
  ▲ 6px teal dot; Builder explicitly marked ✓

┌──────────────────────────────────────────────────────────┐
│ ● Оновити парсер накладних                              ⋯│
│   Черга CPU · Build ✓                       3 хв · 680K  │
└──────────────────────────────────────────────────────────┘
  ▲ 6px muted dot; Builder explicitly marked ✓
```

**Desktop Card — (d) Waiting for the operator**
```
┌──────────────────────────────────────────────────────────┐
│ ● Перевірка підпису запитів              [ Відповісти ] ⋯│
│   Чекає вас · питання Build · #421          8 хв · 1.1M  │
└──────────────────────────────────────────────────────────┘
  ▲ 6px amber dot; compact filled [Відповісти] on line 1
```

**Desktop Column Header (Wide ~460 px & Narrow Shelf ~232 px — 32 px slim bar)**
```
Wide (~460 px):
│ У РОБОТІ  8               ● 4 працюють   ● 2 чекають    ⋯│
────────────────────────────────────────────────────────────

Narrow shelf (~232 px):
│ ВХІДНІ  5                        ● 1   ● 2              ⋯│
────────────────────────────────────────────────────────────
```

**Spend Popover (Monospace receipt, 268 px wide, <= 86 px tall, opens above/below cost)**
```
┌─────────────────────────────────────┐
│ ВИТРАТИ                       1.4M  │
│ Claude   1.1M  ≈$2.80  Opus 5.6     │
│ Codex    300K  ≈$0.45  GPT-5.4      │
│ API-ціни · 20 груд                  │
└─────────────────────────────────────┘
```

**Card Menu (`⋯`, 244 px wide — Flat 3-group keyboard menu, drops colour & icon)**
```
┌────────────────────────────────┐
│ [Вхідні|Робота|Чекає|Готово]   │
├────────────────────────────────┤
│ Пауза лінії                  P │
│ Етапи лінії                    │
│ Повторити етап   (if stopped)  │
│ Причина очікування             │
├────────────────────────────────┤
│ Перейменувати                ↵ │
│ Опис задачі                  E │
│ Пріоритет: [Вис | Звич | Низ]  │
│ Прикріпити PR                  │
│ Сховати з дошки              H │
└────────────────────────────────┘
```

**Phone Board (`390×844` — slim 4-tab bar + hairline-separated console rows)**
```
┌────────────────────────────────────────────┐
│ Вхідні 5 │ У роботі 8 │ Очікують 2│ Готові │
├──────────┴────────────┴───────────┴────────┤
│ ● Перевірка підпису запитів          #421  │
│   Чекає вас · питання Build   8 хв · 1.1M  │
│   [             Відповісти              ]  │
├────────────────────────────────────────────┤
│ ● Оплата рахунків через webhook      #412  │
│   Працює · 2/4 Build          4 хв · 1.4M  │
├────────────────────────────────────────────┤
│ ● Експорт звіту за квартал                 │
│   Пауза · Build ✓            12 хв · 920K  │
├────────────────────────────────────────────┤
│ ● Оновити парсер накладних           #418  │
│   Черга CPU · Build ✓         3 хв · 680K  │
├────────────────────────────────────────────┤
│ ● Перевірити міграцію схеми                │
│   Активність · 1 хв                  210K  │
└────────────────────────────────────────────┘
```

#### Exact Label Texts — Direction 4

| Surface / Slot | Ukrainian (`uk`) | English (`en`) |
|---|---|---|
| Columns | `Вхідні`, `У роботі`, `Очікують`, `Готові` | `Inbox`, `In progress`, `Waiting`, `Done` |
| Column telemetry | `{n} працюють`, `{n} чекають` | `{n} active`, `{n} waiting` |
| Card state — working | `Працює · {step} {stage}` | `Working · {step} {stage}` |
| Card state — paused | `Пауза · після {stage} ({step})` | `Paused · after {stage} ({step})` |
| Card state — publishing | `Публікується · {stage} ✓` | `Publishing · {stage} ✓` |
| Card state — CPU queue | `Черга CPU · {stage} ✓` | `CPU queue · {stage} ✓` |
| Card state — needs you | `Чекає вас · {why}` | `Needs you · {why}` |
| Card state — quiet | `Активність · {age}` / `Оновлено · {age}` | `Activity · {age}` / `Updated · {age}` |
| Primary action | `Відповісти` | `Answer` |
| Spend popover title & note | `Витрати` / `API-ціни · {date}` | `Spend` / `API prices · {date}` |
| Card menu items | `Пауза лінії`, `Відновити лінію`, `Етапи лінії`, `Повторити етап`, `Причина очікування`, `Перейменувати`, `Опис задачі`, `Пріоритет`, `Прикріпити PR`, `Сховати з дошки` | `Pause lane`, `Resume lane`, `Lane stages`, `Retry stage`, `Waiting reason`, `Rename`, `Description`, `Priority`, `Attach PR`, `Hide from board` |

#### Functions Dropped or Moved — Direction 4

| Function today | Action | Where it goes & why |
|---|---|---|
| Task colour labels (9 swatches) & custom task icons | **Dropped** | Visual decoration that competes with semantic status dots when 10 lanes run in parallel; removing both eliminates colour-vs-warning confusion and trims menu & card chrome. |
| Full multi-stage pill chain on closed cards | **Simplified** | Collapsed to `2/4 Build` (clickable to open the active stage directly); full stage graph opens on card expand or `Етапи лінії`. |
| Progress capsule bar on card face | **Moved** | Moves into the status dot's hover popover (`Оцінка ≈60%`). |
| Card header `⌄` and `×`, column `Pin` and `Maximize` | **Dropped / Moved** | Click row to expand; Hide via `⋯` / `H`; column width balanced automatically (or toggle wide in column `⋯`). |
| Card menu icon grid, accordions, Appearance section | **Dropped** | Flat 3-group keyboard menu, max ~290 px tall with zero hidden probe DOM. |
| Phone card shadows, 12 px gaps, `NeedBadge`, side `✓`, 5th tab | **Dropped / Moved** | Full-width hairline rows increase visible tasks per phone screen from ~4 to ~8; Dismiss lives in long-press sheet. |

#### Risks — Direction 4
- **Loss of multi-stage glanceability:** Replacing `Plan → Build → Review → Publish` with `2/4 Build` saves height, but makes it harder to tell at a glance whether `Review` has already failed once (`↺ 1/2`) unless a compact `↺1` suffix is appended on retry rounds.
- **Dropping colours and icons:** Some operators use colour labels to visually group related tasks across columns; this must be highlighted explicitly as a deliberate cut for the operator to approve or veto.
- **Line-1 button crowding on narrow 232 px shelves:** Putting `[Відповісти]` on line 1 beside the title works at `460 px`, but on a `232 px` shelf it must drop to line 3 so the title keeps readable width.

---

### Direction 5: Split Focus (*Фокус і потік*)

**Thesis:** Today's board cards fail visually largely because one narrow `240–460 px` column tries to be both a scanning board and a 15-section detail page. Split Focus makes every card on the board **permanently uniform and non-expanding** — always showing the exact four scan signals (title, `7 px` status dot + truthful state + age, quiet stage trace, token cost + PR) — while clicking any card opens a clean **right-side Task Inspector** (matching how tapping a phone card pushes the Task screen, so desktop and phone share one interaction model). Because cards never explode vertically inside columns, column headers drop all widen/pin machinery and stay quietly balanced; the spend popover shrinks to a tiny 2-row peek (`<= 76 px`, full breakdown lives in the Inspector); and the card menu shrinks to a minimal 6-item triage list with zero subpages or accordions.

#### ASCII Wireframes — Direction 5

**Desktop Card — (a) Working**
```
┌──────────────────────────────────────────────────────────┐
│ Оплата рахунків через webhook                    #412   ⋯│
│ ● Працює · Build · 4 хв                             1.4M │
│   Plan → [Build] → Review                                │
└──────────────────────────────────────────────────────────┘
  ▲ Uniform 3-line card; never expands in-column
```

**Desktop Card — (b) Paused (mid-committing — no active Build)**
```
┌──────────────────────────────────────────────────────────┐
│ Експорт звіту за квартал                                ⋯│
│ ● Пауза · коміт Build · 12 хв                       920K │
│   ✓ Plan → ✓ Build → Review                              │
└──────────────────────────────────────────────────────────┘
  ▲ 7px muted dot; Build marked ✓, never highlighted
```

**Desktop Card — (c) Publishing & Queued for CPU**
```
┌──────────────────────────────────────────────────────────┐
│ Оновити парсер накладних                         #418   ⋯│
│ ● Публікується · 1 хв                               680K │
│   ✓ Plan → ✓ Build → публікація                          │
└──────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────┐
│ Оновити парсер накладних                                ⋯│
│ ● Черга CPU · 3 хв                                  680K │
│   ✓ Plan → ✓ Build → черга CPU                           │
└──────────────────────────────────────────────────────────┘
```

**Desktop Card — (d) Waiting for the operator**
```
┌──────────────────────────────────────────────────────────┐
│ Перевірка підпису запитів                        #421   ⋯│
│ ● Чекає вас · питання Build · 8 хв                  1.1M │
│   ✓ Plan → ! Build → Review                [ Відповісти ]│
└──────────────────────────────────────────────────────────┘
```

**Desktop Column Header (Balanced columns — no Pin or Widen)**
```
Wide / Balanced (~330 px):
┌─────────────────────────────────────────┐
│ У роботі  8              ● 4   ● 2     ⋯│
└─────────────────────────────────────────┘
  ▲ Clicking ● 2 scrolls straight to next needs-you card

Narrow (~232 px):
┌─────────────────────────────┐
│ Вхідні  5          ● 1  ● 2⋯│
└─────────────────────────────┘
```

**Spend Popover (Minimal 2-row peek, 232 px wide, <= 76 px tall; full breakdown in Inspector)**
```
┌──────────────────────────────┐
│ Claude   1.1M        ≈$2.80  │
│ Codex    300K        ≈$0.45  │
│ API-оцінка · деталі в картці │
└──────────────────────────────┘
```

**Card Menu (`⋯`, 224 px wide, ~180 px tall — Zero nesting, zero accordions)**
```
┌────────────────────────────┐
│ [Вхідні|Робота|Чекає|Готов]│
├────────────────────────────┤
│ Пауза лінії                │
│ Причина очікування         │
│ Пріоритет: [Вис|Звич|Низ]  │
│ Зняти позначку (if flagged)│
├────────────────────────────┤
│ Сховати з дошки          H │
└────────────────────────────┘
```

**Phone Board (`390×844` — exact same 3-line anatomy as desktop)**
```
┌────────────────────────────────────────────┐
│ Вхідні 5 │ У роботі 8 │ Очікують 2│ Готові │
│  ●1 ●2   │   ●4 ●2    │           │        │
├──────────┴────────────┴───────────┴────────┤
│ ┌────────────────────────────────────────┐ │
│ │ Перевірка підпису запитів        #421  │ │
│ │ ● Чекає вас · питання Build · 8 хв     │ │
│ │   ✓ Plan → ! Build → Review      1.1M  │ │
│ │   [           Відповісти            ]  │ │
│ └────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────┐ │
│ │ Оплата рахунків через webhook    #412  │ │
│ │ ● Працює · Build · 4 хв                │ │
│ │   Plan → [Build] → Review        1.4M  │ │
│ └────────────────────────────────────────┘ │
└────────────────────────────────────────────┘
```

#### Exact Label Texts — Direction 5

| Surface / Slot | Ukrainian (`uk`) | English (`en`) |
|---|---|---|
| Columns | `Вхідні`, `У роботі`, `Очікують`, `Готові` | `Inbox`, `In progress`, `Waiting`, `Done` |
| Card state — working | `Працює · {stage} · {age}` | `Working · {stage} · {age}` |
| Card state — paused | `Пауза · {where} · {age}` | `Paused · {where} · {age}` |
| Card state — publishing | `Публікується · {age}` | `Publishing · {age}` |
| Card state — CPU queue | `Черга CPU · {age}` | `CPU queue · {age}` |
| Card state — needs you | `Чекає вас · {why} · {age}` | `Needs you · {why} · {age}` |
| Card state — quiet | `Оновлено · {age}` | `Updated · {age}` |
| Primary action | `Відповісти` | `Answer` |
| Spend popover note | `API-оцінка · деталі в картці` | `API estimate · full breakdown in card` |
| Card menu items | `Пауза лінії`, `Відновити лінію`, `Причина очікування`, `Пріоритет`, `Зняти позначку`, `Сховати з дошки` | `Pause lane`, `Resume lane`, `Waiting reason`, `Priority`, `Stop flagging`, `Hide from board` |

#### Functions Dropped or Moved — Direction 5

| Function today | Action | Where it goes & why |
|---|---|---|
| In-column card expansion (`⌄` + 15 stacked blocks) | **Moved** | Clicking any card opens a desktop Task Inspector drawer (mirroring phone's Task screen), keeping all 4 columns uniform and calm. |
| Column `Pin`, `Widen/Narrow`, hover dwell | **Dropped** | No longer needed once columns never hold expanded multi-block cards. |
| Rename, Description, Details, Colour, Icon, Links in `⋯` | **Moved** | All editing moves into the Task Inspector header so `⋯` stays a 6-item triage menu. |
| Per-model lines in spend popover | **Moved** | Moves to the Task Inspector spend section; board popover stays a tiny 2-row peek. |
| Phone `NeedBadge`, side `✓`, 5th Timeline tab | **Dropped / Moved** | Replaced by `7 px` dot + state line; Dismiss in long-press sheet; Timeline in header overflow. |

#### Risks — Direction 5
- **Introduces a 6th desktop surface (Task Inspector):** Opening a right-side Inspector drawer on desktop is an architectural change outside the 5 surfaces scoped in this prototype lane, and interacts with the existing floating Agent Window and side-docked Orchestrator seat.
- **No side-by-side comparison of two expanded cards:** An operator who likes opening two cards simultaneously in `In progress` to compare chronologies loses that capability when only one Inspector drawer can be open at a time.

---

## Part 3 — Comparison Matrix and Recommended Top 3

### 3.1 Cross-Direction Comparison

| Dimension | 1. Signal Ledger | 2. Stage Rail | 3. Attention Triage | 4. Compact Console | 5. Split Focus |
|---|---|---|---|---|---|
| **Card visual anchor** | Two-band ledger (title+telemetry / state+trace) | 16 px left dot gutter + connected stage rail | State eyebrow FIRST, title SECOND | Dense 2-line tabular console row | Uniform 3-line summary card |
| **Vertical density (1440×900)** | Medium (~76 px/card) | Medium (~88 px/card) | Adaptive (~74–104 px) | High (~58 px/card, 10+ lanes visible) | Uniform (~80 px/card) |
| **Column header** | Two-tier text telemetry + `⋯` | 2 px proportional activity bar + `⋯` | Clickable dot-filter counters + `⋯` | Slim 32 px IDE bar + `⋯` | Quiet title + jump-to-next dot + `⋯` |
| **Spend popover geometry** | Fixed 240 px tabular popover | **Card-docked flush flap** (0 overlap) | Column-bounded compact 2-col (`<= 92 px`) | Monospace 1-line-per-provider receipt (`<= 86 px`) | Tiny 2-row peek (full table in drawer) |
| **Card menu architecture** | Flat ops list + `Configure ›` | **Two-tab (`Run \| Task`)**, zero drill-down | **Context-first dynamic top rows** + `Edit ›` | Flat 3-group keyboard menu (no colour/icon) | Minimal 6-item triage list |
| **Phone board model** | 4 tabs + two-band cards | 4 activity-bar tabs + rail cards | 4 calm dot-tabs + banded eyebrow cards | 4 slim tabs + hairline list rows (8–9 visible) | 4 tabs + uniform cards → Task screen |
| **Self-contained in 5 scoped surfaces?** | Yes | Yes | Yes | Yes | No (requires new desktop Inspector) |

### 3.2 Recommended Top 3 for Numbered Prototypes

We recommend building **Directions 2, 3, and 4** as **Variants 1, 2, and 3** in the prototype stage. Together they give the operator three genuinely different structural philosophies — all 100% self-contained inside the five scoped surfaces, with zero overlap in card anatomy, column header, spend popover, card menu, or phone layout:

1. **Prototype Variant 1 → Direction 2: Stage Rail (*Рейка етапів*)**
   - **Why include:** Represents the **pipeline-first** model. Solves the spend-popover overlap bug permanently with a card-docked flush flap, introduces the `2 px` proportional activity-bar column header (works cleanly at every width down to `220 px`), and tests a zero-drill-down two-tab card menu (`Керування | Картка` / `Run | Task`).
2. **Prototype Variant 2 → Direction 3: Attention Triage (*Тріаж уваги*)**
   - **Why include:** Represents the **decision- and urgency-first** model. Directly tests leading with status and reason *above* the title, interactive filter-by-dot column headers, in-column urgency sub-bands, and a state-adaptive context-first card menu that surfaces the exact right action on row 1.
3. **Prototype Variant 3 → Direction 4: Compact Console (*Компактна консоль*)**
   - **Why include:** Represents the **high-density power-operator** model. Tests fitting 10+ parallel lanes on one `1440×900` screen and 8–9 rows on a `390×844` phone, pairs sans titles with monospace telemetry, tests a `32 px` slim column header and monospace receipt spend popover, and explicitly tests whether dropping decorative colour/icon chrome makes the board dramatically calmer.

**Why Directions 1 and 5 were not selected for the top 3:**
- **Direction 1 (Signal Ledger)** is clean and safe, but structurally sits halfway between Directions 3 and 4; replacing it with Direction 4 gives the operator a much sharper density contrast.
- **Direction 5 (Split Focus)** depends on introducing a 6th desktop surface (a right-side Task Inspector drawer) that collides with the existing floating Agent Window and side-docked Orchestrator seat, making it riskier to judge inside a 5-surface prototype lane.

### 3.3 Hand-Off Checklist for the Prototype Stage

For each of the 3 prototypes (`Варіант 1 / 3`..`3 / 3`, `Variant 1 / 3`..`3 / 3`), render and assert in the existing browser driver:
- **Viewports:** `1440×900` (desktop wide + narrow shelves), intermediate `1024×768`, and `390×844` (phone).
- **Themes & Locales:** Dark and light; Ukrainian (`uk`) and English (`en`).
- **Required card states in fixtures:** (1) genuinely working `Build` stage, (2) lane paused during `committing` (must show pause and zero active `Build` or green dot), (3) finished builder publishing result, (4) finished builder waiting in CPU queue, (5) waiting for operator (`Answer` / `Відповісти` filled brand CTA), (6) quiet task with recent activity (phone must never render bare `1m` alone on a line), (7) Overview empty column beside an active column (must show column-specific empty copy).
- **Geometry checks (from text ranges):** Spend popover on the lowest visible card at `1440×900` never overlaps the column header `⋯` button and does not scroll the board; card menu stays within viewport height with zero scroll; no clipped or overlapping text on tabs, column headers, or cards at `390×844` in Ukrainian.

---

## Part 4 — Deferred — Not Currently Justified

The following ideas were evaluated during design and explicitly deferred out of this lane:

- **Desktop right-side Task Inspector drawer (from Direction 5):** Would require designing interaction rules with the floating Agent Window, the side-docked Orchestrator seat, and the Stages sheet — outside the five surfaces scoped for this prototype round. Revisit only if the operator rejects inline card expansion in the prototype review.
- **Left sidebar, Overview header/filters, conversation feed, phone composer/attachments, and relay settings:** Tracked in separate sibling rewrite lanes per the 2026-12-21 scope form.
- **Live per-second streaming token counter on cards:** Adds noisy churn across 10 parallel lanes without helping triage; periodic batched spend updates remain sufficient.
- **Custom per-column sort orders and multi-card batch selection:** Not requested; existing column order (needs-you first, then recent activity) and column-level bulk hide cover current volume.
- **Reworking pipeline-own and stage-own menus:** Kept unchanged per earlier operator choice (`compact-card-menu.md`).
