# Fast clickable prototypes: design

Design only. Nothing here is built. Code references are to revision
`8078445a0f` of `main` (2026-12-08). The stage that wrote this ran no tests,
builds or browsers: the machine is shared, and the brief allowed reads only.
Every claim about behaviour below is read from the code at that revision, or
is marked as an unknown in §9 with the observation that settles it.

## 0. The originating requirement

Board task 05736aa8, "Clickable prototype in the review, beyond screenshots".

**2026-11-11.** The operator raised the idea while closing the live-preview
design (§2.8). In the decision form that followed, the operator chose to leave
it as an idea for later. If it came back, it should be the real prototype page
that the operator clicks through. A recorded click-through video would not
replace it. The operator looks at prototypes mostly on the board, on a
desktop. Comments stay as they are today: a chosen variant and a comment. No
manual marking tool is wanted.

**2026-12-08, 13:25 UTC.** In a decision form, the operator chose to start
this idea now. In the comment, paraphrased here from a voice note, the
operator asked for prototypes that are quick to create and quick to change.
Fast iteration comes first, with no critic at the start. An agent should be
able to make a clickable prototype without a critic, and it should open right
inside Delegatus so that clicking through it is convenient, perhaps as a page
of its own. This mode should still take plenty of screenshots.

The seat's brief adds that the critic-gated review
(`publish_prototype_review` with frames) stays for polished rounds.

This design is checked against five requirements:

- **R1 Fast.** An agent creates or updates a clickable prototype with one call
  and no critic stage. Reloads show the agent's edits within seconds.
- **R2 Inside Delegatus.** The operator clicks through the prototype in
  Delegatus on a desktop (mostly the board) and on a phone. It may get its own
  page.
- **R3 Many screenshots.** Every update captures frames automatically at phone
  and desktop widths in both languages. They are stored like review media, and
  no issue needs a driver of its own.
- **R4 Same feedback.** A chosen variant and a comment reach the agent or the
  seat the same way review answers do today.
- **R5 Polished rounds unchanged.** The critic-gated publication keeps its
  gate. A fast prototype has a defined way to graduate into it.

## 1. The recommendation on one page

| Question | Recommendation | Why, in one line |
| --- | --- | --- |
| What the agent ships | A **static folder** of HTML, CSS and JS. A React prototype is shipped as a static build of it. | It can be served with no process of its own. The repository's own HTML prototypes already follow this contract (§2.7). |
| How it gets into Delegatus | One MCP call, `publish_live_prototype`, with a folder path or inline files. Delegatus copies the folder into a fenced store as an **immutable revision** and answers with the link. | One call, no critic, about one second of copying. The revision is the unit that screenshots and comments refer to (§3.2, §3.3). |
| Where it runs | In an **opaque-origin sandbox** served by the Viewer itself. This is the model the HTML report frame already uses for agent scripts, tightened: no popups, no top navigation, and no network beyond the prototype's own files. | It works on the phone and over the tailnet with no second domain. No Delegatus cookie, storage or API reaches the prototype (§3.4). |
| Where the operator clicks | A **full-window live view with its own address**. The task card's existing review button and each variant in the review window open it. | It is convenient to click and can be linked from chat and Telegram. A prototype that hangs cannot freeze the board (§3.5, Q1). |
| Screenshots | **Delegatus captures them itself** after every revision: variants × declared states × 390 and 1440 px × uk and en. Frames land in the agent's evidence folder and in the round, like review media. | Capture is automatic and needs no driver per issue. The critic and the publish stage of a later polished round can use the same files (§3.6). |
| Feedback | A live prototype is a **review round** on its task. The operator's choice and comment are an ordinary decision, delivered to the seat by the existing delivery worker. | It reuses the card button, the review history, `read_prototype_review` and delivery with receipts unchanged (§3.7). |
| Graduation | The lane continues to visual-critic → proto-fix → publish. The publish stage publishes the captured frames of the chosen revision with `publish_prototype_review`, whose gate is unchanged. | The critic gate stays exactly as it is, and nothing is captured twice (§3.8). |

No ADR. Every slice is additive behind a new tool, a new route and a new store
directory, and one revert removes it. No listener, domain, process owner or
schema shared with another installation changes.

## 2. What exists today

### 2.1 `publish_prototype_review` and `read_prototype_review`

- **The MCP tools.** Both are declared in `src/lib/mcp/server.ts`: the input
  schema `prototypePublishSchema` (`server.ts:4702`), the description that
  states the gate and limits (`server.ts:4359`) and the read
  (`server.ts:4364`, schema at `:4704`). The handler binding is at
  `src/lib/mcp/bindings.ts:10139`. Both tools are route-fenced by workspace
  (`src/lib/mcp/workspaceFence.ts:67`).
- **The Viewer route.** `publishPOST` in `src/lib/prototypeReview/http.ts:185`
  parses the input (`parsePrototypeInput`, `input.ts:46`) and resolves the
  target with `publicationTarget` (`http.ts:122`). A pipeline stage is bound
  to its lane's single task. Any other caller names a task in its own project.
  Only the project's seat may publish a form with no task. A task owned by a
  linked installation is refused. When variants are present, the route calls
  `prototypeCriticGate` (`http.ts:205`, `criticGate.ts:24`) and refuses
  without a visual-critic pass, an eligible fix or an operator skip
  (`criticRefusal`, `criticGate.ts:72`). It then calls `publishPrototype` and
  posts the round to Telegram (`postPrototypeReviewToTelegram`).
- **The read.** `reviewReadPOST` (`http.ts:163`) returns the task's rounds,
  the waiting round, the decision with its exact comment, and the delivery
  state.

### 2.2 The review store, and how media is copied and served

- **Copying.** `publishRound` (`src/lib/prototypeReview/store.ts:105`) expands
  a `dir` by filename convention (`expandPrototypeInput`, `input.ts:76-107`).
  Names carry `variant-N` or `vN`, a width between 240 and 3840, `en` or `uk`,
  and a caption from the remaining words. Each file is copied through
  `copyMedia` (`copy.ts:25`) into a staging directory, which is renamed to
  `statePath("prototype-reviews")/<reviewId>/`. Bytes land before the metadata
  commit, and a failed commit removes them (`store.ts:136-235`).
- **Where sources may come from.** `admittedSource` (`input.ts:63-75`) admits
  paths under the home directory and the evidence roots, and refuses the
  fenced stores. That covers worktrees, the stage's `$TMPDIR` under the state
  directory's `scratch`, and `$LLV_EVIDENCE_DIR`.
