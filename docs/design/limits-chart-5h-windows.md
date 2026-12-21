# Weekly limits chart: 5-hour windows as a grid

## Originating requirement

On 2026-12-10, at about 15:35 UTC, the operator asked through the project seat for these changes to the weekly limits chart (paraphrased from the board task):

- Show the 5-hour windows on the weekly chart as a grid.
- Hovering a grid line shows where its window lies, when it ends and how much of it was used.
- A window starts at the first request, so it slides with usage. Build it from the observed reset moments.
- Mark the moment a limit was hit.
- Show plainly where there is no data.
- Reuse the existing chart and controls. Add new chrome only when it is needed. Status is a dot with a short popover and never a wide text pill.
- Text in Ukrainian and English.

In the same message the operator asked whether the charts are right. A Claude account showed «71% left» on its 5-hour line with no limit-hit sign, while the seat moved off that account at 13:11 UTC onto an account whose weekly limit was used up. The account choice is the subject of lane aff29abb. This document answers only whether the chart shows the right numbers.

Process constraints from the brief: Claude writes the design, and the variants are numbered. Rendered evidence comes from the existing browser drivers in a later Legatus window. This stage ran no tests, build or browser.

## 1. Are the charts right?

**Yes, for what they draw.** The «71% left» matches the stored observation, and no limit was hit on that account. The chart cannot show past 5-hour windows or past hits because no reset moment is stored with a reading. The data contract in §3 fixes that gap.

The evidence comes from a read of the durable observation (`account_limits`, read at 15:27 UTC) and a read-only query of the `limits_history` rows in `state.sqlite` at about 15:30 UTC. The account the question named is called account A (Claude Max) below, and the account the seat moved to is called account B (Claude Max).

| Fact | account_limits | Stored history (`limits_history`) |
|---|---|---|
| A, 5h window | usedPercent 29, resetsAt 17:00:01Z, observedAt 15:26:01Z | 100% left at 12:02Z, then falling to 71% left at 15:18Z and 15:23Z |
| A, 5h window bounds | [12:00:01Z, 17:00:01Z) = resetsAt − 5h | remaining rose from 70 to 100 between 11:57Z and 12:02Z |
| A, at 13:11Z | none (latest only) | 5h: 93% left at 13:08Z, 91% left at 13:13Z. Week: 93% left |
| A, lowest 5h level in retention (12-09 10:44Z to 12-10 15:28Z) | none | 70% left at 11:52Z (previous window). It never reached 0 |
| A, week | usedPercent 9, resetsAt 12-17 03:00Z | rose from 94 to 100 at 03:00Z on 12-10 (the weekly reset, matching resetsAt − 7d). 90% left at 15:28Z |
| B, week | usedPercent 100, resetsAt 12-10 22:00Z | 0% left in every reading from 12-09 00:02Z to 12-10 15:22Z |

What this shows:

- 100 − 29 = 71. The «71% left» is the observed session usedPercent, and its window is [12:00:01Z, 17:00:01Z).
- No sign was correct. Account A was at 91–93% of its 5-hour window and 93% of its week at 13:11Z. It never hit a limit in the stored range.
- The chart shows account B's week correctly as exhausted. The move from A to B at 13:11Z was an account-selection decision, so the chart did not cause it. That decision belongs to lane aff29abb.
- The current chart has two gaps, which this design closes:
  1. A stored reading holds only `{t, remaining}` (`src/lib/limitsHistoryStore.ts:363`). Every one of account A's 208 stored samples in retention has only those two keys. Past window bounds can therefore be guessed only from jumps in the level, and that guess fails. The reset at about 07:00Z on 12-10 raised the level by only 4 points (96 to 100), so jump detection misses it.
  2. The 5h tab draws only the current window (`buildSeries` drops samples before `windowStart`, `src/lib/burndown.ts:130`). No surface shows past windows or past hits.
- Only account A reports a 5-hour window. The other three Claude accounts stored their last session reading on 10-31, and every Codex account stored only weekly readings today. For those accounts the grid has nothing to draw, and §5.4 says so in one line.

## 2. Current code

