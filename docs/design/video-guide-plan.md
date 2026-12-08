# Video guide to the Delegatus web interface: plan

Status: plan only. Nothing has been recorded, no paid service was used, and no
capture driver was added. Written against `main` at `8078445a` (2026-12-08).
Every file named below exists at that commit.

## 0. Originating requirement

Paraphrase of the operator's request, from an operator decision dated
2026-12-08, relayed to this project's board from another installation's
project orchestrator:

> Plan a short series of video lessons that teaches the Delegatus web
> interface: 5–10 lessons of 2–5 minutes, recorded deterministically from the
> real interface over fictional data with the capture drivers the repository
> already has. Compare narration choices and where the videos are published,
> and pick one pilot lesson. Planning only: record nothing, add no driver, and
> buy no text-to-speech, avatar or video generation without explicit approval.
> Lead the series with how agents apply what they learned on one task to the
> next ones, illustrated with fictional businesses.

**Should this be built?** The plan was requested, so yes. The pilot (section 6)
is the only production work this document proposes. The other lessons wait for
the operator's answers in section 8.

Naming: in this document a **lesson** is a video. The product feature that
lets agents carry what they learned into later tasks is called **learned
rules** (the stage report's `leave_lesson` answer writes them).

## 1. Decisions in brief

1. **Nine lessons, about 28 minutes in total.** The series opens with learned
   rules, using three fictional businesses (section 2).
2. **One recorder: the landing's product demo.** `landing/site/demo/demo.tsx`
   bundles the real `Viewer` component and answers every request it makes
   in the page from the fictional world in `landing/site/demo/world.ts`.
   `landing/site/capture.ts` already drives those frames with Playwright for
   stills and records video of the landing's hero loop. A lesson is a data
   storyboard that capture.ts plays. No new script is added (section 3).
3. **Captions only by default.** The caption text in each storyboard is also
   the narration script, so a voice track can be added later with no other
   changes. Paid voices require operator approval (section 4).
4. **Not published until the operator chooses a surface.** The recommendation
   is a lessons page on delegatus.org, served as static assets of the existing
   landing Worker, with one link line in the guide and one in the README. The
   release lane runs a drift check (section 5).
5. **The pilot is lesson 1.** It is the series opener, and its fixture
   already exists except for the Fieldnotes reviewer who applies a rule. That
   one fixture addition tests the path most later lessons depend on: new fixture and
   storyboard data inside the existing driver (section 6).

## 2. The lessons

### Sample businesses (fiction layered on the fixture's existing projects)

| Business | What it does | Fixture project(s) in `landing/site/demo/world.ts` |
| --- | --- | --- |
| Lumen | online lamp shop (the README's shop story, where searching "Lamp" must find a table lamp) | `lumen-web` (storefront), `harbor-api` (its order and refund service) |
| Fieldnotes | small land-survey firm with an offline notes app | `fieldnotes` |
| Quarry | building-stone supplier importing its catalogue | `quarry` |

The captions name the business. The board keeps showing the project names
already in the fixture, so none of them needs to be renamed.

### Overview

| # | Lesson | Length | Demo view(s) used | Fixture additions (estimated from `world.ts`) | Live insert |
| --- | --- | --- | --- | --- | --- |
| 1 | Agents learn from every task | 4 min | `orchestrator` (step 4), `rules`, `curator`, `conversation` | one Fieldnotes task, pipeline and reviewer conversation that applies a rule | yes, opening |
| 2 | Hand work to the orchestrator | 3 min | `orchestrator`, `board` (steps 0–2) | none | optional, voice dictation |
| 3 | Read the board | 3 min | `board`, `task`, `history`, `fold`, `overview` | none | no |
| 4 | Pipelines and the review loop | 4 min | pipeline (steps 2–4), `conversation` | answer for a stage runtime switch | optional, merge policy |
| 5 | Decisions: Needs you, forms, Legatus | 3 min | `decision`, `decisions` (step 5) | form-answer route; Legatus column rows | yes, what to delegate |
| 6 | Conversations and the composer | 3 min | `conversation`, `search` | none | no |
| 7 | Accounts, limits and spend | 3 min | `accounts`, `spend` | role rows for Agent mapping (`/api/roles` is empty today) | never (real accounts) |
| 8 | Let it run: full autonomy and reports | 3 min | `autonomy` (`autonomy=1`), `decisions` | none | yes, when to use it |
| 9 | On your phone | 2 min | `phone=1` board, decision, reports | none | yes, phone in hand |

Every label in bold below is a string from `src/lib/i18n/en.ts`, and each one
was checked to exist at `8078445a`.

### Lesson 1: Agents learn from every task

Teaches: when a pipeline stage finishes, its agent can leave one short rule.
Each rule has a level: one role, every role in a project, or every project on
the machine. New agents at that level start with the rule. A curator keeps the
rules general, and you can remove a rule or undo a change.

1. Lumen: the `harbor-api` orchestrator's Reports log at step 4. Under the
   passed Review report is the rule the reviewer left ("To prove the output
   never contains something…", `buildLessons` in `world.ts`). Component:
   `src/components/orchestrator/SeatReports.tsx`.
2. Board ⋯ → **Learned rules** (`src/components/roleMemory/LearnedRules.tsx`):
   **A new agent starts with all three kinds**, then the role groups, then
   **Project** (Every role in this project) and **Machine** (Every project on
   this machine). Point at the reviewer rule: **Why:**, **fix round**, **from
   2 tasks**.
3. Fieldnotes: switch project in the sidebar
   (`src/components/ProjectRail.tsx`), then open the Review stage of
   "Offline edit queue" in the agent window
   (`src/components/kanban/AgentWindow.tsx`). The reviewer cites the rule,
   puts the bug back and watches the test turn red. This is the fixture
   addition.
4. Back in **Learned rules**: the builder rule is **merged from 2 rules** and
   has **Earlier text · 1** with **Return**. **Curator** shows its last and
   next run, and the latest pass has **Undo** (demo view `curator`).
5. The profile (`src/components/roleMemory/MemoryProfile.tsx`), with
   **Summarize**: one paragraph saying what this project's agents have
   learned.
6. × **Remove the rule** on one rule, which shows **Rule removed** and
   **Undo**.

Live insert (opening, at most 30 s): the operator describes one real, scrubbed
mistake that a rule stopped from happening again. Motivation and trust come
across better from a person than from the screen.

### Lesson 2: Hand work to the orchestrator

The orchestrator panel (`src/components/orchestrator/OrchestratorPanel.tsx`)
with a request in the composer (`src/components/ConversationComposer.tsx`),
sent. Its answer follows, the new task appears on the board, and for a minute
a wire runs from the orchestrator to the card
(`src/components/kanban/orchestratorWires.ts`). The pipeline's Build stage
starts. Also shown: the worker limit chip (`WorkerLimitChip.tsx`), and
**Ask** on a card, which puts that task as a chip above the composer
(`TaskChipRow.tsx`). The demo's script steps 0–2 already play this sequence.
Optional insert, 10–15 s: the operator dictates a request with the mic
button. The demo answers speech requests with "no speech in the demo", so a
real voice can only come from the operator.

### Lesson 3: Read the board

The four columns Inbox, In progress, Waiting and Done
(`src/components/kanban/KanbanBoard.tsx`). A card (`KanbanCard.tsx`) with its
state line (`CardStateLine.tsx`), status note, progress and spend. A card
opened on its timeline (`TaskChronology.tsx`). The card's ⋯ compact menu
(`compactMenu.tsx`). The **Needs you** filter (F), Ctrl+Z undo, **Hidden**
(`HiddenTray.tsx`), and the Overview (`src/components/OverviewBoard.tsx`). No
insert.

### Lesson 4: Pipelines and the review loop

A stage chain on the card (`src/components/kanban/PipelineSection.tsx`). The
stage tabs ("1 Build") in `StagesSheet.tsx`, and a stage conversation in the
agent window. Review runs on Codex and the fail edge leads back to Build
(`src/components/pipelines/StageEdgeControls.tsx`). The checks popover
(`PipelineChecksPopover.tsx`). The runtime pill switching a running stage
(`src/components/RuntimePill.tsx`). The **Merge when the review passes**
setting. Optional insert, 20 s: when the operator turns merging on.

### Lesson 5: Decisions, Needs you and Legatus

The **Needs you** counter, which opens the Legatus screen
(`src/components/legatus/LegatusScreen.tsx`) with **Needs you N**,
**Reports** and **Answered for you**. A decision form
(`src/components/decisions/DecisionCard.tsx`, `DecisionSheet.tsx`): one
recommended option per question, **Choose any**, **Other — write it below**,
then **Answer** or **Skip**, followed by the delivery state. **How far Legatus
decides alone**. The prototype review (`src/components/prototypeReview/`) is
left out until the world has a review fixture. Insert, 20 s: which decisions
the operator keeps, and which they let Legatus answer.

### Lesson 6: Conversations and the composer

Any agent shown as a chat (`src/components/LogFeed.tsx`): diffs, command
output, the summary line and the context cost of each call. Search with `/`
(`src/components/search/GlobalSearch.tsx`). The composer: the runtime pill
(engine, model, effort), attachments, Stop, **Previous mine**, and the
**Retry** and **Discard** card for a delivery that was not confirmed. Moving
between agents in the agent window with Alt+J and Alt+K. No insert.

### Lesson 7: Accounts, limits and spend

The sidebar's system block (`src/components/LimitsFooter.tsx`) and **Windows +
priority**. The accounts panel (`src/components/AccountsPanel.tsx`) with the
limit history. Choosing an account for a task
(`src/components/kanban/AccountPicker.tsx`), and the task's spend
(`TaskSpend.tsx`). The Activity page (`src/app/activity/page.tsx`,
`src/components/activity/ActivityDashboard.tsx`). **Agent mapping**
(`src/components/settings/AgentMappingPage.tsx`). Never a live insert, because
real account screens show identities and plans.

### Lesson 8: Let it run with full autonomy

The tick panel (`src/components/orchestrator/SeatTickBody.tsx`) and **Full
autonomy** for 8, 12 or 24 hours or with no end (`SeatTickTurbo.tsx`). Each
autonomous decision is logged with its reason and how to undo it. The Reports
log, and Telegram reports as a setting only. Insert, 15 s: when the operator
uses it, for example overnight, and how they read the report at the end.

### Lesson 9: On your phone

At 390 × 844: the phone shell and board (`src/components/mobile/MobileShell.tsx`,
`MobileKanban.tsx`), a task screen (`MobileTaskScreen.tsx`), the ⚠ Needs you
sheet, and a decision. Insert, 15–20 s: the operator answers a decision on a
real phone held in hand. The phone shows the landing demo's phone frame with
fictional data.

**Rules for every live insert.** It is never a screen recording of a live
installation. It is at most 30 s long, recorded with the operator's consent,
and spliced in at a step the storyboard names (`insert` with an id).
Re-recording the screen parts leaves the insert clips untouched. In a
captions-only cut, the insert slot is dropped.

## 3. Recording method

### Which existing driver, and why

| Driver (existing) | What it records today | Verdict for lessons |
| --- | --- | --- |
| `landing/site/capture.ts` over `landing/site/demo/demo.tsx` + `world.ts` | stills of every product frame in en and uk; `--check-demo` records the hero loop as `loop-<viewport>.webm` with Playwright `recordVideo` | **Use.** Uses the real `Viewer` compiled from current source. Deterministic by construction: no server, no state directory, no live processes. Both languages are in one world. Already has views for rules, curator, decisions, autonomy, accounts, spend, search, conversation and phone. |
| `scripts/capture-readme-media.ts` over `scripts/readme-demo-state.ts` | README stills from the production build served against a seeded fictional home | Keep it for README stills. Use it for a lesson only if the lesson needs server behaviour the in-page world cannot answer. It records no video and needs `bun run build`. |
| `scripts/demo-motion.ts` (`bun run demo:motion`) | storyboard GIFs and `demo.mp4` from `fixtures/demo-home/` | **Do not use.** It starts tmux holder panes and answers through `/api/answer`. tmux was removed from the product (#3832), and `src/app/api/` has no `answer` route at `8078445a`. Its step format (`MotionStep`: caption, move, click, type, waitText, pause) is the model for the lesson storyboard below. |
| `src/components/kanban/kanbanBoard.browser.test.tsx` | component takes per width, theme and language, including the onboarding explainer videos (`LLV_ONBOARDING_EXPLAINERS_MOTION=1`) and CDP screencast frames assembled with an ffmpeg concat list | The visual critic's driver. Lessons borrow its frame technique; its takes stay the critic's evidence. |
| `scripts/capture-board-geometry.ts`, `src/components/mobile/issue1671Evidence.browser.test.tsx`, `src/components/conversation/conversationWindow.browser.test.tsx` | geometry and per-issue evidence | Not lesson recorders. They stay the critic's evidence. |

What this trades away: a lesson shows exactly what the real Viewer draws for
the world's answers. Server timing, real delivery and real agents are
scripted. For a guide to the interface, that is the right trade-off.

### A lesson is data

The storyboards are a data module beside the world (`landing/site/demo/lessons.ts`).
`capture.ts` plays them in a `--lessons` mode. That mode is a case added to
the existing driver, following the repository's rule that an issue adds a
case to the one driver of its kind. Step kinds:

- `step` / `view`: post the demo's own `dlg:step` and `dlg:view` messages,
  then wait for its `dlg:state` reply.
- `click`, `hover`, `type`: target a control by role, `aria-label` or data
  attribute. Labels are resolved through `translate(key)` from
  `src/lib/i18n` in the frame's language, so a renamed label or a moved
  control is still found.
- `expect`: an i18n key or selector that must be visible. This is the
  checkpoint.
- `caption`: `{ en, uk }` text, drawn in the frame and written to the
  timeline.
- `hold` (ms), `still` (a checkpoint PNG), `insert` (a named slot for a live
  clip).

### Run

```sh
bash scripts/gate-slot.sh bun landing/site/build.ts
LANDING_RENDER_DIR="$LLV_EVIDENCE_DIR/lessons" CHROME_BIN=<absolute Chrome path> \
  bash scripts/gate-slot.sh bun landing/site/capture.ts --lessons [--only=<lesson>] [--no-video]
```

Environment: set `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`,
`LLV_STATE_DIR` and `CLAUDE_CODE_TMPDIR` to directories under the stage's
scratch, even though the demo starts no server. Always pass
`LANDING_RENDER_DIR`, because capture.ts otherwise defaults to a folder in
the home directory.

State the replayed page needs, and how it gets it:

- Language, step, phone layout and autonomy come from the query (`lang`,
  `step`, `phone`, `autonomy`).
- `localStorage` and `sessionStorage` are in-memory stores, one per frame
  (`landing/site/demo/frameSession.ts`).
- The Viewer's IndexedDB stores (`src/lib/composerPayloadStore.ts`,
  `src/lib/client/filesSnapshotStore.ts`) start empty because every
  lesson-language pair gets a fresh browser context.
- The theme is dark: the landing and its demo pin dark.

Before each checkpoint the recorder waits for `dlg:state`, the step's
`expect`, `document.fonts.ready` and two animation frames.

Output per lesson and language, all under `$LLV_EVIDENCE_DIR/lessons/`:

- Frames come from CDP screencast and are assembled with an ffmpeg concat
  list, the frame technique the kanban driver uses. This is sharper than
  Playwright's built-in VP8 video. The result is an H.264 MP4 at 1440 × 810
  (16:9; 1440 px is the README's desktop width, which fits the sidebar and
  four columns), with captions burned in and container metadata stripped
  (`-map_metadata -1`).
- A `.vtt` caption file from the same timeline.
- `step-NN.png` checkpoint stills.
- A sidecar JSON recording the source commit, storyboard and world digests,
  Chrome version, step timeline, `window.demoUnanswered` and file size.

**Size check.** Video capped at 500 kbit/s plus 64 kbit/s AAC: 5 min × 564
kbit/s ÷ 8 ≈ 21.2 MB (20.2 MiB). That is under the 25 MiB per-file limit for
static assets (section 5). A 4-minute lesson can use 700 kbit/s
(≈ 22.9 MB). The recorder refuses any file over 24 MiB. The pilot checks
whether small UI text stays legible at these bitrates.

### Re-recording after a UI change, with no manual work

The same command rebuilds the bundle from the current source and replays
every storyboard:

- A renamed label is followed automatically, because targets are resolved
  through i18n keys.
- A moved control that keeps its role or label is also followed.
- A removed or restructured control fails that step. The error names the
  lesson, the step and the missing key or selector.
- If the product asks for data the world does not answer, the request appears
  in `window.demoUnanswered`, and the run reports it as a fixture gap.
- With captions only, the new files are complete as soon as the run passes.

A run never edits a storyboard. A change in meaning, such as a new step
somewhere in the flow, still needs someone to edit the storyboard.

Privacy for each run:

- Each checkpoint's visible text goes through `inspectPaths` and
  `sensitiveClasses` (`scripts/privacy-publication-gate.ts`), as
  capture-readme-media.ts already does for its own shots.
- The storyboard and caption text pass
  `bun scripts/privacy-publication-gate.ts --require-known-values --paths`.

## 4. Narration options

The step captions are the script. About 130 words a minute × 3.5 minutes is
roughly 2,700 characters per lesson and language, so the full series (9
lessons × 2 languages) is about 50,000 characters.

| Option | Effort | Quality | How it stays in sync after a UI change | Cost |
| --- | --- | --- | --- | --- |
| **Captions only** (recommended) | lowest: write each step's caption once in en and uk | clear, works muted (landing autoplay, social feeds); less engaging than a voice | always in sync, because captions are drawn from the step text during the run | $0 |
| **Operator's own voice** | ~20–30 min per lesson and language including retakes, so ~6–9 h for the series | most personal and trusted | one clip per step, named by a hash of its caption. A step is held for at least its clip's length. A re-run lists only the steps whose caption changed, and only those clips need re-recording | $0 in money, operator time |
| **AI voice (OpenAI TTS)**: REQUIRES OPERATOR APPROVAL | none after setup | good in English; Ukrainian not checked | clips are regenerated only for changed caption hashes, under a spend cap per run | tts-1 $15 per 1M characters (series ≈ $0.75), tts-1-hd $30 per 1M (≈ $1.50); re-runs cost cents |
| **AI voice (ElevenLabs)**: REQUIRES OPERATOR APPROVAL | none after setup | very natural; Ukrainian support not confirmed on its pricing page | same as above | Starter $6/month (≈ 30 min of speech), Creator $22/month (≈ 121 min, enough for the series; $11 for the first month) |
| **Free local TTS** (an open-source engine) | setup and voice choice | robotic; Ukrainian voices exist but were not checked | same as above | $0 |

Prices were read from the vendors' public pricing pages on 2026-12-08. They are
rough and must be checked again before any approval. Voice cloning and avatar
or presenter video are deferred (section 7).

## 5. Publication and staying current

Nothing is published until the operator chooses a surface. Access to a
surface is not consent to publish on it.

| Surface | Fit | Cost and limits | Keeping it current |
| --- | --- | --- | --- |
| **delegatus.org lessons page** (recommended), served as static assets of the existing landing Worker (`landing/wrangler.jsonc`) | one page in en and uk, a `<video>` per lesson and language, linked from the landing footer. It stays off the main sections so it does not repeat the demo frames already there | static asset requests are free and unlimited, and storage costs nothing extra. Each file is limited to 25 MiB, with 20,000 files per version on Free (Cloudflare documentation, read 2026-12-08) | stable URLs: a re-recorded lesson replaces its file and old links keep working. Each publish is a landing deploy, which needs the operator's approval |
| **Guide and README links** | one line in `docs/guide/README.md` and one in `README.md` pointing to the lessons page | none | links only. Videos are never committed, because the privacy gate admits a committed video only with a generator that reproduces it byte for byte, and a screen recording is not reproducible that way |
| **Video host (for example YouTube)** | discovery and subtitles | free, but needs a channel owned by the project, which is an account decision | a replaced lesson gets a new video id, so links go stale unless they are redirected |
| **Inside the product** | a link from the setup guide or a ⋯ menu | none | the setup guide already plays its own explainer shows (`src/components/onboarding/explainers/`), so this is deferred |

**Who notices drift.** Every release already re-captures the README pictures
(`docs/RELEASING.md`, package release step 3). The same release lane runs
`capture.ts --lessons --no-video`, which records checkpoints and stills only,
without video. A lesson is stale in any of these cases:

- a step fails;
- the world left a request unanswered;
- a checkpoint still differs from the published run's still by more than a
  threshold. The pilot sets the threshold from two unchanged runs (the noise
  floor) and one known change, using the tile verdict that
  capture-readme-media.ts uses for its render-back check (`judgeRenderBack`).

For each stale lesson, the release lane files an issue and re-records that
lesson into its evidence directory. The upload waits for the operator's
approval. Each lesson page also shows the version it was recorded on, so a
viewer can tell when a lesson is older than their installation.

## 6. Slice 1: the pilot

**Lesson 1, "Agents learn from every task", in English and Ukrainian, captions
only, kept in the evidence directory, with no upload.**

Why this lesson: it opens the series and carries the product's core idea.
`world.ts` already has bilingual rules at all three levels, the curator's
passes with Undo, the merged rule with its earlier text, the profile, and the
rule line under the Review report. It needs exactly one fixture addition (the
Fieldnotes reviewer applying the rule), which tests how most later lessons
will be extended. Lesson 2 needs no fixture work at all, so as a pilot it
would leave that half of the method untested.

Work:

- add the storyboard data and the Fieldnotes fixture under `landing/site/demo/`;
- add the `--lessons` mode to `landing/site/capture.ts`;
- write no new script file.

Acceptance:

1. Two MP4s (en, uk), each 3–4 minutes, 1440 × 810, at most 24 MiB, with
   burned-in captions, a `.vtt`, checkpoint stills and a sidecar under
   `$LLV_EVIDENCE_DIR/lessons/`.
2. Two runs on the same commit produce the same step list, and their stills
   differ by no more than the measured noise.
3. Positive controls in a scratch export outside the lane's worktree:
   - Change the English string for `roleMemory.restore`. The run still
     passes, and the new label appears in the video.
   - Remove the **Return** control. The run fails and names lesson 1, the
     step and the key.
   - Remove the world's `/api/role-memory/lessons` answer. The run reports it
     as unanswered.
4. Every checkpoint's visible text passes `inspectPaths` and
   `sensitiveClasses`. The storyboard and captions pass the privacy gate with
   `--require-known-values`. `ffprobe` shows no container tags.
5. The operator and a visual critic watch both files. Nothing is uploaded.

## 7. Deferred — not currently justified

- **Light theme.** The product ships light and dark, but the landing demo pins
  dark.
- **Phone-width copies of every lesson.** Lesson 9 covers the phone.
- **A setup or install lesson.** Installation runs in the operator's own CLI,
  outside the web interface, and the setup guide already plays its own
  explainer shows.
- **A nightly or per-PR lesson check in CI.** The release-time check comes
  first. Add CI only if drift slips past releases.
- **Repairing or retiring `scripts/demo-motion.ts`.** Its tmux and
  `/api/answer` dependencies are gone, and that belongs in its own issue.
- **Recording lessons against a real server** with the README seed. Only for a
  lesson the in-page world cannot model.
- **A video-host channel, voice cloning, AI avatar or presenter video, or an
  interactive tutorial inside the product.**
- **R2 storage or segmented streaming.** Only if a lesson cannot fit in
  25 MiB. A read-only bucket listing with the landing deployer's existing
  credential would come first; it was not run for this plan.
- **A prototype-review segment in lesson 5.** It needs a review fixture in the
  world.

## 8. Questions for the operator

1. **Language.** (a) English and Ukrainian, recorded from one storyboard;
   (b) Ukrainian only; (c) English only.
   *Recommended: (a).* The interface and the fixture already carry both
   languages, so with captions the second language costs one caption
   translation per step.
2. **Narration.** (a) Captions only, with your live inserts where marked;
   (b) your own voice; (c) AI voice, which REQUIRES YOUR APPROVAL (about $1
   per full series render with OpenAI tts-1, or ElevenLabs Creator at
   $22/month); (d) free local TTS.
   *Recommended: (a) for the pilot and the series.* Reconsider (b) or (c)
   after watching the pilot.
3. **Publication surface.** (a) A lessons page on delegatus.org, plus one link
   line in the guide and one in the README; (b) a video host channel owned by
   the project; (c) nothing public for now, files only in the evidence
   directory.
   *Recommended: (c) for the pilot, then (a).* Publication stays off until you
   choose.
4. **Lesson list.** (a) All nine, in the order above, starting with learned
   rules; (b) lessons 1–6 first, and 7–9 later; (c) your own edits.
   *Recommended: (a).*
5. **Live inserts.** (a) Only the opening of lesson 1 (at most 30 s, you
   talking about one real, scrubbed example) for now, with the other marked
   inserts after the pilot; (b) every marked insert (lessons 1, 2, 4, 5, 8
   and 9); (c) none, screen and captions only.
   *Recommended: (a).*