- **Limits.** `PROTOTYPE_LIMITS` (`input.ts:8-14`): 9 variants, 240 files,
  4 MiB per image, 64 MiB per video, 48 MiB of images and 192 MiB per round,
  a 2 GiB store holding at most 200 live rounds, and a task history of
  30 rounds or 1 MiB of metadata. Decided rounds are never dropped
  (`store.ts:186-194`). Pictures retire 30 days after their task is done, and
  the oldest go first when the store is over budget (`store.ts:207-221`).
- **Serving.** `prototypeMediaGET` (`media.ts:34`) serves only media named by
  the round's manifest. It opens the file with `O_NOFOLLOW` and requires the
  descriptor to be the store's copy (`openedAt`, `media.ts:89-93`). It sniffs
  the type and answers with `nosniff`, `private, no-store` and
  `sandbox; default-src 'none'` (`media.ts:105-108`). The store is fenced from
  every path route (`fencedStores`, `src/lib/artifact/localFile.ts:103`).
- **Replicas.** Task rounds are copied to linked installations, and the
  receiving side validates them with a strict schema
  (`src/lib/prototypeReview/replica.ts:15-29`). A new field on a round
  therefore breaks older copies unless the replica projection leaves it out.
  The projection is `prototypeReviewReplica`
  (`src/lib/prototypeReview/model.ts:33-39`). It drops `telegramPost` and
  `telegramPolls` by name. Every other round field passes through the rest
  spread of `prototypeRoundMetadata` (`model.ts:21-31`), while the decision's
  fields are listed one by one. The `skippable` field handles the same
  constraint on the input side (`input.ts:21`).

### 2.3 The review UI on the board and on the phone

- **Entry points.** `CardPrototypeButton` sits in the desktop card's foot.
  `PhoneCardPrototypeButton` and `PhonePrototypeRow` cover the phone's card
  and task screen
  (`src/components/prototypeReview/PrototypeReviewButton.tsx:38`, `:73`,
  `:95`). All three call `openPrototypeReview`. A link with
  `?prototypeReview=<id>&prototypeTask=<task>` opens the same round
  (`PrototypeReviewHost.tsx:39-48`). Telegram builds that link from the
  installation's public address (`telegramPost.ts:37-41`).
- **The window.** `PrototypeReview`
  (`src/components/prototypeReview/PrototypeReview.tsx`) is a dialog over the
  board on a desktop and a full `MobileSheet` on a phone (`:689`). It shows a
  gallery of tiles per variant (`data-prototype-group`), a variant list or a
  phone chip row, round tabs, and the decide block: chosen chips, a reject
  toggle, the comment with dictation, Hide and Save. It polls
  `GET /api/tasks/<id>/prototypes` every 2 seconds while open
  (`src/hooks/usePrototypeReview.ts:88-92`).
- **The phone breakpoint** is any axis under 640 × 600
  (`src/lib/attention/eligibility.ts:25`).

### 2.4 How an answer reaches the seat

`reviewPOST` (`http.ts:225`) and `decisionsPOST` (`http.ts:294`) accept a
decision only from the operator (`directOperatorActivityAuthority`).
`decidePrototype` writes the decision with its persisted message text
(`prototypeDecisionText`, `decision.ts:75`) to the recipient
`world.orchestrator(project)` (`decision.ts:402`). That recipient is the
project's current seat (`world.ts:44-47`). `deliverPrototypeDecision`
(`deliveryWorker.ts:106`) then sends the text with a stable message key,
receipts, retries and seat succession. Today an answer always goes to the
seat, which carries it to the worker or the lane.

### 2.5 The sandbox that already runs agent scripts: the HTML report frame

The HTML report preview already runs agent-written HTML with scripts in the
operator's browser:

- `GET /api/artifact?mode=meta` mints a signed scope for one directory
  (`src/app/api/artifact/route.ts:180-193`, `mintFrameScope`,
  `src/lib/artifact/frameScope.ts:50`). The scope expires after 12 hours
  (`frameScope.ts:28`). On a team installation it names the minting session,
  and each read rechecks the session's liveness, the member's status and the
  workspace (`frameScope.ts:59-85`; route `:237-243`).
- `/api/artifact/frame/<scope>/<path>`
  (`src/app/api/artifact/frame/[...rest]/route.ts`) serves files inside that
  directory tree. It checks the path lexically and again after `realpath`, and
  reads through a pinned descriptor. Every response carries `sandbox` as a
  CSP. The document therefore has an opaque origin whether it is framed or
  opened alone (`frameScope.ts:109-115`). Each response also answers
  `Access-Control-Allow-Origin: null` so that module scripts load
  (`route.ts:63-66`).
- The perimeter lets the frame prefix through on the scope alone, because a
  sandboxed document's subresource requests carry no SameSite cookie
  (`src/proxy.ts:130-135`).
- The pane's iframe uses
  `allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals`
  for project files and `allow-scripts` for evidence
  (`src/components/preview/DocumentPanes.tsx:28-29`, frame at `:162-170`).
  Project frames set no network policy. Evidence frames allow no scripts at
  all (`frameCsp`, `frameScope.ts:120-131`).
- Requests that a sandboxed document makes to Delegatus's API are refused:
  `rejectCrossOrigin` refuses the literal `Origin: null` and any
  `Sec-Fetch-Site` other than `same-origin` or `none`
  (`src/lib/sameOrigin.ts:91-123`, the opaque-origin case at `:117`).

### 2.6 What the Viewer can read

`lexicalAllowedRoots` (`localFile.ts`) admits project folders and their
worktrees (`knownProjectFileRoots`,
`src/lib/scanner/projectDirectories.ts:162`), manually added projects, the
managed stage scratch `statePath("scratch")`, and the evidence roots.
Private tool and configuration areas stay closed except for the product's own
`scratch` and `evidence` passages, and hidden path components are refused
(`hiddenPathAllowed`). A stage gets its `$TMPDIR` under
`statePath("scratch")/llv-stage-*/tmp`, which is removed when the stage
settles. It also gets `$LLV_EVIDENCE_DIR = statePath("evidence", <pipelineId>)`,
or `evidence/agents/<hash>` outside a lane
(`src/lib/runtime/structuredSpawn.ts:229-239`). Lane evidence is kept until
seven days after the lane finishes (`TEMPORARY_DATA_RETENTION_MS`,
`src/lib/runtime/temporaryDataRetention.ts:17`; authority at
`temporaryDataProduction.ts:104`).

### 2.7 Capture drivers and docs prototype fixtures

