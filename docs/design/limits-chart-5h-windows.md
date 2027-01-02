# Weekly limits chart: 5-hour windows and the projection

The weekly tab of an account's limits panel shows the current week: what was used, in which 5-hour windows, and where the pace leads. This is the record of what it shows now. The operator chose it on 2026-12-22 among three drawings.

## What the chart shows

- **Scale.** 100% is the plot's top edge and 0% its bottom edge, with no inset. A mark on an edge is held inside it by half its own width, so a line at either level is whole, and nothing leaves the plot. The levels stand beside the plot and the days under it.
- **Curve.** The remaining share, one 2 px line, is the strongest mark. It is dotted where nobody read the account.
- **Even pace.** A thin grey line from corner to corner.
- **5-hour windows.** Always shown: a 7 px tick on the 0% edge where each window starts.
- **No data.** A thin hatch over time with no readings, or with readings that say nothing about their window.
- **Projection.** A dashed line continues the curve from now at the pace observed this week. When the limit runs out before the reset, the line ends on the 0% edge and the day and time stand under that point. When it lasts, the line ends on the right edge with what will be left at the reset, written beside that point or, where the lines leave no room, under it like the date. A week already spent has no projection and is dated where it ran out. A stale reading, a single reading or a refill gives no projection. The sentence under the chart names the same moment as the label.
- **Limit hits.** A red dot on the curve at the moment a 5-hour or weekly limit was hit.
- **Selection.** Hover, tap, drag or the arrow keys select a window, a no-data span or idle time, and tint it. The popover gives the usage or the hit first, then the bounds, then when a running window ends or that it ended early. It keeps off the curve, the projection and the label. The first Escape closes it, the second closes the panel.
- **No 5-hour window reported this week.** No ticks; one line says so, and weekly hits stay selectable.

Code: `src/components/BurndownPanel.tsx`, geometry in `src/components/burndownPlot.ts`, series and pace in `src/lib/burndown.ts`.

## Where the windows come from

A window opens at its first request, so it is placed by the reset moment its readings carried and never on a fixed grid (`fiveHourGrid`).

- `limits_history` samples are `{ t, remaining, resetsAt? }`. A number is the provider's reset moment. `null` is a reading with nothing used and no reset moment: no window was open, so that time is idle. A sample without the field was stored before reset moments were kept, or had usage and no reset moment; its window is unknown and the time is hatched. Older rows keep loading. Session readings age out after eight days. The week, 5-hour and sparkline views read eight days. The Month tab reads the last 30 days of weekly readings plus one week for the window crossing the left edge.
- Codex transcripts add their own readings with reset moments, and the provider's `usage_limit` refusals.
- Reset moments within 120 seconds of each other name one window. A window ends early where the next one begins inside it.
- A gap over 20 minutes between readings is time without data. No window is made up inside it.
- A hit is the first reading at 100% used, or a refusal. A refusal belongs to the limit with the larger share used at that moment. A refusal projected onto the live reading is no reading and adds no hit.

`GET /api/limits/history` adds `fiveHour` and `hits` to the weekly series of a full read. The sparklines' stored-only read computes neither, and a client meeting an older server draws the chart without windows.

## Month

The Month tab requests `GET /api/limits/history?engine=…&account=…&view=month` for one listed account. It uses only stored weekly samples. The axis extends four days ahead. A window changes when the remaining level rises by at least four percentage points or the reported reset shifts by over six hours from the latest known reset time in that window. A single stale poll returning to the previous week just after a reset is discarded. The next window starting over an hour ahead of schedule marks the old one as reset early.

The server splits the line at gaps over 12 hours before keeping one point per two hours, the endpoints of each run and the first zero. The rows use the lowest observed balance. A reset inside the chart keeps its marker and row even when every reading for that week has moved off the left edge. An incomplete tail shows the last measured balance and time and marks the final balance as unknown. The hatch stops at the present.

## Not shown on the weekly chart

- Windows guessed from jumps in the level, for history stored without reset moments: a small reset is missed, so the guess is wrong.
- Refusals by Claude: no source records them. A Claude hit is a reading at 100%.
- Windows after the running one, and the cause of an early end.

## Rendered checks

- `src/components/mobile/issue1671Evidence.browser.test.tsx`, "account burndown chart on the phone": the desktop footer (the kanban driver's `account-row` scene) and the phone, both themes and languages, over the weeks of `src/components/burndownGridFixture.ts`. `LLV_ACCOUNT_CHART_WEEK` adds a recorded week.
- `scripts/capture-board-geometry.ts`, `BOARD_CAPTURE_CASE=limits-chart`: the built Viewer on the desktop.
