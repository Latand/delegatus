# Figures in the conversation

An agent can show a chart, a diagram, a sortable table, a timeline, key metrics or a comparison inside its answer.
The [timeline conversation](../conversation-rewrite/README.md) draws them for Claude and Codex alike, while the
answer is written and after a reload, on the desktop and the phone. The reasons and the limits come from
[the investigation](../../investigations/intelligent-ui.md); the prototype and the first build are recorded in
[record-2026-12.md](record-2026-12.md).

## Two ways to show one

**A fenced block in the answer's text.** The info string is exactly the component's name, and the block is whole
inside one message.

| Block | Drawn as | Limits |
|---|---|---|
| ```` ```chart ```` with one JSON object | Line, bar (grouped or stacked), area or scatter chart: axes, tooltip, a legend that hides a series, a table view | 16 KiB, 8 series, 400 points per series and 2,000 in all, strings of 120 characters, numbers within 1e15 |
| ```` ```mermaid ```` | `flowchart`/`graph`, `sequenceDiagram`, `stateDiagram-v2`, laid out in a sandboxed frame and shown as an image | 4 KiB and 50 lines; flowchart 50 nodes and 40 edges, sequence 60 entries and 12 participants, state 20 nodes and 25 edges; 2 s per render; no YAML value repeated by name; a node's `w` and `h` up to 1,000 px |
| A pipe table | The same table with sortable columns (text, number, date) and the first column pinned | 500 rows; a table with unequal rows is not sortable |
| ```` ```timeline ```` | Events with a time, a label, a note and a state word | 40 events |
| ```` ```metrics ```` | One to six figures with a change and what it is measured against | 6 items |
| ```` ```compare ```` | Two or three options against the same rows, one of them recommended | 3 options, 8 rows |

Twelve blocks per message are drawn; the next one stays its text and says so.

**The `show_visual` tool** of the viewer MCP server takes `kind`, `title` and `data`, where `data` is the block's body
(`table` takes `columns` and `rows`, `mermaid` takes text). The same schemas check it. It answers in one line: the
figure is shown, or which field is wrong. It stores nothing and touches no board state. In the feed the call is the
figure itself, in its place in time, also when a Codex script made the call:

- it is content: it never folds into a block of calls, it is not counted as a call, and it splits a run of calls the
  way text does;
- a refused call is an ordinary failed call, with the refusal as its output;
- its live row and its transcript row are the same row.

A call's record is cut for display at 24,000 characters in all and 4,000 per string. A call is therefore refused
over 4,000 characters of kind, title and data together, so an accepted one is always drawn whole.
`src/components/feed/items/items.test.ts` draws the largest accepted diagram, chart and table in Latin and in
Cyrillic, for both engines. A larger figure goes in a block.

## Who is told

The viewer server's instructions say when a figure helps, when words are enough, and the grammar
(`FIGURE_INSTRUCTIONS` in `src/lib/mcp/server.ts`). This adds 857 characters to 2,187; the tool's entry in the list
is 1,308 characters of 337,516. Together that is about 550 tokens a session.

An agent whose answers go to Telegram through the external relay gets neither the paragraph nor the tool, and its
call is refused: the Viewer knows such a conversation by its launch receipt (`relayLaunchedConversation` in
`src/lib/agent/registry.ts`). A connector that signed in by OAuth gets neither. An engine session with no drawing
surface shows the block's text.

**Follow-up.** The relay does not turn a block into words yet. The unpublished first-build branch
(`pipeline/intelligent-ui-104fd6a7`) holds that part: `src/lib/visual/textFallback.ts` and its use in
`answerText.ts`, `answerV2.ts` and `ownerRun.ts` of `src/lib/externalRelay/`. Once it lands, relay agents can be told
about figures too.

## What an agent cannot do

The set of components is fixed and first-party. Nothing from a transcript becomes HTML or a script: a chart is SVG
built from checked numbers, and a diagram is drawn only inside a sandboxed frame with no credentials and comes back
as an image. The frame's renderer is served from `/diagram-frame/dist/`, which the proxy admits without credentials after
the Host check. `src/components/feed/visual/evidence/driver.ts` holds the hostile cases.

The frame shares the page's thread, so the 2 s limit cannot stop a renderer that is busy. Mermaid reads a diagram's
front matter and its `@{…}` data as YAML, where a value named once (`&a`) and repeated (`*a`) can grow to millions of
copies from a few hundred characters. A diagram that repeats a value by name is therefore refused before it reaches
the frame, in a block and in `show_visual`. Plain front matter, such as a title, is drawn.

A node may also ask for any size (`A@{ icon: "x", h: 1000000 }`), and the longer the lines of a drawing the longer it
takes to place a group's title clear of them. A `w` or `h` that is not a plain number up to 1,000 is refused in the
same two places, and once more in the frame after it is parsed. The frame reads at most 4,000 points along the lines of
one drawing, so a drawing made huge in another way stays bounded too.

A block that cannot be drawn keeps its text under one line that says why: the data is invalid, the block was cut off,
it is too large, there are too many, the type is not supported, or drawing took too long.

## The text being read stays where it is

- A chart holds 300 px from its open fence to its drawing.
- A diagram's height is known only after layout. Its row waits at an estimate read from the text with 26 px to
  spare, and the drawing keeps that height when it is shorter by up to 52 px.
- A diagram is laid out for the width it gets: a wide one is drawn closer, then turned to run down, then drawn with
  the smallest gaps and wrapped labels. One that is still wider opens on whole boxes near its top, at a size its labels
  can be read at, and scrolls. A group's title stands in a strip of its own that no line crosses.
- A metric's change stands alone, and the words the agent measured it against are a line under it, as written. In
  Ukrainian they come in any case, so no sentence is built around them.
- While a block is written, waits or failed, its place says so in one line. Its text is behind "Show as text".
- What still changes above the reader is corrected by the feed's own anchor. When a figure's top is off the screen
  the anchor is the words under it (`underFigure` in `src/components/feed/readerAnchor.ts`): its own block would keep
  its top and push those words away.
- A diagram starts only after the view has rested for 200 ms, one at a time, within one screen of what is visible.
- The table row being written stands in the table from its first bar.

On a phone a diagram has two seconds. After two that ran out, the rest wait for a "Draw" button.

## Where it lives

| Path | What it is |
|---|---|
| `src/lib/visual/componentSpans.ts` | The one scanner: the closed, registered fences of one text part |
| `src/lib/visual/schemas.ts` | The schemas and limits of the chart and the cards |
| `src/lib/visual/tool.ts` | The tool's check, its answers, and how a recorded call becomes a figure |
| `src/components/feed/visual/` | The registry, the chart, the diagram host and its frame, the cards, the controls |
| `src/components/feed/markdown.tsx` | Draws blocks and tables, settled and streamed; `VisualFigure` draws a call |
| `src/components/feed/items/` | The adapter: a `visual` item for either engine |
| `src/components/feed/timeline/timeline.css` | `tl-fig-*`: colours and type from the conversation's own tokens |
| `src/diagram-frame/`, `scripts/build-diagram-frame.ts` | The renderer inside the frame, built into `public/diagram-frame/dist/` by `dev`, `build` and `prepack` |

A diagram opens in the conversation's own picture viewer, at the size the feed showed it: pinch or double tap on a
phone, `+`, `-` and `0` on a keyboard.

## The evidence

The driver is the conversation window's, in the block "figures in the feed" of
`src/components/conversation/conversationWindow.browser.test.tsx`:

```
LLV_CONVERSATION_BROWSER_TEST=1 LLV_INTELLIGENT_UI=1 CHROME_BIN=<chromium> \
  bash scripts/gate-slot.sh bun test src/components/conversation/conversationWindow.browser.test.tsx \
  -t "figures in the feed"
