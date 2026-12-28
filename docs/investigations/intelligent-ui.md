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
document and no prior design for charts or diagrams in the feed. This revision follows one review round and
closes the seven findings that round left open: the text unit the live and the settled pass share (section 2),
anonymous renderer requests and diagram admission before layout (section 3), chart extents (section 3), the relay
fallback at every reply boundary with its encoding and limits (section 4), and the library references
(section 5). The recommendation is unchanged: one fenced Markdown transport for the desktop and the phone. Two
of the findings add work outside the renderer, and section 6 names both. The investigation read code and vendor
documents and ran scratch probes in a headless browser and under Bun; section 8 lists each probe with its
conditions. It ran no engine and built no product code; section 7 lists what that leaves unconfirmed.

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
- **A block lives inside one text part, and today the two passes cut the text differently.** The transcript
  pass emits one row per Claude `text` part and per Codex agent message
  (`src/components/feed/parse.ts:3731-3732`). The live pass appends every consecutive delta to one streaming
  item (`src/lib/runtime/liveTurn.ts:540-558`), because neither host says which part a delta belongs to. Probe
  I reproduced the disagreement: a chart fence cut across two text parts was one closed block in the live item
  and two rows without a closed fence after a fresh read. "The text unit both passes share" below removes it.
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
| After reload or rescan | **Yes**, for a block inside one text part and within the limits above, once both passes share the unit described below; the text is the record | Yes, from the bounded record once the bound is lifted | Only with a server-side resource store beside the transcript |
| Phone feed | **Yes**, same renderer | Yes, as a tool row, inside a folded group for Codex | A frame per component in a long feed |
| Cost per component | Output tokens for the block | A tool round trip: the model stops, waits, resumes | Round trip plus frame start |
| Other engines and readers | Any engine that writes text; a terminal or GitHub shows a readable block | Only sessions that mount the `viewer` server | Only an MCP Apps host |
| Feedback to the model on a bad block | None; the feed falls back to the raw block | **Yes**: schema refusal, retry in the same turn | As B |
| New machinery | An opt-in switch at four call sites, one shared scanner with its precedence in the reducer, a part key on live deltas, one hidden render frame for diagrams, and the relay fallback | A tool, three normalisers, a live path, group rules | A host: second origin, proxy, bridge, sizing, teardown |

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
than one that appears whole. The block draws when its fence closes; until then the row shows the block's own
lines at the component's reserved height (the open state described in the next subsection). That keeps one
parse, one schema and the rule that live and settled rendering are the same function. Growth during the block
is deferred.

### The text unit both passes share

**The unit is one assistant text part as the engine recorded it**: one Claude `text` content part, one Codex
agent message. A component is found inside one unit and never across two. Probe I measured where the code
departs from that today.

| Where | What happens today | Observed |
|---|---|---|
| Live text, Claude | The host forwards a text delta and drops its content-block index (`src/lib/runtime/claudeStreamBrokerHost.ts:2642-2645`) | Two deltas from two parts became one streaming item holding a closed fence |
| Live text, Codex | The host forwards `delta` without the item id (`src/lib/runtime/codexAppServerHost.ts:5191-5200`) | Same reducer, same append (`src/lib/runtime/liveTurn.ts:540-558`) |
| Live text at completion | The completed record's text parts are joined with a newline into one item (`src/lib/runtime/liveTurn.ts:120-134`, `:147-150`) | One item; the fence still reads as closed, with a line break at the seam |
| Transcript | One row per part (`src/components/feed/parse.ts:3729-3732`) | Two `prose` rows, neither with a closed fence |
| Transcript, memory citation | The matcher runs over the whole part, fences included (`src/components/feed/parse.ts:2181-2209`) | A citation-shaped literal in a chart label cut the fence into `prose`, `mem-citation`, `prose` |
| Transcript, review verdict | A part the review parser recognises becomes one card (`src/components/feed/parse.ts:2185`) | A part holding a chart and a verdict line became one `review` item and no `prose` |
| Transcript, blob | The whitespace test runs first (`src/components/feed/parse.ts:2239`) | A 21,000-character low-whitespace part holding a chart became a chip |

Four changes make the two passes agree. The first is outside the renderer.

1. **Live deltas carry a part key.** The Claude host sends the message id with the content-block index, the
   Codex host sends the item id, as one optional field on the `delta` event. The live reducer appends a
   fragment only to a streaming item with the same key and starts a new item otherwise, and a completed record
   projects one live item per text part where it joins them today. A delta without a key, which an older host
   can still send during a release handover, makes its item ineligible: it shows text until the transcript row
   replaces it. This changes an event that others read, so the change lists and checks each of them: the two
   producers above; the event store, which folds consecutive deltas and must stop at a key change
   (`src/lib/runtime/eventStore.ts:162`, `:539`, `src/lib/runtime/contracts.ts:175`, `:1294-1298`); the Codex
   replay key, which identifies a buffered delta by kind, turn and text
   (`src/lib/runtime/codexAppServerHost.ts:1180`); the Viewer reducer
   (`src/components/runtime/runtimeModel.ts:652-672`); and three readers that only test for text and need no
   change (`src/lib/runtime/turnSilence.ts:118`, `src/lib/monitor/seatWakeResponse.ts:332`,
   `src/lib/runtime/codexAppServerHost.ts:4174`). The hosts are structured-host code, so the change takes that
   area's review bar.
2. **One scanner.** `componentSpans(unitText)` is a pure function with no React in it, imported by the feed
   reducer, by the renderer on both passes and by the relay fallback of section 4. It applies the renderer's
   own fence rules (`src/components/feed/markdown.tsx:420-428`) and returns the spans of the closed fences
   whose language is registered. Both passes call it on the same unit text, so they can differ only where the
   text differs, which is the 64 KiB live bound already described.
3. **Precedence in the settled reducer**, inside `addProse` (`src/components/feed/parse.ts:2227-2251`), in this
   order:
   - the blob test measures the unit with its component spans removed;
   - a unit the review parser recognises stays one review card, as today. The card renders its text without
     the registry (`src/components/feed/cards/ReviewCard.tsx:79`, `:95`), so a fence inside it stays a code
     block, and `componentSpans` returns nothing for such a unit;
   - the memory-citation matcher treats a component span as opaque: a match that begins inside a span is no
     match, so no cut falls inside a closed supported fence. Text outside the spans is cut as today;
   - each `prose` item that results is drawn with the registry.
