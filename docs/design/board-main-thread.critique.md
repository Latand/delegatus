# Critique: keeping the project board’s main thread available

**Reviewed.** [`board-main-thread.md`](board-main-thread.md) as committed on the pipeline branch at `e16bb0090`, against the code at its base `0d4ca528`. Written 1 December 2026.

**Requirement (paraphrase, operator terminal report, 30 November 2026).** On the large project board with the orchestrator panel open, the tab’s main thread is busy with the page itself, so pointing, clicking, typing and dictation wait. The design must measure first on a real large board, then choose an architecture from the measurements, give each slice its expected gain, and state acceptance on the real work board: long tasks at rest zero or isolated, hover, click and typing within 100 ms, the spend bubble within 150 ms, dictation without stalls, regressions judged against the base.

**Method.** The design run’s raw output was still on disk in its scratch export: 43 window summaries, their Chrome traces and V8 profiles, and two collector replays. Every number below marked *recomputed* comes from those files, clipped to the same page marks the design used. Code claims were read at the base. The extraction block of the work-machine procedure was run against the document and the extracted collector parses. Nothing here was measured on a real board.

## Verdict

1. **The measurements are real.** Fifteen windows recomputed from the raw traces match the published rows, the stored summaries of all 43 match the tables, and the arithmetic in the gain table holds. The source links resolve to the code they describe.
2. **The attribution is incomplete in the places that decide the order.** The tables account for about a fifth of the stream windows’ busy time. The heaviest windows in the document are the seat-only stream at 48–62% of the main thread, and their busy time goes unremarked. The quiet windows contain garbage-collection tasks of 82–104 ms that the long-task column omits.
3. **The architecture follows from the fixture, and the fixture misses the incident.** It matches the card count and is about 48 times smaller than the one production catalog size on record, its update rates are invented, and the result is one long task per 33.5 s against 26 in 3 s. The earlier production record the design itself cites already names the cost that scales with catalog size.
4. **The slices are ordered by cost and risk.** By measured gain the order is nearly reversed. Two measured costs have no slice: model derivation per catalog update and the spend placement’s own work.
5. **Three acceptance rows cannot be tested as written.** The click reading measures a one-time audio unlock. The spend bubble cannot reach 150 ms through slices 1–4 by the design’s own trace. The collector measures a fresh automation browser, and its full-length run was never executed.

Findings carry P1 where the revision cannot keep its conclusion without the correction, P2 otherwise. Notes block nothing.

## 1. Are the measurements real

**Confirmed.** Recomputed busy time, long tasks, style/layout and the five V8 columns match the tables to the shown precision in fifteen windows: quiet, stream and delta for A, B and both limited passes, and three windows of the seat-only replay. Examples: A stream busy 1,945 ms with tasks of 103 and 51 ms; limited A delta 1,838 ms; seat-only windows 3,843 and 4,934 ms with 80 and 79 board renders. The differences 918/626 ms, 87/96 ms, 419 subtrees, 5,866 reads and 3,162 ms are correct. The production revision and the design base differ in five files outside the board, composer, orchestrator and files client, as the document says.

### M1 (P2). The evidence behind the tables is not retained and the fixture cannot be rebuilt from the repository

- **Section.** Measurements, all tables; the summary claim that all 43 windows were checked against their traces.
- **Observed.** The raw traces sat in a stage scratch directory that is removed on cleanup. The pipeline’s retained evidence folder was empty. The heavy scenario exists only as patches to four files in that scratch export: the extra tasks, the mount limit injected through the fixture bundler, the seat-only routing, the health and HEAD replies, the React counters.
- **Consequence.** The implementation runs on another machine. It has no command that reproduces a single base row, so no slice can show a before and after on the fixture.
- **Correction.** State the recipe in the document: scenario parameters, the four touched files, the pass list. Make the first implementation step add the heavy scenario as a case of the existing kanban browser driver, with the mount limit as a switch, so each slice’s before and after is one command. During this critique the summaries, scripts, logs, fixture patches and a compressed archive of the raw traces were copied into the pipeline’s retained evidence folder (`critique/`), which stays private.
- **Acceptance.** A reader with the repository at the implementation’s first commit reproduces the A quiet and A stream rows within run-to-run spread.