```

Frames, `visual-frames.md` and `visual-measurements.json` go to `$LLV_EVIDENCE_DIR/timeline`.
`LLV_VISUAL_FRAMES=06-390,12-` renders only frames whose name contains one of the terms. Run it in isolated state.

`visual-NN[-tool]-WIDTH-THEME-LANG[-…].png`: examples 1 to 8 by text and by tool (`-tool`), each opened live first
(`-live`) and then reloaded, at 320, 390, 768 and 1440 px, light and dark, `uk` and `en`; the driver fails when the
live figures and the reloaded ones differ in size or markup. Examples 1 to 8 are real answers of four hosted turns
(`realAnswers.json`), odd ones by Claude, even ones by Codex. 9 is an open block, 10 an invalid one, 11 a cut-off
one, 12 a long answer with three figures, 13 a sequence and a state diagram, 14 twelve diagrams, 15 the "Draw"
button, 16 a whole real turn streamed and reloaded.

Every frame is checked for: words under 11 px or under 4.5:1 contrast, cut or covered words, targets under 44 px on
the phone and 24 px elsewhere, sideways scrolling of the page, a subject not whole when it fits, a table that hides
columns without naming how many, an empty strip beside a table that scrolls, scatter marks that overlap their own
series, and a tooltip that covers a mark or an axis label.

## Results, 2026-12-22

| What | Result |
|---|---|
| Words being read, when a diagram above them is drawn (earlier answer, same answer, at the tail) or grows, or an answer streams below, at 320, 390, 768 and 1440 px | 0 px in all 20 cases |
| Diagram files fetched by sixty answers without a figure, a chart at the tail, a diagram far above the tail | 0 |
| The same with a diagram on screen | 30 files, 848 KB (230 KB gzip), once |
| Real turns, both engines and languages, four widths | the same nine figures live and reloaded, none drawn before its fence closed |
| Hostile diagrams | an inert image or the block's text; no request outside the renderer's own files |

Opening a long conversation without figures (5,000 lines, 3,012 rows when unfolded, 14 paired runs, median and
least), before this work and after it:

| | Before | After |
|---|---|---|
| Opening, 1440 px | 267 (214) ms | 272 (199) ms |
| Opening, 390 px | 263 (207) ms | 265 (213) ms |
| One more line, 1440 / 390 px | 24.3 / 23.2 ms | 24.3 / 23.1 ms |
| Memory with every row unfolded, 1440 / 390 px | 36.9 / 36.9 MB | 36.9 / 36.9 MB |

The differences are smaller than one run's spread. With a small table in each of 500 answers, sorting adds five
elements a table and 1.1 MB in all; opening takes 299 against 283 ms at the median and 238 against 252 ms at best.

Not measured: a WebKit engine and a real phone.