4. **The live row applies the same precedence.** When a fence closes, and again when the item completes, the
   live pass asks the predicate the reducer uses for a review (the verdict-line test first, then the parser,
   as at `src/components/feed/parse.ts:3195`). A verdict line that arrives after a component was drawn returns
   that component to a code block at the next check. It is the one case in which a drawn live component is
   withdrawn, and it ends in the state a rescan shows.

A fence that is still open shows its own lines verbatim, as the stream does today
(`src/components/feed/markdown.tsx:662-665`), inside a box of the component's reserved height. A fence cut
across two units is therefore source text in the first unit at every moment, an interrupted block when that
unit ends, and plain text in the second: it is never drawn, live or after a rescan.

### When a block becomes a component

One eligibility rule is shared by the live and the settled pass, and both record it on the block they build.
Its input is one unit and the spans `componentSpans` returns for it.

1. The opening line's info string is exactly a registered language.
2. **A closing fence line has been seen.** In the settled pass that is a scan that stopped on a closing line
   (`i < lines.length` at `src/components/feed/markdown.tsx:486`). In the live pass it is a close through `:712`,
   or the provisional close at `:889`, where the closing line is the last line and its newline has not arrived.
   If that last line later stops being a closing fence, the block returns to the open state.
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

**Numbers and extents.** A finite check alone leaves geometry open. Probe M: `-1e308` and `1e308` both pass
`Number.isFinite`, their span is `Infinity`, and the usual `(v - min) / (max - min)` then gives `NaN` at the
top of the range; two series of `1e308` stack to `Infinity`; a series of equal values has a zero span and
gives `NaN` as well. Three rules close it.

1. **The schema bounds magnitude.** Every number in a chart is finite and at most 1e15 in absolute value. A
   block with a larger number fails validation and is shown as its source with the copy control. Under that
   bound every difference of two values and every stacked total stays finite: eight series at the bound sum
   to 8e15, below 2^53, and the widest possible extent is 1.6e16.
2. **Extents are computed from totals.** A stacked chart sums positive and negative values separately per
   category and takes its extent over those totals; a scatter chart takes one extent per axis. An extent of
   zero width (one point, or all values equal) is widened to a fixed non-empty domain around the value before
   any division.
3. **Coordinates are checked before they are written.** If any computed coordinate, tick or path number is
   not finite, the chart is abandoned and the block is shown as its source. Rule 1 should make this
   unreachable; it is the guard that turns an arithmetic mistake into copyable text.

So a chart ends in one of two states: an SVG whose every coordinate is finite, or the raw block.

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
   `altFontFamily`, so neither a directive nor front matter changes them. Before any layout the frame admits
   the diagram in three steps, described under "Admission before layout" below: it reads the type without
   loading a parser, parses with the admitted type's own parser, and counts the structure it parsed.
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

**The frame fetches its renderer anonymously.** Static build assets are served after the Host check and ahead
of the perimeter and team gates (`src/proxy.ts:72-83`), so they need no credential. That exception decides
what the server accepts; what the browser attaches to the request is decided by the element that makes it.
Probe J loaded one script from an opaque-origin sandboxed frame in six ways, with a `SameSite=None` marker
cookie set for the asset origin:

| Request from the frame | Cookie sent | `Origin` header |
|---|---|---|
| `<script src>` (classic, no `crossorigin`) | **yes** | none |
| `<script src crossorigin="anonymous">` | no | `null` |
| `<script src crossorigin="use-credentials">` | **yes** | `null` |
| `<script type="module" src>` | no | `null` |
| `<script type="module" src crossorigin="use-credentials">` | **yes** | `null` |
| `<link rel="modulepreload" href>` | no | `null` |
| The renderer as an ES module with its static and dynamic imports: 20 requests at start, then each type's chunks | no, on every one | `null` |

The rule that follows:

- The renderer is an ES module, and every element in the frame document that fetches an asset carries
  `crossorigin="anonymous"`: the entry script and any preload. No element omits the attribute and none says
  `use-credentials`. The classic script without the attribute, which the earlier revision offered as an
  alternative, is the one shape that sent the cookie, and it is withdrawn.
- An anonymous request is a CORS request, so the fixed renderer assets answer with
  `Access-Control-Allow-Origin: *` and without `Access-Control-Allow-Credentials`. They are public build files
  already.
- The frame's `script-src` names the asset origin and nothing else, as in item 1.
- The product's own cookies are `SameSite` `lax` or `strict` (`src/proxy.ts:34`,
  `src/lib/team/sessions.ts:115`, `src/lib/team/gate.ts:147`, `src/app/api/links/route.ts:39`), and a request
  from an opaque origin is cross-site, so they would stay home today whatever the element said. The rule
  holds without that property, because an access proxy in front of an installation can set a cookie of its
  own with other attributes, which is the case the probe modelled.

The prototype's network check counts two kinds of request and fails on either. **Asset requests**: every
request the frame makes is listed; each must name a file in the fixed renderer manifest and carry
`Origin: null`, no `Cookie` and no `Authorization`, with a `SameSite=None; Secure` marker cookie present in
the browser so that the check can fail. **Diagram-derived requests**: any request outside the manifest, from
the frame or the page, while the hostile and the benign diagrams render; the expected number is zero. Stage 3
repeats the check under each perimeter gate the proxy applies.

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

**Admission before layout.** The earlier revision bounded a diagram by 4 KiB, 50 lines and `maxEdges: 50`, and
read its type with `mermaid.parse`. The review showed both leak, and probe K repeated and extended it with
Mermaid 12.4.0 under the closed configuration:

