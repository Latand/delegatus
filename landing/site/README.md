# The Delegatus landing (delegatus.org)

Source for the published landing, reviewed against `main`.
The top of the page is the approved round-3 design
(`docs/design/prototypes/landing-video/round-3/`): a header, the hero with a
short voiced film behind its poster, the film's seven chapters, «What you can
leave to Delegatus» and the Board picture. Every picture of the product below
it is the product: Delegatus's own interface, bundled for the browser and
running over invented data, in an iframe the visitor can click through. The
page ends with the install section and the footer. It follows the browser's
colour scheme; the film, the frames and the install box stay dark in both.

## Build and open

```
LANDING_MEDIA_DIR=/path/to/films bun landing/site/build.ts   # → landing/site/dist/
bun landing/site/build.ts --no-films                         # the same page without the films
bunx serve landing/site/dist
```

The two films (about 17 MB each) stay out of git. `media/film.json` names
each language's file, its SHA-256, size, length and chapter starts. The build
reads the files from `LANDING_MEDIA_DIR`, checks size and hash, and copies them
to `dist/media/film-<lang>.<first 12 hex of the hash>.mp4`. A name that changes
with the bytes lets the Worker cache them for a year. A missing folder, a
missing file or a mismatch stops the build with what to do. `--no-films`
builds without them, for tests and CI: the poster stands with no Watch button
and the chapter list still reads. The captions come from the committed
`media/captions-<lang>.vtt` and get the same hashed names; the build writes
`dist/film-data.js` with each language's film, captions, length, chapter
starts and the narration of each chapter, read from the captions.

The demo is an ES module that answers the interface's requests inside the
page, so the site has to be served over HTTP; a `file://` page cannot load it.
`?lang=uk` or `?lang=en` picks the language; the switch in the header
remembers the choice, and so does the switch inside the demo. The switch also
swaps the film, its poster, captions and chapter times.

Renders for review (never committed):

```
flock /var/tmp/llv-heavy-gate.lock bun landing/site/capture.ts
```

It takes 1440×900 and 390×844 in English and Ukrainian: the full page, the
first screen, each section (the FAQ with its first answer open, «What you
can leave to Delegatus» with and without its comparison), the hero's film as
its poster, with its chapter list open, playing, paused and ended, every tab
of every frame, and the legacy install. `report.json` beside the PNGs lists
page errors, requests the demo left unanswered, and sideways overflow.
`--scheme=light` renders with the browser asking for a light colour scheme.

```
flock /var/tmp/llv-heavy-gate.lock bun landing/site/capture.ts --check-film
```

drives the film at 1440×900 and 390×844 in both languages, served as the
Worker serves it. It fails unless a cold load and a scroll through the whole
page request no film (the captions, under 6 KB, do load); a click plays it
from the start with sound and captions on; a chapter seeks to its start; a
byte range of the film answers 206; Space on the player pauses and resumes
it; it goes full screen with captions; it plays again after its end; reduced
motion starts nothing and moves nothing in the hero; a language switch
stops it and swaps film, captions and chapter times; and Enter on Watch
starts it; and a film that answers 404 raises the alert under the controls
in the page's language and plays on the next Watch. The Worker's `/media/`
handler reads the file through a stand-in for the asset binding that, like
the real one, states no length, so the films' lengths come from
`media/film.json`. On a `--no-films` build it checks that the poster stands
with no player. `film-check.json` lists every request for `/media/` with its range,
status and bytes.

```
CHROME_BIN=/usr/bin/google-chrome-stable bun landing/site/capture.ts --check-prompt
```

expands the Claude Code and Codex install prompts in the install section,
in both languages and widths, and fails unless the whole prompt can be read to
its last line, with nothing clipped by the prompt's box or a container around it.

```
CHROME_BIN=/usr/bin/google-chrome-stable bun landing/site/capture.ts --check-fullscreen
```

puts each of the six frames full screen through its control, in both
languages at 1440×900 and 390×844, once with the browser's Fullscreen API and
once as the overlay iPhone Safari gets (no element fullscreen there). It fails
unless the iframe runs unscaled at the width of the screen and at the height of
the frame's area, the control clears the product's own controls, the frame is
not reloaded, Esc (overlay) and the control (API) leave, and the page's scroll
position comes back. PNGs go to `/tmp/landing-fullscreen-renders/`.

