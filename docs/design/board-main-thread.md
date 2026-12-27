# Keeping the project board’s main thread available

**Operator requirement, 30 November 2026 (paraphrase).** The operator needs to be able to point, click, type and dictate on the large Delegatus project board while its orchestrator conversation is open and updates continue. A spend mark must show its bubble within 150 ms. The work-machine operator terminal recorded the request in its board responsiveness report and follow-up.

No real board was profiled in this lane. The operator saw 26 long tasks in three seconds. The 457-card fixture produced one **observer-reported** long task per 33.5 s without injected updates, about 290 times less frequent. Its 1.18 MB full catalog is about 48 times smaller than one historical production summary. Increasing hidden history to an 11.81 MB catalog at five title edits/s produced 28 observer long tasks in three seconds in each of two ordinary-build repeats. Band grouping and board-model derivation dominated timed factories in the diagnostic replay. The implementation starts with a recording in the operator’s existing tab to check this candidate cause. The decision table maps that recording to the first change. [Decision](#decision-and-implementation-order) · [Work-machine procedure](#work-machine-profile-from-the-operator-terminal)

## Measurements

**Work machine.** The operator counted 322 and subsequently 443 mounted cards on the project board with the orchestrator panel open. A three-second observation with no operator input recorded 26 browser long tasks of 50–340 ms. Moving the pointer onto a spend mark and timing until the bubble became visible gave 3,312 ms. General input lag and earlier dictation stalls are operator observations. The incident record contains aggregate timings. It leaves the split between queueing, placement and presentation unknown, along with the delivery rate and competing CPU load.

**Earlier evidence.** An older production scroll trace caught a catalog change costing about 3.1 s across seven React tasks. The current code has a shared clock, reference-preserving board derivation, conditional catalog deltas and per-session runtime subscriptions. The older derivation test ran 357 cards with a separate conversation window. Its sub-50 ms metric covered model factories within a task, while the operator experiences the entire task and everything queued ahead of an interaction. The production revision in the report has the public commit subject starting “Spend marks open their popover without hanging the tab”. The design base has the subject starting “Latency blocks only on doubling against the base”. A source diff between the two shows identical shipped board, composer, orchestrator and files-client code. Recheck these paths against the actual serving revision before applying the fixture estimates. [Scroll measurements](conversation-scroll-perf.md) · [Derivation measurements](../../evidence/project-dashboard-derivation/README.md) · [Catalog encoding measurements](../../evidence/board-poll/encoding.json)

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

**Reproducing the original controls.** The private retained evidence directory `critique/` holds the compressed raw trace/profile archive, summaries, analysis scripts and four-file fixture patch. In a scratch export of the measured base, apply `fixture-patches.diff` with `patch -p0`. In `src/components/kanban/`, the patch extends `issue1695Evidence.fixture.tsx` with the historical tasks and pre-encoded replies, switches mount limits in `buildEvidenceFixture.ts`, enables React counters through `issue1695BrowserHarness.ts` and adds the case and timing windows to `kanbanBoard.browser.test.tsx`. With the project's isolated browser-test environment, installed dependencies and an absolute `CHROME_BIN`, run:

```bash
LLV_KANBAN_BROWSER_TEST=1 PROFILE_PASSES=A,B,cap0,cap1,diag2,diagcap,diagWho \
  bash scripts/gate-slot.sh bun test src/components/kanban/kanbanBoard.browser.test.tsx \
  --test-name-pattern 'main thread design measurement profile workload'
```

The ordinary A sequence is quiet/stream/delta/full/folded, B reverses it. The limited passes run quiet/stream/delta and the recipient control alternates other/seat twice. The older pilot had incorrect health/HEAD replies and has no weight in slice selection. Carry the heavy case and switches into this same driver as the first implementation test change. Run the same command on base and candidate, check the open seat and ending session heads, and match the A quiet/stream rows within measured repeat spread before attributing a saving. Keep React profiling out of the ordinary latency comparison. The private evidence archive `revision/main-thread-profiles.tar.zst` contains the additional scratch patch, collector replay, summaries and traces. In a separate clean export, apply its `controls.diff` and put `smoke2.mjs` at the export root. The same driver command accepts `PROFILE_PASSES=diagScale1,diagScale10,diagScale48,diagScale1Long` for the scale table, `checkScale10Repeat5A,checkScale10Repeat5B` for ordinary confirmation and `diagBodies,diagBase,diagBase2,diagBodies2` for the two mount pairs. The full-length collector replay uses `smoke2`.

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

### Renderer accounting

The table partitions the **same renderer's outer task time** in milliseconds. For each instant inside a task, charge the first matching category in column order. The callbacks column covers function calls, script evaluation, microtasks, event dispatch, animation callbacks and timers after subtracting the preceding columns. Other includes renderer scheduling and unclassified task time. Values round independently. Sampled React stacks are a second view of these intervals.

| Eight-second stream | GC (major/minor) | Style/layout | Pre-paint | Paint | Layerize | Intersection observers | Script/event callbacks | Other | Busy | React render + commit (sampled) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 60 | 324 | 122 | 80 | 170 | 132 | 873 | 185 | 1,945 | 881 |
| B | 36 | 155 | 59 | 93 | 173 | 64 | 781 | 97 | 1,459 | 713 |
| Limited A | 60 | 229 | 107 | 72 | 165 | 23 | 610 | 158 | 1,425 | 575 |
| Limited B | 54 | 231 | 107 | 71 | 151 | 18 | 645 | 168 | 1,444 | 612 |
| Seat only 1 (profiling) | 65 | 566 | 291 | 142 | 265 | 385 | 1,794 | 337 | 3,843 | — |
| Seat only 2 (profiling) | 78 | 749 | 374 | 227 | 379 | 488 | 2,298 | 341 | 4,934 | — |

Pre-paint through intersection observers consumed 347–504 ms in mixed streams. Taking each quiet pass as its own background rate gives about 33 and 24 additional busy ms per seat batch in A and B respectively (52 batches in the diagnostic replay). Board reconciliation accounts for roughly 7–16% of busy time by stack and mount-control estimates. In seat-only windows the renderer spent 48–62% of elapsed time busy. The scroll listener collected scrollers for 292/464 ms within 59/68 scroll dispatches costing 444/661 ms total. Board/column/comparison stacks took 359/401 ms and the viewport getter 270/351 ms. These sampled stacks can nest browser layout. They cannot be added to the partition above.

| 33.5 s quiet window | Observer tasks >50 ms | Trace tasks ≥50 ms, cause and duration |
| --- | --- | --- |
| A | 144 | clock 145, full GC 87 |
| B | 163 | full GC 104, clock 163, full GC 82 |
| Limited A | 57 | clock 57 (largest GC task 49) |
| Limited B | 67 | full GC 58, clock 67 |
| React | 183 | full GC 103, clock 184 |

At 457 mounts the idle memory reducer occupied the thread for 82–104 ms at a time. Chrome’s observer missed those tasks. Counting the union of all trace slices named `MajorGC`, `MinorGC` or starting with `V8.GC` gives 170/368 ms of GC-related time in A/B quiet, including work outside the long pauses. A quiet recorded 110 animation iterations and B quiet zero. A used 100 ms of style recalculation, 107 ms of pre-paint and 198 ms in intersection observers, versus 24 ms combined in B. Compare A/B separately. A fresh quiet replay identified the live model glyph’s `mg-halo` and `mg-turn` animations and pulsing status dots. In B the driver folded the seat first. The iterations stopped when it expanded the seat for the full window and stayed at zero through B quiet. Expansion focuses the composer, whose root focus rule pauses live glyphs and pulsing dots. In a reverse-order control the folded window ended with four running halos, four turns and two pulses. The reopened full window and final quiet window ended with zero running animations. The historical iteration events omit the target. Match the focus flag and animation state in both builds before comparing idle cost. [Seat focus transfer](../../src/components/kanban/KanbanSeat.tsx#L163) · [Composer focus](../../src/lib/composerFocus.ts#L33) · [Animation pause](../../src/app/globals.css#L390)

In edit windows the card-rectangle stack fell from 85/55 to 54/41 ms. Its direct saving is at most 31 ms in either pair. Fourteen visits per row for seven committed updates fit an initial explicit schedule plus the first callback of a new resize observer on each model change. That explanation needs a callback counter. The stream-only diagnostic contained zero such visits.

### What the controls establish

- **Clock.** During the clean quiet diagnostic window there were no catalog bytes, transcript events or presence scans. One 183 ms task began at 30,820.9 ms after navigation. A 30 s interval callback ran at 30,821.1 ms. React committed 457 cards, and the eight sampled card prop comparisons all changed `nowMs`. The enclosing LoAF was 196 ms. Only 16 ms of memo factories ran across the whole window. Five callbacks with the same 30 s cadence fired in this window, so counting intervals alone would misattribute the work. The 144 and 163 ms ordinary tasks corroborate the spike without React instrumentation.
- **Runtime text.** In eight seconds, 320 delivered events produced 52 board renders, zero dashboard commits, zero committed card bodies and zero timed memo-factory work in the stream-only replay. The seat composer committed 52 times. Each column still builds the children that React compares. Across the ordinary stream runs, the column stack accounted for 78–102 ms and memo comparisons for 90–93 ms. Opening the board to a seat transcript exposes work that a count of committed cards misses.
- **One catalog edit.** The delta replay did commit seven changed card components and seven dashboard updates. It ran 73 board renders and spent 442 ms cumulatively inside memo factories. The largest one took 37.7 ms. The projection, band grouping and kanban model accounted for 168, 136 and 94 ms respectively, rounded from the timed factories. The largest LoAF script was an 84 ms React scheduler callback. Eight transport replies can include a last response whose UI commit falls beyond the end mark. For actual correctness tests wait for the final row value as well as for the runtime head.
- **Full bodies.** In each clean ordinary edit window eight responses transferred 9,453,176 decoded bytes in forced-full mode or 2,728 bytes as deltas. Individual replies were 1,181,643/1,181,651 or 337/345 bytes, using the same two task titles. Busy time changed direction between the two pairs. This establishes the bandwidth advantage. Timing varied enough to preclude a main-thread speedup estimate for a transport rewrite. The full React window also crossed the 30 s clock and the sampled changed prop was `nowMs`. Its 464 card commits combine clock and edit work. Dividing counts and decoded bytes by elapsed minutes gives zero catalog reads or bytes in both quiet and stream-only pairs. At one edit/s, both modes approached 60 reads/min. Delta traffic was about 20.5 kB/min and full traffic about 70.7 MB/min (decimal units). The fixture’s normal live stream-only windows had zero catalog bodies.
- **Mounted rows and scans.** The mount control kept the same four intersecting rows, with 38 mounted and 3,649 document elements. On catalog edits the diagnostic counter fell from 6,398 card rectangle reads to 532, exactly 14 visits per mounted row in either case. The 56 selector calls stayed constant. The presence effect depends on the model and scans the body of each visible column. It performed zero card reads in the stream-only window. A separate document scroll listener in the column animation collected scrollers during feed scrolling. Its ordinary delta cost was 55/68 ms and fell to 2/2 ms in the mount controls. A geometry read can force pending style/layout. It does not imply every visit causes a layout.
- **Panel and feed.** In the first ordinary pair, folding the panel reduced style/layout during the edit window from 350 to 181 ms. In the reversed pair it changed from 244 to 268 ms. Folded sessions still had a feed node, and the folded diagnostic replay still had 52 editor commits. The seat’s width/growth callbacks counted zero in each eight-second diagnostic window. V8 instead sampled the composer’s viewport getter on both its render and React’s snapshot recheck. In the open stream-only runs it accounted for 205/119 ms. In the first run a 103 ms timeout included 76 ms of forced style/layout. This implicates viewport and scroll work during streaming. It gives no basis for a general seat-panel rewrite.
- **Severity on the work machine.** The fixture reproduced long clock and streaming tasks. Its quiet windows contained one observer-reported long task per 33.5 s, plus trace-only collection pauses. They do not reproduce the work machine’s 26 tasks in three seconds. Live feed length, update mix, full-body fallbacks, layout invalidation, browser state and competing CPU work remain discriminators. Use the work-machine recording to assign that *additional* time before extrapolating a speedup or attributing the earlier dictation stalls.

**Selecting the producer.** A second profiling replay alternated between targeting the five other sessions and targeting the seat. Both conditions used four events per 100 ms batch with identical event size. In chronological order the other/seat/other/seat windows produced 0/80/1/79 board renders. The single render in the third window coincided with a clock crossing and 457 card commits. Seat-only windows produced 79 editor commits each and zero card commits. The five other sessions can continue to stream without rendering the board. Narrowing the seat subscription is the first stream change to test.

**Input replay.** We also exercised the terminal collector below through the existing board driver, using its browser/server, short phase timers and real browser mouse/keyboard events. The browser’s content area was 1440 × 813 at scale 1, with 457 mounted cards, four intersecting cards and the seat open. Six sessions shared four text deltas per 100 ms during the gestures. Each pass entered and left the same spend mark three times, then clicked the seat field and typed six characters at 160 ms intervals. The table gives milliseconds. For hover, the start is the browser event timestamp. The first number in each pair is the first animation callback observing a visible bubble, and the second is the following animation callback. For click and keys, group Event Timing by interaction and take the longest event duration.

| UTC finish | Gesture window s | Hover dispatch ms | Bubble first observed / following callback ms | Composer click ms | Key groups seen, duration ms | Presentation interval p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| 30 Nov 13:52:45 | 4.06 | 5, 50, 18 | 510/551, 578/598, 248/263 | 408 | 32, 16, 16, 16, 16, 32 | 35.1 / 135.3 |
| 30 Nov 13:54:14 | 3.83 | 13, 18, 7 | 410/437, 267/283, 211/226 | 328 | 24, 72, 88, 16, 32, 24 | 28.9 / 109.9 |
| 1 Dec 00:29:22 | 2.77 | 9, 9, 6 | 277/289, 125/135, 220/229 | 200 | 32, 16, 16 (three groups observed) | 21.2 / 102.7 |

All three passes received one trusted click and six input events. In the last run the observer requested the minimum 16 ms Event Timing threshold and returned durations for three of the six keys. The remaining three keys produced input without a duration at or above the 16 ms reporting threshold. The ordinary card hover proxy (second animation callback with the card hovered) gave 54, 51, 38 ms in the second pass and 76, 30, 34 ms in the third. The first collector omitted this probe. Both later passes started gestures with 66 descendants in the feed. These callback times indicate render opportunities. A compositor frame or screenshot establishes when the operator could see the change.

The same long-task observer counted 78, 62, 99, 55, 56, 77 and 279 ms during the first gesture window, then 147, 63, 245, 54 and 53 ms during the second, and 57 and 157 ms during the third. The respective LoAF counts and maxima were 14/301 ms, 10/291 ms and 5/182 ms. The abbreviated idle and dictation phases in this collector check only exercised phase boundaries. The renderer-generated fake stream produces no CDP network frames. Classification of direct file reads, early aborts, pending reads and multiplexed heartbeats, catalog revisions and deltas was checked separately with synthetic CDP events. All three measured clicks triggered the first pointer-down after navigation. In the second replay, 579 of 641 CPU samples in the 140.5 ms pointer-down handler were inside chime audio-context construction. The observed handler range was 84–165 ms. Record cold audio unlock separately and prime once before measuring ordinary clicks. Eight of nine hovers exceeded 150 ms even to the first visibility observation. [First-gesture audio unlock](../../src/lib/chime.ts#L88)

### Scaling the unmatched workload

On 1 December, 01:08–01:11 UTC, the same isolated driver varied three axes while holding 457 mounted cards, four visible cards, 864 files, 284 flows and six live sessions. These were no-gesture **edit + stream** windows. The fixture alternated the same title, with 40 text events/s offered across six sessions. To change catalog size independently of visible rows, the two larger replies included 6,471 or 33,793 additional same-project hidden tasks with distinct keys and padded synthetic descriptions. Full sizes were 1,181,643, 11,813,496 and 56,703,542 bytes. Each window was warm and used deltas. The long-feed control added 150 alternating fictional messages, changing 66 feed descendants to 1,875. Real task/file/flow mix, feed length, warmed heap and update rates in the incident remain unknown.

Each table cell lists the results at **1 / 5 / 10 offered revisions per second**, in that order. The profiling build measured factory time. The 8 s timers ran up to 8.22 s under contention. “Peak” counts observer entries strictly over 50 ms by start time in a rolling three seconds. All final session heads matched.

| Full size / feed elements | Delivered edits | Text events | Busy ms | Model factory union ms | Peak per 3 s | Presentation interval median / p95 ms at each rate |
| --- | --- | --- | --- | --- | --- | --- |
| 1.18 MB / 66 | 8 / 40 / 79 | 320 / 320 / 316 | 2,675 / 4,180 / 5,738 | 356 / 972 / 1,406 | 2 / 3 / 1 | 33/200 · 22/134 · 18/100 |
| 11.81 MB / 66 | 8 / 40 / 76 | 320 / 312 / 308 | 3,238 / 7,379 / 7,660 | 1,134 / 4,325 / 4,608 | 9 / 27 / 28 | 34/216 · 46/183 · 59/182 |
| 56.70 MB / 66 | 8 / 24 / 29 | 172 / 120 / 116 | 6,099 / 7,353 / 7,352 | 4,168 / 5,777 / 5,705 | 8 / 8 / 9 | 55/749 · 50/750 · 47/718 |
| 1.18 MB / 1,875 | 8 / 40 / 80 | 320 / 320 / 320 | 3,314 / 4,722 / 7,030 | 263 / 924 / 1,545 | 2 / 0 / 2 | 30/200 · 18/135 · 23/84 |

At 11.81 MB and five edits/s, 27 observer tasks in three seconds approach the reported 26. Of 4,325 ms in measured factories, 2,001 ms were in band grouping, 1,336 ms in the board model and 771 ms in projection. At 56.70 MB and one edit/s those three took 1,951, 1,405 and 586 ms. At higher rates the larger catalog delayed its own fixture sender and produced fewer, longer tasks (up to 522 ms). Counting long tasks alone would rank the two catalogs backwards for responsiveness. The 48× case measures the cost of this specific hidden-task history. File and flow counts were fixed. Multiplying the 1.18 MB timings by a payload-size ratio would give a misleading prediction. On the real board a correlation with catalog revisions moves derivation to the front even if network traffic consists entirely of small deltas.

Two independent ordinary-build confirmations at 11.81 MB and five edits/s each delivered 40 deltas in 8.01 s. They recorded 66 observer tasks over 50 ms apiece, peak 28 per three seconds in both, maxima 131/155 ms, and 7,296/7,510 ms busy. Presentation intervals were 43.0/195.0 and 46.5/181.4 ms (median/p95). This reproduces the incident’s task *frequency* under a specified synthetic history and write rate. The work-machine maximum was 340 ms and its actual revision rate remains unknown.

**Full-response parsing at 56.70 MB.** In two ordinary-build pairs (delta/full, then full/delta), offer one title edit/s and time the synchronous JSON parser on the full body or delta envelope. Each full window returned seven bodies (396.9 MB decoded) and six parses completed inside the marks. Full parse time was 59–154 ms (median 76) and 70–173 ms (median 79). Each delta window returned eight envelopes (2,744 bytes total), with seven observed parses of 0–0.1 ms. This excludes body decoding, delta application and subsequent model work. Full windows delivered 76 text events each versus 132/144 in the delta windows. Full median/p95 presentation intervals were 165/749 and 248/702 ms versus 35/742 and 41/901 ms for deltas. A full parse alone can block input at this synthetic size. Its frequency, row mix and cost on the work board require the network and renderer correlation in step 0. The existing delta path still pays for downstream derivation.

**Retain the row hosts.** Two diagnostic pairs reversed run order. With the board stationary, measure each row's height on a complete mount. On reload, keep a host of that height for each card outside its column viewport plus one column height of overscan above/below. Keep full contents for the remaining rows. This left 457 host elements, four visible cards, 445 empty shells, 12 full bodies and 2,454 total elements. Full mounts contained 19,273 elements. The earlier 38-mount truncation retained 38 full bodies. All three are controls on the same logical board.

| Window | Full mounts, busy ms (pair 1 / 2) | Retained hosts, busy ms | Full median/p95 interval ms | Retained-host median/p95 interval ms |
| --- | --- | --- | --- | --- |
| Quiet, 33.5 s | 931 / 884 | 764 / 640 | 16.8/1933 · 16.9/1930 | 17.1/1484 · 16.8/1534 |
| Stream, 8 s | 1,852 / 1,689 | 1,735 / 1,416 | 30.7/210 · 48.4/200 | 49.3/200 · 50.3/200 |
| Stream + 1 edit/s, 8 s | 2,333 / 2,086 | 1,806 / 1,960 | 18.8/200 · 18.5/199 | 32.5/184 · 24.6/200 |

Keeping the hosts saved 126–527 ms per edit window in these pairs. This is the first mount strategy to test if step 0 implicates card content. The stationary control fixes heights and the offscreen set at reload. It has no measurement of live range maintenance, find-in-page of absent text, drag, reflow or focus restoration. Match overscan, visible content, focus and profiling mode before comparing its gain with removal of the hosts.

### Full-length collector rehearsal

In the first full run, priming left the composer focused through the streaming hovers. On 1 December, ending 01:07 UTC, the existing headless kanban driver ran the collector through the full 60/45/30/60 s phases on the design base, with 457 mounts, four visible cards and an open seat. The harness supplied navigation, trusted gestures and the fictional stream. Reload-to-ready took 1,088 ms, before the eight-second warm-up. The trace was 115,297,871 bytes. The first idle minute contained 9,220 renderer tasks, two ≥50 ms. The last contained 4,606, two ≥50 ms. Presentation intervals (median/p95 ms) were 68.9/106.0, 20.8/500.6, 499.9/502.5 and 499.9/501.3. The first idle minute streamed to the seat at ten batches/s. The second was quiet after the stopped-stream hover control. The 30 s phase exercised the draft meter without a microphone. The fresh headless run verifies collection. The existing operator tab and real speech remain the implementation acceptance surfaces.

The following measurements use the same mark and pointer in one foreground page. Nine consecutive openings ran with seat traffic, then three after stopping that traffic. Values are rounded milliseconds in trial order. “Residual” is first visibility minus dispatch and measured placement work. It includes React, time between passes and presentation wait. The final column is the following animation callback. It is the conservative proxy used by the reducer. Use a gesture-only private filmstrip when occlusion or late composition makes that proxy ambiguous.

| Load | Dispatch | Pass count | Placement work | Residual | First visible callback | Following callback |
| --- | --- | --- | --- | --- | --- | --- |
| Seat, trials 1–3 | 28, 13, 15 | 5, 5, 5 | 73, 54, 63 | 101, 63, 67 | 202, 130, 144 | 208, 137, 150 |
| Seat, trials 4–6 | 16, 14, 12 | 5, 5, 5 | 53, 47, 52 | 53, 68, 65 | 122, 129, 129 | 128, 136, 136 |
| Seat, trials 7–9 | 10, 13, 12 | 5, 6, 5 | 49, 79, 56 | 56, 90, 64 | 116, 183, 132 | 122, 204, 141 |
| Stream stopped | 13, 10, 12 | 5, 5, 5 | 71, 54, 72 | 66, 57, 65 | 150, 120, 149 | 160, 127, 157 |

The base missed two of nine streaming openings and two of three stopped openings at the following callback. Stopping the stream left five placement passes per opening. The older mixed-stream second replay spent about 169/99/95 ms in placement and 228/150/109 ms after subtracting placement and dispatch. Each condition samples both placement and queueing. The stopped-stream results do not attribute the incident’s 3,312 ms delay to the bubble. The priming click group in the full run took 160 ms with 75 ms in pointer-down. A subsequent composer click took 40 ms with 4 ms in pointer-down (stream stopped). The CPU profile had 46 samples inside that dispatch and zero on an audio-unlock or context-construction stack. The focus-restored repeat below measures sustained seat traffic.

**Final collector, 01:22 UTC.** Restoring the pre-prime focus exposed the normal-motion idle board. Both 60 s idle phases streamed at ten offered seat batches/s. Reload-to-ready was 1,142 ms and the trace was 197,092,897 bytes. The unfocused idle minute contained 11,674 renderer tasks (five ≥50 ms). The final, composer-focused minute contained 10,178 (13 ≥50 ms). Presentation interval median/p95 was 18.0/112.0, 23.5/108.0, 79.1/108.0 and 78.9/108.4 ms across the four phases. The feed and the page aged between the idle windows, so the count difference cannot isolate focus. Priming took 168 ms. Three subsequent live-stream composer clicks measured 184 ms, below the 16 ms reporting threshold, and 24 ms. The 184 ms group included a pointer-down handler of 7.6 ms and a click queued for 122 ms. The following stopped-stream click took 40 ms.

| Final replay, milliseconds in trial order | Dispatch | Placement work | Residual to visibility | First visible / following callback |
| --- | --- | --- | --- | --- |
| Seat, trials 1–3 | 14, 22, 4 | 95, 76, 73 | 122, 96, 94 | 231/266, 194/205, 172/185 |
| Seat, trials 4–6 | 23, 17, 4 | 101, 67, 70 | 141, 73, 89 | 265/358, 157/179, 163/184 |
| Seat, trials 7–9 | 12, 25, 17 | 77, 76, 70 | 95, 82, 76 | 184/212, 184/205, 163/184 |
| Stream stopped, after typing | 13, 14, 12 | 66, 68, 68 | 90, 71, 67 | 170/179, 153/163, 147/155 |

The base missed the 150 ms proxy on all nine streaming hovers in this repeat. A change to first placement has to be tested alongside a reduction in queued page work. Neither full rehearsal exercised real speech.

### Step 0 on main, 27 December

Measured on main at `377a6e53fe`, after #2447, #3714, #4545 and #4692, with the kanban driver's case “the large board's main thread under live updates”. The board drew 457 cards (about 19,300 elements) at 1440×900 with the orchestrator panel open, from a 1.19 MB catalog. One card's title changed every second as a catalog delta, and the orchestrator streamed 40 text events a second. Each reading takes two idle windows of 60 s, 32 hovers, 32 clicks, 40 keys and 32 bubble openings. Idle tasks are the renderer's outer tasks of 50 ms or more in a browser trace, collections included. Every opening counts, and one that is late or shows nothing is a miss. Both builds ran in one browser on one shared test server, in swapped order, with a one-minute load of 3–24 on its 16 cores. “×2” is the browser's own processor throttle, which stands in for a busy work machine. Each cell gives the five complete pairs in order.

| | Main ×1 | Candidate ×1 | Main ×2 | Candidate ×2 |
| --- | --- | --- | --- | --- |
| Hover p95, ms | 79, 37, 45, 28, 43 | 24, 26, 26, 28, 23 | 198, 81, 125, 93, 88 | 37, 34, 54, 48, 41 |
| Click p95, ms | 88, 34, 65, 34, 47 | 44, 33, 44, 31, 31 | 194, 96, 201, 91, 117 | 78, 81, 100.4, 71, 59 |
| Key p95, ms | 48, 25, 35, 26, 29 | 20, 20, 22, 20, 19 | 117, 53, 88, 50, 70 | 24, 23, 34, 23, 22 |
| Cost bubble p95, ms | 108, 83, 88, 75, 76 | 55, 53, 66, 58, 56 | 280, 142, 292, 161, 146 | 102, 105, 168, 113, 106 |
| Slowest bubble, ms | 117, 87, 90, 88, 87 | 60, 65, 67, 70, 58 | 291, 157, 329, 177, 160 | 109, 123, 223, 122, 115 |
| Bubbles over 150 ms, of 32 | 0, 0, 0, 0, 0 | 0, 0, 0, 0, 0 | 25, 1, 29, 5, 1 | 0, 0, 2, 0, 0 |
| Long tasks in each idle minute | 10+5, 0+0, 6+2, 0+0, 1+1 | 2+1, 0+0, 0+0, 1+0, 0+0 | 248+234, 5+2, 138+115, 2+2, 42+43 | 3+2, 2+2, 5+3, 2+2, 2+2 |
| Longest idle task, ms | 118, 0, 74, 0, 79 | 54, 0, 0, 50, 0 | 229, 75, 125, 75, 120 | 104, 86, 111, 111, 87 |
| Most in any three seconds | 3, 0, 2, 0, 1 | 1, 0, 0, 1, 0 | 22, 2, 16, 1, 9 | 1, 1, 3, 1, 1 |

At ×1 the candidate meets the hover, click, key and bubble limits in every pair, with no opening later than 70 ms. Nine of its ten idle minutes hold at most one long task. The tenth holds two, of 51 and 54 ms and 30 s apart, which is over the limit of one a minute. At ×2 it answers faster than main in every pair and is still outside the acceptance: two openings of 160 were late (main: 61), one click reading was 0.4 ms over, and every idle minute held two to five long tasks.

**What is left at rest** is the board's 30 s clock. Its tick falls at the same two seconds of nearly every ×2 minute on both builds, costs 50–54 ms at ×1 when it shows at all, and 65–111 ms at ×2. That is the “Clock, model and rows” slice below, still to be built. The candidate's other tasks at ×2, up to 65 ms, fell in the first and third pairs.

An earlier set of 32 s windows, read through the browser's long-task observer and a bubble p95, had reported one late bubble reading at ×2 and no idle miss. The table above replaces it. Shorter diagnostic runs at ×4 showed 26 and 27 long tasks of up to 174 ms in three seconds on main, the count the operator reported. At ×4, and at ×2 with a load of 34–51, neither build meets the limits.

**Largest cause.** In a 15 s profile at ×4, layout took 5.8 s of the 11.1 s that main spent in long tasks (52%). The page is a column of the seat and `.board-frame`, and every layout that began in the seat's feed also asked the frame for its content's height, which reached every card. The frame has a height of its own, so it now declares `contain: size`. Containing the seat, its feed or the board inside the frame changed nothing. Layout, paint or style containment on the frame changed nothing either. The timeline sizes the frame by its rows and opts out.

| ×4, 15 s at rest | Main | `contain: size` | and the seat subscription |
| --- | --- | --- | --- |
| Main thread busy | 99% | 96% | 77% |
| Long tasks, total | 98, 11.1 s | 39, 2.8 s | 17, 1.4 s |
| Layout | 5.8 s | 1.5 s | 1.3 s |

**Second cause.** The board subscribed to the orchestrator's whole session record and rendered for every piece of text. `useSeatSurface` now subscribes to the one word the board and the panel head read from it.

**Where it stopped.** Caching the viewport size, checking the scroll target before gathering the columns' scrollers, and ignoring unrelated scrolls in the bubble's placement were built and measured on top. None moved busy time or the bubble beyond the spread between runs, so they were left out. What remains is the clock tick above and one board render per catalog edit, about 80 ms at ×4. Dictation and the real board on the work machine were not measured.

## Decision and implementation order

**Step 0 is the base recording in the incident tab.** Keep the existing authorized catalog, ordered board model and per-session runtime store. The reported stall is still unattributed. On the work machine, record two idle minutes across clock crossings, then gestures and dictation while data flows. Start before reloading the long-lived tab. Take the fresh-profile control below on the same release. Record file, flow and task counts, decoded summary size, mounted/visible cards, feed length, session age, text batches/s by recipient, catalog revisions/s, full/conditional/delta reads and competing load. Classify the long tasks in the worst three seconds and the work between input and presentation. Historical catalog size alone cannot predict derivation time.

| Base trace on the real board | First change to test | Discriminator on the same input |
| --- | --- | --- |
| Revision or full-response arrival precedes a cluster in projection, grouping and model factories | Incremental derivation | Time decode, apply and model separately. Replay one edit versus an unchanged revision and a cross-column move at fixed mounts. |
| Repeated full bodies precede stalls, or headers arrive seconds late while Main sleeps | Diagnose the existing recovery or server read path | Split request-to-headers, bytes, parse and render. Check exact scope/base and reset reason. A slow server read alone predicts no renderer saving. |
| Text for the seat precedes board reconciliation or feed scrolling | Isolate the seat stream path | Route equal traffic to the other five sessions. Compare scroll callbacks, commits and painted feed frames. |
| Spikes occur only at wall-clock crossings | Isolate clock-dependent model and rows | Compare a crossing with identical data and no semantic age transition, then one with a real transition. |
| GC, intersection bookkeeping or element construction dominates and falls when rows are removed | Reduce mounted content | Compare all cards, retained hosts with offscreen bodies skipped, and a limited range on identical data. Choose the least intrusive variant that meets the input goals. |
| Long frames coincide with animation, pre-paint or layer updates without catalog/text changes | Isolate the animating subtree or feed repaint | Identify the animated element in the trace, pause that animation in a private replay and compare the same scene. Preserve meaningful activity and reduced-motion behavior. |
| The first bubble frame waits for placement passes, including during feed scroll | Implement spend first paint | Compare placement work and residual wait with the stream on and off. Measure ordinary card hover separately. |
| The old tab alone stalls, or the clusters have no matching owner | Keep the base investigation open | Match update rate, retained history, extensions, heap and tab age. Repeat the offending interval before selecting a refactor. |

Within the cause identified by step 0, take the smallest reversible change that removes the measured work. If several causes coexist, prioritize their contribution to the failing interaction or idle cluster, checking the residual after each slice. A high total spread across many short tasks can matter for queueing. A single 30-second clock tick matters for an isolated long task. Neither number alone sets an implementation order.

### Slice owners, measured opportunities and checks

The times below are opportunities on this fixture. Common ancestors in a sampled stack, and savings on the same tick in two controls, overlap.

| Owner | Measured opportunity | Implementation and stop condition |
| --- | --- | --- |
| Seat stream path | Board/column/comparison stacks about 200–225 ms per eight seconds of mixed streaming, 359–401 ms seat-only. Scroller collection 13–68 ms in stream/delta and 292–464 ms seat-only. Viewport getter 119–205 ms in mixed streaming. | Compare only the board-visible waiting flag at the seat subscription. Preserve migration, host and waiting transitions, the feed and editor. Guard the column animation's capture listener before enumerating scrollers when no transition or restoration needs them. Cache the viewport snapshot across unchanged dimensions, refresh on resize, zoom, keyboard and resume. Count redundant forced layouts before/after. A post-commit store check accounts for 156 of 205 ms in A, so moving the first necessary layout leaves much of that cost. Require zero text-only board renders and zero unrelated scroller collections, with final session heads and all seat batches displayed. If parent-driven column construction remains, memoize the column with stable inputs. [Seat read](../../src/components/kanban/KanbanBoard.tsx#L508) · [Seat hook](../../src/components/orchestrator/useSeatSurface.ts#L19) · [Scroll handler](../../src/components/kanban/columnLayoutAnimation.ts#L629) · [Viewport snapshot](../../src/hooks/useComposer.ts#L30) |
| Clock, model and rows | Removing 419 mounts cut 87/96 ms from the raw clock spike. At 38 mounts 57/67 ms remained, including dashboard and model work. This is one event per 30 s. | Keep one shared clock. Publish stable semantic state for sorting, retention and attention when thresholds cross and update relative-time labels at the leaf. The 15 s model bucket changes on every 30 s tick. Test resume, backwards time and an offscreen threshold against full derivation at the same instant. With 457 mounts require no task ≥50 ms at a quiet crossing and correct ages/order at a real transition. [Dashboard clock](../../src/components/ProjectDashboard.tsx#L630) · [Model bucket](../../src/components/kanban/KanbanBoard.tsx#L570) · [Card time consumers](../../src/components/kanban/KanbanCard.tsx#L491) |
| Spend first paint | In the second mixed-stream replay, 5–7 placement passes cost 95–169 ms per opening, 63–113% of the entire 150 ms allowance. Dispatch took 7–18 ms. | In the opening commit, position a usable, viewport-clamped bubble from its anchor and viewport. Refine text avoidance after first paint, retaining visibility while pending. Restart on a moving anchor/bubble ancestor, viewport movement or resize. Ignore unrelated feed scroll and cancel stale work on leave, anchor removal or replacement. Verify a crowded edge card, keyboard focus, zoom, occlusion and the final avoidance rules. Require 9/9 openings within 150 ms at ten seat batches/s and on the real board. [Opening and scroll](../../src/components/TooltipBubble.tsx#L81) · [Placement passes](../../src/components/kanban/TaskSpend.tsx#L319) |
| Catalog model derivation | Sampled memo work 258–371 ms per eight edits at 457 mounts, 265–321 ms at 38. Instrumented factory unions were 442/444 ms (about 55 ms per delivered edit, seven commits inside the marks). At 11.81 MB and five edits/s, the measured factory opportunity rose to 4,325 ms per 8.03 s. | Split projection, band grouping and ordered column derivation at existing stable references. Start with a one-title edit, invalidate affected task/file/flow relations and old/new memberships. Reuse unchanged project and column results. Keep the full path for initial data, scope changes, recovery and comparison at identical time. On a title-only edit, avoid regrouping unrelated history. Measure the last committed title’s delivery-to-display delay at the real write rate and compare with the base. Compare output for moves, deletions, sorting, stale replies and batched edits. Price the reduction per applied revision at actual corpus size and rate, including cache upkeep. Bound retained entries to the active model and drop them on scope switch. [Derivation evidence](../../evidence/project-dashboard-derivation/README.md) |
| Mounted content and presence | Limiting mounts removed 918/626 ms of busy time per edit window (33/24%). Stream React time fell by 306/101 ms. Full-GC pauses fell to 49–58 ms and quiet A intersection work from 198 to 21 ms. | Start with the existing CSS containment and keep the model complete. Retain row hosts with accessible identity, remembered height and overscan if the body-only control suffices. Consider removing hosts only for a measured residual. Test scroll height and anchor, offscreen search/reveal, drag targets, focus, drafts, presence, accessible order and active popovers during edits. For duplicate presence scans, retain one root observer across model changes and invalidate on membership/layout changes. Confirm the second initial observation with a counter, preserve the moving throttle and final settled scan. [Card containment](../../src/components/kanban/kanbanBoard.css#L422) · [Column mounting](../../src/components/kanban/KanbanBoard.tsx#L3597) · [Presence](../../src/components/kanban/KanbanBoard.tsx#L2583) |

At the original fixture rates, removing all of the estimated board stack alone leaves roughly 1.2–1.75 s of renderer work per eight seconds of mixed stream, including the editor, browser rendering and necessary layout. Even the mount-limited controls still consume 1.43–1.44 s. In seat-only replay, subtracting both board reconciliation and scroller collection leaves about 3.2–4.1 s before accounting for overlap. Repeat the end-to-end measurement after each change. Shrinking the feed's painted area or allocation rate needs its own measured residual. Stop when the real board meets all four responsiveness objectives.

### Catalog and recovery contract

The current producer builds full, conditional and delta representations in the files route’s operator projection and board encoder. The client cache certifies per-request scope, protocol, ETag and generation. Its normal fetch, pinned/hydration reads, hidden-tab refresh, SSE revision notification, reconnect and polling fallback converge there. Runtime text and log events have their own cursor and reducers. Preserve access-filtered projections, ordering, scope changes, stale-response rejection and the existing full recovery. A malformed delta or wrong base drops the candidate representation and takes one full recovery read. For example, seven small edits and one reset must converge to the same ordered model as a fresh authorized full read, including deleted rows. Keep the existing retry bound. For a stable authorized scope, an unusable recovery response must leave the last authorized board intact and surface its failure through the existing error path. A permission or principal change must clear the previous principal’s view. Observe conditional headers, decoded bytes, revalidation reason and parse/apply time on the real machine before changing this contract. [Producer](../../src/app/api/files/operatorProjection.ts#L440) · [Apply and recovery](../../src/hooks/useFiles.ts#L962) · [Live and fallback cadence](../../src/hooks/useFiles.ts#L1730) · [Stream multiplexer](../../src/lib/streamMux/protocol.ts#L31)

## Implementation acceptance

Run the work-machine procedure below on the real project board, with at least 400 logical cards, the orchestrator panel and feed open, current data flowing and the operator’s microphone available. Record counts/rates, mounted rows, foreground state and ranges for each run. Match the same workload on the merge base and candidate. Archive private traces with the build and capture time. Repeat after any change to renderer, transport, dependencies or profiling setup.

| What the operator experiences | Result to record |
| --- | --- |
| At rest with updates continuing | In each 60 s idle window aim for zero outer renderer tasks ≥50 ms. Allow at most one, under 100 ms, with at most one in any rolling three seconds. Count GC. Repeat any outlier and reject a recurring clock spike. Report the observer count separately. |
| Hover, click and typing | At most 100 ms to visible response for each named gesture. Report individual slow interactions and page INP for clicks and keys. Report card hover separately. |
| Spend mark | All nine entries within 150 ms from pointer entry to the first visible bubble on the busy board. Record queue delay and placement work separately. Include a crowded card near the viewport edge. |
| Dictation | With the same 20 s speech clip, require zero missing phrases, one complete final result and zero unexplained gaps in capture/forwarding. For PCM compare captured samples with sample rate × active capture duration (allow two edge blocks) and the largest steady-state forwarding interval with one block duration + 100 ms. Report final latency, path and live operator judgment. Use the path-specific procedure below. |
| Board integrity | Complete ordering, counts, presence, annotations and navigation agree with the full model at the same clock time, including untouched, updated, deleted and offscreen rows. Live text, focus and an unsent draft survive scrolling, reconnect and background/resume. |

Treat these as feature acceptance goals. For a regression decision, use paired base-relative readings on the same hardware/data/load with run-to-run spread. Latency blocks a merge or deploy when it at least doubles relative to the base or the operator feels the increase. Document a small overshoot of an absolute target in the PR with both timings and whether the feature objective was met. For example, 98 → 104 ms without perceptible change warrants a note and a repeat. A repeatable 55 → 115 ms, an audible dictation loss or a visible sustained freeze warrants a fix. Missing traces, an unexercised input method or a quiet stream leave that acceptance item open.

## Work-machine profile from the operator terminal

**Capture the incident tab first.** Before reload, extension changes, microphone setup or opening a new board, foreground the operator’s long-lived tab. Undock DevTools to preserve the viewport. In Performance, use the normal CPU speed, start a recording and run the block below in the Console drawer. Return focus to the page without clicking a card, keep the pointer off the board for 60 s, then stop and save the profile locally. Repeat for the second minute. Record the browser/build, approximate age of the tab, device scale, viewport, foreground state, logical counts, mounted cards and feed size. Record current update rates from the Network EventStream view. A hidden interval invalidates the sample. Repeat the gestures and dictation in this tab with Performance recording. Use the fresh-profile capture below as a paired control. A large difference between the two calls for matching tab age, extensions, heap and delivery rates individually.

```js
(() => {
  const start = performance.mark('incident-idle-start').startTime
  const entries = {longtask: [], 'long-animation-frame': []}
  const readers = Object.keys(entries).map(type => {
    const collect = list => entries[type].push(...list.map(e => [e.startTime, e.duration]))
    const reader = new PerformanceObserver(list => collect(list.getEntries()))
    reader.observe({type})
    return () => { collect(reader.takeRecords()); reader.disconnect() }
  })
  const changes = []
  const visibility = () => changes.push(document.visibilityState)
  visibility()
  document.addEventListener('visibilitychange', visibility)
  setTimeout(() => {
    const end = performance.mark('incident-idle-end').startTime
    readers.forEach(stop => stop())
    document.removeEventListener('visibilitychange', visibility)
    const inside = rows => rows.filter(([t]) => t >= start && t < end)
    const tasks = inside(entries.longtask).filter(([,ms]) => ms >= 50)
    console.log({elapsedMs:end-start, visibility:changes, observerTasks:tasks,
      peak3s:Math.max(0,...tasks.map(([t])=>tasks.filter(([v])=>v>=t && v<t+3000).length)),
      longFrames:inside(entries['long-animation-frame']),
      composerFocused:document.documentElement.hasAttribute('data-composer-focused'),
      cards:document.querySelectorAll('[data-kanban-board] .card[data-id]').length,
      feedElements:document.querySelector('[data-kanban-seat][data-collapsed="0"] [data-feed-state]')?.getElementsByTagName('*').length})
  }, 60000)
})()
```

Read the renderer tasks between the two incident marks, including collector-invisible GC. Preserve this observation if reloading clears the symptom.

For the fresh-profile control use the checkout of each serving build, installed dependencies including `playwright-core`, desktop Google Chrome or Chromium, Node with ESM support, and a terminal on the work machine’s graphical desktop. Open the **real project** in the new browser window. Use the same identity, board filters, column/seat placement, feed, zoom, normal window size, language, theme, display refresh rate and dictation provider as during the incident. In this fresh browser, sign in through the normal UI. Set up microphone access and the dictation provider before expanding the seat on the target board, then restore the incident settings. Keep the board in front with the terminal alongside it. Record the serving release from the Viewer, browser version, CPU load, whether extensions were present and display settings in the private comparison notes.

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

The collector attaches to the chosen board across a reload, waits up to five minutes for the mounted-board and feed predicates, records navigation-to-ready, then allows eight seconds to warm up and samples the board at both ends of every phase. The trace can include page content. Keep the trace and signed-in browser local and publish aggregate measurements.

<details>
<summary>Collector source used by the terminal command</summary>

```javascript
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'

const out = process.env.CAPTURE
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN, headless: false,
  ignoreDefaultArgs: ['--mute-audio'],
  args: process.env.SPEECH_WAV ? ['--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture='+path.resolve(process.env.SPEECH_WAV)] : []
})
try {
  const ctx = await browser.newContext({ viewport: null })
  const page = await ctx.newPage()
  console.log('Use this browser window to open the work board, sign in and expand the seat.')
  const minMounted=Number(process.env.MIN_MOUNTED || 400)
  const card = '[data-kanban-board] .card[data-id]'
  const feed = '[data-kanban-seat][data-collapsed="0"] [data-feed-state]'
  const ready = () => page.waitForFunction(([c,f,m]) => document.querySelectorAll(c).length >= m &&
    document.querySelector(f)?.getBoundingClientRect().height > 0,
    [card,feed,minMounted], { timeout: 300000 })
  await ready()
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
  await ready()
  const readyMs=await page.evaluate(()=>performance.now())
  console.log('Reload to board ready (ms)', Math.round(readyMs))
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
      open:!!document.querySelector(f)?.getBoundingClientRect().height,composerFocused:document.documentElement.hasAttribute('data-composer-focused'),
      viewport:[innerWidth,innerHeight,devicePixelRatio],foreground:document.visibilityState,
      feedElements:document.querySelector('[data-kanban-seat] [data-feed-state]')?.getElementsByTagName('*').length,language:document.documentElement.lang,zone:Intl.DateTimeFormat().resolvedOptions().timeZone}
  },[card,feed])
  const initial=await shape()
  if(initial.cards<minMounted || !initial.open || initial.foreground!=='visible') throw Error('Workload missing')
  await page.evaluate(()=>{
    const rows={long:[],frames:[],events:[],hover:[],input:[],cardHover:[],draftChanges:[],placement:[],hidden:[],gestures:[]}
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
    const placement = new PerformanceObserver(list=>{
      for (const e of list.getEntriesByName('delegatus:spend-popover-placement'))
        rows.placement.push([e.startTime,e.duration])
    })
    placement.observe({type:'measure'})
    obs.push(placement)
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
  const priorFocus=await page.evaluateHandle(()=>document.activeElement)
  console.log('Click the seat composer once to prime audio, then leave the pointer outside cards.')
  await page.waitForFunction(()=>window.boardReadings.rows.gestures.some(row=>row[1]==='click'),
    undefined,{timeout:120000})
  await page.waitForTimeout(1500)
  await page.evaluate(el=>{
    if (el === document.body || !el?.isConnected) document.activeElement?.blur?.()
    else el.focus?.({preventScroll:true})
  },priorFocus)
  await priorFocus.dispose()
  if ((await shape()).composerFocused !== initial.composerFocused) throw Error('Idle focus changed')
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
    browser:browser.version(),readyMs,origin,phases,rows,requests:[...settledAtEnd,...waitingAtEnd],traffic},null,2),{flag:'wx',mode:0o600})
} finally { await browser.close() }
```

</details>

After the reload, make the requested priming click and move the pointer outside the cards. The collector restores the pre-click focus and checks the composer focus flag before starting the first idle minute. Record that flag in both idle windows. Typing can leave the second window with paused animations. Use the new window’s current tab, including for sign-in. Leave the pointer outside the cards during both 60 s idle windows. During the 45 s gesture window enter a card from its margin, pause, hover a visible spend mark until its bubble appears, leave until it closes, click the seat composer and type a few distinct characters into an unsent draft. Collect three entries per run over three matched runs, including a crowded card at the viewport edge. Keep the browser foregrounded. At the dictation cue, use the installed dictation control on the same composer, speak continuously for about 20 s and stop. Observe interim text, final text and whether the caret or audio stopped responding. Use disposable draft text and leave sending alone. The observer records input times and length changes without collecting the words. Watch the terminal while the browser stays foregrounded. A trial with a hidden tab, missing input, wrong panel, empty feed or no live updates cannot demonstrate stream-load acceptance.

The headless replay verifies the collector and its gestures. Microphone permission, the usual dictation provider and the real-board interaction session are operator measurements. For the base, the collector requires at least 400 mounted cards. For a windowed candidate verify the same full logical population by matching filters and comparing each column total, the “not on a task” group, the project selection and the hidden/parked sections with the base. Record those independently. Set `MIN_MOUNTED=1` in the environment **only for that candidate**. Compare viewport, panel state, feed size and mounted count in each phase. Collect three paired runs on each serving build, alternating order when switching builds is available. Match observed update rates and payload classes. If the live project changes materially between builds, keep each real reading, repeat an overlapping workload and compare the builds on an identical private replay as a control.

### Reading the capture

1. Load `trace.json` in Chrome DevTools Performance using **Load profile**. Select the top-level page’s renderer Main track. Drag between the identically named start/end marks in Timings. Sum the union of top-level tasks for busy time. In Bottom-up group by activity, record scripting, style recalculation, layout, paint and GC. Inspect the enclosing task and call tree at each long task and each slow input. The trace starts after the eight-second warm-up. Network collection spans the reload and warm-up. Measure a cold navigation with a separate DevTools reload recording. Page times are milliseconds since navigation. Convert a network timestamp in CDP monotonic seconds using `(timestamp - origin) * 1000`. For presentation cadence, use the median and p95 of successive renderer presentation timestamps within each marked window, with the same event filter as the fixture.
2. For each of the two idle minutes report the count of trace tasks at least 50 ms long, durations, longest task and their timestamps. Also slide a three-second window across the entries, recording the largest count so the original short observation remains comparable. Report LoAF count, blocking duration, script invoker, source function and forced style/layout time. For a slow hover also read the app’s placement measure in Timings, from the start of placement through its last scheduled pass. Compare with the first visible frame. Use task stacks and the style/layout tracks for frames without attributed scripts. Long animations and long tasks can overlap or span one another.
3. Match the hot frames to the read type and time in the JSON. The reducer below assigns requests by start time and counts bytes returned for those requests. For each slow read, subtract request time from headers time, then inspect the renderer samples after response arrival. Use the DevTools Network panel with Preserve log in a separate capture for detailed transfer timing. Count initial, warm, reconnect and fallback full catalog bodies, deltas, 304s, aborted reads and decoded/wire bytes separately. Health reads and HEAD requests have different contracts. Count runtime/log/multiplexed traffic, excluding heartbeat and connection-control events. For multiplexed traffic, the collector reads the inner event name and runtime envelope kind locally. It saves only the class and timestamp. Count both transcript deltas and catalog revisions. Inspect unknown message classes locally before including them in the live workload. Include cold/reconnect bursts as separate windows. Bounds for a missing class are “unobserved”. To inspect a naturally occurring reconnect, keep a separate DevTools recording open across the reconnect and recoveries. For a repeated idle cluster without catalog or text events, inspect Paint and animation stacks, including pipeline card effects, before scheduling any model work. Record parse/apply time separately from the network wait.
4. In a second pass in React DevTools, use **Profiler → Record**, repeat stream-only, single-catalog-change and one clock crossing, then stop. Count Viewer, dashboard, board, columns, card and seat/editor renders and inspect changed props at the slow commit. Check whether a time prop reached every card. Use the profiling build in an isolated replay of the same revision if production strips component timing. Report “production React attribution unavailable” alongside the Chrome stacks. Keep instrumentation out of the latency comparison. Fold and reopen the seat in a separate recording with the same stream and logical board. Mark feed-scroller callbacks, viewport reads, card scans and style/layout forced from JS. Check application idle and streaming across at least two board-clock periods. If the live board produces no single isolated edit in a window, mark that control unavailable and replay the fixed one-title edit in the isolated driver.
5. Group Event Timing entries by nonzero interaction identifier and take the longest duration in each group. Record the click and key response from event timestamp through next presentation, and split queue delay, handler and remaining presentation time. Event Timing rounds to 8 ms and the recorder requests a 16 ms threshold. Use the Interactions track for faster or missing entries. Record local page INP from Performance’s live metrics and the post-prime gesture-window maximum separately. Page INP can retain an earlier interaction, including the priming click. The ≤100 ms steady-state click/key check uses each post-prime group. Keep cold unlock latency visible as a separate user cost. For short runs with fewer than 50 qualifying interactions the longest interaction determines INP. Hover has its own measurement. For an ordinary card the visible response is the hover border. For a spend mark record event-to-dispatch and the first frame with a visible bubble. Two animation callbacks sample the bubble’s geometry and visibility around a render opportunity. Actual presentation may be delayed by the compositor. For the scripted threshold use the following callback after first visible, in-viewport geometry as a conservative frame proxy. Record both times. For the operator’s actual visible response inspect the first presented frame carrying the change on the Performance track. Where the frame’s contents are ambiguous, repeat the gesture with the Performance panel’s Screenshots option and inspect the filmstrip. A mounted tooltip can still be hidden. Treat a null visual sample or an occluded bubble as missing/failed, and verify the same hit target before retrying. Keep the filmstrip private.
6. Record path/provider, sample rate, captured/sent sample counts and completion outcome from the application's numeric dictation diagnostics (Network, `/api/transcribe/diagnostics`, last revision for this capture). For a matched pair set `SPEECH_WAV` to the same private fixed recording with 20 seconds of known speech and leading silence. Use the same device settings, start on the same cue and align to the first word. For each live PCM socket use the Network Messages timestamps of outgoing audio frames, from the first steady-state send after connection through the last before stop. For binary PCM use the block length, for JSON count only audio-chunk messages. Record the maximum consecutive gap and the duration of the captured input separately from token/connect/drain time. At 16 kHz the 2,048-sample worklet block is 128 ms and a 4,096-sample ScriptProcessor block is 256 ms. The proposed gap limits are 228 and 356 ms respectively. For a 20.0 s capture at 16 kHz expect 320,000 samples within two edge blocks. Compare actual capture duration, samples and elapsed time before calling a loss. The worklet posts to a main-thread handler. The fallback and one realtime provider run their audio callbacks on Main. Trace stalls against those callbacks. WebRTC owns packetization on the peer path. Use outbound audio stats and captured samples there. A batch upload has one final delivery. Check captured duration, exact phrase order and stop-to-final latency. Record count and duration of missing samples, recovery and whether the operator heard or felt a stall. Repeat with the usual real microphone and provider in the incident tab. Draft-length polling is a secondary UI signal. [PCM capture](../../src/lib/transcribe/dictationInput.ts#L44) · [Worklet block](../../public/audio/dictation-capture.js) · [Provider capture](../../src/hooks/useDictation.ts#L536) · [Numeric diagnostics](../../src/lib/transcribe/dictationTrace.ts)

This terminal reduction prints a first pass over the marked intervals. It preserves the raw grouped gesture durations for inspection. The counts for the three-second incident comparison use task start times. Use the Chrome trace to identify tasks crossing a window boundary.

```bash
python3 - "$CAPTURE/readings.json" "$CAPTURE/trace.json" <<'PY'
import json, sys
from bisect import bisect_left
from collections import Counter, defaultdict
with open(sys.argv[1]) as source:
    capture = json.load(source)
rows = capture["rows"]
with open(sys.argv[2]) as source:
    trace = json.load(source)["traceEvents"]
first_phase = capture["phases"][0]["start"]
cold = [row for row in rows["events"] if row[0] < first_phase]
print("priming click group ms", max((r[-1] for r in cold if r[1] == "click"), default="<16 or missing"))
for phase in capture["phases"]:
    start, end = phase["start"], phase["end"]
    def inside(name):
        return [row for row in rows[name] if start <= row[0] < end]
    name = phase["name"]
    a, b = (next(e for e in trace if e["name"] == name + suffix)
            for suffix in ("-start", "-end"))
    thread = (a["pid"], a["tid"])
    main = [e for e in trace if (e["pid"], e["tid"]) == thread and
            e.get("dur", 0) > 0 and e["ts"] < b["ts"] and e["ts"] + e["dur"] > a["ts"]]
    outer = sorted((e for e in main if e["name"] == "ThreadControllerImpl::RunTask"),
                   key=lambda e: e["ts"])
    if not outer:
        raise ValueError("Missing renderer task track for " + name)
    tasks = [e for e in outer if e["dur"] >= 50000 and e["ts"] >= a["ts"]]
    times = [e["ts"] / 1000 for e in tasks]
    peak = max((bisect_left(times, t + 3000) - i for i, t in enumerate(times)), default=0)
    gc = [e for e in main if e["name"] in ("MajorGC", "MinorGC")]
    def gc_ms(task):
        spans = sorted((max(e["ts"],task["ts"]),min(e["ts"]+e["dur"],task["ts"]+task["dur"])) for e in gc)
        end_us, total = task["ts"], 0
        for lo, hi in spans:
            if hi > max(end_us, lo):
                total += hi - max(end_us, lo)
                end_us = hi
        return round(total / 1000, 1)
    print(name, "trace task (ms, GC ms)", [(round(t["dur"]/1000,1),gc_ms(t)) for t in tasks],
          "trace peak/3s", peak, "observer ms", [e[1] for e in inside("long")])
    if name in ("idle", "idle-again"):
        max_ms = max((e["dur"]/1000 for e in tasks), default=0)
        print("idle count / longest ms / peak-3s within bounds",
              len(tasks) <= 1 and max_ms < 100 and peak <= 1)
    hovers = inside("hover")
    print("bubble proxy within 150 ms / attempted", sum(h[3] is not None and h[3] <= 150 for h in hovers), len(hovers))
    for entry, delay, visible, following in inside("hover"):
        if visible is None or following is None:
            print("missing bubble frame")
            continue
        passes = [ms for t, ms in rows["placement"] if entry <= t < entry + visible]
        work = sum(passes)
        print("bubble dispatch / pass count / work / residual / first / following (ms)",
              round(delay),len(passes),round(work),round(visible-delay-work),round(visible),round(following))
    groups = defaultdict(list)
    for t, name, interaction, delay, handler, duration in inside("events"):
        groups[interaction].append((name, duration))
    interactions = [("key" if any(name.startswith("key") for name, _ in events) else
                     "click" if any(name == "click" for name, _ in events) else "pointer/other",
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
    print(phase["name"], phase["before"], "long frames", len(inside("frames")),
          "interaction ms", interactions,
          "hover dispatch/visible/next", [r[1:] for r in inside("hover")],
          "card hover", [r[1:] for r in inside("cardHover")],
          "draft changes ms", [round(t-start) for t in rows["draftChanges"] if start <= t < end])
PY
```

## Critique resolution

The critique independently recomputed 15 of the original 43 windows. The revision retains those readings and adds the separated task accounting and workload controls above. [Original critique](board-main-thread.critique.md)

| Finding | Decision and reason |
| --- | --- |
| M1 – reproducibility | Accepted. The retained four-file patch, named passes and driver command recover the historical base. The implementation starts its comparisons by restoring the case to the shared driver. |
| M2 – different quiet states | Accepted. A and B have different animation activity. They are reported separately, with the limits of the historical event data. |
| A1, A2 – stream and seat attribution | Accepted. The exclusive partition covers outer task time, including paint and observers. Seat-only scroll collection rivals board reconciliation. Both now belong to the seat slice. Viewport layout has to be remeasured after caching. |
| A3, A4 – quiet and clock | Accepted. The idle criterion counts trace-only GC. Both the model and rows must fit through a clock crossing. |
| A5 – geometry | Accepted. Rectangle counts overstate direct savings. The mount comparison uses elapsed busy time, React and GC. Duplicate presence scans have a narrow observer-lifetime change. |
| A6, A7 – gestures | Accepted. Priming isolates the first audio unlock. The collector times each placement pass and separates dispatch, work and remaining wait. Stopped-stream openings still incur that work. |
| D1 – premise and order | Accepted. The original quiet fixture misses the cluster. Increasing history and edit rate reproduces its frequency in two ordinary-build runs. Size, revision rate, recipient and feed length are separate variables. Only the incident-tab base selects the first slice. Catalog derivation has its own owner and correctness control. |
| D2, D3 – bubble and mounts | Accepted. Deferred placement cannot guarantee the first visible frame. Spend has a narrow first-paint slice. Existing CSS containment and the retained-host control set the bar for full row windowing. |
| O1, O2 – frame caps and per-card subscriptions | Accepted. The stream had zero presence scans and zero committed cards. Preserve one observer and stable column inputs. |
| O3, O4 – scope | Accepted. Full virtualization needs a measured residual after retaining hosts. Seat subscription and catalog derivation have different triggers, gains and tests. |
| Slice ranking | Accepted. The gain table prices each opportunity in its own units. Cost and reversibility break ties within the cause selected from the base trace. |
| T1, T2 – capture validity | Accepted. Capture the existing tab before reload, then run the fresh-browser comparison. The full-length fixture rehearsal exercised both idle phases and the post-reload readiness predicate. |
| T3, T4 – idle and interaction readings | Accepted. The reducer counts renderer tasks and GC, reports cold versus primed input and prints placement/visibility timing. Numeric idle limits define an isolated outlier. |
| T5 – dictation | Accepted. Pair the same speech input and provider, count samples and forwarding gaps for the active path, then verify the usual microphone and perceived response in the operator’s tab. |

## Deferred — not currently justified

- A new streaming protocol, unconditional full snapshots or a second normalized client store. The deployed path already supports conditional reads, deltas and reconnect recovery. Revisit a specific producer or consumer only if the real trace shows repeated full bodies for a stable authorized scope with a valid base.
- A general-purpose worker for the board model. Structured-clone/transfer and revision reconciliation add cost. A worker cannot measure a DOM rectangle or commit a React tree. Consider a worker only for a repeatable pure computation that remains a long task after the slices above, with measured transfer cost, a bounded queue and a stale-result test.
- A global frame scheduler, per-frame geometry caps, per-card invalidation and a slower clock. The measured stream path did zero presence scans and committed zero cards. Stable subscriptions, stable column props and a long-lived root observer address the observed duplicate work.
- Full variable-height virtualization, prefix-height drag geometry and rewrites of keyboard/search navigation. Price the retained-host control and verify focus, intrinsic height, find and drag behavior before changing those contracts. A separate bubble project remains deferred. First paint has an owner in this design.