| Source | Size | What the three earlier limits did | Layout at 4× throttle |
|---|---|---|---|
| Flowchart, 800 nodes with no edge, separated by `;` | 3,902 bytes, 2 lines | Passed all three | 7.5 s, 478,435 characters of SVG |
| Flowchart, 120 nodes with no edge | 502 bytes, 2 lines | Passed all three | 1.3 s |
| Sequence, 51 messages separated by `;` | 566 bytes, 2 lines | Passed; `maxEdges` does not apply to it | 0.41 s |
| Sequence, 60 participants and no message | 965 bytes, 2 lines | Passed | 0.77 s |
| Flowchart, `A0 & … & A7 --> B0 & … & B7` (64 edges) | 92 bytes, 2 lines | Refused at parse by `maxEdges` | none |
| Flowchart, a 7 × 7 fan-out (49 edges) | 82 bytes, 2 lines | Passed | 0.55 s |
| State, 120 transitions | 1,615 bytes, 121 lines | Refused by the line limit only (the review's `;`-separated state fixture did not parse, so a transition takes a line); `maxEdges` did not refuse it | 2.2 s |
| `mindmap`, type read with `mermaid.parse` | 31 bytes | The type came back, after the mindmap definition chunk had been fetched (the review's run) | none |

So lines and bytes bound neither nodes nor messages, `maxEdges` covers flowchart edges alone, and asking the
parser for the type loads the code of a type that will be refused. The frame therefore admits a diagram in
three steps, each before any layout code runs:

1. **Type, without a parser.** `mermaid.detectType(text)` is part of the public interface
   (Mermaid 12.4.0, `dist/mermaid.d.ts:179`) and matches the source against the registered detectors. In
   probe K it answered for 14 sources in under a millisecond each and the frame made no request: `mindmap`,
   `architecture`, `gantt` and `pie` came back as themselves, a mindmap behind front matter and a flowchart
   behind an `init` directive were read correctly, and text that is no diagram threw. The frame admits three
   identifiers, `flowchart-v2` (the
   `flowchart` and `graph` keywords), `sequence` and `stateDiagram` (both state keywords). Every other
   identifier, `flowchart-elk` included, is answered with an error and nothing further is loaded.
2. **Parse, with the admitted type's own parser.** `mermaid.mermaidAPI.getDiagramFromText(text)`
   (`dist/mermaidAPI.d.ts:84`) fetched that type's definition chunks; the dagre layout chunk was first
   requested by `render`. It took 4 to 104 ms unthrottled for the sources above, and `maxEdges` refuses
   here.
3. **Count what was parsed, per type**, from the diagram's database:

   | Type | Counted | Limit |
   |---|---|---|
   | Flowchart | Nodes and edges of the layout input (`getData()`); a subgraph counts as a node | 50 nodes, 40 edges |
   | Sequence | Entries of the message list (`getMessages()`), in which notes, block boundaries and activations count beside messages (4 messages with a note, a loop, an alternative and one activation gave 12), and participants (`getActorKeys()`) | 60 entries, 12 participants |
   | State | Nodes and edges of the layout input (`getData()`), which includes nested states, start and end points and notes (a composite source for which `getStates()` reports 3 and `getRelations()` 2 gave 8 nodes and 5 edges) | 20 nodes, 25 edges (30 and 40 before the stage 2 measurement) |

   A count over its limit, or a count that cannot be read, is an error. These getters are internal names of
   12.4.0, so the Mermaid version is pinned exactly and the above-limit fixtures of the acceptance table fail
   the build if a later version renames one.

Only then does the frame call `render`. It also compares the type `render` reports with the admitted one and
answers with an error when they differ: a source over `maxTextSize` came back as a drawn notice typed as a
flowchart, and that notice must not be shown as the diagram.

Limit-size diagrams, same probe, 4× throttle, two runs each, load average 12 to 18: a flowchart of 57
labelled nodes and 49 labelled edges took 1.8 to 2.6 s, a state diagram of 30 nodes and 49 edges 1.7 to 2.4 s,
a flowchart of 60 nodes with no edge 0.9 to 1.1 s, a sequence diagram of 60 entries among 12 participants
0.66 to 0.74 s. Fifty edges is therefore over the deadline, and the edge limits start at 40, the size the
earlier table measured at 1.0 to 1.9 s.

The rules:

1. **Input limits come first.** The host enforces 4 KiB and 50 lines of source before anything is sent. The
   frame enforces the type allow-list and the per-type counts above before layout, with `maxEdges: 40` in its
   configuration. A diagram over any limit is a raw block. These values are the knob: the prototype measures
   a limit-size diagram of each type at 4× throttle in the phone driver, cold and warm, and the limits are
   lowered until each returns inside the deadline.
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
| Placement | Whole inside one assistant text part | The unit both passes share (section 2) |
| Chart block source | 16 KiB | Far below the 64 KiB live text bound (`src/lib/runtime/liveTurn.ts:3`) |
| Chart series | 8 | The categorical palette has eight entries (`src/styles/tokens.css:198-205`) |
| Chart points | 400 per series, 2,000 per chart | A year of days; keeps SVG node count bounded on a phone |
| Chart strings | 120 characters | No layout break |
| Chart numbers | Finite, at most 1e15 in absolute value; every coordinate finite before it is written | Differences and stacked totals stay finite (section 3, numbers and extents) |
| Diagram source | 4 KiB and 50 lines, checked by the host | Bounds what is sent to the frame |
| Diagram type | Flowchart, sequence, state, read before a parser loads | No code is fetched for a refused type |
| Diagram structure | Flowchart 50 nodes and 40 edges; sequence 60 entries and 12 participants; state 20 nodes and 25 edges; counted after parse | Layout time on a phone (admission before layout). The state limit was 30 and 40 until the stage 2 prototype measured it over the deadline (`docs/design/intelligent-ui/record-2026-12.md`) |
| Diagram render | 2 s deadline, then the raw block | Releases the queue; see the budget rules |
| Diagram output | 1 MiB of SVG | Bounds the XML pass and the image |
| Sortable table | 500 rows; above that the table renders unsorted as today | Sort cost per click |
| Components per message | 12; further blocks stay raw | One answer cannot mount unbounded SVG |
| Component source per message | Excluded from the blob test | An answer of prose plus blocks survives a reload (section 2) |

### Failure fallback

Invalid JSON, a schema mismatch, a number over the magnitude bound, a coordinate that is not finite, a diagram
type off the allow-list, a parse error, a structural count over its limit or unreadable, a reported type that
differs from the admitted one, an expired render, a refused SVG or a renderer exception each produce today's
`CodeBlock` with the source and its copy control. A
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
| 2 | Hostile diagrams: an HTML label with a directive and with front matter that re-enable HTML labels, a `click` link, a `javascript:` address, `<script>` in a label, CSS `url()` and `@import`; a benign diagram of each type beside them | Each ends as an image without the hostile part or as a raw block; a mutation observer on the host sees nothing foreign. The loopback server's log is counted both ways: every asset request names a manifest file and carries `Origin: null`, no cookie and no `Authorization`, with a `SameSite=None` marker cookie present; requests outside the manifest number zero | P |
| 3 | Hostile data blocks: markup in a title, `__proto__` and `constructor` keys, `NaN`, `Infinity`, 100,000 points, a megabyte block, nesting 1,000 deep, bidirectional control characters. Extents: `-1e308` beside `1e308`, two stacked series of `1e308`, eight stacked series at `1e15` and at `-1e15`, all values equal, one point, a subnormal value | A text node or a raw block; no exception reaches the row. Every extent case ends as an SVG in which each coordinate attribute parses as a finite number, or as the raw block with its copy control: the two `1e308` cases are raw, the bound, equal, single and subnormal cases draw | B |
| 4 | Timing at 390 px with 4× throttle: a limit-size diagram of each type, cold and warm; then a diagram built to exceed the deadline | Each limit-size diagram returns inside the 2 s deadline, or the limits are lowered before the frames go to the operator. The over-deadline diagram falls back to the raw block; the feed scrolls afterwards; the next diagram in the conversation draws; after a second expiry the "draw" control appears | P |
| 5 | A long conversation with twelve diagrams, reopened at 390 px | Only diagrams near the reading position are laid out; one render runs at a time | P |
| 6 | Live to reload, hosted, per engine, replayed in each engine's native shape: the recorded host stream (Claude content-block events with their indices and the assistant record; Codex agent-message deltas with their item ids and the completed item) fed through the host parser and the live reducer in growing prefixes, and the transcript lines of the same turn through the feed reducer. A complete supported fence inside one text part | The block's own lines while the fence is open, the component once it closes and before the turn ends, the same component with the same validated props when the item completes and after a rescan | P from recorded streams; B from a real hosted turn per engine |
| 7 | A transcript-only conversation | No overlay; the component appears when the record lands | B |
| 8 | Interrupted block: valid body, no closing fence, message complete | Raw, copyable source at live completion and after reload. A closing fence without its newline draws | P |
| 9 | Same replay, three more shapes: a supported fence cut across two text parts of one Claude message and across two Codex agent messages; a citation-shaped literal inside a chart label; a part holding a chart and a review verdict line. And a 20.5k answer of prose plus compact blocks | The split fence is source text at every prefix, at completion and after a rescan, with no component at any moment. The chart with the citation-shaped label is one component live and after a rescan, its label shown as text. The verdict part is a review card with a code block after a rescan, and the live component is withdrawn no later than item completion. The long answer keeps its components after reload | P for the three replay shapes; B for the long answer |
| 10 | A `chart` fence in an operator message, a message between agents, a Markdown file preview and tool output | A code block in all four | B |
| 11 | A table in the documented syntax, sorted by a text, a number and a date column at 390 and 1440 px | Every row's cells stay together; a table with unequal cell counts has no sort control | P |
| 12 | Relay replies from each producer of section 4 in each mode it supports: native owner (rich, rich refused into plain, plain-only), Cloud owner (rich, plain-only), a requester who is not the owner (rich, legacy plain), guest (owner single line, other). Each with a chart, a diagram, an unreadable block and labels holding `**`, `<b>`, a link and a run of four backticks; a rich reply with a mention before and after a chart; a reply whose first line is `[handoff]` or `[ignore]` followed by a chart; every case again at negotiated limits of 500 and 200 | The outputs of section 4. No reply carries chart JSON. Labels arrive as the characters written. Both mentions still cover their labels. The control decides the reply as it does today. No projected reply is longer than the reply as written, and at the small limits the chart's label line and series lines survive | B |
| 13 | A browser below the renderer's floor | Raw block; the rest of the feed works | B |
| 14 | Diagrams over a structural limit in little text: 800 flowchart nodes with no edge in two lines, 61 sequence entries in two lines, 13 participants, a 64-edge fan-out in 92 bytes, a state diagram over its node limit; and a getter made unreadable | Each is a raw block, refused before `render` is called: when it is the frame's first diagram no layout chunk is requested, and the reply arrives well inside the deadline at 4× throttle | P |
| 15 | Types off the allow-list: `mindmap`, `architecture-beta`, `flowchart-elk`, each also behind front matter and behind a directive | Each is a raw block, and the request log shows no request after the renderer's start | P |

### Performance

The chart component and the diagram host load as their own chunks on first use, the way highlight.js does
(`src/components/feed/highlight.ts:59-95`). The Mermaid code loads inside the render frame only. A component
reserves a stable height while its block is open or queued, so drawing it moves nothing. The stage 2 prototype
holds this for a chart and cannot hold it for a diagram, whose height is known only after layout: the queued
row reserves an estimate read from the diagram's text, and the feed keeps the words being read in place
(`docs/design/intelligent-ui/README.md`).

## 4. Text fallback for Telegram and bridge reports

| Reader | What it gets | Where it is decided |
|---|---|---|
| Relay reply, from any producer, rich or plain | The text fallback in place of each chart block; a diagram block as the code block it already is | Three places that between them see every reply text, listed below |
| A message an agent sends to Telegram itself | Figures in words, written by the agent | The send takes the agent's text as plain or HTML and splits it (`src/lib/mcp/bindings.ts:6188-6198`, `src/lib/telegram/bot/service.ts:1198-1224`); nothing is projected |
| Bridge report (board log, voice relay, project chat) | Figures in words, written by the agent | A report is a summary of at most 120 characters and items of at most 200 (`src/lib/mcp/server.ts:5209-5221`, `src/lib/bridge/reportRender.ts:32-34`) |
| Speech | Nothing for the block | Fenced blocks are dropped from speech today (`src/lib/tts.ts:16-35`); unchanged |
| Copy | The block source | The copy control copies the message's Markdown (`src/components/feed/FeedItem.tsx:261`) |
| Terminal attach, GitHub | The raw block; GitHub draws Mermaid itself | Text is the record |

**Relay replies: who writes one, and what happens to a chart today.** Probe N fed a chart block to the relay's
own functions. A rich reply kept the whole fence, because a fence counts as one block and its body is skipped
by the syntax checks (`src/lib/externalRelay/answerV2.ts:144-146`). A legacy plain reply delivered the bare
JSON, 173 characters of it, because the plain renderer keeps a code body verbatim
(`src/lib/externalRelay/answerText.ts:10`). A guest reply that opened with the block lost everything: the
first line is selected before any conversion (`src/lib/externalRelay/ownerRun.ts:378-381`), that line is the
opening fence, it renders to nothing, and the reply is replaced by the missing-outcome text (`:389`,
`:411-419`). The earlier revision put the projection in `ownerAnswer`, which only the first producer below
reaches.

| Producer | Path of its text | Fallback place |
|---|---|---|
| Native owner, rich request | `relay_answer` text or the transcript reply block, then `ownerAnswer` (`ownerRun.ts:1606-1614`, `:372`), then the validator (`:393-399`) | 2 |
| Native owner, rich refused or over its limit | Plain rendering and a cut (`ownerRun.ts:400-405`) | 1 |
| Native owner, request without rich messages | Plain rendering (`ownerRun.ts:382`, `:407-408`) | 1 |
| Guest, owner path | First line, at most 240 characters (`ownerRun.ts:378-386`) | 3, then 1 |
| Cloud owner | Parsed JSON through `decode` (`src/lib/externalRelay/runner.ts:1429-1433`), plain rendering when the request has no rich messages (`src/lib/externalRelay/ownerOutput.ts:23-25`), then the runner's validator (`runner.ts:1551-1553`) | 1 or 2 |
| A requester who is not the owner | `runEphemeralAgent` with the answer schema (`runner.ts:1373-1384`), then the runner's validator, which renders legacy plain itself (`answerV2.ts:178-181`) | 1 or 2 |
| Guest, other path | Scrub with plain rendering (`runner.ts:1546-1548`), then the validator | 1 |
| A reply that ends a tool-loop round | `checkedRoundV2` (`answerV2.ts:221-224`), which is the validator | 1 or 2 |
| Failure, missing-outcome and prototype answers | Text Delegatus writes itself (`ownerRun.ts:411-419`, `:431-463`, `src/lib/externalRelay/prototypeAnswer.ts:10`) | none needed |
| Late delivery | A stored answer that was validated when it was produced (`src/lib/externalRelay/ownerLateDelivery.ts:137`) | already applied |

Every text that leaves as plain has passed `relayPlainText`, except a reply declared plain inside a rich
request, and every reply inside a rich request passes the reply branch of `checkedAnswerV2`. The fallback
therefore sits in three places and nowhere else.

1. **`relayPlainText`** (`answerText.ts:3`). Before Markdown rendering, each span `componentSpans` finds
   (section 2) is replaced by its literal form; the text around it renders as today. Its five call sites
   inherit this: `ownerRun.ts:382` and `:400`, `answerV2.ts:180` and `:202`, `ownerOutput.ts:24`.
2. **The reply branch of `checkedAnswerV2` in a rich request** (`answerV2.ts:188-205`). A `rich_markdown`
   reply gets the fenced form and is then checked. If the check refuses it, the plain text is rendered from
   the reply as written, through place 1, so nothing is projected twice. A reply declared `plain` is sent
   literally (`:205`) and gets the literal form.
3. **The single-line selection in `ownerAnswer`** (`ownerRun.ts:378-381`). The scrubbed text is projected in
   single-line form before its first line is chosen.

The runner validates a native owner's decision a second time (`runner.ts:1551-1553`). That pass finds no
component span, because neither form contains a registered fence, and changes nothing.

**Controls and mentions.**

- `[ignore]` and `[handoff]` are read from the text as written, before any projection (`ownerRun.ts:380`,
  `:390-392`; `runner.ts:1430-1431`). A projection cannot produce one: its first line is a label or a fence.
- Mentions exist only in a `rich_markdown` reply (`answerV2.ts:183-185`,
  `src/lib/externalRelay/composition.ts:163`), so only place 2 meets them. Their spans are validated against
  the text as written, as today (`answerV2.ts:184`). Then each span that starts at or after a replaced block
  moves by that block's change in length, counted in Unicode scalars like the offsets themselves. A span is
  never inside a block, since a mention must lie in an ordinary text leaf (`composition.ts:181-182`). Probe N:
  a mention after a chart was accepted at offset 214 as written; on the projected text the unmoved offset was
  refused as malformed, which loses the whole reply, and the moved offset, 169, was accepted.
- The two existing rules about a changed text stay: the owner path refuses a plain conversion of a reply
  that carries mentions (`ownerRun.ts:387`; it does not fire for place 2, because the text reaches the
  validator as written), and a scrub that changes the text drops the mentions (`ownerOutput.ts:26-27`).

**Direct sends and bridge reports.** The agent supplies prose. The `telegram_bot_send` and `bridge_report`
descriptions and the instruction paragraph each gain one sentence: component blocks draw in the feed only,
and a relay reply is better written in words. A fence sent directly arrives as literal text.

**The forms.** One pure function per component, importable on the server.

*Literal form* is plain lines with every label as the characters the agent wrote. Nothing parses it, so
nothing is escaped. A chart, from the sample in section 2; twelve points or fewer list the values, more give
first, last, minimum and maximum per series:

```text
Chart: Cost per day ($)
Claude: 41.2, 38, 44.7 (min 38, max 44.7)
Codex: 18.9, 22.4, 20.1 (min 18.9, max 22.4)
x: 24.11, 25.11, 26.11
```

*Fenced form*, for a reply that leaves as rich Markdown, is the literal form inside a code fence whose run of
backticks is one longer than the longest run in the body, and at least three. Probe N is the reason for a
fence over escaping:

| A label holding | As a bare paragraph | Backslash-escaped | Inside the fence |
|---|---|---|---|
| `**West**` | Rich accepts it; plain rendering strips the asterisks | Plain rendering returns the backslashes: with nothing else to format it hands the source back (`answerText.ts:29`) | Accepted; plain rendering returns the label exactly |
| `<b>` | The whole reply is refused as `raw_html` | As above | As above |
| A Markdown link (an `http:` address in the probe) | The whole reply is refused as `link` | As above | As above |
| A Markdown image | The whole reply is refused as `inline_media` | As above | As above |
| A run of four backticks | Accepted | As above | As above, with a five-backtick fence |

Code is exempt from the rich syntax checks (`answerV2.ts:144-146`) and cannot hold a mention, and for all
eight labels tried `relayPlainText` of the fenced form equalled the literal form. The run-length rule is
needed: a three-backtick wrapper around a body that itself held a three-backtick line passed the rich check,
and plain rendering then closed the code early and formatted the rest.

*Single-line form*, for the guest owner path, is the block's label line alone: `Chart: Cost per day ($)`; for
an unreadable chart, `Chart (unreadable)`; for a diagram, `Diagram:` followed by its first source line.

**A diagram block is delivered as written.** It is a code block already. A rich reply shows it in monospace
and the plain path drops the fence and keeps the lines (`answerText.ts:10`), which read as arrows between
names. Its own closing fence delimits it, so no wrapper is built and no length changes. This replaces the
earlier revision's re-wrapped diagram with a label line. A pipe table is ordinary Markdown and is untouched.

**An unreadable or over-limit chart block** of at most 600 Unicode scalars is left as written, for the same
reason. A longer one becomes a label line, the first 300 scalars of its body and a line holding "…", inside a
fence built by the run-length rule above, or as bare lines in the literal form.

**How the negotiated limits apply.** The limits belong to the request. `richMax` is the smallest of 32,000,
the format guide's rich figure and the request's answer limit; `plainMax` is the smallest of the answer limit,
the guide's plain figure and, where rich messages are offered, 4,000 (`answerV2.ts:17-18`). Both count Unicode
scalars. A valid fixture negotiated 500 and 200. What happens over a limit depends on the path and stays as it
is: the native owner path falls from rich to plain and cuts the plain text with "…" (`ownerRun.ts:400-404`,
`:407-408`); the runner's validator falls from rich to plain and then refuses the reply (`answerV2.ts:203`,
`:205`, `src/lib/externalRelay/protocol.ts:526-530`). At 500 and 200 in probe N a 519-scalar rich reply and a
249-scalar plain reply both came back refused.

The fallback is fitted to that by one rule: **a projection is never longer than the block it replaces.** Each
is built to a budget of 600 scalars or the block's own length, whichever is smaller, wrapper included. An
agent is told its limits (`answerV2.ts:229`) and counts the text it wrote, so a reply inside its limit as
written is inside it after projection on every path, and no reply is cut or refused because of the fallback.
The sample block is 186 scalars; its literal form is 133 and its fenced form 141.

Under a small budget the chart keeps what identifies it. The label line comes first, then one line per
series, then the `x` line. When the value lists do not fit, each series line falls back to first, last,
minimum and maximum; when that does not fit either, whole lines are dropped from the end and a last line
holding "…" marks the cut.

ASCII drawings are ruled out as the fallback. A Telegram code block on a 390 px phone holds roughly forty
characters per line (an estimate), and box drawings wrap into noise. A rendered image sent as a photo is the
right form for Telegram on a phone and is deferred (Deferred).

## 5. Libraries

Versions and licences are from the npm registry on 2026-11-30. Each claim about how a library renders names
the file and line of that version's published package, linked below the table (probe L read them from the
tarballs).