## Files

| file | what it holds |
| --- | --- |
| `index.html` | the header, the hero with the film and its chapters, «What you can leave to Delegatus», the Board, the seven sections of live frames (run, full autonomy, learned rules, open, limits, reach, FAQ), the install section, the footer with the version and what its release brought, and the install-box template |
| `styles.css` | the page: type, the light and dark tokens, the film and its poster, the frames around the demo |
| `copy.js` | every visible string of the page in English and Ukrainian, and the two install prompts. The strings of the approved page are copied verbatim from the round-3 prototype |
| `film.js` | the hero's film: the poster until a click, then the browser's own player with captions; the chapter list; the language switch |
| `filmData.ts` | reads the captions for the build: cue times and each chapter's narration |
| `media/film.json` | each film's name, SHA-256, size, length and chapter starts |
| `media/captions-*.vtt` | the films' captions |
| `media/board-*.svg` | the Board section's picture, light and dark in one file |
| `mascot.js` | the mascot's two poses (unchanged from A) |
| `main.js` | language, install boxes, the phone's send-the-link action, the legacy giggle, the release line, and the controller of the live frames |
| `demo/demo.tsx` | the demo: the real `Viewer`, the answers to its requests, the scripted steps, the views |
| `demo/world.ts` | the invented harbor-api world at each step, in both languages, and beside it the seat tick's autonomy episode, the learned rules and their curator, each task's limit spend and the accounts' limit history |
| `demo/taskIcons.json` | the lucide drawings of the demo's task icons, written by the build |
| `build.ts` | bundles the demo, compiles the product stylesheet, checks and copies the films, assembles `dist/` |
| `audioAssets.ts` | the cue files the demo's Viewer requests at the site root, copied from `public/audio/cues/` into `dist/audio/cues/`; the build fails when one is missing. The 5 MB music bed is left out: the demo bundle loads a loop-asset module with no asset, so the sound menu omits the loop controls |
| `capture.ts` | the render driver |

## The app downloads

The install section at the end of the page offers the Mac disk image and the
Debian/Ubuntu package beside the prompt. The buttons link to `/download/mac` and
`/download/deb` (`index.html`, `data-download`), which the Worker
(`landing/download.ts`) redirects to the file on the newest stable GitHub
release. The page names no release, so a new one needs no edit or deployment
here, and the site keeps no copy of an installer.

The Worker reads the newest release and its files from GitHub's API and picks the
name `publish.yml` attaches. When the API refuses (60 anonymous calls an hour
per address, shared with other Workers), it takes the tag from the
`releases/latest` link and checks the installer's `.sha256` file. It never
requests an installer: GitHub counts even a HEAD request as a download, and
those counts are the download statistics. Each data centre keeps the answer for five minutes. When
GitHub does not answer or the file is missing, it serves the last good answer,
kept for up to 30 days, and asks again after a minute; without an earlier answer
the visitor gets the releases page. Browsers never store the redirect.
A renamed installer in `publish.yml` needs the same change in `download.ts`.
The footer's version comes from npm and stays hidden until npm answers.

The three points under it, «New in 2.9.0», are written by hand: `news.title` and
`news.c1`–`news.c3` in `copy.js`, with the English text repeated in `index.html`.
They name their release, so they stay true when a later one ships. Change them
with a release worth telling about, and publish the page after that release is out.

```
CHROME_BIN=/usr/bin/google-chrome-stable bun landing/site/capture.ts --check-downloads
```

renders the install section at 1440, 900 and 390 wide in both languages and colour
schemes, and fails unless every button and line reads whole in the page's
language, links to its download route, is at least 44 px tall and reaches 4.5:1,
and the first-open link matches the section's «I still use a terminal» link in
size, colour, underline and height.

## Worker configuration and publication

`landing/wrangler.jsonc` is the source of the `delegatus-landing` Worker
configuration. It retains the compatibility date, the two custom domains,
`workers_dev: false` and static 404 handling of the existing deployment.
Assets come from `landing/site/dist/`. The Worker handles `/api/*`,
`/stats` (including subpaths) and the two download routes before the `ASSETS` fallback.

