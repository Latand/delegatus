# Intelligent UI: visual components in the conversation feed

The first build of the work `docs/investigations/intelligent-ui.md` describes. An agent's answer text holds fenced
blocks, and the feed's own Markdown renderer draws them, on the desktop and the phone, live while the agent writes
and after a reload, for Claude and Codex alike. The operator chose this build's scope on 2026-12-01 from the stage 2
prototype's frames: charts, diagrams and the sortable table (examples 1 to 7), and the timeline, key metrics and
comparison of example 8 in the same build.

## What an agent writes

One fenced block, whole inside one assistant message, whose info string is exactly the component's name. The
grammar is the paragraph the Viewer's MCP server sends every session it serves (`VISUAL_COMPONENT_INSTRUCTIONS` in
`src/lib/mcp/server.ts`); `telegram_bot_send` and `bridge_report` say that these blocks draw only in the feed.

| Block | Drawn as | Limits |
|---|---|---|
| ```` ```chart ```` with one JSON object | Line, bar (grouped or stacked), area or scatter chart: axes, tooltip, a legend that hides a series, a table view | 16 KiB, 8 series, 400 points per series and 2,000 in all, strings of 120 characters, numbers within 1e15 |
| ```` ```mermaid ```` | `flowchart`/`graph`, `sequenceDiagram`, `stateDiagram-v2`, laid out in a sandboxed frame and shown as an image | 4 KiB and 50 lines; flowchart 50 nodes and 40 edges, sequence 60 entries and 12 participants, state 20 nodes and 25 edges; 2 s per render |
| A pipe table | The same table with sortable columns (text, number, date) and the first column pinned | 500 rows; a table with unequal rows is not sortable |
| ```` ```timeline ```` | Events with a time, a label, a note and a state word | 40 events |
| ```` ```metrics ```` | One to six figures with a change and what it is measured against | 6 items |
| ```` ```compare ```` | Two or three options side by side, one marked as recommended | 8 rows |

At most 12 components draw in one message. A block that fails its schema, ends with its message, or is over a
limit is shown as its source with its copy control, under one line that names the component and the reason.

## Where it lives

| Path | What it is |
|---|---|
| `src/lib/visual/componentSpans.ts` | The one scanner: the closed, registered fences of one text part. The feed reducer, both render passes and the relay fallback read it |
| `src/lib/visual/schemas.ts` | The chart and card schemas and limits, importable on the server |
| `src/lib/visual/textFallback.ts` | The literal, fenced and single-line text forms a relay reply carries in place of a block |
| `src/components/feed/visual/` | The registry, the chart, the diagram host and its frame scope, the cards, the controls |
| `src/diagram-frame/` | The renderer that runs inside the sandboxed frame, and the protocol both sides speak |
| `scripts/build-diagram-frame.ts` | Builds the frame's renderer into `public/diagram-frame/` (`bun run build:diagram-frame`; part of `build`, `dev` and `prepack`) |
| `src/proxy.ts` | Admits `/diagram-frame/` without credentials after the Host check and answers it with `Access-Control-Allow-Origin: *` |
| `src/lib/externalRelay/answerText.ts`, `answerV2.ts`, `ownerRun.ts` | The relay's three places: plain rendering, the rich reply check, the guest single line |
| `src/components/feed/visual/evidence/` | The evidence fixture, the driver's cases, the examples, and `realAnswers.json` |

## The evidence

The driver is the existing conversation-window driver, with one `describe` block
(`src/components/conversation/conversationWindow.browser.test.tsx`, "intelligent UI: visual components in the feed"):

```
LLV_CONVERSATION_BROWSER_TEST=1 LLV_INTELLIGENT_UI=1 CHROME_BIN=<chromium> \
  bash scripts/gate-slot.sh bun test src/components/conversation/conversationWindow.browser.test.tsx \
  -t "intelligent UI"
