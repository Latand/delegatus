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
document and no prior design for charts or diagrams in the feed. This revision follows one review round. It read
code and vendor documents and ran scratch probes in a headless browser and under Bun; section 8 lists each probe
with its conditions. It ran no engine and built no product code; section 7 lists what that leaves unconfirmed.

## 1. How the three products deliver components

| | What the model emits | How the host renders | Isolation and permission, as documented | Limits |
|---|---|---|---|---|
| **ChatGPT Intelligent UI** | Undisclosed. OpenAI says the model was trained to "compose responses using text, visuals and interactive elements" and names no output format. | "A library of native, streamable components" plus "a compiler that processes the interface as the model generates it", so the interface "appear[s] progressively". | Undescribed. | Chat tab only: "not in the Work tab", "not available in Voice", unsupported on the Pro reasoning option. "State is not retained across chat threads." No developer API or package is documented. |
| **Claude custom visuals** | HTML: "Claude builds them using HTML". Downloads are `.svg` or `.html`. | Inline in the answer, on web and desktop. | Undescribed in the vendor pages. | Beta. "They don't render on Claude for iOS or Claude for Android." "Ephemeral by default"; kept only by copy, download or saving as an artifact. |
| **Claude Artifacts** | Generated code: "Describe what you want, Claude writes the code, and the app runs on Anthropic's infrastructure." | "It opens beside your conversation"; a control shows the code. Claude Code publishes session output as "a live interactive page at a private URL" that "updates in place as your session continues". | Consent is documented: "The first time an artifact needs a connected app, Claude shows which apps and tools it will use and asks you to approve them", and new artifacts "ask you for permission the first time they want to use Claude". The frame, origin and bridge that isolate the running code are undescribed. | Storage of "100 MB of data and 25,000 documents" per artifact; uploads to 20 MB each (2 MB for SVG); legacy artifacts 20 MB of text. |
| **MCP Apps (`ui://`)** | A tool call. The tool descriptor carries `_meta.ui.resourceUri`. The result is a standard `CallToolResult`: `content` is required ("Tools MUST return meaningful content array even when UI is available") and `structuredContent` is optional, "optimized for UI rendering (not added to model context)". | The host reads the `ui://` resource (`text/html;profile=mcp-app`) with `resources/read`, mounts it in an iframe and talks JSON-RPC over `postMessage` (`ui/notifications/tool-input`, `tool-input-partial` zero or more times, `tool-result`). | Specified: a web host "MUST wrap the View" in a sandbox proxy, and "The Host and the Sandbox MUST have different origins." The default CSP is `default-src 'none'` with `connect-src 'none'`; extra origins only through `_meta.ui.csp`. | An optional extension (`io.modelcontextprotocol/ui`) that host and server negotiate. The specification gives no numeric limits. |