- There is one driver of each kind (`AGENTS.md`, "Rendered evidence"):
  `scripts/capture-board-geometry.ts` (board geometry against a production
  build), `src/components/kanban/kanbanBoard.browser.test.tsx`,
  `src/components/mobile/issue1671Evidence.browser.test.tsx`, and
  `src/components/conversation/conversationWindow.browser.test.tsx`.
  `scripts/capture-directory.ts` is no driver. It only allocates capture run
  directories with a `-latest` link (`createCaptureDirectory`, `:48`).
- **How a docs fixture renders.** `buildEvidenceAssets`
  (`src/components/kanban/issue1695BrowserHarness.ts:826`) bundles a
  TSX fixture with `buildEvidenceFixture.ts`, which stubs server actions the
  way Next does. `serveEvidenceFixture` (`:846`) serves it on
  `127.0.0.1:0`. Its `responses` map is consulted first, which is how a docs
  prototype serves its own Tailwind build of `prototype.css` as `/style.css`.
  `openFixture` sets the language through `localStorage` and the phone's
  coarse pointer through `hasTouch`/`isMobile`. Fixtures with real components
  live under `docs/design/<topic>/prototype/` (for example
  `new-agent-window`, `task-timeline-outcomes`, `model-icon-motion`).
- **Plain HTML prototypes already in the repository** follow the contract
  this design needs. `docs/design/prototypes/memory-profiles/` is static HTML,
  CSS and scripts with no storage and no network. It takes
  `?screen=&state=&lang=&theme=`, `frame=1` hides its control bar for
  captures, and it sets its own CSP (its `README.md`). The
  `docs/design/mobile-v2/prototype/` and `desktop-v2/prototype/` folders
  route by `location.hash` and query.

### 2.8 Earlier answers

- **The closed live-preview design** (`docs/design/live-preview-click-to-comment.md`
  at `e0f47161`, task closed) analysed serving an agent's **dev server**
  inside the operator's signed-in Delegatus. Its conclusion holds here. A
  live app with full storage needs a site whose registrable domain differs
  from Delegatus's (its R6). A path under the Viewer's own origin, sandboxed
  like report frames, is sound, and only breaks apps that need storage or
  absolute paths (its R4, §5.2). A prototype written for this purpose can
  meet R4's conditions by contract, so this design takes R4. The same design
  measured one headless Chromium capture at two widths: 6.2–8.0 s from
  launch, with a peak of about 440 MB resident (its §5.6).
- **Transcript and memory searches** (project-scoped, then unscoped; §10)
  found the two form answers quoted in §0 and no other design for this
  feature.

## 3. The design

### 3.1 The shape: a live round with revisions

A **live prototype** has a stable id (`lp_<32 hex>`) and a sequence of
immutable **revisions** (`r1`, `r2`, …). Revision numbers are monotonic per
prototype. On the board it appears as a **review round** of its task, marked
live:

```
PrototypeReviewRound.live = { prototypeId: "lp_…", revision: 7 }   // local only
PrototypeDecision.liveRevision = 6                                  // what the operator was looking at
```

While the round is undecided, a new revision updates it in place. A decision
closes the round as today, and the agent's next update opens the next round
of the same prototype. Every existing surface therefore works without change:
the card button, the round tabs, the history, `read_prototype_review`,
Telegram and delivery. `prototypeReviewReplica` drops `live` by name, next to
`telegramPost` (`model.ts:35-36`). Without that line the rest spread in
`prototypeRoundMetadata` would copy it, and a linked installation's strict
schema (`replica.ts:15-29`) would reject the whole replica. `liveRevision`
needs no change there, because the decision projection lists its fields. The
linked installation then shows an ordinary round with frames.

A live round carries no critic record. Every surface that shows it calls it a
draft with no critic, in the operator's language, as the skipped-critic
disclosure does today (`store.ts:143-145`). Legatus never answers it, because
`legatus_decide` already treats variant reviews as ineligible.

### 3.2 Creating and updating: `publish_live_prototype`

One new MCP tool, bound to a new Viewer route `POST /api/live-prototypes`. It
uses the same target resolution as `publicationTarget` (`http.ts:122-133`):

```
publish_live_prototype {
  clientRequestId,               // 1–160; the same key with the same arguments replays
  taskId?,                       // omitted in a pipeline (bound to the lane's task); otherwise required, in the caller's project
  prototypeId?,                  // omitted: create; given: add a revision
  title?,                        // 1–120; required on create
  dir? | files?,                 // exactly one: a folder to copy, or inline [{ path, text }] (text types, ≤ 1 MiB in total)
  entry?,                        // default "index.html"
  variants?: [{ number 1–9, name 1–60, description 1–300, url? }],   // default: one variant at entry
  states?:   [{ id, name 1–60, url? }],                              // up to 8; default [{ id: "start" }]
  themes?:   ["light"] | ["light", "dark"]                           // default ["light"]
}
→ { prototypeId, reviewId, revision, unchanged?, url, frames: { state, dir }, warnings[] }
```

- **No critic.** The route never calls `prototypeCriticGate`.
  `publish_prototype_review` and its gate are untouched.
- **Who may publish.** Any agent conversation that may publish a review
  round on that task today. A lane stage is bound to its own task. A seat or
  worker names a task in its own project. A task owned by a linked
  installation is refused. Taskless seat forms do not exist in this mode,
  because the brief ties every prototype to a task. The operator's browser
  cannot publish.
- **Sources.** `dir` must lie inside a project root or worktree, the
  managed stage scratch or an evidence root, as `admittedAs` decides
  (`localFile.ts:256`). Every file inside must pass the same check. This is
  stricter than review frames, which may come from anywhere under the home
  directory (`input.ts:63-75`). A prototype carries text files, so private
  configuration areas stay closed.
- **What is copied.** Regular files only, with no symbolic links and no
  hidden components. Names match `[A-Za-z0-9._-]{1,100}`, at most 8 levels
  deep. Allowed extensions: html, htm, css, js, mjs, json, map, svg, png,
  jpg, jpeg, webp, gif, avif, ico, woff, woff2, ttf, otf, mp4, webm, txt.
  Each file is opened through the pinned-descriptor path (`openAdmitted`,
  `localFile.ts`) and sniffed like the frame route (`sniffAgrees`).
- **Unchanged content** (same file digests and same declaration as the latest
  revision) adds no revision and starts no capture. The answer says
  `unchanged: true`.
- **Warnings** (the publication still succeeds): root-absolute references
  such as `src="/app.js"`, which resolve outside the prototype; references to
  other sites, which the CSP blocks; `localStorage`, `sessionStorage`,
  `indexedDB` or `document.cookie` in a script, which throw in an opaque
  origin; and a missing entry file. Each warning names the file and line.
