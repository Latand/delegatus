# Onboarding explainers: the orchestrator and Legatus as animated slide-shows

Status: design, 2026-12-01. Design and prototype lane only; no product code
changes here. Code read at `main` `1c134477` (2026-12-01, after #4688) and on
the onboarding v2 branch `pipeline/v2-4-3f8ff8d2` at `f3be6657` (PR #4669).
Every `file:line` below is from `main` unless the branch is named beside it.
The prototype of variants 1 and 2 is in `prototype/` (its README lists what
it draws, how the driver renders it and where it differs from section 9);
variant 3 was dropped after the first visual critique (section 6).

## 0. Originating requirement

Source: the operator's messages to the Delegatus orchestrator seat on
2026-12-01, about 20:20 and 20:30 Kyiv time, pinned to this lane's task. The
words stay private; this is a neutral English paraphrase.

> The onboarding's orchestrator diagram is hard to understand, and so is
> Legatus: what it is, how it works and why anyone would want it. Rework the
> diagram and keep it. Have Claude Opus at extra-high effort think it through
> and make proper diagrams for the orchestrator and for Legatus, all of it as
> animation: a slide-show, the way onboardings usually do it, so that the
> logic of the work is clear. Think it through well.

The lane's brief, as the seat wrote it the same evening:

- Show A, the project orchestrator: the operator asks; the orchestrator turns
  the request into a task; agents build, review and fix; the merge; the
  deploy; where forms appear and who answers them; what the operator sees on
  the board and in reports.
- Show B, Legatus: one switch for the install, off by default; when on, it
  answers forms that waited too long, usually with the recommended option; the
  decision log; the operator overrides it or switches it off at any time; why:
  work does not stop while the operator is away.
- A few step slides with smooth transitions that the person pages through, and
  minimal text: the logic should read from the animation.
- Two or three numbered presentation variants, all critiqued. Prototype, then
  a visual critic, fixes, and frames and videos to the operator in one round.
  The build in onboarding is a later lane.
- Frames and videos stay in `$LLV_EVIDENCE_DIR`, out of the tree. Rendering
  goes through the drivers AGENTS.md names, at 1440 and 390 px, light and
  dark, uk and en.

## 1. Short answer

- **Where.** Both shows live on the guide's Orchestrator step, the step the
  operator was looking at. Show A replaces the step's accent band (today a
  160×100 picture and three bullet lines, `OrchestratorStep.tsx:272-284`) and
  plays once by itself when the band comes into view. Show B opens from a
  closed **How Legatus works** disclosure inside the Legatus switch's frame
  (`OrchestratorStep.tsx:346-348`), so its last slide ends next to the switch
  it explains. No new step, no new window, nothing in Settings.
- **What.** Show A has seven slides: you ask, a task, build and review, forms,
  merge, deploy, what you see. Show B has five: while you are away, one
  switch, it answers, the log, your word is final. Each slide has one caption
  of at most 60 characters in uk and en; actors, arrows and a moving task card
  carry the rest (sections 4 and 5).
- **How it looks.** Three variants share every caption, actor and colour and
  differ only in staging: **1, the map** (one diagram that gains a step per
  slide while the task card travels it), **2, scene by scene** (one small
  scene per slide, sliding sideways), **3, the timeline** (lanes for each
  actor, a playhead moving through time; dropped after the first visual
  critique, because its logic rode on words in boxes). The recommendation is
  **variant 1** for both shows (section 6).
- **Paging and access.** Back, Next, dots on a desktop and a counter on a
  phone, swipe on touch, arrow keys, a Pause button whenever it plays by
  itself, and under reduced motion each slide's final picture with no
  movement (section 7).
- **Three things the shows must not claim yet.** On `main` today Legatus
  answers a waiting form on its next wake with no waiting period, no screen
  starts a Legatus seat, and its decision log has no screen. Legatus build
  plan slices 4, 5–6 and 8 add these. Sections 3.3 and 5.6 give each
  affected slide the picture and words that are true before and after them.

## 2. Earlier answers

`search_transcripts` (project-scoped, then unscoped; English and Ukrainian
phrasings about the onboarding diagram, explainers, Legatus and slide-shows)
and `search_memory` found these, and no earlier explainer design:

- **The retired Tour** (#1876): five text-free schematics in
  `src/components/onboarding/TourSchematics.tsx`, four cards and a phone
  pager. #2166 retired it (`docs/design/orchestrator-first-onboarding.md` §9)
  and kept the seat schematic for the Orchestrator step. Only `SeatSchematic`
  (`TourSchematics.tsx:44`, used at `OrchestratorStep.tsx:274`) and
  `StartSchematic` (Overview) still have users.
- **A deferral this requirement supersedes.** #2166 deferred teaching the
  pipeline (build → review → verify, a fail loops back) up front, preferring
  to explain it on the first pipeline the orchestrator opens. The operator now
  asks for that logic inside onboarding, so slide A3 teaches it. Explaining a
  real pipeline when it first appears stays deferred (section 12).
- **#2166's lead sentence** ("the orchestrator takes your requests, opens the
  tasks, runs the agents and reviews, and reports back; you watch and give it
  work") is the step's lead today and stays above the show.
- **Onboarding v2** (`docs/design/onboarding-v2.md` on the branch): the flow
  Welcome → Accounts → Roles → [ChatGPT plan] → Project → [Telegram] →
  Orchestrator, the 920×640 dialog with its 200 px rail, the full-screen
  phone sheet, one filled button per screen, nothing gated.
- **Lane 12b37c9a** (running on PR #4669): compact roles and the 1440 layout.
  Its review and visual stages leave the orchestrator diagram and the
  Legatus explanation to this lane.
- **Legatus** (`docs/design/legatus/build-plan.md`; #4688 merged as
  `1c134477`): the installation switch, the direct answers, the log, and the
  operator's earlier answers on timers, the log's shape and «Needs you».

## 3. What the shows must be true to

### 3.1 The Orchestrator step today

| Element | Where | What it says or does |
|---|---|---|
| Dialog | `OnboardingDialog.tsx:660`, `:675` | 920×640, 52 px header, 60 px footer, 200 px step rail; the body is 672 px wide inside `p-6` |
| Lead | `orchPanel.intro` (`OnboardingDialog.tsx:87`, `en.ts:4362`) | #2166's one sentence, the same one the orchestrator's draft opens with |
| Accent band | `OrchestratorStep.tsx:272-284` | `SeatSchematic` at 160×100 and `line1`–`line3` (`en.ts:6852-6854`) |
| Facts | `OrchestratorStep.tsx:286-342` | Project and Runs on, each with Change |
| Legatus row | `OrchestratorStep.tsx:344-349`, `LegatusRow.tsx` | "Legatus answers forms", Off/On hint, the switch (`en.ts:324-330`) |
| Notes | `OrchestratorStep.tsx:351-360` | plan and wake interval, permissions, cost estimate |
| Create | the dialog footer | the step's one filled button |

Below 860 px the facts come first, the notes second and the band third
(`OrchestratorStep.tsx:285`, the `order-*` classes). At 390×844 only the
band's top 140 px or so shows above the footer (frame
`uk-dark-390-orchestrator-legatus-on` of the #4688 visual check).

### 3.2 The orchestrator's real loop (Show A)

| Step | What the product does | Source |
|---|---|---|
| You ask | You write in the orchestrator's chat like to a colleague | `docs/guide/orchestrator.md` "What it does for you"; `en.ts:6852` |
| Task | Accepted work becomes a task card; the board's columns are Inbox, In progress, Waiting, Done | `src/lib/tasks/types.ts:26`; `kanban.status.*` (`en.ts:5557-5560`, `uk.ts:5472-5475`) |
| Build, review, fix | A pipeline on the task: a builder, a read-only reviewer whose fail edge leads to a fix, a fresh reviewer every round | `docs/guide/orchestrator.md` "Work that needs agents is a pipeline" |
| Questions | A stage agent's question goes to the project's orchestrator first, and the orchestrator answers what it can | `src/lib/attention/routing.ts:111-121` |
| Forms | A decision the orchestrator cannot make alone is a form with a recommended answer per question, in **Needs you** beside its chat and in the header's count | `docs/guide/orchestrator.md:69`; `decisions.tab`; `proto.q.recommended` |
| Merge | Off by default: the pipeline ends with an open PR and the orchestrator merges when you ask. With **Merge when the review passes** on, Delegatus merges once the required checks are green | `src/lib/projects/settings.ts:103`; `docs/guide/orchestrator.md:82` |
| Deploy | The orchestrator deploys only when you ask | `docs/guide/orchestrator.md:39` |
| What you see | Cards on the board; the orchestrator's **Reports** tab beside **Needs you**; Telegram when a bot is connected | `reportLog.title`; `projects/settings.ts:103` (`bridgeReports` on) |

### 3.3 Legatus on `main` (Show B)

| Fact | Source |
|---|---|
| One installation switch, off until the operator turns it on; only the owner can change it; who and when are recorded | `src/lib/operator/settings.ts:168`; `LegatusRow.tsx`; build plan slice 9 |
| A form that starts waiting in any project puts an item on Legatus's agenda | `src/lib/monitor/seatAgendaSchema.ts:58` |
| With the switch on, that item wakes Legatus on its next check (every 5 minutes by default), and its wake tells it to consult role memory and take the form's recommendations by default | `seatTick.ts:150`, `:1196`; `report.ts:402`; `roles/defaults.ts:274` |
| It answers only question forms: never variant reviews, native associations, approvals that cannot be skipped (an app connection, an issue report), secret requests, or another install's forms | `src/lib/prototypeReview/decision.ts:285-294`; build plan slice 9 |
| An operator answer saved first stands; a later operator answer can replace Legatus's | `decision.ts:296`, `:367-370`; build plan slice 9 |
| Every Legatus answer is logged under its name, newest first, at most 2,000 entries or 90 days | `src/lib/prototypeReview/legatusDecisionSchema.ts:12-13`; `src/app/api/legatus/decisions/route.ts` |

Three gaps between that and the brief. Each one changes a slide.

1. **No waiting period yet.** The brief says Legatus answers forms "that
   waited too long". On `main` nothing waits: the form's own agenda item wakes
   Legatus within minutes. The per-form timer the operator asked for on
   2026-11-26 is build plan slices 5 and 6, which the seat planned for
   2026-12-05. Slide B3 therefore says "the forms you didn't get to", which is
   true with and without the timer, and its picture shows the timer ring only
   once slice 6 is on `main`.
2. **Nothing starts Legatus from a screen.** The switch has an effect only
   while a Legatus seat exists (`settings.legatus.on`: "when Legatus runs on
   this install"). `executeLegatusSeatRequest` (`seatCommand.ts:1119`) has no
   caller; the seat route accepts the service project when a caller names it
   (`seatCommand.ts:1152-1153`), and no screen names it. The «Start Legatus»
   action is slice 4. A newcomer who switches Legatus on in the guide
   today gets no answers. Show B ships after slice 4, or slide B2 shows
   Legatus as "not started" with the switch and says nothing more.
3. **The log has no screen.** The «Answered for you» list and its «Change»
   button are slice 8; today the log is an owner-only read
   (`/api/legatus/decisions`) and the orchestrator's chat receives a
   "Legatus decision" message (`decision.ts:378-379`). Slides B4 and B5 draw
   «Answered for you» and «Change» once slice 8 is on `main`; before that B4
   draws the orchestrator's chat line and B5's second beat is cut.

The build lane checks `main` when it starts and takes the matching row of
table 5.6.

## 4. Show A: how the orchestrator works

Seven slides. Shared material, used by every variant:

- **Actors** are the product's role costumes (`RoleAvatar`,
  `src/components/brand/RoleAvatar.tsx`) with the name under each: the
  orchestrator's headset, the builder's hard hat, the reviewer's magnifier,
  the deployer's flight cap. "You" is a person mark in the brand colour.
  Names reuse `onboarding.agents.role.*` (Оркестратор, Розробник, Рев'юер,
  Деплоєр).
- **The token** is the task card itself, drawn like a board card (3 px accent
  bar, title in 12 px): the object the person will later find on the board.
- **The request** is the step's own example, `line1`'s "add a delete command
  to todo.py" («додай команду видалення в todo.py»), so the show and the
  copy around it tell one story.
- **Colours** come from tokens only: arrows in `text-muted`, the active path
  in `accent`, the review's fail edge in `warning`, passed and done in
  `success`, each actor's ring in its role frame colour (`--rf-*`,
  `src/styles/roleFrames.css:34-43`).
- **Timing.** A slide's movements take at most 2 s, then it holds for 3 s
  while autoplay runs. Moves use `--motion-slow` (320 ms) and
  `--ease-standard` (`tokens.css:221-224`); a token's trip takes 600 ms.

Each slide below names the actors on stage, what moves in order, what the
change into it does (the variants in section 6 give the mechanics), the
caption, and the line a screen reader hears.

### A1. You ask

- **On stage:** You; the orchestrator, asleep (a small "z").
- **Moves:** a message bubble types the request beside You (0.8 s); it
  travels along the arrow to the orchestrator (0.6 s); the "z" fades and the
  orchestrator's ring brightens once: it woke because you wrote.
- **Into it:** the stage fades in (200 ms); this is the first slide.
- **Caption:** en "You write to the orchestrator, like to a colleague." ·
  uk «Ви пишете оркестратору, як колезі.»
- **Screen reader:** en "You send the orchestrator a message: add a delete
  command to todo.py." · uk «Ви надсилаєте оркестратору повідомлення: додай
  команду видалення в todo.py.»

### A2. It becomes a task

- **On stage:** the orchestrator; the board with four named columns, Inbox,
  In progress, Waiting, Done (Вхідні, У роботі, Очікують, Готові).
- **Moves:** the bubble folds into a task card with the request as its title
  (0.4 s); the card travels to the board and drops into Inbox (0.6 s).
- **Into it:** You and the message path recede to the quiet tone; the board
  enters.
- **Caption:** en "Your request becomes a task on the board." · uk «Запит
  стає задачею на дошці.»
- **Screen reader:** en "The orchestrator turns the message into a task card
  in the Inbox column." · uk «Оркестратор робить із повідомлення картку
  задачі в колонці «Вхідні».»

### A3. Build, review, fix

- **On stage:** the card; the builder; the reviewer; a curved fail edge from
  the reviewer back to the builder, labelled "fix" («виправити»).
- **Moves:** the card moves from Inbox to In progress (0.4 s) and a lane
  opens under it; a work sheet travels builder → reviewer (0.6 s); the
  reviewer marks ✕ in warning and the sheet returns along the fail edge
  (0.6 s); the builder works (0.3 s); a fresh reviewer replaces the first,
  receives the sheet and marks ✓ in success.
- **Into it:** the board stays; the lane enters under the card.
- **Caption:** en "One agent builds, another reviews, until it passes." ·
  uk «Один агент розробляє, інший перевіряє, доки не пройде.»
- **Screen reader:** en "A builder does the work. A reviewer rejects it once,
  the builder fixes it, and a new reviewer passes it." · uk «Розробник робить
  роботу. Рев'юер раз її повертає, розробник виправляє, і новий рев'юер її
  приймає.»

### A4. Questions and forms

- **On stage:** the builder; the orchestrator; the **Needs you** tab
  («Потрібні ви») with its count; You.
- **Moves:** a "?" rises from the builder and travels to the orchestrator
  (0.5 s), which sends an answer back (0.5 s); You see none of it. A second "?"
  reaches the orchestrator and becomes a form: a title and two options, one
  with the «recommended» («рекомендовано») pill (0.4 s). The form flies to
  Needs you, which counts 1, and the card gains its needs-you dot (0.5 s).
  You tap the recommended option; the answer returns through the
  orchestrator to the builder; the dot clears and the count leaves the tab.
  The answered form stays with your mark on the chosen option, so the final
  picture shows a tab with no count beside a form you answered, never a 0
  beside a form that still looks open.
- **Into it:** the lane stays; Needs you enters beside You.
- **Caption:** en "Agents ask the orchestrator; it asks you only when it
  must." · uk «Агенти питають оркестратора; він вас — лише коли мусить.»
- **Screen reader:** en "An agent's question goes to the orchestrator, which
  answers it. A question only you can decide becomes a form in Needs you
  with a recommended option." · uk «Питання агента йде до оркестратора, і
  той відповідає. Питання, яке можете вирішити лише ви, стає формою в
  «Потрібні ви» з рекомендованим варіантом.»

### A5. The merge

- **On stage:** the reviewer's ✓; a pull request chip ("#12"); a gate before
  the `main` line; You; the project switch **Merge when the review passes**
  drawn as a small switch beside the gate, always with that label. Variant 1
  draws the switch on this slide only: from A6 on the deployer stands where
  its label was.
- **Moves:** the ✓ turns the work into the PR chip, which stops at the gate
  (0.4 s); You press Merge («Змерджити») and the chip joins `main` (0.6 s).
  Second beat: the switch slides on, checks show ✓, and the next chip passes
  the gate by itself (0.8 s).
- **Into it:** the builder and reviewer recede; the merge path enters.
- **Caption:** en "Review passed: you merge, or Delegatus does if you allow
  it." · uk «Після рев'ю мерджите ви або, з вашого дозволу, Delegatus.»
- **Screen reader:** en "The passed work becomes a pull request. You merge it,
  or, with Merge when the review passes switched on, Delegatus merges it once
  checks are green." · uk «Прийнята робота стає пул-реквестом. Ви мерджите
  його або, коли увімкнено «Мерджити, коли ревʼю пройдено», Delegatus мерджить
  його після зелених перевірок.»
- No Merger costume here. In the simple case a merge needs no agent of its
  own, and the batch merger is more than a first explanation needs.

### A6. The deploy

- **On stage:** `main`; the deployer; a server; You.
- **Moves:** nothing moves until You send "Deploy" («Розгорни») to the
  orchestrator (0.5 s); the orchestrator hands it to the deployer (0.4 s);
  the deployer carries a package from `main` to the server (0.6 s); the
  server shows ✓.
- **Into it:** the merge path recedes; the deploy path enters from the
  orchestrator: on a desktop to the right of `main` through the gap between
  the board and the lane, on a phone in the top row beside the orchestrator.
  No line joins `main` to the deployer, so a merge never reads as a deploy.
- **Caption:** en "The orchestrator deploys only when you ask." · uk
  «Оркестратор розгортає лише тоді, коли ви попросите.»
- **Screen reader:** en "When you ask for a deploy, the orchestrator sends a
  deployer to release main." · uk «Коли ви просите розгорнути, оркестратор
  доручає деплоєру випустити main.»

### A7. What you see

- **On stage:** the board, now with the card in Done carrying ✓ and "#12";
  the orchestrator's two tabs, **Needs you** at 0 and **Reports**
  («Звіти»); You.
- **Moves:** the card slides into Done (0.5 s); three report lines appear one
  after another (0.3 s each): "Task started", "Merged #12", "Deployed"
  («Задачу почато», «Змерджено #12», «Розгорнуто»).
- **Into it:** every earlier part of the picture returns to full tone, so the
  last frame is the whole map.
- **Caption:** en "You follow it all on the board and in the reports." · uk
  «Усе це видно на дошці та у звітах.»
- **Screen reader:** en "The card is in Done, and the orchestrator's Reports
  tab lists what happened." · uk «Картка в колонці «Готові», а вкладка «Звіти»
  оркестратора каже, що сталося.»

Telegram is left out of the picture: it is optional, and a dashed node would
need words to say so.

## 5. Show B: how Legatus works

Five slides, in the order of the operator's three questions: why first, then
what, then how and who stays in charge.

Shared material: You with a sun or a moon over the avatar for day and night;
three project orchestrators named by the fixture's projects (atlas, notes,
harbor-docs); Legatus drawn with the Landmark mark in a disc, which build plan
slice 14a replaces with its own costume and `--rf-legatus` colour (until then
`--rf-neutral`); the switch drawn exactly as `SwitchRow` draws it, labelled
with `settings.legatus.label` ("Legatus answers forms", «Легат відповідає на
форми»).

### B1. While you are away

- **On stage:** You; the atlas orchestrator; Needs you; atlas's task card with
  its running lane; a small clock.
- **Moves:** the sun sets and You turn to an outline under a moon (0.6 s);
  the orchestrator sends a form to Needs you, which counts 1 (0.5 s); the
  card gains its needs-you dot and its lane stops (0.3 s); the clock sweeps
  from 22:00 to 02:40 (1.2 s) while nothing else moves. The clock only runs
  forward through the show: 03:12 when Legatus answers (B3), 08:00 when You
  wake (B4), 09:30 in B5.
- **Into it:** the stage fades in; first slide.
- **Caption:** en "While you're away, a form waits and the work stops." · uk
  «Поки вас немає, форма чекає, і робота стоїть.»
- **Screen reader:** en "At night an orchestrator asks you something. The
  form waits in Needs you for hours, and that task stands still." · uk
  «Уночі оркестратор вас про щось питає. Форма годинами чекає в «Потрібні
  ви», і задача стоїть.»

### B2. One switch for the whole install

- **On stage:** a frame labelled "This install" («Ця інсталяція») with a
  computer mark, holding the three orchestrators; Legatus above the frame; the
  switch beside Legatus, off.
- **Moves:** Legatus fades in above the frame (0.4 s); one dashed reach line
  draws from Legatus to each orchestrator (0.5 s); the switch appears at Off
  with a short highlight (0.3 s).
- **Into it:** You and the clock recede; the install frame enters.
- **Caption:** en "Legatus: one switch for the whole install, off by
  default." · uk «Легат: один перемикач на всю інсталяцію, типово
  вимкнений.»
- **Screen reader:** en "Legatus is one agent above every orchestrator on
  this install. One switch turns it on; it starts off." · uk «Легат — один
  агент над усіма оркестраторами цієї інсталяції. Його вмикає один
  перемикач; спершу він вимкнений.»

### B3. Switched on, it answers

- **On stage:** the switch; You under the moon; Needs you holding two forms: a
  question form from atlas with the «recommended» pill on one option, and a
  picture review from notes marked "Only you" («Лише ви») with a lock;
  Legatus; atlas's card.
- **Moves:** the switch slides to On (0.2 s); both forms arrive (0.5 s). With
  slice 6 on `main`, a timer ring on the question form empties (1.0 s);
  without it, a 0.6 s pause. Legatus reaches the question form and ticks the
  recommended option (0.4 s); the answer flies to the atlas orchestrator
  (0.5 s); the card's dot clears and its lane runs again (0.3 s). The locked
  form stays where it is.
- **Into it:** the install frame recedes to the atlas column; Needs you
  enters.
- **Caption:** en "Switched on, Legatus answers the forms you didn't get to."
  · uk «Увімкнений Легат відповідає на форми, до яких ви не дійшли.»
- **Screen reader:** en "With the switch on, Legatus answers a question form
  you left waiting, usually with its recommended option, and the work goes
  on. A form only you can answer keeps waiting for you." · uk «Коли перемикач
  увімкнено, Легат відповідає на форму, що чекала на вас, зазвичай
  рекомендованим варіантом, і робота йде далі. Форма, на яку можете
  відповісти лише ви, чекає на вас.»

"Usually" stays in the screen-reader line and out of the caption: the picture
shows the tick on the recommended pill, and one line cannot also carry the
exceptions.

### B4. Every answer is logged

- **On stage:** the answered form; the «Answered for you» list («Відповіли за
  вас», slice 8) with the Legatus badge on every row; You.
- **Moves:** the answered form folds into a row (0.5 s): Legatus · 03:12 ·
  atlas › Add a delete command · Chosen: Keep a soft delete. A second row
  from notes at 05:40 slides in under it (0.4 s); the sun rises over You
  (0.6 s).
- **Into it:** Needs you recedes; the list enters beside You.
- **Caption:** en "Every answer goes to a log, signed by Legatus." · uk
  «Кожна відповідь іде в журнал із підписом Легата.»
- **Screen reader:** en "Each answer Legatus gave is a row in Answered for
  you, with its time, project and choice." · uk «Кожна відповідь Легата —
  рядок у «Відповіли за вас» із часом, проєктом і вибором.»

### B5. Your word is final

- **On stage:** You in daylight; Legatus; a new form; a log row with «Change»
  («Змінити»); the switch.
- **Moves:** three beats. First (1.2 s): a new form, with a question Legatus
  has not answered, arrives in Needs you; You answer it first, and Legatus's
  reach line to it fades. Second (1.0 s): You press
  «Change» on a Legatus row and the row's badge turns from Legatus to You.
  Third (0.8 s): You slide the switch to Off; Legatus greys out and its
  reach lines vanish.
- **Into it:** the list stays; the switch returns to the foreground.
- **Caption:** en "Your word is final: change an answer or switch Legatus
  off." · uk «Останнє слово за вами: змініть відповідь чи вимкніть Легата.»
- **Screen reader:** en "A form you answer first is yours: Legatus leaves
  it. You can change any answer Legatus gave, and switch Legatus off at any
  time." · uk «Форму, на яку ви відповіли першим, Легат не чіпає. Будь-яку
  відповідь Легата можна змінити, а Легата — вимкнути будь-коли.»

### 5.6 Which picture ships, by what `main` holds

| Slide | Before the slice lands | After |
|---|---|---|
| B2 (slice 4, «Start Legatus») | Ship Show B only after slice 4. If it must ship earlier, Legatus is drawn "not started" and the screen-reader line adds "It works once Legatus is started on this install." | As in section 5 |
| B3 (slice 6, the timer) | The 0.6 s pause, no ring | The ring empties, in its tone scale |
| B4 (slice 8) | The row lands in the orchestrator's chat as "Legatus decision · …" | «Answered for you» |
| B5, second beat (slice 8) | Cut; the slide keeps the first and third beats | «Change» on the row |

## 6. Presentation variants

The three variants share every caption, label, actor, colour, timing and the
player's frame and controls (section 7). They differ in one thing: how the
storyboard is staged. All three draw the stage as HTML and inline SVG at one
CSS pixel per pixel, so no label is ever scaled; a narrow stage gets its own
layout at the same scale.

Stage sizes, the same for every variant:

| Width of the step's content | Stage | Where |
|---|---|---|
| 600 px and wider (the 1440 dialog: 648 px inside the band) | the band's width × 168 | wide layout |
| Under 600 px (768 dialog: 400 px; 390 phone sheet: 334 px) | 334×280, centred | narrow layout |

If PR #4669 narrows the step's content at 1440, the wide layout still needs
600 px inside the band; below that the narrow layout applies.

### Variant 1: the map («схема, що складається»)

One diagram per show that stays on screen and gains a part with each slide.
The task card (Show A) or the form (Show B) is the token that travels it.

- **Change between slides:** nothing slides away. The new slide's parts fade
  and rise 8 px into place (200 ms), its arrow draws from its source
  (400 ms), and the token glides along it (600 ms). Parts from earlier slides
  keep their words at full tone and turn their strokes and fills quiet, so
  the eye goes to the new part. Back runs the same steps in reverse. The last
  slide of each show restores full tone everywhere: the whole map.
- **Show A, wide:**

```
 You ───message──▶ Orchestrator ──task──▶ ┌ Inbox ┬ In progress ┬ Waiting ┬ Done ┐
  │                 ▲  │ │                └───────┴─────────────┴─────────┴──────┘
 [Needs you]◀─form──┘  │ └─────── deploy ─────────────────────────────┐
 [Reports]             └─ questions ─ Builder ⇄ Reviewer ──PR──▶ main    Deployer ▶ server
```

  The left column is the person's side and mirrors the product: the
  orchestrator's chat with its **Needs you** and **Reports** tabs. The right
  side is the board above and the lane below. The deploy path runs from the
  orchestrator to the deployer through the gap between the board and the
  lane; nothing joins `main` to the deployer, so a merge never reads as a
  deploy.
- **Show A, narrow:** three bands, top to bottom: You, the orchestrator and
  (from A6) the deployer and the server in one row, with the Needs you and
  Reports tabs under them; the board's four columns (the Waiting column
  narrower, so the card's longest word keeps its padding); the lane in one
  row (builder, reviewer, merge, `main`). Nothing pans.
- **Show B, wide:** You with the sun or moon and Needs you with its forms
  on the left; Legatus with a small drawn switch and its state word above
  the "This install" frame in the middle; atlas's card and lane, then the
  log, on the right. The form is the token: orchestrator → Needs you →
  Legatus → orchestrator. Needs you keeps one count per form drawn under it.
- **Show B, narrow:** Legatus and the drawn switch on top, the install frame
  under them, then atlas's card beside Needs you and its forms, then the
  log.
- **Strength:** the operator asked for diagrams; this is one, and at the end
  the person has seen the whole logic as one picture. **Risk:** density in
  the narrow layout; the critic measures it (section 9).

### Variant 2: scene by scene («сцена за сценою»)

Each slide is its own small scene with only its two or three actors, drawn
larger (40 px avatars on a desktop, 36 px on a phone, labels 13 px).

- **Change between slides:** the outgoing scene moves 24 px left and fades
  while the incoming one arrives from 24 px right (320 ms); Back mirrors it.
  The task card (Show A) or the switch (Show B) stays fixed in the stage's
  top-left corner across scenes; only its column name or position updates
  (crossfade, 200 ms), so one object ties the scenes together.
- **Strength:** the easiest to read at 390 px; each step stands alone.
  **Risk:** the whole logic is never on screen at once.

### Variant 3: the timeline («часова шкала»)

Dropped after the first visual critique, 2026-12-01: its blocks carried the
logic in words (Request, Task, Form, Merge…), its actors shrank to 14 px
avatars inside cells, and on a phone the lanes stood 8 px apart, so every
connector shrank to a bare arrowhead. Giving it the actors and objects of
variants 1 and 2 would have made it a third copy of them. The description
stays as the record.

A sequence chart: one lane per actor, time running left to right on a
desktop and top to bottom on a phone, one time column per slide.

- **Lanes:** Show A: You · Orchestrator · Agents · Board. Show B: You · Needs
  you · Legatus · Orchestrator, over a shaded night band from 22:00 to 08:00
  behind slides B1 and B3.
- **Change between slides:** the playhead moves to the next time column
  (600 ms); that slide's event blocks grow from the playhead by revealing
  their width (a clip, never a scale), and its connectors draw between lanes.
  Earlier columns stay. Seven columns of 92 px fill the wide stage; seven
  rows of 40 px fill the narrow one, with lanes as four 83 px columns.
- **Strength:** Show B's "why" reads at once: with the switch off the form's
  block stretches across the night; with it on the block is short and the
  work continues. **Risk:** a sequence chart reads like an engineering
  diagram to a newcomer.

### Recommendation

**Variant 1 for both shows.** It is the diagram the operator asked for, it
ends on the whole map, and the token is the same card the board will show.
Both shows on one step in the same style read as one product. Variant 3's
night band carries over into variant 1 as the sun and moon over You and the
small clock in B1. If the critic cannot get variant 1's narrow layout whole
and legible at 390 px, variant 2 is the fallback.

## 7. The player: paging, autoplay and access

One player component serves both shows, in the existing accent band (Show A)
and inside the Legatus frame (Show B).

### 7.1 Layout

- **Wide** (step content 600 px and over): one header row with the caption on
  the left (15 px semibold, up to two lines) and the controls on the right;
  the stage under it. The band grows from about 126 px to about 242 px.
- **Narrow:** caption on top with two lines reserved, so slides never shift;
  the stage; the controls in a row under it, in thumb reach.
- The stage sits on `bg-sunken` with the 8 px radius of today's picture well,
  inside the band's `accent-soft` frame. The player adds no filled button;
  Create stays the step's only one.

### 7.2 Controls

| Control | Wide, fine pointer | Narrow or coarse pointer |
|---|---|---|
| Back, Next | 32 px icon buttons (‹ ›), ghost style, with labels for assistive tech | 44 px |
| Position | one dot per slide, 6 px, the current one a 16×6 accent pill; each dot a button with a 24 px target | the counter "3 / 7", tabular figures |
| Pause / Play | 32 px icon button, shown while the show is playing by itself or paused | 44 px |
| Play again | Next becomes ↻ on the last slide | the same |
| Swipe | — | a horizontal swipe on the stage pages; it locks to an axis after 10 px so the sheet still scrolls vertically |

Buttons use the product's ghost button and focus ring (`focus-visible:ring-2
ring-accent/40`). In the prototype, the variant controls around the player
take their own class prefix (`xp-`), apart from the product's.

### 7.3 Autoplay

- Show A plays by itself once per opening of the guide, when at least 60% of
  the player is in view and the page is visible. Show B plays when its
  disclosure is opened, which the person asked for.
- It stops for good at the last slide and at the first interaction with the
  player (a press, a key, a swipe). It holds while the pointer rests on the
  player or focus is inside it, and while the page is hidden.
- Pause stays visible whenever it plays by itself, because the movement lasts
  longer than five seconds (WCAG 2.2.2).
- Returning to the step later in the same opening shows slide 1, paused.
  Nothing is stored.

### 7.4 Reduced motion

Under `prefers-reduced-motion: reduce` nothing moves: no autoplay, no token
trip, no slide movement, no drawing arrows. Each slide shows its final
picture, with every part in its place and the token at its destination.
Paging swaps slides at once. Colour changes, such as the switch's On state,
still show. This matches the timer's rule in the Legatus build plan (slice
6).

### 7.5 Keyboard and screen readers

- The player is a `section` with `aria-roledescription` "slide show"
  («показ слайдів») and the label "How the orchestrator works" («Як працює
  оркестратор») or "How Legatus works" («Як працює Легат»). Each slide is a
  group labelled "3 of 7" («3 з 7»).
- The stage is `aria-hidden`. Each slide exposes its caption and its
  screen-reader line from sections 4 and 5.
- Tab reaches Pause, Back, the dots (wide layout) and Next, in reading
  order. With focus on
  any of them, ← and → page, and Home and End go to the first and last
  slides. Escape stays the dialog's close.
- The caption is a polite live region while the person pages and silent
  during autoplay, so autoplay does not talk over the step.
- The Show B disclosure is a button with `aria-expanded`; closing it returns
  focus to that button.

### 7.6 Text, contrast, theme and language

- Caption 15 px (`--text-title`); stage labels 12 px (`--text-ui`); pills 11
  px (`--text-label`); nothing smaller, and no label inside a transform that
  scales it.
- Words at 4.5:1 or better on their surface; arrows, rings and icons at 3:1
  or better. Light and dark come from the same tokens.
- Every caption, label, report line and screen-reader line exists in uk and
  en. No words live inside images, so nothing needs a second picture per
  language.

## 8. Where the shows open and where the person lands

| Show | Device | Opens from | After it ends or closes |
|---|---|---|---|
| A | desktop, 1440 and 768 | arriving on the Orchestrator step by Continue, from the step list, or reopening the guide from the menu | the last slide stays; focus does not move; Create waits in the footer |
| A | phone, 390 | the same step; the band moves to sit after the facts and the Legatus frame and before the notes | the same |
| B | every device | **How Legatus works** («Як працює Легат») under the switch, inside the Legatus frame | closing the disclosure returns focus to it, with the switch directly above |
| B | Settings → Roles | not offered (section 12) | — |

States of the step: the player stands in each of them (no project, no engine,
an existing orchestrator, signed out), because it explains the role and
claims nothing about this machine.

The phone order changes once: the band moves from after the notes to before
them. The rule "the facts come first" (`OrchestratorStep.tsx:285`) is kept;
only the notes and the band swap. With the notes first, the player would
start about 140 px above the footer at 390×844, so autoplay would rarely
begin.

## 9. Prototype plan

### 9.1 Files and driver

- `docs/design/onboarding-explainers/prototype/explainers.fixture.tsx`: the
  player and both shows in variants 1 and 2, chosen by query
  (`?variant=1&show=a&slide=3`, plus `motion=reduce`). It imports the
  product's `RoleAvatar`, tokens, lucide icons and the existing i18n keys;
  the new strings live in a local table in uk and en.
- `docs/design/onboarding-explainers/prototype/prototype.css`:
  `@import "../../../../src/app/globals.css"; @source "./";`, compiled by the
  driver and served as `/style.css`.
- One `describe("onboarding explainers prototype (docs/design/onboarding-explainers)")`
  block in `src/components/kanban/kanbanBoard.browser.test.tsx`, gated by
  `LLV_KANBAN_BROWSER_TEST=1`, `CHROME_BIN` and
  `LLV_ONBOARDING_EXPLAINERS_PROTOTYPE=1`. It serves the docs fixture as the
  entry (`serveEvidenceFixture(out, "<the fixture>", { "/style.css": … })`,
  `issue1695BrowserHarness.ts:846`); the fixture imports the board fixture,
  which mounts itself (`issue1695Evidence.fixture.tsx:6231`), and adds the
  player from a second root through portals, found with a
  `MutationObserver`. The block opens the real guide on
  the Orchestrator step the way the installer guide block does
  (`?scenario=orchestrator-first&guide=installer`, `llv:open-onboarding`); the
  player goes into the band (Show A) and after the Legatus row (Show B), with
  the band's old children hidden by prototype CSS. No product file changes,
  and no new driver file.

### 9.2 Frames and videos

All under `$LLV_EVIDENCE_DIR/onboarding-explainers/`, never in the tree.

- **Slide frames:** each slide's final picture, for variants 1–3, Shows A
  and B, at 1440, 768 and 390, uk and en, light and dark: 3 × 12 × 3 × 4 =
  432 frames, named `v<variant>-<show><slide>-<width>-<lang>-<theme>.png`.
- **Step frames:** the whole Orchestrator step's first screen with the player
  on slide 1, and with Show B open, at 1440 and 390, both languages and
  themes (16 per variant).
- **Mid-movement frames:** one per slide at 1440 en light, halfway through
  its main movement, for the critic to judge motion paths.
- **Reduced motion:** every slide at 390 uk dark under `reduce`, plus a
  reading that `document.getAnimations()` is empty after each page.
- **Videos:** Playwright `recordVideo` of each show playing by itself, per
  variant, at 1440 uk light, 1440 en dark, 390 uk dark and 390 en light:
  24 videos of 25–35 s.
- `manifest.json` with every frame, video and reading.

Run it through `scripts/gate-slot.sh` with `LLV_GATE_RUNNER=off`, so the
frames and videos land in this machine's `$LLV_EVIDENCE_DIR` (a remote gate
runner would keep them on its own host); with a private HOME, TMPDIR and state directory,
`LLV_VIEWER_CONTROL_URL` on a closed port, `umask 022`, `GIT_*` and
live-state `LLV_*` variables cleared except `LLV_EVIDENCE_DIR`, and a short
Chrome TMPDIR.

### 9.3 What the driver reads on every frame

Each reading must be able to fail: one frame with planted defects (a 10 px
label, two overlapping labels, a caption pushed out of the band) must report
each kind before the real frames run.

- The caption is whole on screen, measured from text ranges, at its reserved
  height; it fits two lines on the narrow layout.
- No stage label is under 12 px (pills 11 px) after any transform; no two
  labels' text ranges intersect; no label leaves the stage.
- Counts on the stage match the product's lists: four board columns with
  their product names; the slide total equals the dots or the counter.
- Contrast: words 4.5:1, strokes and icons 3:1, in both themes.
- Controls: 32 px on a fine pointer, 44 px on touch; one filled button in
  the dialog; no sideways scroll in the dialog.
- Keyboard: → pages, Home and End jump, Tab order is Pause, Back, dots,
  Next; autoplay stops after the first key.
- The live region is silent during autoplay and reads the caption after a
  manual page.

### 9.4 Critic checks

The visual critic judges each variant at every width, language and theme by
the role rules, and also:

1. Does a person who reads no caption follow the logic from the pictures
   alone? The critic writes down what it understood per slide from the
   slide frames with captions masked.
2. Is each slide's new part the most prominent thing on it?
3. Does the narrow layout show the whole picture without panning, and is
   every label legible?
4. Do the two shows read as one product with the step around them?
5. Is any slide claiming behaviour `main` does not have (table 5.6)?

### 9.5 Questions for the operator at publication

Every question comes with the frames and videos, and the recommended answer
first.

1. Which variant for the orchestrator show? **1** (recommended), 2, 3.
2. Which variant for the Legatus show? **The same as the orchestrator show**
   (recommended), 1, 2, 3.
3. Should the orchestrator show play by itself once when the step opens? **Yes,
   once, with Pause** (recommended); no, it waits for Play.
4. Where does the Legatus show sit? **Behind "How Legatus works" under the
   switch** (recommended); open under the switch from the start.

## 10. Build notes for the later lane

- A new `src/components/onboarding/explainers/` holds `ExplainerPlayer.tsx`
  and two slide tables (`orchestratorShow.ts`, `legatusShow.ts`): per slide
  the parts, their positions per layout, the beats and the caption keys.
  Movement uses CSS transitions and the Web Animations API, transforms and
  opacity only; no animation library (the product has none) and no media
  files, so nothing needs a privacy-gate media manifest or a second picture
  per language.
- `OrchestratorStep.tsx`: the band's `SeatSchematic` and `line1`–`line3` give
  way to the player; the narrow order swaps the band and the notes. The
  disclosure and Show B sit in the step's Legatus frame after `<LegatusRow>`,
  so `LegatusRow` and Settings stay unchanged. `SeatSchematic` then has no
  user and goes; the three other unused schematics are separate cleanup.
- If PR #4669 lands plain sentences about Legatus or new bullet lines in the
  band, the player replaces them, so each fact stands once on the step. The
  row's own Off/On hint stays.
- New i18n keys in uk and en: the 12 captions, the 12 screen-reader lines,
  the stage labels (You, the request, "fix", Merge, Deploy, "This install",
  "Only you", the report lines, the log row, Change), the controls and the
  two region names. Existing keys are reused for roles, columns, tabs, the
  recommended pill and the switch label.
- Tests: DOM tests of paging by button, key and swipe, the autoplay stop
  rules, reduced motion (a `matchMedia` stub), and the disclosure's focus.
  Rendered evidence through the installer guide block of the kanban driver.

## 11. Alternatives considered for placement

| Option | What it gives | Deletion check | Verdict |
|---|---|---|---|
| **Show A in the step's band; Show B in a disclosure under its switch** | Each show stands next to what it explains; no new step or window | Remove the band: the step loses its only picture, which the operator asked to rework and keep. Remove the disclosure: Legatus stays a switch with one hint line, the state the operator called unclear | Chosen |
| A new numbered step "How it works" before Orchestrator | The most room | Remove it and nothing is lost on the way to an orchestrator; it adds a press to the guide the operator called heavy | Rejected |
| A full-body view opened by a Play button | Room for a larger stage | A show behind a button on a step full of facts is rarely opened; and its larger stage would reflow at 768 anyway | Rejected |
| One player in the band with an Orchestrator / Legatus switcher | One player | Moves Legatus's explanation away from its switch and adds a tab control the step has no other use for | Rejected |
| Shows on the welcome cover | Seen first | The cover's job is the accounts found; the orchestrator and Legatus are not chosen until the last step | Rejected |

## 12. Deferred — not currently justified

- **Show B in Settings → Roles.** The requirement names onboarding. The same
  disclosure fits beside the same row later; installs that skipped the guide
  reach Show B by reopening it from the menu.
- **Explaining a real pipeline when the orchestrator opens the first one**
  (#2166 §9). Show A teaches the loop once; teaching it on live data is its
  own change.
- **Telegram in Show A.** It is optional, and saying so needs words.
- **Legatus's other duties** (deploys, detectors, capacity, build plan slices
  11–12) and linked machines. The onboarding switch governs forms only.
- **Remembering that a show was seen,** a looping autoplay, sound or voice-over,
  and clickable parts of the stage that open details.
- **Video, GIF or Lottie assets.** They would need a translation per
  language, a media manifest for the privacy gate and a new dependency.

## 13. Validation against the requirement

| Requirement | Where it is met |
|---|---|
| Rework the orchestrator diagram, keep a diagram | Show A replaces the band's picture in place (sections 4, 8) |
| Explain Legatus: what, how, why | B2 what, B3–B4 how, B1 why, B5 control (section 5) |
| Animated slide-show the person pages through, smooth transitions | sections 6 and 7 |
| Minimal text; the logic reads from the animation | one caption of at most 60 characters per slide; the masked-caption check in 9.4 |
| Asks, task, build/review/fix, merge, deploy, forms and who answers, board and reports | A1–A7 |
| One switch, off by default; answers waiting forms with the recommended option; log; override and switch-off; why | B1–B5, true to `main` per 3.3 and 5.6 |
| 2–3 numbered variants, all critiqued | section 6; critic checks 9.4 |
| Frames and videos out of the tree; existing drivers; 1440 and 390, light and dark, uk and en | section 9 (plus 768) |
| Product code unchanged in this lane | this document and the prototype under `docs/` only |