### M2 (P2). Passes A and B are different conditions, and the document averages over them

- **Section.** Window readings; “Busy time changed direction between the two pairs”; the presentation-interval column.
- **Observed (recomputed).** In A quiet and limited A quiet the page dispatches 110 `animationiteration` events in 33.5 s. In B quiet it dispatches none. Pass A therefore has a CSS animation running on the main thread at rest and pass B has none. The 127 rendering updates of A quiet cost 100 ms of style recalculation, 107 ms of pre-paint and 198 ms of intersection-observer work, about 405 ms of the 1,052 ms busy. In B quiet the same three sum to 24 ms over 69 updates, and garbage collection is 337 ms of 837 ms.
- **Consequence.** The quiet medians of 16.8 and 499.7 ms in the presentation column describe two states of the page. The style/layout pair 111 and 13 ms follows the same split. No reading in that column supports a decision.
- **Correction.** Name the animating element and what stopped it in pass B. Report A and B as two conditions, “animation running” and “animation stopped”, or hold the state fixed across both orders. Add the animation to the attribution as rest load that scales with mounted cards (see A3).

## 2. Is the time attributed correctly

### A1 (P1). The stream tables account for about a fifth of the busy time

- **Section.** “Where the time went”; “Runtime text”.
- **Claim.** Stream cost is the column stack (78–102 ms), memo comparison (90–93 ms), the viewport read (119–205 ms) and scroll collection (13–48 ms).
- **Observed (recomputed, A stream).** Busy 1,945 ms. Sampled non-idle time 2,330 ms, of which 1,259 ms (54%) is outside JavaScript and 881 ms is React render and commit. The published columns sum to at most 410 ms with overlap. The window table lists style and layout (324 ms) and omits the rest of the rendering pipeline:

  | 8 s stream window | Pre-paint | Paint | Layerize | Intersection observers | Sum omitted | React render + commit |
  | --- | --- | --- | --- | --- | --- | --- |
  | A, 457 mounted | 122 | 80 | 170 | 132 | 504 | 881 |
  | B, 457 mounted | 59 | 93 | 173 | 64 | 389 | 713 |
  | Limited A, 38 mounted | 107 | 72 | 165 | 23 | 367 | 575 |
  | Limited B, 38 mounted | 107 | 71 | 151 | 18 | 347 | 612 |

- **Derived.** Against the quiet baseline, each seat text batch costs about 24–33 ms of main thread in the ordinary bundle: (1,945 − 251) / 52 and (1,459 − 200) / 52, with 52 seat batches per window taken from the profiling replay. Board reconciliation is 200–225 ms per window by stack (board, column view, memo comparison), or 100–300 ms by the mount-control difference in React time. That is 7–16% of busy time. Apart from observer work, the pipeline rows barely move with the mount limit, so they belong to the seat feed and the page, which no slice addresses.
- **Correction.** Add the pipeline, observer and garbage-collection rows. State the per-batch cost and the share each slice removes. Say what remains after all four slices at this fixture’s rates.
- **Acceptance.** The stream rows of the revised table sum, with stated overlap, to at least 80% of busy time.

### A2 (P1). The heaviest windows in the document are the seat-only stream, and their largest script cost is the scroll listener

- **Section.** “Selecting the producer”; decision items 2 and 4; gain row “Viewport and scroll handling”.
- **Claim.** Seat-only windows are cited for 79–80 board renders. Scroll collection is priced at 55–68 ms per window and placed last.
- **Observed (recomputed, profiling build).** Seat-only windows are busy 3,843 and 4,934 ms of 8,000, against 297 ms when the same schedule goes to the other five sessions. Inside them:

  | Seat-only window | Scroll listener (`scrollContainers`) | Scroll event dispatch, count / ms | Board + columns + memo comparison | Viewport read | Intersection observers |
  | --- | --- | --- | --- | --- | --- |
  | 1 | 292 | 59 / 444 | 359 | 270 | 385 |
  | 2 | 464 | 68 / 661 | 401 | 351 | 488 |

  Each feed scroll costs 7.5–9.7 ms of handlers, most of it in the column animation’s document-level listener, which rebuilds its scroller set on every scroll anywhere (`columnLayoutAnimation.ts:110`, `:632`).