- Chart: `BurndownChart` in `src/components/BurndownPanel.tsx:74`. It is an SVG with a 320×150 view box, plot padding l4 r4 t8 b4 and a 12-unit level inset (`LEVEL_INSET`, line 22). The x range is the weekly window `[windowStart, resetsAt]` (lines 76–77). Known runs are solid, estimated spans are dashed, and a now marker is drawn. The legend is a row of `LegendKey`s, and the readout is `[data-burndown-readout]` (line 334). The panel is a dialog of at most 430 px beside the rail, or a bottom sheet on the phone.
- Payload: `GET /api/limits/history?engine=&account=` (`src/app/api/limits/history/route.ts`) returns `BurndownPayload` with an `EngineBurndown { session, weekly }` of `BurndownSeries` (`src/lib/types.ts:788`).
- Assembly: `buildEngineBurndown` (`src/lib/limits.ts:1426`) merges forward history (`historySamples`, `src/lib/limitsHistoryStore.ts:291`), Codex transcript backfill (`collectCodexRateLimitSeries`, `src/lib/limits.ts:1345`) and the live window. Non-active accounts read the registry's latest `quotaObservation` (`src/lib/limits.ts:1495`). That observation holds one row per account with no history, and it is what `account_limits` returns.
- Write: `recordLimitSamples` (`src/lib/limitsHistoryStore.ts:356`) writes one `{t, remaining}` per window per account every 5 minutes or more (`MIN_GAP_S`, line 39). It keeps 8 days (`RETENTION_S`, line 37) in day rows `series:<engine>|<account>|<window>:<day>`. Codex records only live-probe windows (`recordable`). A null window records nothing.
- Reset moments exist upstream. Claude windows carry `resets_at` (`oauthWindow`, `src/lib/limits.ts:706`). Codex events carry `resets_at` or `resets_in_seconds` (`codexWindow`). Today both are dropped at the write.
- Provider limit events: Codex transcripts carry `codex_error_info: usage_limit` lines, which `lastRateLimits` reads for the newest one only (`src/lib/limits.ts:1199`). The series collector skips them (line 1360 reads only `rate_limits` lines). Claude has no stored provider limit event.
- Gap threshold: `GAP_S` = 20 minutes (`src/lib/burndown.ts:100`, from `LIMITS_FRESHNESS_S`).
- Popover primitive: `TooltipBubble` (`src/components/TooltipBubble.tsx`), already used by `AccountStatusDot`. Countdown: `formatResetEta` (`src/components/rateLimit.ts:39`).

## 3. Data contract

### 3.1 Stored sample (additive, no migration)

```ts
/** A limits_history sample. `resetsAt` is new: the provider's reset moment for
    the window this reading belongs to, Unix seconds. Written only when finite;
    rows written before this change simply lack it. */
interface StoredLimitSample { t: number; remaining: number; resetsAt?: number }
```

- Writer: `recordLimitSamples` adds `resetsAt: Math.round(win.resetsAt)` when `Number.isFinite(win.resetsAt)`, for both windows and both engines. Nothing else changes. Same-gap skipping, retention and the cap stay as they are. The added field costs about 22 bytes per sample, which is about 10 KB more for a full day row.
- Reader: `isSample` and `samplesOf` keep `resetsAt` only when it is a finite number and drop it otherwise. `mergedSamples` (rollback merge) already keeps whole objects.
- The API `LimitSample` stays `{t, remaining}`. `mergeSamples` keeps dropping extra fields, so the curve payload does not grow.
- Codex backfill: `collectCodexRateLimitSeries` puts `resetsAt` on each session and weekly sample. It also returns `limitEvents: number[]`, the times of owned `usage_limit` lines under the same custody check (`owns`). This needs the line filter to accept `"usage_limit` as `lastRateLimits` already does. The files are already read in full, so no extra I/O is needed.

### 3.2 Payload (additive)