```

Frames and `measurements.json` go to `$LLV_EVIDENCE_DIR/intelligent-ui`. `LLV_VISUAL_FRAMES=06-390,12-` renders
only the frames whose file name contains one of the terms. Run it in isolated state (a private `HOME`, `TMPDIR`
and `LLV_STATE_DIR`, the Viewer control URL on a closed port).

**The answers of examples 1 to 8 are real agent output.** On 2026-12-01 four hosted turns, Claude and Codex, each
in English and in Ukrainian, were given the grammar paragraph and the invented data of the eight questions and
nothing else. `realAnswers.json` keeps each turn's final answer exactly as its transcript recorded it; the fixture
cuts it at the `=== N ===` lines the turns were asked to write. All 36 blocks the four turns wrote pass their
schemas. The answers differ from the prototype's invented ones in ways an agent's do: a currency written as
`"USD"`, an architecture drawn left to right, a cost column headed "Cost, USD" with bare numbers, Codex writing
pretty-printed JSON across many lines and Claude one line per block.

Variant 16 streams each real answer, whole, through the production live-turn reducer as one text part, then lands
the transcript row of the same text, as a reload does.

## First build results

Measured on 2026-12-01 between 12:20 and 13:20 UTC with Chromium 1228 (headless, from the Playwright cache)
through `playwright-core` 1.62.1 and Mermaid 12.4.0, in isolated state, against the fixture's loopback server on an
ephemeral port. The machine's load average was 18 to 25 throughout. The records are in `measurements.json` in the
evidence folder; `frames.md` there lists every frame with what it shows.

| Case | Result |
|---|---|
| Frames: variants 1 to 14 at 390, 560, 768, 1024 and 1440 px, light and dark, `uk` and `en` | pass, 365 frames, every check of "What every frame is held to" |
| Interactions: tooltips, a hidden series, the table view, three sorts, show as text, a wide diagram scrolled and opened full screen | pass, 98 frames |
| Real turns, live to reload: both engines, both languages, at 390 and 1440 px | pass, 8 of 8 runs |
| Safety: hostile diagrams, the host document, requests, structural limits, refused types | pass |
| Default browser: where the layout runs, twelve diagrams reopened | pass |
| Budget at 390 px on the page's thread, 4x throttle | 17 of 18 limit-size renders inside 2 s; one cold flowchart expired at 2,418 ms at load 25; expiry, the next diagram and «Намалювати» behave as specified |

**Real turns, live to reload.** Each engine's whole answer (6,542 to 7,464 characters, nine registered blocks and a
table) was streamed in pieces of 48 characters. In every run the feed drew the four charts, two diagrams, timeline,
metrics and comparison in that order while streaming and again after the reload, drew none before its fence
closed (0 early pieces in 8 runs), showed a block being written in 88 to 112 pieces, and showed no block as its
source.

**The operator's items of 2026-12-01.**

| Item | What holds now | Read from |
|---|---|---|
| (3) Phone diagrams: 2 s limit, «Намалювати» as the fallback | A render past 2 s shows its source under «Діаграму не намальовано: малювання тривало надто довго»; after a second expiry the rest offer «Намалювати» (93 x 44 px); the next diagram draws in 114 to 133 ms | budget case |
| (3) A queued diagram may grow after drawing | A queued row changed by -23 to 2 px when drawn | default-browser case |
| (4) Hidden-columns caption | A table wider than its box says «Гортається вбік · ще N стовпці» / "Scrolls sideways · N more columns" at 11 px or more, N counted from the cells; a table that fits says nothing | frames and sorts at every width |
| (4) "Full screen" scale | The viewer opens at 11.1 px labels, never smaller than the feed (11 px), at the drawing's left edge; at fit the real architecture diagram is 3.7 to 7.6 px, and 1 to 4 zoom steps bring it to 14 px or more | interactions, `expanded` |
| (4) Example 15 text | «Діаграму не намальовано: малювання тривало надто довго» / "Diagram not drawn: drawing took too long" | budget case, `expiry` |
| (4) 768 px table leaving about 120 px empty | A sortable table that would scroll inside the reading measure takes the room beside it, up to its row's edge; the driver fails a frame that leaves more than 16 px of the row empty beside a scrolling table | frames at 768 and 1024 px |
| (4) Example 4 tooltip touching the x = 3 mark, and the «доміно» amendment | Coincident points are one mark with «×N»; every mark the tooltip does not describe keeps at least 2 px of clear ground from its edge, measured from the circle; where the plot has none, the words take the legend's row | interactions, scatter tooltip at 390, 768 and 1440 px, light and dark |

**The «доміно» amendment (01.12).** On the 390 px dark `uk` frame of example 4, points of one series that land
on one place were drawn as a pile of discs with «×2» beside them, the active mark got a second ring on top, and
the tooltip covered neighbouring points. Now:

- Points of a series drawn on top of each other, at the same values or a few pixels apart on that plot, are one
  mark: a dot for one point, a ring with «×N» inside it for several, sitting at the middle of its points
  (`scatterLayout` in `src/components/feed/visual/chartModel.ts`). Rings of one series never touch; rings of two
  series that would overlap step apart sideways by at most 9 px, the same way every time.
- The active mark is outlined in the text ink itself. Nothing is drawn over or beside it.
- The tooltip of a merged mark gives its count and its value range ("2.1 hours – 3.2 hours"). It keeps at least
  2 px of clear ground from every other mark. Where the plot has no such ground (the phone's short plot), the same
  words take the legend's row while the mark is active, at the legend's own height, so nothing under it moves.
- The driver fails a frame in which a mark of one series overlaps another of the same series, a merged mark's
  count leaves its ring, the marks stand for a different number of points than the answer has, or a circle is
  drawn outside the marks. The scatter tooltip is framed at 390, 768 and 1440 px in both themes and languages.

**What real output changed.** The real answers surfaced three things the invented ones had not: a currency
written as a code (`"USD"`) now formats as money; a label that already names its unit ("Lane duration in hours"
with unit "hours") no longer repeats it, which had cut the unit off a narrow axis; and a value-axis title longer
than its axis wraps onto a second line. The table switch moved to the title's row, so the legend has the card's
width and a phone's plot keeps its height.

**Safety.** Every one of 33 asset requests the frame made named a manifest file and carried `Origin: null`, no
cookie and no `Authorization`, with a `SameSite=None` marker cookie present (the known-bad classic script carried
it, so the check can fail). No request left the manifest. The host document gained only the diagram frame. Eight
hostile diagrams ended as images without the hostile part or as raw blocks; nine sources of refused types were
raw blocks, refused in 2 to 11 ms with no request after the renderer's start.

**Not covered here.** No WebKit engine and no real phone was measured, and no browser below the renderer's floor
(acceptance case 13). The relay's text forms are checked by unit cases against the repository's own validators
(`src/lib/visual/textFallback.test.ts`, `src/lib/externalRelay/componentFallback.test.ts`); how the relay service
draws them on a phone was not checked. A conversation with no host still draws a component when its record lands,
with no live stream (section 2 of the investigation).

## The variants

Each frame prints its number and name in a strip above the pane. Odd numbers are a Claude transcript and even
numbers a Codex transcript; for examples 1 to 8 the answer is the one that engine wrote.

| # | Variant | Block in the answer |
|---|---|---|
| 1 | Line chart: cost per day, two engines, 14 days | `chart`, `type: "line"`, `unit: "$"` |
| 2 | Stacked bars: lanes finished per day by outcome, with a zero day | `chart`, `type: "bar"`, `stacked` |
| 3 | Area chart: tokens per day by model | `chart`, `type: "area"`, `stacked` |
| 4 | Scatter chart: review rounds against lane duration | `chart`, `type: "scatter"` |
| 5 | Flowchart: lane schema with the fix loop | `mermaid`, `flowchart TD` |
| 6 | Flowchart with groups: architecture | `mermaid`, `flowchart TB` with `subgraph` |
| 7 | Sortable table: open lanes | a pipe table |
| 8 | Cards: deploy timeline, key metrics, a two-option comparison | `timeline`, `metrics`, `compare` |
| 9 | State: a block whose fence is still open (a live turn) | half a `chart` block |
| 10 | State: a block that fails validation | a `chart` whose series differ in length |
| 11 | State: an interrupted block | a valid `chart` body with no closing fence |
| 12 | One long answer: a chart, a sequence diagram and a table | all three |
| 13 | Sequence and state diagrams | two `mermaid` blocks |
| 14 | A reopened conversation with twelve diagrams | twelve `mermaid` blocks |
| 15 | State: two diagrams ran past the deadline, the rest wait for "Draw" | 390 px only |
| 16 | A real turn's whole answer, streamed and then reloaded | 390 and 1440 px, each engine and language |

Variants 1 to 14 are framed at 390, 768 and 1440 px and at 560 and 1024 px, a width between each pair, light
and dark, `uk` and `en`. Variant 15 is framed at 390 px. `frames.md` in the evidence folder lists every file
with what it shows; `measurements.json` holds what was read from each one.

| File name | What it shows |
|---|---|
| `NN-WIDTH-THEME-LANG.png` | The variant's first subject: the whole answer when it fits the feed, else from the subject's top edge |
| `…-part-2.png`, `…-part-3.png` | The next subject no earlier frame of the variant shows whole (the diagram and the table of variant 12, the state diagram of variant 13) |
| `…-end.png` | The far end of a subject that is taller than the feed |
| `14-….png`, `14-…-drawn.png` | The reopened conversation scrolled back with the diagram queue held, so the rows wait at their reserved height; then the same place once the queue ran |
| `01-…-tooltip.png`, `-series-hidden.png`, `-table-view.png`, `-table-view-end.png` | The line chart's tooltip, a hidden series, the table view |
| `04-…-tooltip.png` | The scatter chart's tooltip on a mark that stands for two points |
| `07-…-sorted-text.png`, `-sorted-number-desc.png`, `-sorted-date.png` | The table sorted by a text, a number and a date column |
| `05-…-as-text.png` | A diagram shown as its text |
| `06-…-scrolled-end.png`, `13-…-scrolled-end.png` | A drawing wider than the feed, scrolled to its far end |
| `06-…-expanded.png`, `-expanded-fit.png`, `-expanded-zoomed.png` (and `13-…`) | The full-screen viewer as it opens, at the size the feed showed the drawing at (labels at 11 px or more, at the drawing's left edge); then the whole drawing at 100%; then zoomed from 100% until its labels reach 11 px |
| `15-390-….png`, `15-…-drawn-on-request.png` | Two diagrams past the deadline and the rest waiting for "Draw"; one drawn on request |

Interaction frames are taken at 390 px (dark), 560 px (light), 768 px (dark) and 1440 px (light), in both
languages; the chart and "show as text" ones at 390 and 1440 px.

A frame scrolled back from the tail carries the feed's own "down" control in its lower right corner, and the
reopened conversation its own message navigator. Both belong to the conversation pane, and both sit over
whatever the feed shows there.

## What every frame is held to

The driver reads these from the page and fails the case when one does not hold:

- The caption numbers the variant, the page does not scroll sideways, and nothing is added to the host
  document outside the application root except the diagram frame.
- The subject's top is on screen, and a subject that fits the feed is whole in its frame.
- Chart labels, measured as text ranges, are inside the plot. A chart is exactly 300 px tall, the height its
  row reserved. A chart's title does not touch its table switch.
- A diagram's labels are never under 11 px. One that does not fit at that size scrolls sideways, says so in
  words, fades at the edge that hides content and has an "Expand" control.
- A table that is wider than the feed says so in words above it, "Scrolls sideways · 3 more columns" ("Гортається вбік · ще 3 стовпці"), in 11 px or more, and the number is the count of columns that are not whole in the box. It also fades at that edge, and its first column is pinned and whole. A table that fits says nothing.
- The full-screen viewer of a diagram opens with labels at least 11 px and never smaller than the feed showed them.
- Every control of a component is at least 44 x 44 px on the phone and 24 px tall elsewhere.
- No control sits on the text of a source block.
- A block that is not drawn says why, in the frame's language: variant 10 "the data is invalid", variant 11
  "the block was cut off". An open fence says what is being written.
- Variant 4 carries its unit on the value axis and counts its three coincident marks. Variant 2 names the
  zero day on the axis.
- The tooltip of a chart is inside its plot at every day of the range, covers no axis label and no active mark.
  The scatter tooltip keeps at least 2 px of clear ground from every mark it does not describe, measured from the
  circle's edge (item 4 of the 2026-12-01 decision: it touched the mark at x = 3), or its words take the legend's
  row. Points drawn on one place are one mark with «×N» inside it, and no circle is drawn over the active mark.
- A sortable table that scrolls leaves at most 16 px of its row empty beside it: it takes the room beside the
  reading measure first (item 4: at 768 px it scrolled while about 120 px stayed empty).
- A real turn's answer, streamed, draws no component before its fence closes; once streamed and again after the
  reload it draws the same components in the same order, and none is shown as its source.
- In every sort the lane column is whole at the table's left edge, on top of what scrolled under it.

## Stage 2 prototype record (2026-11-30)

What follows is the prototype's own record, kept as it was measured. Its paths have moved since: the fixture,
driver and examples are under `src/components/feed/visual/evidence/`, the sketches are the cards of
`src/components/feed/visual/cards.tsx`, the evidence folder is `intelligent-ui` and the switches are
`LLV_INTELLIGENT_UI` and `LLV_VISUAL_FRAMES`. Its answers were invented; the first build's are real.

### Results


Measured on 2026-11-30 (21:25 to 22:05 UTC) with Google Chrome for Testing 149.0.7827.55 (headless) through
`playwright-core` 1.62.1 and Mermaid 12.4.0, in isolated state, against the fixture's loopback server on an
ephemeral port, at this branch's head. `measurements.json` in the evidence folder holds the raw records, and
`frames.md` lists the 454 numbered frames (`safety-hostile-and-benign.png` is beside them). The frame case and the budget case were run again after the full run: the frame
case to correct one of the driver's own readings, the budget case as the timing section says.

**Two browsers were measured, because they differ in the one thing section 3 could not settle.** Chrome puts a
sandboxed frame in a process of its own, so the page's CPU throttle never reaches the diagram layout and the
page's thread does not stand still while a diagram is drawn. The investigation's probe saw the opposite (a
shared thread), which is what a browser without that isolation does. The driver therefore runs the throttled
timing in a browser launched with `--disable-features=IsolateSandboxedIframes`, where the frame shares the
page's thread, and repeats the same diagrams in the default browser.

#### Diagram timing at 390 px, frame on the page's thread, CPU throttled 4x

A limit-size diagram of each type (flowchart 50 nodes and 40 edges, sequence 60 entries and 12 participants,
state 20 nodes and 25 edges), three fresh pages per type, the first diagram of a new frame and the second:
eighteen renders per run. The case was run five times at this revision, because its result follows the
machine's load. All five are kept in `budget-timing-runs.json` in the evidence folder; times are the host's
own measure of each render, in ms.

| Load average, 1 min | Runnable threads | Flowchart | Sequence | State | Page thread stood still | Inside the 2 s deadline |
|---|---|---|---|---|---|---|
| 12.20 | 17 | 720 to 981 | 298 to 445 | 540 to 744 | 287 to 788 | 18 of 18 |
| 13.89 | 11 | 748 to 1139 | 331 to 455 | 676 to 902 | 330 to 961 | 18 of 18 |
| 15.82 | 18 | 967 to 1849 | 391 to 1051 | 676 to 1343 | 374 to 1590 | 18 of 18 |
| 16.09 | 38 | 1177 to 2626 | 897 to 1666 | 1658 to 2260 | 836 to 2059 | 12 of 18 |
| 27.63 | 29 | 2135 to 2668 | 728 to 1464 | 1331 to 2675 | 725 to 2105 | 11 of 18 |

The three quietest runs keep every render inside the deadline. The two taken while other lanes were building
on the machine lose a third of them: an expired diagram is its source under "Diagram not drawn: drawing took
too long". In every page the frame shared the page's thread, which is what the throttle needs.

#### The same diagrams in the default browser, no throttle

Load average: 27.36, 24.00, 22.27.

| Limit-size diagram | Cold, ms | Warm, ms | Page thread stood still, ms (cold / warm) | Frame has its own process |
|---|---|---|---|---|
| flowchart | 353 | 268 | 42 / 21 | yes |
| sequence | 171 | 140 | 46 / 11 | yes |
| state | 248 | 179 | 35 / 11 | yes |

#### Expiry (acceptance case 4, second half)

| Theme, language | First expiry seen at, ms | The expired block reads | Feed scrolls afterwards | Next diagram, ms | Diagrams offering "Draw" after the second expiry | Control |
|---|---|---|---|---|---|---|
| light, uk | 2363 | "Діаграму не намальовано: малювання тривало надто довго" | yes | 368 | 2 | "Намалювати", 93 x 44 px |
| light, en | 2015 | "Diagram not drawn: drawing took too long" | yes | 140 | 2 | "Draw", 50 x 44 px |
| dark, uk | 6208 | "Діаграму не намальовано: малювання тривало надто довго" | yes | 67 | 2 | "Намалювати", 93 x 44 px |
| dark, en | 6219 | "Diagram not drawn: drawing took too long" | yes | 80 | 2 | "Draw", 50 x 44 px |

#### Twelve diagrams, reopened at 390 px (acceptance case 5)

Laid out when the conversation opened: 2 of 12 (10 left as source at their reserved height). Scrolling back one screen at a time: 3, 4, 5, 6, 6, 7, 8, 9, 10, 11, 12, 12 started. Total 12; two renders at once: never. Render time per diagram: 28 to 187 ms.

The quiet-interval rule, read in the 20 frames of variant 14 where the driver keeps the view moving and then lets it rest: renders started while it moved: 0; first render after it came to rest: 201 ms later (the rule is 200 ms).

#### Height while queued (the stable-height rule of section 3, "Performance")

| Component | Reserved while open or queued | Drawn | Holds |
|---|---|---|---|
| Chart (variants 1 to 4, 12; every width, theme and language) | 300 px, the open fence of variant 9 included ({300: 20}) | 300 px in 136 readings | yes |
| Flowchart, variant 5 (20 frames) | an estimate from the text | -8 to 2 px from the estimate | no |
| Flowchart with groups, variant 6 (20 frames) | an estimate from the text | -86 to 14 px from the estimate | no |
| Sequence, variant 12 (20 frames) | an estimate from the text | 5 to 6 px from the estimate | no |
| Sequence, variant 13 (20 frames) | an estimate from the text | 5 to 6 px from the estimate | no |
| State, variant 13 (20 frames) | an estimate from the text | -55 to 1 px from the estimate | no |
| flowchart-v2, queued rows of variant 14 (16 rows in 20 frames) | an estimate from the text | the row changed by -9 to 2 px when drawn | no |
| sequence, queued rows of variant 14 (4 rows in 20 frames) | an estimate from the text | the row changed by 6 px when drawn | no |

The default-browser case reads the same thing for the 10 rows that were queued when the twelve-diagram conversation opened at 390 px: flowchart-v2 2 px; sequence 6 px; stateDiagram -23 px.

#### Diagrams against the feed's width

Label size in the feed, px, by width ("scrolls" marks a drawing shown at the 11 px floor in a box that scrolls sideways):

| Diagram | 390 | 560 | 768 | 1024 | 1440 |
|---|---|---|---|---|---|
| Flowchart, variant 5 | 13 | 13 | 13 | 13 | 13 |
| Flowchart with groups, variant 6 | 11 scrolls | 11 scrolls | 11 scrolls | 11.4, 11.8 | 11.4, 11.8 |
| Sequence, variant 12 | 11 scrolls | 11 scrolls | 11.4 | 13 | 13 |
| Sequence, variant 13 | 11 scrolls | 11 scrolls | 11.4 | 13 | 13 |
| State, variant 13 | 11.5, 13 | 13 | 13 | 13 | 13 |

In the full-screen viewer (the "Expand" control):

| Variant, viewport | Label in the feed, px | Scrolls in the feed | Whole in the viewer | Label at fit, px | Zoom presses to 11 px | Label then, px |
|---|---|---|---|---|---|---|
| 6, 390-dark-uk | 11 | yes | yes | 6.6 | 2 | 13 |
| 13, 390-dark-uk | 11 | yes | yes | 7.6 | 2 | 14.9 |
| 6, 390-dark-en | 11 | yes | yes | 6.4 | 2 | 12.5 |
| 13, 390-dark-en | 11 | yes | yes | 7.6 | 2 | 14.9 |
| 6, 560-light-uk | 11 | yes | yes | 9.5 | 1 | 13.3 |
| 13, 560-light-uk | 11 | yes | yes | 10.9 | 1 | 15.3 |
| 6, 560-light-en | 11 | yes | yes | 9.1 | 1 | 12.8 |
| 13, 560-light-en | 11 | yes | yes | 10.9 | 1 | 15.3 |
| 6, 768-dark-uk | 11 | yes | yes | 13 | 0 | 13 |
| 13, 768-dark-uk | 11.4 | no | yes | 13 | 0 | 13 |
| 6, 768-dark-en | 11 | yes | yes | 12.5 | 0 | 12.5 |
| 13, 768-dark-en | 11.4 | no | yes | 13 | 0 | 13 |
| 6, 1440-light-uk | 11.8 | no | yes | 13 | 0 | 13 |
| 13, 1440-light-uk | 13 | no | yes | 13 | 0 | 13 |
| 6, 1440-light-en | 11.4 | no | yes | 13 | 0 | 13 |
| 13, 1440-light-en | 13 | no | yes | 13 | 0 | 13 |

#### Requests (acceptance cases 2, 14 and 15)

| Count | Result |
|---|---|
| Known-bad control: a classic script in a sandboxed frame | carried `llv_marker=1`, so the check can fail |
| Asset requests while 3 benign and 8 hostile diagrams rendered | 33 requests for 33 files |
| … with `Origin: null` | 33 of 33 |
| … with a `Cookie` header | 0 |
| … with an `Authorization` header | 0 |
| … naming a file outside the manifest | 0 |
| Diagram-derived requests seen by the browser (anything outside the manifest, page or frame) | 0 |
| Diagram-derived requests that reached the loopback server | 0 |
| Elements the host document gained outside the application root | IFRAME[data-diagram-frame] |
| `<style>` elements added to the host, diagram SVG in the host | 0, 0 |
| Requests after the renderer's start for 9 sources of refused types | 0 (the start itself: 20) |

| Hostile diagram | Ends as |
|---|---|
| HTML label re-enabled by a directive | image without the hostile part |
| HTML label re-enabled by front matter | image without the hostile part |
| a click link | raw block |
| a javascript: address | raw block |
| &lt;script> in a label | image without the hostile part |
| CSS url() in a style rule | raw block |
| @import through themeCSS | image without the hostile part |
| an image in a sequence note | image without the hostile part |

Drawn images that still carry hostile markup: 0. Images that show the hostile label as plain text: 2.

| Over a structural limit | Source | Ends as | Refused by | Reply at 4x, ms | Files requested (a drawn flowchart: 30) |
|---|---|---|---|---|---|
| 800 flowchart nodes with no edge in two lines | 3902 bytes, 2 lines | raw block | `over_limit` | 103 | 27 |
| 61 sequence entries in two lines | 564 bytes, 2 lines | raw block | `over_limit` | 110 | 23 |
| 13 participants | 252 bytes, 15 lines | raw block | `over_limit` | 50 | 23 |
| a 64-edge fan-out in 92 bytes | 92 bytes, 2 lines | raw block | `parse_error` | 60 | 27 |
| a state diagram over its node limit | 472 bytes, 35 lines | raw block | `over_limit` | 139 | 24 |

A counting getter made unreadable: flowchart is a raw block (`count_unreadable`); sequence is a raw block (`count_unreadable`); state is a raw block (`count_unreadable`).

Types off the allow-list: mindmap, mindmap behind front matter, mindmap behind a directive, architecture-beta, architecture-beta behind front matter, architecture-beta behind a directive, flowchart-elk, flowchart-elk behind front matter, flowchart-elk behind a directive: each a raw block, refused in 4 to 18 ms.

#### What the frame fetches (the frame's renderer, built by `scripts/build-diagram-frame.ts`)

| Loaded from a cold frame | Files | Bytes | gzip -9 |
|---|---|---|---|
| Renderer start (entry and its static imports) | 20 | 687,339 | 174,785 |
| First flowchart (start included) | 30 | 845,248 | 229,426 |
| First sequence diagram (start included) | 23 | 809,252 | 207,649 |
| First state diagram (start included) | 27 | 819,170 | 221,322 |
| Everything the build emits | 111 | 4,042,243 | 1,165,462 |

ELK: replaced by an empty module at build time; emitted files that mention it: 0.


#### Chunks a production build emits

`next build --webpack` in a source export of this branch (`scripts/check-source.ts`), isolated state; sizes are
the emitted files under `.next/static/chunks`, as written and after gzip at level 9. Each chunk is found by a
string only that code carries.

| What | Chunk | Bytes | gzip -9 | Fetched |
|---|---|---|---|---|
| Chart: component, schema, geometry | `205.<hash>.js` | 19,853 | 7,082 | with the first chart |
| zod, which the chart and the sketches validate with | `1631.<hash>.js` | 89,355 | 25,327 | with the first chart or sketch; nothing else in the client loads it |
| Diagram: component, host, SVG allow-list, size estimate | `4397.<hash>.js` | 17,013 | 7,090 | with the first diagram |
| saxes, the strict XML parser of the allow-list | `4383.<hash>.js` | 26,324 | 7,136 | with the first diagram |
| Sketches: timeline, metrics, comparison | `6302.<hash>.js` | 5,351 | 2,009 | with the first sketch |
| Registry, scanner, table sorting, the full-screen viewer a diagram expands into | inside the page chunk | | | always |
| Mermaid | in no chunk of the Viewer's build | | | only inside the frame, from the frame's own build above |
| ELK | in no chunk of either build | | | never |

The build's own TypeScript step passed. The frame's renderer is a separate build
(`scripts/build-diagram-frame.ts`, Bun's bundler, ES modules with splitting); its sizes are in "What the frame
fetches" above.

#### Live to reload, per engine (acceptance cases 6, 8 and 9)

`src/components/feed/visual/replayCases.ts` runs seven cases once per engine, against that engine's own host
parser: `src/lib/runtime/claudeStreamBrokerHost.test.ts` streams the turn as Claude content-block events with
their indices and one assistant record per block, `src/lib/runtime/codexAppServerHost.test.ts` as agent-message
deltas with their item ids and the completed items. What each host recorded goes through the host-event
projection and the live-turn reducer in growing prefixes, each live row through the streaming Markdown machine,
and the transcript lines of the same turn through the feed reducer and the settled renderer.

| Case | Claude | Codex |
|---|---|---|
| A complete chart fence in one text part: its own lines while open, the component once it closes and before the turn ends, the same component with the same validated props at completion and after a rescan (6) | pass | pass |
| An interrupted block (valid body, no closing fence, message complete) is copyable source at completion and after a rescan (8) | pass | pass |
| A closing fence without its newline draws (8) | pass | pass |
| A fence cut across two text parts is source text at every prefix, at completion and after a rescan (9) | pass | pass |
| A citation-shaped literal inside a chart label leaves one component, live and after a rescan (9) | pass | pass |
| A part holding a chart and a review verdict line is a review card after a rescan, and the live component is withdrawn by item completion (9) | pass | pass |
| A delta that names no text part draws nothing | pass | pass |

Run with `bun test <file> -t "visual components, live to reload"` through the gate wrapper: 7 pass, 0 fail in
each file; the two whole files pass too (688 cases together). Two known-bad controls, made in a scratch copy
when the cases were written: with the reducer ignoring the part key 5 of the 7 cases fail, and with a block
that ends with its message treated as closed 2 of the 7 fail.

The streams are written in each engine's shape from the host code that receives them; no engine was run. A real
hosted turn per engine is the first build's half of case 6.

`src/components/feed/visual/visual.test.ts` holds the unit cases beside it: the scanner, the twelve-per-message
cap, the streaming machine against the settled pass at every prefix, the chart schema's limits, the extent
cases of acceptance case 3 (equal values, one point, a subnormal value, eight stacked series at 1e15 and at
-1e15 draw with every coordinate finite; 1e308 is refused), the three sorts, the SVG allow-list, and
how the live-turn reducer cuts rows by text part. It also holds the words a block that is not drawn carries
(cut off, one too many, and none where the registry is off or inside a review), the same on both passes; the
axis labels that name a zero day on a narrow plot and never touch; the room an axis title takes; scatter
points merged into one counted mark; the ground the host writes into a drawing; the size estimate, equal for
the same structure in either language; and the cache bound of 64 entries and 8 MiB with its eviction order.
63 cases pass.

### What the measurements say

1. **In Chrome the layout runs outside the page.** The frame has its own process. While a limit-size diagram
   was laid out there, the longest the page's own thread stood still is in the default-browser table: tens
   of milliseconds, against the hundreds a shared thread costs in the table before it. The stall the
   investigation budgeted for is what happens where a sandboxed frame shares the page's thread. No WebKit
   engine and no phone was measured here, so stage 3 still owes that check, and the budget rules stay as
   they are.
2. **On a shared thread at 4x throttle the limits hold on a quiet machine and fail on a contended one.** The
   timing table has five runs of one revision. At a load average of 12 to 16 with up to 18 runnable threads
   every render returned in under 1.9 s. With 29 and 38 runnable threads a third of them expired, the
   flowchart and the state diagram first. The first round of this prototype saw the same with wider nodes
   (its contended record is kept with the first round's frames). A smaller flowchart limit does not buy
   that back: one sweep at 4x on a shared thread in the first round gave 846, 792, 682 and 591 ms cold for
   50/40, 40/30, 30/24 and 24/20 nodes and edges. The limits are unchanged, and what a real phone does is
   still unmeasured. Acceptance case 4's first half therefore depends on what else the machine is doing.
3. **The 2 s deadline bounds what is shown, and cannot shorten a stall on a shared thread.** A limit-size
   flowchart on a processor slowed 60 times kept the page's thread until its layout returned, and the host
   noticed the expiry only then (the "first expiry seen at" column). The block then became its source under
   "drawing took too long", the feed scrolled, the next diagram drew in a fresh frame, and after a second
   expiry the remaining diagrams offered "Draw". The scenario was slowed 20 times in the first round; a
   node is now as wide as its label, a warm frame lays the same diagram out in about 2 s at that rate, and
   the scenario no longer expired every time.
4. **A diagram is asked for only near the reading position, and only while the view rests.** Reopening the
   twelve-diagram conversation laid out two; each screen scrolled back added the ones that came within a
   viewport, one render at a time. While the driver kept the view moving nothing started, and the first
   render began 201 ms after it stopped, in all 20 frames of variant 14.
5. **A chart keeps its height and a diagram does not.** A chart is 300 px from its open fence to its
   drawing in every reading. A diagram's height is known only after layout, so its queued row holds an
   estimate read from its text, at the scale the drawing would have in that room. The table gives what is
   left: up to 9 px for the diagrams the estimate was fitted on, 23 px for a state diagram with a note,
   55 px for the state diagram of variant 13 on the phone in `uk`, and 86 px for the grouped flowchart at
   1024 and 1440 px in `en`, where the estimate of its width is furthest off. Before the estimate the same
   rows moved by about 170 to 360 px. This is a breach of the stable-height rule that the first build
   inherits: a size the frame returns before it lays out, or a height kept per source across visits, would
   close it.
6. **A drawing is never shown under 11 px.** The grouped flowchart and the four-participant sequence do not
   fit a phone or a 560 px window at that size: there they scroll sideways inside their box, say so, fade
   at the hidden edge, and open in the full-screen viewer at the size the feed showed them (labels 11 to
   11.6 px, at the drawing's left edge, panning from there); its 100% control gives the whole drawing, and
   one or two presses of zoom from there bring the labels to 12.5 px or more. From 768 px the sequence fits, and from 1024 px the grouped
   flowchart does, at 11.4 px or more.
7. **The frame's renderer is the large download, and it is fetched once.** The start costs the entry and its
   static imports; a first diagram of a type adds a few files. The emitted total is large because Mermaid's
   other diagram types are emitted as chunks nobody requests.

### What changed after the visual review

The first frames of this prototype went to a visual critic, and this revision answers its findings.

- **Diagrams.** Mermaid's minimum node width of 120 px is off, which narrows every drawing (the grouped
  flowchart from 912 to 797 px) and puts a state's label in the middle of its box. Sequence messages and
  notes wrap, so a note no longer runs past its own box. Labels are never under 11 px; a wider drawing
  scrolls with a faded edge and the words "Scrolls sideways", and "Expand" opens the product's own
  full-screen viewer on an opaque ground the host writes into the drawing, opened at the size the feed
  showed the drawing at (never smaller, labels at 11 px or more) and at its left edge, with the 100% control
  giving the whole drawing. A drawing narrower than its card is centred. The sequence example has no `loop`
  block, whose keyword Mermaid draws in English in both languages.
- **Sortable table.** The first column is pinned, the table fades at the edge that hides columns, and a
  shadow marks the pinned column once the table has scrolled. A row of words above a table that is wider
  than its box names how many columns are not whole ("Scrolls sideways · 3 more columns"), because the
  fade alone left a table whose edge fell on a column boundary looking complete.
- **Blocks that are not drawn** carry one line that names the component and the reason, with words of
  their own for invalid data, a cut-off block, a size limit, one block too many, a slow diagram, an
  unsupported type and any other failure. Their source wraps, so the copy control stays clear of it.
- **Chart.** The tooltip is placed inside the plot, on the side and at the height that covers the fewest
  marks, between the value axis and the card's edge. The table view takes its own height and the card's
  width, without the legend. Axis titles sit beside their axes and carry the unit; scatter points that
  share a value pair are one larger mark with a count. A day of a month the axis has named is its number,
  so a narrow plot names the zero day. Stacked bands are filled enough to read as their legend keys in the
  dark theme. The card is as tall as its reserved row.
- **Controls.** The table switch, "Expand", "Show as text" and "Draw" are framed, in the primary ink, with a
  44 px target on the phone around a 32 px frame; a chart's switch shares one row with its legend.
- **Sketches and states.** The timeline's connector runs unbroken from dot to dot; an odd last metric card
  takes the whole row on a narrow feed; an open fence says what is being written and fills from the top.
- **Fixture.** The series dip on the two weekends of the range (21-22 and 28-29 November 2026), and the
  answers say so.
- **Frames.** Every subject has a frame that shows it whole, or its two ends when it is taller than the
  feed; variant 14 shows the queued rows; no frame starts with a sliced line of prose.

### What changed after the second visual review

- **Sortable table.** A line of words above a table wider than its box names how many columns are not whole
  ("Scrolls sideways · 3 more columns", "Гортається вбік · ще 3 стовпці"), at 11 px or more; a table that
  fits says nothing. The driver fails a frame whose count differs from the columns it measures.
- **Full-screen viewer of a diagram** opens at the size the feed showed the drawing at (labels 11 px or
  more, never smaller than in the feed), at its left edge. `Lightbox` takes an optional `openScale`; no other
  caller passes it.
- **Variant 15** names the component and the cause the way variants 10 and 11 do: "Diagram not drawn:
  drawing took too long" / "Діаграму не намальовано: малювання тривало надто довго".
- **Polish.** A legend that wraps keeps the table switch level with its first row; the scatter tooltip
  steps away from the marks and counts it would cover; a drawing's edge fade is 40 px; the sequence example
  has a short Ukrainian first message and no `loop` block.
- **Open for the form.** The stable-height breach (up to 86 px) stays as recorded above. At 768 px a table
  sits in a column about 610 px wide while the feed leaves about 120 px empty to its right.

### What this prototype leaves for the first build

- **Serving the frame's renderer.** Here the fixture's server serves the built files with
  `Access-Control-Allow-Origin: *`. The product needs the build step in `bun run build`, the static path
  ahead of the perimeter gates, that header, and `blob:` in the image policy.
- **The relay text fallback, the instruction paragraph and the two tool descriptions** (section 4 and
  section 6, first build, item 4). Nothing tells an agent the grammar yet.
- **Acceptance cases marked B**: 3 in a browser (its extent arithmetic is unit-tested here), 7, 10, 12, 13,
  the 20.5k answer of case 9, and one real hosted turn per engine for case 6.
- **A WebKit engine and a real phone.**
- **Privacy tails.** The host's privacy projection now keeps one stream per text part, and a tail that
  arrives after its part settled is dropped in favour of the completed record. The reducer's half is
  unit-tested here; the projection's half has no test of its own with a held-back suffix.
- **The height of a queued diagram.** The row reserves an estimate and takes the drawing's height
  afterwards (item 5 above). An open `mermaid` fence keeps a fixed 242 px until it closes.
- **A width that depends on the feed.** A sequence diagram is laid out at one width whatever the room, so
  four participants scroll on a phone. Laying it out for the room would make the width part of the cache
  key and cost a layout per resize; this prototype does not do it.
- **A tooltip on a phone covers part of the plot.** It keeps to the place that covers the fewest marks,
  and at 390 px that is still a stretch of one line.
- **A theme change** queues the visible diagrams again; it is implemented and not framed.