- **Consequence.** Under seat-heavy streaming the scroll listener costs as much as the board reconciliation that slice 2 removes, and its fix is a guard clause. The viewport read sits mostly under React’s post-commit store check (156 of 205 ms in A stream), which runs right after the DOM changed, so most of it is the frame’s own layout moved earlier; caching the snapshot relocates that layout and removes little of it.
- **Correction.** Price the scroll listener from the seat-only windows. Put the seat selector, the scroll-listener guard and the viewport snapshot in one first slice: same trigger, same measurement window, a few lines each. State the viewport gain as redundant layouts removed, with the count.

### A3 (P2). Rest load has three sources and the document names one

- **Section.** “Clock”; “Severity on the work machine”; the claim of one quiet long task per 33.5 s.
- **Observed (recomputed, main-thread tasks of 50 ms or more in the trace).**

  | Quiet window | Observer long tasks | Trace tasks ≥ 50 ms |
  | --- | --- | --- |
  | A | 144 | 145 clock, 87 full GC |
  | B | 163 | 104 full GC, 163 clock, 82 full GC |
  | Limited A | 57 | 57 clock (largest GC 49) |
  | Limited B | 67 | 58 full GC, 67 clock |
  | React | 183 | 103 full GC, 184 clock |

  The garbage collections are V8’s idle-time memory reducer. They block input like any other task and shrink with the heap: 82–104 ms at 457 mounted cards, 49–58 ms at 38. The third source is the main-thread animation in M2, whose observer work falls from 198 to 21 ms per window with the mount limit.
- **Correction.** Report trace tasks beside observer tasks. Attribute collection pauses and observer work to mounted-card count, which adds to the windowing case. State which count governs the idle acceptance row (see T3).

### A4 (P2). Removing the clock prop from rows leaves a task over 50 ms

- **Section.** Decision item 1; gain row “Clock isolation”.
- **Claim.** Up to 457 card commits are removed; the 144/163 ms tasks set the ceiling.
- **Observed.** With 38 cards mounted the same tick still takes 57 and 67 ms (the document’s own limited rows). That is about 0.2 ms per mounted card plus 49–58 ms that does not depend on mounts. In the 38-card tick React work is 52–61 ms, of which memo factories are 15–20 ms, the board 11–16 ms and the dashboard view 6–7 ms. The model bucket is `Math.floor(props.now / 15) * 15` on a 30 s clock (`KanbanBoard.tsx:570`), so every tick changes it and the bucket suppresses nothing.
- **Correction.** Split the gain: rows about 87–96 ms, model and dashboard about 57–67 ms. Make the model half the stated work of the slice. Stop condition: no main-thread task of 50 ms or more at a clock crossing with 457 cards mounted.

### A5 (P2). The windowing headline is a count

- **Section.** Opening summary; “Mounted rows and scans”.
- **Claim.** Card rectangle reads fall from 6,398 to 532.
- **Observed (recomputed).** Sampled time under `getBoundingClientRect` is 85 and 55 ms per edit window at 457 mounts and 54 and 41 ms at 38. The twelve-fold drop in reads buys at most 31 ms; the cost is the layout the first read forces. The windowing evidence that carries weight is busy time (−918/−626 ms per edit window), React time in the stream window (881 → 575, 713 → 612), collection pauses and observer work.
- **Also observed.** 6,398 / 457 is 14 scans for 7 model updates, two per update. The presence effect reruns on each model change, calls `schedule()` and creates a new `ResizeObserver` whose first observation schedules again (`KanbanBoard.tsx:2636`, `:2640`, `:2650`). The second scan per update is inferred from the code and the count; confirm it with one counter.
- **Correction.** Lead with busy and React time. Keep one observer for the board’s lifetime, which halves the scans without any scheduler.

### A6 (P1). The click readings measure a one-time audio unlock

