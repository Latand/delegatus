# Intelligent UI in chat: charts, diagrams and tables in the conversation feed

**Originating requirement, 2026-11-30 (about 16:20 UTC), relayed through the operator terminal.** The operator
rejected the earlier investigation as answering a different question and asked for visual answers: charts,
diagrams, schemas and the like. The brief that accompanied the correction: the way ChatGPT's Intelligent UI does
it, an agent's answer (Claude or Codex, the seat, any conversation) shows live visual components in the
conversation feed and on the phone while the agent writes. Charts (line, bar, area, scatter, with tooltips and a
legend, light and dark); diagrams and schemas (sequence, flow, architecture, state, trees); sortable tables,
timelines, comparison cards and key metrics; optional interactivity, with no component access to credentials.
This is an English paraphrase of a private request.

Research snapshot, 2026-11-30. Repository references are `file:line` at revision `84076d3455`. The earlier,
narrower document (forms only) is `docs/investigations/in-chat-ui.md` at commit `54ad5daef0`; it is on its own
branch and absent from `main` at this revision. A search of earlier project conversations and notes found that
document and no prior design for charts or diagrams in the feed. This stage read code and vendor documents. It
ran no engine and built nothing; section 7 lists what that leaves unconfirmed.

## 1. How the three products deliver components

| | What the model emits | How the host renders | Sandbox | Limits |
|---|---|---|---|---|
| **ChatGPT Intelligent UI** | Undisclosed. OpenAI says the model was trained to "compose responses using text, visuals and interactive elements" and names no output format. | "A library of native, streamable components" plus "a compiler that processes the interface as the model generates it", so the interface "appear[s] progressively". | Not described. | Chat tab only: "not in the Work tab", "not available in Voice", unsupported on the Pro reasoning option. "State is not retained across chat threads." No developer API or package is documented. |
| **Claude custom visuals** | HTML: "Claude builds them using HTML". Downloads are `.svg` or `.html`. | Inline in the answer, on web and desktop. | Not described in the vendor pages. | Beta. "They don't render on Claude for iOS or Claude for Android." "Ephemeral by default"; kept only by copy, download or saving as an artifact. |
| **Claude Artifacts** | A document, page or small tool that Claude writes. | "In its own window beside your conversation", persistent and shareable. | Not described in the help article. | 100 MB and 25,000 documents of storage per artifact; uploads to 20 MB each (2 MB for SVG). |
| **MCP Apps (`ui://`)** | A tool call. The tool descriptor carries `_meta.ui.resourceUri`; the result carries `content` and `structuredContent`. | The host reads the `ui://` resource (`text/html;profile=mcp-app`) with `resources/read`, mounts it in an iframe and talks JSON-RPC over `postMessage` (`ui/initialize`, `ui/notifications/tool-input`, `tool-input-partial`, `tool-result`, `size-changed`). Theme, locale and CSS variables arrive in the host context. | Sandboxed iframe; a web host must use a sandbox proxy on a different origin. Default CSP is `default-src 'none'` with `connect-src 'none'`; extra origins only through `_meta.ui.csp`. | An optional extension (`io.modelcontextprotocol/ui`) that host and server negotiate. Tools "MUST return meaningful content array even when UI is available". The specification gives no numeric limits. |

