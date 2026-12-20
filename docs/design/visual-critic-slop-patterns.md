# Visual critic: AI-slop patterns and comparison with a design reference

Research in design mode for pipeline 7389fe40. Code citations are to `main`
at 6b41fa2d (2026-12-09), which was also the remote `main` when this was
written. Public sources were retrieved on 2026-12-09 at about 12:30 UTC; §2
lists each one with its HTTP status and size.

## Originating requirement

The operator, 2026-12-09 at about 13:32 Kyiv time (11:32 UTC), relayed by
Legatus into the board task this pipeline serves. The conversation is private,
so this is a paraphrase. The operator had seen another developer's project
template that carries quality gates and a visual-diff skill: the skill builds a
page one-to-one from a design and makes a pixel-perfect diff against it. The
operator said that they already build many such things into Delegatus and might
extend the critic with known patterns. Their examples were too many identical
rectangular cards, the default shadcn look, and repeated information. Legatus
added that the rendered rules already say "Show a fact once per surface", and
that nothing names AI-slop UI patterns or compares a result with a design
reference.

The pinned specification asks for four things, answered in §3 to §6 and in the
operator decisions at the end:

1. A catalogue of known AI-slop UI patterns with sources, each stated as a
   measurable rule that RENDERED_RULES and the visual critic's rubric can use,
   detectable from the DOM, geometry or a screenshot, with no taste judgement.
2. Whether a pixel-diff step against a design mockup is needed when a brief
   supplies one: candidate tools, thresholds, masking of dynamic content, and
   where it lives. Only the existing drivers may carry it (AGENTS.md:401–427).
3. Where to embed it: the visual-critic role, the prototype lane, and the
   builder with `domain=frontend`.
4. Three to six operator decisions with options and one recommendation each.

## Short answer

- **Catalogue (§3).** Twelve rules, AS1 to AS12. Each has a count or a
  geometric threshold and a way to detect it from a frame and from the DOM.
  AS1, AS5, AS6, AS7 and AS11 give numbers to words the critic already uses
  ("many identical elements side by side", "a fact shown twice", "counters",
  "technical text, ids, paths", "cramped or uneven spacing"). AS2, AS3, AS4
  and AS6 generalise clutter checks this repository already measures for one
  prototype. The rest come from Anthropic's frontend guidance, design-system
  guidance and three public slop catalogues. Patterns that depend on taste
  (fonts, palettes, centred layouts) are left out (§3.4).
- **Design reference (§4).** A comparison step is needed: builders are told to
  follow the approved design, and nothing checks that they did. A
  pixel-perfect gate is not needed. Delegatus's references are prototypes built
  in HTML, and the product renders different data, so a pixel threshold would
  fail on every frame. The critic should put the reference and the product
  frame side by side and report structural differences. A pixel diff should
  only point to where they are. It should become a pass/fail threshold only
  when both images come from the same renderer and fixture. That needs no new
  dependency: `sharp` and Playwright's own screenshot masking are already
  installed.
- **Placement (§5).** Put the full catalogue and the reference step in the
  visual critic's scaffold. Add a one-sentence self-check for builders in
  frontend and prototype mode. Leave RENDERED_RULES at its current length. The
  reviewer's scaffold has about 160 characters left under the 12,000-character
  cap, so any growth of RENDERED_RULES would cut the end of the reviewer's
  working rules.

## 1. Where the rules live today

### 1.1 Prompt text on main

