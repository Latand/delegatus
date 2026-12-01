# Keeping the project board’s main thread available

**Operator requirement, 30 November 2026 (paraphrase).** The operator needs to be able to point, click, type and dictate on the large Delegatus project board while its orchestrator conversation is open and updates continue. A spend mark must show its bubble within 150 ms. The work-machine operator terminal recorded the request in its board responsiveness report and follow-up.

The 457-card profile isolated two sources of unnecessary work. One clock tick committed every card. Eight seconds of text for the open orchestrator triggered 79–80 board renders even though no card content changed. Start with those two update paths. The full-mount and limited-mount comparison below gives the evidence for windowing columns if input still waits. Measure the remaining stall on the real board after each slice. [Work-machine procedure](#work-machine-profile-from-the-operator-terminal)

## Measurements

**Work machine.** The operator counted 322 and subsequently 443 mounted cards on the project board with the orchestrator panel open. A three-second observation with no operator input recorded 26 browser long tasks of 50–340 ms. Moving the pointer onto a spend mark and timing until the bubble became visible gave 3,312 ms. General input lag and earlier dictation stalls are operator observations. The incident record contains aggregate timings. It leaves the split between queueing, placement and presentation unknown, along with the delivery rate and competing CPU load.

**Earlier evidence.** An older production scroll trace caught a catalog change costing about 3.1 s across seven React tasks. The current code has a shared clock, reference-preserving board derivation, conditional catalog deltas and per-session runtime subscriptions. The older derivation test ran 357 cards with a separate conversation window. Its sub-50 ms metric covered model factories within a task, while the operator experiences the entire task and everything queued ahead of an interaction. The production revision in the report has the public commit subject starting “Spend marks open their popover without hanging the tab”. The design base has the subject starting “Latency blocks only on doubling against the base”. A source diff between the two shows identical shipped board, composer, orchestrator and files-client code. [Scroll measurements](conversation-scroll-perf.md) · [Derivation measurements](../../evidence/project-dashboard-derivation/README.md) · [Catalog encoding measurements](../../evidence/board-poll/encoding.json)

The earlier production-freeze report on slow board reads and queued recovery controls recorded one authenticated summary GET on 2 November at 57,137,436 decoded bytes, 11,839,202 encoded bytes and 12.93 s. A separate visible idle-update trace counted 14 long tasks in 38.663 s, longest 393 ms. The incident retains Viewer memory growth and multi-second curation-status calls as open server investigations. A delayed first byte can make the board wait while its renderer is idle. Correlate request-to-headers time, payload arrival and renderer tasks on the work machine before assigning that wait to browser code.

**Design-machine experiment.** Stage isolation rules reserved the running installation for its operator. In a scratch export of the design base, the existing kanban Chromium driver served the real Viewer components and production CSS over invented data. Its project-derivation scenario supplied 864 files, 284 flows, six live sessions and 619 tasks. We added 100 board-eligible tasks, half inbox and half assigned. The resulting project had 719 tasks including hidden history. No agent window overlay was open. Each fresh context confirmed the open seat and a mounted feed. At 1440 × 900, dark, English, normal motion, the ordinary bundle mounted 457 board cards. We counted `.card[data-id]` under the board. Only four rectangles intersected the viewport and their column body at the starting scroll offset. The document contained 19,273 elements at the first ordinary measurement. Column headers count task groups. Unlinked conversations also mount as cards.

Chrome 154.0.8037.97 ran headless with its default CPU speed under local gate admission, using the repository’s pinned Bun 1.4.0. The case used the shared fixture builder, a port assigned by the OS, private browser/state directories and a closed Viewer control URL. All product inputs came from the checkout. Real timers continued running. Measurements exclude initial navigation, opening/folding the panel, warming the stream and creating the fixture’s replies.

| Window | Controlled input |
| --- | --- |
| Quiet | 33.5 s without a gesture or injected update. Leaves time for the shared board clock to fire. Normal background activity continues. |
| Stream | 8 s of four text deltas every 100 ms distributed across the six structured sessions, including the seat. Delivery uses the driver’s EventSource seam and the production runtime bus. |
| Delta | Stream plus one task title alternating between two values every second. A files-change event requests the catalog through the normal client cache. A matching conditional base receives the pre-encoded delta. |
| Full | Same edit and stream, with the full pre-encoded representation returned for a changed version. Equal versions can answer 304. |
| Folded | Delta window after folding the seat with its own control. The folded component can retain mounted children. This tests the cost of the actual folded state. |
| Mount control | Same data and board model. The scratch fixture bundler lets each rendered column construct only its first 12 card elements. This estimates how much work depends on mounted rows. It lacks scrolling spacers, anchor correction and overscan. |

The Bun process in `serveEvidenceFixture` serves the HTML, bundled components and stylesheet. In the renderer, real browser intervals drive both the synthetic runtime envelopes and the alternating title edit. The fixture’s EventSource dispatch feeds the runtime bus and its per-session subscribers. The edit dispatches the files-changed DOM event. The production files client revalidates against the fixture’s fetch handler, parses the body and publishes the resulting board data. Warm-up waits for a live connection plus 1.8 s and includes the initial full catalog. The full/delta comparison therefore measures client parsing, application and rendering under the same data, with no production server, socket backlog or compression cost. Input timers share the main thread, so a busy renderer can delay the synthetic sender. Event counts below are actual deliveries. [Fixture server](../../src/components/kanban/issue1695BrowserHarness.ts#L846) · [Runtime delivery](../../src/hooks/runtimeBus.ts#L439)

The two ordinary passes reverse window order. The mount control changes row construction in the scratch bundle. The full-mount control uses the same bundle with the limit disabled. Each window specifies its recipients, encoding, panel state and row limit. The mount controls repeat the quiet, stream and delta windows. The diagnostic replay uses the driver’s production React profiling bundle with sibling commit markers, memo-factory intervals and counters. We counted whole-board renders separately from committed card components. Patched geometry methods in this replay count reads on card elements and element-scoped queries for the exact card selector. React and geometry counters are enabled only in diagnostic windows. The analysis filters continuously observed browser entries by the start/end marks.

### Window readings

On 30 November, Chrome tracing and a 1 ms V8 CPU sampler captured the page. Both analyses select the same renderer main thread and clip to the two page marks. Busy ms is the clipped union of outer RunTask intervals, including time descheduled inside a task. Style/layout is the union of UpdateLayoutTree and Layout slices. Forced ms is the sum of forcedStyleAndLayoutDuration reported by scripts in observed long animation frames, which can also appear in the trace’s style/layout total. The long-task column gives **every** PerformanceObserver task strictly over 50 ms. A dash means none. LoAF figures give count and maximum duration. The interval column gives the median and nearest-rank p95 of gaps in milliseconds between distinct consecutive Chrome `AnimationFrame::Presentation` timestamps on that renderer inside the marked window. A quiet screen can have a long interval between reported presentations while its renderer sleeps. Use task and input timing to identify stalls. Reads are decoded catalog-body bytes from the fixture transport per window, excluding health and HEAD. No additional full-body fetch was needed in the clean delta windows. Local fixture responses omit network transit. All figures are rounded to the shown precision.

| Pass, window | Start UTC | s | Text events | Body bytes | Busy ms | Tasks >50 ms | LoAF count / max ms | Style/layout ms | Forced ms | Presentation interval p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A quiet | 13:45:22 | 33.5 | 0 | 0 | 1052 | 144 | 2 / 160 | 111 | 11 | 16.8 / 1682.7 |
| A stream | 13:45:58 | 8.0 | 320 | 0 | 1945 | 103,51 | 2 / 123 | 324 | 83 | 50.0 / 200.7 |
| A delta | 13:46:07 | 8.0 | 320 | 2,728 | 2756 | — | 1 / 62 | 350 | 6 | 22.5 / 191.1 |
| A full | 13:46:16 | 8.03 | 316 | 9,453,176 | 2611 | 121 | 2 / 139 | 337 | 16 | 31.1 / 201.7 |
| A folded | 13:46:27 | 8.0 | 320 | 2,728 | 1946 | — | 1 / 72 | 181 | 1 | 93.4 / 202.3 |
| B folded | 13:46:46 | 8.0 | 320 | 2,728 | 2865 | 79,117,86,84,98 | 8 / 117 | 268 | 91 | 64.7 / 205.2 |
| B full | 13:46:57 | 8.02 | 320 | 9,453,176 | 2755 | 51 | 3 / 54 | 228 | 17 | 70.1 / 200.9 |
| B delta | 13:47:06 | 8.0 | 320 | 2,728 | 2633 | 111 | 4 / 129 | 244 | 15 | 69.6 / 201.1 |
| B stream | 13:47:15 | 8.0 | 320 | 0 | 1459 | — | 0 / 0 | 155 | 0 | 92.5 / 207.5 |
| B quiet | 13:47:24 | 33.5 | 0 | 0 | 837 | 163 | 1 / 175 | 13 | 0 | 499.7 / 505.7 |
| Limited A quiet | 13:48:06 | 33.5 | 0 | 0 | 567 | 57 | 2 / 73 | 92 | 6 | 16.7 / 1933.3 |
| Limited A stream | 13:48:42 | 8.0 | 320 | 0 | 1425 | 63 | 1 / 71 | 229 | 47 | 33.0 / 203.9 |
| Limited A delta | 13:48:51 | 8.0 | 320 | 2,728 | 1838 | — | 1 / 56 | 212 | 6 | 21.8 / 200.2 |
| Limited B quiet | 13:49:06 | 33.5 | 0 | 0 | 598 | 67 | 2 / 78 | 94 | 7 | 16.8 / 1933.3 |
| Limited B stream | 13:49:42 | 8.0 | 320 | 0 | 1444 | 51 | 1 / 58 | 231 | 39 | 34.2 / 200.7 |
| Limited B delta | 13:49:51 | 8.0 | 320 | 2,728 | 2007 | 53 | 1 / 63 | 218 | 3 | 26.7 / 200.5 |
| React quiet | 13:50:07 | 33.5 | 0 | 0 | 1269 | 183 | 2 / 196 | 152 | 8 | 17.6 / 1682.8 |
| React stream | 13:50:43 | 8.0 | 320 | 0 | 2710 | 95,53,81 | 4 / 110 | 418 | 78 | 35.9 / 198.9 |
| React delta | 13:50:53 | 8.0 | 320 | 2,728 | 3605 | 60,83,75 | 6 / 104 | 422 | 30 | 23.0 / 170.1 |
| React full | 13:51:02 | 8.01 | 316 | 9,453,176 | 2775 | 133,59 | 4 / 148 | 356 | 28 | 31.5 / 183.9 |
| React folded | 13:51:13 | 8.0 | 320 | 2,728 | 2072 | — | 1 / 50 | 194 | 1 | 48.4 / 172.4 |
| React limited quiet | 13:51:29 | 33.5 | 0 | 0 | 770 | 109 | 1 / 129 | 128 | 7 | 17.7 / 1545.4 |
| React limited stream | 13:52:05 | 8.0 | 316 | 0 | 2094 | 150 | 1 / 177 | 351 | 112 | 31.5 / 199.5 |
| React limited delta | 13:52:14 | 8.0 | 320 | 2,728 | 2747 | 63,70,52 | 5 / 76 | 297 | 6 | 31.6 / 199.9 |
| React others 1 | 13:53:10 | 8.0 | 320 | 0 | 297 | — | 0 / 0 | 43 | 0 | 17.4 / 1086.0 |
| React seat 1 | 13:53:19 | 8.0 | 320 | 0 | 3843 | 72 | 1 / 92 | 566 | 50 | 15.5 / 85.6 |
| React others 2 | 13:53:29 | 8.0 | 312 | 0 | 986 | 246 | 1 / 274 | 83 | 14 | 17.5 / 468.7 |
| React seat 2 | 13:53:38 | 8.0 | 320 | 0 | 4934 | 58,52,51 | 6 / 70 | 749 | 66 | 11.5 / 96.9 |

A and B are ordinary full-mount runs. Limited A and B use the mount control. “React” denotes the profiling replay. The seat-only and other-session windows send the same aggregate schedule to just the designated seat or the other five sessions respectively. Every completed stream window was live at exit and all six resulting session heads agreed with the expected revisions, including untouched sessions. No page exception was recorded in these windows.

### Where the time went

V8 sampled milliseconds below are cumulative in the named function’s stack, except memo comparison which counts only self samples in shallowEqual across the page. V8 and trace numbers overlap. The viewport column follows visibleViewportHeight, including native time charged to reading visual viewport properties. The scroll column follows the animation listener’s scrollContainers. The card column counts samples under the card component body. Sampling has roughly millisecond resolution and can miss short calls. Pairs below follow run order A/B or limited A/B.

| Mounts and input | Column render ms | Memo compare ms | Viewport read ms | Scroll collection ms | Card render ms |
| --- | --- | --- | --- | --- | --- |
| All quiet | 3 / 6 | 1 / 2 | 0 / 0 | 0 / 0 | 21 / 25 |
| All stream | 102 / 78 | 90 / 93 | 205 / 119 | 13 / 48 | 0 / 0 |
| All delta | 112 / 143 | 110 / 131 | 167 / 137 | 55 / 68 | 1 / 24 |
| All full | 105 / 119 | 103 / 129 | 164 / 140 | 54 / 74 | 15 / 4 |
| All folded | 115 / 147 | 122 / 157 | 63 / 130 | 0 / 0 | 2 / 8 |
| Limited quiet | 0 / 1 | 0 / 0 | 0 / 0 | 0 / 0 | 4 / 4 |
| Limited stream | 26 / 23 | 10 / 12 | 142 / 149 | 1 / 0 | 0 / 0 |
| Limited delta | 30 / 25 | 13 / 14 | 80 / 84 | 2 / 2 | 2 / 3 |

The replay counts board function invocations, then committed Viewer, dashboard, card and composer components using the existing React Profiler stamps. They differ because a parent can reconcile memoized rows without running their bodies. Memo ms is the union of the driver’s timed useMemo factories in the dashboard, bands hook and board. Card rect reads and card-list queries count exact API calls. Seat measures count the two width/growth callbacks in KanbanSeat. Diagnostic profiles include instrumentation cost.

| Replay | Board renders | Viewer / dashboard commits | Card / editor commits | Memo ms | Card rects / queries | Seat measures |
| --- | --- | --- | --- | --- | --- | --- |
| React quiet | 2 | 1 / 1 | 457 / 0 | 16 | 0 / 0 | 0 |
| React stream | 52 | 0 / 0 | 0 / 52 | 0 | 0 / 0 | 0 |
| React delta | 73 | 7 / 7 | 7 / 52 | 442 | 6398 / 56 | 0 |
| React full | 72 | 7 / 8 | 464 / 52 | 213 | 6398 / 56 | 0 |
| React folded | 71 | 7 / 7 | 7 / 52 | 187 | 6398 / 56 | 0 |
| React limited quiet | 2 | 1 / 1 | 38 / 0 | 31 | 0 / 0 | 0 |
| React limited stream | 52 | 0 / 0 | 0 / 52 | 0 | 0 / 0 | 0 |
| React limited delta | 70 | 7 / 7 | 7 / 52 | 444 | 532 / 56 | 0 |
| React others 1 | 0 | 1 / 0 | 0 / 0 | 0 | 0 / 0 | 0 |
| React seat 1 | 80 | 0 / 0 | 0 / 79 | 0 | 0 / 0 | 0 |
| React others 2 | 1 | 0 / 1 | 457 / 0 | 25 | 0 / 0 | 0 |
| React seat 2 | 79 | 0 / 0 | 0 / 79 | 0 | 0 / 0 | 0 |

<details>
<summary>Pilot readings and corrections</summary>

**Pilot disposition.** In the first replay the fixture answered health or metadata reads with a catalog body. A toast also intercepted the first attempt to set up the folded control. The completed pre-fold windows were retained. Folding through the same button’s activation outside the timing interval recovered that control. The final runs corrected both read contracts and used precomputed full and delta replies so test-side encoding stayed outside the measured work. The table below records the pilot using the same methods. It has no weight in the decision.

| Pilot window | s | Events | Full / delta replies | Busy ms | Tasks >50 ms | LoAF count / max ms | Style/layout / forced ms | Presentation interval p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A quiet | 33.5 | 0 | 5 / 0 | 1217 | 155 | 1 / 169 | 114 / 8 | 17.0 / 1499.7 |
| A stream | 8.0 | 320 | 2 / 0 | 2146 | 77,58 | 2 / 93 | 364 / 67 | 33.3 / 189.3 |
| A delta | 8.0 | 320 | 1 / 8 | 2669 | 52 | 4 / 62 | 335 / 16 | 32.7 / 170.6 |
| A full | 8.01 | 320 | 10 / 0 | 2491 | 80 | 1 / 93 | 345 / 8 | 33.1 / 149.9 |
| A folded (setup retry) | 8.0 | 320 | 1 / 8 | 3084 | 94,54,61,97,51,53,66,55 | 12 / 103 | 323 / 102 | 75.2 / 216.6 |
| B folded | 8.0 | 320 | 1 / 8 | 2851 | 81,53,58,57,111,66,55,74 | 14 / 125 | 254 / 102 | 79.2 / 217.7 |
| B full | 8.01 | 320 | 9 / 0 | 2214 | — | 0 / 0 | 179 / 0 | 53.9 / 193.5 |
| B delta | 8.0 | 316 | 2 / 8 | 2369 | 161,119 | 2 / 176 | 192 / 6 | 74.2 / 197.9 |
| B stream | 8.0 | 320 | 1 / 0 | 1616 | — | 0 / 0 | 166 / 0 | 96.3 / 205.4 |
| B quiet | 33.5 | 0 | 6 / 0 | 901 | 160 | 1 / 178 | 16 / 0 | 499.9 / 507.8 |
| React quiet | 33.5 | 0 | 5 / 0 | 1284 | 198 | 2 / 217 | 118 / 11 | 17.0 / 1928.0 |
| React stream | 8.0 | 320 | 1 / 0 | 2488 | 77,51 | 4 / 90 | 353 / 72 | 64.0 / 211.3 |
| React delta | 8.0 | 320 | 1 / 8 | 2893 | 53 | 3 / 63 | 358 / 8 | 33.2 / 197.7 |
| React full | 8.03 | 316 | 10 / 0 | 3121 | 150,65,67 | 4 / 161 | 364 / 24 | 33.0 / 199.9 |
| React folded | 8.0 | 320 | 1 / 8 | 2349 | 118,61 | 3 / 125 | 190 / 19 | 69.8 / 214.0 |

</details>

### What the controls establish

- **Clock.** During the clean quiet diagnostic window there were no catalog bytes, transcript events or presence scans. One 183 ms task began at 30,820.9 ms after navigation. A 30 s interval callback ran at 30,821.1 ms. React committed 457 cards, and the eight sampled card prop comparisons all changed `nowMs`. The enclosing LoAF was 196 ms. Only 16 ms of memo factories ran across the whole window. Five callbacks with the same 30 s cadence fired in this window, so counting intervals alone would misattribute the work. The 144 and 163 ms ordinary tasks corroborate the spike without React instrumentation.
- **Runtime text.** In eight seconds, 320 delivered events produced 52 board renders, zero dashboard commits, zero committed card bodies and zero timed memo-factory work in the stream-only replay. The seat composer committed 52 times. Each column still builds the children that React compares. Across the ordinary stream runs, the column stack accounted for 78–102 ms and memo comparisons for 90–93 ms. Opening the board to a seat transcript exposes work that a count of committed cards misses.
- **One catalog edit.** The delta replay did commit seven changed card components and seven dashboard updates. It ran 73 board renders and spent 442 ms cumulatively inside memo factories. The largest one took 37.7 ms. The projection, band grouping and kanban model accounted for 168, 136 and 94 ms respectively, rounded from the timed factories. The largest LoAF script was an 84 ms React scheduler callback. Eight transport replies can include a last response whose UI commit falls beyond the end mark. For actual correctness tests wait for the final row value as well as for the runtime head.
- **Full bodies.** In each clean ordinary edit window eight responses transferred 9,453,176 decoded bytes in forced-full mode or 2,728 bytes as deltas. Individual replies were 1,181,643/1,181,651 or 337/345 bytes, using the same two task titles. Busy time changed direction between the two pairs. This establishes the bandwidth advantage. Timing varied enough to preclude a main-thread speedup estimate for a transport rewrite. The full React window also crossed the 30 s clock and the sampled changed prop was `nowMs`. Its 464 card commits combine clock and edit work. Dividing counts and decoded bytes by elapsed minutes gives zero catalog reads or bytes in both quiet and stream-only pairs. At one edit/s, both modes approached 60 reads/min. Delta traffic was about 20.5 kB/min and full traffic about 70.7 MB/min (decimal units). The fixture’s normal live stream-only windows had zero catalog bodies.
- **Mounted rows and scans.** The mount control kept the same four intersecting rows, with 38 mounted and 3,649 document elements. On catalog edits the diagnostic counter fell from 6,398 card rectangle reads to 532, exactly 14 visits per mounted row in either case. The 56 selector calls stayed constant. The presence effect depends on the model and scans the body of each visible column. It performed zero card reads in the stream-only window. A separate document scroll listener in the column animation collected scrollers during feed scrolling. Its ordinary delta cost was 55/68 ms and fell to 2/2 ms in the mount controls. A geometry read can force pending style/layout. It does not imply every visit causes a layout.
- **Panel and feed.** In the first ordinary pair, folding the panel reduced style/layout during the edit window from 350 to 181 ms. In the reversed pair it changed from 244 to 268 ms. Folded sessions still had a feed node, and the folded diagnostic replay still had 52 editor commits. The seat’s width/growth callbacks counted zero in each eight-second diagnostic window. V8 instead sampled the composer’s viewport getter on both its render and React’s snapshot recheck. In the open stream-only runs it accounted for 205/119 ms. In the first run a 103 ms timeout included 76 ms of forced style/layout. This implicates viewport and scroll work during streaming. It gives no basis for a general seat-panel rewrite.
- **Severity on the work machine.** The fixture reproduced long clock and streaming tasks. Its quiet windows contained one long task per 33.5 s. They do not reproduce the work machine’s 26 tasks in three seconds. Live feed length, update mix, full-body fallbacks, layout invalidation, browser state and competing CPU work remain discriminators. Use the work-machine recording to assign that *additional* time before extrapolating a speedup or attributing the earlier dictation stalls.

**Selecting the producer.** A second profiling replay alternated between targeting the five other sessions and targeting the seat. Both conditions used four events per 100 ms batch with identical event size. In chronological order the other/seat/other/seat windows produced 0/80/1/79 board renders. The single render in the third window coincided with a clock crossing and 457 card commits. Seat-only windows produced 79 editor commits each and zero card commits. The five other sessions can continue to stream without rendering the board. Narrowing the seat subscription is the first stream change to test.

**Input replay.** We also exercised the terminal collector below through the existing board driver, using its browser/server, short phase timers and real browser mouse/keyboard events. The browser’s content area was 1440 × 813 at scale 1, with 457 mounted cards, four intersecting cards and the seat open. Six sessions shared four text deltas per 100 ms during the gestures. Each pass entered and left the same spend mark three times, then clicked the seat field and typed six characters at 160 ms intervals. The table gives milliseconds. For hover, the start is the browser event timestamp. The first number in each pair is the first animation callback observing a visible bubble, and the second is the following animation callback. For click and keys, group Event Timing by interaction and take the longest event duration.

| UTC finish | Gesture window s | Hover dispatch ms | Bubble first observed / following callback ms | Composer click ms | Key groups seen, duration ms | Presentation interval p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| 30 Nov 13:52:45 | 4.06 | 5, 50, 18 | 510/551, 578/598, 248/263 | 408 | 32, 16, 16, 16, 16, 32 | 35.1 / 135.3 |
| 30 Nov 13:54:14 | 3.83 | 13, 18, 7 | 410/437, 267/283, 211/226 | 328 | 24, 72, 88, 16, 32, 24 | 28.9 / 109.9 |
| 1 Dec 00:29:22 | 2.77 | 9, 9, 6 | 277/289, 125/135, 220/229 | 200 | 32, 16, 16 (three groups observed) | 21.2 / 102.7 |

All three passes received one trusted click and six input events. In the last run the observer requested the minimum 16 ms Event Timing threshold and returned durations for three of the six keys. The other three durations are unknown. The ordinary card hover proxy (second animation callback with the card hovered) gave 54, 51, 38 ms in the second pass and 76, 30, 34 ms in the third. The first collector omitted this probe. Both later passes started gestures with 66 descendants in the feed. These callback times indicate render opportunities. A compositor frame or screenshot establishes when the operator could see the change.

The same long-task observer counted 78, 62, 99, 55, 56, 77 and 279 ms during the first gesture window, then 147, 63, 245, 54 and 53 ms during the second, and 57 and 157 ms during the third. The respective LoAF counts and maxima were 14/301 ms, 10/291 ms and 5/182 ms. The abbreviated idle and dictation phases in this collector check only exercised phase boundaries. The renderer-generated fake stream produces no CDP network frames. Classification of direct file reads, early aborts, pending reads and multiplexed heartbeats, catalog revisions and deltas was checked separately with synthetic CDP events. A 165 ms pointer-down handler contributed to the first 408 ms click. In the third pass the pointer-down handler took 84 ms and the click event waited 166 ms for dispatch within a single 200 ms interaction. Different events in a group can wait on each other. Eight of the nine hovers exceeded 150 ms to the first observed visible bubble. All three clicks exceeded 100 ms. The real-board acceptance uses the operator’s gestures, presented frames and microphone.

## Decision and implementation order

Keep the complete ordered board model. Give the seat transcript, the column list and the visible card content separate update boundaries. Bound the number of card subtrees a column keeps alive. The model remains the source for totals, search, sort, drag destinations, remote presence and keyboard navigation. A renderer may have four cards in view while the operator can still reach all 457.

1. **Remove the board-wide clock prop from rows whose visible state has not changed.** `ProjectDashboard` reads `BOARD_CLOCK_MS`. `KanbanBoard` passes a time bucket into its model and then passes milliseconds through every column to every memoized card. Keep one shared wall clock. Make the top-level model publish changes when a sorting, retention, liveness or attention threshold actually crosses. Pass stable semantic row state and subscribe time-dependent labels at the leaf. A card with an absolute date needs no tick. On resume, backwards wall time, filtering and reordering, compare with full derivation at the same instant, including a transition on a card outside the window. Age text, deadlines and “waiting” must still advance while the feed is quiet. [Dashboard clock](../../src/components/ProjectDashboard.tsx#L630) · [Shared cadence](../../src/hooks/useNowSeconds.ts#L15) · [Model and card inputs](../../src/components/kanban/KanbanBoard.tsx#L570) · [Card time consumers](../../src/components/kanban/KanbanCard.tsx#L491)

2. **Stop transcript-only updates at the seat.** The board subscribes to the designated session’s capability surface to compute one “waiting” flag. Return that projected value with equality at the subscription, preserving registration, migration, incumbent and lifecycle transitions. The header, live feed, editor and any open reader keep the session detail they draw. Reuse the existing keyed runtime bus and project indexes. On a catalog delta, preserve references for unchanged projection rows, band membership and column order. Compare a title-only edit with a cross-column move against full derivation, including both affected columns. During the delta replay, model factories still consumed 442 ms with 457 mounts and 444 ms with 38. Changing the mounted range alone leaves that work. Reuse the existing per-project derivation and feed it the changed task and related file/flow references where the work-machine profile shows the same cost. Give a column stable membership/order and stable handlers, with per-card invalidation for edits, deployments, read state and action availability. Compare the committed prop reasons before adding a subscriber. Distinct messages, local drafts, IME composition, dictation and optimistic edits must survive reordering and reconnect. Avoid broadcasting progress, text or wall time through a provider above every column. [Board seat read](../../src/components/kanban/KanbanBoard.tsx#L508) · [Seat capability hook](../../src/components/orchestrator/useSeatSurface.ts#L19) · [Runtime subscriptions](../../src/hooks/useRuntime.ts#L63) · [Existing stable card handlers](../../src/components/kanban/KanbanBoard.tsx#L3027)

3. **Window the rows of each scrollable column.** Place spacers above and below a contiguous variable-height range. Start from estimated heights, measure mounted rows with one ResizeObserver per column and preserve the first visible row and its pixel offset as measurements, widths, language, fonts, expansion or ordering change. Include dividers, unlinked rows and drafts in the layout. Start with one viewport of overscan on each side, limited to 12 extra rows per side. Always mount every visible row. Pin the focused editor, pointer drag source and active anchor while their interaction owns them. Carry selection, draft and delivery state by stable identity above the mounted subtree. Clear stale measurement entries when a row leaves the current model, discard width-dependent measurements on width change, and release the column cache on project switch. Skip mounting inactive tabs after ownership handoff. Preserve the existing desktop and phone entry points.

   Change the DOM-dependent consumers in the same slice. Arrow navigation, focus restoration, reader opening, search and deep links resolve a model index, scroll it into view and focus after mount. Prefix heights provide drag hit testing between unmounted rows. Scroll in visible steps during a drag and preserve insert position through concurrent updates. Keep full column counts and accessible list positions. Browser find-in-page sees mounted text only. The existing board search must find and reveal an offscreen card. Check pinned anchors when scrolling a popover out of view and when its task is removed. Presence still intersects the row, column, board and viewport, excluding overscan. Apply width/fly animations to mounted participants and preserve the scroll anchor when a hidden destination becomes visible. Verify top/side seat, tabs and wide columns, folded groups, keyboard-only use, zoom, English/Ukrainian and both themes before removing the full-mount comparison. [Column mounting](../../src/components/kanban/KanbanBoard.tsx#L3595) · [Keyboard navigation](../../src/components/kanban/KanbanBoard.tsx#L2005) · [Visibility measurement](../../src/components/kanban/KanbanBoard.tsx#L2583) · [Layout animation](../../src/components/kanban/columnLayoutAnimation.ts#L118)

4. **Remove redundant layout reads on the measured stream path.** Cache visible viewport dimensions on actual viewport resize/scale changes and on resume. Share the stable measurement among composer subscribers. Keep the mobile keyboard and zoom behavior. Exit the column animation scroll handler immediately when no animation or pending restoration owns the event. During a transition keep its small set of relevant scrollers and release it with the transition. Batch geometry reads before writes. Keep presence’s existing 100 ms moving throttle and 120 ms settling delay. Apply a per-frame cap to already-due work so sustained scrolling cannot turn the visibility scan into a per-frame operation. The seat growth observer still needs to see real changes to the draft and grip. Keep returning the last complete geometry during invalidation. Allow one scheduled geometry pass per frame and one pending invalidation per column. A delayed frame consumes the latest geometry. Apply every semantic text and catalog change in order, even when their geometry measurements are coalesced. [Viewport read](../../src/hooks/useComposer.ts#L30) · [Visual viewport calculation](../../src/lib/composerScroll.ts#L44) · [Scroll listener](../../src/components/kanban/columnLayoutAnimation.ts#L632) · [Seat growth](../../src/components/kanban/KanbanSeat.tsx#L106)

Run the real-board comparison after each slice. Stop when the idle, input, bubble and dictation objectives all hold on the agreed workload. Recheck the clock and the same edited and unaffected rows after each slice. The mount-control reduction bounds the potential common work of several slices. Savings measured on overlapping stacks or during the same clock tick cannot be added.

### Catalog and recovery contract

The current producer builds full, conditional and delta representations in the files route’s operator projection and board encoder. The client cache certifies per-request scope, protocol, ETag and generation. Its normal fetch, pinned/hydration reads, hidden-tab refresh, SSE revision notification, reconnect and polling fallback converge there. Runtime text and log events have their own cursor and reducers. Preserve access-filtered projections, ordering, scope changes, stale-response rejection and the existing full recovery. A malformed delta or wrong base drops the candidate representation and takes one full recovery read. For example, seven small edits and one reset must converge to the same ordered model as a fresh authorized full read, including deleted rows. Keep the existing retry bound. For a stable authorized scope, an unusable recovery response must leave the last authorized board intact and surface its failure through the existing error path. A permission or principal change must clear the previous principal’s view. Observe conditional headers, decoded bytes, revalidation reason and parse/apply time on the real machine before changing this contract. [Producer](../../src/app/api/files/operatorProjection.ts#L440) · [Apply and recovery](../../src/hooks/useFiles.ts#L962) · [Live and fallback cadence](../../src/hooks/useFiles.ts#L1730) · [Stream multiplexer](../../src/lib/streamMux/protocol.ts#L31)

### Expected gain and stopping point per slice

| Slice | Measured opportunity and implementation check |
| --- | --- |
| Clock isolation | Remove up to 457 whole-card commits on an otherwise quiet tick, leaving only rows whose displayed state changes. The 144/163 ms raw tasks and 183 ms diagnostic task set the ceiling for the isolated event. Count commits, recompute at the same wall time and measure the next clock crossing. A 30 s clock alone cannot explain a cluster every three seconds. |
| Seat and column subscriptions | Eliminate the 52 reconciliations seen in the stream-only replay when board-visible seat state is constant. The ordinary column stack alone costs 78–102 ms per eight seconds, plus some of the 90–93 ms of application-wide shallow comparison. Keep the 52 seat/editor updates needed to display text. On a real seat state transition the header must update. A one-title edit should update the affected card and any changed column membership. Measure the seven observed card commits, the model factories and unchanged column traversals independently. |
| Column windowing | With identical data the mount control removed 419 subtrees and 5,866 rectangle reads per eight-second edit window. Ordinary busy time on that window fell by 918 and 626 ms in the respective comparisons, about 33% and 24%. The ordinary quiet spikes fell by 87 and 96 ms. Use this as the opportunity for row mounting and its downstream layout, with allowance for real window bookkeeping, variable heights and pinned rows. This reduction includes work also counted under clock and subscription changes. |
| Viewport and scroll handling | The scroll-collection stack alone cost 55–68 ms per eight-second full-mount delta window. Compare a stream at fixed geometry, then resize the seat, zoom, scroll a column and raise the phone keyboard. Target zero document-wide scroller collections in idle feed scrolling and a stable viewport snapshot until resize. Residual viewport work after the mount control still accounted for 142/149 sampled ms during streaming. Those values bound the sampled opportunity and include necessary layout. |
| Spend first paint, conditional | Compare entry-to-dispatch with first-visible-frame time on a real crowded card after the preceding slices. If placement still dominates, move only the first placement ahead of the expensive search. The work-machine gap to the target is 3,162 ms. The controlled hover readings above bound the part remaining after dispatch in the fixture. No additive saving or achieved real-board latency is assumed. |

## Implementation acceptance

Run the work-machine procedure below on the real project board, with at least 400 logical cards, the orchestrator panel and feed open, current data flowing and the operator’s microphone available. Record counts/rates, mounted rows, foreground state and ranges for each run. Match the same workload on the merge base and candidate. Archive private traces with the build and capture time. Repeat after any change to renderer, transport, dependencies or profiling setup.

| What the operator experiences | Result to record |
| --- | --- |
| At rest with updates continuing | Zero or isolated tasks over 50 ms. Operationally, aim for zero in each idle minute. For a single outlier record its stack and repeat. Recurring clock stalls or clusters in any three-second window fail the idle objective. |
| Hover, click and typing | At most 100 ms to visible response for each named gesture. Report individual slow interactions and page INP for clicks and keys. Report card hover separately. |
| Spend mark | At most 150 ms from pointer entry to the first visible bubble on the busy board. Record queue delay and placement work separately. Include a crowded card near the viewport edge. |
| Dictation | The operator can dictate and stop with live board updates, receives the expected text, and observes no freeze or missing speech. Compare the recorded interim/final behavior and responsiveness with the same provider and input on the base. |
| Board integrity | Complete ordering, counts, presence, annotations and navigation agree with the full model at the same clock time, including untouched, updated, deleted and offscreen rows. Live text, focus and an unsent draft survive scrolling, reconnect and background/resume. |

Treat these as feature acceptance goals. For a regression decision, use paired base-relative readings on the same hardware/data/load with run-to-run spread. Latency blocks a merge or deploy when it at least doubles relative to the base or the operator feels the increase. Document a small overshoot of an absolute target in the PR with both timings and whether the feature objective was met. For example, 98 → 104 ms without perceptible change warrants a note and a repeat. A repeatable 55 → 115 ms, an audible dictation loss or a visible sustained freeze warrants a fix. Missing traces, an unexercised input method or a quiet stream leave that acceptance item open.

## Work-machine profile from the operator terminal

Use the checkout of each serving build, installed dependencies including `playwright-core`, desktop Google Chrome or Chromium, Node with ESM support, and a terminal on the work machine’s graphical desktop. Open the **real project** in the new browser window. Use the same identity, board filters, column/seat placement, feed, zoom, normal window size, language, theme, display refresh rate and dictation provider as during the incident. In this fresh browser, sign in through the normal UI. Set up microphone access and the dictation provider before expanding the seat on the target board, then restore the incident settings. Keep the board in front with the terminal alongside it. Record the serving release from the Viewer, browser version, CPU load, whether extensions were present and display settings in the private comparison notes. Run once on the operator’s usual Chrome profile using the DevTools Performance panel as a cross-check if an extension or OS dictation integration requires that profile.

Run this block in Bash from the checkout root for each capture. It reads the collector from this document and resolves Playwright from the checkout. If the serving checkout predates the document, set `DESIGN` to the path of your saved copy first. Each run gets a fresh private directory in `CAPTURE`. Keep this shell open for the reduction below.

```bash
umask 077
export CAPTURE="$(mktemp -d)"
export CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome-stable || command -v google-chrome || command -v chromium || command -v chromium-browser)}"
python3 - "${DESIGN:-docs/design/board-main-thread.md}" "$CAPTURE/collector.mjs" <<'PYTHON'
from pathlib import Path
import sys
lines = Path(sys.argv[1]).read_text().splitlines()
start = lines.index("```javascript") + 1
end = lines.index("```", start)
Path(sys.argv[2]).write_text("\n".join(lines[start:end]) + "\n")
PYTHON
test -s "$CAPTURE/collector.mjs" && test -x "$CHROME_BIN" &&
  node --input-type=module < "$CAPTURE/collector.mjs" &&
  ls -lh "$CAPTURE/trace.json" "$CAPTURE/readings.json"
```

The collector attaches to the chosen board across a reload, waits eight seconds for warm-up and samples the board at both ends of every phase. The trace can include page content. Keep the trace and signed-in browser local and publish aggregate measurements.

<details>
<summary>Collector source used by the terminal command</summary>

```javascript
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'

const out = process.env.CAPTURE
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN, headless: false,
  ignoreDefaultArgs: ['--mute-audio']
})
try {
  const ctx = await browser.newContext({ viewport: null })
  const page = await ctx.newPage()
  console.log('Use this browser window to open the work board, sign in and expand the seat.')
  const minMounted=Number(process.env.MIN_MOUNTED || 400)
  const card = '[data-kanban-board] .card[data-id]'
  const feed = '[data-kanban-seat][data-collapsed="0"] [data-feed-state]'
  await page.waitForFunction(([c,f,m]) => document.querySelectorAll(c).length >= m &&
    document.querySelector(f)?.getBoundingClientRect().height > 0,
    [card,feed,minMounted], { timeout: 300000 })
  await page.bringToFront()
  const cdp = await ctx.newCDPSession(page)
  await cdp.send('Network.enable')
  const pending = new Map(), requests = [], stream = new Map(), traffic = []
  cdp.on('Network.requestWillBeSent', e => {
    const u = new URL(e.request.url)
    if (u.pathname === '/api/files') {
      const view = e.request.method === 'HEAD' ? 'head' :
        u.searchParams.get('view') === 'storage-health' ? 'health' :
        u.searchParams.has('path') ? 'pinned' : u.searchParams.get('view') === 'summary' ? 'summary' : 'files'
      pending.set(e.requestId, {t:e.timestamp, view, kind:'unanswered', bytes:0})
    }
  })
  cdp.on('Network.responseReceived', e => {
    const r = e.response
    if (e.type === 'EventSource' || r.mimeType === 'text/event-stream') {
      stream.set(e.requestId, new URL(r.url).pathname)
    }
    const row = pending.get(e.requestId)
    if (!row) return
    const h = Object.fromEntries(Object.entries(r.headers).map(([k,v]) => [k.toLowerCase(),v]))
    Object.assign(row, {headersAt:e.timestamp, status:r.status, reset:h['x-llv-board-reset'],
      kind:r.status === 304 ? 'same' : r.status < 200 || r.status >= 300 ? 'error' :
        h['x-llv-files-delta-base'] ? 'delta' : h['x-llv-board-protocol'] === '2' ? 'full-v2' : 'response'})
  })
  cdp.on('Network.dataReceived', e => {
    const row = pending.get(e.requestId)
    if (row) row.bytes += e.dataLength
  })
  for (const state of ['loadingFinished','loadingFailed']) {
    cdp.on('Network.' + state, e => {
      const row = pending.get(e.requestId)
      if (row) requests.push({...row, end:e.timestamp, wire:e.encodedDataLength, outcome:state})
      pending.delete(e.requestId)
      stream.delete(e.requestId)
    })
  }
  cdp.on('Network.eventSourceMessageReceived', e => {
    const route = stream.get(e.requestId)
    const source = route === '/api/runtime/stream' ? 'runtime' :
      route === '/api/logs/stream' ? 'logs' : route === '/api/streams' ? 'mux' : 'other'
    let name = e.eventName, body = e.data, kind = 'other'
    try {
      if (source === 'mux' && name === 'e') {
        const cut = body.indexOf('\n')
        name = JSON.parse(body.slice(0, cut))[1]
        body = body.slice(cut + 1)
      }
      if (['heartbeat','ping','up','end','ready','reset','fault','chunk'].includes(name)) kind = name
      else if (name === 'message' || !name) {
        const envelope = JSON.parse(body)
        kind = ['delta','item','files.revision','session-status'].includes(envelope?.kind) ? envelope.kind : 'message'
      }
    } catch { kind = 'unclassified' }
    traffic.push([e.timestamp, source, kind])
  })
  // Discover streams opened before attachment via their next response on reload.
  await page.reload({waitUntil:'domcontentloaded'})
  await page.locator(feed).first().waitFor()
  await page.waitForTimeout(8000)
  await cdp.send('Performance.enable')
  const {metrics} = await cdp.send('Performance.getMetrics')
  const origin = metrics.find(m => m.name === 'NavigationStart')?.value
  if (!Number.isFinite(origin)) throw Error('Missing navigation time for network correlation')
  const shape = () => page.evaluate(([c,f])=>{
    const all=[...document.querySelectorAll(c)]
    const visible=all.filter(el=>{
      const a=el.getBoundingClientRect(), b=el.closest('.col-body')?.getBoundingClientRect()
      return b && a.width && a.height && Math.min(a.bottom,b.bottom,innerHeight)>Math.max(a.top,b.top,0)
        && Math.min(a.right,b.right,innerWidth)>Math.max(a.left,b.left,0)
    })
    return {columns:[...document.querySelectorAll('.column .col-head .n.num')].map(n=>Number(n.textContent)),cards:all.length,visible:visible.length,dom:document.querySelectorAll('*').length,
      open:!!document.querySelector(f)?.getBoundingClientRect().height,
      viewport:[innerWidth,innerHeight,devicePixelRatio],foreground:document.visibilityState,
      feedElements:document.querySelector('[data-kanban-seat] [data-feed-state]')?.getElementsByTagName('*').length,language:document.documentElement.lang,zone:Intl.DateTimeFormat().resolvedOptions().timeZone}
  },[card,feed])
  const initial=await shape()
  if(initial.cards<minMounted || !initial.open || initial.foreground!=='visible') throw Error('Workload missing')
  await page.evaluate(()=>{
    const rows={long:[],frames:[],events:[],hover:[],input:[],cardHover:[],draftChanges:[],hidden:[],gestures:[]}
    const obs=[]
    for(const type of ['longtask','long-animation-frame','event']){
      if(!PerformanceObserver.supportedEntryTypes.includes(type)) throw Error('Missing '+type)
      const observer=new PerformanceObserver(list=>{
        for(const e of list.getEntries()){
          if(type==='longtask') rows.long.push([e.startTime,e.duration])
          if(type==='long-animation-frame') rows.frames.push([e.startTime,e.duration,e.blockingDuration,
            e.scripts.map(s=>[s.invokerType,s.sourceFunctionName,s.executionStart,s.duration,s.forcedStyleAndLayoutDuration])])
          if(type==='event' && e.interactionId) rows.events.push([e.startTime,e.name,e.interactionId,
            e.processingStart-e.startTime,e.processingEnd-e.processingStart,e.duration])
        }
      })
      observer.observe(type==='event'?{type,durationThreshold:16}:{type})
      obs.push(observer)
    }
    document.addEventListener('visibilitychange',()=>rows.hidden.push([performance.now(),document.visibilityState]))
    for(const name of ['click','keydown','input']) document.addEventListener(name,e=>{
      if(!e.isTrusted) return
      rows.gestures.push([e.timeStamp,name])
      if(name==='input') rows.input.push(e.timeStamp)
    },true)
    // Sample only the draft length during dictation. Programmatic transcripts can bypass input events.
    window.armDictationMeter=()=>{
      const field=document.querySelector('[data-orchestrator-conversation] textarea')
      if(!field) throw Error('Open the seat composer for dictation')
      let size=field.value.length
      const sample=()=>{if(field.value.length!==size){size=field.value.length;rows.draftChanges.push(performance.now())}}
      const timer=setInterval(sample,100)
      return ()=>{sample();clearInterval(timer)}
    }
    document.addEventListener('pointerover', e=>{
      const card=e.target.closest?.('.kb .card[data-id]')
      if(e.isTrusted && card && !(e.relatedTarget instanceof Node && card.contains(e.relatedTarget))){
        const t=e.timeStamp, row=[t,performance.now()-t,null];rows.cardHover.push(row)
        requestAnimationFrame(()=>{if(card.matches(':hover')) requestAnimationFrame(()=>row[2]=performance.now()-t)})
      }
      const mark=e.target.closest?.('[data-spend][role="button"]')
      if(!e.isTrusted || !mark || (e.relatedTarget instanceof Node && mark.contains(e.relatedTarget))) return
      const start=e.timeStamp, dispatched=performance.now(), row=[start,dispatched-start,null,null]
      rows.hover.push(row)
      const watch=()=>{
        const bubble=document.querySelector('[data-spend-pop="'+CSS.escape(mark.dataset.spend)+'"]')
        if(bubble?.checkVisibility({opacityProperty:true,visibilityProperty:true})){
          const b=bubble.getBoundingClientRect()
          if(b.width && b.height && b.bottom>0 && b.top<innerHeight && b.right>0 && b.left<innerWidth){
            row[2]=performance.now()-start
            requestAnimationFrame(()=>row[3]=performance.now()-start)
            return
          }
        }
        if(mark.matches(':hover') && performance.now()-start<10000) requestAnimationFrame(watch)
      }
      requestAnimationFrame(watch)
    },true)
    window.boardReadings={rows,obs}
  })
  const phases=[]
  await cdp.send('Tracing.start',{categories:'toplevel,devtools.timeline,blink.user_timing,v8,disabled-by-default-v8.cpu_profiler',transferMode:'ReturnAsStream'})
  for(const [name,seconds] of [['idle',60],['gestures',45],['dictation',30],['idle-again',60]]){
    const before=await shape()
    const start=await page.evaluate(n=>{
      if(n==='dictation') window.stopDraftMeter=window.armDictationMeter()
      return performance.mark(n+'-start').startTime
    },name)
    console.log(name,seconds,'seconds')
    await page.waitForTimeout(seconds*1000)
    const end=await page.evaluate(n=>{
      if(n==='dictation') window.stopDraftMeter()
      return performance.mark(n+'-end').startTime
    },name)
    phases.push({name,start,end,before,after:await shape()})
  }
  await page.waitForTimeout(500)
  const waitingAtEnd = [...pending.values()].map(row => ({...row, outcome:'pending'}))
  const settledAtEnd = requests.slice()
  const done=new Promise(resolve=>cdp.once('Tracing.tracingComplete',resolve))
  await cdp.send('Tracing.end')
  const {stream:handle}=await done
  const file=fs.openSync(path.join(out,'trace.json'),'wx',0o600)
  try {
    for(;;){const part=await cdp.send('IO.read',{handle})
      fs.writeFileSync(file,part.base64Encoded?Buffer.from(part.data,'base64'):part.data)
      if(part.eof) break
    }
  } finally { fs.closeSync(file); await cdp.send('IO.close',{handle}) }
  const rows=await page.evaluate(()=>window.boardReadings.rows)
  fs.writeFileSync(path.join(out,'readings.json'),JSON.stringify({utc:new Date().toISOString(),
    browser:browser.version(),origin,phases,rows,requests:[...settledAtEnd,...waitingAtEnd],traffic},null,2),{flag:'wx',mode:0o600})
} finally { await browser.close() }
```

</details>

Wait for the terminal phase names. Use the new window’s current tab, including for sign-in. Leave the pointer outside the cards during both 60 s idle windows. During the 45 s gesture window enter a card from its margin, pause, hover a visible spend mark until its bubble appears, leave until it closes, click the seat composer and type a few distinct characters into an unsent draft. Repeat three times. Keep the browser foregrounded. At the dictation cue, use the installed dictation control on the same composer, speak continuously for about 20 s and stop. Observe interim text, final text and whether the caret or audio stopped responding. Use disposable draft text and leave sending alone. The observer records input times and length changes without collecting the words. Watch the terminal while the browser stays foregrounded. A trial with a hidden tab, missing input, wrong panel, empty feed or no live updates cannot demonstrate stream-load acceptance.

The headless replay verifies the collector and its gestures. Microphone permission, the usual dictation provider and the real-board interaction session are operator measurements. For the base, the collector requires at least 400 mounted cards. For a windowed candidate first verify the same full logical population by clearing filters and comparing each column total, the “not on a task” group, the project selection and the hidden/parked sections with the base. Record those independently. Set `MIN_MOUNTED=1` in the environment **only for that candidate**. Compare viewport, panel state, feed size and mounted count in each phase. Collect three paired runs on each serving build, alternating order when switching builds is available. Match observed update rates and payload classes. If the live project changes materially between builds, keep each real reading, repeat an overlapping workload and compare the builds on an identical private replay as a control.

### Reading the capture

1. Load `trace.json` in Chrome DevTools Performance using **Load profile**. Select the top-level page’s renderer Main track. Drag between the identically named start/end marks in Timings. Sum the union of top-level tasks for busy time. In Bottom-up group by activity, record scripting, style recalculation, layout, paint and GC. Inspect the enclosing task and call tree at each long task and each slow input. The trace starts after the eight-second warm-up. Network collection spans the reload and warm-up. Measure a cold navigation with a separate DevTools reload recording. Page times are milliseconds since navigation. Convert a network timestamp in CDP monotonic seconds using `(timestamp - origin) * 1000`. For presentation cadence, use the median and p95 of successive renderer presentation timestamps within each marked window, with the same event filter as the fixture.
2. For each of the two idle minutes report the count of tasks strictly over 50 ms, durations, longest task and their timestamps. Also slide a three-second window across the entries, recording the largest count so the original short observation remains comparable. Report LoAF count, blocking duration, script invoker, source function and forced style/layout time. For a slow hover also read the app’s placement measure in Timings, from the start of placement through its last scheduled pass. Compare with the first visible frame. Use task stacks and the style/layout tracks for frames without attributed scripts. Long animations and long tasks can overlap or span one another.
3. Match the hot frames to the read type and time in the JSON. The reducer below assigns requests by start time and counts bytes returned for those requests. For each slow read, subtract request time from headers time, then inspect the renderer samples after response arrival. Use the DevTools Network panel with Preserve log in a separate capture for detailed transfer timing. Count initial, warm, reconnect and fallback full catalog bodies, deltas, 304s, aborted reads and decoded/wire bytes separately. Health reads and HEAD requests have different contracts. Count runtime/log/multiplexed traffic, excluding heartbeat and connection-control events. For multiplexed traffic, the collector reads the inner event name and runtime envelope kind locally. It saves only the class and timestamp. Count both transcript deltas and catalog revisions. Inspect unknown message classes locally before including them in the live workload. Include cold/reconnect bursts as separate windows. Bounds for a missing class are “unobserved”. To inspect a naturally occurring reconnect, keep a separate DevTools recording open across the reconnect and recoveries. For a repeated idle cluster without catalog or text events, inspect Paint and animation stacks, including pipeline card effects, before scheduling any model work. Record parse/apply time separately from the network wait.
4. In a second pass in React DevTools, use **Profiler → Record**, repeat stream-only, single-catalog-change and one clock crossing, then stop. Count Viewer, dashboard, board, columns, card and seat/editor renders and inspect changed props at the slow commit. Check whether a time prop reached every card. Use the profiling build in an isolated replay of the same revision if production strips component timing. Report “production React attribution unavailable” alongside the Chrome stacks. Keep instrumentation out of the latency comparison. Fold and reopen the seat in a separate recording with the same stream and logical board. Mark feed-scroller callbacks, viewport reads, card scans and style/layout forced from JS. Check application idle and streaming across at least two board-clock periods. If the live board produces no single isolated edit in a window, mark that control unavailable and replay the fixed one-title edit in the isolated driver.
5. Group Event Timing entries by nonzero interaction identifier and take the longest duration in each group. Record the click and key response from event timestamp through next presentation, and split queue delay, handler and remaining presentation time. Event Timing rounds to 8 ms and the recorder requests a 16 ms threshold. Use the Interactions track for faster or missing entries. Record local page INP from Performance’s live metrics for the interaction session, along with the per-gesture maximum. For short runs with fewer than 50 qualifying interactions the longest interaction determines INP. Hover has its own measurement. For an ordinary card the visible response is the hover border. For a spend mark record event-to-dispatch and the first frame with a visible bubble. Two animation callbacks sample the bubble’s geometry and visibility around a render opportunity. Actual presentation may be delayed by the compositor. For acceptance, identify the first presented frame carrying the change on the Performance track and compare its timestamp with pointer entry. Where the frame’s contents are ambiguous, repeat the gesture with the Performance panel’s Screenshots option and inspect the filmstrip. A mounted tooltip can still be hidden. Treat a null visual sample or an occluded bubble as missing/failed, and verify the same hit target before retrying. Keep the filmstrip private.
6. During dictation compare first interim, subsequent interim arrivals, stop-to-final and gaps in visible draft changes with continuous speech. Report the longest observed gap, whether final text and word order survived, and the operator’s stall judgment. Some backends deliver final text only. Also compare their audio/control state and final delivery with the same backend on the base. Plot long tasks against the stall interval. If the UI stayed responsive, inspect the existing dictation transport diagnostics separately. A synthetic keypress cannot verify speech capture.

This terminal reduction prints a first pass over the marked intervals. It preserves the raw grouped gesture durations for inspection. The counts for the three-second incident comparison use task start times. Use the Chrome trace to identify tasks crossing a window boundary.

```bash
python3 - "$CAPTURE/readings.json" <<'PY'
import json, sys
from bisect import bisect_left
from collections import Counter, defaultdict
with open(sys.argv[1]) as source:
    capture = json.load(source)
rows = capture["rows"]
for phase in capture["phases"]:
    start, end = phase["start"], phase["end"]
    def inside(name):
        return [row for row in rows[name] if start <= row[0] < end]
    tasks = [row for row in inside("long") if row[1] > 50]
    times = sorted(t for t, duration in tasks)
    peak = max((bisect_left(times, t + 3000) - i for i, t in enumerate(times)), default=0)
    groups = defaultdict(list)
    for t, name, interaction, delay, handler, duration in inside("events"):
        groups[interaction].append((name, duration))
    interactions = [("key" if any(name.startswith("key") for name, _ in events) else "other",
                     max(ms for _, ms in events)) for events in groups.values()]
    def page_ms(t):
        return (t - capture["origin"]) * 1000
    reads = [r for r in capture["requests"] if start <= page_ms(r["t"]) < end]
    stream = Counter((source, kind) for t, source, kind in capture["traffic"]
                     if start <= page_ms(t) < end)
    catalog = [r for r in reads if r["view"] not in ("head", "health")]
    complete = [r for r in catalog if r["outcome"] == "loadingFinished"]
    minutes = (end - start) / 60000
    print(phase["name"], "stream counts", dict(stream), "files reads by view/type/outcome",
          dict(Counter((r["view"],r["kind"],r["outcome"]) for r in reads)),
          "catalog requests/min", round(len(catalog)/minutes, 1),
          "completed decoded/wire bytes/min", round(sum(r["bytes"] for r in complete)/minutes),
          round(sum(r["wire"] for r in complete)/minutes),
          "ms to headers", [round(1000*(r["headersAt"]-r["t"])) for r in catalog if "headersAt" in r])
    print(phase["name"], phase["before"], "long ms", [ms for _, ms in tasks],
          "peak per 3s", peak, "long frames", len(inside("frames")),
          "interaction ms", interactions,
          "hover dispatch/visible/next", [r[1:] for r in inside("hover")],
          "card hover", [r[1:] for r in inside("cardHover")],
          "draft changes ms", [round(t-start) for t in rows["draftChanges"] if start <= t < end])
PY
```

## Deferred — not currently justified

- A new streaming protocol, unconditional full snapshots or a second normalized client store. The deployed path already supports conditional reads, deltas and reconnect recovery. Revisit a specific producer or consumer only if the real trace shows repeated full bodies for a stable authorized scope with a valid base.
- A general-purpose worker for the board model. Structured-clone/transfer and revision reconciliation add cost. A worker cannot measure a DOM rectangle or commit a React tree. Consider a worker only for a repeatable pure computation that remains a long task after the slices above, with measured transfer cost, a bounded queue and a stale-result test.
- A global frame scheduler, a reduced stream rate or a slower clock. Each changes behavior across unrelated features. Measure the local bounded renderer, deadline checks and geometry scheduling first.
- A separate spend-bubble project. The first-paint requirement belongs to board acceptance. If the thread is free and placement still misses 150 ms, time `TaskSpend`’s scan/rank/search and first presentation on that board. Within this work, show the first usable bubble from anchor/viewport geometry and refine within measured spare time, preserving keyboard access, avoidance rules and cancellation on leave. [Spend placement](../../src/components/kanban/TaskSpend.tsx#L401)