Sources: [OpenAI announcement, "How Intelligent UI works"](https://openai.com/index/gpt-6-for-everyone/#how-intelligent-ui-works) ·
[OpenAI Help Center, Intelligent UI](https://help.openai.com/en/articles/20001598-intelligent-ui-in-chatgpt) ·
[Claude Help Center, custom visuals](https://support.claude.com/en/articles/13979539-custom-visuals-in-chat-and-cowork) ·
[Anthropic announcement of inline visuals](https://claude.com/blog/claude-builds-visuals) ·
[Claude Help Center, artifacts](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them) ·
[MCP Apps specification 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) ·
[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview).

Two families come out of this.

- **A fixed catalogue filled by the model** (Intelligent UI). The vendor owns the components and the model
  chooses and fills them. OpenAI describes the result as working "across web and mobile". Its pages leave open
  whether a generated tool, such as the calculator it shows, carries model-written logic.
- **Authored HTML inside a sandbox** (custom visuals, artifacts, MCP Apps). Anything can be drawn, and the price
  is an isolation boundary, a bridge protocol and a frame per visual. Claude's inline visuals do not render on
  its phone apps at all.

The requirement names a fixed component set, no arbitrary HTML or JavaScript from transcripts, and the phone. That
is the first family. The public evidence leaves OpenAI's component encoding undisclosed, so Delegatus has to
choose its own wire format, which is section 2.

## 2. How an agent emits a component here

### What the code does today

**Assistant text is one path for both engines and both feeds.**

- Claude: an assistant record's `text` part goes to `addProse` (`src/components/feed/parse.ts:3731-3732`).
- Codex: an `agent_message` event and a `response_item` assistant message both go to `addCodexAssistant`
  (`src/components/feed/parse.ts:3461-3462`, `:3542-3543`, `:2253`).
- Both produce the same `prose` item (`src/components/feed/parse.ts:288`, `:2227-2251`), and the
  `conversation_messages` reader normalises the same text (`src/lib/session/reader.ts:203`, `:234`, `:303`).
- A settled row renders that text with `mdBlocks` (`src/components/feed/FeedItem.tsx:308`); the phone row calls the
  same function (`src/components/feed/FeedItem.tsx:257`). The phone conversation mounts the desktop pane
  (`src/components/mobile/MobileFocusView.tsx:742`), so there is one feed implementation.
- A live row renders the growing text with `StreamingMd`, in both places a live turn is drawn
  (`src/components/conversation/LiveTurnRows.tsx:479`, `src/components/LogFeed.tsx:2221`). The streaming machine
  consumes complete lines and must arrive at exactly what `mdBlocks` renders
  (`src/components/feed/markdown.tsx:468-474`, `:705-707`).
- A fenced block has exactly two construction sites: the settled pass (`src/components/feed/markdown.tsx:480-489`)
  and the closing branch of the live run (`:657-660`). While a fence is open, its lines are shown verbatim
  (`:662-665`). Both sites build `CodeBlock` (`:95-118`). The Markdown document preview is a third caller
  (`src/components/feed/markdownDocument.tsx:199`).
- GFM tables already render as real tables, live and settled (`src/components/feed/markdown.tsx:377-418`, `:650-656`).

**An MCP call is three record shapes, bounded for display, and nearly blind while live.**

- Claude writes `tool_use` plus `tool_result`. Codex writes a code-mode `exec` script with one `McpToolCall`
  completion event per nested call, or a direct `function_call`, or the legacy begin/end pair
  (`docs/design/codex-mcp-call-rendering-brief.md:50-57`). No start record exists for nested Codex calls (`:55`).
- Arguments and results pass through `boundedMcpRecord`: 24,000 characters in total, 4,000 per string, 40 items
  per array, depth 8 (`src/components/feed/parse.ts:990-1015`, applied at `:2366-2367`). A 60-row table or a
  90-point series would lose its tail in the feed.
- The live overlay keeps 256 characters per argument string, 12 keys and 2 KiB per call
  (`src/lib/runtime/liveTurn.ts:9-13`), and the live MCP row is one summary line with no result
  (`src/components/conversation/LiveTurnRows.tsx:266-275`). A component passed as tool arguments cannot be drawn
  until the transcript record lands.
- Consecutive tool rows fold into a collapsed group, which is where a Codex call would sit
  (`src/components/feed/parse.ts:1135-1137`).

**The MCP client is the engine CLI.** It talks to the `viewer` server, and the Viewer reads transcripts
afterwards. A tool descriptor's `_meta.ui.resourceUri` never reaches a transcript. The server registers
input schemas and instructions and no UI resources (`src/lib/mcp/server.ts:5568-5580`). The only frame the product
mounts is the document preview, in an opaque-origin sandbox without `allow-same-origin`
(`src/lib/artifact/frameScope.ts:107-115`, `src/components/preview/DocumentPanes.tsx:162-165`).

### The three candidates

| | A · fenced block in the answer text | B · MCP render tool, bounded schema | C · `ui://` resource |
|---|---|---|---|
| Claude transcript | Verbatim in the assistant text | `tool_use` input | As B, plus a resource the transcript does not hold |
| Codex transcript | Verbatim in the assistant text | Inside an `exec` script and a completion event; two older shapes | As B |
| Identical for both engines | **Yes**, one `prose` path | No: three shapes to normalise, and the 40-item display bound to lift | No |
| Live, while the agent writes | **Yes**: the block arrives with the text deltas and renders when its fence closes | No: live arguments are clipped to 256 characters; the component appears after the call settles | No: also needs a frame to load |
| After reload or rescan | **Yes**: the text is the record | Yes, from the bounded record once the bound is lifted | Only with a server-side resource store beside the transcript |
| Phone feed | **Yes**, same renderer | Yes, as a tool row, inside a folded group for Codex | A frame per component in a long, virtualised feed |
| Cost per component | Output tokens for the block | A tool round trip: the model stops, waits, resumes | Round trip plus frame start |
| Other engines and readers | Any engine that writes text; a terminal or GitHub shows a readable block | Only sessions that mount the `viewer` server | Only an MCP Apps host |
| Feedback to the model on a bad block | None; the feed falls back to the raw block | **Yes**: schema refusal, retry in the same turn | As B |
| New machinery | A registry switch at two call sites | A tool, three normalisers, a live path, group rules | A host: second origin, proxy, bridge, sizing, teardown |

Candidate A is the only one that is the same for Claude and Codex, in the live stream, after a rescan and on the
phone. Its one weakness is the absence of validation feedback; the raw-block fallback (section 3) bounds the damage
to "the reader sees the data as text", and the block grammar is kept small enough for that to be rare.

Candidate C adds a second origin and a bridge to draw components that Delegatus itself owns. Its benefit is
portability to other hosts, which this requirement does not ask for.

### The block grammar

- **Diagrams: ```` ```mermaid ````.** GitHub draws the same block natively in a document or a pull request
  ([GitHub documentation](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-diagrams)),
  and the MCP documentation itself uses it. It is an established text syntax, so no schema of ours needs teaching.
- **Tables: an ordinary GFM table.** Nothing new is emitted; the existing table gains sorting.
- **Charts: ```` ```chart ```` with one JSON object.** Later components use the same pattern: ```` ```timeline ````,
  ```` ```metrics ````, ```` ```compare ````.

```chart
{"type": "line", "title": "Cost per day", "unit": "$",
 "x": ["24.11", "25.11", "26.11"],
 "series": [{"name": "Claude", "data": [41.2, 38.0, 44.7]},
            {"name": "Codex", "data": [18.9, 22.4, 20.1]}]}
```

`type` is `line`, `bar`, `area` or `scatter`; a scatter series holds `[x, y]` pairs and has no shared `x`. The
block carries data and labels only: no colours, no URLs, no markup.

The grammar reaches agents through the instructions the `viewer` MCP server already sends to every session that
mounts it (`src/lib/mcp/server.ts:5575`): one short paragraph naming the blocks and when a figure beats prose. A
session without it writes none, and nothing breaks.

**Why the body is one whole JSON object.** A line-oriented body would let a chart grow point by point, since the
streaming machine works per line. A chart of a dozen points is a few hundred output tokens, so its block is open
only briefly (an estimate, unmeasured here), and a chart that rescales its axis on every row is worse to watch
than one that appears whole. The block renders when its fence
closes; until then the row shows a placeholder of the component's height. That keeps one parse, one schema and
the rule that live and settled rendering are the same function. Growth during the block is deferred.

## 3. How Delegatus renders it safely

**One registry, two call sites.** A map from fence language to component (`chart`, `mermaid`, later `timeline`,
`metrics`, `compare`) is consulted where `CodeBlock` is built today (`src/components/feed/markdown.tsx:488`,
`:659`) and in the document preview (`src/components/feed/markdownDocument.tsx:199`). Tool output keeps calling
`CodeBlock` directly (`src/components/feed/cards/OutputPreview.tsx:85`), so the output of a command never becomes
a component. An open fence with a registered language shows the placeholder in place of its verbatim lines
(`src/components/feed/markdown.tsx:662-665`); the run already records its language (`:593`).

**Nothing from a transcript is executed or injected.**

- A chart, and every later JSON component, is parsed with `JSON.parse`, validated with a zod schema (zod is
  already a dependency, `package.json:70`), and drawn as React SVG and DOM nodes. Every string is a text node.
  Series colours come from the palette by index.
- A diagram goes through the Mermaid renderer at `securityLevel: "strict"`, which encodes HTML in labels and
  disables click handlers ([Mermaid usage](https://mermaid.js.org/config/usage.html)), with HTML labels off.
  `mermaid.parse` returns the diagram type before anything is drawn, and only an allow-list proceeds: flowchart,
  sequence, state, architecture and mindmap. The returned SVG passes an element and attribute allow-list before it
  reaches the DOM: no `script`, no `foreignObject`, no `href`, no event attributes, no external `url()`.
- The feed has one `dangerouslySetInnerHTML` today, for highlight.js output
  (`src/components/feed/markdown.tsx:99-102`). The diagram is the second, behind the allow-list above.
- Components receive validated data as props. They make no request, call no tool and read no storage, so there is
  no credential for them to reach. Interactivity is local state: a sort order, a hidden series, a tooltip.
- No new server route is added. The text is already served to the reader of the conversation under the existing
  access checks; a component only changes how that text is drawn.

**Limits.** A block over any limit renders as the raw block.

| Limit | Value | Reason |
|---|---|---|
| Block source | 16 KiB | Below the 20,000-character threshold at which a low-whitespace message becomes a blob chip (`src/components/feed/parse.ts:400-411`) and far below the 64 KiB live text bound (`src/lib/runtime/liveTurn.ts:3`) |
| Chart series | 8 | The categorical palette has eight entries (`src/styles/tokens.css:198-205`) |
| Chart points | 400 per series, 2,000 per chart | A year of days; keeps SVG node count bounded on a phone |
| Chart strings | 120 characters; numbers finite | No layout break, no `NaN` path |
| Diagram source | 8 KiB and 150 lines; node and edge caps set in the renderer configuration | Layout time on a phone |
| Diagram render | 2 s budget, then the raw block | A pathological layout cannot hold the feed |
| Sortable table | 500 rows; above that the table renders unsorted as today | Sort cost per click |
| Components per message | 12; further blocks stay raw | One answer cannot mount unbounded SVG |

**Failure fallback.** Invalid JSON, a schema mismatch, a diagram type off the allow-list, a parse error, a limit
or a renderer exception each produce today's `CodeBlock` with the source and its copy control. A lazy chunk that
fails to load does the same, as highlighting already does (`src/components/feed/highlight.ts:59-88`). The settled
row is authoritative: a live block whose opening fence was trimmed by the live bound shows as text until the
transcript row replaces it.

**Theme and locale.**

- Charts use the existing tokens: series from `--mark-series-1..8`, which have light and dark values
  (`src/styles/tokens.css:198-205`, `:348-355`), and axes, grid and text from the border and text tokens, as the
  current charts do (`src/components/BurndownPanel.tsx:93-114`). A theme change repaints through CSS.
- The Mermaid renderer takes concrete colours, so the diagram is rendered again from the computed token values
  when the theme changes.
- Chart numbers and dates are formatted with `Intl` in the interface locale (`src/lib/i18n/index.ts:41`,
  `src/lib/dateTimeFormatter.ts:5-10`). Component chrome (sort labels, "show as text", legend actions) is
  translated in `en` and `uk`. Titles, series names and diagram labels are the agent's own words and are shown as
  written.

**Hostile input the build must test.** HTML and script in a label or title; a Mermaid `click` or link directive; a
`javascript:` URL in any string; `__proto__` and `constructor` keys; `NaN`, `Infinity` and 1e308; 100,000 points; a
megabyte block; nesting 1,000 deep; bidirectional control characters in a label; an unterminated fence at the end
of a turn; a block cut by the live text bound.

**Performance.** Each renderer loads as its own chunk on first use, the way highlight.js does
(`src/components/feed/highlight.ts:59-95`). Rendering is memoised on the block's source. Rows outside the viewport
already skip layout (`src/app/globals.css:460`), so a component needs a stable height for its placeholder.

## 4. Text fallback for Telegram and bridge reports

| Reader | What it gets | Basis |
|---|---|---|
| Bridge report (board log, voice relay, project Telegram chat) | No component. A report is a summary of at most 120 characters and items of at most 200, so a figure is stated in words | `src/lib/mcp/server.ts:5209-5221`, `src/lib/bridge/reportRender.ts:32-34` |
| Relay answer delivered as plain text | The text projection in place of the block | The relay already flattens Markdown, code included (`src/lib/externalRelay/answerText.ts:3-31`) |
| Speech | The component's title, spoken as "chart: …" | Fenced blocks are dropped from speech today (`src/lib/tts.ts:16-35`) |
| Copy | The block source | The copy control copies the message's Markdown (`src/components/feed/FeedItem.tsx:261`) |
| A message an agent sends to Telegram itself | Figures in words; the instruction paragraph says blocks are for the feed | The bot sends the agent's Markdown as written (`src/lib/telegram/bot/service.ts:1384-1388`) |
| Terminal attach, GitHub | The raw block; GitHub draws Mermaid itself | Text is the record |

The **text projection** is one pure function per component, importable on the server:

- chart: the title, then one line per series with first, last, minimum and maximum, and the values as a compact
  table when there are twelve points or fewer;
- diagram: its title and the Mermaid source, which reads as arrows between names;
- table: the table.

ASCII diagrams are ruled out as the fallback. A Telegram code block on a 390 px phone holds roughly forty
characters per line (an estimate), and box drawings wrap into noise. A rendered PNG sent as a photo is the right
form for Telegram on a phone and is deferred (section 6).

## 5. Libraries

Versions and licences are from the npm registry; sizes are minified and gzip from Bundlephobia for the package
entry. Both were read on 2026-11-30. A real lazy chunk in this build has to be measured in the prototype.

| Library | Version | Licence | Min / gzip | Rendering | Server render, streaming | Verdict |
|---|---|---|---|---|---|---|
| First-party SVG | n/a | repository's own (MIT) | about 0 | React SVG | Pure functions; can run on the server | **Charts** |
| d3-scale, d3-shape | 4.0.3, 3.2.1 | ISC | 51 / 18 KB, 33 / 8 KB | Maths only | Yes | Optional helpers; add only if hand-written ticks prove costly |
| Recharts | 3.11.3 | MIT | 661 / 178 KB | React SVG | Needs a measured container | Not chosen: 178 KB for four chart shapes the repository already draws by hand |
| Chart.js | 4.6.2 | MIT | 208 / 71 KB | Canvas | No | Not chosen: a canvas takes its colours from script, outside the token classes |
| uPlot | 1.6.32 | MIT | 51 / 22 KB | Canvas | No | Not chosen: same; time series only |
| Observable Plot | 0.6.19 | ISC | 381 / 127 KB | Builds DOM outside React | Needs a document object | Not chosen |
| ECharts | 6.1.0 | Apache-2.0 | 1,115 / 368 KB | Canvas or SVG | Has a server mode | Not chosen: size |
| **Mermaid** | 12.4.0 | MIT | 677 / 163 KB entry, diagram chunks on top | SVG string | Documented for the browser; `render` is asynchronous | **Diagrams** |
| beautiful-mermaid | 1.1.3 | MIT | 1,620 / 482 KB | SVG or text, synchronous | No DOM needed; themes through CSS variables | Not chosen now; see below |
| @viz-js/viz (Graphviz) | 3.31.0 | MIT | 1,361 / 486 KB | WebAssembly to SVG | Yes | Deferred: a second diagram language |
| @dagrejs/dagre | 3.1.4 | MIT | 47 / 16 KB | Layout only | Yes | Only for an own graph renderer, which is deferred |
| elkjs | 0.12.2 | EPL-2.0 or GPL-3.0-or-later | 1,466 / 448 KB | Layout only | Yes | A dependency of both Mermaid renderers; see the licence note |

**Charts are first-party.** The repository already draws five charts by hand in SVG with tooltips, legends and
tokens, and ships no chart library: the activity day chart (`src/components/activity/ActivityDayChart.tsx:13-21`)
with its shared tooltip and marks (`src/components/activity/marks.tsx:1-27`), the activity rhythm
(`src/components/activity/ActivityRhythm.tsx`), the burndown (`src/components/BurndownPanel.tsx:93-114`), the
account sparkline (`src/components/AccountSparkline.tsx`) and the task spend view
(`src/components/kanban/TaskSpend.tsx`). Four chart shapes in the same style avoid a 178 KB dependency and
inherit light, dark and the palette.

**Diagrams use Mermaid.** The same block is drawn by GitHub without Delegatus. It has a diagram type for every
kind the requirement names, [architecture](https://mermaid.js.org/syntax/architecture.html) and
[mindmap](https://mermaid.js.org/syntax/mindmap.html) trees included, and its strict mode is documented.
`beautiful-mermaid` has real advantages (synchronous, no DOM, CSS-variable theming, a text renderer; see its
[README](https://github.com/lukilabs/beautiful-mermaid)). It is younger, covers flowchart, state, sequence, class,
entity and XY diagrams with no architecture or mindmap type, documents no sanitisation, and its single chunk is
three times Mermaid's entry. It becomes the candidate when diagrams must be rendered on the server.

**Licence note.** The registry lists `elkjs` (EPL-2.0 or GPL-3.0-or-later) among the dependencies of
`mermaid@12.4.0` and of `beautiful-mermaid@1.1.3`. The build stage confirms which Mermaid chunks include it. The
allow-listed diagram types should be configured so that the layout shipped in `dist` is MIT-licensed, or the EPL
notice is added to the package.

**What the repository already ships** (`package.json:58-70`): `highlight.js` with a lazy-chunk pattern, `zod`,
`saxes` (an XML parser, usable for the SVG allow-list), `sharp` (rasterises SVG, for the deferred Telegram image),
`happy-dom` for component tests, `lucide-react` icons and the eight-colour series palette in
`src/styles/tokens.css`.

## 6. Recommendation

**Emit components as fenced blocks in the answer text and draw them with a fixed, first-party registry in the one
Markdown renderer the desktop and phone feeds share.** Diagrams are ```` ```mermaid ````, charts are ```` ```chart ````
with a small JSON object, and tables are the GFM tables agents already write. No tool, no frame and no new
server path are added, and an unreadable block is shown as the text it is.

This is the only candidate in section 2 that is identical for Claude and Codex, live and after a rescan, on the
desktop and on the phone. It is also the smallest: a switch at two call sites.

### First build (stage 3, after the prototype is approved)

1. **Chart**: line, bar (grouped and stacked), area, scatter; axes, tooltip, a legend that hides and shows a
   series; light and dark; `en` and `uk` number and date formats.
2. **Diagram**: Mermaid flowchart, sequence, state, architecture and mindmap, strict mode, token colours, a
   "show as text" switch, sideways scroll inside its own box on the phone.
3. **Table**: the existing GFM table gains sort by column (text, number, date detected per column), a visible sort
   mark and a keyboard path. Every table already in every transcript gains it.
4. The registry, the placeholder for an open fence, the limits and the fallback of section 3, the text projection
   of section 4, and the paragraph in the server instructions.

### Prototype (stage 2): eight examples

Each is shown in the conversation feed at 390, 768 and 1440 px, in both themes, in `uk` and `en`, through the
conversation-window driver and the phone driver the project already has
(`src/components/conversation/conversationWindow.browser.test.tsx`,
`src/components/mobile/issue1671Evidence.browser.test.tsx`).

| # | Example | Component | What it has to prove |
|---|---|---|---|
| 1 | Cost per day, two engines, 14 days | Line chart | Tooltip, legend, currency unit, dark palette |
| 2 | Lanes finished per day by outcome | Stacked bar chart | Stacking, three series, a zero day |
| 3 | Tokens per day by model | Area chart | Large numbers, compact axis labels in both locales |
| 4 | Review rounds against lane duration | Scatter chart | Two numeric axes, overlapping points |
| 5 | Lane schema: build, review, fix loop, merge, deploy | Flowchart | A back edge, edge labels, 390 px fit |
| 6 | Architecture: Viewer, runtime host, engines, MCP server, state | Architecture diagram | Groups, crossing edges, sideways scroll on the phone |
| 7 | Open lanes: stage, model, age, rounds | Sortable table | Numeric and date sort, a wide table on the phone |
| 8 | Deploy timeline with three key metrics | Timeline and metrics | Whether the second-build components are wanted, and in what form |

Three states accompany the set: a block whose fence is still open (the placeholder), a block that fails
validation (the raw block), and one long answer holding a chart, a diagram and a table together.

### Validation against the requirement

| Asked for | Answer |
|---|---|
| Any agent, either engine, the seat, any conversation | Plain answer text; no tool or permission involved |
| In the feed and on the phone | One renderer serves both (section 2) |
| While the agent writes | The block renders when its fence closes, during the turn, ahead of the transcript row |
| Charts with tooltips and a legend, light and dark | First build |
| Sequence, flow, architecture, state, trees | First build, through Mermaid |
| Sortable tables | First build |
| Timelines, comparison cards, key metrics | Prototyped in example 8; built second |
| Optional interactivity without credential access | Sort and series toggle; components are data-only (section 3) |
| Fixed set, no arbitrary HTML or JavaScript, limits, fallback | Section 3 |
| Text fallback for Telegram | Section 4 |

## 7. What this investigation could not confirm

- **Intelligent UI's wire format.** OpenAI documents the component library and the compiler and publishes neither
  the format nor a package. Sought in the announcement and the Help Center.
- **The sandbox of Claude's inline visuals.** The vendor pages say HTML and do not describe isolation.
- **Real chunk sizes here.** The sizes in section 5 are package entries. The prototype records the chunks a
  production build emits for the chart and for one flowchart.
- **How often each engine writes a valid block**, `chart` or `mermaid`, from the instruction paragraph alone. No
  engine was run. The prototype's acceptance includes one real turn per engine for each block, checked live and
  again after a rescan.

None of these changes the recommendation; each has a named check in a later stage.

## Deferred — not currently justified

- **An MCP render tool.** It would give the model schema feedback. It costs a round trip per figure, three
  transcript shapes and a live path that cannot show arguments. Revisit if invalid blocks prove common in use.
- **An MCP Apps (`ui://`) host.** Revisit when a component must also run in another vendor's host.
- **Timeline, metrics and comparison components.** Second build, once example 8 has an answer.
- **Filters and richer controls** beyond sorting and series toggles.
- **Growth of a component while its own block streams.** Needs a line-oriented body or a partial parser.
- **A rendered image for Telegram.** Charts are pure SVG and `sharp` is present; diagrams would need a renderer
  that works without a DOM.
- **Graphviz and an own graph schema.** A second diagram language has no asker yet.
- **Export, download and saved component state.** The block in the transcript is the saved form.