| What | Where | Content that matters here |
|---|---|---|
| `RENDERED_RULES` | `src/lib/roles/defaults.ts:123` | 1,009 characters: states, widths, languages, themes, the defining element, no overlap or clipping (measured from text ranges), inert modals, contrast and target floors, "Show a fact once per surface", distinct words for neighbouring states, colour alone tells states apart for nobody. |
| `RENDERED_JUDGING` | `src/lib/roles/defaults.ts:124` | The judging form of the same rules, which the reviewer (`:290`), the architect (`:328`) and the visual critic (`:236`) read. |
| Builder guidance | `src/lib/roles/registry.ts:115` (`FRONTEND_GUIDANCE`), `:141–144` | `domain=frontend` gets `FRONTEND_GUIDANCE` plus `RENDERED_RULES`. Prototype mode gets `RENDERED_RULES`. Fix rounds in frontend get both as well. `FRONTEND_GUIDANCE` already forbids "new colour, font, pill or card shape, or decorative label the brief does not ask for". |
| Critic classes | `src/lib/roles/defaults.ts:228–229` (`VISUAL_CRITIC_CLASSES`) | Three classes in taste words: ugliness ("cramped or uneven spacing, wrong emphasis … visual noise"), information the operator does not need ("technical text, ids, paths, counters, debug detail, a fact shown twice"), unclear use ("clutter … many identical elements side by side"). Added on 2026-10-13 (#2798). |
| Critic body | `src/lib/roles/defaults.ts:220–238`, role at `:414–420` | Frames: the prototype's frames as given, or product frames the critic produces through the existing drivers at 1440x900, 1000x700 and 390 px, in every language and theme. It reports only what a frame shows, and every finding names its frame. The body says nothing about a design reference. |
| Prototype lane text | `src/lib/pipelines/prompts.ts:59`, `:176–178` | Prototype, builder, architect and critic stages read the lane shape: prototype → visual-critic (onFail proto-fix, two rounds, park) → publish. |
| Critic gate | `src/lib/prototypeReview/criticGate.ts:15–16`, `:24` | A prototype is published only after a critic pass, an eligible fix pass, or an operator skip. |
| Frame metadata | `src/lib/prototypeReview/types.ts:52–58` | A published frame carries a caption, a width and a language. It has no theme and no state, so matching a reference frame relies on the file name. |

### 1.2 Room left under the scaffold cap

A stage stores at most `MAX_SCAFFOLD_LENGTH` = 12,000 characters
(`src/lib/roles/limits.ts:3`). `src/lib/pipelines/roles.ts:71–75` trims the
body to fit the cap minus the safety fences. A trim cuts the end of the body,
where the working rules are. The table below was measured on 2026-12-09 at
about 12:40 UTC, at 6b41fa2d. A short Bun script imported `ROLE_DEFAULTS` and
`roleScaffoldBody` and printed each body's length. It ran with a private HOME,
XDG directory, state directory and TMPDIR, and with the control URL on a
closed port. Parameter values were short (`diffSource` was one character). The
fence column is the joined fence text. "Left" also subtracts about 40
characters for the fence block's heading, so it is approximate.

| Role and parameters | Body | Fences | Left, approximately |
|---|---:|---:|---:|
| visual-critic | 9,229 | 162 | 2,570 |
| architect, design | 9,917 | 162 | 1,880 |
| builder, prototype | 10,084 | 418 | 1,460 |
| builder, plain, frontend | 10,423 | 418 | 1,120 |
| builder, prototype, frontend | 10,427 | 418 | 1,115 |
| builder, apply-fixes, frontend | 11,152 | 418 | 390 |
| reviewer, correctness, one pass | 11,626 | 172 | 160 |

A real reviewer stage has a longer `diffSource` and less room. This table is
the main constraint on §5: RENDERED_RULES reaches the reviewer and the frontend
fix builder, and neither can take the catalogue.

### 1.3 What the drivers already measure and compare

- **Clutter readings for one prototype.** The memory-profile prototype's second
  round (`docs/design/prototypes/memory-profiles/VISUAL.md` §5, lines 538–566,
  merged in #4706) added thirteen clutter checks. The same file gives the reason (§1
  and the opening of §5): the rejected first round "passed every legibility
  reading", and the operator still rejected it as cluttered. The kanban driver measures
  those checks in the page (`src/components/kanban/kanbanBoard.browser.test.tsx:5638–5870`):
  filled primary buttons, bordered secondary buttons on the first screen,
  bordered or tinted boxes inside the page, accent-coloured text, allowed text
  sizes, explanation lines, one action label repeated more than three times,
  zero counts outside «Details», and column width. These are the native
  precedent for AS2, AS3, AS4 and AS6.
- **Pixel comparisons with `sharp`.** `src/components/kanban/issue1695BrowserHarness.ts:2844–2863`
  compares a legacy and a current drawing of the attention ring. A pixel counts
  as different when one channel differs by more than 48, and the check fails
  above 2 % of the ring's pixels. `kanbanBoard.browser.test.tsx:944–959`
  checks that frozen timeline labels keep their painted words when time is
  zoomed. There a pixel counts when a channel differs by more than 20, and the
  check fails at 1 % of the label's pixels. `sharp` 0.35.5 is a runtime
  dependency (`package.json:68`).
- **A side-by-side sheet with design frames.** The header-menu case of the
  kanban driver (`kanbanBoard.browser.test.tsx:13480–13490`, `:13862–13911`)
  reads a design lane's `today/`, `v2/` and `v3/` frames through
  `LLV_HEADER_MENU_DESIGN`. It writes one sheet that shows today · variant 2 ·
  variant 3 · built. This is the precedent for §4.
- **Native masking.** `playwright-core` 1.62.1 (`package.json:84`) has
  `page.screenshot` options for `animations: "disabled"`, `caret`, `mask`,
  `maskColor` and `style` (`node_modules/playwright-core/types/types.d.ts:25850–25957`),
  and `page.clock.setFixedTime` (`:20204`). The repository has no
  `@playwright/test`, so `toHaveScreenshot` is not available. Its capture
  options (masks, animations, caret, injected style) are on the screenshot
  call itself; only its comparison is missing.

### 1.4 Earlier answers

Transcript and memory searches, scoped to the project and unscoped ("AI slop UI
patterns visual critic shadcn identical cards", "pixel diff design mockup
visual-diff-verification", "pixel-perfect diff design critic patterns", the
operator's own phrase about extending the critic), found no earlier design
for AI-slop rules or for comparing a build with a design. The project's working
notes do record five related operator verdicts, paraphrased here:

- On 2026-10-05, a separate popover with extra buttons for a capability the
  existing model selector could carry was rejected: the operator wanted no new
  UI there.
- On 2026-10-06, a redesign concept was rejected as overloaded with text,
  borders and cards.
- On 2026-10-12, first-round prototypes were rejected for too many cards and
  buttons and no clear place to tap. This led to the critic gate.
- On 2026-10-12, a wide text pill for a status inside a row was rejected in
  favour of a small dot with a short popover.
- On 2026-12-01, the memory-profile round described above was rejected.

They correspond to AS1 to AS6 and AS12 below, and the status-dot preference
is a rule for this project (§3.5). No public source is needed to justify them
for this product.

## 2. Sources

Each page was saved with `curl` and read as text, and the quotes below were
checked against the saved copy. Status and bytes are as retrieved.

| Id | Source | Kind | Date | Retrieval |
|---|---|---|---|---|
| A1 | Anthropic, `frontend-design` skill, `skills/frontend-design/SKILL.md` in github.com/anthropics/skills | Vendor guidance for models | last changed 2026-09-03, commit 41bbe19d1a1a | 200, 9,390 B |
| A2 | Anthropic, "Improving frontend design through Skills", claude.com/resources/articles/improving-frontend-design-through-skills | Vendor article | 2025-11-12 | 200, 595,472 B (HTML) |
| I1 | impeccable, `crates/live/assets/antipatterns.json` in github.com/pbakaus/impeccable (Apache-2.0); 62 rules, with a browser detector beside it | Practitioner catalogue with detector | last changed 2026-11-17, commit 008bbd175cd8 | 200, 23,728 B |
| P1 | pixelslop 0.3.8, `dist/skill/resources/ai-slop-patterns.md` (npm, Apache-2.0); 26 visual patterns with in-page detectors and false-positive guidance | Practitioner catalogue | published 2026-07-16 | 200, 34,225 B |
| W1 | @wystack/agent-kit 0.12.0, `references/anti-patterns.md` (MIT), "Adapted from impeccable v1.3.0" | Practitioner catalogue | published 2026-06-11 | 200, 5,033 B |
| G1 | GOV.UK Design System, Button, design-system.service.gov.uk/components/button/ | Design system | current | 200, 105,227 B |
| AT1 | Atlassian Design System, Button usage, atlassian.design/components/button/usage | Design system | current | 200, 834,829 B |
| N1 | Nielsen Norman Group, "Cards: UI-Component Definition", nngroup.com/articles/cards-component/ | Research-based guidance | 2016-11-06 | 200, 205,346 B |
| N2 | Nielsen Norman Group, "Icon Usability", nngroup.com/articles/icon-usability/ | Research-based guidance | 2014-07-27 | 200, 204,248 B |
| SH1 | shadcn/ui: `apps/v4/registry/new-york-v4/ui/card.tsx` on GitHub, and ui.shadcn.com/docs/theming.md | Library defaults | current | 200, 1,977 B and 12,665 B |
| WC1 | W3C, Understanding WCAG 2.2 SC 2.5.8 Target Size (Minimum) | Standard | current | 200, 66,201 B |
| WC2 | W3C, Understanding WCAG 2.2 SC 1.4.11 Non-text Contrast | Standard | current | 200, 203,753 B |
| WC3 | W3C, Understanding WCAG 2.2 SC 1.4.1 Use of Color | Standard | current | 200, 43,819 B |
| T1 | pixelmatch README, github.com/mapbox/pixelmatch | Tool | main | 200, 6,490 B |
| T2 | odiff README, github.com/dmtrKovalenko/odiff | Tool | main | 200, 16,271 B |
| T3 | Playwright docs: `docs/src/test-snapshots-js.md` and `docs/src/api/params.md` in github.com/microsoft/playwright | Tool | main | 200, 6,632 B and 89,221 B |
| T4 | looks-same README, github.com/gemini-testing/looks-same | Tool | master | 200, 6,211 B |
| T5 | BackstopJS README, github.com/garris/BackstopJS | Tool | master | 200, 53,784 B |
| T6 | pixel-check README, github.com/ketcx/pixel-check (MIT, last push 2026-03-05) | A public skill of the kind the operator saw | main | 200, 7,309 B |
| T7 | Figma REST API, file endpoints, developers.figma.com/docs/rest-api/file-endpoints/ | Tool | current | 200, 90,120 B |

**How much weight each kind carries.** A1 and A2 are what the model vendor
itself tells models to avoid. A2 names the cause: "it will almost always
conform to Inter fonts, purple gradients on white backgrounds, and minimal
animations. The issue? Distributional convergence." G1, AT1, N1 to N2 and WC1
to WC3 are normative guidance. I1, P1 and W1 are practitioner opinion with
detectors. None reports a measured study, and P1 has its own false-positive
section ("Card layouts are a valid pattern … The slop signal is when every card
is identical and cards are used for content that doesn't need containment").
Where a rule below rests only on practitioner catalogues, it is limited to what
a count or a computed style can show.

**The kind of skill the operator saw.** T6 is a public example: "Uses
ImageMagick for pixel diffing and Claude Code's multimodal vision for
intelligent discrepancy analysis". It fetches a Figma frame through the REST
images endpoint (T7: `GET /v1/images/:key`, which needs the `file_content:read`
scope and takes a `scale` from 0.01 to 4) or takes a local image. The other
developer's own skill was not available to read.

## 3. Catalogue: AI-slop patterns as measurable rules

### 3.1 How every rule is applied

- **Scope.** A rule applies to a surface or state the change adds or reshapes.
  The unchanged product around it is context.
- **Unit.** One screen is one viewport at the frame's size: the first screen,
  and each scrolled screen the evidence shows. Only text and elements a person
  can reach count. Anything under an `inert` overlay, a closed `<details>` or
  `visibility: hidden` is out, as the existing readings already do
  (`kanbanBoard.browser.test.tsx:5658`).
- **Exemptions.** Three apply to every rule. E1: the requirement, the pinned
  specification or the operator's chosen variant asks for the pattern. A1 says
  the same: "the brief's own words always win". E2: the base revision's frame
  of the same state already shows it. It is then a deferral note under the
  review impact rule (`defaults.ts:103`), and the change is not charged with
  it. E3: the rule's own exemptions, listed with it. The critic names the
  exemption it applies.
- **A breach is a finding** with the frame (surface, width, language, theme)
  and the count or measurement, as `RENDERED_JUDGING` already requires. The
  critic adds no rule of its own under these names. Decision Q2 settles what
  happens to observations no rule measures.
- **Detection.** "Frame" means the critic can count it on the PNG. "DOM" means
  the driver or the critic can read it with `getComputedStyle`, element boxes
  and text ranges in the page. In a prototype review the critic has only
  frames, so every rule below can be counted on a frame. The DOM route makes it
  exact where a driver exists.

### 3.2 The rules

**AS1 · Identical boxes** (operator example 1)

- Rule: three or more sibling content boxes with the same size, the same chrome
  and the same set of fields, on one screen, where the requirement shows no
  cards. Homogeneous items go into list rows or a table.
- Threshold: 3 siblings. Same size means width and height within 4 px. Same
  chrome means the same border, radius, fill and shadow. Same fields means the
  same sequence of text roles inside.
- Frame: count boxes of one shape in a row, column or grid. DOM: group siblings
  of at least 100×80 px by rounded box size, computed border, background and
  box-shadow, and child element count within ±2 (P1 #7 uses the same signature).
- Exempt (E3): an image gallery, and controls such as chips or buttons (AS3
  covers those).
- Sources: A1 calibration item 4, "the SaaS-card kit: content chopped into
  identical rounded cards, one border-radius on everything regardless of
  hierarchy, the same soft grey shadow (rgba(0,0,0,.1)) under each, and
  gradient washes as decoration". N1: "Cards work best for collections of
  heterogeneous items (i.e. not all the content is of the same basic type)",
  and "Card layouts are less scannable than lists". I1
  `gpt-thin-border-wide-shadow`, P1 #7, W1 "Side-Tab Cards", VISUAL.md §1.2.

**AS2 · Box inside a box**

- Rule: no content box (a border on three or more sides, a fill that differs
  from its parent's, or a shadow, at least 24×24 px) sits inside another
  content box.
- Threshold: nesting depth 2 is a breach.
- Frame: an outlined or tinted region inside an outlined or tinted region. DOM:
  for each box, walk its ancestors with the box test of
  `kanbanBoard.browser.test.tsx:5792–5802`.
- Exempt (E3): form controls (fields, selects, switches, checkboxes), buttons,
  menus, popovers, dialogs, the window frame, code blocks and images.
- Sources: I1 `nested-cards` ("Cards inside cards create visual noise and
  excessive depth."), P1 #9, W1 "Cards on Cards", VISUAL.md §1.3 (16 tinted
  boxes on one phone page) and §5.3.

**AS3 · Repeated action**

- Rule: one visible action label (its text, or its accessible name for an icon
  button) appears at most three times on one screen. A fourth copy means one
  action on a selection, or a per-row menu.
- Threshold: more than 3.
- Frame: read and count the labels. DOM: count `button`, `a` and
  `[role=button]` by normalised label (`kanbanBoard.browser.test.tsx:5819–5827`).
- Exempt (E3): a per-row icon control the product already repeats in every row
  of a list, such as remove or the row menu (E2 usually covers it too).
- Sources: VISUAL.md §1.2 (six identical «Only on that machine» buttons) and
  §5.7, P1 source pattern S14, and the operator's 2026-10-12 verdict (§1.4).

**AS4 · One main action**

- Rule: at most one button in the filled primary style per page, dialog or
  panel. A state with a main action has exactly one.
- Threshold: more than 1 per region.
- Frame: count filled accent buttons. DOM: buttons whose computed background is
  opaque and equals the primary token's colour.
- Sources: G1, "Avoid using multiple default buttons on a single page. Having
  more than one main call to action reduces their impact, and makes it harder
  for users to know what to do next." AT1, "Only include one primary button or
  call to action (CTA) in a page or area." P1 #20, W1 "Every Button Primary",
  VISUAL.md §5.1.

**AS5 · A fact once** (operator example 3; a measurable form of "Show a fact once per surface")

- Rule, three cases on one screen:
  - one value of one item (a status word, a name, a count, a time, a number
    with its unit) is visible twice;
  - more than 40 % of the words in the line directly under a heading are
    words of that heading;
  - one literal text of three or more characters, other than an action label,
    appears three or more times inside one card or panel.
- Threshold: as stated. Words count when they have four or more letters.
- Frame: read. DOM: normalised visible text nodes, grouped by the nearest item
  or panel container. The heading test compares words of four or more letters
  in the heading and in its next sibling (P1 #19 uses > 0.4).
- Exempt (E3): a table's column header beside its cells, and a value shown in
  a window over an inert board, since the board text is unreachable.
- Sources: the operator's example, RENDERED_RULES (`defaults.ts:123`), I1
  `repeated-container-text` ("The same literal text rendered three or more
  times in structurally different spots inside a single card or panel is
  redundant messaging"), P1 #19, W1 "Redundant Heading + Intro", VISUAL.md
  §1.5.

**AS6 · Empty numbers**

- Rule: a labelled count or metric whose value is 0, empty, «—» or "n/a"
  stays inside a collapsed details area, unless that zero is the state's
  defining fact (for example "No tasks yet").
- Threshold: 1.
- Frame: read. DOM: text nodes matching `(^|[\s:·])0$` outside a details
  container (`kanbanBoard.browser.test.tsx:5829`), plus empty or dash values
  that follow a label.
- Sources: VISUAL.md §1.4 (42 labelled numbers in one dry run, 21 of them 0)
  and §5.8, and the critic's "counters, debug detail" (`defaults.ts:228`).

**AS7 · Machine text**

- Rule: no visible text has the shape of an internal value: a hash or id
  (seven or more hex characters, a UUID), an absolute file path, a raw key
  (`snake_case`, `camelCase`, `dotted.key.path`), an ISO-8601 timestamp, a
  stack trace or a JSON fragment.
- Threshold: 1.
- Frame: read. DOM: patterns over visible text nodes. A pattern only points
  the critic at a candidate. It never decides alone, as the project's rule on
  detectors already says.
- Exempt (E3): a surface whose purpose is that value and that the requirement
  names, such as a commit, a file link or a log.
- Sources: the critic's "technical text, ids, paths" (`defaults.ts:228`). A1:
  "Name things by what users will understand in simple language, not by how
  the system is built. A user manages notifications, not webhook config."

**AS8 · Foreign values** (operator example 2: the default library look)

- Rule: every computed text colour, background, border colour, font family,
  font size, corner radius and shadow on the changed surface is a value the
  surrounding product already renders.
- Threshold: 0 new values.
- Frame: a colour, radius, shadow or type size that appears nowhere else on
  the screen or in the product's other frames. DOM: collect those computed
  values for the changed subtree and for the rest of the document, and list
  what only the subtree uses. I1's `design-system-*` rules do the same against
  a DESIGN.md file.
- Exempt (E3): none beyond E1. In a project that chose a component library's
  theme on purpose, its values are the surrounding values and pass.
- Sources: SH1 shows what the "default shadcn look" is in numbers. The theme
  ships `--radius: 0.625rem` and a `neutral` base colour, and the Card
  component's own class string is `flex flex-col gap-6 rounded-xl border
  bg-card py-6 text-card-foreground shadow-sm`. A1 item 4 (one radius on
  everything, the same soft shadow under each card). `FRONTEND_GUIDANCE`
  (`registry.ts:115`) already tells builders to reuse the colours, type,
  spacing and components the surrounding UI uses. What a frame or the DOM can
  show is a value foreign to the product, and such values are what make a
  surface look like the library's default.

**AS9 · Decoration that carries no information**

- Rule: none of these on the changed surface:
  - gradient-filled text (`background-clip: text` over a gradient);
  - a linear or radial gradient wash behind content;
  - a coloured glow (a box or text shadow whose colour is not a neutral
    grey);
  - a backdrop blur (`backdrop-filter`), which is also what makes "liquid
    glass";
  - an animation with `infinite` iterations on an element whose content does
    not change;
  - an easing curve that overshoots (`cubic-bezier` with a y value outside 0
    to 1).
- Threshold: 0 each.
- Frame: gradients, glows and blur are visible on a PNG. Animation and easing
  need the DOM, which is the only route for them.
- Exempt (E3): a live indicator tied to changing data may pulse (I1
  `pulsing-dot` makes the same exception).
- Sources: A2 ("purple gradients on white backgrounds"). A1 ("gradient washes
  as decoration"; "fade-and-slide-up entrances on each section and hover
  transitions on every card are the generic default and read as
  AI-generated"). I1 `gradient-text`, `dark-glow`, `radial-halo`,
  `pulsing-dot`, `bounce-easing`. P1 #1, #2, #3, #13. The operator's
  2026-10-06 decision to leave liquid glass out.

**AS10 · Template labels**

- Rule: none of these on the changed surface:
  - a small uppercase label with tracking wider than 0.05 em that sits as its
    own block directly above a heading;
  - numbered markers (01, 02, 03) on content that is not a sequence;
  - an arrow glyph appended to a button or link label;
  - a line that joins three or more facts with middle dots;
  - a rounded icon tile above each heading in a run of three or more.
- Threshold: 0 each.
- Frame: read. DOM: `text-transform` and `letter-spacing` of the block before
  each heading, patterns over control labels, and the shape and fill of the
  element before each heading.
- Exempt (E3): numbered steps of a real procedure. E2 covers a dot-joined meta
  line the product already uses for the same kind of content.
- Sources: A1, "template chrome that appears whatever the subject: a
  tracked-out ALL-CAPS eyebrow label above every heading; meta strings joined
  with middle dots ('A · B · C') … a '→' appended to link and button text".
  A1 also says "Before adding numbered markers, check the content really is a
  sequence." I1 `kicker-above-heading`, `icon-tile-stack`,
  `numbered-section-labels`. P1 #18. W1 "Iconitis".

**AS11 · Grouping by space** (a measurable form of "cramped or uneven spacing")

- Rule: the space above each heading is larger than the space between that
  heading and its own content. The gap between two sibling groups is larger
  than the largest gap between items inside either group.
- Threshold: strictly larger, measured in CSS px between the boxes.
- Frame: measure the pixel gaps. DOM: element boxes of headings, their
  previous block and their first content block, and of sibling groups and
  their children.
- Sources: I1 `heading-rhythm` ("the rendered space above it should exceed
  the space below it") and `monotonous-spacing`, W1 "Uniform Spacing".

**AS12 · New chrome** (the operator's rule of 2026-10-05)

- Rule: each control, popover, panel, pill or card shape that the changed
  state shows and its base frame lacks traces to a sentence of the requirement
  or to the chosen variant.
- Threshold: 0 untraced additions.
- Frame: side by side with the base frame. DOM: interactive elements by role
  and accessible name on base and head.
- Exempt (E3): none beyond E1. Without a base frame the rule is unmeasured. The
  critic says so in its summary and adds no finding (§5.2 gives prototype
  lanes a "today" frame for this).
- Sources: the operator verdicts of 2026-10-05 and 2026-10-12 (§1.4), and
  `FRONTEND_GUIDANCE` (`registry.ts:115`). A1: "cut any decoration that does
  not serve the brief".

### 3.3 Patterns the existing rendered rules already cover

These appear in I1 and P1 as "quality" patterns and need no new rule. RENDERED
already measures them: text occlusion and overflow (overlap and clipping,
measured from text ranges); low contrast (the contrast floor; WC2 adds 3:1 for
control boundaries, which VISUAL.md §5.12 measures); small targets (WC1: "at
least 24 by 24 CSS pixels"); colour as the only difference (WC3: "Color is not
used as the only visual means of conveying information"); placeholder content
("real data in every field").

### 3.4 Patterns left out, and why

- Overused fonts (Inter, Roboto, system fonts), cream or dark palettes, cyan
  on dark, pure black or white, italic serif headlines. These are taste: P1
  itself rates generic fonts severity 1 and calls them "sometimes the right
  call". A font or colour foreign to the product is caught by AS8.
- A flat type hierarchy (I1: heading and body less than 1.25× apart). This
  product's compact ramp is deliberate: the memory-profile direction merged in
  #4706 uses 15 px headings over 13 px body (VISUAL.md §5.5), which is 1.15×.
- Centred layouts, hero metric layouts, modal overuse and decorative
  sparklines. These are judgement about marketing pages or need knowledge of
  the task. The visual critic's existing classes keep them visible as
  observations.
- Icon labels. N2 says "Icon labels should be visible at all times". This
  product uses icon buttons with names and tooltips, which its header capture
  measures. A visible label on every icon would contradict the operator's
  compact header.
- Choices drawn as a wall of buttons (VISUAL.md §5.2). Telling exclusive
  choices from separate actions needs semantics a count cannot give.

### 3.5 Rules for this project only

The memory-profile round's own limits (exact type sizes, a 640 px column,
explanation at most two lines at 390 px) and the operator's status-dot
preference are this product's taste, which other Delegatus users do not share.
They belong in the project's learned rules for its visual critic and frontend
builders, applied by the seat like other board rules. AS9 already covers
backdrop blur, so "no liquid glass" needs no project rule.

## 4. Comparison with a design reference

### 4.1 Is a pixel-diff step needed?

A comparison step is needed. `FRONTEND_GUIDANCE` (`registry.ts:115`) tells
builders to "follow the approved interaction and visual contract". The critic's
body (`defaults.ts:230–238`) never looks at that contract. A build can drift
from the chosen variant, and today only the operator's own eyes catch it.

A pixel-perfect gate is not needed, and as a default it would fail
constantly. The references this product uses are HTML prototypes
(`docs/design/prototypes/`, `docs/prototypes/`, `docs/design/*/prototype`). A
search of the tracked images found none named as a mockup or a design. The
prototypes render fixture text, while the product renders other data. Playwright's own documentation warns that
"Screenshots differ between browsers and platforms due to different rendering,
fonts and more" (T3). Even within one browser, a one-pixel shift of a heading
moves every pixel below it. A threshold low enough to catch a missing button
fails on every data difference. A threshold high enough to pass data
differences misses the button. The other developer's skill (T6) makes the same
trade: it hands the pixel diff to a vision model to interpret.

The step should therefore compare structure and use pixels only to locate.
The one exception is a strict pixel threshold when both images come from the
same renderer and the same fixture.

### 4.2 Reference kinds

| Kind | Example | What the comparison uses |
|---|---|---|
| R1. Same renderer and fixture | A variant prototyped on the product's own components in a driver case; the base revision of the same state | Pixel diff with the thresholds in §4.4, which can fail the stage. |
| R2. HTML prototype | `docs/design/prototypes/memory-profiles/`, opened by its driver block from `file://` | Side-by-side sheet and structural findings. The pixel heatmap only points. |
| R3. Image only | A Figma export, a screenshot, a drawing | Side-by-side sheet and structural findings at the reference's own size. No pixel verdict. |

Structural findings use the same words for R1 to R3. Each is one of: an
element the reference has and the frame lacks; an element the frame adds; a
different order; a different count; different text; a change outside the
requirement's surface. Each names the state, width, language and theme, as the
critic already does.

### 4.3 Candidate tools

| Tool | What it offers | Verdict |
|---|---|---|
| `sharp` (installed, `package.json:68`) | Raw pixel buffers, extract, composite. Two drivers already compare pixels with it (§1.3). | Use. A per-pixel channel test plus connected regions is about 40 lines beside the existing comparison in `issue1695BrowserHarness.ts`. |
| Playwright `page.screenshot` (installed) | `mask` paints each located element with a solid box (`#FF00FF` by default); `animations: "disabled"`; `caret: "hide"`; `style` injects CSS; `page.clock.setFixedTime` freezes time. | Use for capture and masking. |
| pixelmatch (T1) | No dependencies, "a few hundred lines". Per-pixel perceptual threshold, default `0.1`, where 1 is black against white. Detects and ignores anti-aliased pixels unless `includeAA`. Takes an `ignoreMask`. The input and output images must have the same dimensions. | Deferred. Adopt only if R1 comparisons show anti-aliasing noise that the region filter in §4.4 does not remove. |
| odiff (T2) | Native, SIMD; `threshold` 0 to 1, `antialiasing`, `ignoreRegions`, `failOnLayoutDiff`. | Deferred. Its speed matters for thousands of images; a critic compares tens. It adds a native binary to the supply chain. |
| looks-same (T4) | ΔE colour difference, default tolerance 2.3, caret and anti-aliasing tolerance. | Deferred, same reason as pixelmatch. |
| Playwright `toHaveScreenshot` (T3) | Threshold default `0.2` (YIQ), `maxDiffPixels` unset by default; the docs' example uses `maxDiffPixels: 100, threshold: 0.1`. | Not available: it lives in `@playwright/test`, which the repository does not use. Its defaults inform §4.4. |
| BackstopJS (T5) | `misMatchThreshold`, "Percentage of different pixels allowed to pass the test" (example 0.1), `hideSelectors`, `removeSelectors`. | Rejected: a second runner and a new kind of driver. |
| Hosted services (Chromatic, Percy, Applitools, Argos) | Hosted baselines and review UI. | Rejected: new accounts and spending, and evidence leaves the machine. |
| Figma REST images (T7) | `GET /v1/images/:key` with `scale` 0.01 to 4; needs `file_content:read`. | Deferred: no brief has supplied a Figma file, and it needs a token nobody has issued. A brief can attach the exported PNG as an R3 reference. |

### 4.4 Thresholds

For R1 only, after the masking in §4.5:

- **Precondition.** Both images have the same width, height and device pixel
  ratio, the same language and theme, and come from the same fixture.
  Otherwise there is no pixel verdict, and the pair falls back to R2.
- **Differing pixel.** A pixel differs when one channel differs by more than
  20 of 255. This is the stricter of the two existing comparisons
  (`kanbanBoard.browser.test.tsx:954`), and it was chosen for the same
  question of whether painted words changed.
- **Regions.** Join differing pixels into 8-connected regions. Drop regions
  whose box is smaller than 4×4 CSS px (anti-aliasing specks). Report every
  remaining region's box in the evidence.
- **Verdict.** It is a finding when any region is at least 24×24 CSS px, the
  WCAG minimum target (WC1), so that at least one control could have
  appeared, vanished or moved. It is also a finding when the differing share
  of unmasked pixels exceeds 0.5 %. That share lies between the 0.1 % of
  BackstopJS's example (T5) and the repository's 1 % and 2 % (§1.3). The
  region rule does most of the work, because one missing button is a tiny
  share of a 1440×900 frame.
- **Against the base revision**, the diff shows what the change touched.
  Each region outside the surface the requirement names is a finding ("a
  change outside the requirement's surface"). Regions inside it are expected.
- These numbers are starting values. The first three R1 comparisons record
  their readings beside the frames, and a builder lane adjusts the numbers
  once from those readings.

R2 and R3 get no pixel threshold. The heatmap's regions are listed so the
critic looks at each one. The findings are the structural ones from §4.2.

### 4.5 Masking dynamic content

Make content deterministic first, and mask only what cannot be fixed:

| Source of change | Treatment |
|---|---|
| Clock, relative times ("3 min ago"), durations, dates | `page.clock.setFixedTime` (`types.d.ts:20204`) and fixture timestamps. Mask a time only where a server outside the fixture stamps it. |
| Live numbers (usage meters, token counts, load, queue positions) | Fixture values. Mask what a live service serves. |
| Ids and generated pictures (avatars, identicons) | Fixed ids, as the tests rule already requires (`defaults.ts:125`). |
| Motion (spinners, shimmer, attention rings, transitions), canvas and video | `reducedMotion: "reduce"`, which the drivers already set (`scripts/capture-board-geometry.ts:1210`), plus `animations: "disabled"` (`types.d.ts:25859`); mask `canvas` and `video`. |
| Text caret | `caret: "hide"`, the default (`types.d.ts:25865`). |
| Scrollbars (headless Chromium draws them) | The `style` option (`types.d.ts:25957`) with CSS that hides `::-webkit-scrollbar`, on both sides. |
| Web fonts | Wait for `document.fonts.ready` before each capture. |
| Masked boxes | `mask` and `maskColor` (`types.d.ts:25905–25911`). Paint the union of both images' mask boxes onto both before comparing, or a masked element that moved shows up as a difference. |

An R3 image carries no DOM. Its masks come from the brief as rectangles in
the image's own pixels, or that image gets no heatmap at all.

### 4.6 Where it lives

The step needs no new driver (AGENTS.md:401–427):

- **The comparison** is one exported function in a plain shared module under
  `src/components/kanban/`, beside `dragFrameMeter.ts`. That module is the
  precedent: it imports only `node:` modules and `playwright-core` types, and
  both the kanban and phone drivers import it. `issue1695BrowserHarness.ts`
  holds the existing `sharp` ring comparison, but it imports `bun:test`, so
  `scripts/capture-board-geometry.ts` should not depend on it. The function
  takes the reference and the frame and returns the regions and the shares. It
  writes `<frame>-reference.png`, `<frame>-diff.png` and a three-column sheet:
  reference · frame · diff. It generalises the header-menu sheet
  (`kanbanBoard.browser.test.tsx:13862–13911`).
- **The callers** are the existing cases: a `describe` block per issue in
  `src/components/kanban/kanbanBoard.browser.test.tsx`,
  `src/components/mobile/issue1671Evidence.browser.test.tsx` and
  `src/components/conversation/conversationWindow.browser.test.tsx`, and a
  `BOARD_CAPTURE_CASE` in `scripts/capture-board-geometry.ts`. A reference
  directory is passed by an environment variable, as `LLV_HEADER_MENU_DESIGN`
  already is. The output goes under `$LLV_EVIDENCE_DIR`, with its readings in
  JSON beside the frames.
- **The role that runs it** is the visual critic. It already produces product
  frames through those drivers (`defaults.ts:232`). In a prototype review it
  judges the given frames only, so there the comparison is with the "today"
  frames the prototype stage supplies (§5.2).

## 5. Where to embed

### 5.1 The visual critic (main change)

- Replace `VISUAL_CRITIC_CLASSES` (`defaults.ts:228–229`) with the text in
  §5.5. It keeps the three existing classes word for word, so nothing the
  operator asked of the critic on 2026-10-06 is lost. It then adds the twelve
  measured rules in one sentence each, with the exemptions. The added length
  is 1,547 characters.
- Add the reference step to step 1 of `VISUAL_CRITIC_BODY` (`defaults.ts:232`),
  402 characters. The critic's scaffold then keeps about 620 characters of
  room (§1.2).
- The critic remains the only role that judges visual quality, so the slop
  rules have one owner.

### 5.2 The prototype lane

- The lane text (`prompts.ts:177`) sits in the stage wrapper, outside the
  scaffold cap. Add one sentence: name frames
  `<variant>-<state>-<width>-<lang>-<theme>.png`, and where the surface exists
  today, also frame it as it is now (`today-<state>-…`). The file name then
  carries the theme and state that `PrototypeFrame` lacks
  (`types.ts:52–58`). The critic can then measure AS12 and AS8 for each
  variant against today's product, as the header-menu design lane already did
  (`today/`, `v2/`, `v3/`).
- The prototype builder reads the builder self-check below, through prototype
  mode.
- Nothing changes in the critic gate (`criticGate.ts`) or the lane shape.

### 5.3 Builder with `domain=frontend`, and prototype mode

- Append the 408-character self-check in §5.5 to the builder guidance at
  `registry.ts:141–144`, for prototype mode and for frontend in every mode
  except `apply-fixes`. A fix round gets the same rules as findings to fix.
  It has only about 390 characters of room, which the sentence would overflow.
- `FRONTEND_GUIDANCE` itself stays as it is. Its "no new colour, font, pill or
  card shape" is AS8 and AS12 from the builder's side.

### 5.4 The reviewer and RENDERED_RULES

- RENDERED_RULES keeps its text and length. "Show a fact once per surface"
  stays as the short form, and AS5 is its measured form in the critic. Every
  rule in §3.2 is written so that RENDERED_RULES could carry it word for word.
  Moving rules there needs room in the reviewer's scaffold first (decision Q1).
- The reviewer's correctness lens stays as it is. Visual quality belongs to
  the critic stage that UI lanes already run after review.

### 5.5 Proposed text

The critic's classes (`VISUAL_CRITIC_CLASSES`, 1,906 characters):

> Ugliness: misalignment, clipping, overlap, cramped or uneven spacing, wrong emphasis, inconsistent colours or sizes, visual noise. Information the operator does not need to see: technical text, ids, paths, counters, debug detail, a fact shown twice. Unclear use: clutter, no clear place to click or no single main action, many identical elements side by side. Measure these on each screen of a surface the change adds or reshapes; each breach is a finding with its count, unless the requirement or the chosen variant asks for it or the base revision already shows it: (1) three or more sibling boxes with one size, chrome and set of fields, where the requirement shows no cards; (2) a bordered, filled or shadowed box inside another, controls, menus, dialogs and the window aside; (3) one action label more than three times; (4) a second filled primary button in a page, dialog or panel; (5) one value of an item shown twice, or a line under a heading whose words are over 40% the heading's; (6) a zero or empty count outside a collapsed details area; (7) an id, hash, path, raw key or machine timestamp; (8) a colour, font, size, radius or shadow the surrounding product does not render; (9) gradient text, a gradient or radial wash, a coloured glow, a backdrop blur, an endless animation on unchanging content, an overshooting easing; (10) a small tracked all-caps label above a heading, 01/02 markers on a non-sequence, a label ending in an arrow, three facts joined by dots, an icon tile above each heading; (11) a heading nearer the block above than its own content, or groups no farther apart than their items; (12) a control, popover, panel, pill or card shape missing from the base frame that no sentence of the requirement asks for. Also exempt: a gallery from (1), a per-row icon control from (3), a surface that exists to show the value from (7), a live indicator from (9), real steps from (10).

The reference step, appended to step 1 of the critic's body (402 characters):

> When the brief names a design reference (a prototype review round and variant, or image files), frame the same state at its width, language and theme, set the two side by side, and report as findings each element the reference has and the frame lacks, each extra element, each different order, count or text, and each change outside the requirement's surface; a pixel diff only points at where to look.

The builder's self-check (408 characters):

> Before you hand over, count on each changed screen what the visual critic measures: three or more identical sibling boxes, a box inside a box, one action label more than three times, a second filled primary, a value shown twice, a zero count, an id or path, a value the surrounding UI does not use, decorative gradient, glow, blur or eyebrow label, and new chrome; keep each only where the brief asks for it.

The text carries E1 and E2 in its opening clause and the per-rule exemptions
of §3.2 in items (1) and (2) and its last sentence. The critic names the
exemption it applies.

**As built (2026-12-11).** The shipped rubric (`VISUAL_CRITIC_CLASSES` in
`src/lib/roles/defaults.ts`) states every rule with its §3.2 threshold and
exemptions, and the critic counts from frames and existing driver readings.
The quoted text above is the shorter first draft. The reference step names
how to read the round (`read_prototype_review` with the task's `taskId`) and
allows a pixel verdict only for an R1 pair (§4.4). The frame-naming sentence
reaches only the stages of a lane with a prototype-mode Builder. In that lane,
the critic reads `today/` as its base frames for rules (8) and (12). The
pipeline lookup leaves the builder self-check out of a stored builder override
that fits the cap only without it. The critic's stored scaffold is 11,913 of
12,000 characters.

### 5.6 What a build lane changes, and its checks

| File | Change |
|---|---|
| `src/lib/roles/defaults.ts:228–232` | New `VISUAL_CRITIC_CLASSES`; the reference sentence in step 1. |
| `src/lib/roles/registry.ts:141–144` | Builder self-check for prototype mode and non-fix frontend. |
| `src/lib/pipelines/prompts.ts:177` | Frame naming and "today" frames in the prototype lane text. |
| A plain module beside `src/components/kanban/dragFrameMeter.ts` | Only after Q3 option 1: the comparison function of §4.6. |
| `scripts/capture-board-geometry.ts` and the three browser drivers | Only when an issue first needs it: a case that passes a reference directory. |
| Project learned rules (no file) | The house rules of §3.5, through the seat's usual route (Q6). |

No test reads the class text (`git grep` over `*.test.ts` and `*.test.tsx`
finds none). The copies under `docs/design/role-prompts-rewrite/` (`before/`,
`v1/` to `v4/`, `traceability.tsv`) are historical snapshots and stay as they
are.

Checks follow AGENTS.md:399, which forbids tests that look for phrases in
prompts. Two behaviour checks apply. First, every default role, with its
default and short parameter values, renders under `MAX_SCAFFOLD_LENGTH`
without a trim. That covers the critic, prototype and frontend builders, the reviewer
and the architect, and it catches the headroom problem of §1.2. Second, the
comparison function on synthetic images: identical images give no region; a
30×30 change gives one region and a finding; the same change under a mask
gives none; images of different sizes give no verdict.

## 6. Validation against the requirement

| Requirement | Where it is met |
|---|---|
| Catalogue with sources | §2 and §3.2: twelve rules, each with sources; §3.3 to §3.5 account for every catalogue pattern left out. |
| Measurable, usable in RENDERED_RULES and the critic, detectable from DOM, geometry or a screenshot, no taste | Every rule in §3.2 has a threshold, a frame route and a DOM route. The prompt form fits either block (§5.5). Taste patterns are excluded in §3.4. |
| Operator's examples | Identical cards: AS1. Default shadcn look: AS8, with AS1, AS9 and AS10 for the rest of A1's "SaaS-card kit". Repeated information: AS5 and AS3. |
| Is a pixel diff against a mockup needed; tools, thresholds, masking, location | §4.1 (comparison yes; pixel gate only for R1), §4.3, §4.4, §4.5, §4.6 (the existing drivers and one shared helper module). |
| Where to embed: critic, prototype lane, builder `domain=frontend` | §5.1 to §5.3, with the length constraint of §1.2. |
| Cite file:line on main | §1.1 to §1.3, at 6b41fa2d. |
| Three to six operator decisions | Q1 to Q6 below. |

The default answer to building something is no. Here the operator's own
words ask for the patterns, and Legatus named the missing comparison. The
design keeps the prompt-only change as the first step. It defers code for
automatic readings and every new dependency until a recorded miss justifies
them.

## Deferred — not currently justified

- A pixel-perfect gate for every supplied reference, as in the template the
  operator saw. §4.1 explains why it would fail on data differences in HTML
  prototypes.
- Reading Figma files through the REST API (T7). No brief has supplied one,
  and it needs a token. An exported PNG works today as an R3 reference.
- pixelmatch, odiff or looks-same as a new dependency. `sharp` covers R1 at
  the scale a critic works. Revisit if R1 readings show anti-aliasing noise.
- Hosted visual-testing services. They need accounts and money, and the
  evidence would leave the machine.
- Adopting impeccable's browser detector (a 3.6 MB bundle with 62 rules,
  several of them taste rules this product contradicts, §3.4).
- One shared in-page "slop readings" function for every driver, generalising
  `kanbanBoard.browser.test.tsx:5657–5849`, with per-frame JSON (Q5 option 2).
  Worth building once a critic misses a measurable breach that the operator
  then catches.
- An automatic text-and-box comparison between an HTML prototype's DOM and
  the product's DOM for R2. The side-by-side sheet and the critic's reading
  come first.
- Binding the chosen prototype variant to a later build lane automatically
  (Q4 option 2).
- Theme and state fields on `PrototypeFrame`. The file-name convention of §5.2
  carries them.
- Slop rules for the reviewer, and the prompt trimming that would make room
  for them (Q1 option 2).
- Choices drawn as a wall of buttons, flat type hierarchy, generic fonts and
  the other patterns in §3.4.
- Motion checks beyond computed styles (recorded video of transitions).

## Operator decisions

**Answered on 2026-12-09.** Q1: option 1. Q2: the operator chose that any
breach blocks, counted or seen: a counted breach is a blocking finding unless
an exemption named in the rule text applies, and an observation no rule
counts also stays a blocking finding that names its frame and what the
operator sees; there is no non-blocking note class. The critic's text gains
one closing sentence for this. Q3 to Q6: option 1 each, so no driver code and
no comparison module now, and this project's own preferences live in its
learned rules. The build places the "today" frames of §5.2 in a `today/`
subdirectory, because publishing refuses a top-level frame that names no
variant (`src/lib/prototypeReview/input.ts`).

Each question has one recommended option. Q1, Q2 and Q6 shape the prompt
change. Q3 to Q5 shape whether any driver code is written.

**Q1. Where do the twelve slop rules apply?**

1. In the visual critic's rubric, plus a one-sentence self-check for builders
   in frontend and prototype mode. RENDERED_RULES and the reviewer stay as
   they are. **(Recommended)** It fits under the scaffold cap, and the critic
   stays the only judge of visual quality.
2. In RENDERED_RULES too, so the reviewer, the architect and every frontend
   builder read them. This first needs a separate lane that frees about 1,500
   characters in the reviewer's scaffold and about 1,200 in the frontend fix
   builder's. Otherwise their working rules get cut.
3. In the critic only, with nothing for builders.
4. Nowhere in the product: only as this project's learned rules.

**Q2. What does a measured breach do, and what happens to taste observations?**

1. A measured breach is a blocking finding unless a named exemption applies.
   Observations no rule measures stay blocking findings as today, and must
   name the frame and what the operator sees. **(Recommended)** This keeps
   the 2026-10-06 instruction that the critic finds every ugliness. In the
   memory-profile round, every measured legibility rule passed a screen the
   operator rejected, and a fixed list can miss the next kind of clutter the
   same way.
2. Measured breaches block, and taste observations become non-blocking notes.
   The critic would then fail only on numbers.
3. Measured breaches are non-blocking notes (hints), and the critic fails only
   on the existing rendered rules.

**Q3. When a brief supplies a design reference, what does the critic do?**

1. It compares side by side and reports structural differences, using a pixel
   heatmap only to point. A strict pixel threshold fails the stage only when
   both images come from the same renderer and fixture (§4.4). It uses
   `sharp` and Playwright masking, inside the existing drivers.
   **(Recommended)**
2. A pixel-perfect gate with a threshold for every reference, as in the
   template the operator saw.
3. No comparison step: the critic keeps judging against the brief's words
   only.

**Q4. What counts as the design reference for a build lane?**

1. Only what the brief names: a prototype review round and variant, or image
   files. The seat already reads the chosen variant and writes the brief.
   **(Recommended)**
2. Automatically, the variant the operator chose in the task's latest
   prototype review, whenever a build lane follows a prototype lane on the
   same task. This needs engine work to find and pass the frames.
3. Also design files from Figma. This needs a Figma token with
   `file_content:read`, which nobody has issued.

**Q5. Should the drivers measure the rules automatically?**

1. Not yet. The critic counts from frames and uses the readings a driver case
   already has. Add code after a recorded miss. **(Recommended)**
2. Now: one shared in-page readings function, run by every driver case, with per-frame JSON beside the frames.
3. Adopt impeccable's detector inside the drivers.

**Q6. Where do this project's own visual preferences go?** These are the
status dot with a popover, explanations of at most two lines on the phone,
and the memory-profile type sizes.

1. This project's learned rules for its visual critic and frontend builders,
   applied by the seat. The shared prompts carry only the generic twelve.
   **(Recommended)** Other projects do not share this taste.
2. The shared role prompts, for every project that uses Delegatus.