- **Section.** “Input replay”: the 165 ms pointer-down handler, “all three clicks exceeded 100 ms”.
- **Observed (recomputed, 13:54 pass).** The pointer-down handler ran 140.5 ms. 579 of its 641 CPU samples are inside `audioCtx`, called from `unlock` (`src/lib/chime.ts:88`, `:117`): the first pointer-down of a page constructs the `AudioContext`. Each collector pass loads a fresh page and clicks once.
- **Consequence.** The three click readings say nothing about board size. The work-machine collector reloads the page, so the first click of every capture pays the same cost on base and candidate and reads as a miss of the 100 ms row.
- **Correction.** In the collector, make one discarded priming click after the reload and record first-gesture cost on its own line. In the design, list the unlock as a cost of 84–165 ms on the first click of every page load, with the option of constructing the context in a task after the gesture; whether the autoplay policy accepts that needs one check in Chrome.
- **Acceptance.** The fixture replay reports second and later clicks, and their handler stacks contain no audio construction.

### A7 (P1). The spend placement’s own work is 95–169 ms per opening on this board

- **Section.** “Input replay”; gain row “Spend first paint, conditional”; fourth deferred bullet.
- **Claim.** The bubble is handled last and only if placement still dominates after the other slices.
- **Observed (recomputed, 13:54 pass, the app’s own `delegatus:spend-popover-placement` measure).**

  | Hover | Dispatch delay | Placement passes | Placement work | Bubble first observed |
  | --- | --- | --- | --- | --- |
  | 1 | 13 | 7 | 169 | 410 |
  | 2 | 18 | 6 | 99 | 267 |
  | 3 | 7 | 5 | 95 | 211 |

  One pass ran 63 ms against its 25 ms budget. Placement work alone is 63–113% of the 150 ms budget before any waiting between passes, and dispatch delay is under 20 ms in all three.
- **Read in code.** The bubble stays hidden until the last pass (`TooltipBubble.tsx:81`, `:109`). Every scroll event in the window, in capture, runs the placement again (`TooltipBubble.tsx:95`), and a placement that has not reached its search starts over (`TaskSpend.tsx:319`). The seat feed pins to the bottom on each streamed event, as the presence scan’s own comment records (`KanbanBoard.tsx:2624`). In the seat-only windows the feed scrolled 59 and 68 times in 8 s, so a chain of five to seven tasks can be restarted every 120–135 ms. The incident report quotes this restart rule. No reading isolates it: there is no hover with the stream stopped.
- **Consequence.** A free main thread shortens each pass and leaves the sum over 95 ms plus five to seven timer hops, with restarts on top. Slices 1–4 cannot deliver the 150 ms row on their own.
- **Correction.** See D2.

## 3. Does the architecture follow from the measurements

### D1 (P1). WRONG-PREMISE: the fixture matches the card count, and the incident scales with catalog size and update rate

- **Section.** “Design-machine experiment”; “Severity on the work machine”; “Decision and implementation order”.
- **Premise.** A 457-card board with six live sessions stands in for the work board, so the two update paths it exposes come first.
- **Why it fails.**
  - The symptom is not reproduced: one observer long task per 33.5 s against 26 in 3 s, a rate gap of about 290. The clock fires once per 30 s. Seat-driven board reconciliation is 2–6 ms per batch. Neither can produce nine long tasks a second.
  - The catalog is about 2% of the real one. The fixture holds 864 files, 284 flows and 719 tasks with a full body of 1.18 MB. The production record the design cites measured a 57.1 MB summary, 48 times larger.
  - The cost that scales with catalog size is model derivation per catalog update. On the fixture it is 442 ms per eight edits, 55 ms each, and it does not move with the mount limit (444 ms at 38 mounts; recomputed memo time 258–371 ms at 457 and 265–321 ms at 38 in the ordinary bundle).
  - The earlier production trace cited under “Earlier evidence” records one board update as about 3.1 s of render work in seven tasks of 130–460 ms (`conversation-scroll-perf.md:184`). The incident’s tasks are 50–340 ms. Scaling 55 ms by 48 gives about 2.7 s. This is an inference from two records with possibly different scopes, and it is the one hypothesis on the table that reaches the incident’s magnitude.
  - The edit rate (one per second), the text rate (40 events per second over six sessions) and the feed length (66 descendant elements) were chosen. The real values are unknown.