- **Replay.** The publication key is the caller plus `clientRequestId`, as in
  `publishRound` (`store.ts:116-125`). For `dir`, the digest covers the
  arguments, so each update after an edit needs a fresh key. The tool
  description says so.

**The contract a prototype follows** (the tool description and the stage
prompt state it):

1. Relative URLs only. Navigate with `#hash` or `?query` inside the folder.
2. No storage or cookies. Keep state in memory and in the URL.
3. Self-contained, with no network. Bundle fonts and images.
4. Read `lang` (`uk` or `en`) and `theme` (`light` or `dark`) from the query.
   `frame=1` hides any control bar the prototype draws for itself. These are
   the parameters `docs/design/prototypes/memory-profiles/` already reads.
5. Optional: set `window.__prototypeReady = true` once the state is drawn, so
   a capture waits for it (§3.6).
6. A React prototype ships its static build. A Vite project builds with
   `base: "./"`. For Delegatus's own docs fixtures, slice 4 adds a `--static`
   mode to `src/components/kanban/buildEvidenceFixture.ts`. It writes
   `index.html` with relative `app.js` and `style.css`, the bundle, and the
   Tailwind build of the fixture's `prototype.css`.

### 3.3 The store and serving

**The store.** `statePath("live-prototypes")/<lp>/` holds `meta.json`
(declaration, revisions, capture state, current round) and one directory per
revision, `r<n>/`, with `manifest.json` (path → sha256, bytes, type) and the
files. A file unchanged since the previous revision is hard-linked to that
revision's copy. The filesystem keeps the reference count, so unchanged
assets cost no space. Store files are read-only (mode 0400). Writes happen
under `withFileTransaction(<root>/<lp>.lock)`: staging, then `rename`, then
`meta.json` written atomically, then the round mutation under
`withPrototypeState`, the same order as `publishRound`. The store is added to
`fencedStores()` (`localFile.ts:103`). No path route may serve from it, and
it can never be the source of another publication.

**The route.** `GET /api/live-prototypes/frame/<grant>/r<n>/<path>`, a new
route modelled on the artifact frame route:

- The grant is minted by `POST /api/live-prototypes/<lp>/open`. That route is
  same-origin, sits behind the perimeter, refuses anonymous callers and
  checks that the caller may read the task's reviews (`reviewGET`'s
  `taskForPrototype`, plus the workspace on a team installation). The grant
  reuses `mintFrameScope`/`verifyFrameScope` with a new kind, `"prototype"`,
  whose directory is the prototype's store directory. It keeps their HMAC
  key, the 12-hour expiry, session liveness and member status. The artifact
  frame route refuses that kind, and the new route accepts only that kind.
- Only paths listed in revision `n`'s manifest are served, matched exactly
  after decoding, with `index.html` as the default. The file is opened with
  `O_NOFOLLOW` and checked with `openedAt`, as `prototypeMediaGET` does
  (`media.ts:89-93`). Responses stream through `streamWindow`.
- Every request passes `rejectForeignHost` (`sameOrigin.ts:72`). Every
  response carries `nosniff`, `referrer-policy: no-referrer`,
  `access-control-allow-origin: null` and this CSP, where `<root>` is
  `<origin>/api/live-prototypes/frame/<grant>/`:
  ```
  sandbox allow-scripts allow-forms allow-modals;
  default-src 'none'; base-uri 'none'; object-src 'none';
  script-src <root> 'unsafe-inline'; style-src <root> 'unsafe-inline';
  img-src <root> data: blob:; font-src <root> data:; media-src <root> blob:;
  connect-src <root>; frame-src <root>; worker-src <root>; form-action <root>
  ```
  It also carries the evidence frame's `permissions-policy`
  (`route.ts:355`). Live prototypes require a hostname or IPv4 address so
  the browser can enforce the path in each source. Literal IPv6 authorities
  receive a refusal with guidance to use the installation hostname.
- The slice 1 review link opens a minimal trusted frame host. Its own
  `frame-src` binds child navigation to the signed path. The file route
  refuses top-level browser documents.
- `src/proxy.ts` lets the new prefix through on the grant, as it does for
  the artifact frame (`proxy.ts:133`).

**Lifecycle reads.** `GET /api/live-prototypes/<lp>` returns the current
revision, the round id, the capture state and the frame list, with an `ETag`.
The live view polls it every 2 seconds while visible, as the review window
polls today, and receives 304 while nothing changed. Each poll reads one
`meta.json` of at most 16 KiB and one keyed task record to recheck current
ownership, workspace access and media lifetime.

### 3.4 Isolation and safety

**Adversaries.** (1) The prototype's code: whatever the agent wrote,
including text that a web page or an issue planted in the agent. (2) A
holder of a copied link. (3) Another member's agent on a team installation.
(4) A prototype that exhausts the machine.

**The boundary that does not move.** An agent runs as the installation's OS
user and can already read and send anything that user can (workspaces
design, D3). This design claims nothing against the agent itself. Its claims
concern what Delegatus serves, to whom, and with what reach.

| Claim | Check that holds it |
| --- | --- |
| The prototype cannot read Delegatus cookies, storage or DOM. | The iframe sandbox has no `allow-same-origin`, and every response carries the `sandbox` CSP. The document has an opaque origin, framed or alone (`frameScope.ts:109-115`, `DocumentPanes.tsx:22-29`). |
| The prototype cannot call Delegatus's API. | Its requests carry `Origin: null` and `Sec-Fetch-Site: cross-site`. `rejectCrossOrigin` refuses both (`sameOrigin.ts:115-123`). Subresource requests from an opaque origin carry no SameSite cookie (`frameScope.ts:9-11`). `connect-src` admits only the prototype's own root. |
| The prototype cannot replace or open Delegatus's tab. | The sandbox has no `allow-top-navigation*` and no `allow-popups`. This is stricter than project report frames, which allow popups that escape the sandbox (`frameScope.ts:117`). The closed design observed this keyword set refusing `top.location`, `window.open` and `target=_top` in Chromium 156 (its §6.4). |
| Opening a prototype contacts no third party, and captures are deterministic. | `default-src 'none'`, with every fetch directive limited to `<root>`, `data:` or `blob:`. |
| Only files the agent published are served, and only to readers of the task. | Exact manifest lookup in a fenced store with a pinned descriptor. The grant is minted only by an authenticated same-origin read that checks the task's project and workspace, and it is rechecked on every file (`verifyFrameScope`). |
| A copied link stops working. | The 12-hour expiry, sign-out, member revocation or a workspace change refuses the next file. Within 12 hours a copied link works in another browser until one of those happens, as report frames do today. It only exposes the prototype's own files. |
| An agent publishes only on its own project's tasks, and only the operator decides. | The publication fences of `publicationTarget` (`http.ts:122-133`) and the operator-only decision routes (`http.ts:225-232`, `:294-299`), unchanged. |
| The live view takes nothing from the frame. | The parent page installs no `message` listener for the frame in this design (§8). |
| The capture browser holds no Delegatus credential and can reach only the prototype. | A fresh profile. The prototype is served by the capture job's own `127.0.0.1:0` listener with the same CSP. No grant and no cookie exist in that browser (§3.6). |
| A prototype cannot exhaust the machine. | Size limits (§3.9). One capture at a time per installation, in the work slice, with a memory cap and a deadline (§3.6). A looping script stays in its frame's renderer on the live view's own page, away from the board (U3). |