Sources: [OpenAI announcement, "How Intelligent UI works"](https://openai.com/index/gpt-6-for-everyone/#how-intelligent-ui-works) ·
[OpenAI Help Center, Intelligent UI](https://help.openai.com/en/articles/20001598-intelligent-ui-in-chatgpt) ·
[Claude Help Center, custom visuals](https://support.claude.com/en/articles/13979539-custom-visuals-in-chat-and-cowork) ·
[Anthropic announcement of inline visuals](https://claude.com/blog/claude-builds-visuals) ·
[Claude Help Center, artifacts](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them) ·
[MCP Apps specification 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) ·
[MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview).

Two families come out of this.

- **A fixed catalogue filled by the model** (Intelligent UI). The vendor owns the components and the model
  chooses and fills them. OpenAI describes the result as working "across web and mobile". Its pages leave open
  whether a generated tool, such as the calculator it shows, carries model-written logic.
- **Authored HTML or code that a host runs** (custom visuals, artifacts, MCP Apps). Anything can be drawn. MCP
  Apps specifies what that costs a web host: a second origin, a proxy frame, a bridge protocol and a content
  policy. Anthropic documents the generated code, the hosted execution and the consent prompts, and leaves its
  isolation mechanism undescribed. Claude's inline visuals do not render on its phone apps at all.

The requirement names a fixed component set, no arbitrary HTML or JavaScript from transcripts, and the phone. That
is the first family. The public evidence leaves OpenAI's component encoding undisclosed, so Delegatus has to
choose its own wire format, which is section 2.

## 2. How an agent emits a component here

### What the code does today

**Assistant text is one path for both engines and both feeds.**

- Claude: each `text` part of an assistant record goes to `addProse` (`src/components/feed/parse.ts:3731-3732`).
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
- A fenced block is built as `CodeBlock` (`src/components/feed/markdown.tsx:95-118`) in two functions and on three
  occasions. The settled pass builds it whether the scan stopped on a closing fence or ran to the end of the text
  (`:480-488`; the test at `:486` is the only trace of the difference). The live run builds it when a closing
  line arrives (`:712`, `:657-658`), provisionally when the last line is a closing fence whose newline has not
  arrived (`:889-893`), and when a completed message ends with the fence still open (`:879-881`). While a fence
  is open its lines are shown verbatim (`:662-665`).
- `mdBlocks` is called well beyond the assistant row: for the operator's own messages
  (`src/components/feed/UserMessageRow.tsx:126`, `:131`), messages between agents
  (`src/components/feed/FeedItem.tsx:438`, `:441`), protocol, review and mandate cards
  (`src/components/feed/cards/ProtocolMessage.tsx:104`, `ReviewCard.tsx:79`, `:95`, `MandateCard.tsx:128`) and
  the Telegram reports panel (`src/components/TelegramReports.tsx:282`). The Markdown document preview parses
  fences on its own (`src/components/feed/markdownDocument.tsx:58-65`, `:198-201`), and tool output calls
  `CodeBlock` directly (`src/components/feed/cards/OutputPreview.tsx:85`).
- Pipe tables render as real tables, live and settled (`src/components/feed/markdown.tsx:377-418`, `:650-656`).
  The parser reads a subset of GFM: a row must start and end with a pipe (`:367`), and a cell is whatever sits
  between two pipes (`:381-385`), so a table without outer pipes stays text and an escaped pipe splits its cell
  (both are valid in the [GFM table specification](https://github.github.com/gfm/#tables-extension-)). Cells go
  through the inline pass, which draws links and images (`:345-349`, `:396-409`).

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
(`src/lib/artifact/frameScope.ts:107-116`, `src/components/preview/DocumentPanes.tsx:162-165`).

### What the transport gives: live, reload and their limits

"While the agent writes" and "the same after a reload" hold inside these bounds, which the earlier revision of
this document overstated.

- **A hosted conversation streams.** Both structured hosts emit text deltas
  (`src/lib/runtime/claudeStreamBrokerHost.ts:2642-2645`, `src/lib/runtime/codexAppServerHost.ts:5191-5200`), and
  the feed draws them as a live overlay ahead of the transcript (`src/components/LogFeed.tsx:479-489`).
- **A transcript-only conversation does not.** A session started in a terminal, or an imported one, has no host,
  and the overlay is looked up by host session (`src/hooks/useRuntime.ts:227-234`). Its feed advances record by
  record, so a component appears when the assistant record that holds it lands. No feed change adds deltas
  here: the engine process is not connected to a host, and streaming it means hosting the session, which is a
  different piece of work (Deferred).
- **A block lives inside one text item.** Each Claude `text` part and each Codex agent message becomes its own
  row (`src/components/feed/parse.ts:3731-3732`). The review's reducer probe confirmed it: a complete block
  survived both engines, and a block spanning two Claude text parts became two rows, neither of which holds a
  closed fence. Such a block stays text.
- **A dense answer over 20,000 characters becomes a chip.** A text with under 2 % whitespace is drawn as a blob
  (`src/components/feed/parse.ts:400-411`, applied to assistant text at `:2239`). The review reproduced it on
  both engines with a small chart inside a 20.5k low-whitespace answer. Compact JSON has no whitespace, so
  component blocks themselves can push an ordinary answer over that line. **Required feed change:** the blob
  test measures the text with its closed component blocks removed. An answer of ordinary prose plus compact
  blocks then keeps its components after a reload; an answer whose remaining text is itself a blob stays a chip,
  as today.
- **The live text bound is 64 KiB** (`src/lib/runtime/liveTurn.ts:3`). A block whose opening fence was trimmed
  shows as text until the transcript row replaces it.
- **The grammar is advertised to sessions that mount the `viewer` MCP server**, through its instructions
  (`src/lib/mcp/server.ts:5575`). Those are the sessions Delegatus launches, on both engines. A session without
  the server never sees the paragraph. A `mermaid` block it writes on its own still draws; it will not write
  `chart` blocks unless a project instruction file describes them.

### The three candidates

| | A · fenced block in the answer text | B · MCP render tool, bounded schema | C · `ui://` resource |
|---|---|---|---|
| Claude transcript | Verbatim in the assistant text | `tool_use` input | As B, plus a resource the transcript does not hold |
| Codex transcript | Verbatim in the assistant text | Inside an `exec` script and a completion event; two older shapes | As B |
| Identical for both engines | **Yes**, one `prose` path | No: three shapes to normalise, and the 40-item display bound to lift | No |
| Live, while the agent writes | **Yes in a hosted conversation**: the block arrives with the text deltas and draws when its fence closes. Transcript-only: when the record lands | No: live arguments are clipped to 256 characters; the component appears after the call settles | No: also needs a frame to load |
| After reload or rescan | **Yes**, for a block inside one text item and within the limits above; the text is the record | Yes, from the bounded record once the bound is lifted | Only with a server-side resource store beside the transcript |
| Phone feed | **Yes**, same renderer | Yes, as a tool row, inside a folded group for Codex | A frame per component in a long feed |
| Cost per component | Output tokens for the block | A tool round trip: the model stops, waits, resumes | Round trip plus frame start |
| Other engines and readers | Any engine that writes text; a terminal or GitHub shows a readable block | Only sessions that mount the `viewer` server | Only an MCP Apps host |
| Feedback to the model on a bad block | None; the feed falls back to the raw block | **Yes**: schema refusal, retry in the same turn | As B |
| New machinery | An opt-in switch at four call sites, one blob-test change, and one hidden render frame for diagrams | A tool, three normalisers, a live path, group rules | A host: second origin, proxy, bridge, sizing, teardown |

Candidate A is the only one that takes the same path for Claude and Codex, in the live stream, after a rescan
and on the phone. Its one weakness is the absence of validation feedback; the raw-block fallback (section 3)
bounds the damage to "the reader sees the data as text", and the block grammar is kept small enough for that to
be rare.

Candidate C adds a second origin and a bridge to draw components that Delegatus itself owns. Its benefit is
portability to other hosts, which this requirement does not ask for.

### The block grammar

- **Diagrams: ```` ```mermaid ````**, of three types: `flowchart` (or `graph`), `sequenceDiagram` and
  `stateDiagram-v2`. Architecture is drawn as a flowchart with `subgraph` groups and a tree as a top-down
  flowchart. GitHub draws the same block natively in a document or a pull request
  ([GitHub documentation](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/creating-diagrams)).
  It is an established text syntax, so no schema of ours needs teaching. Other Mermaid types stay raw blocks in
  the first build (section 5 gives the measured reason).
- **Tables: a pipe table in the subset the feed already parses.** Every row starts and ends with a pipe, the
  second row is the delimiter row, and no cell contains a pipe character. The instruction paragraph says so.
  Nothing new is emitted; a table in an assistant answer gains sorting.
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

**Why the body is one whole JSON object.** A line-oriented body would let a chart grow point by point, since the
streaming machine works per line. A chart of a dozen points is a few hundred output tokens, so its block is open
only briefly (an estimate, unmeasured here), and a chart that rescales its axis on every row is worse to watch
than one that appears whole. The block draws when its fence closes; until then the row shows a placeholder of
the component's height. That keeps one parse, one schema and the rule that live and settled rendering are the
same function. Growth during the block is deferred.

### When a block becomes a component

One eligibility rule is shared by the live and the settled pass, and both record it on the block they build.

1. The opening line's info string is exactly a registered language.
2. **A closing fence line has been seen.** In the settled pass that is a scan that stopped on a closing line
   (`i < lines.length` at `src/components/feed/markdown.tsx:486`). In the live pass it is a close through `:712`,
   or the provisional close at `:889`, where the closing line is the last line and its newline has not arrived.
   If that last line later stops being a closing fence, the block returns to the open placeholder.
3. The body passes validation and the limits of section 3.

A block that ends because the message ended (`:879-881` live, the end of the scan in the settled pass) is
**interrupted**. It never becomes a component, even when its body is valid: it is drawn as today's `CodeBlock`
with its source and copy control, at live completion and after a reload alike. The review's probe showed why the
rule has to be explicit: valid chart JSON with no closing fence produced an open live run and then a
`CodeBlock` on both paths, so a registry substituted at the two construction sites would have drawn it.

## 3. How Delegatus renders it safely

### Where the registry is active

The registry maps a fence language to a component (`chart`, `mermaid`, later `timeline`, `metrics`, `compare`).
It is an opt-in on the renderer, off by default, and four call sites turn it on: the settled assistant row on
desktop and phone (`src/components/feed/FeedItem.tsx:308`, `:257`) and the two live assistant rows
(`src/components/conversation/LiveTurnRows.tsx:479`, `src/components/LogFeed.tsx:2221`). Table sorting follows
the same switch.

Every other caller listed in section 2 keeps today's rendering: the operator's messages, messages between
agents, protocol, review and mandate cards, the reports panel, the document preview and tool output. A `chart`
fence in a Markdown file or in a command's output stays a code block. The requirement is about an agent's
answer, and a wider switch would make ordinary files and pasted logs active.

### Charts and the later JSON components

A chart is parsed with `JSON.parse`, validated with a zod schema (zod is a dependency, `package.json:70`), and
drawn as React SVG and DOM nodes. Every string is a text node. Series colours come from the palette by index.
The component receives validated data as props, makes no request, calls no tool and reads no storage, so there
is no credential for it to reach. Interactivity is local state: a hidden series, a tooltip.

### Diagrams: Mermaid never runs in the Viewer document

The earlier revision ran Mermaid in the feed's own document at `securityLevel: "strict"` and filtered the SVG it
returned. The review found that too late a boundary, and the probes agree.

| Observed with Mermaid 12.4.0, strict mode, in a headless browser (section 8, probes A to C and E) | Result |
|---|---|
| A benign eight-line flowchart with a `classDef` and a `style` rule, rendered in a host page | 131 elements were added to the host document, the first a `div` under `body`; a 22,469-character `<style>` carrying the diagram's class rule entered the live SVG before drawing. Sanitising runs afterwards, at serialisation (`dist/mermaid.core.mjs:1329-1354`, `:1377-1380`, `:1408` in the npm package; [the same code at its source revision](https://github.com/mermaid-js/mermaid/blob/9f93a44/packages/mermaid/src/mermaidAPI.ts#L541-L683)) |
| A label holding an `<img>`, with an `init` directive or front matter that turns HTML labels back on while the site configuration turns them off | The override was honoured, because `htmlLabels` is outside the default secure keys (`secure`, `securityLevel`, `startOnLoad`, `maxTextSize`, `suppressErrorRendering`, `maxEdges`). The host page requested the image URL and sent its cookie with it. Both variants |
| The same sources in a frame with `sandbox="allow-scripts"` and `default-src 'none'` | Origin `null`; `document.cookie` and `localStorage` throw `SecurityError`; the host gained no element and cannot read the frame; the policy refused both image loads; the loopback server received no request |
| The frame's configuration with the overridable keys added to `secure` | No `foreignObject` in the output and no request. A `click … href` directive still produced an `<a>` with its URL, in strict mode |
| A hostile SVG (script, `@import`, CSS `url()`, font, `<image>`, `<use>`, `foreignObject` with an image, a link) shown as `<img src="blob:…">` | No request, no script run, a click navigates nowhere. The same markup assigned through `innerHTML` made six requests |

The design that follows from it:

1. **One hidden render frame per conversation view**, created when the first diagram needs it. It uses the
   sandbox policy the document preview already uses, `allow-scripts` without `allow-same-origin`
   (`src/lib/artifact/frameScope.ts:107-116`), and its document carries `default-src 'none'`, a `script-src` naming
   only the first-party renderer assets, and `style-src 'unsafe-inline'` for the stylesheet Mermaid builds. It
   has no image, font, connection or frame source. The frame is discarded when the reader leaves the
   conversation, so one frame only ever sees one conversation's diagram text.
2. **Text in, text out.** The host hands the frame one `MessageChannel` port at start and afterwards talks only
   through it: diagram source and the theme's colours go in, an SVG string and the diagram type or an error come
   back. Nothing from the frame is evaluated, and a frame that navigated away loses the port.
3. **The frame's Mermaid configuration is closed to the diagram.** `securityLevel: "strict"`, HTML labels off,
   `layout: "dagre"`, `maxTextSize` and `maxEdges` at the limits below, and `secure` extended with `htmlLabels`,
   `flowchart`, `sequence`, `state`, `layout`, `look`, `theme`, `themeVariables`, `themeCSS`, `fontFamily` and
   `altFontFamily`, so neither a directive nor front matter changes them. The frame asks `mermaid.parse` for the
   diagram type first and answers with an error for any type outside flowchart, sequence and state.
4. **The returned SVG stays inert in the host.** It is never assigned to the DOM as markup. The host
   - refuses a reply over 1 MiB;
   - parses it as strict XML with `saxes` (a dependency, `package.json:67`), which refuses the HTML-serialised
     output an HTML label produces;
   - keeps an allow-list of the SVG shape, text, marker, gradient and filter elements Mermaid emits for the
     three types, plus `style`, `title` and `desc`; it refuses `script`, `foreignObject`, `a`, `image`, `use`
     with an external reference, animation elements, any `on…` attribute, any `href` other than a
     same-document `#fragment`, and any `style` text holding `@import`, `@font-face` or a `url()` other than
     `url(#…)`;
   - shows the result as an image, `<img>` with a `blob:` URL of type `image/svg+xml`. A browser processes an
     SVG image with no script execution, no external references and no interactivity
     ([SVG 2, secure animated mode](https://svgwg.org/svg2-draft/conform.html#secure-animated-mode)), which probe
     E reproduced. Its stylesheet stays inside the image; the feed's stylesheet is untouched.
5. **What the reader keeps:** the diagram's accessible title as the image's alternative text, a "show as text"
   switch that reveals the source with its copy control, and sideways scroll inside the diagram's own box.
   Selecting text inside the drawing is given up.

The renderer assets reach the frame without credentials: static build assets are served after the Host check
and ahead of the perimeter and team gates today (`src/proxy.ts:72-83`). An opaque origin loads an ES module as a cross-origin request, so stage 3
either adds `Access-Control-Allow-Origin` to those assets or ships the renderer as one classic script, and
tests the frame under each perimeter gate the proxy applies.

Residual risk, stated plainly: a script that did run inside the frame, past Mermaid's own strict mode, could
navigate the frame and carry the diagram text it was handed in the address. It reaches no cookie, no storage,
no host element and no other conversation. Ordinary Markdown images in the feed already load a URL the
transcript names (`src/components/feed/markdown.tsx:256-272`).

### The budget for a diagram

Mermaid offers no way to stop a layout. Its `render` calls wait in one promise queue
([source](https://github.com/mermaid-js/mermaid/blob/9f93a44/packages/mermaid/src/mermaid.ts#L308-L325)), and a
layout is synchronous work on the thread that owns the frame. In the probe the sandboxed frame shared the
page's thread: a 10 ms timer in the host page stalled for the whole layout, and a 2,000 ms deadline was noticed
at 2,958 ms. The phone gets no help from skipped off-screen rows either, because that shortcut is turned off
there (`src/components/LogFeed.tsx:408-415`, `src/app/globals.css:455-462`). The design therefore assumes no
preemption anywhere and bounds the work before it starts.

Measured layout time in the frame (probe D; the machine's load average was 10 to 20, so these lean high):

| Diagram | No throttle | CPU throttled 4× |
|---|---|---|
| Flowchart, 5 edges (the benign sample) | 0.06 s | |
| Flowchart, 20 edges | | 0.65 to 0.9 s |
| Flowchart, 40 edges | | 1.0 to 1.6 s |
| Flowchart, 60 edges | | 1.4 to 2.1 s |
| Flowchart, 150 lines (the earlier revision's cap) | 0.42 to 0.69 s | 2.1 to 2.9 s |
| Sequence, 80 messages | | 0.35 to 0.55 s |
| State, 40 transitions | | 1.1 to 1.9 s |

The rules:

1. **Input limits come first** and are enforced by the host before anything is sent: 4 KiB and 50 lines of
   source, with `maxEdges: 50` inside the frame. A diagram over a limit is a raw block. These values are the
   knob: the prototype measures a limit-size diagram at 4× throttle in the phone driver, and the limits are
   lowered until it returns inside the deadline.
2. **One render at a time per page.** A diagram joins the queue when its row comes within one viewport of the
   visible area, and the next render starts only after the feed has seen no scroll or input for 200 ms.
   Reopening a long conversation therefore lays out only the diagrams near the reading position, one per quiet
   interval.
3. **A 2 s deadline per render, measured by the host.** A reply that arrives late, or no reply, expires the
   render: the result is dropped, the block stays raw, its source is remembered as over budget and is not tried
   again on this page, and the frame is removed. A fresh frame mounts on the next demand (82 ms in the probe),
   which also empties whatever Mermaid still held in its queue.
4. **Two expiries in one conversation view stop automatic rendering.** The remaining diagrams show their source
   with a "draw" control that renders that one on request.
5. **A bounded cache.** Drawn SVG is kept in memory by source hash and theme, 64 entries and 8 MiB at most,
   least recently used first out, owned by the diagram module. A live row that settles into its transcript row,
   and a diagram scrolled back into view, cost no second layout.

What this buys: the page can stall once per new diagram, for about the time in the table, while the feed is at
rest. It is the cost of running Mermaid at all. A renderer that works without a DOM can run in a worker and be
stopped; section 5 and the Deferred list say why that is the fallback and what would trigger it.

### Limits

A block over any limit renders as the raw block.

| Limit | Value | Reason |
|---|---|---|
| Placement | Whole inside one assistant text item | Each text part is its own row (section 2) |
| Chart block source | 16 KiB | Far below the 64 KiB live text bound (`src/lib/runtime/liveTurn.ts:3`) |
| Chart series | 8 | The categorical palette has eight entries (`src/styles/tokens.css:198-205`) |
| Chart points | 400 per series, 2,000 per chart | A year of days; keeps SVG node count bounded on a phone |
| Chart strings | 120 characters; numbers finite | No layout break, no `NaN` path |
| Diagram source | 4 KiB and 50 lines; 50 edges | Layout time on a phone (the table above) |
| Diagram render | 2 s deadline, then the raw block | Releases the queue; see the budget rules |
| Diagram output | 1 MiB of SVG | Bounds the XML pass and the image |
| Sortable table | 500 rows; above that the table renders unsorted as today | Sort cost per click |
| Components per message | 12; further blocks stay raw | One answer cannot mount unbounded SVG |
| Component source per message | Excluded from the blob test | An answer of prose plus blocks survives a reload (section 2) |

### Failure fallback

Invalid JSON, a schema mismatch, a diagram type off the allow-list, a parse error, a limit, an expired render, a
refused SVG or a renderer exception each produce today's `CodeBlock` with the source and its copy control. A
lazy chunk that fails to load does the same, as highlighting already does
(`src/components/feed/highlight.ts:59-88`). So does a browser too old for the renderer: its error stays inside
the frame, the reply never comes, and the feed is unaffected. An interrupted block is covered by the eligibility
rule. The settled row is authoritative: a live block whose opening fence was trimmed by the live bound shows as
text until the transcript row replaces it.

### Tables

Sorting is added to `MdTable` for assistant answers. A table is sortable when it has a header row and every
body row has as many cells as the header; a table that fails that test, which is how today's parser reads an
escaped pipe, renders as today with no sort control. Sorting moves whole rows, so a row's cells stay together.
A column is compared as numbers or dates when every cell parses as one, and as text otherwise.

Cells keep ordinary inline Markdown, links and images included. The statement that a component makes no request
covers the chart, the diagram and the sort control; a table cell loads an image exactly as it does today.

### Theme and locale

- Charts use the existing tokens: series from `--mark-series-1..8`, which have light and dark values
  (`src/styles/tokens.css:198-205`, `:348-355`), and axes, grid and text from the border and text tokens, as the
  current charts do (`src/components/BurndownPanel.tsx:93-114`). A theme change repaints through CSS.
- A diagram is an image, so it inherits nothing. The host sends the computed token colours and the system font
  stack (`src/styles/tokens.css:20`) with each request, and the cache is keyed by theme. A theme change queues
  the visible diagrams again under the same budget rules.
- Chart numbers and dates are formatted with `Intl` in the interface locale (`src/lib/i18n/index.ts:41`,
  `src/lib/dateTimeFormatter.ts:5-10`). Component chrome (sort labels, "show as text", "draw", legend actions)
  is translated in `en` and `uk`. Titles, series names and diagram labels are the agent's own words and are
  shown as written.

### Acceptance cases

Each case names the stage that proves it: P is the prototype, B is the first build.

| # | Case | Passes when | Stage |
|---|---|---|---|
| 1 | A flowchart, a sequence and a state diagram | Each is drawn as an image; the host document gains no element besides the component's own | P |
| 2 | Hostile diagrams: an HTML label with a directive and with front matter that re-enable HTML labels, a `click` link, a `javascript:` address, `<script>` in a label, CSS `url()` and `@import` | Each ends as an image without the hostile part or as a raw block; a loopback server receives no request from the page or the frame; a mutation observer on the host sees nothing foreign | P |
| 3 | Hostile data blocks: markup in a title, `__proto__` and `constructor` keys, `NaN`, `Infinity`, 1e308, 100,000 points, a megabyte block, nesting 1,000 deep, bidirectional control characters | A text node or a raw block; no exception reaches the row | B |
| 4 | A diagram built to exceed the deadline, at 390 px with 4× throttle | It falls back to the raw block; the feed scrolls afterwards; the next diagram in the conversation draws; after a second expiry the "draw" control appears | P |
| 5 | A long conversation with twelve diagrams, reopened at 390 px | Only diagrams near the reading position are laid out; one render runs at a time | P |
| 6 | Live to reload, hosted, per engine | The placeholder while the fence is open, the component once it closes and before the turn ends, the same component after a rescan | P from recorded text fed in growing prefixes; B from a real hosted turn per engine |
| 7 | A transcript-only conversation | No overlay; the component appears when the record lands | B |
| 8 | Interrupted block: valid body, no closing fence, message complete | Raw, copyable source at live completion and after reload. A closing fence without its newline draws | P |
| 9 | A block split across two text items; a 20.5k answer of prose plus compact blocks | The split block stays text; the long answer keeps its components after reload | B |
| 10 | A `chart` fence in an operator message, a message between agents, a Markdown file preview and tool output | A code block in all four | B |
| 11 | A table in the documented syntax, sorted by a text, a number and a date column at 390 and 1440 px | Every row's cells stay together; a table with unequal cell counts has no sort control | P |
| 12 | Relay replies, rich and plain, with a chart, a diagram and an unreadable block | The outputs of section 4 | B |
| 13 | A browser below the renderer's floor | Raw block; the rest of the feed works | B |

### Performance

The chart component and the diagram host load as their own chunks on first use, the way highlight.js does
(`src/components/feed/highlight.ts:59-95`). The Mermaid code loads inside the render frame only. A component
reserves a stable height while its block is open or queued, so drawing it moves nothing.

## 4. Text fallback for Telegram and bridge reports

| Reader | What it gets | Where it is decided |
|---|---|---|
| Relay reply, rich or plain | The text projection in place of each component block | One call in `ownerAnswer`, after the scrub and before the rich and plain paths part (`src/lib/externalRelay/ownerRun.ts:376-382`) |
| A message an agent sends to Telegram itself | Figures in words, written by the agent | The send takes the agent's text as plain or HTML and splits it (`src/lib/mcp/bindings.ts:6188-6198`, `src/lib/telegram/bot/service.ts:1198-1224`); nothing is projected |
| Bridge report (board log, voice relay, project chat) | Figures in words, written by the agent | A report is a summary of at most 120 characters and items of at most 200 (`src/lib/mcp/server.ts:5209-5221`, `src/lib/bridge/reportRender.ts:32-34`) |
| Speech | Nothing for the block | Fenced blocks are dropped from speech today (`src/lib/tts.ts:16-35`); unchanged |
| Copy | The block source | The copy control copies the message's Markdown (`src/components/feed/FeedItem.tsx:261`) |
| Terminal attach, GitHub | The raw block; GitHub draws Mermaid itself | Text is the record |

**Relay replies.** Today a rich reply goes out as written, where a fence counts as one block and its body is
skipped by the syntax checks (`src/lib/externalRelay/answerV2.ts:145-146`, `:194-205`), and a plain reply passes
through `relayPlainText`, whose `code` handler keeps the body verbatim (`src/lib/externalRelay/answerText.ts:10`).
Both deliver the chart's JSON; the review ran the sample through `relayPlainText` and this revision repeated it
(probe H). The projection runs once in `ownerAnswer`, on the scrubbed text, and its result is scrubbed again for
the reason `answerText.ts:30-31` gives: rewriting can join pieces of a secret. It therefore covers a rich reply,
a rich reply refused into plain (`ownerRun.ts:400`) and a plain reply, for a final answer and for one set with
the `relay_answer` tool, since both arrive at the same call (`ownerRun.ts:1607-1611`). A reply that carries
mentions is never rewritten (`ownerRun.ts:387` refuses any change to it), so its blocks stay as written. After
projection the existing caps apply unchanged: 32,000 characters rich, 4,000 plain, cut with "…"
(`answerV2.ts:17-18`, `ownerRun.ts:403-404`).

**Direct sends and bridge reports.** The agent supplies prose. The `telegram_bot_send` and `bridge_report`
descriptions and the instruction paragraph each gain one sentence: component blocks draw in the feed only. A
fence sent anyway arrives as literal text.

**The projection** is one pure function per component, importable on the server, with 600 characters per block
as its bound. It emits no Markdown except one plain code fence around diagram source.

A chart, from the sample in section 2. Twelve points or fewer list the values; more give first, last, minimum
and maximum per series:

```text
Chart: Cost per day ($)
x: 24.11, 25.11, 26.11
Claude: 41.2, 38, 44.7 (min 38, max 44.7)
Codex: 18.9, 22.4, 20.1 (min 18.9, max 22.4)
```

A diagram is its source, which reads as arrows between names, in a plain fence. A rich reply shows it in
monospace; `relayPlainText` drops the fence and keeps the lines:

```text
Diagram (flowchart):
flowchart TD
  A[Build] --> B{Review}
  B -- pass --> C[Merge]
  B -- fail --> D[Fix]
  D --> B
```

A block that is unreadable or over a limit is projected as its first 300 characters in a plain fence, followed
by a line holding "…". A table is the table. Probe H passed these three shapes through the relay's own
functions: the rich check accepted each, the chart text came out of `relayPlainText` unchanged, and the diagram
and the cut block lost only their fences.

ASCII drawings are ruled out as the fallback. A Telegram code block on a 390 px phone holds roughly forty
characters per line (an estimate), and box drawings wrap into noise. A rendered image sent as a photo is the
right form for Telegram on a phone and is deferred (Deferred).

## 5. Libraries

Versions and licences are from the npm registry on 2026-11-30. Sizes are the bytes of the named file inside
that version's npm tarball and the same file through `gzip -9`. They measure what upstream distributes. The
chunks a Delegatus build emits are a separate measurement, owed by the prototype.

| Library | Version | Licence | Distributed file: bytes / gzip -9 | Rendering | Server render | Verdict |
|---|---|---|---|---|---|---|
| First-party SVG | n/a | repository's own (MIT) | n/a | React SVG | Pure functions | **Charts** |
| d3-scale, d3-shape | 4.0.3, 3.2.1 | ISC | `dist/d3-scale.js` 30,932 / 6,211 (dependencies apart); `dist/d3-shape.min.js` 30,869 / 7,646 | Maths only | Yes | Optional helpers; add only if hand-written ticks prove costly |
| Recharts | 3.11.3 | MIT | `umd/Recharts.js` 688,111 / 181,635 | React SVG | Needs a measured container | Not chosen: about 180 KB for four chart shapes the repository already draws by hand |
| Chart.js | 4.6.2 | MIT | `dist/chart.umd.min.js` 212,619 / 71,884 | Canvas | Documented on Node with a canvas package ([Chart.js docs](https://www.chartjs.org/docs/latest/getting-started/using-from-node-js)) | Not chosen: a canvas takes its colours from script, outside the token classes |
| uPlot | 1.6.32 | MIT | `dist/uPlot.iife.min.js` 51,081 / 22,009 | Canvas | No | Not chosen: same; time series only |
| Observable Plot | 0.6.19 | ISC | `dist/plot.umd.min.js` 211,860 / 69,454 (d3 apart) | Builds DOM outside React | Needs a document object | Not chosen |
| ECharts | 6.1.0 | Apache-2.0 | `dist/echarts.min.js` 1,121,883 / 367,915 | Canvas or SVG | Has a server mode | Not chosen: size |
| **Mermaid** | 12.4.0 | MIT | Loaded for flowchart, sequence and state with the dagre layout: 32 files, 1,079,377 / 302,433 (probe F) | SVG string, needs a DOM | Browser only | **Diagrams**, inside the render frame |
| beautiful-mermaid | 1.1.3 | MIT; depends on elkjs | `dist/index.js` 335,537 unminified, plus elkjs | SVG or text, synchronous, no DOM | Yes | The worker fallback; see below |
| @viz-js/viz (Graphviz) | 3.31.0 | Wrapper MIT; it embeds Graphviz, which is [EPL-2.0](https://graphviz.org/license/) | `dist/viz-global.js` 1,329,882 / 479,076 | WebAssembly to SVG | Yes | Deferred: a second diagram language, and an EPL notice with it |
| @dagrejs/dagre | 3.1.4 | MIT | `dist/dagre.min.js` 49,377 / 17,251 | Layout only | Yes | Only for an own graph renderer, which is deferred |
| elkjs | 0.12.2 | EPL-2.0 or GPL-3.0-or-later | `lib/elk.bundled.js` 1,649,276 / 478,786 | Layout only | Yes | Kept out; see the Mermaid notes |

**Charts are first-party.** The repository already draws five charts by hand in SVG with tooltips, legends and
tokens, and ships no chart library: the activity day chart (`src/components/activity/ActivityDayChart.tsx:13-21`)
with its shared tooltip and marks (`src/components/activity/marks.tsx:1-27`), the activity rhythm
(`src/components/activity/ActivityRhythm.tsx`), the burndown (`src/components/BurndownPanel.tsx:93-114`), the
account sparkline (`src/components/AccountSparkline.tsx`) and the task spend view
(`src/components/kanban/TaskSpend.tsx`). Four chart shapes in the same style avoid a 180 KB dependency and
inherit light, dark and the palette.

**Diagrams use Mermaid, in three types, with the dagre layout.** It is the syntax GitHub draws and the one
agents already write. What its packaging means here (probe F, the 12.4.0 tarball, sha256 `025eb705…17f515`):

| Loaded | Files | Bytes / gzip -9 |
|---|---|---|
| Entry: import and `initialize` | 19 | 754,800 / 198,894 |
| First flowchart, dagre | 10 | 163,144 / 57,619 |
| First sequence diagram | 2 | 119,096 / 31,917 |
| First state diagram | 1 | 42,337 / 14,003 |
| First architecture diagram (brings cytoscape, which mindmap also needs) | 21 | 1,302,688 / 339,655 |
| The ELK chunk, `elk-QQWTBHY4.mjs` | 1 | 1,622,287 / 507,733 |

- **ELK is Mermaid 12's default layout and is bundled.** The release notes say so ("ELK is now bundled with
  mermaid and is the default layout algorithm"; "loaded as a separate chunk in the ESM builds, so it is only
  fetched when a diagram actually uses it"), and the shipped default configuration holds `"layout": "elk"`
  ([release 12.0.0](https://github.com/mermaid-js/mermaid/releases/tag/mermaid@12.0.0)). The frame sets
  `layout: "dagre"` and locks it. In the probes no ELK chunk was requested for a flowchart, a sequence or a
  state diagram, nor for the `flowchart-elk` keyword.
- **Licence.** Mermaid is MIT and its package names one MIT-licensed port in `THIRD_PARTY_NOTICES`. elkjs is
  EPL-2.0 or GPL-3.0-or-later. A bundler keeps a dynamically imported chunk in its output whether or not it is
  ever requested, so the build stage inspects the emitted chunks: either the ELK module is replaced by an empty
  one and the package ships no EPL code, or the EPL-2.0 notice and a pointer to the source ship beside the
  repository's licence.
- **Architecture and mindmap types are left out.** Either one adds about 340 KB gzip for cytoscape, more than
  the three chosen types together, and both are drawn well enough as flowcharts with groups.
- **Phones.** Mermaid 12 "is now built to target Safari 17.4+ and ES2024" (same release notes). On an older
  phone browser the renderer fails inside the frame and the diagram stays a raw block; charts and tables are
  unaffected. The repository's browser drivers run Chromium, so this floor is validated by no existing driver
  (section 7).

**`beautiful-mermaid` is the worker fallback.** It needs no DOM, so it can run in a worker that the page can
stop, which is the one thing Mermaid cannot offer. Probe G on Bun: a 150-line flowchart in 110 to 380 ms,
unthrottled. It is the younger library and reads a subset: 20 of 28 syntax samples parsed; front matter, a
`graph TB;` header, architecture and mindmap were refused. Its SVG imports a font from a third-party host in
its stylesheet and colours itself with `color-mix()` over CSS variables, which `sharp` rasterised as solid
black. It always carries elkjs. It replaces Mermaid only if the phone measurement of acceptance case 4 cannot
be met by lowering the limits to a size that still fits real diagrams.

**What the repository already ships** (`package.json:58-70`): `highlight.js` with a lazy-chunk pattern, `zod`,
`saxes` (a strict XML parser, used for the SVG allow-list), `sharp` (rasterises SVG, for the deferred Telegram
image), `happy-dom` for component tests, `lucide-react` icons and the eight-colour series palette in
`src/styles/tokens.css`.

## 6. Recommendation

**Emit components as fenced blocks in the assistant's answer text and draw them with a fixed, first-party
registry in the one Markdown renderer the desktop and phone feeds share.** Charts are ```` ```chart ```` with a
small JSON object, drawn as first-party SVG. Diagrams are ```` ```mermaid ```` flowcharts, sequence and state
diagrams, laid out by Mermaid inside one sandboxed render frame and shown as inert images. Tables are the pipe
tables agents already write, with sorting. No tool and no server path are added, and an unreadable, interrupted
or over-limit block is shown as the text it is.

This is the only candidate in section 2 that takes one path for Claude and Codex, live in a hosted
conversation and after a rescan, on the desktop and on the phone.

### First build (stage 3, after the prototype is approved)

1. **Chart**: line, bar (grouped and stacked), area, scatter; axes, tooltip, a legend that hides and shows a
   series; light and dark; `en` and `uk` number and date formats.
2. **Diagram**: flowchart, sequence and state through the render frame of section 3, with its closed
   configuration, the inert image, the budget rules, token colours and a "show as text" switch.
3. **Table**: sorting for tables in assistant answers, with a visible sort mark and a keyboard path.
4. The opt-in registry at the four assistant call sites, the eligibility rule, the placeholder for an open
   fence, the blob-test change, the limits and the fallback of section 3, the relay projection of section 4,
   and the sentences in the server instructions and the two tool descriptions.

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
| 6 | Architecture: Viewer, runtime host, engines, MCP server, state | Flowchart with groups | Groups, crossing edges, sideways scroll on the phone |
| 7 | Open lanes: stage, model, age, rounds | Sortable table | Text, number and date sort; a wide table on the phone |
| 8 | Deploy timeline, three key metrics and one two-option comparison card | Second-build sketches | Whether these three are wanted, and in what form |

States that accompany the set: a block whose fence is still open (the placeholder), a block that fails
validation and an interrupted block (both raw), an over-budget diagram at 390 px (acceptance case 4), a
reopened conversation with twelve diagrams (case 5), and one long answer holding a chart, a diagram and a
table together. The prototype also records the chunks a production build emits and the layout time of a
limit-size diagram at 4× throttle.

**The decision reaches the operator as a form.** The prototype lane ends in a publish stage that calls
`publish_prototype_review` with the numbered frames and its questions; that is the existing decision-form path
(`docs/design/operator-decision-forms.md:122-139`, `:163-185`), and the answer is read back with
`read_prototype_review`. The form schema carries no timer at this revision
(`src/lib/prototypeReview/types.ts`, `input.ts`), so the round is published without one and waits for the
answer. Stage 3 starts only on that answer: which components to build, whether the second-build sketches of
example 8 go ahead, and whether the measured diagram stall on the phone is acceptable.

### Validation against the requirement

| Asked for | Answer |
|---|---|
| Any agent, either engine, the seat, any conversation | Plain answer text; no tool or permission involved. Sessions Delegatus launches are told the grammar; any session's `mermaid` block draws |
| In the feed and on the phone | One renderer serves both (section 2) |
| While the agent writes | In a hosted conversation the block draws when its fence closes, during the turn. A transcript-only conversation draws it when the record lands |
| Charts with tooltips and a legend, light and dark | First build |
| Sequence, flow, architecture, state, trees | First build: sequence, flow and state as their own types; architecture and trees as flowcharts |
| Sortable tables | First build |
| Timelines, comparison cards, key metrics | Sketched in example 8 for a decision; built second |
| Optional interactivity without credential access | Sort and series toggle; components are data-only, and diagram code runs in an origin with no credentials (section 3) |
| Fixed set, no arbitrary HTML or JavaScript, limits, fallback | Section 3 |
| Text fallback for Telegram | Section 4 |

## 7. What this investigation could not confirm

- **Intelligent UI's wire format.** OpenAI documents the component library and the compiler and publishes neither
  the format nor a package. Sought in the announcement and the Help Center.
- **How Anthropic isolates a running visual or artifact.** Its pages document generated code, hosted execution
  and consent, and name no frame, origin or bridge.
- **The diagram stall on a real phone.** Probe D throttled a desktop processor under load. The prototype
  measures the phone driver at 4× and the operator's decision form reports the number.
- **Whether any browser gives the render frame its own thread.** In the probe's headless Chromium it shared the
  page's. The design assumes that everywhere.
- **Mermaid on Safari.** The vendor's floor is 17.4. The installed browser drivers are Chromium only, so the
  first build needs one check on a WebKit engine or a phone, and one below the floor for the fallback.
- **Real chunk sizes here.** Section 5 measures upstream files. The prototype records the chunks a production
  build emits for the chart, the diagram host and the frame's renderer, and whether ELK is among them.
- **How often each engine writes a valid block**, `chart` or `mermaid`, from the instruction paragraph alone. No
  engine was run. Acceptance case 6 includes a real hosted turn per engine.
- **The review's reducer runs.** The split-block and 20.5k results in section 2 are the review's probes; this
  revision read the code they exercise and did not repeat them.

None of these changes the recommendation; each has a named check in a later stage.

## 8. Probes run for this revision

All ran on 2026-11-30 in a scratch directory with private state, against a loopback server on an ephemeral
port. Browser probes used headless Chromium 149.0.7827.55 through `playwright-core` 1.62.1 and Mermaid 12.4.0
unpacked from its npm tarball. The machine's load average was between 10 and 20.

| Probe | Procedure | Observed |
|---|---|---|
| A · host document | `mermaid.render` in a page that had set a cookie, with a mutation observer on the document and a beacon endpoint; strict mode, HTML labels off in the site configuration | 131 added elements and a 22,469-character style for a benign flowchart; two beacon requests carrying the cookie for the HTML-label overrides; `style` and `classDef` rules with `url()` refused by the grammar |
| B · sandboxed frame | The same sources in a `sandbox="allow-scripts"` frame with `default-src 'none'`, reached over a `MessageChannel` | Opaque origin, cookie and storage unreadable, no host element added, no beacon request, two policy refusals logged; a benign reply of 33,545 bytes decoded as an image |
| C · closed configuration | `secure` extended as in section 3; directive and front-matter overrides, `flowchart-elk`, `click` | No `foreignObject`, no request, no ELK chunk; an `<a>` with its URL remained for `click … href` |
| D · layout time | Flowchart, sequence and state sources of 20 to 150 lines in the frame, dagre and layered layouts, CPU throttle 1×, 4× and 6×, a 10 ms heartbeat in the host | The table in section 3; heartbeat gaps equal to layout time; a 2,000 ms deadline seen at 2,958 ms; a fresh frame in 82 ms; a source over `maxTextSize` returned a drawn notice and no error |
| E · SVG as an image | One hostile SVG shown through `<img>` with a `blob:` URL, then through `innerHTML` | No request and no script as an image, no navigation on click; six requests through `innerHTML` |
| F · chunks | Requests logged per first diagram of each type | The table in section 5 |
| G · worker candidate | `beautiful-mermaid` 1.1.3 on Bun 1.4.0 with no document object: the probe D sources, 28 syntax samples, hostile labels | 110 to 380 ms for 150 lines; 20 of 28 parsed; label markup came out escaped as text; a `style` rule's `url()` reached a `fill` attribute; a third-party font import and `color-mix()` in every output |
| H · relay text | The section 4 examples through `relayPlainText` and `richTextRefusal` | The raw chart block delivers its JSON today; the projected shapes pass the rich check and come out of the plain path as shown |

Package sizes in section 5 are `wc -c` and `gzip -9 -c | wc -c` on the named files of each version's tarball.

## Deferred — not currently justified

- **An MCP render tool.** It would give the model schema feedback. It costs a round trip per figure, three
  transcript shapes and a live path that cannot show arguments. Revisit if invalid blocks prove common in use.
- **An MCP Apps (`ui://`) host.** Revisit when a component must also run in another vendor's host.
- **Timeline, metrics and comparison components.** Second build, once example 8 has an answer.
- **Filters and richer controls** beyond sorting and series toggles.
- **Growth of a component while its own block streams.** Needs a line-oriented body or a partial parser.
- **Live deltas for transcript-only conversations.** They need the session to be hosted; the record-by-record
  behaviour of section 2 stands until then.
- **A worker renderer for diagrams.** `beautiful-mermaid` in a worker gives a layout that can be stopped and
  never stalls the page. Its subset syntax and its youth keep it second. Revisit if the phone measurement fails
  at limits that still fit real diagrams.
- **Mermaid's architecture, mindmap and other types.** About 340 KB gzip more for the first two. Revisit on
  demand; until then they are raw blocks that GitHub still draws.
- **Table parser parity with GFM.** Tables without outer pipes and escaped pipes in cells. Revisit if agents
  write them often; today they render as they always have.
- **A spoken title for a component.** Speech keeps dropping fenced blocks.
- **A rendered image for Telegram.** Charts are pure SVG and `sharp` is present; diagrams would need the render
  frame's output rasterised on the server.
- **Graphviz and an own graph schema.** A second diagram language has no asker yet, and Graphviz brings an
  EPL-2.0 notice.
- **Export, download and saved component state.** The block in the transcript is the saved form.