- **Consequence.** The slices ranked first are the ones the fixture can see. The requirement asks for a decision from measurements of the real board, and the document sequences the real-board measurement after each slice.
- **Correction.**
  1. Make the base capture on the work machine step 0, before any slice is chosen, and give the decision as a table from reading to first slice. For example: long tasks cluster at catalog revisions → derivation first; at seat batches → seat stream path first; at clock crossings only → clock first; with no script attribution → animation and paint.
  2. Scale the fixture on the unmatched axes and rerun the edit window: catalog size at 10× and 48×, catalog revisions at 1, 5 and 10 per second, a seat feed of realistic length. The operator terminal can supply the real project’s file, flow and task counts and one summary size, four numbers with no private content.
  3. Lift incremental derivation out of decision item 2 into its own slice with its own number and its own trade-offs.
- **Acceptance.** The revised document either shows a fixture row whose idle long-task rate is within a factor of two of the work-machine base, or names the base reading the fixture cannot reproduce and makes the slice order depend on it.

### D2 (P1). The 150 ms bubble row needs an owner slice

- **Section.** Gain row “Spend first paint, conditional”; fourth deferred bullet.
- **Context.** The operator directed that the lag be treated at its cause and moved the bubble criterion into this task. That direction stands, and the criterion still has to be met.
- **Correction.** Replace the conditional row with a narrow slice of two changes, both measured by A7:
  1. First paint from the anchor’s rectangle and the viewport in the opening’s own commit; the search for a cleaner place refines it afterwards and never hides it.
  2. A scroll restarts placement only when its scroller holds the anchor’s card or the bubble. The presence scan already uses that predicate for the same reason (`KanbanBoard.tsx:2628`).
- **Add to Measurements.** The nine hovers split into dispatch delay, placement work and wait between passes, plus three hovers with the stream stopped as the floor.
- **Acceptance.** On the fixture with the seat streaming at ten batches a second, bubble visible within 150 ms in nine of nine hovers, and the base fails the same test.

### D3 (P2). The design never mentions that cards already use `content-visibility: auto`

- **Section.** Decision item 3; gain row “Column windowing”.
- **Observed.** Every card carries `content-visibility: auto; contain-intrinsic-size: auto 132px` (`kanbanBoard.css:422`). The browser already skips layout and paint of off-screen card contents. What windowing removes is React reconciliation per card, element construction in the column (the column view is a plain function, `KanbanBoard.tsx:3555`), observer bookkeeping and heap.
- **Consequence.** The mount control removed the host elements too (457 → 38 cards, 19,273 → 3,649 elements). It cannot separate the gain of dropping card bodies from the gain of dropping host elements, and those two designs differ greatly in cost.
- **Correction.** Add a third control: host elements mounted, bodies skipped outside the column viewport plus overscan. Keeping the hosts should preserve scroll height through the remembered intrinsic size, along with DOM order, find targets, drag hit testing, keyboard index and presence rectangles, which are the consumers item 3 lists for rewriting; the control confirms or refutes that. Choose between that variant and full windowing by number. State the existing rule in the document either way.

## 4. Missing and over-built

**Missing, each with a measured number above:**

- A slice for model derivation per catalog update (D1).
- A slice able to meet the bubble row (D2).
- Step 0 on the real board and the decision table that reads it (D1).
- Rest load from garbage collection and from the main-thread animation (A3, M2).
- The first-gesture audio unlock (A6).
- The dictation mechanism. The realtime path forwards raw PCM to the provider from the main thread: the worklet’s messages are handled there (`dictationInput.ts:44`), and one realtime path and the no-worklet fallback use a `ScriptProcessorNode` whose callback runs there (`useDictation.ts:536`, `:546`; `dictationInput.ts:55`). Long tasks delay or drop audio frames. The design treats dictation as an outcome to observe and names no path.
- Parse cost of full bodies at real size. The fixture’s full body is 1.18 MB; the document correctly declines to estimate a transport gain from it, and should say that a body 48 times larger cannot be judged from this fixture at all.

**OVER-BUILT.**

