# Onboarding explainers, prototype

The record of the round reviewed on 2026-12-02. The shows are product code now
(`src/components/onboarding/explainers/`, design §13), with the stage following
the page's theme and an eighth slide, so nothing renders this folder any more;
what follows describes it at commit `2846409b`.

The prototype of `../README.md`: the orchestrator's show (A, seven slides)
and the Legatus show (B, five slides) in the visual language of the
Delegatus film, drawn on the setup guide's real Orchestrator step. This is
variant 1 of the 2026-12-01 round, the diagram that assembles itself; the
scene-by-scene variant the operator did not choose is gone. Product code does
not change; frames and videos are written outside the tree.

Show A assembles the film's map (06-orchestrator-map) one part per slide and
ends on the whole map, every part of which appeared on an earlier slide.
Show B is built on the film's Legatus diagram (03-legat). Both run the film's
moves: a task row that lifts, rides an arc and unfolds into a paper; a line
drawing from its source with a dot riding its tip; the log that turns into
the report; the watch opening out of the tick.

## Files

- `explainers.fixture.tsx`: the entry. It imports the kanban evidence
  fixture, which mounts the real Viewer, opens the guide on its Orchestrator
  step with the `llv:open-onboarding` event the menu uses, and puts the
  players into the step through portals. Show A takes the place of the
  accent band's picture and three lines; Show B sits behind a closed «Як
  працює Легат» / "How Legatus works" disclosure inside the Legatus switch's
  frame. It also emits the dark role drawings (`roleAvatarDarkCss()`), which
  the product's root layout emits and the board fixture does not.
- `player.tsx`: the player (design §9): caption and controls over the stage
  on a wide step; caption, stage, position line and controls stacked on a
  narrow one. The position is the film's segmented line, one segment per
  slide; the current segment fills over movement and hold while the show
  plays by itself, and on a wide step each segment is a button. Back, Next,
  Pause while it plays by itself, Play again on the last slide, ←/→/Home/End,
  swipe on touch, 32 px controls on a fine pointer and 44 px on a coarse one.
  Autoplay starts once when 60 % of Show A is in view (Show B: when its
  disclosure opens), stops at the last slide or the first press, and holds
  while hovered, focused or hidden. It requests the one embedded file when it
  first draws A3 (A4 under reduced motion).
