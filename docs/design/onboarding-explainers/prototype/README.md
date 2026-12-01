# Onboarding explainers, prototype

The prototype of `../README.md`: the orchestrator show (A, seven slides) and
the Legatus show (B, five slides) in two numbered variants, drawn on the
setup guide's real Orchestrator step. Product code does not change; frames
and videos are written outside the tree. Variant 3, the timeline, was dropped
after the first visual critique (design §6): its logic rode on words in
boxes, and on a phone its connectors shrank to bare arrowheads.

| Variant | Name | How the slides change |
|---|---|---|
| 1 | the map («схема, що складається») | One diagram gains a part per slide; earlier parts go quiet (strokes and fills recede, words keep their tone); the task card or the form travels it, and tokens travel the drawn paths. The first slide draws You and the orchestrator, asleep until the message reaches it, in the middle; they glide to their corner as the board arrives. A6 draws the request You → orchestrator → deployer; nothing joins `main` to the deployer. The last slide of Show A is the whole map. |
| 2 | scene by scene («сцена за сценою») | Each slide is its own small scene with 40 px actors, arriving from 24 px to the right. The task card (A, except on the two board scenes, where the board's card is the token) or a small drawn switch with Legatus's disc and its state (B) stays in the top-left corner across scenes. |

Each frame prints its variant's number and name on the band's top border
(«Варіант 1 · схема, що складається»), where it adds no height to the step.
The product draws no such line.

## Files

- `explainers.fixture.tsx`: the entry. It imports the kanban evidence
  fixture, which mounts the real Viewer, opens the guide on its Orchestrator
  step with the `llv:open-onboarding` event the menu uses, and puts the
  players into the step through portals. Show A takes the place of the
  accent band's picture and three lines; Show B sits behind a closed «Як
  працює Легат» / "How Legatus works" disclosure inside the Legatus switch's
  frame. The dialog at 640–859 px keeps the desktop order, the band before
  the facts; on the phone the band moves ahead of the notes (`prototype.css`).
- `player.tsx`: the player (design §7): caption and controls over the stage
  on a wide step, caption, stage and controls stacked on a narrow one; Back,
  Next, dots or a "3 / 7" counter, Pause while it plays by itself, Play again
  on the last slide, ←/→/Home/End, swipe on touch, 32 px controls on a fine
  pointer and 44 px on a coarse one. Autoplay starts once when 60% of Show A
  is in view (Show B: when its disclosure opens), stops at the last slide or
  the first press, and holds while hovered, focused or hidden.
- `engine.tsx`: the stage. A slide is a list of items and arrows at stage
  pixels; movement is the Web Animations API over transforms and opacity. A
  token can follow a drawn path point by point; an arrow can end in a bar
  (a reach that stops).
  Under `prefers-reduced-motion: reduce` nothing animates and each slide
  shows its final picture at once. A picked form option shows who picked it
  (You or Legatus) in place of its radio; a log row shows its time, project
  and choice.
- `scenes.ts`: the storyboard of design §4 and §5 staged two ways, for the
  wide stage (the band's width, 646 px in the 1440 dialog) and the narrow one
  (334 px).
- `strings.ts`: every word in uk and en. Role names, board columns, «Потрібні
  ви», «Звіти», the recommended pill, the Legatus switch and "Merge when the
  review passes" come from the product's own tables.
- `prototype.css`: the product's stylesheet with this directory as a second
  Tailwind source, the rules that hide the old picture, and the quiet,
  away, off and running looks. Quiet parts are drawn at 0.8 opacity, once,
  which keeps their strokes and marks at 3:1 on the stage in both themes;
  away (You) and off (Legatus) are outlines in the muted tone; the Legatus
  disc takes the neutral role's lighter tone with a dark mark in the dark
  theme.

Query string: `?scenario=orchestrator-first&xv=1|2[&xshow=a|b][&xslide=n][&xauto=0]`.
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
`LLV_ONBOARDING_EXPLAINERS_VIDEOS=0` skips the videos and
`LLV_ONBOARDING_EXPLAINERS_VARIANTS=1` renders one variant. File names carry
the variant, show, width, theme and language:

- `v<1-2>-show<A|B>-slide<n>-<width>-<theme>-<lang>.png`: each slide's final
  picture, at 1440 and 390 in light and dark, uk and en, and at 820 in light;
- `v<1-2>-show<A|B>-step-<width>-<theme>-<lang>.png`: the step's first
  screen with Show A, and the screen with Show B opened;
- `v<1-2>-show<A|B>-slide<n>-mid-1440-light-en.png`: halfway through each
  slide's movement;
- `v<1-2>-show<A|B>-<width>-<theme>-<lang>.webm`: the show playing by itself
  from slide 1 to its end, at 1440 light uk and 390 dark en;
- `readings.json`: every file, every reading and the failures.

## What the run checks

1. A planted 10 px label, two crossing labels, a label outside the stage and
   a label at a quarter opacity are each reported before any real frame is
   read.
2. On every slide, from text ranges: no word under 11 px, cut by the stage,
   crossing another item's words, wider than its box, or under 4.5:1 against
   what lies under it at its drawn opacity; every box inside the stage;
   every arrow, single-colour mark and filled disc at 3:1 on the stage; no
   avatar under 0.7 opacity; the caption keeps to two lines; 4 px between a
   card's longest word and its right edge; no drawn switch repeats the
   product switch's label.
3. No animation runs under reduced motion once a slide is drawn.
4. The old picture and its three lines are hidden; the guide does not scroll
   sideways; the player adds no filled control; on the step's first screen
   every line of the Legatus row is whole above the dialog footer or wholly
   below it; on a desktop dialog (1440, 820) Show A's first-slide actors and
   their labels are whole on that screen.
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
- Videos: one per variant and show at 1440 light uk and at 390 dark en (8),
  where §9.2 planned four takes each.

## Known limits

- Back draws the earlier slide's final picture with a short glide of the
  parts that moved; it does not replay that slide's movement in reverse.
- In variant 2 the outgoing scene is replaced at once while the new one
  arrives; it does not slide out.
- On the 334 px stage, variant 1 draws the agent's question to the
  orchestrator along the board's column line between Inbox and In progress,
  the one path from the lane to the orchestrator that crosses no word.
- The first beat of B5 (a new form you answer before Legatus would) stays in
  the final picture in both variants: the form, signed by you, with
  Legatus's dashed reach to it ending in a bar. The reach stays drawn after
  Legatus is switched off, as the record of that beat.
- Marks (icons without words) may pass over a label for a moment while they
  travel; no word ever crosses another word.
- The Legatus slides draw the state after build plan slices 4, 6 and 8
  (design table 5.6): «Відповіли за вас» with «Змінити» and the switch that
  starts a running Legatus. The timer ring of slice 6 is not drawn.