**A prototype that pretends to be Delegatus.** It could draw a look-alike
sign-in inside its frame. The live view always frames it under Delegatus's
own bar, which names it as an agent's draft. Its CSP sends any form nowhere
outside the prototype's own files, and the design has no "open alone" mode
(§8).

### 3.5 The live view

**Address.** `/prototypes/<lp>`, a page modelled on `src/app/activity/page.tsx`.
It follows a prototype across its rounds, so a link stays valid after the
operator answers and the agent updates. `?r=<n>` pins a revision, `?v=<N>`
opens a variant and `?state=<id>` opens a state.

**Desktop** (both axes at or above 640 × 600). One bar of 48 px:

- **←** returns to the board.
- The **title** and a **status dot**. The dot's short popover holds the
  revision and its age, "draft, no critic", the frames (captured, capturing,
  failed or no browser, with the count of page errors) and a Reload row when
  a newer revision waits. A status is shown as a dot with a popover, with no
  text pill.
- The **variant chips**, the same chips the review window draws on the phone.
- **Phone | Desktop**, a two-segment toggle styled like `ModeToggle`
  (`DocumentPanes.tsx:33`).
- **⋯**, holding the language (uk, en), the theme, "Go to state…", "All
  frames" (opens the existing review window on this round) and the round
  history.

The stage below the bar holds the frame. In Desktop mode the frame fills the
stage. In Phone mode it is 390 × 844, centred and scaled down only when the
window is shorter. A right column of 360 px holds the review window's decide
block, extracted into a shared component that both surfaces use as is: the chosen
chips, the comment with dictation, **Send comment** (the existing reject with
a comment, which asks for the next round) and **Choose N** (the existing
choice). The column width matches the questions column (`PrototypeReview.tsx:569`).

**Phone.** The frame fills the screen at the phone's own width, so the
operator sees the prototype's real phone layout. A 52 px bar holds ←, the
title with its dot, and ⋯. The variant chip row sits under it. A bottom
button of 44 px, **Comment**, opens the decide block in a `MobileSheet`.

**Reload.** A new revision reloads the frame at the selected variant and
state within one poll (about 2 seconds). If the frame had focus in the last
15 seconds (`document.activeElement` is the iframe), the reload waits until
15 quiet seconds pass, or until the operator taps Reload in the dot's
popover. This keeps a click-through from being thrown back to the start. The
parent cannot read the frame's own location, so a reload returns to the
state chosen in Delegatus.

**Entry points, with no new chrome on the board.**

- The card's existing review button and the phone's prototype row open the
  live view when the task's waiting or newest round is live, and the review
  window otherwise.
- In the review window, each live variant's group begins with one more tile
  of the existing kind. It shows the latest frame and a pointer mark, and
  opens the live view at that variant.
- `publish_live_prototype` answers with an absolute `url`, built from the
  installation's public address the way `telegramPost.ts:37` builds review
  links, for the agent to post in its chat. Telegram follows Q2.

### 3.6 Screenshots, automatically

**When.** After each new revision. Requests are coalesced: a queued capture of
an older revision of the same prototype is replaced by the newer one, and the
same prototype is captured at most once per 60 seconds. One capture runs at a
time per installation, from a first-in-first-out queue of at most 32
prototypes.

**What.** Variants × states × {390 × 844 phone at scale 2 with a touch
pointer, 1440 × 900 desktop at scale 1} × {uk, en} × the declared themes, at
most 96 frames per revision. `publish_live_prototype` refuses a declaration
whose matrix exceeds 96 and says how many frames it would need. Each URL is
the variant's URL with the state's query and hash, plus
`lang=<l>&theme=<t>&frame=1`. A frame is taken after `load`,
`document.fonts.ready` and two animation frames, or after
`window.__prototypeReady` when the page sets it, with a cap of 10 seconds.
Reduced motion is on and the time zone is UTC. Page errors and console errors
are kept: at most 20 lines of 200 characters per revision, marked as page
text.

**How.** The capture job lives in the Viewer process as async code, labelled
`withViewerOperation("live-prototype.capture")`, and it drives a headless
Chromium:

- It drives the browser through `playwright-core`, which moves from
  `devDependencies` to `dependencies` (U6). The browser binary comes from
  `CHROME_BIN`, then the Playwright browser cache, then a system Chrome or
  Chromium. With none of them, the capture state is
  `unavailable: no-browser`. The live view still works, and the dot says
  frames are off.
- On Linux with a user systemd manager, the browser is started under
  `systemd-run --user --scope` in `WORK_SLICE`
  (`src/lib/runtime/cpuPlacement.ts:29`), the pattern of
  `src/lib/runtime/agentMemory.ts:85`, with `MemoryMax=1536M` and
  `CPUQuota=200%`. A scope inherits the pipe that Playwright talks to the
  browser through. Elsewhere it runs as a plain child. In both cases a
  5-minute job deadline closes the browser and stops the scope.
- The job serves the revision directory to its browser from its own listener
  on `127.0.0.1:0`, with the same headers as §3.3, and closes it when the job
  ends. The capture browser never talks to the Viewer's listener.

**Where the frames go.** First to the creating agent's evidence folder,
derived as `structuredSpawn.ts:236-239` derives it, at
`<evidence>/live-prototypes/<lp>/r<n>/v<N>-<state>-<width>-<lang>[-dark].png`.
`expandPrototypeInput` parses exactly that name (`input.ts:89-97`). The
frames are then copied into the round with `copyMedia` (`copy.ts:25`) and
replace the previous revision's frames on the round's variants, with `width`
and `lang` set. They are stored like review media and retire like review
media. The evidence copy is what a visual critic and a publish stage read
when the prototype graduates (§3.8). State ids are `[a-z][a-z0-9]{0,23}` and
may not be `en`, `uk`, `variant`, `dark`, `light` or `v1`…`v9`, so a name
always parses back.

