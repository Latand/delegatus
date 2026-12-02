# Onboarding explainers: the orchestrator and Legatus in the film's language

Status: built, 2026-12-02, in `src/components/onboarding/explainers/` (section
13), on the answers of section 12: both shows embedded, one look with the film,
a stage that follows the page's theme, the product's own Legatus, and an eighth
slide about the deploy. Sections 5, 8.1, 12 and 13 state what was built; the
rest is the design as accepted. Code read at `main` `016bc20c` (2026-12-02,
after #4711); every `file:line` below is from that commit, before the build. This document replaces the
2026-12-01 design of #4699, which offered three presentation variants. It
describes the one show per role that the operator chose, variant 1, rebuilt in
the visual language of the Delegatus film. `prototype/` is the record of the reviewed round (section 11).

## 0. Originating requirement

Source: the operator's answer to the review round of the onboarding diagrams,
given through their terminal on 2026-12-02 at about 10:00 Kyiv time and pinned
to this lane's task. The words stay private; this is a paraphrase.

> Build variant 1, the diagram that assembles itself and ends on the whole
> picture, and rebuild it on the references of the new Delegatus film: the
> same characters, diagrams and motion, so that onboarding and the film look
> like one thing. The orchestrator's show ends on the film's overall map
> (06-orchestrator-map); the Legatus show is built on the film's Legatus
> diagram (03-legat). The other recommended answers stand: about 38 s and
> seven slides for the orchestrator, about 27 s and five for Legatus; each
> plays once by itself (Legatus when opened) and is then paged by hand. The
> shared diagrams live once in the repository, under `public/brand/schemes/`,
> and onboarding refers to them.

The operator's answers to this design's own round, 2026-12-02: build both
shows into onboarding; they and the film read as one thing; in the light theme
the stage is light; Legatus wears the product's face; the orchestrator's show
gets an eighth slide, "It deploys only when you ask", before the closing map.

The requirement this rebuilds, 2026-12-01 (#4699 §0): the onboarding's
orchestrator diagram and Legatus were hard to understand; make both an
animated slide-show that a newcomer pages through, with minimal text, so the
logic of the work reads from the animation.

The lane's brief adds: watch the film first; describe how it draws and moves
things precisely enough for a builder who has not seen it; storyboard both
shows slide by slide with captions in uk and en and a line for a screen
reader; say what is redrawn live and what is embedded as a file, with its
weight; cover the light theme and a 390 px phone; say what changes in the
prototype's engine and player and what stays; where the references and the
operator's other decisions disagree, choose, say why, and ask in the next
round. Product words win over the film's; everything shown must be true on
`main`; the films and their frames stay out of the repository; rendering goes
through the kanban driver at 1440 and 390, light and dark, uk and en.

## 1. Short answer

- **One show per role, variant 1.** Show A, the orchestrator, assembles the
  film's map one part per slide over eight slides and ends on the whole map;
  every part of it appeared on an earlier slide (section 5). Show B, Legatus,
  assembles the film's Legatus diagram over five slides (section 6). Where they
  sit, how they play and how they are paged stay as the operator accepted them
  (sections 9 and 10).
- **The film's story and its moves.** One request, «Додай пошук у магазині» /
  "Add search to the store", becomes two tasks. A task row lifts, rides an arc
  and unfolds into a question. The reviewer types «Лампа» and finds nothing
  until the fix. The tick notices that a report is owed and wakes the
  orchestrator. The task's log becomes the report. The map then stands whole
  (section 4 measures each move).
- **The product's words on the film's drawing.** Board, Builder, Reviewer,
  Tick, «Легат відповідає на форми», «Мерджити, коли ревʼю пройдено»,
  «Потрібні ви», «Звіти»: where the film and the product name a thing
  differently, the product's word is drawn (table 3.4).
- **Drawn live, with one embedded file.** Every word, line, node, paper and
  character is drawn live; the characters are the product's own `RoleAvatar`,
  the same drawings the film rasterised. The one embedded file is
  `public/brand/schemes/<lang>/02-tasks.svg`, 236–281 KB raw and 63–70 KB
  compressed on the wire, cropped to the lamp and chair pictures of the review
  slide (section 7). The repository commits no raster image for the shows.
- **The stage follows the page's theme.** In the dark theme it is the film's
  dark screen; in the light theme it is a light one, in the product's light
  tokens (section 8.1).
- **The phone gets its own map.** Scaled to 334 px, the 1440×660 map would
  draw its names at about 7 px; the phone stage draws the same parts top to
  bottom at full size (section 8.2).
- **Three questions went to the operator's round** and are answered (section
  12): the light stage in the light theme, the product's own Legatus, and the
  deploy slide.

## 2. Earlier answers

`search_transcripts`, project-scoped and then unscoped, in English and
Ukrainian (onboarding film, schemes, light theme, Legatus helmet,
explainers), and `search_memory` found the 2026-12-01 design lane with its
two critic rounds and the review round where the operator chose variant 1
(read with `read_prototype_review`; decided 2026-12-02 08:08 UTC). They found
no earlier decision about a dark picture inside the light theme and no memory
about the film. What this design builds on:

- **#4699** (merged as `30cb023e`, 2026-12-02 02:11 +0200): the placement, the
  player, autoplay, accessibility, and a prototype with an engine, a player
  and a driver block. Its storyboard, its variants 2 and 3 and everything that
  assumed a four-column board go; the rest is carried into sections 9–11.
- **#4690** (merged as `87388dc5`, 2026-12-02 02:47 +0200): Legatus slice 4,
  the Legatus screen with «Запустити Легата» / "Start Legatus" and the
  «Відповіли за вас» tab. It changes what Show B may claim (3.3).
- **#4669** (merged as `1e9d8c01`, 2026-12-01 23:52 +0200): onboarding v2
  slice 4. The Orchestrator step's band, facts, Legatus row and notes stand
  where #4699 found them (3.1).
- **#4726** (open): Legatus in a crested Roman helmet, build plan slice 14a.
  It edits `roleCostumes.ts`, which the shows draw through `RoleAvatar`
  (question 2). Its kanban-driver edit sits near line 40 779, far from the
  prototype block at line 52 635, and `git merge-tree --write-tree` merges it
  with `main` cleanly.
- **#4689** (open): Legatus slice 5, the answer timer backend. GitHub lists this
  folder among its files because it compares with a newer `main`; its merge
  base `1920686f` already holds #4699, and its own diff for
  `docs/design/onboarding-explainers/` is empty.
- **#4722** (open; the landing, built on the operator's second machine): the
  shared set. At its head of 2026-12-02 07:51 UTC it carries the six SVGs per
  language under `docs/design/prototypes/landing-video/assets/{en,uk}/` and
  no WebP files. The agreement to keep one set under
  `public/brand/schemes/{uk,en}/` came after that head, and that set holds the
  SVGs only (7.3).

## 3. What the shows must be true to

### 3.1 The step they live on

| Element | Where | What it is |
|---|---|---|
| Dialog | `OnboardingDialog.tsx:695`, `:697`, `:710`, `:723` | 920×640, 52 px header, 200 px step rail, 60 px footer; the step's body is 672 px wide inside `p-6` |
| Lead | `orchPanel.intro` (`en.ts:4408`, `uk.ts:4366`) | "The orchestrator takes your requests, opens the tasks, runs the agents and reviews, and reports back." It stays above the show |
| Band | `OrchestratorStep.tsx:235-246` | `SeatSchematic` at 160×100 and `line1`–`line3` (`en.ts:6894-6896`); Show A takes their place |
| Facts | `OrchestratorStep.tsx:249-300` | Project and Runs on |
| Legatus frame | `OrchestratorStep.tsx:302-305` | `LegatusRow`: the switch «Легат відповідає на форми» / "Legatus answers forms" (`en.ts:324-330`); Show B opens under it |
| Notes | `OrchestratorStep.tsx:307-316` | the plan and wake note (`costNote`, `en.ts:6904`), permissions, cost |

Below 860 px the facts come first, the notes second and the band third (the
`max-[859px]:order-*` classes). The band's frame is `accent-soft/40` with an
`accent/35` border and a 12 px radius.

### 3.2 The orchestrator's loop (Show A)

| Step | What the product does | Source |
|---|---|---|
| A request | You write in the orchestrator's chat like to a colleague | `docs/guide/orchestrator.md`, "What it does for you" |
| Tasks | Accepted work becomes cards on the board: Inbox, In progress, Waiting, Done | `kanban.status.*` (`en.ts:5599-5602`, `uk.ts:5514-5517`) |
| A decision | A decision it cannot make alone is a form in **Needs you** with a recommended answer per question | the guide, "Decisions reach you as forms"; `decisions.waiting` (`en.ts:2460`) |
| Build | A pipeline on the task, in a worktree of its own | the guide, "chooses the route itself" |
| Review and fix | A read-only reviewer whose fail edge leads to a fix; a fresh reviewer every round | the guide, "Work that needs agents is a pipeline" |
| The tick | Delegatus wakes the orchestrator on its interval and when something is owed: a pipeline event, lanes it launched settling, a message from you | the guide, "It wakes when something is owed"; `seatTick.ts:1434-1442`; `costNote` |
| The report | The **Reports** log beside its chat; pull requests in it are links; Telegram when a bot is connected | `docs/guide/orchestrator.md:170-181` |
| The merge | Off by default: you merge. With **Merge when the review passes** on, Delegatus merges after the required checks | `src/lib/projects/settings.ts:104`; the guide, "Merges follow your setting" |

### 3.3 Legatus on `main` (Show B)

| Build plan slice | On `main` `016bc20c` | Source |
|---|---|---|
| 9, the switch and direct answers | Yes. One installation switch, off by default, owner only. While it is on and the Legatus seat runs, Legatus answers waiting question forms; never variant reviews, native associations, approvals that cannot be skipped, secret requests or a form already decided | `src/lib/operator/settings.ts:168`; `src/lib/prototypeReview/decision.ts:285-296`; `src/lib/mcp/bindings.ts:9090` |
| 3, memory of your answers | Yes. The curator turns your answered forms into rules with the source `decision`; Legatus reads them and otherwise takes the recommendations | `src/lib/memory/roleTypes.ts:109`; `roleSelect.ts:28`; `roles/defaults.ts:274` |
| 4, the Legatus screen | Yes (#4690). The sidebar's «Легат» row, «Запустити Легата», the «Відповіли за вас» tab | `LegatusScreen.tsx:112-120`; `en.ts:2553` |
| 8, the «Answered for you» list | No. The tab always shows "Nobody has answered anything for you yet." | `DecisionColumn.tsx:205-206` |
| 5 and 6, the answer timer | No. Slice 5 is open #4689; slice 6 has not started | — |
| Where an answer shows | The form leaves **Needs you**; its record reads «Відповідь · {time}»; the orchestrator receives the answer as a "Legatus decision" | `decisions.answeredAt` (`uk.ts:2554`); `decision.ts:71-75`, `:379` |

What each Legatus slide draws as the slices land is table 6.3.

**Found on the way.** The Legatus screen's closed disclosure
(`LegatusSeatLines.tsx:120-131`) says "Legatus decides nothing alone: every
form in «Needs you» waits for your answer" (`legatus.autonomy.body`,
`en.ts:2568`) whatever the switch says. With the switch on and the seat
running, Legatus does answer (`decision.ts:285-296`). Show B follows the
server; the screen's sentence needs its own fix, which this stage reports to
the seat.

### 3.4 The film's words and the product's

| Thing | Film en | Film uk | Drawn en | Drawn uk | Product source |
|---|---|---|---|---|---|
| The board | Task board | Дошка завдань | Board | Дошка | `mobile2.menu.board` (`en.ts:5189`, `uk.ts:5122`) |
| The builder | Developer, Development | Розробник, Розробка | Builder | Розробник | `onboarding.agents.role.builder` (`en.ts:7047`, `uk.ts:6957`) |
| The reviewer | Reviewer, Review | Рецензент, Перевірка | Reviewer | Рев'юер | `onboarding.agents.role.reviewer` (`en.ts:7054`, `uk.ts:6964`) |
| The tick | Ticker | Тікер | Tick | Тікер | `seatTick.line` (`en.ts:6491`, `uk.ts:6402`) |
| Legatus's permission | Owner permission | Дозвіл власника | Legatus answers forms | Легат відповідає на форми | `settings.legatus.label` (`en.ts:324`, `uk.ts:324`) |
| The merge switch | Auto-merge | Автоматичне злиття | Merge when the review passes | Мерджити, коли ревʼю пройдено | `projectSettings.mergeOnReview` (`en.ts:1088`, `uk.ts:1080`) |
| Task states | Queued, In progress | У черзі, У роботі | Inbox, In progress | Вхідні, У роботі | `kanban.status.*` |
| The request | Request | Доручення | Request | Запит | the step's lead and `line2` say «запити», «запит» (`uk.ts:4366`, `uk.ts:6805`) |
| The map's title | From request to report | Від доручення до звіту | From request to report | Від запиту до звіту | follows the request |
| Where forms wait | not named | not named | Needs you · 1 | Потрібні ви · 1 | `decisions.waiting` |
| A task that waits on your answer | not drawn | not drawn | Needs your answer | Потрібна ваша відповідь | the card's line, `cardState.you.plain` |
| Where reports go | Project report | Звіт проєкту | Reports | Звіти | `reportLog.title` (`en.ts:1110`, `uk.ts:1102`) |
| The pull request | Pull request, View changes | Запит на злиття, Переглянути зміни | the link "#12" | посилання «#12» | Reports entries link pull requests (the guide) |
| The recommended answer | not drawn | not drawn | recommended | рекомендовано | `proto.q.recommended` |
| Legatus | Legatus | Легат | Legatus | Легат | `legatus.title` (`en.ts:2544`, `uk.ts:2504`) |

The example's own content keeps the film's words: the store «Форма», the
question «Де шукати товар?» / "Search only product names, or descriptions
too?", the options «У назвах» / "Names only" and «У назвах і описах» /
"Names and descriptions", «Лампа» / "Lamp", «Попередній вибір · Шукати в
назвах» / "Previous choice · Search product names", «Пошук готовий» /
"Search is ready". The film and the landing keep their own labels until they
are re-rendered (section 15).

## 4. The film's language

Measured from both cuts (en 80.75 s, uk 80.55 s; 1920×1080 at 60 fps; six
chapters in the files' own metadata). Stills were taken before, during and
after every peak of frame-to-frame change and read beside the captions; the
six diagrams were rendered per language on the stage colour and on white.
The stills are in `$LLV_EVIDENCE_DIR/onboarding-film/film-stills/`, the
diagram renders in `$LLV_EVIDENCE_DIR/onboarding-film/reference-renders/`;
neither enters the repository.

### 4.1 Chapters (en timings)

| Time | Chapter | What happens |
|---|---|---|
| 0.0–11.2 | Project and orchestrator | Title card; a lavender folder "Project · Store" holding a cream sheet `src / catalog`; the orchestrator's disc drops into the folder and a pill "Orchestrator online" appears; a three-item getting-started list ticks |
| 11.2–21.5 | Request and tasks | A dark "Project chat" panel; the request types into its field; the panel becomes "Project board" and two task rows arrive under the request; the store's page stands beside it |
| 21.5–36.6 | Decision and Legatus | The "In progress" row lifts and unfolds into a cream question card; a curve draws to "You · You can answer"; a second to "Legatus · For all your projects"; "Owner permission" switches on; "Previous choice" appears; Legatus picks "Names only"; a mint chip carries the answer back |
| 36.6–57.1 | Development and review | A code panel beside the store's catalog; the developer types; the reviewer types "Lamp"; "No results"; a diff; a new reviewer types the same word; the lamp shows; the step line "Code → Review → Fix → Review" ticks along the bottom of the panel |
| 57.1–68.6 | Ticker | A spiral notebook "Project log: ✓ Review passed, ⏱ Report pending"; "Who will notice the delay?"; a watch "Ticker" slides in beside it, its hand sweeps, a wire runs to the log; the orchestrator below lights up |
| 68.6–80.75 | Report | The log becomes the report; a dark "Pull request" panel; "View changes"; "Auto-merge" off; the report sheet recedes and the map assembles from left to right, then holds for 3 s |

### 4.2 Surfaces and colours

- **Ground.** A violet near-black, #17161D at the centre, with faint
  concentric rings around the frame's centre about 2 % lighter and 24 px apart
  at 1080 p, fading toward the corners.
- **Chrome.** The wordmark top left, a hairline under it, the chapter's name
  top right in muted 12 px, and a segmented progress line along the bottom:
  one segment per chapter, lavender as it passes. The shows carry the
  segmented line as the player's position (9.2); the dialog has its own
  header, and each caption names its slide, so the wordmark and the chapter
  name are not carried.
- **Dark panels.** The chat, the board and the code: a raised dark fill with a
  1 px lighter border, 12 px radius, 24 px padding; rows inside them with
  8 px radius, an icon square and a state line with a dot.
- **Paper.** What the person reads is cream paper: the question, the log, the
  report, the store. Cream fill, ink text, 10 px radius, a second sheet showing
  about 6 px below and to the right in a darker cream, and a soft drop shadow.
  Paper on a dark room is the film's grammar: what is for the person is paper;
  the machine around it is dark.
- **Nodes.** Dark discs with a 1 px border. The person is a cream outline
  icon. The characters fill their discs. The orchestrator's disc sits in a
  watch bezel: 60 minute ticks and a lavender arc over its right third. The
  board is a 12 px rounded square in violet with a cream list icon. The ticker
  is a violet disc with a lavender clock.

The film's colours, read from the SVG files, are the product's dark tokens to
within a few steps, and the stage uses the tokens:

| Film | Value | Product token in the dark theme | Value |
|---|---|---|---|
| Ground | #17161D | `--color-sunken` | #14151b |
| Panels, node discs | #22232D | `--color-raised` | #20232c |
| Lines and accents | #AEA5FF | `--color-accent` | #8f88ff |
| What returns, what passed | #77D59B | `--color-success` | #4fc36f |
| What is owed (⏱) | amber | `--color-warning` | #e0ae45 |
| The plain tick line | #676275 | `--color-muted` | #8b8b98 |
| Labels | #FBEFDE | `--color-brand` | #fbebdd |
| Paper | #F4E7D4 | `--color-brand` | #fbebdd |
| Ink on paper | #282530 | `--color-on-brand` | #262a36 |
| The board and tick fills | #413A66 | `--color-accent-soft` with a 45 % `--color-accent` border | #262347 |

The film's cream is the product's brand cream and its ink the brand ink; the
stage adds no colour of its own.

### 4.3 Type

The film uses a wide geometric display face for titles, questions and
headlines ("Project orchestrator", the question, "Search is ready", "Project
log"), a sans for labels and rows, a monospace for code and paths, and a serif
only inside the store's own page. At 1080 p: chapter titles about 64 px, the
question about 30 px, node names about 28 px, row titles about 20 px,
sub-labels about 16 px.

The shows keep the product's faces (`--font-sans` and `--font-mono`,
`tokens.css:20-22`). On the stage: a paper's headline 15 px semibold, a node's
name 13 px semibold, labels and rows 12 px, pills and sub-labels 11 px. The
display face is deferred (section 15).

### 4.4 Characters

The film's heads are the product's role costumes rasterised at 384 px: the
orchestrator's headset, the builder's hard hat, the reviewer's magnifier and
Legatus's sunglasses with a bow tie are `costumeSvg()` (`roleCostumes.ts`) in
its dark scheme, line for line (rendered side by side in
`reference-renders/film-characters.png` and `product-costumes-dark.png`).
On `main` Legatus wears the neutral costume (`roleCostumes.ts:173`), the agent
with no role. The person is an outline person icon.

### 4.5 Lines

- **Flow.** Lavender, 2 px at 1440 (1.5 px on the stage), round caps; an open
  chevron head about 85 % along the line, short of the target, so the line
  still meets its node.
- **Return.** The same in mint, the head pointing back: the report, the passed
  review, the answer.
- **Optional link.** Lavender dashes, 4 on and 4 off, with a 3 px dot where it
  meets the orchestrator's bezel: Legatus above, the ticker below.
- **Plain link.** 1.5 px muted, no head: the ticker to the board.
- **Curves.** Cubic, level at both ends: board to builder, reviewer to board,
  card to You, card to Legatus.
- **Drawing.** A line draws from its source with a 6 px glowing dot riding its
  tip (lavender, or mint on a return), then the dot rests at the end and
  fades.
- **Failure.** The film marks a failed review with "No results" and the step
  line; the shows draw a fail edge from the reviewer back to the builder in the
  warning tone, the product's "fail edge leads to a fix".

### 4.6 The arc: the card that unfolds (21.0–21.9 s)

1. A press fills the "In progress" row lavender (0.1 s).
2. The row lifts, grows and tilts −3° while the scene behind dims to about
   40 % (0.15 s).
3. It travels up toward the centre along an arc, growing, tilting to −5°, its
   words gone: a blank lavender card (0.2 s).
4. It turns cream, tilts to +3°, and the question's lines fade in from the top
   (0.2 s).
5. It settles upright at full size; the scene behind has gone (0.25 s).

About 0.95 s in all. The card then slides aside and a curve draws from it to
You (1.0 s), and later a second to Legatus.

On the stage the row's box grows into the paper's box by clipping, so the
words never scale: the row's words hold over the first 30 % of the travel and
are gone by 40 %, and the paper's lines fade in over the last 30 %, 60 ms apart from the top. The
tilt runs −3°, −5°, +2°, 0°. The arc is a quadratic path whose apex sits
40 px (wide stage) or 28 px (narrow) above the straight line between the two
boxes' centres. The map behind goes quiet (4.9) and stays readable. 950 ms;
folding back takes 400 ms along the same arc. The blank card is the film's
lavender on the dark stage and a pale lavender with its word in ink on the
light one, in both shows: solid accent would be the loudest thing in the step.

### 4.7 The log that becomes the report (68.2–69.3 s)

1. The log's "⏱ Report pending" turns into "✓ Report sent" (0.2 s).
2. The watch and the log dim; the log's words and spiral rings fade, leaving a
   blank cream sheet tilted −3° (0.2 s).
3. The sheet straightens into the report: "Project report", a merge icon, the
   headline "Search is ready", "✓ Review and checks passed", and a footer with
   the Auto-merge switch off (0.3 s).
4. A mint line draws from the orchestrator to the report, its dot riding the
   tip (0.25 s); "View changes" fades in last (0.1 s).

About 1.05 s. The shows run the same four steps with their own words (A6).

### 4.8 The map assembling (76.4–77.8 s)

The last report sheet tilts and fades. The title appears, You and the
orchestrator fade in and their two arrows draw; the board's square arrives
from where the report was; Legatus and the ticker fade in above and below the
orchestrator; the builder and the reviewer appear; the curves draw. About
1.4 s from the first node to the last line, left to right, then a 3 s hold.

### 4.9 Cuts, typing, easing, receding

- **Chapter cuts** are an iris: a circle grows from an object in the old scene
  (the orchestrator's disc, the lamp) and reveals the next, in 0.3 s. The map
  stays on stage through each show, so there are no cuts; the iris is reused
  once, for the watch opening out of the tick node (A5).
- **Typing** runs at about 45 ms a character; the shows use 35 ms.
- **Easing.** The film eases out softly; the shows use the product's
  `--ease-standard` (`tokens.css:224`).
- **Receding.** The film dims what it leaves to about 40 %. On the stage,
  earlier parts go quiet at 0.8 opacity, the level #4699's critic found still
  keeps strokes at 3:1, because the map behind a paper must stay legible.

## 5. Show A: how the orchestrator works

Eight slides, about 44 s when it plays by itself. The story is the film's:
one request, two tasks, one question, one defect. The token is the task
«Пошук у каталозі» / "Search in the catalog": a row that unfolds into the
question, rides the arcs to the builder and the reviewer, unfolds into the log
and becomes the report.

### 5.1 The map's parts

| Id | Part | Label en / uk | Slide |
|---|---|---|---|
| `you` | the person's disc | You / Ви | A1 |
| `orch` | the orchestrator in its bezel | Orchestrator / Оркестратор | A1 |
| `request` | You → orchestrator, lavender | Request / Запит | A1 |
| `orch-board` | orchestrator → board, lavender | — | A1 |
| `board` | the board's square | Board / Дошка | A1 |
| `legatus` | Legatus's disc | Legatus / Легат | A2 |
| `legatus-link` | Legatus ⇢ orchestrator, dashed | — | A2 |
| `board-builder` | curve, lavender | — | A3 |
| `builder` | the builder's disc | Builder / Розробник | A3 |
| `builder-reviewer` | lavender | — | A4 |
| `reviewer` | the reviewer's disc | Reviewer / Рев'юер | A4 |
| `reviewer-board` | curve, mint | — | A4 |
| `tick` | the tick's disc | Tick / Тікер | A5 |
| `tick-link` | tick ⇢ orchestrator, dashed | — | A5 |
| `tick-board` | plain line | — | A5 |
| `report` | orchestrator → You, mint | Report / Звіт | A6 |

Sixteen parts: seven nodes and nine lines, the parts of 06-orchestrator-map.
A7 and A8 add none.

### 5.2 Geometry

Starting positions at stage pixels (centres); the driver's readings decide the
final label offsets.

| Part | Wide stage, band width × 232 (646 at 1440) | Narrow stage, 334 × 472 |
|---|---|---|
| You | (44, 108), disc 40, name below | (44, 96), disc 40, name below |
| Orchestrator | (190, 108), disc 44 in a 56 bezel, name below and left of the dashed line | (167, 96), the same, name below |
| Legatus | (190, 28), disc 32, name to the right | (290, 34), disc 32, name below |
| Tick | (190, 204), disc 32, name to the right, in the weight of every other name | (290, 158), disc 32, name to the left, the same weight |
| Board | (356, 108), square 48, name below | (167, 230), square 48, name to the left |
| Builder | (566, 44), disc 40, name above | (64, 322), disc 40, name below |
| Reviewer | (566, 172), disc 40, name below | (270, 322), disc 40, name below |
| Request, Report | between You and the orchestrator, 18 px apart, labels above and below them | the same, 15 px apart, each label over its line's tail, at least 3 px from the head |

The wide map reads left to right as 06 does. The narrow map turns the flow
downward: You and the orchestrator on top, Legatus and the tick to the
orchestrator's right with their dashed links, the board under the
orchestrator, and the builder and the reviewer side by side at the bottom with
the reviewer's mint curve rising back to the board.

**Papers** open over the quiet map in the part of the stage whose map parts
have not appeared yet or are not the slide's actors, and never cover the
slide's actors or their names. A paper that covers a quiet character covers
its name too: on the wide stage the builder's name leaves with its disc under
the log (A5) and the report (A6), and so do the builder's and the reviewer's
lines, whose ends would stick out between the watch, the log and the reviewer.
They fade back in on A7. Wide: the right third (x 406–630) for the
question, the log and the report, which keeps their shadows off the stage's
edge; the catalog opens beside the reviewer in the band under the board
(x 194–524, y 156–226), and the reviewer's mint curve leaves the reviewer's
upper left so it runs above that band. Narrow: the question and the report in
the middle band (y 189–379); the catalog (x 70–322, y 380–464) and the log
(x 12–322, y 372–466) in the lower band under the builder and the reviewer,
which the narrow stage adds for them, so You, the orchestrator and Legatus
stay uncovered on A4. Every paper is fitted to its content: a question paper
is 132 px with a one-line title and 19 px taller for each further line. The
report is as tall as what it covers (196 px wide stage, 190 px narrow), so its
lines spread over the sheet and the merge switch stands at its foot.

**Tokens** that are no map part: the request bubble (A1), the task rows (A1–A6,
docked between slides above the board and left of its centre on the wide
stage, at x 222–398, and left of the board on the narrow one, 4 px apart; a
reviewed row's ✓ follows its column word, clear of a long title), the
**Needs you · 1** chip under You
(A2, only while the question waits), the **Reports** chip in its place (A6), the branch chip (A3), the watch
(A5) and the papers; on A7 the merged change, the message, the server and the
line to it. A8 has none of them: A7's leave as A8 starts, so the closing map is
the sum of the parts A1–A6 added.

### 5.3 Slides

Each slide names the parts it adds, what moves and when (milliseconds from the
slide's start), what stays from the slide before, the caption and the line a
screen reader hears. Earlier parts are quiet while a slide plays and keep
their words at full tone (4.9).

#### A1. You ask

- **Adds:** `you`, `orch`, `request`, `orch-board`, `board`.
- **Moves:** 0 You fades in and rises 8 px into place (200 ms); 150 the
  orchestrator does the same. 300 a composer bubble (a raised dark pill, 12 px
  text, a lavender send disc at its right end) appears above the Request
  arrow's start, and the request types into it (35 ms a character, about
  0.8 s). 1150 the Request arrow draws with its dot (400 ms) under the bubble,
  which stays: the slide's final picture names what was asked. 1650 the bezel's arc sweeps once round (500 ms): the orchestrator
  has taken the request. 1900 the orchestrator → board arrow draws (300 ms)
  and the board rises (200 ms). 2150 two task rows leave the orchestrator along
  that arrow, 120 ms apart, and dock beside the board (400 ms each): «Поле
  пошуку · Вхідні» with a muted ring and «Пошук у каталозі · У роботі» with an
  accent dot. About 2.6 s.
- **Final picture:** the bubble «Додай пошук у магазині» / "Add search to the
  store" over the Request arrow, the orchestrator, the board and its two rows.
- **Stays:** it is the first slide and starts from an empty stage.
- **Caption:** uk «Ви пишете запит, а оркестратор розкладає його на задачі.» ·
  en "You write a request; the orchestrator makes it into tasks."
- **Screen reader:** uk «Ви пишете оркестратору: «Додай пошук у магазині». Він
  розкладає запит на дві задачі на дошці: «Поле пошуку» у «Вхідних» і «Пошук у
  каталозі» в роботі.» · en "You write to the orchestrator: Add search to the
  store. It splits the request into two tasks on the board: Add a search field,
  in Inbox, and Search in the catalog, in progress."

#### A2. A question, for you or for Legatus

- **Adds:** `legatus`, `legatus-link`.
- **Moves:** 0 the «У роботі» row fills with the accent tint (120 ms) and the
  map goes quiet (300 ms). 120 the row unfolds into the question paper along
  the arc (4.6, 950 ms): header «Запитання від оркестратора» with a message
  icon, a rule, «Де шукати товар?», then «У назвах» with the «рекомендовано»
  pill and «У назвах і описах». 1100 a curve draws from the paper to You with
  its dot (400 ms), and the chip «Потрібні ви · 1» pops under You's name
  (160 ms). 1500 Legatus fades in above the orchestrator (200 ms), its dashed
  link draws down to the bezel (400 ms), and a dashed curve draws from the
  paper to Legatus (400 ms): dashed, because Legatus answers only if you allow
  it. 2300 you answer: «У назвах» takes the accent tint and its radio becomes
  your mark (200 ms); the chip leaves (160 ms): nobody needs you now. 2600 a mint pulse runs
  from You back to the paper (400 ms). About 3.0 s.
- **Stays:** the five parts of A1, quiet. The bubble and the «Поле пошуку»
  row fade (200 ms): the question's curves cross where the row docks.
- **Final picture:** the paper answered by you and both curves.
- **Caption:** uk «Оркестратор питає вас або, з вашого дозволу, Легата.» · en
  "The orchestrator asks you, or Legatus if you allow it."
- **Screen reader:** uk «Роботі потрібне рішення: шукати лише в назвах товарів
  чи й в описах? Оркестратор питає вас у «Потрібні ви» з рекомендованою
  відповіддю, і ви обираєте «У назвах». З вашого дозволу на такі питання
  відповідає Легат; про це розповідає «Як працює Легат».» · en "The work needs a
  decision: search only product names, or descriptions too? The orchestrator
  asks you in Needs you, with a recommended answer, and you choose Names only.
  If you allow it, Legatus answers such questions for you; How Legatus works
  explains it."

#### A3. One agent builds it

- **Adds:** `board-builder`, `builder`.
- **Moves:** 0 the paper folds back along its arc into the row beside the
  board (400 ms); the «Поле пошуку» row returns. 400 the board → builder curve draws with its dot (400 ms); 600 the
  builder rises at its end (200 ms). 800 the row rides the curve to the builder
  (600 ms) and docks under it. 1400 a branch chip slides out of the row: a
  branch icon and «гілка search» / "search branch" in 11 px mono (200 ms).
  1600 the builder's hard hat bobs twice (2 × 200 ms): the work. About 2.0 s.
- **Stays:** everything from A2 except the paper and its curves; Legatus and
  its link go quiet.
- **Caption:** uk «Один агент робить задачу в окремій копії коду.» · en "One
  agent works on the task in its own copy of the code." The caption names the
  task, a thing the person saw on A1, so it reads without A2's caption.
- **Screen reader:** uk «Розробник бере задачу й додає пошук в окремій копії
  коду, на власній гілці.» · en "A builder takes the task and adds search in a
  separate copy of the code, on a branch of its own."

#### A4. Another tries it like a shopper

- **Adds:** `builder-reviewer`, `reviewer`, `reviewer-board`.
- **Moves:** 0 the builder → reviewer line draws (400 ms); 200 the reviewer
  rises (200 ms). 400 the row rides to the reviewer (400 ms) and unfolds into
  the catalog paper beside it (600 ms), in the band under the board: the lamp
  and the chair pictures on its left (7.2); «Каталог» / "Catalog" and a search
  field with a magnifier on the right, with the result line under them. 1000 «Лампа» types into the
  field, capital Л first (5 × 45 ms). 1300 the pictures dim to 0.3 and the line
  «✕ Немає результатів» / "✕ No results" shows in the warning tone (200 ms).
  1500 a fail edge draws from the reviewer back to the builder in the warning
  tone, labelled «виправити» / "fix", carrying a ✕ (400 ms); on the narrow
  stage the label sits over the ✕, between the edge and the builder → reviewer
  line, and touches neither. 1950 the
  builder's hat bobs (300 ms) and a pulse returns along the builder → reviewer
  line (400 ms). 2650 the reviewer's disc crossfades to a fresh one (200 ms);
  its name gains «новий» / "new" for 1 s. 2900 «Лампа» types again. 3200 the
  lamp's picture returns alone at full tone, the chair's leaves, «✕ Немає
  результатів» is struck through and stays, and «✓ 1 товар» / "✓ 1 product"
  shows beside it (or under it on the narrow stage) in success (200 ms); the
  fail edge fades (300 ms). 3500 the row, now with a ✓, rides the mint
  reviewer → board curve back to its place beside the board (600 ms); the
  catalog paper stays open. About 4.1 s.
- **Stays:** A3's parts, quiet; the branch chip folds into the row.
- **Final picture:** the catalog paper beside the reviewer, showing the failed
  try struck through above or before the passed one and the found lamp; the
  row with ✓ beside the board; the fail edge gone. You, the orchestrator and
  Legatus stay uncovered.
- **Caption:** uk «Інший агент перевіряє, як покупець, доки все не запрацює.» ·
  en "Another agent tests it like a shopper until it passes."
- **Screen reader:** uk «Рев'юер перевіряє пошук як покупець: вводить «Лампа» з
  великої літери й нічого не знаходить. Розробник виправляє пошук, новий
  рев'юер вводить те саме слово, і лампа знаходиться. Задача повертається на
  дошку перевіреною.» · en "A reviewer tries the search like a shopper: it
  types Lamp with a capital L and finds nothing. The builder fixes the search,
  a new reviewer types the same word, and the lamp shows up. The task goes back
  to the board, reviewed."

#### A5. The tick notices

- **Adds:** `tick`, `tick-link`, `tick-board`.
- **Moves:** 0 the catalog paper folds into the row's ✓ (300 ms). 300 the tick
  rises at its place (200 ms); 500 its dashed link to the orchestrator and its
  plain line to the board draw (400 ms each). 900 the row unfolds into the log
  paper (700 ms): four spiral rings along its left edge, the task's title
  «Пошук у каталозі», «✓ Ревʼю пройдено» in success and «⏱ Звіту ще немає» /
  "⏱ No report yet" in the warning tone. 1600 the watch opens out of the tick
  as an iris (a circle growing from the tick's disc to 80 px at its place
  beside the log, 300 ms): a dark dial, a steel bezel ring with 60 minute
  ticks, twelve cream hour bars and a lavender hand. It carries no word: the
  tick's own name stays the only «Тікер» / "Tick" on the stage. A thin muted
  wire draws from the watch to the log (200 ms). On the wide stage the log
  covers the builder, and from 900 the builder's name and the lines of the
  builder and the reviewer fade with it (160 and 300 ms).
  1900 the hand sweeps 180° (600 ms) while a pulse runs the plain line from the
  tick to the board (400 ms): a check. The log's ⏱ line blinks once (200 ms).
  2500 a pulse runs the dashed link from the tick up to the orchestrator
  (300 ms); the bezel's arc sweeps (400 ms) and the orchestrator's disc gains a
  soft accent halo: it is awake. About 3.0 s.
- **Stays:** A4's parts, quiet; the row is now the log. On the narrow stage
  the log opens in the lower band with the watch at its left edge, and the
  builder and the reviewer stay in view above it.
- **Final picture:** the watch open, its hand at four o'clock, the log open,
  the orchestrator's halo.
- **Caption:** uk «Тікер бачить, що час звітувати, і будить оркестратора.» · en
  "The tick sees a report is due and wakes the orchestrator."
- **Screen reader:** uk «Рев'ю пройдено, а звіту ще немає. Тікер час від часу
  перевіряє проєкт: бачить, що час звітувати, і будить оркестратора.» · en "The
  review passed, and no report has gone out yet. The tick checks the project
  from time to time; it sees that a report is due and wakes the orchestrator."

#### A6. The report, and the merge stays yours

- **Adds:** `report`.
- **Moves:** 0 the watch closes back into the tick (an iris, 250 ms). 250 the
  log becomes the report (4.7): «⏱ Звіту ще немає» turns into «✓ Звіт
  надіслано» (200 ms); 450 the log's words and rings fade and the blank sheet
  tilts −3° (200 ms); 650 it straightens into the report (300 ms): a header
  «Звіти» with the orchestrator's 16 px head, the headline «Пошук готовий» /
  "Search is ready", «✓ Рев'ю та перевірки пройдено» / "✓ Review and checks
  passed", and a footer with a drawn switch, off, beside «Мерджити, коли ревʼю
  пройдено». 950 the Report arrow draws from the orchestrator to You with its
  mint dot (400 ms), its label «Звіт» fades in, and the chip «Звіти» lights
  under You (160 ms). 1500 the pull request's link «#12» fades in last
  (100 ms). 1700 an accent ring pulses twice round the drawn merge switch
  (2 × 300 ms); it stays off. About 2.4 s.
- **Stays:** A5's parts, quiet; the halo fades. On the wide stage the report
  covers the builder and the reviewer, and neither name shows without its disc.
- **Caption:** uk «Ви отримуєте звіт і самі вирішуєте, коли мерджити.» · en "You
  get the report and decide when to merge."
- **Screen reader:** uk «Оркестратор надсилає вам звіт: пошук готовий, рев'ю й
  перевірки пройдено, є посилання на пул-реквест. Коли мерджити, вирішуєте ви;
  якщо увімкнено «Мерджити, коли ревʼю пройдено», Delegatus мерджить сам після
  зелених перевірок.» · en "The orchestrator sends you a report: search is
  ready, review and checks passed, with a link to the pull request. You decide
  when to merge it; with Merge when the review passes switched on, Delegatus
  merges it after green checks."

#### A7. It deploys only when you ask

- **Adds:** nothing to the map. What it draws is tokens: the server, the line to
  it, the merged change and your message.
- **Moves:** 0 the report folds into the «Звіти» chip (400 ms) and the chip
  fades; its pull request lifts out of it as the chip «✓ Пошук змерджено» /
  "✓ Search merged" and lies down beside the orchestrator (500 ms). 500 the server
  rises (200 ms): a square like the board's, with a server icon, named «Сервер»
  / "Server", and no line leads to it: the change waits. 750 a composer bubble
  opens over the Request arrow and «Задеплой пошук» / "Deploy the search" types
  into it (35 ms a character). 1350 a pulse runs the Request arrow (350 ms).
  1650 the bezel's arc sweeps once round (500 ms): the orchestrator has taken
  the request. 2000 only then the lavender line draws from the orchestrator to
  the server with its dot (400 ms), and from 2100 the change rides it into the
  server. 2500 the server's own line shows «✓ Пошук працює» / "✓ Search is live" in
  success (160 ms). The request, the waiting change and the server's line name
  one thing; the number stays on A6, where it is the pull request's link. About 2.7 s.
- **Where.** On the wide stage the server stands at (356, 30), over the board,
  where the rows docked, with its name and line to its right; on the narrow
  stage at (56, 198), left of the board, with both below it. The «Поле пошуку»
  row steps aside.
- **Stays:** the whole map, quiet except You, the Request arrow and the
  orchestrator.
- **Final picture:** the bubble, the Request arrow, the orchestrator, the line
  to the server, and the server with the change live.
- **Caption:** uk «Деплоїть лише на ваше прохання.» · en "It deploys only when
  you ask."
- **Screen reader:** uk «Зміни змерджено, і вони чекають. Ви пишете: «Задеплой
  пошук». Лише тоді оркестратор передає їх на сервер.» · en "The change is
  merged and waits. You write: Deploy the search. Only then does the
  orchestrator hand the change to the server."

#### A8. From request to report

- **Adds:** nothing. Every one of the sixteen parts is already on stage.
- **Moves:** 0 the bubble, the server and its line fade (300 ms). 500 every part returns to
  full tone in the flow's order, 70 ms apart: You, Request, the orchestrator,
  the arrow to the board, the board, the curve to the builder, the builder, the
  line to the reviewer, the reviewer, the curve back, Legatus and its link, the
  tick, its link and its line, Report (about 1.1 s). 900 one lavender dot runs
  the story once (1.6 s): Request → board → builder → reviewer → back to the
  board → along the plain line to the tick → up the dashed link to the
  orchestrator → Report, where it turns mint and rests on You. About 2.5 s.
- **Stays:** every part. The final picture is 06-orchestrator-map in the
  product's words, without its title, which is this slide's caption.
- **Caption:** uk «Від запиту до звіту.» · en "From request to report."
- **Screen reader:** uk «Увесь шлях: ви надсилаєте запит оркестратору; він
  ставить задачі на дошку; розробник робить, а рев'юер перевіряє, доки все не
  запрацює; тікер будить оркестратора, коли щось треба зробити; з вашого
  дозволу на питання відповідає Легат; оркестратор звітує вам.» · en "The whole
  path: you send a request to the orchestrator; it puts tasks on the board; a
  builder builds and a reviewer checks until it passes; the tick wakes the
  orchestrator when something is due; Legatus answers questions for you if you
  allow it; the orchestrator reports back to you."

### 5.4 Timing

| Slide | Movement | Hold while playing by itself | Ends at |
|---|---|---|---|
| A1 | 2.6 s | 3.0 s | 5.6 s |
| A2 | 3.0 s | 3.0 s | 11.6 s |
| A3 | 2.0 s | 3.0 s | 16.6 s |
| A4 | 4.6 s | 3.0 s | 24.2 s |
| A5 | 3.0 s | 3.0 s | 30.2 s |
| A6 | 2.4 s | 3.0 s | 35.6 s |
| A7 | 2.7 s | 3.0 s | 41.3 s |
| A8 | 2.5 s | stays | 43.8 s |

The hold starts when a slide's last movement settles, as the player does
today. A4 is the longest because it carries the film's longest chapter; its
4.6 s include the 0.6 s in which the catalog unfolds before «Лампа» types.

## 6. Show B: how Legatus works

Five slides, about 25 s with the read of the last one (table 6.4). The basis is
03-legat: the question paper on one side, You and Legatus on the other, the
previous choice between them, the answer returning in mint, and the switch
under them. The token is the question paper.

### 6.1 Parts and geometry

| Part | Wide stage, band width × 256 | Narrow stage, 334 × 432 |
|---|---|---|
| Question paper | x 16–266 from y 18, fitted to its content (132 px with a one-line title, 19 px more per line), with its second sheet | x 12–322 from y 54, fitted the same way |
| The task's row | the product's task row «Пошук у каталозі» under the paper at y 210, x 16–266, its line «Потрібна ваша відповідь» / "Needs your answer" (the card's own words, `cardState.you.plain`) with a warning dot while the question waits, «У роботі» / "In progress" with the accent dot while it runs | the same row on top, x 12–212, y 30 |
| You | (440, 52), disc 44; name and «Можете відповісти» / "You can answer" to the right | (60, 270), disc 40; name and sub-label below |
| Legatus | (440, 168), disc 44; name and «Для всіх ваших проєктів» / "For all your projects" to the right | (274, 270), disc 40; name and sub-label below, wrapped at 120 px |
| Previous choice | x 432–608, y 92–128 | between You and Legatus, y 245–291 |
| The answer's return | a mint curve from Legatus to the chip on the paper's lower right corner | a mint curve from Legatus up to the same corner |
| The orchestrator (B4) | (330, 68) in its bezel, name below, a mint line from the record to it | (167, 196), name to the right, a mint line down from the record |
| The switch | the product's switch drawn, with «Легат відповідає на форми», at y 238 | full width at y 412 |

The wide stage is 24 px taller than Show A's because 03's switch row sits
under the actors.

### 6.2 Slides

#### B1. While you are away

- **Moves:** 0 the task's row «Пошук у каталозі · У роботі» fades in at its
  place (200 ms). 200 the question paper unfolds out of it (950 ms), the same
  paper as A2; the row stays. 1150 You fade in, away: an outline in the muted
  tone with a small moon badge (200 ms); the curve to You draws (400 ms) and
  the chip «Потрібні ви · 1» pops beside You's name. 2050 the paper's header
  gains the wait's age in the product's short format, counting 1 h, 2 h, 4 h
  (3 × 200 ms), and the row's line turns to «Потрібна ваша відповідь» with a
  warning dot: the work stands. About 2.8 s.
- **Caption:** uk «Поки вас немає, питання чекає, і робота стоїть.» · en "While
  you're away, a question waits and the work stands."
- **Screen reader:** uk «Уночі оркестратор вас про щось питає. Вас немає,
  питання годинами чекає в «Потрібні ви», і задача стоїть.» · en "At night the
  orchestrator asks you something. You are away, the question waits in Needs
  you for hours, and that task stands still."

#### B2. Legatus, for all your projects

- **Moves:** 0 Legatus fades in at its place (200 ms) with its name and
  sub-label. 200 a dashed curve draws from the paper to Legatus (400 ms). 600
  the drawn switch appears with «Легат відповідає на форми», off (200 ms), and
  a highlight ring passes round it once (300 ms). About 1.1 s.
- **Stays:** B1's picture, quiet.
- **Caption:** uk «Легат — помічник для всіх ваших проєктів, типово вимкнений.»
  · en "Legatus: a helper for all your projects, off by default."
- **Screen reader:** uk «Легат — один агент для оркестраторів усіх ваших
  проєктів. Його запускають на власному екрані в бічній панелі. Перемикач
  «Легат відповідає на форми» дозволяє йому відповідати за вас; типово він
  вимкнений.» · en "Legatus is one agent for the orchestrators of all your
  projects. You start it on its own screen in the sidebar. The switch Legatus
  answers forms lets it answer for you; it is off by default."

#### B3. Switched on, it answers as you would

- **Moves:** 0 the switch slides on (200 ms). 200 the curve to Legatus turns
  solid lavender (400 ms). 600 the previous-choice box rises between the curves
  (200 ms): a clock icon, «Попередній вибір» in 11 px muted, «Шукати в назвах»
  in 12 px semibold. 900 a pulse runs from the box to Legatus (300 ms). 1200
  Legatus picks: «У назвах» takes the accent tint and its radio becomes
  Legatus's 14 px head (200 ms); the chip leaves: the question no longer
  waits for you. 1500 the mint return
  draws from Legatus to the paper with its dot (400 ms) and the chip «✓ У
  назвах» / "✓ Names only", the option's own words, settles on the paper's
  corner (200 ms). 2100 the row's line turns back to «У роботі». About 2.4 s.
- **Stays:** B2's picture; You stay away.
- **Caption:** uk «Увімкнений, він відповідає, спираючись на ваші рішення.» · en
  "Switched on, it answers based on your past choices."
- **Screen reader:** uk «Коли перемикач увімкнено, Легат відповідає на
  питання, яке чекало на вас. Він спирається на правила з ваших попередніх
  відповідей, а без них бере рекомендований варіант. Форма, на яку можете
  відповісти лише ви, наприклад вибір між макетами, чекає на вас.» · en "With
  the switch on, Legatus answers a question that waited for you. It draws on
  rules learned from your earlier answers, and otherwise takes the recommended
  option. A form only you can answer, such as a choice between designs, keeps
  waiting for you."

#### B4. The work goes on

- **Moves:** 0 the paper folds up into the product's answered record (400 ms):
  «Відповідь · 03:12», the question, and «У назвах» signed with Legatus's
  head. 400 the orchestrator fades in beside the record in its bezel, named
  «Оркестратор» (200 ms). 600 a mint line draws from the record to it (300 ms)
  while the chip, with Legatus's 14 px head as its sender, travels into the
  orchestrator and is gone (400 ms): the orchestrator learns Legatus answered.
  The answer shows once, on the record. The row reads «У роботі»; the
  previous-choice box and the return curve fade (300 ms). About 2.0 s.
- **Final picture:** the record, the named orchestrator with the mint line
  into it, the row in progress; You away, Legatus, the switch on.
- **Stays:** You (away), Legatus, the switch on.
- **Caption:** uk «Робота йде далі; оркестратор знає, що відповів Легат.» · en
  "The work goes on; the orchestrator knows Legatus answered."
- **Screen reader:** uk «Задача знову працює. Відповідь лишається записом у
  колонці рішень, а оркестратор отримує її як рішення Легата.» · en "The task
  runs again. The answer stays as a record in the decisions column, and the
  orchestrator receives it as Legatus's decision."

#### B5. Your word is final

- **Moves:** 0 you come back: the disc fills and the moon leaves (300 ms); the
  record fades. 300 the task's row raises a new question: a paper unfolds out
  of it (700 ms), «Показувати ціни в результатах?» / "Show prices in the
  results?", «Так» / "Yes" with «рекомендовано», and «Ні» / "No"; the row
  reads «Потрібна ваша відповідь». 1000 the curve to You draws (300 ms). 1150
  Legatus's dashed curve draws toward the paper and ends in a bar short of it.
  1300 you answer first: «Так» takes the tint and your mark (200 ms) and a
  mint dot runs from You to the paper (300 ms); Legatus's bar stays: the
  question is yours. 1500 the row turns to «У роботі». 1700 you slide the
  switch off (200 ms). 1900 Legatus turns to a muted outline (200 ms). About
  2.1 s.
- **Final picture:** the new paper answered with your mark, Legatus's dashed
  curve stopped by its bar short of the paper (your answer came first), You
  awake, the switch off and Legatus off (Legatus can be switched off any
  time), which is where the real switch under the show stands by default.
- **Caption:** uk «Ваша відповідь перша, а Легата можна будь-коли вимкнути.» ·
  en "Your answer comes first; switch Legatus off any time."
- **Screen reader:** uk «Задача ставить нове питання, і ви відповідаєте
  першими: воно лишається вашим, Легат його не чіпає. Легата можна вимкнути
  будь-коли, і тоді кожна форма знову чекає на вас.» · en "The task asks a new
  question, and you answer it first: it stays yours, and Legatus leaves it. You
  can switch Legatus off at any time, and every form waits for you again."

### 6.3 What each slide draws as Legatus lands

| Slide | On `main` `016bc20c` | Once the slice lands |
|---|---|---|
| B2 | «Запустити Легата» exists on the Legatus screen (slice 4); the screen-reader line names where | — |
| B3 | No timer | Slice 6: a ring on the paper's header empties before Legatus answers (1.0 s), in the timer's own tones |
| B4 | The answered record and the orchestrator receiving Legatus's decision | Slice 8: the record folds into a row of «Відповіли за вас» signed by Legatus |
| B5 | Two beats: answer first, switch off | Slice 8: a middle beat, «Змінити» on a Legatus row, the row's signer turning from Legatus to You |

The build lane reads `main` when it starts and takes the matching column.

### 6.4 Timing

| Slide | Movement | Hold while playing by itself | Ends at |
|---|---|---|---|
| B1 | 2.8 s | 3.0 s | 5.8 s |
| B2 | 1.1 s | 3.0 s | 9.9 s |
| B3 | 2.4 s | 3.0 s | 15.3 s |
| B4 | 2.0 s | 3.0 s | 20.3 s |
| B5 | 2.1 s | stays | 22.4 s |

With about 3 s to read the last slide the show takes about 25 s, two seconds
under the 27 s the operator accepted for the 2026-12-01 storyboard. Slice 6's
timer ring adds 1.0 s to B3 once it lands.

## 7. What is drawn live and what is embedded

### 7.1 Drawn live

| Element | Why live |
|---|---|
| Every word: captions, names, sub-labels, chips, paper text, the typed request and «Лампа» | It carries product words in two languages and a screen reader reads it; the SVG files draw their words as outlines |
| Every line, its dot and its pulse | It draws, pulses and goes quiet |
| Node discs, the bezel, the board's square, the tick's disc | They rise, sweep, glow and go quiet |
| Characters | `RoleAvatar`, the product's vector drawing; the page's theme gives it its drawing (`roleAvatarDarkCss.ts:23`), and it follows #4726 when that lands. No bytes added: the drawings are data URIs already in the bundle |
| Papers: question, catalog field, log, report, answered record | They unfold, fold and change their text |
| The watch | Its hand sweeps; it carries no word, so the tick's own name stays the one «Тікер» / "Tick" on the stage. The film's watch is an 870×870 raster with its label burned in (en "Ticker", where the product says Tick), 436 KB inside each language's 05-ticker.svg |
| The switch's knob | The product's switch (`MergeOnReviewRow.tsx`) draws its on knob in the card surface; the dark theme repaints `.bg-brand` with the accent, so a cream knob would vanish into the track |
| The switch | The product's switch, drawn, labelled with the product's string |
| The ground's rings | A CSS `repeating-radial-gradient` at about 2 % over `--color-sunken` |

### 7.2 Embedded

One file: `/brand/schemes/<lang>/02-tasks.svg` (viewBox 1440×660; en
280 557 B raw and 69 965 B under `gzip -9`, uk 235 671 B and 62 841 B), shown
on A4's catalog paper as two crops through CSS `background-image` with
`background-size` and `background-position`. The crops are vector, so they
stay crisp at any size and density:

| Crop | Source rectangle | On the wide stage | On the narrow stage |
|---|---|---|---|
| The table lamp | x 745, y 253, 356 × 246 | 62 × 43 | 84 × 58 |
| The chair | x 1115, y 253, 235 × 246 | 41 × 43 | 55 × 58 |

The crops hold no words and are the same in both languages (PSNR 50 dB
between the uk and en crops of the rendered diagrams); the show loads the
file of the shown language.
It loads when the player first draws A3, so A4 finds it in the cache; the
step's first paint fetches nothing. Under reduced motion it loads when A4 is
shown. If it fails to load, the tiles keep their tone fills (the lamp tile's
mauve, the chair tile's sage, sampled from the crops) and the story still
reads from the field and the result line.

**Why the SVG and not a WebP.** The repository's hosted privacy check refuses
a new raster image unless a generator that already exists on `main` produces
it, and the film's originals have none. The shared folder therefore holds the
SVGs only, the shows read the SVG, and this lane commits no image at all. The
wire weight stays close to the 53 KB WebP the first draft of this section
used: the SVG compresses to 63–70 KB.

### 7.3 The shared set

The shared folder `public/brand/schemes/{uk,en}/` holds the six SVGs; the
film's WebP renders stay with the references, outside the repository.

| File | en SVG | uk SVG | Used by the shows |
|---|---|---|---|
| 01-project | 158 462 | 131 662 | no |
| 02-tasks | 280 557 | 235 671 | the SVG, two crops on A4 |
| 03-legat | 215 060 | 153 742 | the basis of Show B, redrawn |
| 04-review | 384 951 | 312 581 | the review's story, redrawn |
| 05-ticker | 718 816 | 698 447 | the watch and log, redrawn |
| 06-orchestrator-map | 230 956 | 220 639 | Show A's map, redrawn |

Bytes. Every SVG embeds its characters as 384 px PNGs (20–28 KB each) and
05-ticker its watch as an 870 px PNG. Shown at stage size the files fail
three ways: their words are outlines, which carry nothing for a screen reader
and cannot take the product's strings; scaled to 646 px the map's Request and
Report labels fall to about 7.6 px and at 334 px its names to about 7 px
(8.2); and their cream labels and pale lines disappear on a light ground
(section 8.1).

**Dependency.** The shows need `02-tasks.svg` at
`public/brand/schemes/{uk,en}/`, which the landing's #4722 adds; its head of
2026-12-02 07:51 UTC still keeps the SVGs under
`docs/design/prototypes/landing-video/assets/`. The readings in 11.4 record
which file and how many bytes loaded. Until #4722 lands, the prototype's
renders copy the reference SVGs into the scratch export's
`public/brand/schemes/` and never commit them.

## 8. The light theme and the phone

### 8.1 The stage follows the page's theme

The stage is drawn in the product's tokens and takes the page's theme, as
everything around it does. It carries no theme of its own, and it needs no
surface alias re-declared.

| What | Dark theme: the film's screen | Light theme |
|---|---|---|
| Ground | `--color-sunken` (#14151b), rings at 2.5 % | `--color-sunken` (#f8f5f0), rings at 4 % |
| Names | `--color-brand`, cream | `--color-brand`, slate |
| Paper, what the person reads | `--color-brand` cream, ink in `--color-on-brand`, a darker cream second sheet, the film's shadow | a white sheet (`--color-card`), ink in `--color-primary`, a cream second sheet (`--color-on-brand`), both with a `--color-strong` edge, and a soft shadow |
| Rows, chips, discs | `--color-raised` with a `--color-strong` edge | the same tokens in their light values; the rims of discs, the bezel and the watch take the muted tone, because the border tone does not hold a circle on the light ground |
| Lines | `--color-accent`, `--color-success`, `--color-warning`, `--color-muted` | the same tokens in their light values (#5a51e0, #177a37, #8a5f00, #6c6c79) |
| Characters | the drawings without keylines | the drawings with their light keylines |
| Quiet parts (4.9) | strokes and fills at 0.8, words at full tone | the same, and every quiet line still at 3:1 or more |

In the light theme the film's grammar holds through depth: what the person
reads is a sheet with a second one under it, and everything else lies flat on
the ground. The stage adds no palette; `explainers.css` names the few roles
that differ per theme. The driver reads every slide's contrast in both themes
(11.4).

### 8.2 The 390 px phone

At 390 × 844 the guide is a full-screen sheet and the stage is 334 px wide,
the step's content width less the band's padding. The 06 map drawn at
1440 × 660 would scale by 0.232: its node names (about 30 px) to 7 px, its
Request and Report labels (about 17 px) to 3.9 px, its node discs (about
104 px) to 24 px. Even on the 646 px desktop stage the scale is 0.449, which
puts Request and Report at 7.6 px, under the 11 px floor. Neither width can
use the diagram scaled; each draws the same parts at stage pixels, and the
phone turns the map's flow downward (5.2, 6.1).

- **Show A** 334 × 472: You and the orchestrator on top with Request and
  Report between them, Legatus and the tick to the orchestrator's right, the
  board below, the builder and the reviewer under it. The question and the
  report take the full width (310 px) over the middle band; the catalog and
  the log open in the lower band under the builder and the reviewer, so no
  paper covers You, the orchestrator or Legatus while the builder and the
  reviewer play. That band is empty on the other slides: the cost of keeping
  one stage height for the whole show.
- **Show B** 334 × 432: the task's row on top, the paper under it, You and
  Legatus side by side under that, the previous choice between them, the
  switch at the foot.
- **Words** stay at stage size: names 13 px, labels 12 px, pills and
  sub-labels 11 px; sub-labels wrap at 120 px.
- **Controls** are 44 px (9.2).
- **Placement.** The band moves after the facts and the Legatus frame and
  before the notes, as #4699 set, so the show starts while the person scrolls
  the step (section 10).

### 8.3 The width between

At 820 px (the width between 1440 and 390 that the driver renders) the step's
content is under 600 px, so both shows take the narrow stage, centred.

## 9. The player

One player serves both shows. What #4699 settled stands; this section lists
it with the changes.

### 9.1 Layout

- **Wide** (step content 600 px and over): a header row with the caption on
  the left (15 px semibold, up to two lines) and the controls on the right;
  the stage under it; the position line under the stage. Show A's band grows
  from about 126 px to about 300 px.
- **Narrow:** the caption on top with two lines reserved, so slides never
  shift; the stage; the position line; the controls in a row in thumb reach.
- The stage sits inside the band's `accent-soft` frame with an 8 px radius and
  a 1 px `--color-border`. The player adds no filled button; Create stays the
  step's only one.

### 9.2 Controls and position

| Control | Wide, fine pointer | Narrow or coarse pointer |
|---|---|---|
| Back, Next | 32 px ghost icon buttons (‹ ›) with labels for assistive tech | 44 px |
| Position | The film's segmented line: one 3 px segment per slide across the stage's width, passed segments in accent, segments ahead in the muted text tone (about 4.8:1 on the band in both themes, over the 3:1 a control needs); each segment is a button with a 24 px tall target | the same line, drawn only (`aria-hidden`); paging by Back, Next and swipe |
| Pause / Play | 32 px, shown while the show plays by itself or is paused | 44 px |
| Play again | Next becomes ↻ on the last slide | the same |
| Swipe | — | a horizontal swipe on the stage pages; it locks to an axis after 10 px |

While the show plays by itself the current segment fills from left to right
over the slide's movement and hold, as the film's progress line does; under
reduced motion it fills at once. The segment line replaces #4699's dots and
"3 / 7" counter; each slide's group label still says «3 з 7» / "3 of 7".

### 9.3 Autoplay

Unchanged and accepted by the operator: Show A plays once per opening of the
guide, when 60 % of the player is in view and the page is visible; Show B
plays when its disclosure opens. Either stops for good at its last slide and
at the first press, key or swipe, and holds while hovered, focused or hidden.
Pause stays visible while it plays (WCAG 2.2.2). Returning to the step shows
slide 1, paused; nothing is stored. Until a start or a page the stage rests on
slide 1's final picture with nothing moving, before the start as well; Play on
it plays slide 1 from its beginning.

### 9.4 Reduced motion

Under `prefers-reduced-motion: reduce` nothing moves: no autoplay, no typing,
no unfolding, no drawing lines, no pulses, no sweeping hands, no segment fill.
Each slide shows its final picture (section 5.3 and 6.2 name each), with every
paper open or folded as its final picture says. Paging swaps slides at once.
Switched on while a show plays, it ends the show on that slide, whole; switched
off again, it resumes nothing.

### 9.5 Keyboard and screen readers

- A `section` with `aria-roledescription` «показ слайдів» / "slide show" and
  the label «Як працює оркестратор» / "How the orchestrator works" or «Як
  працює Легат» / "How Legatus works"; each slide is a group labelled «3 з 7» /
  "3 of 7".
- The stage is `aria-hidden`; each slide exposes its caption and its
  screen-reader line.
- Tab reaches Pause, Back, the segments (wide) and Next; ← and → page; Home
  and End jump; Escape stays the dialog's. When Pause / Play leaves (the last
  slide, reduced motion), the focus on it goes to Next / Play again.
- The caption is a polite live region while the person pages and silent during
  autoplay.
- The Show B disclosure is a button with `aria-expanded`; closing it returns
  focus to it.

### 9.6 Text, contrast and language

- Caption 15 px; stage names 13 px; labels 12 px; pills and sub-labels 11 px;
  nothing smaller, and no word inside a transform that scales it in a final
  picture. Unfolding changes a box by clipping; tilts are transient and every
  final picture is upright.
- Words at 4.5:1 on what lies under them, including ink on cream paper and
  cream on the dark ground; lines, rings, icons and filled discs at 3:1.
- Every word exists in uk and en. The Ukrainian strings join each one-letter
  word (у, в, і, й, з, а, о) to the next word with a no-break space and each
  dash to the word before it, so no line ends on either.

## 10. Where the shows open and where the person lands

| Show | Device | Opens from | After it ends or closes |
|---|---|---|---|
| A | desktop, 1440 and 820 | arriving on the Orchestrator step by Continue, from the step list, or reopening the guide from the menu | the last slide stays; focus does not move; Create waits in the footer |
| A | phone, 390 | the same step; the band moves after the facts and the Legatus frame and before the notes | the same |
| B | every device | «Як працює Легат» / "How Legatus works" under the switch, inside the Legatus frame | closing the disclosure returns focus to it, with the switch directly above |
| B | Settings → Roles | not offered (section 15) | — |

The player stands in every state of the step (no project, no engine, an
existing orchestrator, signed out), because it explains the roles and claims
nothing about this machine.

In every state where the step lacks something (no project, no signed-in
engine) the facts stand before the show at every width: what is missing, and
the way to it, is whole on the first screen. Below 860 px the facts and the
Legatus frame always come first, then the show, then the notes.

## 11. Prototype: what changes and what stays

This section records the prototype of the reviewed round, with the stage dark
in both themes and seven slides. The driver's block now renders the product
(section 13).

### 11.1 Engine (`prototype/engine.tsx`)

| Stays | Changes |
|---|---|
| A slide is a declarative final picture of items and arrows at stage pixels, plus transients that play into it | The item kinds become the map's: `disc` (the person or a `RoleAvatar`, optional bezel with an arc, halo, moon badge, outline state), `square` (the board), `clock` (the tick's disc with a hand), `watch` (80 px dial with a sweeping hand), `row` (a task row with icon, title, column word and dot), `bubble` (the composer pill), `chip`, `label`, `switch` and `paper` |
| Movement is the Web Animations API over transforms and opacity; arrows draw by `stroke-dashoffset`; a bar can end a line | `paper` has four bodies: question (header, title, options with the recommended pill and a picker's mark), catalog (field with typed text, two crops, result line), log (spiral rings, title, two state lines), report (header, headline, line, link, drawn merge switch); and the answered record for Show B |
| Items standing on the previous slide glide to their new place | Arrows gain cubic curves with level ends, chevron heads at 85 % of the length, a riding dot while they draw, dashed links with an end dot, and a `pulse` transient that runs a dot along any drawn path |
| Quiet parts at 0.8 opacity, words at full tone | A `morph` between two items sharing a token id: row → paper, paper → row, log → report, tick → watch (iris). It clips the box from one size to the other along a quadratic arc with the tilt of 4.6; words never scale |
| Reduced motion draws the final picture and no transients | Typing reveals characters one by one (opacity per character span); reduced motion shows the whole text |
| `Layer` and `Stage` | The stage wrapper carries `data-theme="dark"` (or follows the page for question 1's alternative, `xstage=theme`) and the ground's rings |
| — | Variant 2's dock and sideways scene change go, with every `variant` branch |

### 11.2 Player (`prototype/player.tsx`)

| Stays | Changes |
|---|---|
| Autoplay rules, holds, Pause, Play again, keys, swipe, 32/44 px targets, live region, the ResizeObserver that picks wide or narrow at 600 px | The position is the segmented line of 9.2 with its fill; the counter goes |
| `HOLD_MS` 3000 after the slide settles | Stage heights per show: A 232 wide and 472 narrow, B 256 and 432 |
| `register` API for the driver (`go`, `play`, `pause`) | The `variant` prop goes |

### 11.3 Scenes, strings, fixture and stylesheet

- `scenes.ts` becomes the two storyboards of sections 5 and 6, one function per
  show taking the slide and the layout, with the geometry of 5.2 and 6.1. Each
  map part carries `data-xp-part="<id>"` from table 5.1.
- `strings.ts` holds the captions, screen-reader lines, sub-labels, paper text
  and example content of sections 5 and 6, with no-break spaces after
  Ukrainian one-letter words; the words of table 3.4 come from the product's
  tables through `t()`.
- `explainers.fixture.tsx` keeps its mounting through portals; the query loses
  `xv` and gains `xstage=film|theme` (question 1) and keeps `xshow`, `xslide`
  and `xauto`. The band's top border prints the question option a frame shows
  («Питання 1 · варіант 2»), so a frame of the alternative cannot pass for the
  design; the product draws no such line.
- `prototype.css` keeps its hiding of the old band, the phone order and the
  reduced-motion rule; the quiet, away and off looks move into the dark scope;
  it adds the rings, the paper's second sheet and shadow, and the riding dot's
  halo.
- `prototype/README.md` is rewritten by the prototype stage to match.

### 11.4 Driver block, frames and readings

The existing block `describe("onboarding explainers prototype
(docs/design/onboarding-explainers)")` in
`src/components/kanban/kanbanBoard.browser.test.tsx:52635`, gated by
`LLV_KANBAN_BROWSER_TEST=1`, `CHROME_BIN` and
`LLV_ONBOARDING_EXPLAINERS_PROTOTYPE=1`. Its server's `responses` map serves
`/brand/schemes/<lang>/02-tasks.svg` from `public/brand/schemes/`. Output goes
to `$LLV_EVIDENCE_DIR/onboarding-film/`.

- **Slide frames:** every slide's final picture of both shows at 1440 and 390
  in light and dark, uk and en, and at 820 in light, uk and en.
- **Step frames:** the step's first screen with Show A on slide 1, and with
  Show B opened, at 1440 and 390, both themes and languages.
- **Mid-movement frames** at 1440 dark en: A2's unfold at 25, 50 and 75 %;
  A4's «Лампа» before and after the fix; A5's iris; A6's log turning into the
  report at 25, 50 and 75 %; A7's tone sweep at 50 %.
- **Question frames:** question 1's alternative (A7 and B5 at 1440 light uk
  and 390 light en); question 2's helmet (A2, A7 and B5 at 1440 dark uk),
  rendered on a scratch merge of #4726's head made with
  `git merge-tree --write-tree`.
- **Videos:** each show playing by itself at 1440 light uk, 1440 dark en,
  390 dark uk and 390 light en (eight).
- **`readings.json`** with every file, reading and failure.

Readings, each able to fail; a planted frame (a 10 px label, two crossing
labels, a label outside the stage, a word at a quarter opacity, a part
introduced on A7, a missing product word) must report each kind before any
real frame is read:

1. On every slide, from text ranges: no word under 11 px, cut by the stage,
   crossing another item's words, wider than its box, or under 4.5:1 against
   what lies under it at its drawn opacity; lines, rings, icons and filled
   discs at 3:1; every box inside the stage; no Ukrainian line ending on a
   one-letter word or a dash.
2. Show A's part ledger: each slide's `data-xp-part` set; A7 adds none and
   shows all sixteen; each part first appears on the slide table 5.1 names.
3. Product words: every string of table 3.4's "Drawn" columns appears on the
   stage with the value `t()` returns in that language.
4. The stage's ground computes to the dark `--color-sunken` in both page
   themes (`xstage=film`) and to the light one under `xstage=theme`.
5. The embedded file: one request for the shown language's file, status 200,
   bytes recorded, from the slide the show first draws A3 on; no other
   `/brand/schemes/` request.
6. Segments equal the slide count; controls at 32 px fine and 44 px coarse;
   one filled button in the dialog; no sideways scroll.
7. No animation runs under reduced motion once a slide is drawn.
8. The old picture and its three lines are hidden; on the step's first screen
   every line of the Legatus row is whole above the footer or wholly below it;
   on the 1440 dialog Show A's first-slide nodes and names are whole.
9. Keyboard: →, End and Home page; autoplay stops at the first key; the live
   region is silent during autoplay and reads the caption after a manual page.
10. No page errors.

### 11.5 Rendering procedure

From a scratch export made with `scripts/check-source.ts`, through
`scripts/gate-slot.sh` with `LLV_GATE_RUNNER=off` so the frames stay on this
machine: `umask 022`; a private HOME, XDG_CONFIG_HOME, TMPDIR and
`LLV_STATE_DIR`; `LLV_VIEWER_CONTROL_URL` on a closed port; `GIT_*` and the
`LLV_*` variables that point at live state cleared, keeping
`LLV_EVIDENCE_DIR`; `NODE_ENV=test`; `CHROME_BIN` set to an installed
Playwright Chromium; `PLAYWRIGHT_BROWSERS_PATH` at the real Playwright cache,
because the test preload moves the XDG cache and the video recorder needs its
ffmpeg; a short private TMPDIR for Chrome when the export's path is long. The
reference SVG files are copied into the export's
`public/brand/schemes/{uk,en}/` before the run and never committed.

## 12. The round's questions and their answers

Asked with their frames on 2026-12-02 and answered the same day.

1. **The stage in the light theme.** The film exists only on dark; onboarding
   has a light theme. **Answer: the stage follows the theme**, a light ground
   in the light theme and the film's dark screen in the dark one (8.1). The
   design had recommended the dark screen in both.
2. **Legatus's face.** The film draws Legatus in sunglasses and a bow tie, the
   product's neutral costume, which it wears on `main`; #4726 gives the
   product's Legatus a crested Roman helmet. **Answer: the product's own
   Legatus.** The shows draw `RoleAvatar role="legatus"`, so the helmet arrives
   with #4726 and needs no change here. The film and the landing then differ
   until they are re-rendered with the helmet from the film's sources.
3. **The deploy.** The film's map has no deploy. **Answer: an eighth slide
   before the map**, "It deploys only when you ask" (5.3, A7), on parts that
   leave before the closing map. The design had recommended leaving it out.

## 13. What was built

- `src/components/onboarding/explainers/`: `ExplainerPlayer.tsx`, the player;
  `orchestratorShow.ts` and `legatusShow.ts`, the storyboards; `scene.ts`,
  their vocabulary; `Stage.tsx`, `stageItems.tsx` and `stageMotion.ts`, the
  stage, its drawings and its movement; `paths.ts`; `words.ts`;
  `LegatusExplainer.tsx`, the disclosure; `explainers.css`. Movement is the Web
  Animations API over transforms, opacity, clip-path and `stroke-dashoffset`,
  and CSS transitions; no animation library.
- `OrchestratorStep.tsx`: Show A stands in the band, outside the part of the
  step that mounts again when the runtime settles, so a mount does not cut a
  playing show. The disclosure and Show B follow `<LegatusRow>` in the Legatus
  frame. `SeatSchematic` and the keys `onboarding.orchestrator.line1` to
  `line3` are gone with their last user.
- The guide remembers for one opening that Show A has played by itself.
- Every page plays its slide's movement from where the slide before it ended,
  whichever slide the person came from: what stood there is drawn from the
  first frame, and what replaces it waits for its own moment. On a wide step the caption and the
  controls share one 32 px line. A stage under 334 px wide (a 360 px phone) is
  the narrow one drawn a little smaller.
- Play pressed by the person plays, with the pointer or the focus still on the
  button; hover and focus hold the show again once they have left and returned.
  An arrow key or a swipe past the last slide stays there; only Play again
  starts over.
- `costNote` keeps the machine's interval and lost its wake clause, which A5
  shows.
- Legatus's slides take the first column of table 6.3: the answer timer and the
  «Відповіли за вас» rows were not on the branch's base.
- The orchestrator panel's empty state (`orchPanel.example`) and the
  getting-started guide keep the `todo.py` example; the shows use the film's
  store. Aligning them is a copy decision for the seat.
- The shows read `02-tasks.svg` from `public/brand/schemes/<lang>/`, which the
  landing's lane adds; no copy stands under `src/` or `public/` beside it. While
  the file is missing the two tiles keep their tone fills.
- The shows' own words are the `onboarding.show.*` keys in uk and en; the
  product's keys serve every word of table 3.4.
- Tests: `shows.test.ts` (the closing map equals the sum of the parts before
  it; A7's order and words; the chip that calls the person), `ExplainerPlayer.dom.test.tsx` (paging, the one start by
  itself, what holds it, focus, reduced motion, what a movement carries over
  from the slide before, the disclosure). Rendered evidence:
  the block "onboarding explainers" of the kanban driver.

## 14. Alternatives considered

| Option | What it gives | Why not |
|---|---|---|
| Embed 06-orchestrator-map.svg as A8 and 03-legat.svg as Show B's picture | The film's exact pixels | Outlined words (no screen reader, no product strings), 7.6 px labels at 646 px and 7 px names at 334 px, labels lost on a light ground, and a jump from the live slides into a file on the last one |
| Scale the live map to fit the phone | One geometry | The same 0.52 factor shrinks the 13 px names to 6.7 px |
| Each slide a full film chapter, with iris cuts | The film's own rhythm | The whole logic would never stand on screen together, which variant 1 is for; it is variant 2, which the operator did not choose |
| The film's MP4 in the step | Zero redrawing | 15 MB per language, no product words, no paging by slide, no reduced-motion picture; the film stays out of the repository |
| Show A in the band; Show B under its switch (kept from #4699) | Each show beside what it explains; no new step or window | Chosen |
| A new numbered step "How it works", a full-body view behind Play, one player with a switcher, or the shows on the welcome cover | — | Rejected in #4699 §11 for the same reasons: more presses, a second place for Legatus's explanation, or the wrong step |

## 15. Deferred — not currently justified

- **Show B in Settings → Roles.** The requirement names onboarding; installs
  that skipped the guide reach Show B by reopening it from the menu.
- **Explaining a real pipeline when the orchestrator opens its first one**
  (#2166 §9). Show A teaches the loop once.
- **Telegram in Show A.** It is optional, and saying so needs words.
- **Legatus's other duties** (deploys, detectors, capacity; build plan slices
  11–12) and linked machines. The onboarding switch governs forms.
- **Remembering that a show was seen,** looping autoplay, sound or the film's
  voice-over, and clickable parts of the stage.
- **Video, GIF or Lottie assets,** the film's MP4 included: a file per
  language, a media manifest for the privacy gate and a new dependency.
- **The film's display face.** The product loads no webfont; one would add a
  font file and its loading path for a few headlines. The headlines use the
  product's sans at 600.
- **The watch's metal rendering and sub-dial, the iris between scenes, and
  blurring the map behind a paper.** The live watch is a flat dial; the map
  goes quiet, which keeps it legible.
- **Re-rendering the film and the landing's diagrams** with the product's words
  and the helmet. The film's sources can regenerate labels; that work belongs
  to the landing's lane.
- **«Запустити Легата» on the onboarding step.** The switch's own hint says
  "when Legatus runs on this install"; starting Legatus from the guide is a
  product change of its own.

## 16. Validation against the requirement

| Requirement | Where it is met |
|---|---|
| Variant 1 as the base: a diagram that assembles itself, the last slide the whole diagram | Show A assembles 06's sixteen parts over A1–A6 and A8 is the whole map (5.1, 5.3); Show B assembles 03 (6.2) |
| Rebuilt on the film: the same characters, diagrams and motion | Characters through `RoleAvatar`, the same drawings (4.4); the map and Legatus compositions (5.2, 6.1); the arc, the unfolding card, the log becoming the report, the riding dot, the map assembling (4.5–4.8) |
| 06 is the orchestrator's final slide; 03 the basis of Legatus | A8; Show B |
| Seven slides, about 38 s; five, about 27 s; then an eighth slide about the deploy at the same pace | 5.4 (43.8 s); 6.4 (about 25 s) |
| Plays once by itself (Legatus when opened), then by hand | 9.3 |
| Shared diagrams once in `public/brand/schemes/`, onboarding refers to them | 7.2, 7.3: one file referred to, none copied |
| How the film draws and moves things, for a builder who has not seen it | Section 4 |
| Storyboards with parts, moves, what stays, captions in uk and en, screen-reader lines; the orchestrator's show ends on the whole map, every part seen before | 5.3, 6.2; readings 2 and 3 of 11.4 check it |
| What is live and what is embedded, with weights | Section 7 |
| Light theme and a 390 px phone | Section 8 |
| Engine and player: what changes and what stays | 11.1, 11.2 |
| Choices where the references and other decisions disagree, as questions | Section 12, with the operator's answers |
| In the light theme the stage is light; in the dark theme the film's screen | 8.1 |
| "It deploys only when you ask" before the closing map, on parts that leave before it | 5.3, A7 and A8 |
| Product words win; everything true on `main` | Table 3.4; tables 3.3 and 6.3 |
| Films and frames out of the repository; rendering through the kanban driver at 1440 and 390, light and dark, uk and en | 11.4, 11.5 |
| Both shows as product code in the guide's Orchestrator step | Section 13 |