- `engine.tsx`: the stage. A slide is a list of items and arrows at stage
  pixels; movement is the Web Animations API over transforms, opacity,
  clip-path and `stroke-dashoffset`. Item kinds are the map's: `disc` (a
  character: the product's `RoleAvatar` in a dark disc, or the person; the
  orchestrator's watch bezel with its lavender arc; halo, away and off),
  `square` (the board), `clock` (the tick), `watch` (a dial with no word of
  its own), `row` (a task row: Inbox, In progress, waiting on your answer or
  done, and a timed change of its line), `bubble` (the composer), `chip`,
  `label`, `mark`, `switch` (the product's knob in the card surface), `box`
  (the previous choice) and `paper` with five bodies: question, catalog,
  log, report and the answered record. A disc's name can leave at a time
  (`nameUntil`) when a paper covers its disc. A `morph` carries a box along a
  quadratic arc with the film's tilt and opens it by clipping, so words never
  scale; folding back is the same in reverse. Lines are cubic curves with
  level ends and an open chevron about 85 % along; dashed links end in a dot
  on the bezel; a pulse runs a dot along any drawn path. Under
  `prefers-reduced-motion: reduce` nothing animates and each slide shows its
  final picture at once.
- `scenes.ts`: the storyboards of design §5 and §6 staged for the wide stage
  (the band's width, 646 px in the 1440 dialog) and the narrow one (334 px on
  the phone and at 820). Question papers are fitted to their titles by a
  generous estimate of the wrapped lines (8 px a character). Every map part carries `data-xp-part` with its id
  from design table 5.1; `PARTS` names the slide each first appears on.
- `strings.ts`: every word in uk and en. Board, the role names, Tick, the
  board's columns, «Потрібні ви», «Звіти», the recommended pill, the two
  switches, the answered record and the card's «Потрібна ваша відповідь» come
  from the product's own tables through `t()`. Ukrainian strings join one-letter words to the next word and each
  dash to the word before it with a no-break space.
- `prototype.css`: the product's stylesheet with this directory as a second
  Tailwind source; the rules that hide the old picture; the stage's dark
  scope, ground rings, papers, riding dot, quiet and away looks.
- `player.tsx` draws the segments ahead of the current one in the muted text
  tone, at 3:1 or more against the band in both themes.

Query string: `?scenario=orchestrator-first[&xstage=film|theme][&xshow=a|b][&xslide=n][&xauto=0]`.
`xstage=theme` draws question 1's second option, the stage following the
page's theme, and prints «Питання 1 · варіант 2» on the band's top border so
its frames cannot pass for the design; `xshow=b` opens the disclosure;
`xslide` shows that slide paused; `xauto=0` keeps Show A from starting by
itself. `window.xp.a` and `window.xp.b` page the players (`go(n)`, `play()`,
`pause()`), and `window.xp.openB()` opens the disclosure.

## The one embedded file

A4's catalog paper shows two crops of `/brand/schemes/<lang>/02-tasks.svg`,
the lamp and the chair, through CSS `background-size` and
`background-position` (design §7.2). The repository keeps one copy of the
shared set, SVGs only, under `public/brand/schemes/{uk,en}/`, added by the
landing's lane; until that lands, the render copies the reference SVGs into
the scratch export's `public/brand/schemes/` and never into the tree. This
folder commits no image of its own. If the file does not load, the tiles keep
their tone fills.

## Rendering

One block of the kanban driver renders it, `describe("onboarding explainers
prototype (docs/design/onboarding-explainers)")` in
`src/components/kanban/kanbanBoard.browser.test.tsx`. Run it from a scratch
export made by `scripts/check-source.ts`, through `scripts/gate-slot.sh`,
with `umask 022`, a private HOME, XDG_CONFIG_HOME, TMPDIR and
`LLV_STATE_DIR`, the Viewer control URL on a closed port, `GIT_*` and the
`LLV_*` variables that point at live state cleared (keeping
`LLV_EVIDENCE_DIR`), `NODE_ENV=test`, `LLV_GATE_RUNNER=off` and `CHROME_BIN`
set to an installed Playwright Chromium. The test preload moves the XDG
cache, so the video recorder needs `PLAYWRIGHT_BROWSERS_PATH` pointed at the
real Playwright cache. When the export's path is long, Chrome needs a short
private TMPDIR of its own (a wrapper script as `CHROME_BIN`).

```
LLV_KANBAN_BROWSER_TEST=1 LLV_ONBOARDING_EXPLAINERS_PROTOTYPE=1 \
  bun test src/components/kanban/kanbanBoard.browser.test.tsx -t "onboarding explainers prototype"
```

It writes to `LLV_ONBOARDING_EXPLAINERS_OUT`, else
`$LLV_EVIDENCE_DIR/onboarding-film/`; nothing it writes is committed.
`LLV_ONBOARDING_EXPLAINERS_VIDEOS=0` skips the videos,
`LLV_ONBOARDING_EXPLAINERS_MIDS=0` the mid-movement frames, and
`LLV_ONBOARDING_EXPLAINERS_COMBOS=1440-dark-uk,…` renders a subset of the
slide frames. File names carry the show, slide, width, theme and language:

- `show<A|B>-slide<n>-<width>-<theme>-<lang>.png`: each slide's final
  picture, at 1440 and 390 in light and dark, uk and en, and at 820 in light;
- `show<A|B>-step-<width>-<theme>-<lang>.png`: the step's first screen with
  Show A, and the screen with Show B opened;
- `show<A|B>-slide<n>-mid<percent>-<width>-<theme>-<lang>.png`: a moment of
  the slide's movement, every animation paused at the same time: 50 % at
  1440 light uk and 390 dark uk, and the design's fractions at 1440 dark en
  (A2's unfold at 25, 50 and 75 %, A4's «Лампа» before and after the fix,
  A5's iris, A6's log turning into the report at 25, 50 and 75 %, A7's tone
  sweep);
- `q1-show<A|B>-slide<n>-<width>-light-<lang>.png`: question 1's second
  option on A7 and B5, at 1440 light uk and 390 light en; the A7 frame takes
  14 px above the band so the option's line on its top border is whole;
- `show<A|B>-<width>-<theme>-<lang>.webm`: the show playing by itself from
  slide 1 to its end, at 1440 light uk and 390 dark uk;
- `readings.json`: every file, every reading, every `/brand/schemes/`
  request and the failures.

## What the run checks

Design §11.4's readings, each able to fail. Planted defects come first: a
10 px label, two crossing labels, a label outside the stage, a label at a
quarter opacity, a part introduced on A7 and a missing product word must each
be reported before any real frame is read.

1. On every slide, from text ranges: no word under 11 px, cut by the stage,
   crossing another item's words, wider than its box, or under 4.5:1 against
   what lies under it at its drawn opacity; every box inside the stage; lines
   and single-colour marks at 3:1; the outline of an away or off disc at 3:1;
   no avatar under 0.6 opacity; the caption within two lines; no Ukrainian
   line ending on a one-letter word or a dash.
2. Show A's part ledger: each part first appears on the slide table 5.1
   names; A7 shows all sixteen and adds none.
3. Product words: every word of table 3.4's "Drawn" columns appears on a
   stage with the value `t()` returns in that language.
4. The stage's ground is the dark sunken surface in both page themes, and the
   light one under `xstage=theme`.
5. The embedded file: one request per page for the shown language's file,
   when A4 is first shown under reduced motion and once A3 has drawn while
   the show plays by itself; no other `/brand/schemes/` request.
6. Segments equal the slide count, with 24 px targets on a wide step;
   controls at 32 px fine and 44 px coarse; the player adds no filled
   control; the guide does not scroll sideways.
7. No animation runs under reduced motion once a slide is drawn.
8. The old picture and its three lines are hidden; on the step's first screen
   every line of the Legatus row is whole above the dialog footer or wholly
   below it; on a desktop dialog (1440, 820) Show A's first-slide parts and
   names are whole on that screen.
9. Keyboard: →, End and Home page Show A; the caption is a polite live region
   after a manual page and silent while the show plays by itself; autoplay
   stops at the first key.
10. No page errors.

## Where it differs from the design

- The middle width is 820 in light only, as in the 2026-12-01 round; at 820
  the step's content is under 600 px and both shows take the narrow stage.
- Every slide frame is drawn under reduced motion, so each is the slide's
  final picture and doubles as the reduced-motion record; movement is shown
  by the mid-movement frames and the videos.
- A4's movement runs 4.6 s, not 4.1 s: the catalog paper unfolds (600 ms)
  before «Лампа» types into it, so the typing starts at 1.45 s.
- The A1 composer bubble stays over the Request arrow in A1's final picture,
  so the request's words are on screen; it fades as A2 starts.
- The watch opens as an iris while it travels from the tick to its place
  beside the log. On the 334 px stage the log opens in the lower band with
  the watch on its left edge.
- The «Поле пошуку» row is not drawn on A2, whose curves cross where it docks,
  nor on the 334 px stage's A6, whose report covers it; it stands again on
  A3–A5.
- The narrow stage of Show A is 472 px for every slide, so its lower band,
  used by A4's catalog and A5's log, is empty on the other slides.
- Question 2's helmet frames are not rendered here; #4726 has not landed, and
  the shows draw whatever `RoleAvatar role="legatus"` draws on `main`.

## Known limits

- Back draws the earlier slide's final picture with a short glide of the
  parts that moved; it does not replay that slide's movement in reverse.
- A token (a task row, a chip) may pass over a quiet part for a moment while
  it travels; no word crosses another word in a final picture.
- The Legatus slides draw `main` as of the design (table 6.3): no answer
  timer, no «Відповіли за вас» rows.