**Cost.** Unmeasured for this matrix. The closed design's capture of two
frames took 6–8 s from browser launch and peaked at about 440 MB resident.
Slice 3 records the duration, frame count and the scope's `memory.peak` on
every job. It measures 48 frames before it ships, and states the result.

### 3.7 Feedback

- On the live view the operator picks variants and writes a comment. They
  send it with **Send comment** (the existing `reject` with a comment) or
  **Choose N** (the existing `chosen`). Both go through `reviewPOST` and
  `decidePrototype` unchanged. The request adds `liveRevision`, the revision
  the page showed.
- `prototypeDecisionText` adds one line, written by Delegatus:
  `Live prototype lp_… revision 6 (latest 7); shown: variant 2, state "merge", phone, uk`.
  The message goes to the seat through the delivery worker, with its key,
  receipts and retries (§2.4). `read_prototype_review` returns
  `decision.liveRevision` and the round's `live` block, including capture
  state and page errors.
- **The fast loop in a lane.** The prototype stage publishes, then ends with
  `needs_decision`, naming the review in its summary. The seat escalates the
  parked lane to that round (`dismiss_attention` with `escalate {reviewId}`),
  so the operator sees one row. The operator's answer arrives at the seat,
  which resolves the lane's decision with the comment
  (`pipeline_action resolve-decision`). That starts a fresh attempt of the
  same stage in the same worktree, with the question and the answer in its
  input (`renderDecisionInput`, `src/lib/pipelines/engine.ts:17630-17646`).
  The attempt publishes the next revision of the same prototype (it passes
  `prototypeId`) and parks again. All of this exists today. Each turn of the
  loop costs one seat turn and one stage start. Q4 asks whether the answer
  should skip the seat.

### 3.8 Fast and polished

| | Fast (live round) | Polished (review round) |
| --- | --- | --- |
| Tool | `publish_live_prototype` | `publish_prototype_review` |
| Gate | none; labelled a draft with no critic | visual critic, fix or operator skip, unchanged |
| Content | the clickable prototype plus automatic frames | frames and videos from the drivers or from the live captures |
| Updates | new revisions in place until answered | immutable |
| Answer | the same decision and delivery | the same |

**Graduation.** When the operator chooses a variant and asks for the polished
round, or the seat judges the iteration done, the lane continues: visual
critic → proto-fix (2 rounds, park) → publish. The critic judges
`<evidence>/live-prototypes/<lp>/r<n>/` of the chosen revision. Proto-fix
edits the folder and publishes a new revision, which captures again. The
publish stage calls `publish_prototype_review` with `dir` pointing at the
final revision's frames. That is the existing call with the existing gate,
and no frame is rendered twice. A visual change to Delegatus itself still
owes its evidence from the existing drivers (`AGENTS.md`). The captures
supplement those drivers for prototypes. Slice 4 also lets a polished round
name the live revision it came from (`liveRevision: { prototypeId, revision }`,
local only, omitted from replicas), so the polished round's variants open the
same live view.

### 3.9 Limits

| Bound | Value | Where it is enforced |
| --- | --- | --- |
| Files per revision | 400 | publication |
| Bytes per file / per revision | 8 MiB / 32 MiB | publication |
| Inline `files` | 1 MiB of text | MCP schema (the body cap is 8 MiB, `src/lib/mcp/inputLimits.ts`) |
| Variants, states | 9, 8 | schema |
| Frames per revision | 96 | publication refuses the declaration |
| Revisions kept per prototype | the latest 5, plus every revision a decision names | eviction after each publication |
| Code store | 1 GiB; oldest unreferenced revisions first, never a prototype's latest | eviction |
| Rounds per task | 30 with 1 MiB of metadata, as today (`input.ts:13`) | `store.ts:186-194` |
| Capture | one job at a time per installation, queue of 32, 5-minute deadline, 1.5 GiB, 200% CPU | capture job |
| Lifetime | per Q3; default as review pictures, 30 days after the task is done | eviction |

### 3.10 Every writer of a live prototype

| Writer | Changes | Key |
| --- | --- | --- |
| `publish_live_prototype`, create | `meta.json`, `r1`, a new round | publication key |
| `publish_live_prototype`, update | `r<n+1>`; updates the undecided round's title and variants in place, or opens the next round after a decision | monotonic `revision` |
| Capture completion | the frames of `r<n>`; attaches them to the round only while `round.live.revision` is still `n` | `revision` |
| Operator decision | `decision` with `liveRevision` | `liveRevision` plus the existing decision revision |
| Hide or dismiss | as today | round id |
| Eviction | removes `r<k>` (never the latest, never a decided one), and the whole prototype at its lifetime's end; `mediaRemovedAt` on the round, as today | `revision` |
| Replica export | omits `live` and `liveRevision` | none |
| Legatus | none: variant reviews are ineligible | none |

A decision saved on revision 6 while revision 7 is being published keeps 6.
The publication then finds the round decided and opens the next round with 7.
Both paths change the round under the prototype state lock
(`withPrototypeState`, `store.ts:22-24`), which orders them. The live
publication takes its own `<lp>.lock` first and never holds the decision lock.

## 4. Alternatives considered

| Option | Verdict |
| --- | --- |
| Serve the folder live from the agent's worktree or `$TMPDIR` through the existing artifact frame (no copy) | Rejected. A stage's `$TMPDIR` disappears when the stage settles, and a worktree is swept, so the prototype dies with the agent. Captures and comments would have no fixed revision. Project frames also allow escaping popups and any network. |
| A dev server per prototype, framed live | Rejected for this requirement. The closed design shows it needs a preview domain of its own and a process owner (its §5.2 R6, §6.3–6.4). Prototypes need neither. |
| The agent captures its own frames with a shared script | Rejected as the default. Agents of other projects have no such script, a stage may end before it captures, and nothing would bound the machine-wide load. An agent may still publish frames of its own through `publish_prototype_review`. |
| Chrome's own `--headless --screenshot` per frame, with no library | Rejected. One browser launch per frame (96 per revision), no touch pointer for phone layouts and no readiness signal. |
| A comment thread on one live round (comments that do not close it) | Deferred (§8, Q6). It needs a second delivery path next to decisions. |
| Embedding the frame in the review dialog only | Offered as Q1 (c). A looping prototype could freeze the board's tab, and the dialog's stage is narrow (§3.5). |

## 5. Slices

Each slice is one shippable PR. Its tests run by explicit path, isolated
(`HOME`, `XDG_CONFIG_HOME`, `TMPDIR`, `LLV_STATE_DIR`, and the control URL on
a closed port). Estimates count the lane's build and one review round.

### Slice 1. Store, tool and sandboxed serving (backend)