```ts
type LimitHitSource = "reading" | "provider-event";

/** The earliest moment a limit was seen as hit, and every source that says so. */
interface LimitHit { at: number; sources: LimitHitSource[] }

interface FiveHourWindow {
  start: number;          // end − windowSeconds (nominal)
  end: number;            // the provider's resetsAt for this window
  endedAt: number;        // = end, or earlier when the next window began before it
  usedPercent: number;    // highest usedPercent among readings carrying this resetsAt, 0..100
  firstReadingAt: number; // first and last reading carrying this resetsAt
  lastReadingAt: number;
  readings: number;
  hit: LimitHit | null;
}

interface FiveHourGrid {
  windowSeconds: number;           // 18000, or the length a Codex window declared
  windows: FiveHourWindow[];       // oldest first, intersecting [weekly.windowStart, min(now, weekly.resetsAt)]
  noData: { from: number; to: number; reason: "no-readings" | "no-reset-moment" }[];
}

interface BurndownSeries {
  // … existing fields …
  /** Weekly series only. Absent: an older server or a stored-only read.
      null: the account reported no 5-hour window inside this week. */
  fiveHour?: FiveHourGrid | null;
  /** Weekly series only: weekly limit hits inside this window. */
  hits?: LimitHit[];
}
```

Any time inside the weekly span that is covered by neither a window nor a `noData` span was observed with no 5-hour window open, which is the idle state. The client derives it, and the payload does not list it.

`readAccountBurndown(..., { transcriptBackfill: false })` serves the row sparklines (`AccountSparkline` fetches `backfill=stored`). It computes no grid, so a sparkline poll costs nothing new.

## 4. Reconstruction (`fiveHourGrid`, a pure function in `src/lib/burndown.ts`)