`/media/*` also runs the Worker first. Workers static assets answer a
`Range` request with the whole file and no `Accept-Ranges` header
([Cloudflare docs](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)),
and Safari needs byte ranges to play and seek a video. `landing/media.ts`
fetches the file from `ASSETS` and answers a single range with 206 and
`Content-Range`, an unsatisfiable one with 416, and everything else with the
whole file. The hashed names get a one-year immutable cache. `landing/entry.ts`
wraps `landing/worker.ts` with it, so the event and stats handler is unchanged. Wrangler
creates the SQLite-backed `STATS` binding through the first migration and
provides the `STATS_VERSION` deployment identifier. Install and event
writes and signed-in page reads use the object.

From the repository root:

```sh
flock /var/tmp/llv-heavy-gate.lock bun landing/site/build.ts
bunx wrangler deploy --config landing/wrangler.jsonc --dry-run
```

The authorized seat publishes from the protected Wrangler environment
(`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`). Keep the existing
`STATS_AE_TOKEN` (Account Analytics Read) and `STATS_ACCOUNT_ID` secrets
through the one-time history import. The rollout covers import completion,
removal of those secrets and the edge Access application, passkey enrollment
through `STATS_ENROLLMENT`, and revocation of the old token.
See [the private stats rollout](../../docs/design/stats-private-login.md#5-rollout).

## Site event contract

The page uses `navigator.sendBeacon` to POST JSON to `/api/event` on these
actions. Copy events count button clicks, including attempts where clipboard
access fails. Opening any frame full screen counts once, including the Safari
overlay. The page no longer sends `demo_start`: it counted the hero's demo,
which the film replaced, and starting the film, a chapter or the chapter list
sends nothing. The Worker still accepts the event and `/stats` still shows
its history.

| `event` | Required fields besides `event` |
| --- | --- |
| `copy_prompt` | `lang`: `en` or `uk`; `agent`: `claude` or `codex` |
| `copy_legacy` | `lang`: `en` or `uk` |
| `demo_start` | `lang`: `en` or `uk` |
| `fullscreen_open` | `lang`: `en` or `uk` |

Every extra field, unknown event, invalid value, malformed JSON or body over
1024 bytes receives 400 and writes nothing. Valid events receive 204 and write
one increment to the day’s aggregate. The Worker adds only `request.cf.country` (a two-letter
code, or an empty string when unavailable). It stores no cookie, id or IP.

For the metrics reader, `site_event_days` stores totals by UTC day, event,
agent (empty for the other events), language and country. `/stats` sums the
totals across agent, language and country for each day and action. The
footer discloses the Cloudflare Web Analytics beacon and the four actions in
English and Ukrainian.

Focused checks:

```sh
bun test landing/worker.test.ts
LANDING_RENDER_DIR="$HOME/Pictures/delegatus-review/site-metrics" \
  flock /var/tmp/llv-heavy-gate.lock bun landing/site/capture.ts --check-events
LANDING_RENDER_DIR="$HOME/Pictures/delegatus-review/site-metrics" \
  flock /var/tmp/llv-heavy-gate.lock bun landing/site/capture.ts
```

`--check-events` exercises the real page and handler at both widths and in
both languages with a local recording binding; it writes no Cloudflare data.
It checks the install box and both agents, legacy copies, that the film and
its chapters send nothing, full-screen open/close, no events on load or
unrelated controls, and unavailable analytics.

### Analytics Engine permissions

Runtime [`writeDataPoint`](https://developers.cloudflare.com/analytics/analytics-engine/get-started/)
uses the Worker binding directly, with no API token. Uploading a Worker with
an `analytics_engine` binding requires Account → Workers Scripts → Edit
(API name [`Workers Scripts Write`](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/create/)),
already used by the landing's deploy token. Reading the
[SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/)
requires Account → Account Analytics → Read and belongs to the metrics reader.

Observation on 2026-09-30: deploy token verification, zone and Worker settings
returned HTTP 200; the deployed Worker had no bindings. SQL
`SELECT 'permission_probe' AS message` and `SHOW TABLES` both returned HTTP 403
`Authorization error`. Account information did not establish Analytics Engine
eligibility; the permission catalog returned 403 (9109). The operator accepted
proceeding with S3/S4 and checking account eligibility on publication after
merge. SQL read access is handled separately for the metrics script.

To create its separate read-only token in the Cloudflare dashboard:

1. Open **My Profile → API Tokens → Create Token → Create Custom Token**.
2. Name it for the metrics reader. Add **Account → Account Analytics → Read**.
3. Under **Account Resources**, select **Include → Specific account**, choosing
   the account that owns the landing Worker. Set any desired IP restrictions
   and expiry.
4. Choose **Continue to summary → Create Token**. Save the token once in the
   protected local secret source used by the metrics reader; never paste it
   into the repository, logs or a pull request.
5. Using that source, repeat `SELECT 'permission_probe' AS message` and
   `SHOW TABLES` through the SQL API. A dataset table appears after its first
   data point. After publication, a copy click should appear in the metrics
   script within minutes. If Cloudflare requests Analytics Engine activation,
   the operator enables it for the account before the deployer retries.

## How the hero's film works

`film.js` keeps the poster until a click. The `<video>` has `preload="none"`
and no `src` until then, so a visit that never plays it fetches none of the
film; the captions track (a few KB) is attached with `default` and loads with
the page. Watch, or a chapter, sets the language's film, seeks to the start,
turns the captions on and plays it with sound; the poster leaves and the
browser's own controls take over, with captions, full screen and the keyboard.
The poster is HTML and CSS drawn over the brand's sprite sheet
(`public/brand/schemes/<lang>/06-orchestrator-map.svg`), so it follows the
colour scheme and stands alone on a build without films. Opening the chapter
list pauses the film; a language switch stops it and stands the poster again.

## How the live frames work

`demo/demo.tsx` renders `@/components/Viewer`, the same component the product
serves, and replaces `fetch` and `EventSource` so every request is answered
from `demo/world.ts`: files, tasks, pipelines, transcripts, the orchestrator's
seat and report log, accounts and limits, message search. The build stubs
`"use server"` modules the way Next does for a client bundle, compiles
`src/app/globals.css` through Tailwind and pins it to the dark palette.

The world is a function of the step and the language. The frames on the page
open at its last step (`step=5`); the scripted steps before it (a request
typed into the orchestrator's composer, a task and its pipeline, Build, Review,
a decision) remain in `demo.tsx` and are reachable with `?step=0`. Each step
moves the world forward and tells the board through the runtime stream, the
way a running Delegatus does.

The page talks to each frame by message: which step to jump to, which view to
show. A view is reached by pressing the product's own controls (fold the
orchestrator, dock it at the side, open a pipeline, open a conversation, the
accounts trigger, `/` for search), found by their labels in the product's own
dictionaries, so both languages work. Frames navigate in place. Language changes reload visible frames;
frames farther down refresh when the reader approaches them.

On a touch phone the frames are pictures the page scrolls over. `layout()` in
`main.js` sets `pointer-events: none` on a frame that runs the phone layout
while the primary pointer is a finger and the frame is not full screen, so the
browser itself scrolls the page, with its own momentum, whatever a swipe starts
on. The landing's tabs change a frame's screen, and the full-screen control
opens the demo for use. A window with a mouse keeps its frames interactive at
any width.

## The three later sections

`docs/design/landing-refresh-autonomy-memory.md` is their brief. Each is one
more frame over the same world, reached by the product's own controls:

| Section | Frame | Views (`data-view`) |
| --- | --- | --- |
| Full autonomy | `.live-auto`, 908×760, `data-exact` (the board is scrolled to its In progress column, so the frame's edge falls in the gap after it on every screen) | `autonomy`: the tick switch in the seat's head opens its panel, which spans the chat's column so no word of the chat stands beside it (the phone: the seat sheet, shortened until its last row is whole, then its tick row); `decisions`: the same panel with Details open, standing at the panel's top so the view opens on a heading |
| Learned rules | `.live-mem`, 1180×760 | `rules`: the board's ⋯, «Learned rules», the Orchestrator's every-project row in the level list, its first rule expanded (the phone: the menu's project rules, then the level screen); `curator`: the project row, the curator's passes and what it archived; the window's close control takes no focus ring |
| Limits | `.live-use`, 1444×760 (without the rail the board is 1404 px wide and holds its balanced columns, with the rail 1194 px and it scrolls: either way no card title breaks inside a word) | `spend`: the board with the seat folded, every card's marks; `task`: one card's spend popover (the phone: the task screen at its Limits), drawn larger as the page shrinks the frame and slid to where it covers whole lines or none; `history`: the rail's Claude week button opens the burndown, which takes the board's place beside the rail on a page drawn larger as the frame shrinks |

A frame is drawn at 0.62 of its size on a 1000 px page. `setFrameZoom()` in
`demo.tsx` reads the iframe's drawn width over its own and sets `--demo-zoom`
(1 at full size, up to 1.8), which the spend popover and the burndown
use, so their text stays at about 10 px rendered at every desktop width.
`data-exact` on a frame (`main.js`) keeps its logical width at every page width
instead of widening it to the page's.

`autonomy=1` in a frame's query turns full autonomy on for that frame alone:
at step 5 the orchestrator has answered the retry window itself, so that
pipeline's Build runs again and nothing waits for the visitor. The reach
frame keeps its waiting decision. The memory frame keeps its rules in the
page: a visitor's ×, Undo, Return or «Undo pass» changes that copy, and every
later read answers it. The example rules are new texts written for strangers
from rules agents of each kind really carry; `copy.test.ts` holds them to the
product's length limits.

Where these frames depart from a real install, on purpose:

- The tick panel's release, auto-rotation and Turbo sections are not answered,
  so they do not draw: the panel stays short enough for the frame, and Turbo
  is not shipped yet.
- On a phone the product opens an account's limit chart as a sheet from the
  accounts screen. The demo does not drive it, so the `history` tab hides at
  phone widths and a phone frame showing it falls back to `spend`.

## Decisions where the brief was open

- **Frames, not captures.** The product in an iframe keeps its own layout,
  styles and language, and it is clickable; the page scales a frame only when
  the column is narrower than the width the product needs.
- **The hero is a film, the rest is the product.** The approved round-3
  page puts a voiced film with chapters in the hero. The frames below keep
  the clickable product.
- **On a phone** every frame runs the product's phone interface at 390 px.
  The install section leads with sending the page to a computer (the share
  sheet, or a copied link), since Delegatus runs there; the prompt is the
  second choice.
- **One message, one row.** The composer keeps its own copy of a sent message
  until the transcript moves 2 s past the delivery, so the demo dates the
  request at the exact moment of the send and the answer at least 2.5 s
  later. Each frame keeps its session and local stores in memory
  (`demo/frameSession.ts`), so nothing one frame sent, opened, docked or
  folded reaches another frame or the next visit. The 2.5 s
  timestamp offset is a delivery-order constraint, independent of playback
  speed; the first response starts after 650 ms.
- **Panels fill the frame.** A pipeline's stages and a conversation opened
  full take the whole frame, and the accounts panel takes the board's place
  beside the rail, so nothing half-covered shows at their edges.
- **A frame is also a still picture.** Transcripts fade in at their top edge,
  so a pane scrolled to its tail never starts on half a line; a conversation
  opened full wears the plain reader border instead of the builder's amber
  ring; and a docked accounts list drops the popover's height cap.
- **A lived-in board.** harbor-api carries a week of work (three cards in
  Inbox, five in Assigned, two in Blocked, four in Done), so no frame is
  mostly empty canvas.
- **Activity** is the product's Overview: the cards someone is working on
  right now, across every project.
- **Telegram** has no drawn cards: the product has no Telegram surface to show
  with invented data, so it stays one line of copy.
- **Fonts** still load from Google Fonts, as in A: the publication gate
  refuses committed binaries.
- **Size.** The live frames' bundle is about 4.3 MB minified; it loads when
  the first frame below the hero comes near, so the first screen no longer
  fetches it.
- **Answers and freshness.** Six questions the misreadings raise sit before
  the footer, closed. The footer's version line reads npm's release times and
  adds how long ago the latest release came out and how many came out in the
  last 30 days, with the changelog beside it. The star count left the header.

- **Full screen.** Each frame has a control at the top-right corner of its
  window: in the tab bar of the run, learned rules and limits frames, above
  the corner of the others, so the product's own header controls stay clear.
  A frame with a tab bar goes full screen as a whole window with its tabs, the
  others with a 52 px strip that holds the way out. The frame
  then runs at the real size of its area, unscaled, so the product's own
  layout applies. Full screen never changes an iframe's `src`. The demo's own
  synthetic Esc (it closes panels between views) does not leave the overlay;
  only a visitor's Esc does.

## Performance and scroll regression

Build first, then run the existing capture driver with Chrome's 4× CPU
throttle at 1440×900 and 390×844. Each run uses one browser and one page at a
time. Keep Chrome traces, JSON measurements and screenshots outside Git:

```sh
flock /var/tmp/llv-heavy-gate.lock bun landing/site/build.ts
LANDING_RENDER_DIR="$HOME/Pictures/delegatus-review/landing-perf" \
  flock /var/tmp/llv-heavy-gate.lock bun landing/site/capture.ts --perf=after
```

`--perf=before` records the same cases without enforcing the corrected scroll
behavior. Set `LANDING_URL=https://delegatus.org/` to measure the published
site. No capture command deploys the site. `--only=en-1440` or `--only=en-390`
limits the run to one viewport. `--load-only` repeats just the cold-load case;
`LANDING_DIST_DIR` selects a separately built baseline with the same driver.
`--early-tab-only` holds the frames' script until a tab is selected, then
verifies that selection survives startup.
Run the full scenario to exercise startup again after tabs and
language switches have populated browser history and storage. The full run
also checks early Search in both languages, rapid tab choices after each
language switch, and empty search responses: a missing result must offer a
retry without acknowledging readiness, and retry must recover three results
in the same iframe. Acknowledgements are checked against the rendered DOM.
`--search-failure-only` isolates the empty-response and retry check.

To check phone swipes, run `CHROME_BIN=/usr/bin/google-chrome-stable bun landing/site/capture.ts --check-swipe=after` after building. It drives touch gestures at DPR 3 at 390×844 and 375×667 in both languages: a vertical swipe in each direction and a diagonal one over the hero's film, the install prompt, the conversation composer, each demo frame and plain text. It sets up no nested scroll area, so a frame that takes any of the gesture shows. The page must move within 4 px of what it moves over plain text, in the same direction, with no backwards step in a per-frame `scrollY` trace, and no scroll area inside a frame may change its position. It also checks who may touch a frame: `pointer-events` is `none` on every frame at both phone sizes, in a phone turned sideways, and on the touch tablet's handset; `auto` at 1440×900 and in a 600 px mouse window, and on every tablet frame but the handset. A tap on the landing tab under each frame still switches its screen, and the run frame takes touch in full screen only. The check writes `swipe-after.json` to `LANDING_RENDER_DIR`. Use `--check-swipe=before` to record an unchanged or published baseline without asserting it.

The driver records load, tabs and repeated
EN/UK switches after visiting the lower sections. Chrome traces record script
evaluation, layout, paint and long tasks; JSON records click-to-state and
click-to-visible-content times separately. Timings include automation sampling
and vary with host load; compare runs on the same machine and throttle.

The first scripted reply waits 650 ms. Later steps retain 5.2/5.2/4.6 seconds
for reading the reports, with a visible playback progress line. Selecting a
step interrupts playback immediately. Transcript changes stream to the Viewer
as soon as the demo changes its world. Tabs keep that Viewer running, and
view readiness follows the actual controls and rendering instead of fixed
500/900 ms waits. Focus in a demo frame uses `preventScroll`, so opening a
conversation or search after translation cannot move the outer landing.

Phone navigation waits for its destination to render before the next queued
view opens. Project navigation uses the Viewer's own navigation command,
which clears pending conversation intent; an initial conversation can no
longer finish opening over a later Search selection. Readiness timeouts show
a localized retry control. Reloaded frames also wait for acknowledgement;
elapsed time alone never marks a frame ready.