- **Changes.** New `src/lib/livePrototype/` (`input.ts`, `store.ts`,
  `http.ts`). Routes `src/app/api/live-prototypes/route.ts`, `[id]/route.ts`,
  `[id]/open/route.ts` and `frame/[...rest]/route.ts`. In
  `src/lib/artifact/frameScope.ts`, the `"prototype"` kind; the artifact frame
  route refuses it. `src/lib/artifact/localFile.ts`: `fencedStores()`.
  `src/proxy.ts`: the prefix. `src/lib/prototypeReview/types.ts`:
  `round.live`, `decision.liveRevision`. `src/lib/prototypeReview/model.ts`:
  `prototypeReviewReplica` drops `live` by name.
  `src/lib/mcp/server.ts`: name lists, schema, description.
  `src/lib/mcp/bindings.ts`: binding. `src/lib/mcp/workspaceFence.ts`:
  route-fenced. `docs/guide/mcp.md`. The review window shows a live round as
  a round with variants and, until slice 2, a plain link to the frame.
- **New tests.** `src/lib/livePrototype/store.test.ts`: copy, hard-link
  reuse, unchanged content, eviction, the writer table of §3.10.
  `src/lib/livePrototype/http.test.ts`, with hostile inputs: `..`, encoded
  separators, symbolic links inside and at the root, a hidden directory, a
  private configuration path, oversize files, a banned extension, another
  project's task, a linked task, a forged, expired or other-kind grant, a
  revoked member, a workspace removal, an unlisted path, and the exact
  CSP/sandbox/CORS headers on every response. A replica case: a task with a
  live round exports a replica that `isPrototypeReplica` accepts, with no
  `live` field.
- **Dependent tests to run.** `src/app/api/artifact/route.test.ts`,
  `src/app/api/artifact/frame/[...rest]/route.test.ts`,
  `src/proxy.test.ts`, `src/proxy.host.test.ts`,
  `src/lib/prototypeReview/model.test.ts`, `src/lib/links/taskWire.test.ts`,
  `src/lib/prototypeReview/http.test.ts`,
  `src/lib/prototypeReview/fences.test.ts`,
  `src/lib/prototypeReview/stateReads.test.ts`,
  `src/lib/prototypeReview/mcpReceipts.test.ts`,
  `src/lib/mcp/server.test.ts`, `src/lib/mcp/inputLimits.test.ts`,
  `src/lib/mcp/workspaceFence.test.ts`,
  `src/runtime-host/mcpRuntimeCompatibility.test.ts` (it compares the server's
  catalog with `MCP_TOOL_NAMES` and is run unchanged).
- **Open work it meets.** #4579 (`prototypeReview/store.ts`, `read.ts`),
  #4804 (`localFile.ts`), #4197 (`proxy.ts`), and several open PRs on
  `mcp/server.ts`. Combine them in scratch with `git merge-tree` before
  building.
- **Estimate.** About 1,300 lines with tests. 2 days.

### Slice 2. The live view (desktop and phone)

- **Changes.** `src/app/prototypes/[id]/page.tsx` and
  `src/components/prototypeReview/LivePrototypeView.tsx`. The decide block is
  extracted from `PrototypeReview.tsx` into `DecideBlock.tsx`, used by both.
  `PrototypeReview.tsx` gets the live tile. `PrototypeReviewButton.tsx` opens
  the live view for a live round. `decision.ts` writes the text line and
  `liveRevision`. Adds en and uk strings.
- **Tests.** New `LivePrototypeView.dom.test.tsx` (reload rules, pinned
  revision, refusal kept as typed). Dependent:
  `PrototypeReview.dom.test.tsx`, `decision.test.ts`,
  `answerDelivery.test.ts`, `decisionDrafts.test.ts`,
  `MobileKanban.dom.test.tsx`.
- **Rendered evidence through the existing drivers.** One `describe` in
  `src/components/kanban/kanbanBoard.browser.test.tsx` at 1440 and 1000 px,
  and one in `src/components/mobile/issue1671Evidence.browser.test.tsx` at
  390 × 844, each in en and uk, light and dark. They serve a small static
  prototype through `serveEvidenceFixture`'s `responses`. States: loading,
  live, a newer revision waiting, capture failed, decided, comment sheet open
  (phone), ⋯ open. The case also settles U1 and U5 where Chromium can.
  Visual critic.
- **Estimate.** About 1,500 lines. 2–3 days including the critic round.

### Slice 3. Automatic frames

- **Changes.** `src/lib/livePrototype/capture.ts` (queue, coalescing,
  placement, the job's own listener, naming, copy into the round). The status
  dot's capture states and the `read_prototype_review` capture fields.
  `playwright-core` moves to `dependencies`, with the Next server
  configuration keeping it external (U6).
- **Tests.** `capture.test.ts` with a fake browser port: coalescing, the
  frame cap, deadlines, no-browser, a failed frame, file names that
  round-trip through `expandPrototypeInput`, and frames attached only to the
  current revision. One real-browser case, gated by `CHROME_BIN`, captures a
  two-state fixture at both widths. The supply-chain gate runs for the
  dependency move. Before shipping, measure a 48-frame revision three times
  (duration, `memory.peak`) and record the result.
- **Estimate.** About 900 lines. 2 days.

### Slice 4. The fast lane and graduation

- **Changes.** The prototype guidance line in
  `src/lib/pipelines/prompts.ts:161` names the fast route, the contract
  (§3.2) and graduation. The builder and visual-critic scaffolds in
  `src/lib/roles/defaults.ts` let a critic judge the live frames directory.
  `buildEvidenceFixture.ts` gets `--static`. `publish_prototype_review`
  accepts an optional `liveRevision` (local, omitted from replicas). The seat
  procedure for the needs_decision loop goes in the conveyor skill.
- **Tests.** A `--static` output test (relative URLs, CSS present).
  `src/lib/prototypeReview/input.test.ts` and `http.test.ts` for
  `liveRevision`. No test checks prompt wording (`AGENTS.md`).
- **Estimate.** About 350 lines. 1 day.

### Slice 5, only if Q4 (b). The answer resolves the waiting stage directly

- **Changes.** In `deliveryWorker.ts` and `decision.ts`: when the live
  round's source stage is parked with `needs_decision` on this review, deliver
  by resolving that stage's decision with the guards of `resolve-decision`
  (expected stage, attempt and revision), which starts the stage's next
  attempt with the answer, and send the seat a copy. Otherwise deliver as
  today. Touches `src/lib/pipelines/engine.ts` only through its existing
  action entry.
- **Tests.** `decision.integration.test.ts`,
  `answerDelivery.integration.test.ts`, `deliveryWorker.test.ts`, plus a
  stale-guard case and a seat-succession case.
- **Estimate.** About 600 lines. 2 days.

Order: 1 → 2 → 3 → 4, with 5 last if chosen. The Telegram and lifetime
answers (Q2, Q3) are parameters of slices 1 and 3.

## 6. The requirement through the design

| Requirement | Where it is met |
| --- | --- |
| R1 Fast, no critic, one call or a folder | §3.2: one call with `dir` or `files`, no gate. A reload shows a revision within one poll (§3.5). |
| R2 Inside Delegatus, convenient, own page; desktop and phone | §3.5: a full-window view with its own address, opened from the card and the review window, at the phone's native width. |
| R3 Many screenshots, automatic, both widths and languages | §3.6: up to 96 frames per revision, stored like review media, from one product job with no driver per issue. |
| R4 The answer reaches the agent or seat as today | §3.7: an ordinary decision with the existing delivery. Q4 offers the direct path. |
| R5 Polished rounds unchanged, with graduation | §3.8: the gate untouched, and the captured frames reused by the critic-gated lane. |

## 7. Questions for the operator

Each question stands alone. The recommended option is marked.

**Q1. Where should a clickable prototype open?**

- **a) Both: its own full-window page with its own link, which the task's
  review button and every variant in the review window open (recommended).**
  The board stays untouched while you click, and a prototype that hangs can't
  freeze it.