Inputs: the raw session samples with `resetsAt` (forward history merged with Codex backfill, deduplicated by `t`), the weekly samples (their times are the account's read times), the Codex limit events, the weekly span `[from, to]`, `windowSeconds` and `now`.

1. **Read timeline.** Take the union of session and weekly sample times. A tick that read the account writes both windows in one transaction, so a tick with a weekly reading and no session reading proves that the provider reported no 5-hour window then. That counts as observed and idle, and it is not missing data.
2. **Ownership.** A session sample with `resetsAt > t` is a reading of the window that ends at `resetsAt`. A sample with `resetsAt ≤ t` (the provider still reporting an ended window) is a read with no open window, which is idle. A sample with no `resetsAt` is a read with no reset moment.
3. **Clustering.** Walk the samples in time order. A sample joins an existing window when its `resetsAt` lies within `RESET_JITTER_S = 120` seconds of that window's `end`, even if another window came between, because forward and backfill readings interleave. Otherwise it opens a new window. The window keeps the latest `resetsAt` its readings carried. Claude's 1-second rounding and Codex's `resets_in_seconds` drift stay far inside 120 seconds, and two real windows always differ by hours.
4. **Window values.** `start = end − windowSeconds`. `usedPercent` is the largest `100 − remaining` among the window's readings, which equals the last reading because usage only grows inside a window. `firstReadingAt`, `lastReadingAt` and `readings` come from the same readings.
5. **Overlap after a reset.** Sort windows by `end`. When the next window's `start` is earlier than this window's `end`, this window ended early, for example after a reset credit or a provider reset. In that case `endedAt = max(next.start, lastReadingAt)`, which is never later than `end`. If the next window's start is earlier than this window's `lastReadingAt`, the next window is drawn from `endedAt`. Drawing uses `[max(start, previous.endedAt), endedAt)`, so columns never overlap.
6. **No data.** Find every stretch of the read timeline longer than `GAP_S` (20 minutes) inside `[from, min(now, to)]`. That includes the lead from `from` to the first read and the tail from the last read to `now`. Each stretch becomes `noData { reason: "no-readings" }`. A stretch of reads where every session sample lacks `resetsAt` becomes `noData { reason: "no-reset-moment" }`, ending at the next read; with no read after it, it holds through `min(now, to)` unless an unread tail takes over, so a single such reading still leaves its span; this is the history written before this change, and it ages out within 8 days. A known window can lie partly inside a no-data span. Its bounds still draw, because `resetsAt` fixes them. No window is ever invented inside a no-data span, so the windows nobody observed stay unknown and the span is hatched.
7. **Hits.**
   - *Reading:* the first reading of a window with `remaining ≤ 0` (usedPercent ≥ 100) gives `{at, sources: ["reading"]}` on that window. For the weekly window, the first reading in each run of `remaining ≤ 0` adds an entry to `hits`.
   - *Provider event* (Codex `usage_limit`): the event does not say which window refused. It is attached to the 5-hour window containing `at` when that window's last reading at or before `at` (one of the readings clustering assigned to it, never an expired reading whose reset lies near its end) has a usedPercent no lower than the weekly reading at the same moment. This is the rule `governingWindow` uses (`src/lib/limits.ts:1227`). Otherwise it goes to the weekly `hits`. When a reading and an event both mark the same window, `at` is the earlier of the two and both sources are listed. Only observations count as readings: a refusal projected onto the live reading (the governing window set to 100% at the refusal) is left out of the grid and its hits, so it never adds `reading` to the refusal; the curve keeps drawing what the footer shows.
8. **Reported.** If no session sample in the span carries a reset moment, and the live snapshot has no session window, `fiveHour = null`. If session samples exist but none carries `resetsAt`, the result is a grid with one `no-reset-moment` span. The chart then says when reset moments start being recorded, so it does not claim the plan has no 5-hour window.

Per-request cost: a single pass over at most 4,000 stored samples plus the backfill. It runs once per panel open (one fetch per mount, `BurndownPanel.tsx:193`) and never per tick. No speed claim is made.

## 5. The chart

### 5.1 Shared by all variants

- **Selection.** Moving the pointer over the plot, a tap, or a drag on touch selects the window, no-data span or idle span under the x position. The selection target is the whole 150-px-high plot, so it meets the 44-px floor. Columns are half-open, so the stretch after a boundary owns it, with one exception: in variant 1 a pointer within 1.5 px of a drawn line selects the window that draws it, and an end line opens the window that ends there, including past the running window's end. Idle stretches stay selectable however short they are, down to `RESET_JITTER_S` (120 s), below which they lie inside the uncertainty of the window bounds beside them. The plot gets `tabIndex=0` with the aria-label «5-hour windows, arrow keys move» or «5-годинні вікна, стрілки перемикають». ←/→ move between windows and spans, and Home/End jump to the first and the current one. The first Esc closes the popover and the second closes the dialog. The handler checks for an open popover before it calls `handleOverlayEscape`.
- **Plot height.** 208 px on both tabs, so that a popover of three lines fits under a curve near 40% and over variant 2's strip, and switching tabs moves nothing.
- **Popover.** It uses `TooltipBubble` beside the selected column, inside the plot, on the side of the curve with room (`popoverSpot`): it hides neither the solid nor the dotted curve, stays clear of the hit marks and of variant 2's strip, slides away from the column only as far as that needs, and prefers the place under the curve. The status comes first and identifiers are absent. Each fact is a line of its own, so no wrapped line ends in a separator. Times are local, like the rest of the chart (`clockOf`, `dayOf`, `fmtReadingMoment`, `formatResetEta`).

| State | Line 1 (dot + status) | Then | Last (only when) |
|---|---|---|---|
| running | ● en `{used}% used · running` / uk `використано {used}% · триває` | `12:00 – 17:00`, then `ends in 2h` / `закінчиться через 2 год` | readings started more than `GAP_S` after `start`: en `readings {from} – {to}` / uk `зчитування {from} – {to}` |
| ended | ● en `{used}% used` / uk `використано {used}%` | `Dec 9, 20:00 – Dec 10, 01:00`, and after an early end: en `ended early` / uk `закінчилося раніше` | as above, also when the last reading is earlier than `endedAt − GAP_S` |
| hit | ● en `5-hour limit hit {at}` / uk `5-годинний ліміт вичерпано {at}` | one line per source, then the span and an early end, as above | — |
| no data, no-readings | ○ en `No readings` / uk `Немає зчитувань` | span | en `5-hour windows here are unknown` / uk `5-годинні вікна тут невідомі` |
| no data, no-reset-moment | ○ en `No 5-hour window data` / uk `Немає даних про 5-годинні вікна` | span | en `Readings before {date} carry no reset time` / uk `Зчитування до {date} не мають часу скидання` |
| idle | ○ en `No 5-hour window open` / uk `5-годинне вікно не відкрите` | span | — |

`{at}` is `fmtReadingMoment` («at 14:12» / «о 14:12»). A source line is en `from a reading: 100% used` / uk `за зчитуванням: використано 100%`, or en `the provider refused a request` / uk `провайдер відмовив у запиті`. The panel counts percent left, so a source always says that its percent is used. A weekly hit inside the selected span comes first as en `Weekly limit hit {at}` / uk `Тижневий ліміт вичерпано {at}` with its own source lines, and the span's status follows.

Dot tone uses the chart's thresholds (`paceColor`, `BurndownPanel.tsx:26`). A hit, or 10% or less left, is danger. 30% or less left is warning. A running window is accent, an ended one muted, and no data or idle is a hollow muted ring. Each tone also has its own words, so colour never carries a state alone.

- **Limit-hit mark.** A filled danger dot of radius 3 with a 1-px card-colour ring, round at any panel width, sits at `x(hit.at)`. For a 5-hour hit it sits on the plot's top edge (`y = PAD.t + 5`). For a weekly hit it sits on the curve at 0% left. It has `data-burndown-hit` and `data-source="reading|provider-event|both"`. Its source is named in the popover and in the legend.
- **No data.** A hatch pattern (45°, 4-unit spacing, muted stroke) fills the plot height over each `noData` span, with `data-burndown-nodata` and `data-reason`. The weekly curve's existing dashed spans still draw over it, so both layers tell the same story.
- **Legend.** One left-aligned row in two groups with equal gaps: the curve's keys, then en `5h window` / uk `5-год вікно`, en `no data` / uk `немає даних` (shown only when a hatch is drawn), and en `limit hit` / uk `ліміт вичерпано` (shown only when a hit is drawn). When the row does not fit, it wraps between the groups, so no key stands alone. Each window key is drawn as the variant draws its mark, at the same strength; the driver checks for overlap and for the wrap.
- **No 5-hour window reported** (`fiveHour === null`). No grid is drawn. One muted line under the readout, in the slot `sinceText` uses, reads en `This account reported no 5-hour window this week.` / uk `Цього тижня акаунт не повідомляв 5-годинного вікна.` Weekly hits still draw on the curve. Each is a selectable mark (pointer within 6 px, or the arrow keys on the plot, aria-label en `Weekly limit hits, arrow keys move` / uk `Вичерпання тижневого ліміту, стрілки перемикають`) whose one-line popover is the weekly-hit line with its source.
- **Prototype switch.** The prototype build reads `localStorage["llvProto.limitsGrid"]` (`"1"`, `"2"` or `"3"`, default `"1"`) once on mount and writes `data-proto-grid-variant` on the SVG. The publish stage keeps the chosen variant and deletes the switch.

### 5.2 Variants (they differ only in how a window is drawn)

Plot geometry: the plot spans x 4–316 and y 8–146, the 0% line is at y = 134, and there are 12 units of inset below it. In the 430-px dialog a 5-hour window is about 12.1 px wide, and in the 390-px phone sheet about 10.9 px.

**Variant 1: Grid lines (recommended).** A full-height 1-px hairline (`stroke-muted`, solid, non-scaling) is drawn at every window's `endedAt`, and at its drawn start when an idle span precedes it. The element has `data-burndown-window`. The selected window's column gets a 10% accent fill, and its two lines turn accent. A thin cap joins the two lines of every window along the plot's top edge (`data-burndown-cap`), so windows can be counted without hovering; an idle stretch has none. The current window's end line lies in the future part of the week and draws the same way.

**Variant 2: Window strip.** Nothing is drawn on the plot. A 7-unit strip in the bottom inset (y 137–144) holds one segment per window with a 1-unit gap between segments. Fill is the engine tint at opacity `0.25 + 0.6 × used/100`. No-data segments carry the outline of their legend key and a denser hatch than the plot's, and hit dots sit on the strip's top edge. The selected segment gets an accent outline.

**Variant 3: Shaded columns.** No lines are drawn. Every second window's column is filled with the sunken surface colour at 60% across the plot height. Hatch, hit dots and selection are as in variant 1.

**Recommendation: variant 1.** It is what the operator asked for: a grid whose lines can be hovered. It adds the least ink over the weekly curve, and at 10.9 px or more per window the lines stay apart. Variant 2 encodes usage as opacity, which is colour alone until a segment is selected, and its strip sits under the 0% line where a curve at 0% meets it. Variant 3's shading competes with the hatch, and its boundaries disappear where two shaded columns would touch.

## 6. Fixture for the existing driver

The driver is `scripts/capture-board-geometry.ts`, case `BOARD_CAPTURE_CASE=limits-chart` (fixture at lines 6071–6180, run loop at 6227). It already renders 1440, 1360 and 1280 px in en and uk, light and dark. The phone counterpart is the "account burndown chart on the phone" block in `src/components/mobile/issue1671Evidence.browser.test.tsx` (about line 16580), at 390 and 430 px. Add the cases there; do not write a new driver.

### 6.1 Desktop accounts and grids

```ts
// LimitsChartState gains "grid" | "grid-event".
// LIMITS_CHART_ACCOUNTS gains:
{ engine: "claude", id: "claude-h", label: "Account H", state: "grid",       active: false, usedPercent: 60,  estimated: 1, known: 2, readAgo: 120 },
{ engine: "codex",  id: "codex-i",  label: "Account I", state: "grid-event", active: false, usedPercent: 100, estimated: 0, known: 1, readAgo: 120 },

// Offsets are hours before `now` (negative = after now). w(startAgo, endAgo, used, extra?)
const H = 3600;
type GridSpec = { weeklyAgeOfStart: number; weekly: (ws: number, now: number) => LimitSample[];
  windows: { startAgo: number; endAgo: number; used: number; hitAgo?: number; sources?: LimitHitSource[];
             endedAgo?: number; firstAgo?: number; lastAgo?: number }[];
  noData: { fromAgo: number; toAgo: number; reason: "no-readings" | "no-reset-moment" }[];
  weeklyHits: { atAgo: number; sources: LimitHitSource[] }[] };
const LIMITS_CHART_GRIDS: Record<string, GridSpec> = {
  "claude-h": {
    weeklyAgeOfStart: 72 * H,
    weekly: (ws, now) => [...dense(ws, now - 49 * H, 100, 70), ...dense(now - 38 * H, now, 66, 40)],
    windows: [
      { startAgo: 67, endAgo: 62, used: 34 },
      { startAgo: 60, endAgo: 55, used: 100, hitAgo: 56 + 20 / 60, sources: ["reading"] },
      { startAgo: 54, endAgo: 49, used: 58, lastAgo: 49 },
      { startAgo: 40, endAgo: 35, used: 47, firstAgo: 38 },          // partly inside the no-data span
      { startAgo: 35, endAgo: 30, used: 72 },
      { startAgo: 29, endAgo: 24, used: 12 },
      { startAgo: 20, endAgo: 15, used: 88 },
      { startAgo: 14, endAgo: 9, used: 64 },
      { startAgo: 8, endAgo: 3, used: 41 },
      { startAgo: 2, endAgo: -3, used: 29 },                            // running
    ],
    noData: [{ fromAgo: 49, toAgo: 38, reason: "no-readings" }],
    weeklyHits: [],
  },
  "codex-i": {
    weeklyAgeOfStart: 48 * H,
    weekly: (ws, now) => [...dense(ws, now - 2 * H, 100, 0), ...dense(now - 2 * H, now, 0, 0)],
    windows: [
      { startAgo: 42, endAgo: 37, used: 63 },
      { startAgo: 36, endAgo: 31, used: 100, hitAgo: 32 + 10 / 60, sources: ["provider-event"] },
      { startAgo: 29, endAgo: 24, used: 100, hitAgo: 27, sources: ["reading", "provider-event"], endedAgo: 26 }, // ended early
      { startAgo: 26, endAgo: 21, used: 22 },                           // began before the previous end
      { startAgo: 17, endAgo: 12, used: 45 },
      { startAgo: 10, endAgo: 5, used: 88 },
      { startAgo: 4, endAgo: -1, used: 51 },                            // running
    ],
    noData: [{ fromAgo: 48, toAgo: 43, reason: "no-reset-moment" }],
    weeklyHits: [{ atAgo: 2, sources: ["reading"] }],
  },
};
```

`limitsChartHistory` builds the weekly series for these two ids as `series(LIMITS_CHART_WEEK, spec.weeklyAgeOfStart, (ws) => spec.weekly(ws, now))`. It then adds `fiveHour` and `hits` to the series, converting the offsets as follows: `t = Math.round(now − ago × H)`, `firstReadingAt` defaults to `start + 120`, `lastReadingAt` defaults to `min(endedAt, now) − 120`, and `readings = floor((last − first) / 300) + 1`. Both accounts' session series stay a fresh current window (`dense(ws, now, 100, 60)`) so the existing 5h-tab checks keep passing. Every other account gets `fiveHour: null`, and `codex-g` ("no-5h") must show the no-window note.

Covered states:

| State | Fixture case |
|---|---|
| consecutive windows | H 35–30 / 29–24 |
| idle gaps | H 62–60 and 55–54. Lead 72–67 is idle because readings exist and no window opened |
| no readings | H 49–38 |
| window partly unread | H 40–35 |
| reading hit | H 60–55 |
| provider-event hit | I 36–31 |
| both sources | I 29–24 |
| overlap after an early reset | I 29–24 then 26–21 |
| no reset moment yet | I 48–43 |
| weekly hit on the curve | I at −2 h |
| running window past now | both accounts |
| no 5h window reported | `codex-g`, plus all older accounts |

### 6.2 Run and assertions (added to the existing loop)

- For `claude-h` and `codex-i` the loop runs once per variant, 1, 2 and 3, at every width, language and scheme it already covers. Before each `goto` it sets `localStorage["llvProto.limitsGrid"]`.
- After the chart opens, the loop requires the following:
  - `[data-burndown-window]` counts are 10 for H and 7 for I.
  - `[data-burndown-nodata]` counts are 1 and 1, with the expected `data-reason`.
  - `[data-burndown-hit]` counts are 1 and 3, with the expected `data-source` values.
  - The legend has the three grid keys and no overlap between key text ranges.
- It hovers the pointer at the centre of the hit window (H: 60–55; I: 29–24) and waits for `[data-burndown-window-popover]`. It then requires:
  - Line 1 contains the hit stem of `translate(lang, …)`, and each source is a line of its own.
  - Every text range is inside the viewport and inside or beside the dialog.
  - Nothing covers the popover, and it does not overlap the readout's text ranges.
  - Contrast is at least 4.5:1.
  - For I, one line says that the window ended early.
- In variant 1 it hovers the hit window's end line and the running window's end line. Each opens the window that ends there (`hit`, with the early-end stem for I, and `running`), with a frame `…-v1-line-{hit-end|running-end}.png`.
- It focuses the plot and presses ArrowLeft from the running window. The popover moves to the previous window. Esc closes the popover and the dialog stays open.
- It checks the hit dot and hatch stroke at 3:1 or better against the card.
- Frames: `limits-chart-{w}-{lang}-{scheme}-{state}-v{n}.png` and `…-v{n}-hover.png`. The measurements go into the existing `limits-chart.json` under the same tags: the grid before the hover, `hover` (text ranges, contrast, cover and readout overlap beside its frame name), `lineHovers` for variant 1, and the key walk.
- The grid and Account G's no-window note are read on the weekly tab, before the loop opens any 5h tab; the 5h tab is checked separately for no grid and no note.

### 6.3 Phone

The phone block's `/api/limits/history` route answers the `backup` scene with the `claude-h` weekly series and grid above, using `now` from the route. The test asserts the same counts at 390 and 430 px in en and uk, light and dark, for each variant, and so does the desktop footer at 1280 px. The legend may only wrap into rows of two keys or more from one left edge. The popovers of the running window, the no-data span and the hit hide no part of the curve, their column or the strip. It taps the hit window's column, checks that the popover stays inside the sheet with no foreign text overlap and that the plot box is at least 44 px high, and drags across to the next column to check that the selection follows.

## 7. Tests the implementation must add or update (behaviour, by path)

- `src/lib/burndown.test.ts`, new `fiveHourGrid` cases:
  - consecutive windows
  - 119 s jitter merges and 121 s does not
  - interleaved readings rejoin their window
  - early-reset overlap clips `endedAt`
  - a 19-minute read gap is observed and a 21-minute gap is no data
  - a lead and tail at the `GAP_S` boundary
  - a sample with `resetsAt ≤ t` is idle
  - a weekly reading with a null session window is idle
  - samples without `resetsAt` give `no-reset-moment`
  - a reading hit, plus event attribution to the 5h window and to the week by the governing rule
  - `fiveHour` is null with no session reading
  - a running window extends past `now`
- `src/lib/limitsHistoryStore.test.ts`: recording stores a finite `resetsAt` and stores none for null; rows without the field still read; a non-finite stored value is dropped. Existing assertions pass `resetsAt: null` (lines 26–27, 50, 122, 132), so they keep `{t, remaining}` and need no change.
- `src/lib/limitsBurndown.test.ts:48–51`: `series.session` now carries `resetsAt: reset5h`, so this assertion is updated. A new case covers owned `usage_limit` lines giving `limitEvents` and unowned ones giving none.
- `src/lib/limitsAccountBurndown.test.ts`: a stored-only read carries no `fiveHour`, and a full read for a non-active account carries the grid built from forward history.
- `src/components/BurndownPanel.dom.test.tsx`: pointer, keyboard and Esc order; the popover's line order for each state; the no-window note; no grid when `fiveHour` is absent (an older server).

## 8. Shared paths and overlap

- Producers of `limits_history`: `recordLimitSample` from `remember` (`src/lib/limits.ts:263`) for every engine, and `recordLimitSamples` from the Codex quota controller (`src/lib/accounts/migration/quotaController.ts:636`). Both go through the one write in §3.1. The legacy import and the rollback merge (`mergedSamples`) keep whole objects. Consumers: the only non-test reader is `historySamples` in `buildEngineBurndown` (`src/lib/limits.ts:1434`), which feeds the chart and the sparklines. `src/lib/state/histories.test.ts` reads the collection through its fixture. The new field is optional and the readers ignore it, so no consumer changes meaning.
- Open pull requests touching these files: #4319 changes only CLI timeouts in `src/lib/limits.ts`, and #4444 changes a different case in `scripts/capture-board-geometry.ts`. Neither removes or reshapes anything here.
- Bun on macOS: no SQL is involved. Samples are JSON values in `state_rows`.

## 9. Rendered evidence (later Legatus window)

Run `BOARD_CAPTURE_CASE=limits-chart bun scripts/capture-board-geometry.ts` and the phone block with `LLV_SWIPE_BROWSER_TEST=1`, through `scripts/gate-slot.sh`. Use isolated HOME, TMPDIR and `LLV_STATE_DIR`, a closed-port `LLV_VIEWER_CONTROL_URL`, `umask 022` and a short Chrome TMPDIR. Keep the frames under `LLV_EVIDENCE_DIR`. The visual critic reviews all three variants before the operator sees them.

## Deferred — not currently justified

- **Inferring windows from samples without `resetsAt`** (jumps in the level). The 07:00Z reset on 12-10 rose only 4 points, so the guess misses real windows. The pre-change history ages out in 8 days and is hatched with its reason until then.
- **Claude provider limit events.** No stored source exists. A Claude hit shows as a reading at 100%, and the mark names that source.
- **Naming the cause of an early end** by joining the reset-credit journal (`src/lib/accounts/resetCreditJournal.ts`). The popover says «ended early» and nothing more.
- **Projecting future windows** past the running one. They start at a first request nobody can predict.
- **The grid on the 5h tab, on model-tier weeklies and on row sparklines.** The requirement names only the weekly chart.
