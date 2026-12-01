# Onboarding explainers, prototype

The prototype of `../README.md`: the orchestrator show (A, seven slides) and
the Legatus show (B, five slides) in all three numbered variants, drawn on the
setup guide's real Orchestrator step. Product code does not change; frames
and videos are written outside the tree.

| Variant | Name | How the slides change |
|---|---|---|
| 1 | the map («схема, що складається») | One diagram gains a part per slide; earlier parts go quiet (strokes and fills recede, words keep their tone); the task card or the form travels it. The last slide of Show A is the whole map. |
| 2 | scene by scene («сцена за сценою») | Each slide is its own small scene with 40 px actors, arriving from 24 px to the right. The task card (A) or the switch (B) stays in the top-left corner across scenes. |
| 3 | the timeline («часова шкала») | One lane per actor; each slide adds a time column (a row on a phone) whose blocks reveal from the left and whose links draw between lanes; the playhead moves to its end. Show B shades the night, 22:00 to 08:00, behind slides 1–3. |

Each frame prints its variant's number and name above the player
(«Варіант 1 · схема, що складається»). The product draws no such line.

## Files

- `explainers.fixture.tsx`: the entry. It imports the kanban evidence
  fixture, which mounts the real Viewer, opens the guide on its Orchestrator
  step with the `llv:open-onboarding` event the menu uses, and puts the
  players into the step through portals. Show A takes the place of the
  accent band's picture and three lines; Show B sits behind a closed «Як
  працює Легат» / "How Legatus works" disclosure inside the Legatus switch's
  frame. Below 860 px the band moves ahead of the notes (`prototype.css`).
- `player.tsx`: the player (design §7): caption and controls over the stage
  on a wide step, caption, stage and controls stacked on a narrow one; Back,
  Next, dots or a "3 / 7" counter, Pause while it plays by itself, Play again
  on the last slide, ←/→/Home/End, swipe on touch, 32 px controls on a fine
  pointer and 44 px on a coarse one. Autoplay starts once when 60% of Show A
  is in view (Show B: when its disclosure opens), stops at the last slide or
  the first press, and holds while hovered, focused or hidden.
- `engine.tsx`: the stage. A slide is a list of items and arrows at stage
  pixels; movement is the Web Animations API over transforms, opacity and
  clip-path. Under `prefers-reduced-motion: reduce` nothing animates and each
  slide shows its final picture at once.
- `scenes.ts`: the storyboard of design §4 and §5 staged three ways, for the
  wide stage (the band's width, 646 px in the 1440 dialog) and the narrow one
  (334 px).
- `strings.ts`: every word in uk and en. Role names, board columns, «Потрібні
  ви», «Звіти», the recommended pill, the Legatus switch and "Merge when the
  review passes" come from the product's own tables.
- `prototype.css`: the product's stylesheet with this directory as a second
  Tailwind source, the rules that hide the old picture, and the quiet,
  away and running looks.

Query string: `?scenario=orchestrator-first&xv=1|2|3[&xshow=a|b][&xslide=n][&xauto=0]`.
`xshow=b` opens the disclosure; `xslide` shows that slide paused; `xauto=0`
keeps Show A from starting by itself. `window.xp.a` and `window.xp.b` page
the players (`go(n)`, `play()`, `pause()`), and `window.xp.openB()` opens the
disclosure.

## Rendering

One block of the kanban driver renders it, `describe("onboarding explainers
prototype (docs/design/onboarding-explainers)")` in
`src/components/kanban/kanbanBoard.browser.test.tsx`. Run it from a scratch
export, through the gate wrapper, with a private HOME, XDG_CONFIG_HOME,
TMPDIR and `LLV_STATE_DIR`, the Viewer control URL on a closed port,
`NODE_ENV=test`, `LLV_GATE_RUNNER=off` and `CHROME_BIN` set. The test
preload moves the XDG cache, so the video recorder needs
`PLAYWRIGHT_BROWSERS_PATH` pointed at the real Playwright cache (it holds
the ffmpeg build):

```
LLV_KANBAN_BROWSER_TEST=1 LLV_ONBOARDING_EXPLAINERS_PROTOTYPE=1 \
  bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "onboarding explainers prototype"
```

It writes to `LLV_ONBOARDING_EXPLAINERS_OUT`, else
`$LLV_EVIDENCE_DIR/onboarding-explainers/`; nothing it writes is committed.
`LLV_ONBOARDING_EXPLAINERS_VIDEOS=0` skips the videos. File names carry the
variant, show, width, theme and language:

- `v<1-3>-show<A|B>-slide<n>-<width>-<theme>-<lang>.png`: each slide's final
  picture, at 1440 and 390 in light and dark, uk and en, and at 820 in light;
- `v<1-3>-show<A|B>-step-<width>-<theme>-<lang>.png`: the step's first
  screen with Show A, and the screen with Show B opened;
- `v<1-3>-show<A|B>-slide<n>-mid-1440-light-en.png`: halfway through each
  slide's movement;
- `v<1-3>-show<A|B>-<width>-<theme>-<lang>.webm`: the show playing by itself
  from slide 1 to its end, at 1440 light uk and 390 dark en;
- `readings.json`: every file, every reading and the failures.

## What the run checks

1. A planted 10 px label, two crossing labels and a label outside the stage
   are each reported before any real frame is read.
2. On every slide, from text ranges: no word under 11 px, cut by the stage,
   crossing another item's words or wider than its box; the caption keeps
   to two lines.
3. No animation runs under reduced motion once a slide is drawn.
4. The old picture and its three lines are hidden; the guide does not scroll
   sideways; the player adds no filled control.
5. Controls are at least 32 px on a fine pointer and 44 px on a phone; the
   dots or the counter match the slide count.
6. The disclosure says it is open; →, End and Home page Show A.
7. No page errors.

## Where it differs from design §9

- The middle width is 820 (light, uk and en) in place of 768: the stage
  takes its narrow layout below 600 px of step content at both.
- Every slide frame is drawn under reduced motion, so each is the slide's
  final picture and doubles as the reduced-motion record; movement is shown
  by the mid-movement frames and the videos.
- Videos: one per variant and show at 1440 light uk and at 390 dark en (12),
  where §9.2 planned four takes each (24).

## Known limits

- Back draws the earlier slide's final picture with a short glide of the
  parts that moved; it does not replay that slide's movement in reverse.
- In variant 2 the outgoing scene is replaced at once while the new one
  arrives; it does not slide out.
- Variant 1 draws the agent's question to the orchestrator as a standing
  arrow on the wide stage; on the 334 px stage it is drawn only while the
  question travels, because a standing arrow would cross the board.
- The Legatus slides draw the state after build plan slices 4, 6 and 8
  (design table 5.6): «Відповіли за вас» with «Змінити» and the switch that
  starts a running Legatus. The timer ring of slice 6 is not drawn.