- b) Only its own page. The review window keeps only the pictures.
- c) Only inside the existing review window, over the board. Less room, and
  a broken prototype can freeze the board's tab.

**Q2. How should a new prototype reach you?**

- **a) The card's review button and a link the agent posts in chat;
  Telegram only for the first version of each prototype (recommended).**
- b) The card's button and the chat link, with no Telegram.
- c) Also a Telegram message for every new version. With fast iteration,
  that can mean many messages.

**Q3. How long should a fast prototype stay clickable?**

- **a) Like review pictures: until 30 days after its task is done
  (recommended).**
- b) 7 days after its last change.
- c) Until you remove it.

**Q4. Who carries your comment to the agent?**

- **a) The project's seat, as review answers go today (recommended to
  start).** The seat passes it on, usually within its next turn.
- b) Straight to the prototype stage waiting for it: Delegatus restarts that
  stage with your comment, and the seat gets a copy. This saves one seat turn
  per comment and needs one more piece of work (about 2 days).

**Q5. How many screenshots per change?**

- **a) Phone and desktop, Ukrainian and English, light theme; dark as well
  when the prototype has one (recommended).** Up to 96 pictures per change.
- b) Always light and dark. Twice the pictures and twice the machine time.
- c) Phone and desktop in Ukrainian only. The fastest.

**Q6. What should one comment do?**

- **a) Each comment you send closes that version; the agent's next change
  opens the next one (recommended).** This is how review answers work today.
  A task holds up to 30 such rounds.
- b) Comments collect on one version until you choose a variant. This needs
  a second way of delivering messages, about 3 more days.

## 8. Deferred — not currently justified

- **Live dev servers and live React routes** of an application. They need a
  preview domain and a process owner, as the closed design showed. A static
  build covers prototypes.
- **Watching the folder** to publish without a call. The call is one step,
  and a watcher adds per-folder lifecycle and background work. Revisit if
  agents forget to publish.
- **A message bridge from the frame**: reporting the in-frame state, or
  picking an element to comment on. The operator asked for no marking tool.
- **"Open alone in its own tab".** The live view is the place to click. A
  bare frame at Delegatus's address invites look-alike pages.
- **The desktop layout on a phone, scaled down.**
- **A comment thread on one round** (Q6 b), and a larger round budget for
  live rounds.
- **Resources from other sites** (fonts, CDNs) through a relay.
- **Recording click-through videos.**
- **Clicking live prototypes on a linked installation**, which shows the
  round's frames only.
- **Taskless live prototypes from a seat.**
- **Storage in prototypes** through an injected shim.

## 9. Unknowns, and the observation that settles each

| # | Unknown | Observation that settles it |
| --- | --- | --- |
| U1 | In an opaque-origin sandbox: whether `history.pushState`/`replaceState` with a hash or query works (the `mobile-v2` and `desktop-v2` prototypes use it), whether a prototype's own meta CSP with `'self'` still loads its files, and whether real product components used by a docs fixture touch storage outside `try` (the locale read is guarded, `src/lib/i18n/index.ts:12-17`). | The slice 2 driver case loads the three existing HTML prototypes and one `--static` fixture in the live view, in Chromium, and records page errors. |
| U2 | Whether installations from the npm package on Linux and macOS have a Chromium for captures. | On a scratch install, look for `CHROME_BIN`, the Playwright cache and a system browser. The closed design left the same question open (its U2). |
| U3 | Whether Chromium runs a sandboxed opaque-origin frame in its own renderer process, so a busy loop cannot freeze the live view's own controls. | Open a prototype with a busy loop and read Chromium's task manager. The page layout already keeps the board out of that tab. |
| U4 | The capture time and memory of a 48-frame revision on this machine. | Slice 3's three measured runs (§3.6). |
| U5 | iOS Safari and Android Chrome with a sandboxed frame loading module scripts under `Access-Control-Allow-Origin: null`. | Open the slice 2 fixture prototype on both phones. |
| U6 | Whether `playwright-core` can ship as a production dependency (bundle size, external packages in the Next server build, the supply-chain gate). | Slice 3's build and the supply-chain gate. |
| U7 | How many comments a prototype takes before it is done, against the 30-round budget of a task. | Count rounds per live prototype for two weeks after slice 2. |

## 10. Evidence and method

- **Reads.** Every file cited above, at `8078445a0f`. The closed design was
  read from commit `e0f47161` with `git show`. The board task was read in
  full with `get_task`. The operator's 2026-12-08 comment was read in the
  seat's conversation, and is paraphrased above because it is private.
- **Earlier answers.** `search_transcripts` was run project-scoped for
  "clickable prototype served inside Delegatus own page iframe" and a Russian
  phrasing of "click the prototype yourself, beyond screenshots", and
  unscoped for "static export prototype sandbox frame operator clicks through
  prototype review panel". `search_memory` was run for fast clickable
  prototypes. They found the two form answers in §0, the evidence-frame work
  that the frame route now carries (§2.5), and no earlier design for this
  feature.
- **Open work.** `gh pr list` (100 open PRs, read 2026-12-08) for the files
  named in §5. The overlaps are listed under slice 1.
- **Not run.** No test, build, typecheck or browser: the brief is
  design-only on a shared machine. The unknowns in §9 are the observations
  those runs would make.