**Two kinds of size, kept apart.** The size column is the bytes of one named file inside that version's npm
tarball and the same file through `gzip -9`. (The gzip header carries the file name; piping the bytes in
gives a figure smaller by the name's length plus one, which is the difference between these numbers and the
review's.) It measures what upstream distributes, and for the chart libraries that file is the whole library
as one UMD or IIFE build. **What a Delegatus build would emit for any of them is unmeasured**: a bundler
drops unused exports and splits chunks, so the product chunk can be far smaller than the upstream file, and
for Mermaid it also depends on the chunk decisions below. No verdict in this section rests on a product
chunk size. The prototype owes that measurement for the two things it builds, the chart component and the
diagram renderer.

| Library | Version | Licence | Upstream file: bytes / gzip -9 | Rendering | Server render | Verdict |
|---|---|---|---|---|---|---|
| First-party SVG | n/a | repository's own (MIT) | n/a | React SVG | Pure functions | **Charts** |
| d3-scale, d3-shape | 4.0.3, 3.2.1 | ISC | `dist/d3-scale.js` 30,932 / 6,211 (dependencies apart); `dist/d3-shape.min.js` 30,869 / 7,646 | Maths only | Yes | Optional helpers; add only if hand-written ticks prove costly |
| Recharts | 3.11.3 | MIT | `umd/Recharts.js` 688,111 / 181,635 | React SVG, drawn at the width and height it is given; it measures its container only through `ResponsiveContainer` or the `responsive` prop, which is off by default [R1] | Unverified here. The package carries a server switch [R2]; no server render was run | Not chosen: the repository already draws these four shapes by hand in its own style, so the dependency adds nothing the first build needs |
| Chart.js | 4.6.2 | MIT | `dist/chart.umd.min.js` 212,619 / 71,884 | Canvas: a chart is constructed on a canvas element or 2D context [C1] | Documented on Node with a canvas package [C2] | Not chosen: a canvas takes its colours from script, outside the token classes |
| uPlot | 1.6.32 | MIT | `dist/uPlot.iife.min.js` 51,081 / 22,009 | Canvas 2D [U1]. Scales may be non-temporal, and a faceted mode takes per-point x and y, so it covers bars and scatter as well as time series [U2] | Unverified here; it draws on a canvas | Not chosen: canvas, for the same reason as Chart.js |
| Observable Plot | 0.6.19 | ISC | `dist/plot.umd.min.js` 211,860 / 69,454 (d3 apart) | Builds DOM nodes itself, outside React | Takes a `document` option for a virtual DOM on a server [P1] | Not chosen: its nodes would sit beside React's and outside the token classes' reach |
| ECharts | 6.1.0 | Apache-2.0 | `dist/echarts.min.js` 1,121,883 / 367,915 | Canvas or SVG, chosen at start [E1] | Has a server mode that returns an SVG string [E2] | Not chosen: a second rendering system for four shapes. Its full upstream build is the largest here; a reduced build was not measured |
| **Mermaid** | 12.4.0 | MIT | Upstream chunk files requested for flowchart, sequence and state with the dagre layout: 32 files, 1,079,377 / 302,433 (probe F) | SVG string; it needs a DOM and writes into the document while it draws (section 3, probe A) | Browser only | **Diagrams**, inside the render frame |
| beautiful-mermaid | 1.1.3 | MIT; depends on elkjs | `dist/index.js` 335,537 unminified, plus elkjs | SVG or text, synchronous, no DOM (probe G) | Yes (probe G ran it under Bun with no document) | The worker fallback; see below |
| @viz-js/viz (Graphviz) | 3.31.0 | Wrapper MIT; it embeds Graphviz, which is [EPL-2.0](https://graphviz.org/license/) | `dist/viz-global.js` 1,329,882 / 479,076 | WebAssembly to SVG | Yes | Deferred: a second diagram language, and an EPL notice with it |
| @dagrejs/dagre | 3.1.4 | MIT | `dist/dagre.min.js` 49,377 / 17,251 | Layout only | Yes | Only for an own graph renderer, which is deferred |
| elkjs | 0.12.2 | EPL-2.0 or GPL-3.0-or-later | `lib/elk.bundled.js` 1,649,276 / 478,786 | Layout only | Yes | Kept out; see the Mermaid notes |

References. Each names a file inside the npm package of the version in the table; the link is that version's
registry tarball, or the same file at the version's source tag where probe L found the two byte-identical:

- [R1] Recharts 3.11.3 ([tarball](https://registry.npmjs.org/recharts/-/recharts-3.11.3.tgz)),
  `types/util/types.d.ts:1416-1426`: "If false, then it renders the chart at the specified width and
  height", default false; and `types/component/ResponsiveContainer.d.ts`, the measuring wrapper.
- [R2] Recharts 3.11.3, same tarball, `es6/util/Global.js:1-9`: `Global.isSsr`.
- [C1] Chart.js 4.6.2 ([tarball](https://registry.npmjs.org/chart.js/-/chart.js-4.6.2.tgz)),
  `dist/types/index.d.ts:554` and `:608-613`: the constructor and `ChartItem`.
- [C2] Chart.js documentation at its `v4.6.2` tag,
  [`docs/getting-started/using-from-node-js.md`](https://github.com/chartjs/Chart.js/blob/v4.6.2/docs/getting-started/using-from-node-js.md).
- [U1] uPlot 1.6.32, [`README.md:8`](https://github.com/leeoniya/uPlot/blob/1.6.32/README.md): "Canvas
  2D-based chart for plotting time series, lines, areas, ohlc & bars".
- [U2] uPlot 1.6.32, [`dist/uPlot.d.ts:334-340` and `:626-627`](https://github.com/leeoniya/uPlot/blob/1.6.32/dist/uPlot.d.ts):
  `Faceted = 2`, "unordered & faceted, per-series/per-point x,y,size,label,color,shape", and
  `Scale.time?: boolean`, "is this scale temporal".
- [P1] Observable Plot 0.6.19, [`src/plot.d.ts:181-188`](https://github.com/observablehq/plot/blob/v0.6.19/src/plot.d.ts):
  the `document` option, "when using a virtual DOM library for server-side rendering in Node".
- [E1], [E2] ECharts 6.1.0 ([tarball](https://registry.npmjs.org/echarts/-/echarts-6.1.0.tgz)),
  `types/dist/shared.d.ts:6948`, `:9016-9026` and `:9106-9108`: `RendererType = 'canvas' | 'svg'`, the
  `ssr` start option and `renderToSVGString`.
- Mermaid 12.4.0 ([tarball](https://registry.npmjs.org/mermaid/-/mermaid-12.4.0.tgz)),
  `dist/mermaid.d.ts:179` (`detectType`) and `dist/mermaidAPI.d.ts:84` (`getDiagramFromText`), used in
  section 3; the release notes linked below.

The earlier revision called uPlot "time series only" and gave Recharts as needing a measured container. Both
were wrong as stated: [U2] and [R1] are the corrections, and neither changes a verdict, because neither
verdict rested on that claim.

**Charts are first-party.** The repository already draws five charts by hand in SVG with tooltips, legends and
tokens, and ships no chart library: the activity day chart (`src/components/activity/ActivityDayChart.tsx:13-21`)
with its shared tooltip and marks (`src/components/activity/marks.tsx:1-27`), the activity rhythm
(`src/components/activity/ActivityRhythm.tsx`), the burndown (`src/components/BurndownPanel.tsx:93-114`), the
account sparkline (`src/components/AccountSparkline.tsx`) and the task spend view
(`src/components/kanban/TaskSpend.tsx`). Four more chart shapes in the same style inherit light, dark and the
palette and add no dependency. The reason is fit with what the repository already has. Size is no part of
it: the 181,635 bytes above are Recharts' whole upstream UMD file, and what a build here would keep of it
was not measured.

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
- **Architecture and mindmap types are left out.** The first architecture diagram made the browser request 21
  more upstream chunk files, 339,655 bytes through gzip, cytoscape among them, which is more than the files
  the three chosen types requested together. What a product build would emit for them is unmeasured. Both
  are drawn well enough as flowcharts with groups, and that is the reason they wait.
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
tables agents already write, with sorting. No tool and no route are added, and an unreadable, interrupted or
over-limit block is shown as the text it is.

The review's findings left this recommendation in place and added two pieces of work outside the renderer.
Live text deltas gain a part key, so that the live pass cuts text where the transcript does (section 2); that
touches the two structured hosts and their event contract. The relay's text fallback sits in the plain
renderer, the reply validator and the single-line selection, so that it covers every producer of a reply
(section 4). The transport is unchanged: the block in the answer text stays the only thing an agent emits.

This is the only candidate in section 2 that takes one path for Claude and Codex, live in a hosted
conversation and after a rescan, on the desktop and on the phone.

### First build (stage 3, after the prototype is approved)

1. **Chart**: line, bar (grouped and stacked), area, scatter; axes, tooltip, a legend that hides and shows a
   series; light and dark; `en` and `uk` number and date formats.
2. **Diagram**: flowchart, sequence and state through the render frame of section 3, with its closed
   configuration, the inert image, the budget rules, token colours and a "show as text" switch.
3. **Table**: sorting for tables in assistant answers, with a visible sort mark and a keyboard path.
4. The opt-in registry at the four assistant call sites; the shared scanner, the part key on live deltas and
   the reducer precedence of section 2; the eligibility rule and the open-fence state; the limits and the
   fallback of section 3; the relay fallback of section 4 in its three places; and the sentences in the
   server instructions and the two tool descriptions.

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

States that accompany the set: a block whose fence is still open (its own lines at the reserved height), a
block that fails validation and an interrupted block (both raw), the limit-size and over-budget diagrams at
390 px (acceptance case 4), a reopened conversation with twelve diagrams (case 5), and one long answer holding
a chart, a diagram and a table together. Beside the frames the prototype runs the replay cases in each
engine's native shape (cases 6 and 9), the compact above-limit and unsupported-type fixtures (cases 14 and
15) and the network check that counts asset requests and diagram-derived requests (case 2), and it records
the chunks a production build emits.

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
| While the agent writes | In a hosted conversation the block draws when its fence closes, during the turn, and a rescan shows the same component because both passes scan the same text part (section 2). A transcript-only conversation draws it when the record lands |
| Charts with tooltips and a legend, light and dark | First build |
| Sequence, flow, architecture, state, trees | First build: sequence, flow and state as their own types; architecture and trees as flowcharts |
| Sortable tables | First build |
| Timelines, comparison cards, key metrics | Sketched in example 8 for a decision; built second (moved into the first build by the 2026-12-01 decision, `docs/design/intelligent-ui/README.md`) |
| Optional interactivity without credential access | Sort and series toggle; components are data-only, and diagram code runs in an origin with no credentials (section 3) |
| Fixed set, no arbitrary HTML or JavaScript, limits, fallback | Section 3 |
| Text fallback for Telegram | Section 4: every reply producer, with literal labels and inside the negotiated limits |

## 7. What this investigation could not confirm

- **Intelligent UI's wire format.** OpenAI documents the component library and the compiler and publishes neither
  the format nor a package. Sought in the announcement and the Help Center.
- **How Anthropic isolates a running visual or artifact.** Its pages document generated code, hosted execution
  and consent, and name no frame, origin or bridge.
- **The diagram stall on a real phone.** Probe D throttled a desktop processor under load. The prototype
  measures the phone driver at 4× and the operator's decision form reports the number.
- **Whether any browser gives the render frame its own thread.** In the probe's headless Chromium it shared the
  page's. The design assumes that everywhere. The stage 2 prototype since found that Chrome for Testing 149
  gives a sandboxed frame a process of its own unless that isolation is turned off; its numbers for both
  cases are in `docs/design/intelligent-ui/record-2026-12.md`. A WebKit engine and a phone remain unmeasured.
- **Mermaid on Safari.** The vendor's floor is 17.4. The installed browser drivers are Chromium only, so the
  first build needs one check on a WebKit engine or a phone, and one below the floor for the fallback.
- **Real chunk sizes here.** Section 5 measures upstream files only and rests no verdict on a product chunk
  size. The prototype records the chunks a production build emits for the chart, the diagram host and the
  frame's renderer, and whether ELK is among them.
- **Server rendering of Recharts and uPlot.** Neither was run on a server; the table says so.
- **How the relay service draws a code block.** The fenced form relies on the service showing a fence as
  literal monospace text, which is what its format guide promises for code. The service is outside this
  repository, so acceptance case 12 checks one delivered reply of each form on a phone.
- **The part key in real engine streams.** The Claude content-block index and the Codex item id were read
  from the host code that receives them; no engine was run. Acceptance case 6 replays recorded streams and
  then one real hosted turn per engine.
- **Mermaid's counting getters across versions.** `getData`, `getMessages` and `getActorKeys` are internal
  names read in 12.4.0. The version is pinned, and case 14 fails if one disappears.
- **How often each engine writes a valid block**, `chart` or `mermaid`, from the instruction paragraph alone. No
  engine was run. Acceptance case 6 includes a real hosted turn per engine.
- **The 20.5k reducer run.** That result in section 2 is the first review's probe. This revision repeated the
  split-block run and the blob case with a 21,000-character part (probe I) and did not repeat the 20.5k
  fixture itself.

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
| H · relay text (earlier revision) | The earlier section 4 examples through `relayPlainText` and `richTextRefusal` | The raw chart block delivers its JSON today. The shapes it tested are superseded by probe N |
| I · text boundary | Bun 1.4.0, the repository's own `appendRuntimeLiveTurnDelta`, `completeRuntimeLiveTurnItem` and `buildFeed`: one chart fence cut across two text parts, a citation-shaped literal in a label, a part with a chart and a verdict line, a 21,000-character low-whitespace part with a chart | One live item with a closed fence after two deltas; one live item joined with a newline after the completed record; two `prose` rows after a read; `prose`, `mem-citation`, `prose` for the label; one `review` item; one `blob` item |
| J · request credentials | Six ways of fetching one script from a `sandbox="allow-scripts"` frame, then the Mermaid ES module with all its imports, with a `SameSite=None; Secure` marker cookie stored for the asset origin; every request logged | The table in section 3: the cookie went out with the classic script and with both `use-credentials` forms, and with none of the 20 start requests or the later chunk requests of the module |
| K · admission | In the frame under the closed configuration: `detectType` on 14 sources with requests logged; `getDiagramFromText` and the database getters on 20 sources; `render` at 4× throttle on the above-limit and the limit-size sources, two runs for the latter; load average 12 to 18 | Section 3, "Admission before layout": no request for any type read; counts per type; 7.5 s for 800 nodes in 3,902 bytes; 1.7 to 2.6 s at 49 edges |
| L · package claims | The npm tarballs of uPlot 1.6.32, Recharts 3.11.3, Chart.js 4.6.2, Observable Plot 0.6.19 and ECharts 6.1.0, unpacked and read at the lines section 5 cites; the uPlot and Plot files compared byte for byte with their source tags; each linked address requested once | Every cited line holds the text quoted; the three tag files are identical to the packaged ones; every address answered |
| M · chart extents | Bun 1.4.0 arithmetic on the extreme values of acceptance case 3 | `1e308 - -1e308` is `Infinity` and normalising against it gives `NaN`; two stacked `1e308` give `Infinity`; a zero span gives `NaN`; at the 1e15 bound eight stacked series give 8e15 exactly and a span of 1.6e16 |
| N · relay fallback | Bun 1.4.0, the repository's own `relayPlainText`, `richTextRefusal`, `answerCapabilities` and `checkedAnswerV2` with the repository's rich request fixture: eight hostile labels as a paragraph, backslash-escaped and fenced; a short fence; limits negotiated to 500 and 200; a guest first line; a mention after a block as written, projected, and projected with the offset moved | Section 4: the fence is the one encoding that passes the rich check and returns the literal label from plain rendering; replies over a negotiated limit are refused by the validator; the unmoved mention offset is refused and the moved one accepted |

Package sizes in section 5 are `wc -c` and `gzip -9 -c <file> | wc -c` on the named files of each version's
tarball. Probes I to N were added for this revision on the same day, with the same browser and Mermaid
tarball (sha256 `025eb705…17f515`), private state and a loopback server on an ephemeral port.

## Deferred — not currently justified

- **An MCP render tool.** No longer deferred: the operator asked for it on 2026-12-22 beside the fenced blocks.
  `show_visual` checks the same schemas and names the wrong field; its call is drawn as the figure
  (`docs/design/intelligent-ui/README.md`).
- **An MCP Apps (`ui://`) host.** Revisit when a component must also run in another vendor's host.
- **Timeline, metrics and comparison components.** No longer deferred: the operator's 2026-12-01 answer to example 8 moved them into the first build (`docs/design/intelligent-ui/README.md`).
- **Filters and richer controls** beyond sorting and series toggles.
- **Growth of a component while its own block streams.** Needs a line-oriented body or a partial parser.
- **Live deltas for transcript-only conversations.** They need the session to be hosted; the record-by-record
  behaviour of section 2 stands until then.
- **A worker renderer for diagrams.** `beautiful-mermaid` in a worker gives a layout that can be stopped and
  never stalls the page. Its subset syntax and its youth keep it second. Revisit if the phone measurement fails
  at limits that still fit real diagrams.
- **Mermaid's architecture, mindmap and other types.** The first two request 339,655 bytes of upstream chunk
  files through gzip (probe F); their product chunk is unmeasured. Revisit on demand; until then they are raw
  blocks that GitHub still draws.
- **Table parser parity with GFM.** Tables without outer pipes and escaped pipes in cells. Revisit if agents
  write them often; today they render as they always have.
- **A spoken title for a component.** Speech keeps dropping fenced blocks.
- **A rendered image for Telegram.** Charts are pure SVG and `sharp` is present; diagrams would need the render
  frame's output rasterised on the server.
- **Graphviz and an own graph schema.** A second diagram language has no asker yet, and Graphviz brings an
  EPL-2.0 notice.
- **Export, download and saved component state.** The block in the transcript is the saved form.