- **O1 (P2). Frame caps in decision item 4.** “A per-frame cap to already-due work”, “one scheduled geometry pass per frame and one pending invalidation per column”. No reading supports them: the presence scan read zero cards in every stream window and runs twice per model update in the edit windows. Simpler mechanism: one long-lived observer (A5). Cut site: item 4 from “Apply a per-frame cap” to its end, keeping the sentence on the seat growth observer.
- **O2 (P2). Per-card invalidation in decision item 2.** “Per-card invalidation for edits, deployments, read state and action availability”. Cards already commit only when they change: zero card commits in every stream window, seven for seven edits. Simpler mechanism: memoize the column view with stable props, which removes the per-render element construction (83 ms) and memo comparison (90 ms) that the stream windows show. Cut site: that sentence and “Compare the committed prop reasons before adding a subscriber”.
- **O3 (P2). A full virtualizer specified before its cheaper variant is priced.** Item 3 commits to estimated heights, a resize observer per column, prefix-height drag hit testing, anchor correction and a rewrite of six DOM consumers. D3’s control decides whether that machinery is needed.
- **O4 (P2). Decision item 2 is four changes of very different size under one name.** The seat selector is a few lines with a measured trigger. Incremental derivation is a refactor of the board model. Keep them apart so the small one ships and is measured alone.

## 5. Are the slices ordered by measured gain

They are ordered by cost and risk, which is a sound way to order work. The document presents the order as following from the profile, and by its own numbers it does not:

| Change | Measured on the fixture | Share of the window |
| --- | --- | --- |
| Clock, rows | 87–96 ms per 30 s crossing | 0.3% of time; one long task |
| Clock, model and dashboard | 57–67 ms per 30 s crossing | 0.2%; still one long task |
| Seat selector | 200–225 ms per 8 s stream window by stack; 359–401 ms seat-only | 7–16% of busy |
| Scroll-listener guard | 13–68 ms ordinary; 292–464 ms seat-only | up to 9% of busy |
| Viewport snapshot | 119–205 ms sampled, mostly relocated layout | small net |
| Mount limit | −918 / −626 ms per edit window; −306 / −101 ms React per stream window; GC pauses under 60 ms | 24–33% of busy |
| Derivation per catalog update | 258–444 ms per eight edits; unchanged by mounts | 9–16% here; scales with catalog |
| Spend placement | 95–169 ms per opening | 63–113% of the 150 ms budget |

**Correction.** Print this table. State the ordering rule in words: smallest reversible change first within the cause that step 0 points to. A defensible order from the fixture alone is: seat stream path (selector, scroll guard, viewport snapshot) as one slice; clock with its model half; spend placement; derivation; mounted rows. Step 0 may move derivation or mounted rows to the front.

## 6. Is the acceptance testable on the real board

### T1 (P1). The collector measures a different browser from the one the incident happened in

- **Section.** “Work-machine profile from the operator terminal”.
- **Observed.** The collector launches Chrome through Playwright 1.62.1 with a new profile. Its default switches include `--disable-extensions`, `--disable-field-trial-config`, `--disable-background-timer-throttling` and `--disable-renderer-backgrounding`. It then reloads the page. The incident readings came from the operator’s own long-lived tab. Tab age, extensions and browser state are among the document’s own open discriminators, and the operator’s usual Chrome appears only as a conditional cross-check.
- **Correction.** Take the first base reading in the incident tab as it stands, before any reload: the collector’s in-page observer block as a console snippet that prints a 60 s summary. Then run the scripted capture. Report both, and treat a large gap between them as a finding about tab age.

### T2 (P1). The full-length capture was never run

- **Observed.** The replays ran inside the driver with its own headless browser and with every phase cut to 100 ms. The headed launch with its options and the 195 s of phases have not run. The extraction step of the terminal block was run for this critique and yields a valid module. The 4.3 s replay trace is 7.4 MB, which puts a full run near 330 MB at fixture load.
- **Also observed.** After the reload the collector waits for the feed, then a fixed 8 s, then throws `Workload missing` below `MIN_MOUNTED` cards. The document cites a 12.93 s summary read from production; a cold load of that length fails the capture after the operator has signed in.
- **Correction.** Run the collector once at full length, headless against the fixture, and state the trace size and that both idle phases hold events. Repeat the pre-reload `waitForFunction` after the reload and record time to board on its own line.

### T3 (P2). “Zero or isolated” has no number, and the reducer cannot see half the tasks

- **Section.** Acceptance row “At rest with updates continuing”; the reduction script.
- **Observed.** “Clusters in any three-second window fail” defines no cluster. The reducer counts observer long tasks only; A3 shows collections of 82–104 ms that the observer omits.
- **Correction.** Count main-thread tasks of 50 ms or more from `trace.json` in the reducer, with the collection share. Give the row numbers, for example per idle minute at most one such task, none of 100 ms or more, peak per 3 s at most one. Keep the base-relative rule for regressions as written.

### T4 (P2). The bubble and click rows are read by hand where the page already reports them

- **Observed.** The collector does not record the placement measure, which the app emits on every pass (`TaskSpend.tsx:28`). The split of queue delay from placement work is left to reading the Timings track. The trace categories omit screenshots, so the first presented frame needs a second manual recording.
- **Correction.** Observe `measure` entries of that name in the collector and print dispatch delay, placement work and wait per hover. Add the screenshot category for the gesture phase only, or define the row as the first animation callback that observes the visible bubble plus one frame. Apply A6’s priming click.

### T5 (P2). “Dictation does not stall” has no repeatable input and no numeric reading

- **Observed.** The row is the operator’s judgment plus draft-length changes sampled every 100 ms by a timer on the thread under test. Two runs with a live voice are not the same input.
- **Correction.** Name the capture path from section 4. Use the session trace that already counts captured samples (`useDictation.ts:551`) and add the longest gap between forwarded frames as the reading. For the paired base and candidate runs, offer Chrome’s fake audio capture from one fixed recording so both builds hear the same input; the operator’s live check stays as the final word.

## Corrections for the revision, in order

1. Recompute the attribution tables from the retained traces: pipeline rows, observer work, garbage collection, trace tasks beside observer tasks, the seat-only windows in full (A1–A3).
2. Rerun the fixture on catalog size, revision rate and feed length; add the bodies-skipped control and hovers with the stream stopped (D1, D3, A7).
3. Rewrite the decision: step 0 and its decision table; derivation and spend placement as their own slices; seat selector, scroll guard and viewport snapshot as one; the gain table of section 5 (D1, D2, A2, A4).
4. Cut O1 and O2; make O3 conditional on its control; split O4.
5. Fix the collector and the reducer: in-tab snippet, post-reload wait, priming click, placement measure, trace-based task count; run it once at full length (T1–T4, A6).
6. Give the idle and dictation rows numbers (T3, T5).
7. Record the fixture recipe and keep the evidence (M1); report A and B as conditions (M2).

## Notes

- The three keys “with unknown duration” in the third replay fell under the 16 ms reporting threshold the observer requested. They are known to be under it.
- The stage did not take the requirement’s first option, a read-only profile of the design machine’s own board, because stage rules reserve the running installation. The consequence, no real-board reading anywhere in the document, belongs in its first paragraph.
- “Removed 419 subtrees” describes host elements and their React subtrees together; say so, since D3 separates them.
- The catalog and recovery contract section proposes no change and is the right guard. It needs no revision.
- The deferred list is sound. A worker stays deferred until derivation at real catalog size has been measured on the main thread; D1 decides whether it returns.

## What was checked and how

| Check | Procedure | Result |
| --- | --- | --- |
| Tables against raw data | Reclipped each trace and profile to the window marks; recomputed busy union, long tasks, style/layout and the V8 stack columns | Fifteen windows recomputed, all matching; stored summaries of all 43 match the tables |
| Unlisted costs | Union of pre-paint, paint, layerize, intersection-observer and collection slices per window; main-thread tasks of 50 ms or more with their children | Sections A1, A3, M2 |
| Clock and click tasks | CPU samples inside the single task or event | Sections A4, A6 |
| Spend placement | User Timing spans of the app’s placement measure between pointer entry and first visible bubble | Section A7 |
| Code claims | Read each cited line at the base; traced the seat subscription, clock prop, scroll listener, presence effect, placement restart, audio unlock and dictation capture | The design’s source links resolve; additional paths cited above |
| Procedure block | Ran the document’s extraction step on the document; parsed the result | 188 lines, valid module |
| Not checked | Any reading on a real board; the collector at full length; a headed browser | Named in T1 and T2 |
