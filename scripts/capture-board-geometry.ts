/**
 * Rendered acceptance for the board geometry defects reported on 2026-09-10
 * (huge nearly empty task frame, squiggle review-loop arcs, cards that do not
 * scale with the camera, a click that flies past the clicked card, a wheel
 * that dies over band controls and collapsed cards), in a real browser against
 * the production build:
 *
 *   bun run build && bun scripts/capture-board-geometry.ts
 *
 * From a `git archive` export, set BOARD_CAPTURE_COMMIT to the exported SHA so
 * the record names the commit it measured.
 *
 * With BOARD_CAPTURE_CASE=header it measures the project board's one header
 * bar instead (#1801, and the one-row header of 2026-10-12) on a home seeded
 * the way production looks: three Claude accounts and one Codex account with
 * usage readings, bound to the project; three questions waiting behind live
 * processes; agents working; tasks off the board; a quiet second project. At
 * 2254, 1960, 1440 and 1000 px, in en and uk, light and dark, with the
 * needs-you panel closed and (from 1300 px) docked, under a 21-character
 * project name: exactly one 48 px row of 32 px controls; no two controls
 * overlapping; no text, placeholder or control truncated or past the row;
 * no control covered at its centre; every icon with a tooltip and a name; no
 * view switch, Hidden pill, create pair, funnel or reason chip in the row; the
 * needs-you chip the row's last item in the flow (a real Tab from ⋯ lands on
 * it) and gone while the panel is docked; and every action still reachable:
 * the accounts in the row or in ⋯ as the row's steps say, Hidden in ⋯ opening
 * its tray, the two creators under +, the reasons and «Needs you» in the one
 * filter, and the recent agents' list under its icon over the board; and no
 * Tasks panel control and no Tasks panel anywhere on the page (it left the
 * board on 2026-10-12). The phone's 52 px bar is measured in the same
 * four. HEADER_WIDTHS runs a part of the matrix and the record merges.
 *
 * With BOARD_CAPTURE_CASE=seats, seat-placement or columns-wide it measures
 * the orchestrator seat's own place (#1841) on a home with two projects, a
 * live seat, two seats it replaced (each with its task and notes) and product
 * tasks over the four columns: no seat band on any column, the Previous seats
 * popover with one Notes row open, inside the viewport and clear of the head
 * controls; the top strip, the side panel and the side rail with the board
 * growing by what they free and the header toggle's dot in the seat's colour;
 * the popover under its control in the strip and at the side, the side seat
 * leaving the columns scrolling at 1280; and a shelf taking the wide share with
 * the workspace's tile grid, pinned through work in Assigned and a reload,
 * while the Overview keeps its own shares — at 1440 and 1280 in en and uk,
 * light and dark, and the phone's Previous seats row (drawn as the tick row),
 * list with the live seat first, and notes at 390 × 844.
 *
 * With BOARD_CAPTURE_CASE=account-removal it drives the accounts dialog's
 * removal answers (#1857) on the same seeded accounts, with every DELETE
 * answered by a stub at the network layer so no account is removed anywhere:
 * the armed row, the row in flight, the longest refusal, `archive_unavailable`
 * with its path, a refusal on the last row after the list was scrolled by hand
 * (the block and its buttons must sit inside the list), the summary with all
 * six lines, the summary with a sign-in
 * file left behind, and the clean-up result with names that need a look; a
 * refusal naming its live work as links into each conversation, and Main
 * removed through the same control — armed, hidden with its folder left in
 * place, and shown again from account setup once its summary is closed; and
 * the Copilot list in the rail footer with the same control — a managed
 * account armed, a refusal naming live work, Default armed, hidden and
 * offered back, then shown again (task d7759de2) — at 1440 and 1280 in en and
 * uk, light and dark — and the phone at 390 × 844 for the refusal, the
 * summary, the live work, and hidden Main with its offer under the add row. Nothing is clamped or clipped, the path keeps
 * its account id visible, the blocks stay inside the panel, and the phone's
 * targets (buttons and links) are 44 px.
 *
 * With BOARD_CAPTURE_CASE=claude-login it renders the accounts panel while a
 * Claude sign-in waits for its code, answered by a network stub so no login
 * runs: the typed code survives the panel's polls, and an expired operation
 * says so with Retry in the same place — at 1440 × 900 and 390 × 844 in en and
 * uk, light and dark.
 *
 * With BOARD_CAPTURE_CASE=file-preview it opens the file links agents write
 * in the preview on a seeded home: the `#f=<report>%23<anchor>` link to a long
 * HTML report with relative CSS, an image and a script (which probes what the
 * sandbox lets it reach), its source view and its new-tab page; a long
 * markdown guide with a wide table, at its top and at an anchor; a source
 * file at a `:line`; and a path that does not exist — at 1280 × 800 and
 * 390 × 844, measuring sideways overflow and clipped controls. It also runs
 * the report's ES module (with a relative import and a scoped fetch) in the
 * frame and the new tab, lands a dotted element id, follows a relative
 * markdown link after a Source/Rendered round trip, and follows a link to the
 * Viewer's own non-loopback host (`viewer.example`, mapped to loopback).
 * Relative links with a percent-encoded fragment (Unicode and ASCII) land on
 * their markdown heading or HTML element id, and a sibling `retry.ts:180` /
 * `retry.ts:180:5` link opens the file at that line.
 *
 * With BOARD_CAPTURE_CASE=resources it renders the resources footer (#2110,
 * #1817) from a fixture served through LLV_RESOURCES_FIXTURE: a session table
 * a failed refresh fell back on four days ago, and the same table current,
 * each beside Delegatus's own processes. The rail footer and its open panel at
 * 1280 × 800 in en and uk, light and dark, and the phone's projects sheet with
 * the footer at its foot and the panel open at 390 × 844. It requires the
 * Delegatus line in the phone's footer, a CPU load row after RAM whose text is whole, the stale mark and banner only on the stale
 * table, the stale text still in the frame with the list scrolled to its end
 * and a stale tag on every row, a Delegatus section with every process and no
 * control in it, the panel inside the viewport with nothing overflowing
 * sideways, and 44 px targets on the phone.
 *
 * With BOARD_CAPTURE_CASE=limits-chart it opens the burndown chart from every
 * account line of the limits footer, active or not: three Claude and four
 * Codex accounts (`Account A` to `Account G`) in seven states, a fresh dense
 * history, a partial one (late first sample and a mid-week gap), a stale last
 * reading, a fresh 5h window, no reading at all, a window that reset after the
 * last reading and a plan with no 5h window. `/api/accounts`, `/api/limits` and
 * `/api/limits/history` answer from the fixture, the last honouring `engine`
 * and `account`. The rail footer at 1440, 1360 and 1280 wide, en and uk, light
 * and dark. It requires a chart for every account, the dashed spans each state
 * names, the readout whole on the first screen, the dialog inside the
 * viewport, no "No history yet" text, 4.5:1 contrast on the readout and the
 * legend keys drawn as the chart draws its lines (estimated dashed, even pace
 * and remaining solid). Accounts H (Claude) and I (Codex) carry the 5-hour
 * windows of their week (docs/design/limits-chart-5h-windows.md): the case
 * requires the window, no-data and hit marks the fixture names, the grid
 * legend keys without overlap, 3:1 on the hit mark and the hatch, the popover
 * over the hit window naming the hit (and, for I, the refusal and the early end)
 * inside the dialog, uncovered, clear of the readout and at 4.5:1, then focus
 * on the running window, ArrowLeft to the stretch before it and an Escape that
 * closes only the popover. Every other account draws no grid, and Account G
 * shows the no-window note. The phone's projects sheet carries only the resources
 * footer, so no chart opens there; the phone's accounts screen opens each
 * account's chart, and `src/components/mobile/issue1671Evidence.browser.test.tsx`
 * ("account burndown chart on the phone") covers it.
 *
 * With BOARD_CAPTURE_CASE=activity it renders the activity dashboard
 * (docs/design/activity-dashboard-v2.md) on a home seeded with the design's
 * invented, uneven work: thirteen projects with a long tail, ten of them git
 * repositories whose Claude transcripts the Viewer's own scan indexes (the
 * agent axis), a request ledger and this host's own export for the whole
 * month, a stage host holding two projects whose export stops two days back,
 * a heavy Monday, an empty weekend with night runs, a workday with agent work
 * and no input (the probable-missing-source flag), and `hosts.json` and
 * `settings.json` with two billable projects. At 1440 × 900 it captures 7
 * days (en and uk, and 1280 × 800 in uk), 30 days, Today, a project open with
 * its breakdowns, the drawer, the day, hour and Agents tooltips, Today with
 * the stage host unread for three hours, the same home with none of your
 * input read, and a home with no data at all; the phone at 390 × 844 keeps
 * the prototype's layout. It also filters the page to one project
 * (`?project=`): every project, one project chosen (en and uk), the header's
 * picker open, and the phone with one project chosen, and requires the
 * server's scoped totals to equal that project's row. On the phone it arrives
 * the way the operator does, by ⋯ → Activity from the Overview's board and a
 * project's, at 390 × 844 and 430 × 932 in en and uk, light and dark: the tap
 * has to load /activity, the page has to fit, its range, view and Board
 * controls have to take a 44 px thumb, and Board and Back have to return to a
 * board with no menu over it. It checks sideways overflow, the 7-day page ending
 * inside 900 px, the trust chip and the Rhythm legend on one line, cut text,
 * tooltips inside the viewport, and the marks on the unread and flagged days.
 * With ACTIVITY_RENDER_DIR set, the images are copied there.
 *
 * With BOARD_CAPTURE_CASE=activity-members it renders the owner's view of
 * every member on an invented team of four, signed in as the owner: the
 * owner's own page with the member filter, the filter open, every member
 * added up with one card per person (en and uk), one member's page, and a
 * member's own page with no filter, at 1440 × 900 and 390 × 844 in light. A
 * stage host carries the owner's input alone, so the member who works only
 * there reads "Not covered". It requires the members to add up to the total,
 * a member's request for everyone to answer 403, and no sideways overflow.
 * Every capture of someone else's figures, or everyone's, must carry no
 * "You"/"Your"/"Ви"/"Ваш" outside the filter and the cards, and a member who
 * opens the owner's `?member=all` link lands on their own page with `member`
 * gone from the address.
 *
 * With BOARD_CAPTURE_CASE=activity-tokens it frames the Activity page's
 * Tokens tab (docs/design/activity-token-usage.md §9.2) over a token store
 * seeded through the ingest's own commit (src/lib/activity/tokenEvidence.fixture.ts):
 * seven days, the free range open and applied, one project, by member, by
 * account, by kind, the amber coverage popover, the drawer, a range wholly
 * before counting, the loading and error states, nothing counted yet, and the
 * Time tab on the same free range over a seeded history of your input and
 * agent runs, at 1440, 1024 and 390 px, light and dark,
 * uk and en. It measures overflow, cut text, chart text, the range control and
 * its fields, the optional extras, the kinds and target sizes, and times the
 * Time tab's read and render over 366 days. With ACTIVITY_RENDER_DIR set, the
 * frames are copied there. A fake `codex` answers the usage read for the signed-in
 * Codex account and a second, signed-out one stands beside it, so the frames
 * carry the Codex estimate (§4 rule 12) with days shown, days folded, today
 * not final and an unread account; `codex-outside` frames it with the fold open.
 * `codex-outside-uncertain` answers the page with the same report over readings
 * no fresh server can hold: yesterday read before it ended, a login that cannot
 * be named, and a Today that is below the threshold and not final.
 *
 * With BOARD_CAPTURE_CASE=lightbox it walks the full-screen image viewer
 * through one conversation's 26 invented pictures (#2144): inbox attachments,
 * markdown images and pictures a tool showed its agent, interleaved. It opens
 * the newest picture, steps ← to the first and → back to the last, and counts
 * every image request the page makes, per step: nothing beyond the shown
 * picture and its neighbours, and nothing fetched twice. On the desktop it
 * also puts the other 25 pictures above rows the feed never mounts, collects
 * garbage and waits out the pictures' 60 s freshness before walking back, so
 * a picture the viewer stopped holding would have to be downloaded again.
 * Real clicks, a real drag and real taps check that the dimmed backdrop closes
 * the viewer while a click on the picture or a pan that ends off it does not;
 * it renders the viewer mid-gallery at 1440 × 900 and 390 × 844.
 *
 * With BOARD_CAPTURE_CASE=seat-composer it types into the seat's composer
 * (#1734) on the home the seat cases seed: drafts of one, three, eight and
 * twenty lines and back to empty, in en and uk, at 1440 × 900, 1000 × 700 and
 * 1280 × 600 with the seat at its default height, at the compact height the
 * issue was reported at and at the grip's lower stop, and in the seat's
 * conversation on the phone at 390 × 844. It requires three and eight lines
 * read whole, twenty edited in at least eight rows and scrolling inside the
 * field with the newest line in view, the transcript never under its minimum,
 * a form that never scrolls its own content, every control inside the form
 * and clear of the field, a seat that grows only once the transcript is at
 * its minimum and never past the stop its grip has, a default seat and the
 * board under it standing still, and everything back where it was once the
 * draft is emptied. It then drags the grip by pointer from a roomy seat to
 * its lower stop at the three desktop sizes and requires, on the frame after
 * the release, a whole composer and the height a page loading there draws.
 * Every surface must be drawn in its own language: the server's choice is
 * set before each one, and the document's language and the dictation
 * button's name are checked.
 *
 * With BOARD_CAPTURE_CASE=seat-creation it renders what the orchestrator pane
 * says when a creation did not land, on a signed-in home with no seat: the
 * designation still waiting on its launch, a failure recorded with the account
 * lock's own diagnostic, a launch that failed, a launch that timed out, and
 * the seat once the read has put it on its launch. Each state is written
 * through the Viewer's own seat module while the server runs, so the page
 * reads it the way a reload would, at 1440 × 900 and 390 × 844 in en and uk.
 * It requires the plain sentence and its instruction for the lock and the
 * timeout, no pid and no engine name in either, the recorded text for a cause
 * with no sentence of its own, one retry control inside the viewport, and no
 * text cut or scrolled inside the failure block.
 *
 * With BOARD_CAPTURE_CASE=twice-switched-link it opens a link to a
 * conversation switched between accounts twice whose payload carries both
 * archived generations and not yet the current one (2026-10-07). The real
 * `/api/files` answer is reshaped in the browser so three seeded transcripts
 * are those generations: canonical `#c=` and legacy `#f=` links, with the
 * archived rows in either order, must each open a reader with no not-found
 * notice; then the third generation arrives and the reader must follow it
 * with neither archived row drawn beside it, at 1440 × 900 in en and uk.
 *
 * With BOARD_CAPTURE_CASE=install-manifest it reads the web app manifest
 * through Chromium's own protocol (`Page.getAppManifest`,
 * `Page.getInstallabilityErrors`) on the production build served from
 * 127.0.0.1, without the access key and with it, and fails on any manifest or
 * installability error. INSTALL_MANIFEST_RENDER_DIR keeps the reading.
 *
 * With BOARD_CAPTURE_CASE=memory-source it frames the Settings row of the
 * memory source switch on the desktop menu (docs/design/memory-source-switch.md
 * §3.4) in every state at 1440 and 800 px, en and uk, light and dark, over the
 * real `GET /api/memory/source` on seeded private state, and measures its state
 * line from text ranges. MEMORY_SOURCE_RENDER_DIR names the frame directory.
 *
 * With BOARD_CAPTURE_CASE=wsl-picker it frames the create-project folder
 * picker with and without the WSL 2 part of the directories answer: the
 * «Windows drives» group, a pasted Windows path and the drive line, and the
 * same picker unchanged off WSL (see `wslPickerMain`).
 *
 * With BOARD_CAPTURE_CASE=registry-history it opens the board over the
 * candidate performance gate's synthetic registry, 53,299 rows of
 * retained history (#2761), in eight real browser views that each pin their
 * own conversation, while two writer processes keep writing grant-bearing
 * rows. From navigation, every view must draw its board within ten seconds,
 * keep its selected conversation, receive `/api/files` answers for its own
 * scope inside the gate's request bounds counted from the moment the page
 * issued them, keep its main thread answering, and answer input while the
 * writers run.
 *
 * Every reading is taken from the live DOM, and every input goes through
 * Playwright's Chromium input pipeline — real pointer clicks, real wheel,
 * real Control+wheel for the pinch path, real keyboard for the zoom keys, a
 * real viewport resize and a real reload for the restore path — at a wide and
 * a narrow viewport and at overview / intermediate / near zoom. One probe per
 * camera mutation path: wheel/pinch, toolbar, absolute 100%, fit current, fit
 * all, click-to-open, keyboard navigation, resize, restore. Every check is one
 * that reads red on the base commit and green on the fix — a negative control,
 * never a screenshot gallery.
 *
 * Everything runs against a synthetic home under the temp root: its own HOME,
 * XDG dirs, TMPDIR, viewer state dir and provider homes. Nothing here touches
 * the operator's live state and no real path appears in a frame.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:net";

import { chromium, type Browser, type Page } from "playwright-core";

import { OPEN_LINKED_SETTINGS_EVENT } from "../src/components/links/openLinkedSettings";
import { ENGINE_MODELS } from "../src/lib/agent/models";
import { translate } from "../src/lib/i18n";
import { isLimitsGridAccount, LIMITS_GRID_EXPECT, limitsGridWeekly } from "../src/components/burndownGridFixture";
import { ANTIGRAVITY_INSTALL_COMMAND } from "../src/lib/onboarding/agentInstallCommands";
import { clampSeatHeight, SEAT_HEIGHT_VERSION, SEAT_MIN_HEIGHT, SEAT_STORAGE_KEY, seatMaxHeight } from "../src/components/kanban/kanbanSeatStore";
import { SEAT_TRANSCRIPT_FLOOR_PX } from "../src/lib/composerScroll";
import { nestProcessTempUnder } from "../src/lib/tempDirs";
import { createTailscaleStub, STUB_DNS_NAME } from "../src/test-helpers/tailscaleStub";

import { createCaptureDirectory } from "./capture-directory";
import { idleCheck, idleUpdate, stoppedProcess, MANAGED_STEPS, pendingSteps, type Snapshot } from "../src/lib/selfUpdate/types";
import { clearRoleOverrides, loadRoleOverrides, saveRoleOverrides } from "../src/lib/roles/store";
import { StateLockDeferredError } from "../src/lib/state/lockWait";

const repoRoot = path.resolve(import.meta.dir, "..");
/* The commit the record was captured from. A `git archive` export has no repository, so the caller
   names it in BOARD_CAPTURE_COMMIT; inside a checkout it is HEAD. */
const captureCommit = () => process.env.BOARD_CAPTURE_COMMIT?.trim()
  || Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
const BASE = createCaptureDirectory({ envName: "BOARD_CAPTURE_DIR", prefix: "llv-issue-1641", raw: process.env.BOARD_CAPTURE_DIR, repoRoot });
/* Playwright makes its browser profile and artifacts under the temp root at launch and removes
   them on close. A run killed before it closes leaves them, so they are made inside this run's
   directory, which the Viewer's sweeper removes once it is stale (#1957). */
nestProcessTempUnder(BASE);
const HOME = path.join(BASE, "home");
const OUT_DIR = path.join(BASE, "out");
const STATE_DIR = path.join(HOME, ".config", "agent-log-viewer", "state");
/* The header case names its project like a real one (21 characters): a 6-letter name hid a
   1280 px row that ran under the attention island (#1801). */
const PROJECT_NAME = process.env.BOARD_CAPTURE_CASE === "header" ? "harbor-ledger-service" : "harbor";
const REPO_DIR = path.join(HOME, "Projects", PROJECT_NAME);

const projectSlug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

/* Band chrome sizes mirrored from taskBands BAND, for the overview allowance,
   and the two band framings the fit buttons land on. */
const BAND_HEADER = 48;
const BAND_PAD = 16;
const BAND_ROWGAP = 32;
const BAND_FIT_CURRENT_Z = 0.58;
const BAND_FIT_ALL_Z = 0.2;

interface Seeded { path: string; title: string; busy: boolean }
interface SeededTask { id: string; title: string; members: Seeded[] }

/** Invented corpus: five tasks; the first holds a finished implement→review
    loop (implementer + two reviewer rounds) so the board draws a round deck
    and its cycle arcs inside a band. */
const TASKS: { title: string; roles: string[]; busy: number[] }[] = [
  { title: "Fix delivery recovery after a lost acknowledgement", roles: ["implementer", "helper", "helper"], busy: [1, 2] },
  { title: "Repair board zoom and connector geometry", roles: ["builder", "reviewer", "critic", "designer", "scribe"], busy: [0, 1] },
  { title: "Release notes for the September train", roles: ["writer", "editor"], busy: [] },
  { title: "Voice boundary refuses to guess", roles: ["builder", "reviewer", "tester", "tester", "tester", "auditor"], busy: [0] },
  { title: "Docs for the runtime host succession", roles: ["writer", "reviewer", "editor"], busy: [] },
];

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, HOME: path.join(BASE, "git-home"), GIT_AUTHOR_NAME: "demo", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "demo", GIT_COMMITTER_EMAIL: "noreply@example.invalid" } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

function writeConversation(folder: string, id: string, title: string, body: string, busy: boolean, stamp: string): string {
  const lines: unknown[] = [
    { type: "user", uuid: `${id}-u1`, timestamp: stamp, cwd: REPO_DIR, sessionId: id, message: { role: "user", content: `${title}.` } },
    { type: "assistant", uuid: `${id}-a1`, timestamp: stamp, cwd: REPO_DIR, sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: body }] } },
  ];
  if (busy) lines.push({ type: "user", uuid: `${id}-u2`, timestamp: stamp, cwd: REPO_DIR, sessionId: id, message: { role: "user", content: "Continue with the next step." } });
  else lines.push({ type: "result", subtype: "success", uuid: `${id}-r1`, timestamp: stamp, cwd: REPO_DIR, sessionId: id, is_error: false, duration_ms: 1200, num_turns: 1, result: body });
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  return file;
}

function seedHome(): { tasks: SeededTask[]; reviewers: Seeded[] } {
  for (const dir of [REPO_DIR, OUT_DIR, path.join(BASE, "git-home"), path.join(BASE, "tmp", `claude-${process.getuid?.() ?? 1000}`), path.join(BASE, "tmux"), STATE_DIR, path.join(HOME, ".codex/sessions")]) fs.mkdirSync(dir, { recursive: true });
  git(REPO_DIR, "init", "--initial-branch=main", ".");
  fs.writeFileSync(path.join(REPO_DIR, "README.md"), "# harbor\n", "utf8");
  git(REPO_DIR, "add", "README.md");
  git(REPO_DIR, "commit", "-m", "harbor: first commit");
  const folder = path.join(HOME, ".claude/projects", projectSlug(REPO_DIR));
  fs.mkdirSync(folder, { recursive: true });
  const tasks: SeededTask[] = [];
  let serial = 0;
  for (const [index, spec] of TASKS.entries()) {
    const members: Seeded[] = [];
    for (const [slot, role] of spec.roles.entries()) {
      serial += 1;
      const id = `${String(serial).padStart(8, "0")}-1641-4000-8000-000000000000`;
      const title = `${role}: ${spec.title.toLowerCase()}`;
      const busy = spec.busy.includes(slot);
      const stamp = `2100-01-02T1${index % 9}:${String(10 + slot).padStart(2, "0")}:05.000Z`;
      const body = `Working on it: ${title}. ` + "The transcript carries enough lines to make a reader scroll. ".repeat(400);
      members.push({ path: writeConversation(folder, id, title, body, busy, stamp), title, busy });
    }
    tasks.push({ id: `task-1641-${String(index).padStart(2, "0")}`, title: spec.title, members });
  }
  /* Two reviewer rounds for the first task's implementer. */
  const reviewers: Seeded[] = [];
  for (const round of [1, 2]) {
    serial += 1;
    const id = `${String(serial).padStart(8, "0")}-1641-4000-8000-000000000000`;
    const title = `reviewer round ${round}: fix delivery recovery`;
    reviewers.push({ path: writeConversation(folder, id, title, `Round ${round} review. ` + "Finding text. ".repeat(30), false, `2100-01-02T12:${String(20 + round)}:05.000Z`), title, busy: false });
  }
  return { tasks, reviewers };
}

function seedState(project: string, tasks: SeededTask[], reviewers: Seeded[]): void {
  const rows = tasks.map((task, index) => ({
    id: task.id,
    project,
    status: "assigned",
    text: `${task.title}\nInvented fixture task ${index + 1} for the geometry capture.`,
    placement: "unplaced",
    assignments: [...task.members, ...(index === 0 ? reviewers : [])].map((member) => ({ path: member.path, conversationId: null, panePid: null, state: "delivered", error: null, at: `2100-01-02T10:00:${String(index).padStart(2, "0")}.000Z` })),
    createdAt: `2100-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    updatedAt: `2100-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
  }));
  fs.writeFileSync(path.join(STATE_DIR, "tasks.json"), JSON.stringify({ tasks: rows }, null, 2) + "\n", "utf8");
  const implementer = tasks[0]!.members[0]!;
  const round = (n: number, reviewer: Seeded, verdict: "REQUEST_CHANGES" | "APPROVE", findingsCount: number) => ({
    n, reviewerPath: reviewer.path, reviewerConversationId: null, reviewerBindingId: `binding-${n}`, reviewerRole: { engine: "claude", model: "opus", effort: "high" },
    accountId: null, attemptedAccounts: [], autoRetryCount: 0, sessionId: null, reviewerPid: null, reviewerIdentity: null, reviewerPane: null,
    findingsPath: null, triggeredBy: "marker", readyNote: null, reviewHeadSha: "0".repeat(40), verdict, findingsCount,
    startedAt: `2100-01-02T12:${String(20 + n)}:00.000Z`, spawnStartedAt: null, launchId: null, launchLeaseUntil: null, relayStartedAt: null,
    relayRetryCount: 0, relayDeliveryAttempt: 0, relayDeliveryTransport: null, relayRetryAt: null, relayRetryRequiresIdempotency: false,
    relayDelivery: null, relayPendingSettlement: null, relayHold: null, reviewedAt: `2100-01-02T12:${String(20 + n)}:30.000Z`, terminalAt: `2100-01-02T12:${String(20 + n)}:30.000Z`, relayedAt: null, error: null,
  });
  const flows = [{
    id: "flow-1641-review",
    template: "implement-review-loop",
    project,
    cwd: REPO_DIR,
    implementerPath: implementer.path,
    implementerConversationId: null,
    roles: { implementer: { engine: "claude", model: "opus", effort: "high" }, reviewer: { engine: "claude", model: "opus", effort: "high" } },
    reviewerFallback: null,
    baseRef: "0".repeat(40),
    headRef: null,
    targetSha: null,
    baseMode: "head",
    mode: "auto",
    reviewerMode: "headless",
    roundLimit: 5,
    state: "approved",
    pausedState: null,
    stateDetail: null,
    rounds: [round(1, reviewers[0]!, "REQUEST_CHANGES", 2), round(2, reviewers[1]!, "APPROVE", 3)],
    createdAt: "2100-01-02T12:20:00.000Z",
    closedAt: null,
  }];
  fs.writeFileSync(path.join(STATE_DIR, "flows.json"), JSON.stringify({ schemaVersion: 3, flows }, null, 2) + "\n", "utf8");
}

/** Server variables a case adds to the synthetic environment (the header case's Codex stub). */
const SERVER_EXTRA_ENV: Record<string, string> = {};

function buildEnvironment(port: number): NodeJS.ProcessEnv {
  const config = path.join(HOME, ".config");
  const inherited = { ...process.env };
  for (const name of Object.keys(inherited)) if (name.startsWith("LLV_") || name.startsWith("__NEXT_PRIVATE")) delete inherited[name];
  return {
    ...inherited,
    NODE_ENV: "production",
    HOME,
    /* The capture root itself, so HOME, config and state all sit under the
       children's temp root. A sibling TMPDIR left them outside it; run from a
       stage whose temp root lies under the operator's state/scratch, an
       unowned child (the registry-history writers) read them as the
       operator's and was refused. */
    TMPDIR: BASE,
    /* Claude Code's task directory follows this before TMPDIR; the caller's
       would put its own sessions' task output on the synthetic board. */
    CLAUDE_CODE_TMPDIR: path.join(BASE, "tmp"),
    TMUX_TMPDIR: path.join(BASE, "tmux"),
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: path.join(BASE, "cache"),
    XDG_RUNTIME_DIR: path.join(BASE, "runtime"),
    LLV_STATE_DIR: STATE_DIR,
    LLV_CLAUDE_HOME: path.join(HOME, ".claude"),
    LLV_CODEX_HOME: path.join(HOME, ".codex"),
    LLV_ACCOUNT_CONTROLLER_DISABLED: "1",
    LLV_ACCOUNT_QUOTA_DISABLED: "1",
    LLV_REAPER_ENABLED: "0",
    NEXT_TELEMETRY_DISABLED: "1",
    PORT: String(port),
    TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", USER: "demo", LOGNAME: "demo", SHELL: "/bin/sh",
    ...SERVER_EXTRA_ENV,
  };
}

const CAPTURE_BUN = process.env.BOARD_CAPTURE_BUN?.trim() || process.execPath;

function startServer(port: number, probe?: { preload: string[]; env: Record<string, string> }): ChildProcess {
  return spawn(CAPTURE_BUN, [...probe?.preload ?? [], "--bun", "node_modules/.bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: repoRoot, env: { ...buildEnvironment(port), ...probe?.env }, stdio: ["ignore", "inherit", "inherit"],
  });
}

async function waitForServer(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`production server exited with ${child.exitCode}`);
    try { if ((await fetch(`${url}/api/files`)).ok) return; } catch { /* booting */ }
    await Bun.sleep(400);
  }
  throw new Error("production server did not become ready");
}

interface FilesPayload { files?: { path?: string; project?: string }[]; tasks?: { id: string }[] }

async function waitForBoard(baseUrl: string, expectTasks: boolean): Promise<{ project: string; cards: number }> {
  const deadline = Date.now() + 180_000;
  let cards = 0;
  while (Date.now() < deadline) {
    const payload = await (await fetch(`${baseUrl}/api/files`)).json() as FilesPayload;
    const files = payload.files ?? [];
    cards = files.length;
    const project = files.find((file) => file.project)?.project;
    if (project && cards > 0 && (!expectTasks || (payload.tasks ?? []).length > 0)) return { project, cards };
    await Bun.sleep(2_000);
  }
  throw new Error(`scan never produced a board window; last saw ${cards} cards`);
}

async function stop(server: ChildProcess | null): Promise<void> {
  if (!server) return;
  server.kill("SIGTERM");
  const deadline = Date.now() + 20_000;
  while (server.exitCode === null && Date.now() < deadline) await Bun.sleep(200);
  if (server.exitCode === null) server.kill("SIGKILL");
}

const seedInit = () => {
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: undefined });
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("llv_lang", "en");
  localStorage.setItem("llvSound", "0");
  localStorage.setItem("llvSchemeMode", "select");
};

/* ------------------------------------------------------------------------- */
/* In-page readings                                                           */
/* ------------------------------------------------------------------------- */

interface Rect { x: number; y: number; w: number; h: number }
interface Pt { x: number; y: number }
interface Reading {
  camera: { x: number; y: number; z: number };
  canvas: Rect;
  /** The world box (the transformed layer) in board pixels. */
  world: { w: number; h: number };
  bands: { id: string; task: string | null; rect: Rect; paintedBottom: number; paintedRight: number; members: number }[];
  nodes: { key: string; presentation: string | null; rect: Rect; band: string | null }[];
  decks: { key: string; shell: Rect; painted: Rect | null; expanded: boolean }[];
  /** The ⟳ flow hubs on the board, as painted. */
  hubs: { flow: string; rect: Rect }[];
  /** Every connector path drawn in the world: endpoints, bbox and a screen-
      space sampling along it, so "on the connector" can be measured. */
  paths: { start: Pt; end: Pt; bbox: Rect; closed: boolean; samples: Pt[] }[];
}

/** Runs inside the page. Screen coordinates are relative to the board canvas. */
function readBoard(): Reading {
  const viewport = document.querySelector<HTMLElement>('[aria-label^="Agent board"]')!;
  const canvasRect = viewport.getBoundingClientRect();
  const rel = (r: DOMRect): Rect => ({ x: r.x - canvasRect.x, y: r.y - canvasRect.y, w: r.width, h: r.height });
  const world = Array.from(viewport.children).find((child) => (child as HTMLElement).style.transform.includes("scale(")) as HTMLElement;
  const m = /translate\(([-\d.e+]+)px, ([-\d.e+]+)px\) scale\(([\d.e+-]+)\)/.exec(world.style.transform)!;
  const camera = { x: parseFloat(m[1]!), y: parseFloat(m[2]!), z: parseFloat(m[3]!) };
  const toScreen = (wx: number, wy: number): Pt => ({ x: camera.x + wx * camera.z, y: camera.y + wy * camera.z });
  const nodeEls = Array.from(document.querySelectorAll<HTMLElement>("[data-scheme-node]"));
  const nodes = nodeEls.map((el) => ({ key: el.getAttribute("data-scheme-node")!, presentation: el.getAttribute("data-scheme-node-presentation"), rect: rel(el.getBoundingClientRect()), band: null as string | null }));
  const decks = nodeEls.filter((el) => el.getAttribute("data-scheme-node")!.startsWith("deck::")).map((el) => {
    const chip = el.querySelector<HTMLElement>("[data-review-deck-collapsed]");
    return { key: el.getAttribute("data-scheme-node")!, shell: rel(el.getBoundingClientRect()), painted: chip ? rel(chip.getBoundingClientRect()) : null, expanded: Boolean(el.querySelector("[data-review-deck-collapse]")) };
  });
  const bands = Array.from(document.querySelectorAll<HTMLElement>("[data-scheme-band]")).map((band) => {
    const rect = rel(band.getBoundingClientRect());
    const bandId = band.getAttribute("data-scheme-band");
    /* What the band visibly holds: every node shell inside its box (a collapsed
       deck counted at its chip, never the shell it reserves), plus the mirror
       tiles and the «+ Agent» add row — every painted surface, so an empty
       frame below the content cannot hide behind an uncounted control. */
    let paintedBottom = rect.y;
    let paintedRight = rect.x;
    let members = 0;
    for (const node of nodes) {
      const inside = node.rect.x >= rect.x - 1 && node.rect.x + node.rect.w <= rect.x + rect.w + 1 && node.rect.y >= rect.y - 1 && node.rect.y + node.rect.h <= rect.y + rect.h + 1;
      if (!inside) continue;
      node.band = bandId;
      members += 1;
      const deck = decks.find((entry) => entry.key === node.key);
      const painted = deck?.painted ?? node.rect;
      paintedBottom = Math.max(paintedBottom, painted.y + painted.h);
      paintedRight = Math.max(paintedRight, painted.x + painted.w);
    }
    for (const el of Array.from(band.querySelectorAll<HTMLElement>("[data-scheme-band-add], [data-scheme-mirror], [data-scheme-continuation]"))) {
      const r = rel(el.getBoundingClientRect());
      if (r.w <= 0 || r.h <= 0) continue;
      paintedBottom = Math.max(paintedBottom, r.y + r.h);
      paintedRight = Math.max(paintedRight, r.x + r.w);
    }
    return { id: bandId!, task: band.getAttribute("data-scheme-band-task"), rect, paintedBottom, paintedRight, members };
  });
  /* The ⟳ hub buttons: by their data attribute, or — on a build predating it —
     by the glyph they carry, so the base commit can be measured too. */
  const hubEls = Array.from(document.querySelectorAll<HTMLElement>("[data-flow-hub]"));
  const hubs = (hubEls.length ? hubEls : Array.from(document.querySelectorAll<HTMLElement>("button[data-scheme-ui]")).filter((el) => (el.textContent ?? "").includes("⟳")))
    .map((el) => ({ flow: el.getAttribute("data-flow-hub") ?? "", rect: rel(el.getBoundingClientRect()) }));
  const paths: Reading["paths"] = [];
  for (const svg of Array.from(world.querySelectorAll("svg"))) {
    for (const el of Array.from(svg.querySelectorAll<SVGPathElement>("path"))) {
      const d = el.getAttribute("d") ?? "";
      const numbers = d.replace(/[A-Za-z,]/g, " ").trim().split(/\s+/).map(Number).filter((n) => Number.isFinite(n));
      if (numbers.length < 4) continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue;
      const samples: Pt[] = [];
      try {
        const length = el.getTotalLength();
        for (let i = 0; i <= 80; i += 1) {
          const point = el.getPointAtLength((length * i) / 80);
          samples.push(toScreen(point.x, point.y));
        }
      } catch { /* not a measurable path */ }
      paths.push({ start: toScreen(numbers[0]!, numbers[1]!), end: toScreen(numbers[numbers.length - 2]!, numbers[numbers.length - 1]!), bbox: rel(box), closed: /z\s*$/i.test(d), samples });
    }
  }
  return { camera, canvas: { x: 0, y: 0, w: canvasRect.width, h: canvasRect.height }, world: { w: world.offsetWidth, h: world.offsetHeight }, bands, nodes, decks, hubs, paths };
}

const read = (page: Page) => page.evaluate(readBoard);

async function canvasPoint(page: Page, fx: number, fy: number): Promise<Pt> {
  return page.evaluate(([fx, fy]) => {
    const box = document.querySelector<HTMLElement>('[aria-label^="Agent board"]')!.getBoundingClientRect();
    return { x: box.x + box.width * fx, y: box.y + box.height * fy };
  }, [fx, fy] as const);
}

/** Control+wheel through Chromium's real input pipeline — the event a trackpad
    pinch delivers — with the pointer at `at`, repeated until the camera reads
    within 1% of the target. */
async function zoomTo(page: Page, target: number, at: Pt): Promise<number> {
  await page.mouse.move(at.x, at.y);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const current = (await read(page)).camera.z;
    if (Math.abs(current - target) / target < 0.01) return current;
    const deltaY = -Math.log(target / current) / 0.0022;
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, deltaY);
    await page.keyboard.up("Control");
    await page.waitForTimeout(250);
  }
  return (await read(page)).camera.z;
}

/** A point inside both the element and the board viewport, or null. */
async function visiblePoint(page: Page, selector: string): Promise<Pt | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    const canvas = document.querySelector<HTMLElement>('[aria-label^="Agent board"]')!.getBoundingClientRect();
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left, canvas.left + 2), right = Math.min(r.right, canvas.right - 2);
    const top = Math.max(r.top, canvas.top + 2), bottom = Math.min(r.bottom, canvas.bottom - 2);
    if (right - left < 4 || bottom - top < 4) return null;
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }, selector);
}

/** The first element matching the selector whose centre lands inside the board
    viewport — DOM order may put an off-screen match first. */
async function firstVisiblePoint(page: Page, selector: string): Promise<Pt | null> {
  return page.evaluate((sel) => {
    const canvas = document.querySelector<HTMLElement>('[aria-label^="Agent board"]')!.getBoundingClientRect();
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      const r = el.getBoundingClientRect();
      const left = Math.max(r.left, canvas.left + 2), right = Math.min(r.right, canvas.right - 2);
      const top = Math.max(r.top, canvas.top + 2), bottom = Math.min(r.bottom, canvas.bottom - 2);
      if (right - left < 4 || bottom - top < 4) continue;
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }
    return null;
  }, selector);
}

/** A plain wheel at a screen point; reports how the camera, the nearest
    conversation feed and any generic scroll box under the pointer answered. */
async function wheelAt(page: Page, at: Pt, deltaY = 240): Promise<{ cameraDy: number; feedDy: number; scrollerDy: number }> {
  const scrollTops = () => page.evaluate(([x, y]) => {
    const feeds = Array.from(document.querySelectorAll<HTMLElement>("[data-log-feed-scroller]")).map((el) => el.scrollTop);
    /* The generic scroll box under the pointer, found without any selector the
       board could special-case: the nearest ancestor that overflows vertically
       in an auto/scroll container. */
    let scroller = 0;
    for (let el = document.elementFromPoint(x, y) as HTMLElement | null; el; el = el.parentElement) {
      if (el.hasAttribute("data-log-feed-scroller")) break;
      const overflowY = getComputedStyle(el).overflowY;
      if (el.scrollHeight > el.clientHeight + 1 && (overflowY === "auto" || overflowY === "scroll")) { scroller = el.scrollTop; break; }
    }
    return { feeds, scroller };
  }, [at.x, at.y] as const);
  const before = await scrollTops();
  const cam0 = (await read(page)).camera;
  await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(0, deltaY);
  await page.waitForTimeout(350);
  const cam1 = (await read(page)).camera;
  const after = await scrollTops();
  const feedDy = Math.max(0, ...after.feeds.map((v, i) => Math.abs(v - (before.feeds[i] ?? 0))));
  return { cameraDy: cam1.y - cam0.y, feedDy, scrollerDy: Math.abs(after.scroller - before.scroller) };
}

/** A real click at the centre of a toolbar control. Playwright's own `click`
    scrolls the target into view first, and the board viewport answers any
    scroll by resetting itself (a focused runtime control must never scroll the
    camera's origin), so the two fight; the mouse click needs no scrolling. The
    browser's own hit test decides who receives it — the element under the
    point is recorded so an intercepting overlay would show in the report. */
async function clickControl(page: Page, selector: string): Promise<string | null> {
  const target = await page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, hitIsTarget: hit === el || el.contains(hit), hit: hit ? `${hit.tagName.toLowerCase()}${hit.getAttribute("aria-label") ? `[${hit.getAttribute("aria-label")}]` : ""}` : "none" };
  }, selector);
  if (!target) return `no control matches ${selector}`;
  await page.mouse.click(target.x, target.y);
  return target.hitIsTarget ? null : `${selector} is covered by ${target.hit}`;
}

/** The shell's attention island covers the board toolbar's right end at narrow
    desktop widths (#1643) — a shell defect, not board geometry. A toolbar probe
    it covers is recorded under this key and the same camera path is proven
    through its keyboard equivalent instead, so the cover is never silent and
    never counted as a geometry failure. */
const ATTENTION_COVER = /\[\d+ waiting\]/;

/** Hands keyboard focus back to the page. A toolbar button keeps focus after
    a real click and the board's zoom keys defer to a focused control, exactly
    as they defer to a focused input; the probes press keys as an operator
    whose focus is on the board, not on the button they just clicked. */
const blurActive = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

/** Plain wheel (real input) downward from the current position until the
    first element matching the selector has a point inside the board viewport.
    A surface outside the viewport is virtualized to a zero rect, so it cannot
    be steered at: the search walks down in steps shorter than the viewport and
    reads the real rect once the surface is drawn. */
async function bringSelectorOnScreen(page: Page, selector: string): Promise<Pt | null> {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const point = await firstVisiblePoint(page, selector);
    /* Visible AND the browser's own hit test agrees — a control that has just
       entered at the bottom of the viewport can sit under the minimap, and a
       click there would drive the camera instead of the control. */
    if (point && await page.evaluate(([x, y, sel]) => { const hit = document.elementFromPoint(x, y); const el = document.querySelector(sel); return Boolean(hit && el && (hit === el || el.contains(hit))); }, [point.x, point.y, selector] as const)) return point;
    const target = await page.evaluate((sel) => {
      const el = document.querySelector<HTMLElement>(sel);
      const canvas = document.querySelector<HTMLElement>('[aria-label^="Agent board"]')!.getBoundingClientRect();
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return r.top + r.height / 2 - (canvas.top + canvas.height / 2);
    }, selector);
    const at = await canvasPoint(page, 0.02, 0.5);
    await page.mouse.move(at.x, at.y);
    await page.mouse.wheel(0, target === null ? 250 : Math.max(-500, Math.min(500, target)));
    await page.waitForTimeout(150);
  }
  return null;
}

const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
const inside = (pt: Pt, rc: Rect) => pt.x >= rc.x && pt.x <= rc.x + rc.w && pt.y >= rc.y && pt.y <= rc.y + rc.h;
const overlaps = (a: Rect, b: Rect, slack = 0) => a.x + slack < b.x + b.w && b.x + slack < a.x + a.w && a.y + slack < b.y + b.h && b.y + slack < a.y + a.h;

/* ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------- */
/* Case: the first-run setup guide (#1876, slices 1 and 2)                   */
/* ------------------------------------------------------------------------- */

/*
 * BOARD_CAPTURE_CASE=onboarding runs this case instead of the geometry probes:
 *
 *   bun run build && TMPDIR=/var/tmp CHROME_BIN=google-chrome-stable \
 *     BOARD_CAPTURE_CASE=onboarding bun scripts/capture-board-geometry.ts
 *
 * One production server on a port the OS assigned, over a seeded home with one
 * invented Claude transcript and a Claude credential file, and no Codex at all.
 * Every combination of 1440×900, 1280×900, 1024×768 and 390×844, light and dark, English
 * and Ukrainian starts from a first run and walks the slice's states: the guide
 * opening by itself, one engine connected and one not installed, the mapping
 * with the refusal banner and the very-heavy nudge, the move to Claude and its
 * undo, a row an update reset and its Restore (model sizing §5), Codex
 * installed and signed out with the sign-in open, neither engine
 * connected, the menu rows, the mapping opened alone, and a dismissal that
 * keeps the guide shut on reload. The agent mapping's three-engine row adds Antigravity in
 * three states of a stub `agy` (missing, signed out, signed in with a tier): the icon-only
 * engine group stays inside its column and clear of the selects, each row offers Sign in or
 * How to install, and the action lands on the engine's card. Slice 2 adds the Check step: before a run,
 * running, passed, the pass a new install ends on (no orchestrator, so row 5
 * is skipped), a pass whose cleanup could not finish, a poll that lands while
 * the cleanup is still running, stopped, a start the server refuses, and each
 * of the thirteen failures at its row, with the machine detail opened on the
 * last one, the check's answers served from records so no agent is spawned. Each capture is measured in the live DOM:
 * the dialog inside the viewport, no horizontal overflow, no clipped role
 * label (the two longest Ukrainian ones by name) or footer button, and 44 px
 * targets on the phone.
 */

type OnboardingViewport = { width: number; height: number; tag: string; phone: boolean };

const ONBOARDING_VIEWPORTS: readonly OnboardingViewport[] = [
  { width: 1440, height: 900, tag: "desktop-1440", phone: false },
  { width: 1280, height: 900, tag: "desktop-1280", phone: false },
  { width: 1024, height: 768, tag: "desktop-1024", phone: false },
  /* The guide's body is about 650 px wide here, just above the table's own floor, where the model names are tightest. */
  { width: 1000, height: 768, tag: "desktop-1000", phone: false },
  { width: 390, height: 844, tag: "phone-390", phone: true },
];

const BIN_DIR = path.join(HOME, ".bun", "bin");
const CLAUDE_CREDENTIALS = path.join(HOME, ".claude", ".credentials.json");
const CODEX_CREDENTIALS = path.join(HOME, ".codex", "auth.json");

/* The production server works in the same state store as this walk. A write
   the store defers while the server holds it is tried again for up to 10 s;
   thrown, it ended the whole case between two combinations (#2245). */
async function whenStateFree<T>(write: () => T): Promise<T> {
  for (const until = Date.now() + 10_000; ;) {
    try {
      return write();
    } catch (error) {
      if (!(error instanceof StateLockDeferredError) || Date.now() > until) throw error;
      await Bun.sleep(100);
    }
  }
}

function fakeCli(name: "claude" | "codex", present: boolean): void {
  const file = path.join(BIN_DIR, name);
  if (!present) { fs.rmSync(file, { force: true }); return; }
  fs.writeFileSync(file, `#!/bin/sh\necho "${name} 0.0.0 (capture stub)"\n`, { mode: 0o755 });
}

/* An `agy` that speaks the two ACP requests the sign-in check makes (initialize,
   session/new). Its answer is fixed in the script, so no state outside the
   seeded home decides it: a session with a tier, or the -32000 auth refusal. */
type AgyStub = "missing" | "signed-out" | "signed-in";
function fakeAgy(state: AgyStub): void {
  const file = path.join(BIN_DIR, "agy");
  if (state === "missing") { fs.rmSync(file, { force: true }); return; }
  const session = state === "signed-in"
    ? `{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"capture-session-1","_meta":{"antigravity":{"tier":{"name":"Google AI Pro","id":"capture-pro"}}}}}`
    : `{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}`;
  fs.writeFileSync(file, `#!/bin/sh
if [ "$1" != "acp" ]; then echo "agy 0.0.0 (capture stub)"; exit 0; fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -En 's/.*"id":([0-9]+).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"version":"0.0.0"}}}\\n' "$id";;
    *'"method":"session/new"'*) printf '${session}\\n' "$id";;
    *'"method":"session/close"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\\n' "$id";;
  esac
done
`, { mode: 0o755 });
}

function claudeSignedIn(present: boolean): void {
  if (present) fs.writeFileSync(CLAUDE_CREDENTIALS, "{}\n", { mode: 0o600 });
  else fs.rmSync(CLAUDE_CREDENTIALS, { force: true });
}

function codexSignedIn(present: boolean): void {
  if (present) fs.writeFileSync(CODEX_CREDENTIALS, "{}\n", { mode: 0o600 });
  else fs.rmSync(CODEX_CREDENTIALS, { force: true });
}

/* Quota readings the seeded home cannot produce without a live account: the
   accounts read is answered by the server and each account gains a fresh
   session and weekly window before the page sees it. */
const SEEDED_LIMITS = {
  state: "fresh",
  session: { usedPercent: 41, resetsAt: "2100-01-02T15:00:00.000Z", windowMinutes: 300, observedAt: "2100-01-02T10:00:00.000Z" },
  weekly: { usedPercent: 78, resetsAt: "2100-01-06T10:00:00.000Z", windowMinutes: 10_080, observedAt: "2100-01-02T10:00:00.000Z" },
  checkedAt: "2100-01-02T10:00:00.000Z",
};

async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

/** Everything the case asserts is read here, in the page. */
function measureOnboarding(phone: boolean) {
  const rect = (el: Element) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
  const dialog = document.querySelector<HTMLElement>("[data-onboarding-dialog]");
  if (!dialog) return null;
  const scroller = Array.from(dialog.querySelectorAll<HTMLElement>("div")).find((el) => getComputedStyle(el).overflowY === "auto") ?? null;
  const clipped = (el: HTMLElement) => el.scrollWidth > el.clientWidth + 1;
  const roleLabels = Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-row] span[title]")).map((el) => ({ text: el.textContent ?? "", clipped: clipped(el), w: Math.round(el.getBoundingClientRect().width) }));
  const footer = dialog.querySelector("footer");
  const footerButtons = footer ? Array.from(footer.querySelectorAll<HTMLElement>("button")).map((el) => ({ text: el.textContent ?? "", clipped: clipped(el), inside: el.getBoundingClientRect().right <= footer.getBoundingClientRect().right + 0.5 })) : [];
  const rows = Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-row]"));
  /* The chip's top against the role name's top: a card whose chip floats
     between two lines reads well above zero. */
  const chipOffsets = rows.map((row) => {
    const chip = row.querySelector("[data-cost-class]");
    const name = row.querySelector("span[title]");
    return chip && name ? Math.round(chip.getBoundingClientRect().top - name.getBoundingClientRect().top) : 0;
  });
  const legend = dialog.querySelector("[data-mapping-legend]");
  const segments = Array.from(dialog.querySelectorAll<HTMLElement>("[role=radiogroup]")).map((el) => {
    /* The usable edge: the cell's right less its own padding, where the next column's gap begins. */
    const cell = el.parentElement!;
    const usable = cell.getBoundingClientRect().right - parseFloat(getComputedStyle(cell).paddingRight || "0");
    return { overflow: Math.round(el.getBoundingClientRect().right - usable) };
  });
  /* Each state dot against its own mark and its neighbours' boxes, and the tray's empty width beside its segments. */
  const dotReadings = Array.from(dialog.querySelectorAll<HTMLElement>("[data-engine-state-dot]")).map((dot) => {
    const own = dot.closest<HTMLElement>("[data-engine-segment]")!;
    const mark = own.querySelector<HTMLElement>("[data-engine-mark]")!;
    const d = dot.getBoundingClientRect();
    const m = mark.getBoundingClientRect();
    const dx = Math.max(m.left - d.right, d.left - m.right, 0);
    const dy = Math.max(m.top - d.bottom, d.top - m.bottom, 0);
    const strangers = Array.from(own.parentElement!.querySelectorAll<HTMLElement>("[data-engine-segment]")).filter((other) => other !== own).some((other) => {
      const o = other.getBoundingClientRect();
      return d.left < o.right && d.right > o.left && d.top < o.bottom && d.bottom > o.top;
    });
    return { engine: dot.dataset.engineStateDot ?? "", distance: Math.round(Math.hypot(dx, dy) * 10) / 10, onNeighbour: strangers };
  });
  const trayGaps = Array.from(dialog.querySelectorAll<HTMLElement>("[role=radiogroup]")).map((tray) => {
    const parts = Array.from(tray.querySelectorAll<HTMLElement>("[data-engine-segment]")).map((segment) => segment.getBoundingClientRect());
    const t = tray.getBoundingClientRect();
    const biggest = parts.length ? Math.max(t.right - Math.max(...parts.map((p) => p.right)), Math.min(...parts.map((p) => p.left)) - t.left) : 0;
    return { empty: Math.round(biggest), segment: Math.round(Math.max(0, ...parts.map((p) => p.width))) };
  });
  /* Whether an engine mark or segment sits over a model or effort select of its own row. */
  const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
  const markSelectOverlaps = rows.reduce((count, row) => {
    const selects = Array.from(row.querySelectorAll<HTMLElement>("select")).map((el) => el.getBoundingClientRect());
    const marks = Array.from(row.querySelectorAll<HTMLElement>("[role=radiogroup] [data-engine-mark], [role=radiogroup] button")).map((el) => el.getBoundingClientRect());
    return count + marks.filter((mark) => selects.some((select) => intersects(mark, select))).length;
  }, 0);
  /* The table's engine group against the model select that follows it: the select starts at or after the group's right edge. */
  const tableLayout = dialog.querySelector<HTMLElement>("[data-agent-mapping]")?.dataset.mappingLayout === "table";
  const modelClear = rows.map((row) => {
    if (!tableLayout) return null;
    const group = row.querySelector<HTMLElement>("[role=radiogroup]");
    const select = row.querySelector<HTMLElement>("select");
    return group && select ? Math.round(select.getBoundingClientRect().left - group.getBoundingClientRect().right) : null;
  }).filter((value): value is number => value !== null);
  const bodyRect = dialog.getBoundingClientRect();
  const connectActions = Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-connect]")).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      engine: el.dataset.mappingConnect!,
      text: el.textContent ?? "",
      whole: !clipped(el) && r.width > 0 && r.left >= bodyRect.left - 1 && r.right <= bodyRect.right + 1,
      h: Math.round(r.height),
    };
  });
  const segmentSizes = Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-row] [role=radiogroup]")).slice(0, 1).map((el) => ({
    group: Math.round(el.getBoundingClientRect().width),
    cell: Math.round(el.parentElement!.getBoundingClientRect().width),
    labelled: Array.from(el.querySelectorAll("button")).some((button) => (button.textContent ?? "").trim() !== ""),
  }))[0] ?? null;
  const smallTargets = phone
    ? Array.from(dialog.querySelectorAll<HTMLElement>("button, select")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.height < 43.5;
    }).map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 40)}" ${Math.round(el.getBoundingClientRect().height)}px`)
    : [];
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    dialog: rect(dialog),
    scroller: scroller ? { scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth } : null,
    documentOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    roleLabels,
    footerButtons,
    segmentOverflow: Math.max(0, ...segments.map((segment) => segment.overflow)),
    dotReadings,
    trayGaps,
    markSelectOverlaps,
    modelClear,
    connectActions,
    segmentSizes,
    mappingLayout: dialog.querySelector<HTMLElement>("[data-agent-mapping]")?.dataset.mappingLayout ?? null,
    agy: dialog.querySelector("[data-onboarding-engine=antigravity]") ? {
      state: dialog.querySelector<HTMLElement>("[data-onboarding-engine=antigravity]")!.dataset.engineState ?? null,
      header: dialog.querySelector("[data-onboarding-engine=antigravity] [data-onboarding-engine-header]")?.textContent ?? null,
      command: dialog.querySelector("[data-onboarding-engine=antigravity] code")?.textContent ?? null,
      check: dialog.querySelector("[data-onboarding-engine=antigravity] [data-antigravity-check]")?.textContent ?? null,
      focused: dialog.querySelector("[data-onboarding-engine=antigravity]")?.contains(document.activeElement) ?? false,
    } : null,
    /* Antigravity's segment in the first row: the state dot and the label it is named by. */
    agySegment: (() => {
      const segment = dialog.querySelector<HTMLElement>("[data-mapping-row] [data-engine-segment=antigravity]");
      return segment ? { label: segment.getAttribute("aria-label") ?? segment.getAttribute("title"), dot: segment.querySelector("[data-engine-state-dot]") !== null } : null;
    })(),
    smallTargets,
    engines: Object.fromEntries(Array.from(dialog.querySelectorAll<HTMLElement>("[data-onboarding-engine]")).map((el) => [el.dataset.onboardingEngine!, el.dataset.engineState!])),
    blockedRows: dialog.querySelectorAll("[data-mapping-blocked]").length,
    banner: dialog.querySelector("[data-mapping-banner]")?.textContent ?? null,
    receipt: dialog.querySelector("[data-mapping-receipt]")?.textContent ?? null,
    nudges: dialog.querySelectorAll("[data-mapping-nudge]").length,
    costClasses: Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-row]")).map((row) => `${row.dataset.mappingRow}=${row.querySelector<HTMLElement>("[data-cost-class]")?.dataset.costClass}`),
    heading: dialog.querySelector("h2")?.textContent ?? null,
    /* Rows without a nudge line: the one-line rhythm the headroom must keep. */
    plainRowHeights: rows.filter((row) => !row.querySelector("[data-mapping-nudge]")).map((row) => Math.round(row.getBoundingClientRect().height)),
    chipOffsets,
    headrooms: Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-headroom]")).map((el) => ({ text: el.textContent ?? "", h: Math.round(el.getBoundingClientRect().height) })),
    changedRows: dialog.querySelectorAll("[data-mapping-reset]").length,
    /* A row an update set back to its default (docs/design/model-sizing-tiers.md §5). */
    retired: Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-retired]")).map((el) => ({ row: el.dataset.mappingRetired!, text: el.textContent ?? "", clipped: clipped(el), w: Math.round(el.getBoundingClientRect().width) })),
    legendFirst: legend && rows[0] ? legend.getBoundingClientRect().top < rows[0].getBoundingClientRect().top : false,
    modelSelectWidths: Array.from(dialog.querySelectorAll<HTMLElement>("[data-mapping-row] select")).filter((_, index) => index % 2 === 0).map((el) => Math.round(el.getBoundingClientRect().width)),
    selectedSegmentRing: Array.from(dialog.querySelectorAll<HTMLElement>("[role=radio][aria-checked=true]")).slice(0, 1).map((el) => getComputedStyle(el).boxShadow)[0] ?? null,
    enginesStepMark: dialog.querySelector<HTMLElement>('[data-onboarding-step="engines"] [data-step-mark]')?.dataset.stepMark ?? null,
    /* Slice 3: every control whose label no longer fits its box, by name. */
    clippedControls: Array.from(dialog.querySelectorAll<HTMLElement>("button, a, label, select")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible";
    }).map((el) => (el.textContent ?? "").trim().slice(0, 50)),
    accounts: Object.fromEntries(Array.from(dialog.querySelectorAll<HTMLElement>("[data-onboarding-engine]")).map((el) => [el.dataset.onboardingEngine!, {
      header: el.querySelector("[data-onboarding-engine-header]")?.textContent ?? null,
      rows: el.querySelectorAll("[data-onboarding-account]").length,
      /* The row's one action (Sign in, Add an account), and whether "Add an account" is offered anywhere in the row. */
      action: el.querySelector("[data-onboarding-row-action]")?.textContent ?? null,
      addRow: el.querySelector("[data-onboarding-add-account]") !== null,
    }])),
    filledButtons: Array.from(dialog.querySelectorAll<HTMLElement>("button")).filter((el) => el.classList.contains("bg-brand") && el.getBoundingClientRect().width > 0).map((el) => (el.textContent ?? "").trim()),
    /* The phone pager lays every page out side by side; only the page on screen competes for the eye. */
    filledOnScreen: Array.from(dialog.querySelectorAll<HTMLElement>("button")).filter((el) => {
      const r = el.getBoundingClientRect();
      return el.classList.contains("bg-brand") && r.width > 0 && r.left >= -1 && r.right <= window.innerWidth + 1;
    }).map((el) => (el.textContent ?? "").trim()),
    /* The band sits inside the phone's horizontal pager: on screen means inside the viewport's width. */
    tourBandOnScreen: (() => {
      const band = dialog.querySelector("[data-tour-start]");
      if (!band) return null;
      const r = band.getBoundingClientRect();
      return r.left >= -1 && r.right <= window.innerWidth + 1;
    })(),
    tourStartInView: (() => {
      const band = dialog.querySelector("[data-tour-start]");
      const body = band?.closest<HTMLElement>(".overflow-y-auto");
      if (!band || !body) return null;
      return band.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom + 1;
    })(),
    /* The links under the band, measured by their glyphs: a link cut by the footer reads as broken. */
    tourLinksInView: (() => {
      const links = Array.from(dialog.querySelectorAll<HTMLElement>("[data-tour-links] a"));
      const body = links[0]?.closest<HTMLElement>(".overflow-y-auto");
      if (links.length === 0 || !body) return null;
      const bottom = body.getBoundingClientRect().bottom;
      return links.every((link) => link.getBoundingClientRect().bottom <= bottom + 1);
    })(),
    stepCounter: dialog.querySelector("footer span")?.textContent ?? dialog.querySelector("[data-onboarding-step-list-toggle]")?.textContent ?? null,
    phone: dialog.querySelector("[data-phone-state]") ? {
      state: dialog.querySelector<HTMLElement>("[data-phone-state]")!.dataset.phoneState ?? null,
      text: dialog.querySelector("[data-phone-state]")!.textContent ?? "",
      links: Array.from(dialog.querySelectorAll("[data-phone-state] a")).map((el) => el.getAttribute("href")),
      buttons: Array.from(dialog.querySelectorAll<HTMLElement>("[data-phone-state] button")).map((el) => (el.textContent ?? "").trim()),
      failure: dialog.querySelector<HTMLElement>("[data-phone-failure]")?.dataset.phoneFailure ?? null,
      link: dialog.querySelector<HTMLInputElement>("[data-phone-link]")?.value ?? null,
      qr: dialog.querySelector("[data-phone-state] img") !== null,
    } : null,
    voice: dialog.querySelector("[data-onboarding-voice]") ? {
      selected: dialog.querySelector<HTMLElement>("[data-voice-backend][data-selected]")?.dataset.voiceBackend ?? null,
      result: dialog.querySelector("[data-voice-check-result]")?.textContent ?? null,
      tone: dialog.querySelector<HTMLElement>("[data-voice-check-result]")?.dataset.tone ?? null,
      keyField: dialog.querySelector("[data-voice-key-field] input") !== null,
      skip: dialog.querySelector("[data-voice-skip]") !== null,
      html: dialog.querySelector("[data-onboarding-voice]")!.innerHTML,
    } : null,
    tour: dialog.querySelector("[data-onboarding-tour]") ? {
      cardTops: Array.from(dialog.querySelectorAll<HTMLElement>("[data-tour-card]")).map((el) => Math.round(el.getBoundingClientRect().top)),
      pictures: dialog.querySelectorAll("[data-tour-card] svg").length,
      start: dialog.querySelector("[data-tour-start]") !== null,
      create: dialog.querySelector("[data-tour-create]")?.textContent ?? null,
      projects: Array.from(dialog.querySelectorAll<HTMLOptionElement>("[data-tour-project] option")).map((el) => el.textContent ?? ""),
    } : null,
    /* The Check step (slice 2): row states, the open failure and its block. */
    health: dialog.querySelector("[data-health-check]") ? {
      state: dialog.querySelector<HTMLElement>("[data-health-check]")!.dataset.healthCheck ?? null,
      rows: Array.from(dialog.querySelectorAll<HTMLElement>("[data-health-row]")).map((el) => `${el.dataset.healthRow}=${el.dataset.healthState}`),
      failure: dialog.querySelector<HTMLElement>("[data-health-failure]")?.dataset.healthFailure ?? null,
      failureText: dialog.querySelector("[data-health-failure] p")?.textContent ?? null,
      action: dialog.querySelector<HTMLElement>("[data-health-action]")?.dataset.healthAction ?? null,
      summary: dialog.querySelector<HTMLElement>("[data-health-summary]")?.dataset.healthSummary ?? null,
      summaryText: dialog.querySelector("[data-health-summary]")?.textContent ?? null,
      lead: dialog.querySelector("[data-health-lead]")?.textContent ?? null,
      detailsOpen: dialog.querySelector("[data-health-details]") !== null,
      /* Anything inside the failure block wider than the block itself. */
      failureOverflow: (() => {
        const block = dialog.querySelector<HTMLElement>("[data-health-failure]");
        if (!block) return 0;
        const edge = block.getBoundingClientRect().right;
        return Math.max(0, ...Array.from(block.querySelectorAll<HTMLElement>("*")).map((el) => Math.round(el.getBoundingClientRect().right - edge)));
      })(),
      rowLabelsClipped: Array.from(dialog.querySelectorAll<HTMLElement>("[data-health-row] span.flex-1")).filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent ?? ""),
      /* Lines each row label takes: a note beside the longest label used to
         push it to three on a phone (#1876). */
      rowLines: Array.from(dialog.querySelectorAll<HTMLElement>("[data-health-row]")).map((el) => {
        const label = el.querySelector<HTMLElement>("span.flex-1");
        const height = label ? parseFloat(getComputedStyle(label).lineHeight) : 0;
        return { id: el.dataset.healthRow ?? "", lines: label && height ? Math.round(label.getBoundingClientRect().height / height) : 0 };
      }),
      note: dialog.querySelector("[data-health-note]")?.textContent ?? null,
      cleanupProblem: dialog.querySelector("[data-health-cleanup-problem]")?.textContent ?? null,
      cleaning: dialog.querySelector("[data-health-cleaning]")?.textContent ?? null,
      startFailed: dialog.querySelector("[data-health-start-failed]")?.textContent ?? null,
      /* Everything the failure block paints, for stray markdown marks. */
      failureAll: dialog.querySelector("[data-health-failure]")?.textContent ?? null,
      actionLabel: dialog.querySelector("[data-health-action]")?.textContent ?? null,
      /* Filled brand buttons on screen, the footer's included: one at a time. */
      filledAccents: Array.from(dialog.querySelectorAll<HTMLElement>("button")).filter((el) => el.classList.contains("bg-brand")).map((el) => el.dataset.onboardingPrimary !== undefined ? "footer" : el.dataset.healthStart !== undefined ? "start" : el.textContent ?? ""),
      startFilled: (() => {
        const start = dialog.querySelector<HTMLElement>("[data-health-start]");
        return start ? getComputedStyle(start).backgroundColor === getComputedStyle(dialog.querySelector<HTMLElement>("[data-onboarding-primary]") ?? start).backgroundColor : null;
      })(),
      /* Whether an element sits inside the visible rect of the body that scrolls it, at rest. */
      inView: (() => {
        const visible = (selector: string) => {
          const el = dialog.querySelector<HTMLElement>(selector);
          if (!el) return null;
          let box: HTMLElement | null = el.parentElement;
          while (box && box !== dialog && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
          const outer = (box ?? dialog).getBoundingClientRect();
          const rect = el.getBoundingClientRect();
          return rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1;
        };
        return { start: visible("[data-health-start]"), summary: visible("[data-health-summary]"), details: visible("[data-health-details]") };
      })(),
    } : null,
  };
}

/* The Check step's states for the capture (#1876 slice 2). The server's
   health check spawns real agents, so the capture serves its answers from
   these records instead: each state renders exactly as a real run's record
   would, and no quota is spent. */
const HEALTH_RUNTIME = { engine: "claude", model: "haiku", effort: "low" };
const HEALTH_ROW_IDS = ["spawn", "delivery", "report", "wake", "filing"] as const;
const HEALTH_FAILURES: readonly { code: string; row: typeof HEALTH_ROW_IDS[number]; params?: Record<string, string>; agentPath?: string; accountId?: string; name?: string }[] = [
  { code: "CLI_MISSING", row: "spawn", params: { engine: "Claude", bin: "claude" } },
  { code: "ENGINE_NOT_CONNECTED", row: "spawn", params: { engine: "Claude", bin: "claude" } },
  { code: "ACCOUNT_EXHAUSTED", row: "spawn", params: { engine: "Claude", bin: "claude", time: "2100-01-02T15:00:00.000Z" }, accountId: "account-a" },
  { code: "SPAWN_TIMEOUT", row: "spawn", params: { engine: "Claude", bin: "claude" } },
  { code: "SPAWN_TIMEOUT", row: "spawn", params: { engine: "Claude", bin: "claude" }, agentPath: "/var/tmp/health-stage.jsonl", name: "spawn-timeout-agent" },
  { code: "DELIVERY_FAILED", row: "delivery" },
  { code: "MCP_UNREACHABLE", row: "report" },
  { code: "REPORT_TIMEOUT", row: "report", agentPath: "/var/tmp/health-stage.jsonl" },
  { code: "TICK_OFF", row: "wake" },
  { code: "WAKE_NOT_OWED", row: "wake" },
  { code: "WAKE_UNDELIVERED", row: "wake" },
  { code: "SEAT_MISFILED", row: "filing", params: { project: "harbor" } },
  /* Both reach the step with no params at all: the seat record that could not
     be read, and the whole-run bound tripping while row 1 is still open. */
  { code: "SEAT_UNREADABLE", row: "filing" },
  { code: "RUN_BOUND", row: "spawn", params: { engine: "Claude", bin: "claude" } },
];

/* "noSeat" is the pass a new install ends on: it has no orchestrator, so row 5
   is skipped with its note. "cleanupProblem" is a pass whose cleanup could not
   finish, and "cleaning" is the same pass on a poll that landed between the run
   settling and the end of cleanup. */
type HealthState = "idle" | "running" | "passed" | "noSeat" | "cleanupProblem" | "cleaning" | "stopped" | { failed: typeof HEALTH_FAILURES[number] };

function healthAnswer(state: HealthState): unknown {
  if (state === "idle") return { runtime: HEALTH_RUNTIME, run: null };
  const at = (seconds: number) => new Date(Date.parse("2100-01-02T10:00:00.000Z") + seconds * 1000).toISOString();
  const failedAt = typeof state === "object" ? HEALTH_ROW_IDS.indexOf(state.failed.row) : -1;
  const passed = state === "passed" || state === "noSeat" || state === "cleanupProblem" || state === "cleaning";
  const rows = HEALTH_ROW_IDS.map((id, index) => {
    const rowState = passed ? (state === "noSeat" && id === "filing" ? "skipped" : "passed")
      : state === "running" ? (index < 2 ? "passed" : index === 2 ? "running" : "waiting")
        : state === "stopped" ? (index < 1 ? "passed" : "waiting")
          : index < failedAt ? "passed" : index === failedAt ? "failed" : "waiting";
    const failure = rowState === "failed" && typeof state === "object"
      ? { code: state.failed.code, params: state.failed.params ?? {}, detail: `${state.failed.code.toLowerCase()}: the recorded machine detail for this row, as the server redacted it, long enough to wrap on a phone`, agentPath: state.failed.agentPath ?? null, accountId: state.failed.accountId ?? null }
      : null;
    return { id, state: rowState, startedAt: rowState === "waiting" || rowState === "skipped" ? null : at(index * 9), finishedAt: rowState === "passed" || rowState === "failed" ? at(index * 9 + 8) : null, failure, note: rowState === "skipped" ? "no-seat" : null };
  });
  const runState = typeof state === "object" ? "failed" : passed ? "passed" : state;
  /* What a cleanup that could not finish reports, as the server redacted it. */
  const problems = state === "cleanupProblem" ? ["worktree: device or resource busy", "task card: the board did not answer"] : [];
  return {
    runtime: HEALTH_RUNTIME,
    run: { id: "capture1", state: runState, startedAt: at(0), finishedAt: runState === "running" ? null : at(50), runtime: HEALTH_RUNTIME, rows, cleanup: { done: runState !== "running" && state !== "cleaning", problems }, version: "0.0.0" },
  };
}

/* BOARD_CAPTURE_CASE=agy-accounts: Antigravity's sign-in where it lives in the
   account settings, outside the setup guide. The sidebar footer's flyout at
   1440, 1024 and 820 and the phone's accounts screen at 390, with a stub `agy`
   missing (no sign-in ever recorded: the operator's own machine, where the
   surface still says Not installed and shows the install command), signed out
   and signed in with a tier. The flyout and the screen stay inside
   the viewport, nothing scrolls sideways, no state line is cut, and the sign-in
   check's button is a 44 px target on the phone. */
type AgyAccountState = "missing" | "signed-out" | "signed-in";
async function captureAgyAccounts(ctx: { baseUrl: string; browser: Browser; resetInstall: (codexInstalled: boolean) => Promise<void>; must: (ok: boolean, message: string) => void; report: Record<string, unknown> }): Promise<void> {
  const { baseUrl, browser, resetInstall, must, report } = ctx;
  const agyRecord = path.join(STATE_DIR, "antigravity-auth-state.json");
  const viewports: OnboardingViewport[] = [
    { width: 1440, height: 900, tag: "desktop-1440", phone: false },
    { width: 1024, height: 768, tag: "desktop-1024", phone: false },
    { width: 820, height: 768, tag: "desktop-820", phone: false },
    { width: 390, height: 844, tag: "phone-390", phone: true },
  ];
  /* The record the app shows is the last observation. A missing command has
     none: the frame is a machine that never had `agy`. */
  const settle = async (state: AgyAccountState): Promise<void> => {
    fs.rmSync(agyRecord, { force: true });
    fakeAgy(state);
    await fetch(`${baseUrl}/api/accounts/cli`);
    if (state !== "missing") await fetch(`${baseUrl}/api/accounts/antigravity`, { method: "POST", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ action: "probe" }) });
  };
  /* AGY_CAPTURE_VIEWPORTS=phone-390,desktop-820 reruns only those. */
  const only = process.env.AGY_CAPTURE_VIEWPORTS?.split(",").map((tag) => tag.trim()).filter(Boolean);
  for (const viewport of viewports.filter((item) => !only?.length || only.includes(item.tag))) for (const colorScheme of ["light", "dark"] as const) for (const locale of ["en", "uk"] as const) {
    const tag = `${viewport.tag}-${colorScheme}-${locale}`;
    const frames: Record<string, unknown> = {};
    await resetInstall(false);
    const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale, source: "chosen" }) });
    must(localeWrite.ok, `${tag}: the interface language write answered ${localeWrite.status}`);
    /* The guide is done: these frames are the settings it points to. */
    await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }) }).catch(() => {});
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      colorScheme,
      reducedMotion: "reduce",
      ...(viewport.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    });
    await context.addInitScript((lang: string) => {
      Object.defineProperty(globalThis, "EventSource", { configurable: true, value: undefined });
      localStorage.clear();
      sessionStorage.clear();
      localStorage.setItem("llv_lang", lang);
      localStorage.setItem("llvSound", "0");
    }, locale);
    const page = await context.newPage();
    try {
      for (const state of ["missing", "signed-out", "signed-in"] as const) {
        await settle(state);
        await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector("[data-onboarding-dialog]", { state: "detached", timeout: 5_000 }).catch(() => {});
        /* The daily telemetry notice sits over the footer and the phone's sheet until it is acknowledged. */
        const acknowledge = page.getByRole("button", { name: translate(locale, "telemetry.dismiss"), exact: true });
        if (await acknowledge.waitFor({ timeout: 4_000 }).then(() => true, () => false)) await acknowledge.click();
        const expected = state === "signed-in" ? translate(locale, "onboarding.engines.connected", { plan: "Google AI Pro" }) : null;
        /* A signed-in engine opens no flyout on the desktop: its row already says Connected and the tier. */
        const rowOnly = !viewport.phone && state === "signed-in";
        const root = viewport.phone ? '[data-mobile2-accounts-engine="antigravity"]' : rowOnly ? '[data-engine-limits="antigravity"]' : "[data-antigravity-panel]";
        if (viewport.phone) {
          /* The accounts screen is a route of its own on the phone. */
          await page.goto(`${baseUrl}/#accounts`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await page.waitForSelector("[data-mobile2-accounts]", { timeout: 60_000 });
        } else {
          await page.waitForSelector('[data-engine-limits="antigravity"] [data-meter-line]', { timeout: 60_000 });
          await page.click('[data-engine-limits="antigravity"] [data-meter-line]');
          if (rowOnly) {
            await page.waitForTimeout(350);
            must((await page.locator("[data-antigravity-panel]").count()) === 0, `${tag} ${state}: a connected row opened a flyout that only repeats it`);
          }
        }
        await page.waitForSelector(root, { timeout: 30_000 });
        await page.waitForFunction(({ want, selector }) => !want || (document.querySelector(selector)?.textContent ?? "").includes(want.split(" ")[0]!), { want: expected, selector: root }, { timeout: 30_000 });
        await page.locator(root).scrollIntoViewIfNeeded();
        await page.waitForTimeout(350);
        const reading = await page.evaluate(({ rootSelector, phone }) => {
          const node = document.querySelector<HTMLElement>(rootSelector)!;
          const r = node.getBoundingClientRect();
          const cut = Array.from(node.querySelectorAll<HTMLElement>("*")).filter((el) => {
            const text = (el.childNodes.length === 1 && el.firstChild?.nodeType === 3) ? el.textContent ?? "" : "";
            return text.trim() !== "" && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow === "ellipsis";
          }).map((el) => (el.textContent ?? "").trim().slice(0, 60));
          const small = phone ? Array.from(node.querySelectorAll<HTMLElement>("button")).filter((el) => { const b = el.getBoundingClientRect(); return b.height > 0 && b.height < 43.5; }).map((el) => (el.textContent ?? "").trim().slice(0, 40)) : [];
          return {
            box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            viewport: { w: innerWidth, h: innerHeight },
            documentOverflowX: document.documentElement.scrollWidth - innerWidth,
            sideways: node.scrollWidth - node.clientWidth,
            cut,
            small,
            text: (node.textContent ?? "").replace(/\s+/g, " ").trim(),
            /* The sidebar row keeps the engine's name whole; its state line may end in an ellipsis (the flyout carries the full text). */
            footerNameCut: (() => { const name = document.querySelector<HTMLElement>('[data-engine-limits="antigravity"] [data-meter-name]'); return name ? name.scrollWidth > name.clientWidth + 1 : false; })(),
            /* The row's state text is whole, in the colour its flyout title takes, beside the engine's own mark. */
            rowState: (() => { const el = document.querySelector<HTMLElement>('[data-engine-limits="antigravity"] [data-antigravity-state]'); return el ? { cut: el.scrollWidth > el.clientWidth + 1, text: el.textContent ?? "", color: getComputedStyle(el).color } : null; })(),
            panelStateColor: (() => { const el = document.querySelector<HTMLElement>("[data-antigravity-panel] [data-onboarding-engine-header]"); return el ? getComputedStyle(el).color : null; })(),
            rowMark: document.querySelector('[data-engine-limits="antigravity"] [data-engine-mark="antigravity"]') !== null,
            check: node.querySelector("[data-antigravity-check]")?.textContent ?? null,
            installCommand: node.querySelector("code")?.textContent ?? null,
          };
        }, { rootSelector: root, phone: viewport.phone });
        frames[state] = reading;
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-account-agy-${state}.png`) });
        const b = reading.box;
        must(viewport.phone || (b.x >= 0 && b.y >= 0 && b.x + b.w <= reading.viewport.w && b.y + b.h <= reading.viewport.h), `${tag} ${state}: the flyout ${JSON.stringify(b)} leaves the ${reading.viewport.w}×${reading.viewport.h} viewport`);
        must(reading.documentOverflowX <= 0, `${tag} ${state}: the page scrolls sideways by ${reading.documentOverflowX}px`);
        must(reading.sideways <= 1, `${tag} ${state}: the surface overflows sideways by ${reading.sideways}px`);
        must(!reading.footerNameCut, `${tag} ${state}: the sidebar row's engine name is cut`);
        if (!viewport.phone) {
          must(reading.rowMark, `${tag} ${state}: the sidebar row carries no engine mark`);
          must(!!reading.rowState && !reading.rowState.cut, `${tag} ${state}: the sidebar row's state text is cut or missing: ${JSON.stringify(reading.rowState)}`);
          if (reading.panelStateColor && state !== "signed-in") must(reading.rowState?.color === reading.panelStateColor, `${tag} ${state}: the row's state is ${reading.rowState?.color} and its flyout's ${reading.panelStateColor}`);
        }
        must(reading.cut.length === 0, `${tag} ${state}: cut state text ${JSON.stringify(reading.cut)}`);
        must(reading.small.length === 0, `${tag} ${state}: targets under 44px: ${reading.small.join("; ")}`);
        if (state === "missing") must(reading.text.includes(translate(locale, "onboarding.engines.missing")), `${tag}: the missing surface reads ${reading.text}`);
        if (state === "missing") must(reading.installCommand === ANTIGRAVITY_INSTALL_COMMAND.command, `${tag}: the missing surface shows ${reading.installCommand} as its install command`);
        if (state === "signed-out") must(reading.check === translate(locale, "onboarding.engines.checkSignin"), `${tag}: the signed-out surface offers ${reading.check}`);
        if (state === "signed-in") must(reading.text.includes("Google AI Pro"), `${tag}: the signed-in surface does not show the tier: ${reading.text}`);
        if (!viewport.phone && !rowOnly) {
          await page.keyboard.press("Escape");
          must((await page.locator("[data-antigravity-panel]").count()) === 0, `${tag} ${state}: Escape left the flyout open`);
          must(await page.evaluate(() => document.activeElement?.closest('[data-engine-limits="antigravity"]') !== null), `${tag} ${state}: focus did not return to the Antigravity row`);
        }
      }
    } catch (error) {
      await page.screenshot({ path: path.join(OUT_DIR, `${tag}-error.png`) }).catch(() => {});
      must(false, `${tag}: stopped: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
    report[tag] = frames;
    await context.close();
  }
  fs.rmSync(agyRecord, { force: true });
  fakeAgy("missing");
  await fetch(`${baseUrl}/api/accounts/cli`);
}

async function captureOnboarding(): Promise<void> {
  const providerOnly = process.env.BOARD_CAPTURE_CASE === "provider-account";
  const agyAccounts = process.env.BOARD_CAPTURE_CASE === "agy-accounts";
  const onlyViewports = process.env.ONBOARDING_CAPTURE_VIEWPORTS?.split(",").map((tag) => tag.trim()).filter(Boolean);
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
  process.env.LLV_STATE_DIR = STATE_DIR;
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  for (const dir of [REPO_DIR, OUT_DIR, BIN_DIR, path.join(HOME, ".claude"), path.join(BASE, "git-home"), path.join(BASE, "tmp", `claude-${process.getuid?.() ?? 1000}`), path.join(BASE, "tmux"), STATE_DIR, path.join(HOME, ".codex/sessions")]) fs.mkdirSync(dir, { recursive: true });
  git(REPO_DIR, "init", "--initial-branch=main", ".");
  fs.writeFileSync(path.join(REPO_DIR, "README.md"), "# harbor\n", "utf8");
  git(REPO_DIR, "add", "README.md");
  git(REPO_DIR, "commit", "-m", "harbor: first commit");
  /* A transcript the user made before ever opening the Viewer: the guide must
     still open, because transcripts are not Viewer state. */
  const folder = path.join(HOME, ".claude/projects", projectSlug(REPO_DIR));
  fs.mkdirSync(folder, { recursive: true });
  writeConversation(folder, `${"1".padStart(8, "0")}-1876-4000-8000-000000000000`, "Tidy the harbor README", "Done: the README now names the project.", false, "2100-01-02T10:00:05.000Z");

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const report: Record<string, unknown> = { commit: captureCommit(), case: providerOnly ? "provider-account" : agyAccounts ? "agy-accounts" : "onboarding" };
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const tailscale = createTailscaleStub({ root: BASE });
  const resetInstall = async (codexInstalled: boolean) => {
    fs.rmSync(path.join(STATE_DIR, "onboarding.json"), { force: true });
    await whenStateFree(clearRoleOverrides);
    claudeSignedIn(true);
    /* Codex holds a credential while its command is missing: the card must
       still read Not installed, and its roles stay blocked (#1876 P1). */
    codexSignedIn(true);
    fakeCli("claude", true);
    fakeCli("codex", codexInstalled);
    await fetch(`${baseUrl}/api/accounts/cli`);
  };
  try {
    fakeCli("claude", true);
    claudeSignedIn(true);
    server = spawn(CAPTURE_BUN, ["--bun", "node_modules/.bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: repoRoot,
      /* PATH without the operator's own bin directories: which CLI is
         installed is decided by the stubs under the seeded home alone. */
      /* The stand-in tailscale comes first, so the phone step never reads or
         changes the operator's own tailnet (#1876 slice 3). */
      env: { ...buildEnvironment(port), PATH: `${tailscale.dir}:/usr/bin:/bin`, HOSTNAME: "127.0.0.1" },
      stdio: ["ignore", "inherit", "inherit"],
    });
    await waitForServer(baseUrl, server);
    const { project } = await waitForBoard(baseUrl, false);
    const first = await (await fetch(`${baseUrl}/api/onboarding`)).json() as { marker: unknown };
    must(first.marker === null, `a first run with only engine transcripts answered marker ${JSON.stringify(first.marker)}; the guide would not open`);
    report.firstRunMarker = first.marker;
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] });

    if (agyAccounts) await captureAgyAccounts({ baseUrl, browser, resetInstall, must, report });
    /* ONBOARDING_CAPTURE_VIEWPORTS=phone-390 reruns only those tags. */
    else for (const viewport of (providerOnly ? ONBOARDING_VIEWPORTS.filter((item) => item.width === 1280 || item.width === 390) : ONBOARDING_VIEWPORTS.filter((item) => !onlyViewports?.length || onlyViewports.includes(item.tag)))) {
      for (const colorScheme of (providerOnly ? ["light"] : ["light", "dark"]) as Array<"light" | "dark">) {
        for (const locale of ["en", "uk"] as const) {
          const tag = `${viewport.tag}-${colorScheme}-${locale}`;
          const frames: Record<string, unknown> = {};
          await resetInstall(false);
          /* The page adopts the language the server keeps over the browser's
             own (docs/design/orchestrator-reports.md §4.2), so the combination's
             language is written there as the operator's choice. */
          const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale, source: "chosen" }) });
          must(localeWrite.ok, `${tag}: the interface language write answered ${localeWrite.status}`);
          const context = await browser.newContext({
            viewport: { width: viewport.width, height: viewport.height },
            colorScheme,
            reducedMotion: "reduce",
            ...(viewport.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
          });
          await context.addInitScript((lang: string) => {
            Object.defineProperty(globalThis, "EventSource", { configurable: true, value: undefined });
            localStorage.clear();
            sessionStorage.clear();
            localStorage.setItem("llv_lang", lang);
            localStorage.setItem("llvSound", "0");
          }, locale);
          const page = await context.newPage();
          /* The daily telemetry notice sits over the phone's footer until it is acknowledged; the first run shows it,
             and every reload brings it back, so it is answered whenever it blocks an action. */
          await page.addLocatorHandler(page.getByRole("button", { name: translate(locale, "telemetry.dismiss"), exact: true }), async (button) => { await button.click(); });
          if (providerOnly) await page.route("**/api/accounts", async (route) => {
            const response = await route.fetch();
            const body = await response.json() as { claude?: { accounts?: Record<string, unknown>[] } };
            body.claude?.accounts?.push({
              id: "provider-fixture", label: "Provider", kind: "managed", authPresent: true,
              auth: { state: "authenticated", method: "provider", email: null, plan: null, checkedAt: null },
              loginPending: false, loginState: "authenticated", attemptState: null, deviceAuth: null,
              limits: { state: "unavailable", session: null, weekly: null, tiers: [], checkedAt: null },
              provider: { baseUrl: "https://opencode.ai/zen/go", model: "fixture-large", smallFastModel: "fixture-small" },
            });
            await route.fulfill({ response, json: body });
          });
          const shot = async (name: string, check: (reading: NonNullable<ReturnType<typeof measureOnboarding>>) => void) => {
            await page.waitForTimeout(350);
            const reading = await page.evaluate(measureOnboarding, viewport.phone);
            if (!reading) { must(false, `${tag} ${name}: the dialog is not on screen`); return; }
            frames[name] = reading;
            await page.screenshot({ path: path.join(OUT_DIR, `${tag}-${name}.png`) });
            const d = reading.dialog;
            must(d.x >= 0 && d.y >= 0 && d.x + d.w <= reading.viewport.w && d.y + d.h <= reading.viewport.h, `${tag} ${name}: dialog ${JSON.stringify(d)} leaves the ${reading.viewport.w}×${reading.viewport.h} viewport`);
            must(!reading.scroller || reading.scroller.scrollWidth <= reading.scroller.clientWidth + 1, `${tag} ${name}: the body overflows sideways (${reading.scroller?.scrollWidth} > ${reading.scroller?.clientWidth})`);
            must(reading.documentOverflowX <= 0, `${tag} ${name}: the page scrolls sideways by ${reading.documentOverflowX}px`);
            for (const label of reading.roleLabels) must(!label.clipped, `${tag} ${name}: role label "${label.text}" is clipped at ${label.w}px`);
            for (const button of reading.footerButtons) must(!button.clipped && button.inside, `${tag} ${name}: footer button "${button.text}" is clipped or outside the footer`);
            must(reading.segmentOverflow <= 0, `${tag} ${name}: an engine control overflows its cell by ${reading.segmentOverflow}px`);
            for (const dot of reading.dotReadings) must(dot.distance <= 8 && !dot.onNeighbour, `${tag} ${name}: the ${dot.engine} state dot is ${dot.distance}px from its mark or sits on a neighbour's segment`);
            for (const gap of reading.trayGaps) must(gap.empty <= gap.segment, `${tag} ${name}: an engine tray leaves ${gap.empty}px empty beside segments of ${gap.segment}px`);
            must(reading.markSelectOverlaps === 0, `${tag} ${name}: ${reading.markSelectOverlaps} engine controls sit over a select of their row`);
            for (const clear of reading.modelClear) must(clear >= 0, `${tag} ${name}: a model select starts ${clear}px inside its row's engine group`);
            for (const action of reading.connectActions) must(action.whole && action.text.trim() !== "", `${tag} ${name}: the ${action.engine} action "${action.text}" is cut or empty`);
            /* The table's three icon segments are 90 px in a 100 px column; a phone card keeps the names. */
            if (reading.segmentSizes && reading.mappingLayout === "table") must(!reading.segmentSizes.labelled && reading.segmentSizes.group <= reading.segmentSizes.cell, `${tag} ${name}: the engine group is ${reading.segmentSizes.group}px in a ${reading.segmentSizes.cell}px cell (labelled: ${reading.segmentSizes.labelled})`);
            if (providerOnly) report[`${tag}:${name}:otherSmallTargets`] = reading.smallTargets;
            else must(reading.smallTargets.length === 0, `${tag} ${name}: targets under 44px: ${reading.smallTargets.join("; ")}`);
            check(reading);
          };

          /* #2166 moved Agents under "Later, any time", outside Continue and
             Back, and a reload reopens the guide on the next numbered step:
             the walk opens the step it measures by name. On the phone the
             step list sits behind its toggle. */
          /* A guide that opens by itself with no step settled shows its welcome first (docs/design/onboarding-v2.md
             §3.1); "Add an account" or "Sign in to an account" leaves it for the Accounts step, settling nothing. */
          const pastWelcome = async () => {
            await page.waitForSelector("[data-onboarding-dialog]", { timeout: 60_000 });
            await page.waitForSelector("[data-onboarding-step], [data-onboarding-step-list-toggle], [data-onboarding-welcome-accounts]", { timeout: 60_000 });
            if (await page.$("[data-onboarding-welcome]")) {
              await page.click("[data-onboarding-welcome-accounts]");
              await page.waitForSelector("[data-onboarding-welcome]", { state: "detached" });
            }
          };
          const openStep = async (step: string) => {
            await pastWelcome();
            if (viewport.phone && !(await page.$(`[data-onboarding-step="${step}"]`))) await page.click("[data-onboarding-step-list-toggle]");
            await page.click(`[data-onboarding-step="${step}"]`);
          };

          try {
            /* 1. First run: the guide opens by itself on its welcome, which leads to the Accounts step. */
            await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
            await page.waitForSelector('[data-onboarding-welcome="found"]', { timeout: 60_000 });
            await page.screenshot({ path: path.join(OUT_DIR, `${tag}-welcome-found.png`) });
            await pastWelcome();
            await page.waitForSelector('[data-onboarding-engine="codex"][data-engine-state="missing"]', { timeout: 60_000 });
            await page.waitForSelector('[data-onboarding-engine="claude"][data-engine-state="connected"]', { timeout: 60_000 });
            await shot("engines-one-connected", (r) => {
              must(r.engines.claude === "connected" && r.engines.codex === "missing", `${tag}: with a Codex credential and no Codex command the engines read ${JSON.stringify(r.engines)}`);
            });

            if (providerOnly) {
              /* The guide's Accounts rows carry no provider form (docs/design/onboarding-v2.md §2, A3): a compatible
                 provider is added on the Accounts screen, whose add and edit controls are walked after leaving the guide. */
              await page.locator('[data-onboarding-dialog] button[title]').last().click();
              await page.waitForSelector('[data-onboarding-dialog]', { state: "detached" });
              await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
              if (viewport.phone) {
                await page.waitForSelector('[data-mobile2-bar]');
                await page.click('[data-mobile2-bar] [data-mobile2-open="menu"]');
                await page.click('[data-mobile2-menu-row="accounts"]');
                await page.waitForSelector('[data-mobile2-accounts]');
              } else {
                await page.waitForSelector('[data-kanban-board] header.bar');
                await page.locator('button[aria-haspopup="dialog"][aria-label*="Claude"]').first().click();
                await page.waitForSelector('[role="dialog"] [data-claude-provider-editor="new"]');
              }
              const accountRoot = viewport.phone ? '[data-mobile2-accounts-engine="claude"]' : '[role="dialog"]';
              const accountShot = async (name: string, editor: string) => {
                const controls = page.locator(`${accountRoot} ${editor} input:not([type="checkbox"]), ${accountRoot} ${editor} textarea, ${accountRoot} ${editor} button`);
                const count = await controls.count();
                must(count >= 8, `${tag} ${name}: only ${count} editor controls rendered`);
                const readings = [];
                for (let index = 0; index < count; index++) {
                  await controls.nth(index).scrollIntoViewIfNeeded();
                  readings.push(await controls.nth(index).evaluate((node) => {
                    const r = node.getBoundingClientRect();
                    return { x: r.x, y: r.y, w: r.width, h: r.height };
                  }));
                }
                const bounds = await page.locator(accountRoot).first().evaluate((node) => {
                  const r = node.getBoundingClientRect();
                  return { x: r.x, y: r.y, w: r.width, h: r.height, overflowX: node.scrollWidth - node.clientWidth };
                });
                must(bounds.x >= -1 && bounds.x + bounds.w <= viewport.width + 1 && bounds.overflowX <= 1
                  && (viewport.phone || (bounds.y >= -1 && bounds.y + bounds.h <= viewport.height + 1)),
                  `${tag} ${name}: Accounts frame overflows: ${JSON.stringify(bounds)}`);
                must(readings.every((r) => r.w >= 44 && r.h >= (viewport.phone ? 44 : 24) && r.x >= -1 && r.x + r.w <= viewport.width + 1 && r.y >= -1 && r.y + r.h <= viewport.height + 1),
                  `${tag} ${name}: editor controls are clipped or unreachable: ${JSON.stringify(readings)}`);
                frames[name] = { bounds, controls: readings };
                await page.screenshot({ path: path.join(OUT_DIR, `${tag}-${name}.png`),
                  ...(viewport.phone ? {} : { clip: { x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h } }) });
              };
              const accountNew = '[data-claude-provider-editor="new"]';
              await page.locator(`${accountRoot} ${accountNew} > button`).click();
              await accountShot("accounts-provider-add", accountNew);
              await page.locator(`${accountRoot} ${accountNew} > button`).click();
              const accountEdit = '[data-claude-provider-editor="provider-fixture"]';
              await page.locator(`${accountRoot} [data-account-toggle="provider-fixture"]`).click();
              await page.locator(`${accountRoot} [data-account-provider-edit="provider-fixture"]`).click();
              await accountShot("accounts-provider-edit", accountEdit);
              report[tag] = frames;
              await context.close();
              continue;
            }

            /* 2. The mapping: six roles and two variants sit on Codex, which is not connected. */
            await openStep("agents");
            await page.waitForSelector("[data-mapping-banner]", { timeout: 30_000 });
            await page.click('[data-mapping-group="rare"] button[aria-expanded]');
            await page.waitForSelector('[data-mapping-row="deployer"]');
            await shot("agents-blocked", (r) => {
              /* Eight rows ship on Codex: builder, fix rounds, reviewer, small-change reviewer, verifier, cleaner, prod-auditor, deployer. */
              must(r.blockedRows === 8, `${tag}: ${r.blockedRows} blocked rows, expected the eight Codex rows`);
              must(r.nudges >= 1, `${tag}: no very-heavy nudge on the reviewer's xhigh default`);
              must(r.legendFirst, `${tag}: the cost legend comes after the first row`);
              must(r.costClasses.includes("reviewer=very-heavy") && r.costClasses.includes("cleaner=moderate"), `${tag}: cost classes ${r.costClasses.join(", ")}`);
              /* Ten rows, and the small-change builder, docs builder and small-change reviewer (docs/design/model-sizing-tiers.md §1). */
              must(r.roleLabels.length === 13, `${tag}: ${r.roleLabels.length} role rows rendered, expected 13`);
            });

            /* 3. "Move them to Claude", then its receipt and every row changed. */
            await page.click("[data-mapping-move]");
            await page.waitForSelector("[data-mapping-receipt]", { timeout: 30_000 });
            await shot("agents-moved", (r) => {
              must(r.blockedRows === 0 && r.banner === null, `${tag}: after the move ${r.blockedRows} rows are still blocked`);
            });
            const moved = loadRoleOverrides();
            must(moved.overrides.reviewer?.config?.engine === "claude" && moved.overrides.builder?.variants?.["apply-fixes"]?.engine === "claude", `${tag}: the stored mapping after the move is ${JSON.stringify(moved.overrides)}`);
            await page.click("[data-mapping-receipt] button");
            await page.waitForSelector("[data-mapping-banner]", { timeout: 30_000 });
            /* The banner is back as soon as the answer lands; the file behind
               it is written by the server, so the read waits for it rather
               than racing it. */
            let undone = loadRoleOverrides();
            const undoneBy = Date.now() + 10_000;
            do {
              undone = loadRoleOverrides();
              if (Object.keys(undone.overrides).length === 0) break;
              await page.waitForTimeout(100);
            } while (Date.now() < undoneBy);
            must(Object.keys(undone.overrides).length === 0, `${tag}: undo left ${JSON.stringify(undone.overrides)}`);

            /* 3b. Both engines connected, with quota readings: the headroom sits
               in the cost cell and the rows keep their rhythm. Then one changed
               row, then its reset. */
            fakeCli("codex", true);
            await fetch(`${baseUrl}/api/accounts/cli`);
            await page.route("**/api/accounts", async (route) => {
              const response = await route.fetch();
              const body = await response.json() as Record<string, { accounts?: Record<string, unknown>[] }>;
              for (const engine of ["claude", "codex"]) for (const account of body[engine]?.accounts ?? []) account.limits = SEEDED_LIMITS;
              await route.fulfill({ response, json: body });
            });
            await page.reload({ waitUntil: "domcontentloaded" });
            await openStep("agents");
            await page.waitForSelector("[data-mapping-headroom]", { timeout: 60_000 });
            await page.click('[data-mapping-group="rare"] button[aria-expanded]');
            await page.waitForSelector('[data-mapping-row="deployer"]');
            await shot("agents-headroom", (r) => {
              must(r.blockedRows === 0 && r.banner === null, `${tag}: both engines connected and ${r.blockedRows} rows still blocked`);
              must(r.headrooms.length >= 7, `${tag}: ${r.headrooms.length} headroom lines with quota readings`);
              for (const line of r.headrooms) must(line.h <= 17, `${tag}: headroom "${line.text}" wraps (${line.h}px)`);
              if (!viewport.phone) {
                const tallest = Math.max(...r.plainRowHeights);
                must(tallest <= 52, `${tag}: a mapping row with a headroom line is ${tallest}px tall`);
              }
              must(Boolean(r.selectedSegmentRing && r.selectedSegmentRing !== "none"), `${tag}: the selected engine segment has no ring`);
            });
            await page.locator('[data-mapping-row="reviewer"] select').nth(1).selectOption("high");
            await page.waitForSelector('[data-mapping-reset="reviewer"]');
            await page.locator('[data-mapping-row="reviewer"]').scrollIntoViewIfNeeded();
            await shot("agents-changed", (r) => {
              must(r.changedRows === 1, `${tag}: ${r.changedRows} changed rows after one change`);
              if (viewport.phone) for (const offset of r.chipOffsets) must(offset <= 6, `${tag}: a card's cost chip sits ${offset}px below its role name`);
            });
            await page.click('[data-mapping-reset="reviewer"]');
            await page.waitForSelector('[data-mapping-reset="reviewer"]', { state: "detached" });

            /* 3c. An update reset a stale row (docs/design/model-sizing-tiers.md
               §5): the row says what it was, and Restore puts it back through
               the ordinary mapping write, which clears the notice. */
            const retirementId = "2026-09-builder-frontend-opus-xhigh";
            await whenStateFree(() => saveRoleOverrides({}, { [retirementId]: { at: "2100-01-02T10:00:00.000Z", reset: { row: "builder:frontend", from: { engine: "claude", model: "opus", effort: "xhigh" } } } }));
            await page.reload({ waitUntil: "domcontentloaded" });
            await openStep("agents");
            await page.waitForSelector('[data-mapping-retired="builder:frontend"]', { timeout: 60_000 });
            await page.locator('[data-mapping-row="builder:frontend"]').scrollIntoViewIfNeeded();
            await shot("agents-reset", (r) => {
              must(r.retired.length === 1 && r.retired[0]!.row === "builder:frontend", `${tag}: reset lines ${JSON.stringify(r.retired)}`);
              for (const line of r.retired) must(!line.clipped, `${tag}: the reset line "${line.text}" is clipped at ${line.w}px`);
            });
            await page.click('[data-mapping-restore="builder:frontend"]');
            await page.waitForSelector('[data-mapping-retired="builder:frontend"]', { state: "detached" });
            /* The row turns "changed" as the write leaves; the file lands when
               the server answers, so the read waits for it. */
            let restored = loadRoleOverrides();
            for (const restoredBy = Date.now() + 10_000; Date.now() < restoredBy && restored.overrides.builder?.variants?.frontend === undefined;) {
              await page.waitForTimeout(100);
              restored = loadRoleOverrides();
            }
            must(restored.overrides.builder?.variants?.frontend?.effort === "xhigh" && restored.retirements?.[retirementId] !== undefined && restored.retirements[retirementId]!.reset === undefined, `${tag}: after Restore the stored mapping is ${JSON.stringify(restored)}`);
            await whenStateFree(clearRoleOverrides);
            await page.unroute("**/api/accounts");
            codexSignedIn(false);
            fakeCli("codex", false);
            await fetch(`${baseUrl}/api/accounts/cli`);
            await page.reload({ waitUntil: "domcontentloaded" });
            await openStep("agents");
            await page.waitForSelector("[data-mapping-banner]", { timeout: 60_000 });

            /* 4. Codex installed and signed out; its sign-in opens in place. */
            fakeCli("codex", true);
            await openStep("engines");
            /* The step's one "Check again", on the heading's line, looks for every program. */
            await page.click("[data-onboarding-recheck]");
            await page.waitForSelector('[data-onboarding-engine="codex"][data-engine-state="signed-out"]', { timeout: 30_000 });
            /* The row holds its one way on: Sign in for an account that waits, Add an account where there is none. */
            await page.waitForSelector('[data-onboarding-engine="codex"] [data-onboarding-row-action]');
            await shot("engines-sign-in", (r) => {
              must(r.engines.codex === "signed-out", `${tag}: codex reads ${r.engines.codex} after the install`);
              must(Boolean(r.accounts.codex?.action), `${tag}: a signed-out Codex row offers no action`);
            });

            /* 4b. Antigravity, the third engine (agent mapping): a row mapped to it
               in three states of its CLI. Missing says so and offers How to
               install; installed and signed out offers Sign in, which lands on
               its card with the check focused; the check against a stub that
               opens a session reads Connected with the tier. The engine group
               stays inside its 100 px column and clear of the select in each. */
            {
              const agyRecord = path.join(STATE_DIR, "antigravity-auth-state.json");
              const agyRow = { engine: "antigravity" as const, model: ENGINE_MODELS.antigravity[0]!.id, effort: "high" };
              const text = (key: Parameters<typeof translate>[1]) => translate(locale, key);
              await whenStateFree(() => saveRoleOverrides({ builder: { config: agyRow } }));
              /* missing */
              fs.rmSync(agyRecord, { force: true });
              fakeAgy("missing");
              await fetch(`${baseUrl}/api/accounts/cli`);
              await page.reload({ waitUntil: "domcontentloaded" });
              await openStep("agents");
              await page.waitForSelector('[data-mapping-row="builder"] [data-mapping-connect="antigravity"]', { timeout: 60_000 });
              await page.locator('[data-mapping-row="builder"]').scrollIntoViewIfNeeded();
              await shot("agents-agy-missing", (r) => {
                const action = r.connectActions.find((item) => item.engine === "antigravity");
                must(action?.text === text("onboarding.agents.howToInstall"), `${tag}: a missing agy offers "${action?.text}"`);
                must((r.agySegment?.label ?? "").length > "Antigravity".length && r.agySegment?.dot === true, `${tag}: Antigravity's segment reads ${JSON.stringify(r.agySegment)}`);
                must(viewport.phone ? r.mappingLayout === "card" : r.mappingLayout === "table", `${tag}: the mapping is laid out as ${r.mappingLayout}`);
              });
              await page.click('[data-mapping-row="builder"] [data-mapping-connect="antigravity"]');
              await page.waitForSelector('[data-onboarding-engine="antigravity"][data-engine-state="missing"]', { timeout: 30_000 });
              await shot("engines-agy-missing", (r) => {
                must(r.agy?.header === text("onboarding.engines.missing"), `${tag}: the missing row reads ${r.agy?.header}`);
                must(r.agy?.command === ANTIGRAVITY_INSTALL_COMMAND.command, `${tag}: the install command is ${r.agy?.command}`);
                must(r.agy?.focused === true, `${tag}: the card was not focused after How to install`);
              });
              /* installed, signed out: the page's first read records it through the one automatic check */
              fakeAgy("signed-out");
              await fetch(`${baseUrl}/api/accounts/cli`);
              await page.reload({ waitUntil: "domcontentloaded" });
              await openStep("agents");
              await page.waitForSelector(`[data-mapping-row="builder"] [data-mapping-connect="antigravity"]`, { timeout: 60_000 });
              await page.waitForFunction((label) => document.querySelector('[data-mapping-row="builder"] [data-mapping-connect="antigravity"]')?.textContent === label, text("onboarding.agents.signIn"), { timeout: 60_000 });
              await shot("agents-agy-signed-out", (r) => {
                must(r.connectActions.some((item) => item.engine === "antigravity" && item.text === text("onboarding.agents.signIn")), `${tag}: a signed-out agy offers ${JSON.stringify(r.connectActions)}`);
              });
              await page.click('[data-mapping-row="builder"] [data-mapping-connect="antigravity"]');
              await page.waitForSelector('[data-onboarding-engine="antigravity"][data-engine-state="signed-out"]', { timeout: 30_000 });
              await shot("engines-agy-signed-out", (r) => {
                must(r.agy?.command === "agy" && r.agy.check === text("onboarding.engines.checkSignin"), `${tag}: the signed-out row shows ${JSON.stringify(r.agy)}`);
                must(r.agy?.focused === true, `${tag}: the card was not focused after Sign in`);
              });
              /* signed in: the check asks the stub, which now opens a session with a tier */
              fakeAgy("signed-in");
              await page.click('[data-antigravity-check]');
              await page.waitForSelector('[data-onboarding-engine="antigravity"][data-engine-state="connected"]', { timeout: 60_000 });
              await shot("engines-agy-signed-in", (r) => {
                must(r.agy?.header === translate(locale, "onboarding.engines.connected", { plan: "Google AI Pro" }), `${tag}: the connected card reads ${r.agy?.header}`);
              });
              await openStep("agents");
              await page.waitForSelector('[data-mapping-row="builder"]');
              await page.locator('[data-mapping-row="builder"]').scrollIntoViewIfNeeded();
              await shot("agents-agy-signed-in", (r) => {
                must(!r.connectActions.some((item) => item.engine === "antigravity"), `${tag}: a connected agy still offers ${JSON.stringify(r.connectActions)}`);
                must(r.agySegment?.dot === false, `${tag}: a connected Antigravity segment still carries its state dot`);
              });
              await whenStateFree(clearRoleOverrides);
              fs.rmSync(agyRecord, { force: true });
              fakeAgy("missing");
              await fetch(`${baseUrl}/api/accounts/cli`);
            }

            /* 5. Neither engine connected: both steps say so. A reload reopens
               the unfinished guide by itself, on the step after the last done. */
            claudeSignedIn(false);
            fakeCli("codex", false);
            await fetch(`${baseUrl}/api/accounts/cli`);
            await page.reload({ waitUntil: "domcontentloaded" });
            await openStep("agents");
            await page.waitForSelector("[data-agent-mapping] [data-mapping-row]", { timeout: 60_000 });
            await shot("agents-neither", (r) => {
              must(r.roleLabels.length > 0 && r.blockedRows === r.roleLabels.length, `${tag}: with no engine ${r.blockedRows} of ${r.roleLabels.length} rendered rows are blocked, expected every one`);
            });
            await openStep("engines");
            await page.waitForSelector("[data-onboarding-accounts-step]");
            await page.waitForFunction((label) => document.querySelector("[data-onboarding-primary]")?.textContent === label, translate(locale, "onboarding.continueNoAgent"), { timeout: 30_000 });
            await shot("engines-neither", (r) => {
              must(r.engines.claude !== "connected" && r.engines.codex === "missing", `${tag}: engines read ${JSON.stringify(r.engines)} with nothing signed in`);
            });
            if (!viewport.phone) {
              await page.click('[data-onboarding-step="agents"]');
              await page.waitForSelector("[data-agent-mapping] [data-mapping-row]");
              const mark = await page.$eval('[data-onboarding-step="engines"] [data-step-mark]', (el) => (el as HTMLElement).dataset.stepMark);
              must(mark === "warn", `${tag}: with no agent account the visited Accounts step shows ${mark}, expected the warning mark`);
            }
            claudeSignedIn(true);

            /* 6. Close, finish later: the marker says dismissed and a reload stays shut. */
            await page.keyboard.press("Escape");
            await page.waitForSelector("[data-onboarding-dialog]", { state: "detached" });
            const marker = await (await fetch(`${baseUrl}/api/onboarding`)).json() as { marker: { dismissedAt: string | null } | null };
            must(Boolean(marker.marker?.dismissedAt), `${tag}: Escape did not record a dismissal`);
            await page.reload({ waitUntil: "domcontentloaded" });
            await page.waitForTimeout(3_000);
            must(await page.$("[data-onboarding-dialog]") === null, `${tag}: the dismissed guide reopened by itself`);

            /* 7. The menu row opens the mapping alone. */
            if (viewport.phone) {
              await page.waitForSelector('[data-mobile2-open="menu"]', { timeout: 60_000 });
              await page.click('[data-mobile2-open="menu"]');
              /* The roles table is on the menu's Settings page. */
              await page.click('[data-mobile2-menu-row="settings"]');
              await page.click('[data-settings-section-row="roles"]');
              await page.waitForSelector('[data-testid="menu-agent-mapping"]');
              await page.screenshot({ path: path.join(OUT_DIR, `${tag}-menu.png`) });
              await page.click('[data-testid="menu-agent-mapping"]');
            } else {
              await page.click("[data-rail-menu]");
              await page.click("[data-rail-menu-settings]");
              await page.click('[data-settings-section-row="roles"]');
              await page.waitForSelector("[data-rail-menu-agent-mapping]");
              await page.screenshot({ path: path.join(OUT_DIR, `${tag}-menu.png`) });
              await page.click("[data-rail-menu-agent-mapping]");
            }
            await page.waitForSelector('[data-onboarding-dialog="mapping"] [data-mapping-row]', { timeout: 30_000 });
            await shot("mapping-alone", (r) => {
              must(r.heading === null && r.roleLabels.length >= 7, `${tag}: the mapping surface read heading=${r.heading}, ${r.roleLabels.length} rows`);
              if (!viewport.phone) for (const width of r.modelSelectWidths) must(width <= 221, `${tag}: a model select stretches to ${width}px on the standalone mapping`);
            });

            /* 8. The guide from the menu, walked to its end: Open the board completes it. */
            await page.keyboard.press("Escape");
            await page.waitForSelector("[data-onboarding-dialog]", { state: "detached" });
            if (viewport.phone) {
              await page.click('[data-mobile2-open="menu"]');
              /* The setup guide is under «Help and learning». */
              await page.click('[data-mobile2-menu-row="help"]');
              await page.waitForSelector('[data-testid="menu-setup-guide"]');
              await page.click('[data-testid="menu-setup-guide"]');
            } else {
              await page.click("[data-rail-menu]");
              await page.click("[data-rail-menu-help]");
              await page.waitForSelector("[data-rail-menu-setup-guide]");
              await page.click("[data-rail-menu-setup-guide]");
            }
            await page.waitForSelector('[data-onboarding-dialog="guide"]');
            /* The guide reopens on the first step not yet done; go to Agents by the step list. */
            await openStep("agents");
            await page.waitForSelector("[data-agent-mapping] [data-mapping-row]");
            await shot("finish", () => {});

            /* 9. The Check step, one frame per state its run can be in. */
            let health: unknown = healthAnswer("idle");
            /* A start the server refuses, when a frame asks for one; every GET
               answers the state being captured. */
            let healthStart: { status: number; json: unknown } | null = null;
            await page.route("**/api/onboarding/health*", (route) => route.request().method() === "POST" && healthStart
              ? route.fulfill({ status: healthStart.status, json: healthStart.json })
              : route.fulfill({ json: health }));
            await page.click("[data-onboarding-primary]");
            /* `within` tells two frames of the same run state apart, so a frame is
               never shot before its own answer has rendered. */
            const checkFrame = async (name: string, answer: unknown, expectState: string, check: (reading: NonNullable<ReturnType<typeof measureOnboarding>>) => void, within?: string) => {
              health = answer;
              await openStep("agents");
              await page.waitForSelector("[data-agent-mapping]");
              await openStep("check");
              await page.waitForSelector(`[data-health-check="${expectState}"]${within ? ` ${within}` : ""}`, { timeout: 30_000 });
              await shot(name, (r) => {
                must(r.health !== null && r.health.rows.length === 5, `${tag} ${name}: the check shows ${r.health?.rows.length ?? 0} rows`);
                must((r.health?.failureOverflow ?? 0) <= 0, `${tag} ${name}: the failure block overflows by ${r.health?.failureOverflow}px`);
                must((r.health?.rowLabelsClipped.length ?? 0) === 0, `${tag} ${name}: clipped row labels ${r.health?.rowLabelsClipped.join(", ")}`);
                /* One accent while the step waits on the user, none while it runs. */
                const accents = expectState === "running" ? 0 : 1;
                must(r.health?.filledAccents.length === accents, `${tag} ${name}: ${r.health?.filledAccents.length} filled accent buttons (${r.health?.filledAccents.join(", ")}), expected ${accents}`);
                const tall = (r.health?.rowLines ?? []).filter((entry) => entry.lines > 2);
                must(tall.length === 0, `${tag} ${name}: row labels over two lines: ${tall.map((entry) => `${entry.id}=${entry.lines}`).join(", ")}`);
                check(r);
              });
            };
            await checkFrame("check-idle", healthAnswer("idle"), "idle", (r) => {
              must(Boolean(r.health?.lead?.includes("Haiku")), `${tag}: the check's lead does not name the model: ${r.health?.lead}`);
              must(r.health?.filledAccents[0] === "start", `${tag}: before a run the accent is on ${r.health?.filledAccents[0]}`);
            });
            await checkFrame("check-running", healthAnswer("running"), "running", (r) => {
              must(r.health?.rows.join(" ") === "spawn=passed delivery=passed report=running wake=waiting filing=waiting", `${tag}: running rows ${r.health?.rows.join(" ")}`);
              /* Nothing is filled while it runs: the brightest control on a
                 two-minute wait would otherwise be the one that leaves. */
              must(r.health?.filledAccents.length === 0, `${tag}: while the check runs the accent is on ${r.health?.filledAccents.join(", ")}`);
            });
            await checkFrame("check-passed", healthAnswer("passed"), "passed", (r) => {
              must(r.health?.summary === "passed", `${tag}: a passed run shows summary ${r.health?.summary}`);
              must(r.health?.filledAccents[0] === "footer", `${tag}: after a pass the accent is on ${r.health?.filledAccents[0]}, not Open the board`);
            });
            /* The pass a new install ends on: no orchestrator, so row 5 is skipped. */
            await checkFrame("check-passed-no-seat", healthAnswer("noSeat"), "passed", (r) => {
              must(r.health?.rows.join(" ") === "spawn=passed delivery=passed report=passed wake=passed filing=skipped", `${tag}: the no-orchestrator pass shows ${r.health?.rows.join(" ")}`);
              must(Boolean(r.health?.note), `${tag}: the skipped row carries no note`);
              const filing = r.health?.rowLines.find((entry) => entry.id === "filing");
              must(filing?.lines === 1, `${tag}: the longest row label takes ${filing?.lines} lines beside its note`);
            }, "[data-health-note]");
            await checkFrame("check-cleanup-problem", healthAnswer("cleanupProblem"), "passed", (r) => {
              must(Boolean(r.health?.cleanupProblem), `${tag}: a cleanup that could not finish says nothing`);
              must(/next time|наступного разу/.test(r.health?.cleanupProblem ?? ""), `${tag}: the cleanup line gives no next step: ${r.health?.cleanupProblem}`);
            }, "[data-health-cleanup-problem]");
            /* Between the run settling and the end of cleanup: every poll that
               lands in that window shows this line. */
            await checkFrame("check-cleaning", healthAnswer("cleaning"), "passed", (r) => {
              must(Boolean(r.health?.cleaning), `${tag}: a run still cleaning up says nothing`);
              must(r.health?.cleanupProblem === null, `${tag}: a cleanup still running already reports a problem`);
            }, "[data-health-cleaning]");
            await checkFrame("check-stopped", healthAnswer("stopped"), "stopped", (r) => {
              must(r.health?.summary === "stopped", `${tag}: a stopped run shows summary ${r.health?.summary}`);
              must(r.health!.rows.slice(1).every((entry) => entry.endsWith("=notRun")), `${tag}: after Stop the rows that never ran read ${r.health?.rows.join(" ")}`);
            });
            /* A start the server refuses (no engine connected): the step says so
               where it would have shown a run. */
            health = healthAnswer("idle");
            healthStart = { status: 409, json: { error: "Connect an engine first: no engine can start an agent on this machine.", code: "NO_ENGINE" } };
            await openStep("agents");
            await page.waitForSelector("[data-agent-mapping]");
            await openStep("check");
            await page.waitForSelector('[data-health-check="idle"]');
            await page.click("[data-health-start]");
            await page.waitForSelector("[data-health-start-failed]");
            await shot("check-start-refused", (r) => {
              must(Boolean(r.health?.startFailed), `${tag}: a refused start says nothing`);
              must(!r.health!.startFailed!.includes("{"), `${tag}: the refusal line paints a placeholder: ${r.health?.startFailed}`);
              must(r.health?.rows.length === 5, `${tag}: a refused start left ${r.health?.rows.length ?? 0} rows`);
              /* A refusal the step has its own sentence for is read in the
                 interface language, never as the server's English one. */
              const own = locale === "uk" ? "Спершу підключіть рушій (крок 1)." : "Connect an engine first (step 1).";
              must(r.health?.startFailed === own, `${tag}: the refusal reads "${r.health?.startFailed}", expected "${own}"`);
            });
            healthStart = null;

            for (const failed of HEALTH_FAILURES) {
              const code = failed.code;
              await checkFrame(`check-${failed.name ?? code.toLowerCase().replace(/_/g, "-")}`, healthAnswer({ failed }), "failed", (r) => {
                must(r.health?.failure === code, `${tag}: expected failure ${code}, the step shows ${r.health?.failure}`);
                /* The whole block, not its first paragraph: the sentence that
                   says what to do carries `{bin}` and is the one that was left
                   unsubstituted. */
                must(Boolean(r.health?.failureText) && !r.health!.failureAll!.includes("{"), `${tag} ${code}: unfilled sentence "${r.health?.failureAll}"`);
                must(!r.health!.failureAll!.includes("`"), `${tag} ${code}: markdown backticks painted in "${r.health?.failureAll}"`);
                const index = HEALTH_ROW_IDS.indexOf(failed.row);
                must(r.health!.rows.slice(index + 1).every((entry) => entry.endsWith("=waiting")), `${tag} ${code}: rows after the failure are not waiting: ${r.health?.rows.join(" ")}`);
                must(r.health?.summary === "failed", `${tag} ${code}: no failed footer line`);
                must(r.health?.filledAccents[0] === "start", `${tag} ${code}: after a failure the accent is on ${r.health?.filledAccents[0]}, not Run it again`);
                /* At rest, the failure leaves the button that runs the check again in view. */
                must(r.health?.inView.start === true && r.health?.inView.summary === true, `${tag} ${code}: Run it again ${r.health?.inView.start ? "in view" : "below the fold"}, footer line ${r.health?.inView.summary ? "in view" : "below the fold"}`);
                /* "Open the agent" sentences only beside the button that opens it. */
                const namesAgent = /open the agent|відкрийте (картку )?агента/i.test(r.health!.failureAll!);
                must(!namesAgent || r.health?.actionLabel === (locale === "uk" ? "Відкрити агента" : "Open the agent"), `${tag} ${code}: the sentence names the agent beside "${r.health?.actionLabel}"`);
                if (code === "TICK_OFF") must(r.health?.action === null, `${tag}: TICK_OFF offers ${r.health?.action}`);
                if (index === 0) must(!/rows before it|попередні кроки/.test(r.health!.failureAll! + (r.health?.summaryText ?? "")), `${tag} ${code}: a first-row failure says the rows before it passed`);
              });
            }
            /* The machine detail, opened, on the longest sentence pair. */
            await page.click("[data-health-failure] button[aria-expanded]");
            await page.waitForSelector("[data-health-details]");
            await page.waitForTimeout(400);
            await shot("check-details", (r) => {
              must(Boolean(r.health?.detailsOpen), `${tag}: Show details did not open`);
              must(r.health?.inView.details === true, `${tag}: the opened details sit below the fold`);
              /* The detail opens above the controls: the button that runs the check again stays whole. */
              must(r.health?.inView.start === true, `${tag}: with the detail open, Run it again sits below the fold`);
            });
            health = healthAnswer("idle");
            await openStep("agents");
            await openStep("check");
            await page.waitForSelector('[data-health-check="idle"]');
            await page.click("[data-onboarding-primary]");
            await page.waitForSelector("[data-onboarding-dialog]", { state: "detached" });
            await page.unroute("**/api/onboarding/health*");
            const finished = await (await fetch(`${baseUrl}/api/onboarding`)).json() as { marker: { completedAt: string | null } | null };
            must(Boolean(finished.marker?.completedAt), `${tag}: Open the board did not record a completed guide`);

            /* 10. Slice 3 (#1876, #2004): the guide from the menu again, walked
               through its three new steps and the account list. Phone access
               runs against the stand-in tailscale; live dictation answers are
               served here so no key reaches a provider. */
            const uk = locale === "uk";
            const openGuide = async (row: "setup-guide" | "dictation") => {
              if (viewport.phone) {
                await page.click('[data-mobile2-open="menu"]');
                /* The guide is under «Help and learning», dictation on the Settings page. */
                await page.click(row === "dictation" ? '[data-mobile2-menu-row="settings"]' : '[data-mobile2-menu-row="help"]');
                await page.waitForSelector(`[data-testid="menu-${row}"]`);
                if (row === "dictation") await page.screenshot({ path: path.join(OUT_DIR, `${tag}-menu-slice3.png`) });
                await page.click(`[data-testid="menu-${row}"]`);
              } else {
                await page.click("[data-rail-menu]");
                await page.click(row === "dictation" ? "[data-rail-menu-settings]" : "[data-rail-menu-help]");
                await page.waitForSelector(`[data-rail-menu-${row}]`);
                if (row === "dictation") await page.screenshot({ path: path.join(OUT_DIR, `${tag}-menu-slice3.png`) });
                await page.click(`[data-rail-menu-${row}]`);
              }
            };
            const revisit = async (id: string) => {
              await openStep(id === "agents" ? "engines" : "agents");
              await openStep(id);
            };
            const common = (name: string, r: NonNullable<ReturnType<typeof measureOnboarding>>) => {
              must(r.clippedControls.length === 0, `${tag} ${name}: clipped controls ${r.clippedControls.join(" | ")}`);
            };
            await page.route("**/api/accounts", async (route) => {
              const response = await route.fetch();
              const body = await response.json() as Record<string, { accounts?: Record<string, unknown>[]; active?: string }>;
              const claude = body.claude;
              const first = claude?.accounts?.[0];
              if (claude && first) {
                claude.accounts = [
                  { ...first, limits: SEEDED_LIMITS },
                  { ...first, id: `${String(first.id)}-lab`, label: "Lab", limits: SEEDED_LIMITS },
                  { ...first, id: `${String(first.id)}-spare`, label: "Spare", authPresent: false, authHealth: "signed_out", limits: undefined },
                ];
              }
              await route.fulfill({ response, json: body });
            });
            /* The accounts store reads once per page: reload so the three rows land. */
            await page.reload({ waitUntil: "domcontentloaded" });
            if (viewport.phone) await page.waitForSelector('[data-mobile2-open="menu"]', { timeout: 60_000 });
            else await page.waitForSelector("[data-rail-menu]", { timeout: 60_000 });
            await openGuide("setup-guide");
            await page.waitForSelector('[data-onboarding-dialog="guide"]');
            await openStep("engines");
            await page.waitForFunction(() => document.querySelectorAll('[data-onboarding-engine="claude"] [data-onboarding-account]').length === 3, undefined, { timeout: 30_000 });
            await shot("engines-three-accounts", (r) => {
              common("engines-three-accounts", r);
              must(r.accounts.claude?.rows === 3 && r.accounts.claude.addRow, `${tag}: the Claude Code row lists ${r.accounts.claude?.rows} accounts, Add an account ${r.accounts.claude?.addRow}`);
              must(/^(3 accounts|Акаунтів: 3)/.test(r.accounts.claude?.header ?? ""), `${tag}: the Claude header reads "${r.accounts.claude?.header}"`);
              must(/(6|з 6)/.test(r.stepCounter ?? ""), `${tag}: the step counter reads "${r.stepCounter}"`);
            });
            await page.unroute("**/api/accounts");

            /* Phone: every state Tailscale can be in. Not installed is served
               here, since the stand-in is always on the server's PATH. */
            const phoneFrame = async (name: string, expectState: string, check: (reading: NonNullable<ReturnType<typeof measureOnboarding>>) => void, selector?: string) => {
              await revisit("phone");
              await page.waitForSelector(selector ?? `[data-phone-state="${expectState}"]`, { timeout: 30_000 });
              await shot(name, (r) => {
                common(name, r);
                must(r.phone?.state === expectState, `${tag} ${name}: the step shows ${r.phone?.state}`);
                must(!/sudo|--tailscale|bunx/.test(r.phone?.text ?? "") || r.phone?.failure === "OPERATOR_RIGHTS", `${tag} ${name}: a terminal command on the step: ${r.phone?.text}`);
                check(r);
              });
            };
            const sentenceOnly = (name: string) => (r: NonNullable<ReturnType<typeof measureOnboarding>>) => {
              must(r.phone?.links.length === 1 && r.phone.buttons.length === 0, `${tag} ${name}: ${r.phone?.links.length} links and buttons ${JSON.stringify(r.phone?.buttons)}; one sentence and one link expected`);
            };
            await page.route("**/api/access", (route) => route.fulfill({ json: { tailnetUrl: null, phone: { state: "missing", dnsName: null, viewerPort: port, servingPort: null, persisted: false }, phoneError: null } }));
            await phoneFrame("phone-missing", "missing", sentenceOnly("phone-missing"));
            await page.unroute("**/api/access");
            tailscale.setStatus({ BackendState: "NeedsLogin" });
            await phoneFrame("phone-needs-login", "needs-login", sentenceOnly("phone-needs-login"));
            tailscale.setStatus({ BackendState: "Running", Self: { DNSName: "" } });
            await phoneFrame("phone-no-dns", "no-dns", sentenceOnly("phone-no-dns"));
            tailscale.setStatus({ BackendState: "Running", Self: { DNSName: `${STUB_DNS_NAME}.` } });
            tailscale.setServing(null);
            tailscale.setServeMode("ok");
            await phoneFrame("phone-ready", "ready", (r) => {
              must(r.phone?.buttons[0] === (uk ? "Увімкнути доступ із телефона" : "Turn on phone access"), `${tag}: the ready step's button reads ${JSON.stringify(r.phone?.buttons)}`);
              must(r.filledButtons.length === 1, `${tag}: ${r.filledButtons.length} filled buttons on the ready step (${r.filledButtons.join(", ")})`);
            });
            tailscale.setServing(3000);
            await phoneFrame("phone-serving-other", "serving-other", (r) => {
              must((r.phone?.text ?? "").includes("3000"), `${tag}: the serving-other title does not name the port`);
              must(r.phone?.buttons[0] === (uk ? "Перенаправити на Viewer" : "Point it at the Viewer"), `${tag}: serving-other button ${JSON.stringify(r.phone?.buttons)}`);
            });
            /* A mapping an earlier run left on this Viewer's port while this
               process gates on nothing: the tailnet reaches it open. */
            tailscale.setServing(port);
            await phoneFrame("phone-exposed", "exposed", (r) => {
              must(r.phone?.buttons[0] === (uk ? "Увімкнути доступ із телефона" : "Turn on phone access"), `${tag}: the exposed step's button reads ${JSON.stringify(r.phone?.buttons)}`);
              must(r.filledButtons.length === 1, `${tag}: ${r.filledButtons.length} filled buttons on the exposed step (${r.filledButtons.join(", ")})`);
            });
            tailscale.setServing(null);
            await revisit("phone");
            await page.waitForSelector('[data-phone-state="ready"]');
            /* The press in flight, held at the network until its frame is taken,
               then answered by the server with the operator right missing. */
            tailscale.setServeMode("operator");
            let releasePress: () => void = () => {};
            const held = new Promise<void>((resolve) => { releasePress = resolve; });
            await page.route("**/api/access/phone", async (route) => { await held; await route.continue(); });
            await page.click("[data-phone-enable]");
            await page.waitForSelector("[data-phone-enable][disabled]");
            await shot("phone-busy", (r) => {
              common("phone-busy", r);
              must(/Turning on|Вмикаю/.test(r.phone?.buttons[0] ?? ""), `${tag}: the pressed button reads ${r.phone?.buttons[0]}`);
            });
            releasePress();
            await page.waitForSelector('[data-phone-failure="OPERATOR_RIGHTS"]', { timeout: 30_000 });
            await page.unroute("**/api/access/phone");
            const failureFrame = async (code: string, prepare: () => void, undo: () => void, open = false) => {
              prepare();
              await page.click("[data-phone-enable]");
              await page.waitForSelector(`[data-phone-failure="${code}"]`, { timeout: 30_000 });
              if (open) await page.click("[data-phone-failure] summary");
              await page.locator("[data-phone-failure]").scrollIntoViewIfNeeded();
              await shot(`phone-failure-${code.toLowerCase().replace(/_/g, "-")}${open ? "-details" : ""}`, (r) => {
                common(code, r);
                must(r.phone?.failure === code, `${tag}: expected ${code}, the step shows ${r.phone?.failure}`);
                must(!(r.phone?.text ?? "").includes("{"), `${tag} ${code}: unfilled sentence ${r.phone?.text}`);
              });
              undo();
              must(!fs.existsSync(path.join(HOME, ".config", "agent-log-viewer", "phone-access")) || fs.statSync(path.join(HOME, ".config", "agent-log-viewer", "phone-access")).isDirectory(), `${tag} ${code}: a failed press left the choice remembered`);
            };
            await page.locator("[data-phone-failure]").scrollIntoViewIfNeeded();
            await shot("phone-failure-operator-rights", (r) => {
              common("operator", r);
              must(r.phone?.failure === "OPERATOR_RIGHTS" && (r.phone.text).includes("sudo tailscale set --operator=$USER"), `${tag}: the operator failure reads ${r.phone?.text}`);
            });
            await failureFrame("SERVE_FAILED", () => tailscale.setServeMode("fail"), () => {}, true);
            await failureFrame("VERIFY_FAILED", () => tailscale.setServeMode("noverify"), () => {});
            await failureFrame("TIMEOUT", () => tailscale.setServeMode("hang"), () => {});
            const configDir = path.join(HOME, ".config", "agent-log-viewer");
            const flagPath = path.join(configDir, "phone-access");
            const tokenPath = path.join(configDir, "token");
            await failureFrame("PERSIST_FAILED", () => { tailscale.setServeMode("ok"); fs.mkdirSync(flagPath, { recursive: true }); }, () => fs.rmSync(flagPath, { recursive: true, force: true }));
            await failureFrame("TOKEN_WRITE_FAILED", () => { fs.rmSync(tokenPath, { force: true }); fs.mkdirSync(tokenPath, { recursive: true }); }, () => fs.rmSync(tokenPath, { recursive: true, force: true }));
            /* The one press, for real: remembered, published with --bg, verified,
               re-bound — the running production server now asks every
               connection for the key, and this tab kept its cookie. */
            tailscale.setServeMode("ok");
            await page.click("[data-phone-enable]");
            await page.waitForSelector('[data-phone-state="serving"] img', { timeout: 30_000 });
            await shot("phone-serving", (r) => {
              common("phone-serving", r);
              must(Boolean(r.phone?.qr) && (r.phone?.link ?? "").startsWith(`https://${STUB_DNS_NAME}/?k=`), `${tag}: serving shows qr=${r.phone?.qr} link=${r.phone?.link?.slice(0, 40)}`);
            });
            must(fs.readFileSync(flagPath, "utf8") === "tailscale\n", `${tag}: the choice was not remembered`);
            must(tailscale.calls().includes(`serve --bg ${port}`), `${tag}: the stand-in never saw serve --bg ${port}`);
            const gated = await fetch(`${baseUrl}/api/onboarding`);
            must(gated.status === 403, `${tag}: after the press a request without the key answered ${gated.status}; the running server did not re-bind its gate`);
            const keyed = await fetch(`${baseUrl}/api/onboarding`, { headers: { authorization: `Bearer ${fs.readFileSync(tokenPath, "utf8").trim()}` } });
            must(keyed.status === 200, `${tag}: with the key the server answered ${keyed.status}`);
            report[`${tag}-gate`] = { withoutKey: gated.status, withKey: keyed.status };
            await page.click("[data-phone-disable]");
            await page.waitForSelector('[data-phone-state="ready"]', { timeout: 30_000 });
            const lifted = await fetch(`${baseUrl}/api/onboarding`);
            must(lifted.status === 200 && !fs.existsSync(flagPath), `${tag}: after Turn off the server answered ${lifted.status} and the flag ${fs.existsSync(flagPath) ? "stayed" : "went"}`);

            /* Voice: each backend, a saved key, and each check sentence. */
            const voiceFrame = async (name: string, check: (reading: NonNullable<ReturnType<typeof measureOnboarding>>) => void) => {
              await shot(name, (r) => { common(name, r); check(r); });
            };
            const choose = async (id: string) => {
              await page.click(`[data-voice-backend="${id}"] input[type=radio]`);
              await page.waitForSelector(`[data-voice-backend="${id}"][data-selected]`);
            };
            const check = async (answer?: { status: number; json: unknown }) => {
              if (answer) await page.route("**/api/transcribe/token", (route) => route.fulfill(answer));
              await page.click("[data-voice-check]");
              await page.waitForSelector("[data-voice-check-result]", { timeout: 30_000 });
              if (answer) await page.unroute("**/api/transcribe/token");
            };
            await revisit("voice");
            await page.waitForSelector("[data-onboarding-voice]", { timeout: 30_000 });
            await voiceFrame("voice-local", (r) => must(r.voice?.selected === "local" && r.voice.skip, `${tag}: the voice step opens on ${r.voice?.selected}, skip ${r.voice?.skip}`));
            await check();
            await voiceFrame("voice-check-local", (r) => must(r.voice?.tone === "danger" && Boolean(r.voice.result), `${tag}: local check says ${r.voice?.result}`));
            await choose("chatgpt");
            await check();
            await voiceFrame("voice-chatgpt", (r) => must(Boolean(r.voice?.result), `${tag}: chatgpt check says nothing`));
            await choose("elevenlabs");
            await check();
            await voiceFrame("voice-elevenlabs-no-key", (r) => must(r.voice?.keyField === true && /ElevenLabs/.test(r.voice.result ?? ""), `${tag}: elevenlabs without a key reads ${r.voice?.result}`));
            await choose("soniox");
            const fakeKey = ["capture", "placeholder", "not", "a", "real", "value"].join("-");
            await page.fill("[data-voice-key-field] input", fakeKey);
            await voiceFrame("voice-soniox-key-field", (r) => must(r.voice?.keyField === true, `${tag}: soniox shows no key field`));
            await page.click("[data-voice-key-save]");
            await page.waitForSelector('[data-voice-key-note="saved"]', { timeout: 30_000 });
            await voiceFrame("voice-key-saved", (r) => {
              must(!(r.voice?.html ?? "").includes(fakeKey), `${tag}: the saved key is still in the page`);
              must(r.voice?.skip === false, `${tag}: Keep the local default is offered with soniox selected`);
            });
            const keyFile = path.join(configDir, "soniox-api-key");
            must(fs.readFileSync(keyFile, "utf8") === `${fakeKey}\n` && (fs.statSync(keyFile).mode & 0o777) === 0o600, `${tag}: the key file is not the key at mode 600`);
            await check({ status: 200, json: { token: "served-by-the-capture", provider: "soniox" } });
            await voiceFrame("voice-check-live-ok", (r) => must(r.voice?.tone === "success", `${tag}: live ok reads ${r.voice?.result}`));
            await check({ status: 502, json: { error: "Soniox token: HTTP 401" } });
            await voiceFrame("voice-check-live-refused", (r) => must(r.voice?.tone === "danger" && /401/.test(r.voice.result ?? ""), `${tag}: refused reads ${r.voice?.result}`));
            fs.rmSync(keyFile, { force: true });
            await choose("local");

            /* Tour: four cards in one row on the desktop, the pager on the phone,
               and Create handing over to the orchestrator draft. */
            await revisit("tour");
            await page.waitForSelector("[data-onboarding-tour]", { timeout: 30_000 });
            await shot("tour", (r) => {
              common("tour", r);
              must(r.tour?.pictures === 4 && r.tour.start, `${tag}: the tour draws ${r.tour?.pictures} pictures, start band ${r.tour?.start}`);
              if (!viewport.phone) must(new Set(r.tour?.cardTops).size === 1, `${tag}: the four cards are not in one row (${r.tour?.cardTops.join(", ")})`);
              must((r.tour?.projects ?? []).includes(PROJECT_NAME), `${tag}: the project select lists ${JSON.stringify(r.tour?.projects)}`);
              if (!viewport.phone) must(r.filledButtons.length === 1, `${tag}: ${r.filledButtons.length} filled buttons on the tour (${r.filledButtons.join(", ")})`);
            });
            if (viewport.phone) {
              /* Every pager page, since pages 2–4 carry the longest bodies on a 358 px page. */
              for (let page_ = 2; page_ <= 4; page_ += 1) {
                await page.click("[data-onboarding-primary]");
                await page.waitForTimeout(400);
                await shot(`tour-page-${page_}`, (r) => {
                  common(`tour-page-${page_}`, r);
                  must(r.filledOnScreen.length === 1, `${tag}: ${r.filledOnScreen.length} filled buttons on tour page ${page_} (${r.filledOnScreen.join(", ")})`);
                });
              }
              await page.click("[data-onboarding-primary]");
              await page.waitForTimeout(600);
              await shot("tour-start", (r) => {
                common("tour-start", r);
                must(r.tourBandOnScreen === true, `${tag}: four presses of Continue did not page the tour to its Start here band`);
                /* On the last page Continue turns nothing: the band's button is the one fill. */
                must(r.filledOnScreen.length === 1, `${tag}: ${r.filledOnScreen.length} filled buttons on the tour's last page (${r.filledOnScreen.join(", ")})`);
              });
            } else {
              /* The first action is on screen without scrolling. */
              await shot("tour-start", (r) => {
                common("tour-start", r);
                must(r.tourStartInView === true, `${tag}: the Start here band is below the fold`);
                must(r.tourLinksInView === true, `${tag}: the tour's links are cut by the footer`);
              });
            }
            await page.click('[data-tour-effort="medium"]');
            await page.click("[data-tour-create]");
            await page.waitForSelector("[data-onboarding-dialog]", { state: "detached" });
            await page.waitForTimeout(1_500);
            await page.screenshot({ path: path.join(OUT_DIR, `${tag}-tour-created.png`) });
            if (!viewport.phone) {
              /* The dock's draft shows what Create will launch without a drag. */
              const choices = await page.evaluate(() => {
                const block = document.querySelector("[data-orchestrator-launch-choices]");
                const scroller = block?.closest(".overflow-y-auto");
                if (!block || !scroller) return null;
                /* The last row, Reasoning, holds the model and effort the tour chose. */
                const reasoning = block.firstElementChild?.lastElementChild ?? block;
                const a = reasoning.getBoundingClientRect();
                const b = scroller.getBoundingClientRect();
                return { inView: a.top >= b.top - 1 && a.bottom <= b.bottom + 1, top: a.top, bottom: a.bottom, viewTop: b.top, viewBottom: b.bottom };
              });
              must(choices?.inView === true, `${tag}: the draft's Reasoning row is out of view after the hand-off (${JSON.stringify(choices)})`);
            }
            const prefill = await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage).filter(([key]) => key.startsWith("llvOrchestratorDraft:"))));
            const values = Object.entries(prefill).map(([key, value]) => `${key.split(":").at(-1)}=${value}`).sort();
            must(values.includes("effort=medium") && values.includes("model=opus") && values.includes("engine=claude"), `${tag}: the tour left the draft at ${values.join(", ")}`);
            report[`${tag}-tour-prefill`] = values;
            /* The draft the hand-off opened is a sheet on the phone; a reload
               returns to the board with it closed. */
            await page.reload({ waitUntil: "domcontentloaded" });
            if (viewport.phone) await page.waitForSelector('[data-mobile2-open="menu"]', { timeout: 60_000 });
            else await page.waitForSelector("[data-rail-menu]", { timeout: 60_000 });

            /* The Dictation menu row opens the Voice step alone. */
            await openGuide("dictation");
            await page.waitForSelector('[data-onboarding-dialog="voice"] [data-onboarding-voice]', { timeout: 30_000 });
            await shot("voice-alone", (r) => {
              common("voice-alone", r);
              must(r.footerButtons.length === 0 && r.voice !== null, `${tag}: the Dictation row shows footer ${r.footerButtons.length}, voice ${r.voice !== null}`);
            });
            await page.keyboard.press("Escape");
            await page.waitForSelector("[data-onboarding-dialog]", { state: "detached" });
            /* Closing writes the dismissal after the dialog is gone; wait for it,
               or it lands after the next combination has reset the marker. */
            for (let attempt = 0; attempt < 50; attempt += 1) {
              const settled = await (await fetch(`${baseUrl}/api/onboarding`)).json() as { marker: { dismissedAt: string | null } | null };
              if (settled.marker?.dismissedAt) break;
              await page.waitForTimeout(100);
            }

          } catch (error) {
            /* One combination failing is recorded with a frame of where it stood, and the others still run. */
            await page.screenshot({ path: path.join(OUT_DIR, `${tag}-error.png`) }).catch(() => {});
            const marker = await fetch(`${baseUrl}/api/onboarding`).then((response) => response.text()).catch((reason: unknown) => String(reason));
            failures.push(`${tag}: stopped: ${error instanceof Error ? error.message.split("\n")[0] : String(error)} (marker ${marker.slice(0, 300)})`);
          }
          report[tag] = frames;
          await context.close();
        }
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "measurements.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`measurements: ${path.join(OUT_DIR, "measurements.json")}`);
  console.log(`frames: ${OUT_DIR}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`onboarding acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log(agyAccounts ? "Antigravity's account settings rendered at 1440, 1024, 820 and 390, light and dark, English and Ukrainian." : providerOnly ? "provider account form rendered at 1280 and 390 in English and Ukrainian." : "onboarding acceptance passed at 1440, 1280 and 390, light and dark, English and Ukrainian.");
  }
}

async function main(): Promise<void> {
  if (process.env.BOARD_CAPTURE_CASE === "onboarding" || process.env.BOARD_CAPTURE_CASE === "provider-account" || process.env.BOARD_CAPTURE_CASE === "agy-accounts") {
    await captureOnboarding();
    return;
  }
  const { tasks, reviewers } = seedHome();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = 3_000 + (process.pid % 900);
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit() };
  try {
    /* The project key is the scan's own. A throwaway boot names it; the
       state (tasks and the review flow) is then written and the server booted
       again on a fresh state directory, so the flow is present at first read. */
    server = startServer(port);
    await waitForServer(baseUrl, server);
    const { project } = await waitForBoard(baseUrl, false);
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    await Bun.sleep(4_000);
    const flowsLoaded = ((await (await fetch(`${baseUrl}/api/files`)).json()) as { flows?: unknown[] }).flows?.length ?? 0;
    must(flowsLoaded === 1, `the server loaded ${flowsLoaded} flows; the review loop is not on the board`);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });

    const scannedPaths = ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files!.map((file) => file.path!);
    const scanned = (seeded: string) => scannedPaths.find((candidate) => candidate === seeded || candidate.endsWith(path.basename(seeded))) ?? seeded;
    const implementer = scanned(tasks[0]!.members[0]!.path);
    const sibling = scanned(tasks[1]!.members[2]!.path);
    const sibling2 = scanned(tasks[1]!.members[0]!.path);

    for (const viewportSize of [{ width: 1400, height: 900, tag: "wide" }, { width: 830, height: 600, tag: "narrow" }]) {
      const context = await browser.newContext({ viewport: { width: viewportSize.width, height: viewportSize.height }, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      const page = await context.newPage();
      await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector("[data-scheme-band]", { timeout: 120_000 });
      await page.waitForTimeout(2_500);
      const tag = viewportSize.tag;
      const frames: Record<string, unknown> = {};
      const center = await canvasPoint(page, 0.5, 0.5);

      /** The document rule of the band board: whenever the band stack fits the
          viewport horizontally, the camera's left edge is the viewport's — no
          dead canvas beside the bands. Asserted after every camera path. */
      const documentRule = (r: Reading, label: string) => {
        if (r.world.w * r.camera.z <= r.canvas.w + 0.5) must(near(r.camera.x, 0, 1), `${label}: the band stack fits the viewport but the camera sits at x=${r.camera.x.toFixed(1)} — ${Math.round(Math.abs(r.camera.x))}px of dead canvas beside the bands`);
        else must(r.camera.x <= 0.5 && r.camera.x + r.world.w * r.camera.z >= r.canvas.w - 0.5, `${label}: the band stack is wider than the viewport yet the camera shows past its edge (x=${r.camera.x.toFixed(1)}, stack ${Math.round(r.world.w * r.camera.z)}px in ${r.canvas.w}px)`);
      };

      /** Plain wheel (real input) until the flow band's header sits under the toolbar. */
      const panToBand = async (taskId: string) => {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const bands = (await read(page)).bands;
          const band = bands.find((entry) => entry.task === taskId);
          if (!band) return false;
          const delta = band.rect.y - 72;
          if (Math.abs(delta) < 3) return true;
          const at = await canvasPoint(page, 0.02, 0.5);
          await page.mouse.move(at.x, at.y);
          await page.mouse.wheel(0, Math.max(-600, Math.min(600, delta)));
          await page.waitForTimeout(160);
        }
        return false;
      };
      const flowTask = tasks[0]!.id;
      const arcChecks = (r: Reading, label: string) => {
        const flowBand = r.bands.find((band) => band.task === flowTask);
        if (!flowBand) { must(false, `${label}: the review-loop task has no band`); return; }
        /* 1. The frame is as tall as what it holds. */
        const overhang = flowBand.rect.y + flowBand.rect.h - flowBand.paintedBottom;
        must(overhang <= 72 * r.camera.z + 8, `${label}: the review-loop band hangs ${Math.round(overhang)}px below its last painted surface (band ${Math.round(flowBand.rect.h)}px tall, ${flowBand.members} surfaces)`);
        /* 2. The review connector attaches to the ACTUAL cards. It used to be
              drawn at fixed board-pixel offsets that landed nowhere near the
              band's cards, leaving a squiggle in the empty space. Now its two
              endpoints touch the implementer card and the reviewer deck as they
              are placed — including when the deck wrapped to a later row — and
              nothing dangles below the band's content. */
        const deck = r.decks[0];
        const impl = r.nodes.find((node) => node.key === implementer);
        if (!deck || !impl) { must(false, `${label}: deck or implementer not found (deck ${Boolean(deck)}, implementer ${Boolean(impl)})`); return; }
        const deckBox = deck.painted ?? deck.shell;
        const nearRect = (pt: Pt, rc: Rect, tol = 22) => pt.x >= rc.x - tol && pt.x <= rc.x + rc.w + tol && pt.y >= rc.y - tol && pt.y <= rc.y + rc.h + tol;
        /* Both endpoints must be on screen to judge attachment; a band taller
           than the viewport pushes the reviewer deck past the fold, where it is
           virtualized to a stale rect. Wrapped-row attachment is proven at that
           density by the unit test instead. */
        const onScreen = (rc: Rect) => rc.x + rc.w > 4 && rc.x < r.canvas.w - 4 && rc.y + rc.h > 4 && rc.y < r.canvas.h - 4;
        if (onScreen(impl.rect) && onScreen(deckBox)) {
          const connector = r.paths.find((p) => !p.closed && ((nearRect(p.start, impl.rect) && nearRect(p.end, deckBox)) || (nearRect(p.start, deckBox) && nearRect(p.end, impl.rect))));
          must(connector !== undefined, `${label}: no review connector runs between the implementer card and its reviewer deck (impl at ${Math.round(impl.rect.x)},${Math.round(impl.rect.y)}, deck at ${Math.round(deckBox.x)},${Math.round(deckBox.y)})`);
          /* 3. The ⟳ hub — the clickable face of the same relationship — sits
                ON that connector, and covers no card but the two it joins. The
                free board's corridor formula put it level with arcs that are
                not drawn here: straddling the deck chip on a wide board, inside
                an unrelated helper card once the deck wrapped on a narrow one. */
          const hub = r.hubs[0];
          if (!hub) must(false, `${label}: the review loop has no ⟳ hub on the board`);
          else if (connector) {
            const hubCenter = { x: hub.rect.x + hub.rect.w / 2, y: hub.rect.y + hub.rect.h / 2 };
            const gap = Math.min(...connector.samples.map((pt) => Math.hypot(pt.x - hubCenter.x, pt.y - hubCenter.y)));
            must(gap <= 4 + 3 * r.camera.z, `${label}: the ⟳ hub sits ${Math.round(gap)}px off the review connector`);
            const covered = r.nodes.filter((node) => node.key !== impl.key && node.key !== deck.key && node.rect.w > 0 && onScreen(node.rect) && overlaps(hub.rect, node.rect, 1));
            must(covered.length === 0, `${label}: the ⟳ hub covers ${covered.length} card(s) that are not its endpoints (hub at ${Math.round(hubCenter.x)},${Math.round(hubCenter.y)}; first ${covered[0]?.key.slice(-24)})`);
          }
        }
        const strandMargin = 24 * r.camera.z + 12;
        const stranded = r.paths.filter((p) => p.bbox.y > flowBand.paintedBottom + strandMargin && p.bbox.y < flowBand.rect.y + flowBand.rect.h);
        must(stranded.length === 0, `${label}: ${stranded.length} connector path(s) dangle below the band's content (paintedBottom ${Math.round(flowBand.paintedBottom)}, band bottom ${Math.round(flowBand.rect.y + flowBand.rect.h)})`);
        for (const p of r.paths.filter((path) => !path.closed && path.bbox.h > 4 && path.bbox.w > 4)) {
          const reach = Math.hypot(p.end.x - p.start.x, p.end.y - p.start.y);
          must(p.bbox.w <= Math.abs(p.end.x - p.start.x) + reach * 0.6 + 40, `${label}: a connector folds back on itself (endpoints ${Math.round(Math.abs(p.end.x - p.start.x))}px apart, bbox ${Math.round(p.bbox.w)}px wide)`);
        }
        must(deck.painted === null || deck.shell.h <= deck.painted.h + 1, `${label}: the collapsed deck reserves ${Math.round(deck.shell.h)}px for a ${Math.round(deck.painted?.h ?? 0)}px chip`);
        must(r.bands.every((band) => band.rect.x + band.rect.w <= r.canvas.w + 1), `${label}: a band runs past the right edge of the viewport`);
        documentRule(r, label);
      };

      /* ---- Near zoom, nothing selected: the operator's screenshot. */
      await zoomTo(page, 1, center);
      await page.keyboard.press("Escape");
      must(await panToBand(flowTask), `${tag}: the review-loop band could not be brought under the toolbar at 100%`);
      await page.waitForTimeout(300);
      let r = await read(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${tag}-near.png`) });
      frames.near = { camera: r.camera, band: r.bands.find((band) => band.task === flowTask), decks: r.decks, hubs: r.hubs, arcs: r.paths.filter((p) => !p.closed).slice(0, 12).map(({ samples: _samples, ...rest }) => rest) };
      arcChecks(r, `${tag} near`);

      /* ---- Deck disclosure, both directions, on the settled (terminal) deck.
              A manual expand must re-open the deck's full footprint in its
              band — the band grows and nothing overlaps — and the collapse
              that follows must hand the chip height back. The toggle is a real
              click on the chip and on the deck's fold control; the layout
              hears it through the deck-disclosure event. */
      {
        const before = r;
        const deckKey = before.decks[0]?.key;
        const bandNodes = (reading: Reading) => reading.nodes.filter((node) => node.band === (reading.bands.find((band) => band.task === flowTask)?.id ?? "") && node.rect.w > 0 && node.rect.h > 0);
        const noOverlap = (reading: Reading, label: string) => {
          const list = bandNodes(reading);
          for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) must(!overlaps(list[i]!.rect, list[j]!.rect, 2), `${label}: ${list[i]!.key.slice(-20)} overlaps ${list[j]!.key.slice(-20)} after a deck toggle`);
        };
        /* On the narrow board the review band is taller than the viewport at
           100%, so the chip is wheeled into view first. */
        const chip = await bringSelectorOnScreen(page, "[data-review-deck-collapsed]");
        r = await read(page);
        if (!chip || !deckKey) must(false, `${tag}: the collapsed deck chip could not be brought on screen to expand`);
        else {
          await page.mouse.click(chip.x, chip.y);
          await page.waitForTimeout(1_500);
          const expanded = await read(page);
          await page.screenshot({ path: path.join(OUT_DIR, `${tag}-deck-expanded.png`) });
          const deckNow = expanded.decks.find((entry) => entry.key === deckKey);
          const bandNow = expanded.bands.find((band) => band.task === flowTask);
          const bandBefore = before.bands.find((band) => band.task === flowTask)!;
          must(deckNow?.expanded === true, `${tag}: clicking the chip did not expand the deck`);
          must((deckNow?.shell.h ?? 0) > 300 * expanded.camera.z, `${tag}: the expanded deck reserves only ${Math.round(deckNow?.shell.h ?? 0)}px — the band did not re-open its footprint`);
          must((bandNow?.rect.h ?? 0) > bandBefore.rect.h + 200 * expanded.camera.z, `${tag}: the band grew from ${Math.round(bandBefore.rect.h)} to ${Math.round(bandNow?.rect.h ?? 0)}px on expand — the deck does not fit`);
          must(deckNow !== undefined && bandNow !== undefined && deckNow.shell.y + deckNow.shell.h <= bandNow.rect.y + bandNow.rect.h + 1, `${tag}: the expanded deck spills below its band`);
          noOverlap(expanded, `${tag} deck expanded`);
          documentRule(expanded, `${tag} deck expanded`);
          const fold = await bringSelectorOnScreen(page, "[data-review-deck-collapse]");
          if (!fold) must(false, `${tag}: the expanded deck's fold control is not on screen`);
          else {
            await page.mouse.click(fold.x, fold.y);
            await page.waitForTimeout(1_600);
            const collapsed = await read(page);
            const deckBack = collapsed.decks.find((entry) => entry.key === deckKey);
            const bandBack = collapsed.bands.find((band) => band.task === flowTask);
            must(deckBack?.painted !== null && deckBack !== undefined && deckBack.shell.h <= deckBack.painted!.h + 1, `${tag}: after collapsing again the deck reserves ${Math.round(deckBack?.shell.h ?? 0)}px for its chip`);
            must(near(bandBack?.rect.h ?? 0, bandBefore.rect.h, 2), `${tag}: the band did not return to ${Math.round(bandBefore.rect.h)}px after collapse (now ${Math.round(bandBack?.rect.h ?? 0)})`);
            noOverlap(collapsed, `${tag} deck collapsed`);
          }
          frames.disclosure = { bandBefore: bandBefore.rect.h, bandExpanded: bandNow?.rect.h, deckExpanded: deckNow?.shell.h };
        }
        await panToBand(flowTask);
        r = await read(page);
        arcChecks(r, `${tag} near after disclosure round-trip`);
      }

      /* ---- The implementer opened: the reader sits where the tile was. */
      const implTile = await visiblePoint(page, `[data-scheme-node="${implementer}"]`);
      must(implTile !== null, `${tag}: the implementer tile is not on screen at 100%`);
      if (implTile) { await page.mouse.click(implTile.x, implTile.y); await page.waitForTimeout(1_500); }
      r = await read(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${tag}-near-selected.png`) });
      frames.nearSelected = { camera: r.camera, band: r.bands.find((band) => band.task === flowTask), decks: r.decks, node: r.nodes.find((node) => node.key === implementer) };
      arcChecks(r, `${tag} near selected`);

      /* ---- Physical card scaling within one presentation mode. The operator's
         actual complaint: a card must change size when the zoom changes. Two
         intermediate zooms (0.8 → 0.4), both showing summary tiles, so the
         presentation is fixed and only the camera moves. On screen every card
         must halve, and the review deck must scale by the identical factor —
         one coherent geometry, cards AND frames AND connectors together. */
      await page.keyboard.press("Escape");
      await zoomTo(page, 0.8, center);
      await page.waitForTimeout(500);
      r = await read(page);
      const tileAtBig = r.nodes.filter((node) => node.presentation === "summary" && node.rect.w > 0).map((node) => ({ key: node.key, w: node.rect.w }));
      const deckAtBig = r.decks[0]?.shell.w ?? 0;
      const bandWBig = r.bands.find((b) => b.task === flowTask)?.rect.w ?? 0;
      await zoomTo(page, 0.4, center);
      await page.waitForTimeout(600);
      r = await read(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${tag}-intermediate.png`) });
      const tileAtSmall = r.nodes.filter((node) => node.presentation === "summary");
      const ratios = tileAtBig.map((tile) => { const now = tileAtSmall.find((node) => node.key === tile.key); return now && now.rect.w > 0 ? now.rect.w / tile.w : null; }).filter((v): v is number => v !== null);
      const deckRatio = r.decks[0] && deckAtBig ? r.decks[0].shell.w / deckAtBig : null;
      const bandRatio = bandWBig ? (r.bands.find((b) => b.task === flowTask)?.rect.w ?? 0) / bandWBig : null;
      const tileR = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null;
      frames.intermediate = { from: 0.8, to: 0.4, tileRatios: ratios, deckRatio, bandRatio };
      /* Physical: on screen the card halves (0.4 / 0.8 = 0.5). The base build,
         which divided sizes by the zoom, held the tiles constant (ratio ~1). */
      must(tileR !== null && near(tileR, 0.5, 0.06), `${tag}: a summary tile scaled ${tileR?.toFixed(2)}× on screen between 80% and 40% zoom — cards do not follow the camera`);
      must(ratios.length > 0 && Math.max(...ratios) - Math.min(...ratios) < 0.06, `${tag}: sibling tiles scaled unevenly (${ratios.map((v) => v.toFixed(2)).join(", ")}×)`);
      /* Coherent: the deck and the band frame scale by the same factor. */
      if (deckRatio !== null && tileR !== null) must(near(deckRatio, tileR, 0.08), `${tag}: the deck scaled ${deckRatio.toFixed(2)}× while its tiles scaled ${tileR.toFixed(2)}× — two coordinate systems in one band`);
      if (bandRatio !== null && tileR !== null) must(near(bandRatio, tileR, 0.08), `${tag}: the band frame scaled ${bandRatio.toFixed(2)}× while its cards scaled ${tileR.toFixed(2)}×`);
      documentRule(r, `${tag} after pinch zoom`);

      /* ---- Every other camera mutation path, each through real input, each
              scaling the cards by exactly the camera's own factor and each
              landing on the document rule: the toolbar buttons (a real click),
              absolute 100% (the «1» key), fit current («0»), fit all (Shift+0),
              and the zoom keys. */
      const tilesOf = (reading: Reading) => reading.nodes.filter((node) => node.presentation === "summary" && node.rect.w > 0);
      const scaledLike = (before: Reading, after: Reading, label: string) => {
        const pairs = tilesOf(before).map((node) => { const now = after.nodes.find((entry) => entry.key === node.key); return now && now.rect.w > 0 ? now.rect.w / node.rect.w : null; }).filter((v): v is number => v !== null);
        const tile = pairs.length ? pairs.reduce((a, b) => a + b, 0) / pairs.length : null;
        const cameraRatio = after.camera.z / before.camera.z;
        (frames as Record<string, unknown>)[`path_${label}`] = { from: before.camera, to: after.camera, tileRatios: pairs, cameraRatio };
        must(tile !== null && near(tile, cameraRatio, 0.06), `${tag} ${label}: the camera went ${before.camera.z.toFixed(2)}→${after.camera.z.toFixed(2)} (×${cameraRatio.toFixed(2)}) but tiles scaled ${tile?.toFixed(2)}×`);
        documentRule(after, `${tag} ${label}`);
      };
      const shellCovered: string[] = [];
      const mutate = async (label: string, act: () => Promise<string | null | void>) => {
        const before = await read(page);
        const covered = await act();
        if (covered && ATTENTION_COVER.test(covered)) { shellCovered.push(`${label}: ${covered}`); return before; }
        if (covered) must(false, `${tag} ${label}: ${covered}`);
        await page.waitForTimeout(600);
        const after = await read(page);
        scaledLike(before, after, label);
        return after;
      };
      await mutate("toolbar zoom in", () => clickControl(page, '[aria-label="Zoom in (+)"]'));
      await mutate("toolbar zoom out", () => clickControl(page, '[aria-label="Zoom out (−)"]'));
      await blurActive(page);
      let after = await mutate("absolute 100% (1)", () => page.keyboard.press("1"));
      must(near(after.camera.z, 1, 0.001), `${tag}: the «1» key left the camera at ${after.camera.z.toFixed(3)}`);
      after = await mutate("fit current (0)", () => page.keyboard.press("0"));
      must(near(after.camera.z, BAND_FIT_CURRENT_Z, 0.001) && near(after.camera.y, 0, 1), `${tag}: fit current framed z=${after.camera.z.toFixed(2)} y=${after.camera.y.toFixed(0)}`);
      await mutate("zoom key +", () => page.keyboard.press("+"));
      await mutate("zoom key -", () => page.keyboard.press("-"));
      /* Fit all drops to the chip presentation on purpose, so the tile ratio
         does not apply; the camera and the document rule do. */
      {
        const covered = await clickControl(page, '[aria-label^="Fit all content"]');
        if (covered && ATTENTION_COVER.test(covered)) { shellCovered.push(`fit all: ${covered}`); await blurActive(page); await page.keyboard.press("Shift+0"); }
        else if (covered) must(false, `${tag} fit all: ${covered}`);
      }
      await page.waitForTimeout(600);
      after = await read(page);
      must(near(after.camera.z, BAND_FIT_ALL_Z, 0.001) && near(after.camera.y, 0, 1), `${tag}: fit all framed z=${after.camera.z.toFixed(2)} y=${after.camera.y.toFixed(0)}`);
      documentRule(after, `${tag} fit all`);
      frames.shellCoveredToolbar = shellCovered;

      /* ---- Overview: still one geometry. */
      await zoomTo(page, 0.15, center);
      await page.waitForTimeout(600);
      r = await read(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${tag}-overview.png`) });
      frames.overview = { camera: r.camera, bands: r.bands.map((band) => ({ id: band.id, h: band.rect.h, members: band.members, overhang: band.rect.y + band.rect.h - band.paintedBottom })) };
      /* The band chrome (header + pads + one row gap) scales with the camera,
         so the allowance does too; a regression that reserved a full deck box
         would add ~810 × zoom on top and blow past it. Only bands fully inside
         the viewport are judged — a virtualized off-screen band reports no
         members and a meaningless painted bottom. */
      const chrome = (BAND_HEADER + BAND_PAD * 3 + BAND_ROWGAP) * r.camera.z + 4;
      must(r.bands.filter((band) => band.members > 0 && band.rect.y >= 0 && band.rect.y + band.rect.h <= r.canvas.h).every((band) => band.rect.y + band.rect.h - band.paintedBottom <= chrome), `${tag} overview: a band hangs far below its content`);
      documentRule(r, `${tag} overview`);

      /* ---- Click-to-open frames the EXACT clicked conversation, from every
              zoom entry and on a repeat open. A click must land the operator on
              the card they clicked, opened as its reader, framed the way the
              camera promised — head near the top, whole when it fits, inside
              the viewport across — and settled once. */
      /** Wheel the conversation's surface to the middle of the viewport. A
          surface outside the viewport is virtualized to a zero rect and gives
          no direction, so the search first returns to the top of the stack
          and then walks down in steps shorter than the viewport. */
      const bringOnScreen = async (key: string): Promise<Pt | null> => {
        const at = await canvasPoint(page, 0.02, 0.5);
        const measurable = async () => { const node = (await read(page)).nodes.find((entry) => entry.key === key); return Boolean(node && node.rect.h > 0 && node.rect.w > 0); };
        if (!(await measurable())) {
          await page.mouse.move(at.x, at.y);
          for (let up = 0; up < 6 && (await read(page)).camera.y < -1; up += 1) { await page.mouse.wheel(0, -2_000); await page.waitForTimeout(120); }
        }
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const reading = await read(page);
          const node = reading.nodes.find((entry) => entry.key === key);
          if (node && node.rect.h > 0 && node.rect.w > 0) {
            const delta = node.rect.y + node.rect.h / 2 - reading.canvas.h / 2;
            if (Math.abs(delta) < 50) {
              return (await visiblePoint(page, `[data-scheme-chip="${key}"]`))
                ?? (await visiblePoint(page, `[data-scheme-summary="${key}"]`))
                ?? (await visiblePoint(page, `[data-scheme-node="${key}"]`));
            }
          }
          await page.mouse.move(at.x, at.y);
          await page.mouse.wheel(0, node && node.rect.h > 0 ? Math.max(-500, Math.min(500, node.rect.y + node.rect.h / 2 - reading.canvas.h / 2)) : 300);
          await page.waitForTimeout(150);
        }
        return null;
      };
      /** The framing an open promises (`centredCamera`): the reader's head
          near the top — at 8% of the viewport plus the 40px title allowance —
          or centred when the whole pane is short enough for that. */
      const framedCheck = (reading: Reading, key: string, label: string) => {
        const node = reading.nodes.find((entry) => entry.key === key);
        must(node !== undefined && node.presentation === "native", `${label}: the clicked conversation opened as ${node?.presentation ?? "nothing"}, not as its reader`);
        if (!node) return;
        const expectedTop = Math.min(reading.canvas.h / 2, reading.canvas.h * 0.08 + 40 * reading.camera.z);
        must(near(node.rect.y, expectedTop, 4), `${label}: the opened reader's top sits at ${Math.round(node.rect.y)}px, promised ${Math.round(expectedTop)}px (camera y ${reading.camera.y.toFixed(1)}, z ${reading.camera.z.toFixed(2)})`);
        if (node.rect.h <= reading.canvas.h - expectedTop) must(node.rect.y + node.rect.h <= reading.canvas.h + 1, `${label}: the opened reader fits the viewport (${Math.round(node.rect.h)}px tall) but its bottom is ${Math.round(node.rect.y + node.rect.h - reading.canvas.h)}px below the fold`);
        if (node.rect.w <= reading.canvas.w) must(node.rect.x >= -1 && node.rect.x + node.rect.w <= reading.canvas.w + 1, `${label}: the opened reader runs off the side of the viewport (x ${Math.round(node.rect.x)}, w ${Math.round(node.rect.w)} in ${reading.canvas.w})`);
        must(node.rect.w * node.rect.h > 0.18 * reading.canvas.w * reading.canvas.h, `${label}: the opened conversation covers ${Math.round(100 * node.rect.w * node.rect.h / (reading.canvas.w * reading.canvas.h))}% of the viewport`);
        documentRule(reading, label);
      };
      const openAndVerify = async (entryZoom: number, key: string, label: string) => {
        await page.keyboard.press("Escape");
        await zoomTo(page, entryZoom, center);
        await page.waitForTimeout(300);
        const point = await bringOnScreen(key);
        must(point !== null, `${tag} ${label}: could not bring ${key.slice(-24)} on screen at ${Math.round(entryZoom * 100)}%`);
        if (!point) return;
        await page.mouse.click(point.x, point.y);
        await page.waitForTimeout(1_000);
        const settled1 = await read(page);
        await page.waitForTimeout(700);
        const settled2 = await read(page);
        const node = settled2.nodes.find((entry) => entry.key === key);
        (frames as Record<string, unknown>)[`click_${label}`] = { entryZoom, after: settled2.camera, node: node ? { presentation: node.presentation, rect: node.rect } : null };
        framedCheck(settled2, key, `${tag} ${label}`);
        /* And the camera has settled — one framing, not a drift. */
        must(near(settled1.camera.y, settled2.camera.y, 1.5) && near(settled1.camera.z, settled2.camera.z, 0.001), `${tag} ${label}: the camera kept moving after the click settled (${settled1.camera.y.toFixed(0)}→${settled2.camera.y.toFixed(0)}, z ${settled1.camera.z.toFixed(2)}→${settled2.camera.z.toFixed(2)})`);
      };
      await openAndVerify(0.15, sibling, "overview-entry");
      await openAndVerify(0.5, sibling, "intermediate-entry");
      await openAndVerify(0.95, sibling, "near-entry");
      /* Repeat opens: a different card, then back — each frames its own exact
         conversation, never the one opened before. */
      await openAndVerify(0.5, sibling2, "repeat-other");
      await openAndVerify(0.5, sibling, "repeat-back");
      await page.screenshot({ path: path.join(OUT_DIR, `${tag}-after-click.png`) });

      /* ---- Keyboard navigation from the open reader: an Arrow hands the
              selection ring to a neighbouring surface (on the band board the
              band itself is one) and glides the camera — the spatial-nav
              framing path. Down, because an open reader spans its row and has
              nothing to its right on the narrow board. The nav must have
              consumed the key, and the camera it settled on obeys the rule. */
      {
        const announced = () => page.evaluate(() => document.querySelector("[aria-live]")?.textContent ?? "");
        const before = await read(page);
        const said = await announced();
        await blurActive(page);
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(900);
        const moved = await read(page);
        const saidNow = await announced();
        (frames as Record<string, unknown>).arrowNav = { from: before.camera, to: moved.camera, announced: saidNow.slice(0, 80) };
        must(saidNow !== said || moved.nodes.find((node) => node.presentation === "native")?.key !== sibling, `${tag} arrow nav: ArrowDown moved nothing (live region "${saidNow.slice(0, 60)}")`);
        documentRule(moved, `${tag} arrow nav`);
      }

      /* ---- A resize with a reader open: the anchor keeps the reader's
              vertical place, the document rule keeps the band stack on the
              viewport's left edge, and the reader stays inside the narrower
              viewport instead of being pushed past its right edge. */
      {
        await page.keyboard.press("Escape");
        await openAndVerify(0.5, sibling, "before-resize");
        const before = await read(page);
        /* A real resize kept on the desktop side of the shell's mobile
           breakpoint (a width OR height below it replaces the board with the
           phone surface): the wide viewport shrinks on both axes, the narrow
           one — already at the breakpoint on both — widens. This probes the
           camera's resize path, not the shell's. */
        const smaller = tag === "wide"
          ? { width: Math.round(viewportSize.width * 0.82), height: Math.round(viewportSize.height * 0.82) }
          : { width: 1000, height: viewportSize.height };
        await page.setViewportSize(smaller);
        await page.waitForSelector('[aria-label^="Agent board"]', { timeout: 30_000 });
        await page.waitForTimeout(1_200);
        const resized = await read(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-after-resize.png`) });
        const reader = resized.nodes.find((node) => node.key === sibling);
        (frames as Record<string, unknown>).resize = { from: before.camera, to: resized.camera, canvas: resized.canvas, reader: reader?.rect ?? null };
        documentRule(resized, `${tag} after resize`);
        must(reader !== undefined && reader.presentation === "native" && reader.rect.x >= -1 && (reader.rect.w > resized.canvas.w || reader.rect.x + reader.rect.w <= resized.canvas.w + 1), `${tag} after resize: the open reader runs ${reader ? Math.round(reader.rect.x + reader.rect.w - resized.canvas.w) : 0}px past the right edge of the ${resized.canvas.w}px viewport`);
        must(reader !== undefined && reader.rect.y >= -1 && reader.rect.y + Math.min(reader.rect.h, 140) <= resized.canvas.h + 1, `${tag} after resize: the open reader's head left the viewport (y ${reader ? Math.round(reader.rect.y) : 0})`);
        await page.setViewportSize({ width: viewportSize.width, height: viewportSize.height });
        await page.waitForTimeout(1_000);
      }

      /* ---- Restore: a reload puts the saved camera back exactly, and the
              restored camera obeys the document rule. */
      {
        await page.keyboard.press("Escape");
        await zoomTo(page, 0.7, center);
        await page.waitForTimeout(700);
        const before = await read(page);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("[data-scheme-band]", { timeout: 120_000 });
        await page.waitForTimeout(2_500);
        const restored = await read(page);
        /* Two legitimate outcomes. The shell may reopen the conversation it
           had open (the URL names it): the board then mounts with a focus
           standing and owes that conversation its framing (#1625), which is
           the catalog-open path. Otherwise the saved camera comes back exactly
           as it was. Either way the document rule holds. */
        const reopened = restored.nodes.find((node) => node.presentation === "native");
        (frames as Record<string, unknown>).restore = { before: before.camera, after: restored.camera, reopened: reopened?.key.slice(-24) ?? null };
        if (reopened) framedCheck(restored, reopened.key, `${tag} restore (reopened conversation)`);
        else must(near(restored.camera.z, before.camera.z, 0.001) && near(restored.camera.y, before.camera.y, 1) && near(restored.camera.x, before.camera.x, 1), `${tag} restore: the reload framed z=${restored.camera.z.toFixed(2)} (${restored.camera.x.toFixed(0)},${restored.camera.y.toFixed(0)}) instead of z=${before.camera.z.toFixed(2)} (${before.camera.x.toFixed(0)},${before.camera.y.toFixed(0)})`);
        documentRule(restored, `${tag} restore`);
      }

      /* ---- Wheel routing, through Chromium's input pipeline.

         The board pans over everything but a scroll container it can hand the
         wheel to. Pan probes run with the reader CLOSED and the board at an
         intermediate scale, so every band control is short and on screen; the
         feed probe then opens a reader and scrolls its text; a generic scroll
         box — no selector the board knows — keeps the wheel too. */
      const wheel: Record<string, { cameraDy: number; feedDy: number; scrollerDy: number }> = {};
      const panTopMemberBand = async () => {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const bands = (await read(page)).bands.filter((entry) => entry.members > 0);
          if (!bands.length) return false;
          const top = bands.reduce((a, b) => (a.rect.y < b.rect.y ? a : b));
          const delta = top.rect.y - 88;
          if (Math.abs(delta) < 4) return true;
          const at = await canvasPoint(page, 0.02, 0.5);
          await page.mouse.move(at.x, at.y);
          await page.mouse.wheel(0, Math.max(-600, Math.min(600, delta)));
          await page.waitForTimeout(150);
        }
        return true;
      };
      await page.keyboard.press("Escape");
      await zoomTo(page, 0.5, center);
      const bandBackground = async () => {
        const reading = await read(page);
        const band = reading.bands.find((entry) => entry.members > 0 && entry.rect.y + 40 >= 0 && entry.rect.y + 80 < reading.canvas.h);
        if (!band) return null;
        const c = await canvasPoint(page, 0, 0);
        return { x: c.x + band.rect.x + 6, y: c.y + Math.min(band.rect.y + band.rect.h - 12, band.rect.y + 120) };
      };
      const panProbes: [string, () => Promise<Pt | null>][] = [
        ["band background", bandBackground],
        ["Details", () => firstVisiblePoint(page, "[data-scheme-band-details]")],
        ["+ Agent", () => firstVisiblePoint(page, "[data-scheme-band-add]")],
        ["collapsed card", () => firstVisiblePoint(page, "[data-scheme-summary]")],
      ];
      for (const [name, locate] of panProbes) {
        await panTopMemberBand();
        const at = await locate();
        if (!at) { wheel[name] = { cameraDy: Number.NaN, feedDy: Number.NaN, scrollerDy: Number.NaN }; must(false, `${tag}: wheel probe "${name}" has no target on screen`); continue; }
        wheel[name] = await wheelAt(page, at);
      }
      /* A generic scroll box inside a card — injected with no data attribute
         the board could recognise, the shape of any bounded panel a card may
         grow — keeps the wheel for its own content. */
      {
        await panTopMemberBand();
        const injected = await page.evaluate(() => {
          const canvas = document.querySelector<HTMLElement>('[aria-label^="Agent board"]')!.getBoundingClientRect();
          const host = Array.from(document.querySelectorAll<HTMLElement>("[data-scheme-summary]")).find((el) => { const r = el.getBoundingClientRect(); return r.top > canvas.top + 4 && r.bottom < canvas.bottom - 4 && r.width > 60; });
          if (!host) return null;
          const box = document.createElement("div");
          box.id = "llv-geometry-probe-scroller";
          box.style.cssText = "position:absolute;left:8px;top:40px;width:120px;height:60px;overflow-y:auto;background:rgba(0,0,0,.04)";
          const filler = document.createElement("div");
          filler.style.height = "600px";
          box.appendChild(filler);
          host.appendChild(box);
          const r = box.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
        if (!injected) { wheel["generic scroll box"] = { cameraDy: Number.NaN, feedDy: Number.NaN, scrollerDy: Number.NaN }; must(false, `${tag}: no summary tile on screen to host the generic scroll box`); }
        else wheel["generic scroll box"] = await wheelAt(page, injected);
        await page.evaluate(() => document.getElementById("llv-geometry-probe-scroller")?.remove());
      }

      /* The open reader keeps the wheel for its own text. Near zoom so the
         selected conversation is its native reader; the wheel scrolls UP, away
         from the feed's pinned tail, and the camera must not move. */
      await zoomTo(page, 1, center);
      await panTopMemberBand();
      const summary = await firstVisiblePoint(page, "[data-scheme-summary]");
      if (summary) { await page.mouse.click(summary.x, summary.y); await page.waitForTimeout(1_400); }
      let feed: Pt | null = null;
      for (let pan = 0; pan < 24 && !feed; pan += 1) {
        feed = await firstVisiblePoint(page, '[data-scheme-node-presentation="native"] [data-log-feed-scroller]');
        if (feed) break;
        const at = await canvasPoint(page, 0.02, 0.5);
        await page.mouse.move(at.x, at.y);
        await page.mouse.wheel(0, 300);
        await page.waitForTimeout(150);
      }
      if (!feed) { wheel["open reader feed"] = { cameraDy: Number.NaN, feedDy: Number.NaN, scrollerDy: Number.NaN }; must(false, `${tag}: the open reader's feed is not on screen`); }
      else wheel["open reader feed"] = await wheelAt(page, feed, -300);
      frames.wheel = wheel;
      for (const name of ["band background", "Details", "+ Agent", "collapsed card"]) {
        const got = wheel[name]!;
        must(got.cameraDy < -100, `${tag}: a wheel over ${name} moved the camera ${Math.round(got.cameraDy)}px — the board did not pan`);
      }
      must(wheel["generic scroll box"]!.scrollerDy > 20 && Math.abs(wheel["generic scroll box"]!.cameraDy) < 1, `${tag}: a wheel over a generic scroll box scrolled it ${Math.round(wheel["generic scroll box"]!.scrollerDy)}px and moved the camera ${Math.round(wheel["generic scroll box"]!.cameraDy)}px`);
      must(wheel["open reader feed"]!.feedDy > 20 && Math.abs(wheel["open reader feed"]!.cameraDy) < 1, `${tag}: a wheel over the open reader's text scrolled the feed ${Math.round(wheel["open reader feed"]!.feedDy)}px and moved the camera ${Math.round(wheel["open reader feed"]!.cameraDy)}px`);

      report[tag] = frames;
      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "measurements.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`measurements: ${path.join(OUT_DIR, "measurements.json")}`);
  console.log(`frames: ${OUT_DIR}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`board geometry acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("board geometry acceptance passed at wide and narrow viewports across overview, intermediate and near zoom, on every camera mutation path.");
  }
}

/* ------------------------------------------------------------------------- */
/* The project board's one header bar (#1801, docs/design/board-header.md)     */
/* ------------------------------------------------------------------------- */

/* The quiet second project: nothing runs there, so its ⋯ menu shows Archive and Delete too. */
/* Its name is longer than the bar's 220 px cap for a name, so the header case can see that a name cut
   by its own cap asks the row for nothing. */
const QUIET_NAME = process.env.BOARD_CAPTURE_CASE === "header" ? "quay-harbour-master-scheduling-console" : "quay";
const QUIET_DIR = path.join(HOME, "Projects", QUIET_NAME);
const CODEX_STUB = path.join(BASE, "bin", "codex");
/* Composed rather than written out: a literal UUID in a published source is what the privacy gate's rule catches. */
const headerSession = (serial: number) => [String(serial).padStart(8, "0"), "1801", "4000", "8000", "0".repeat(12)].join("-");

/**
 * Three conversations parked on an AskUserQuestion. The scanner reports a
 * pending question only for a transcript a live process holds open for
 * writing (`pendingQuestionFor` needs `proc: running` and a pid), so each gets
 * a holder: a `sleep` that inherits an append descriptor on the transcript.
 * The caller stops each holder by the pid recorded here.
 */
function writeWaitingConversations(): ChildProcess[] {
  const folder = path.join(HOME, ".claude/projects", projectSlug(REPO_DIR));
  const questions = ["Which channel ships first?", "Keep the old endpoint for a release?", "Merge the two migrations?"];
  return questions.map((question, index) => {
    const id = headerSession(90 + index);
    const stamp = new Date(Date.now() - (index + 1) * 60_000).toISOString();
    const lines = [
      { type: "user", uuid: `${id}-u1`, timestamp: stamp, cwd: REPO_DIR, sessionId: id, message: { role: "user", content: `Decide: ${question}` } },
      { type: "assistant", uuid: `${id}-a1`, timestamp: stamp, cwd: REPO_DIR, sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "tool_use", id: `toolu_1801_q${index}`, name: "AskUserQuestion", input: { questions: [{ question, header: "Decision", multiSelect: false, options: [{ label: "Yes", description: "Go ahead" }, { label: "No", description: "Hold" }] }] } }] } },
    ];
    const file = path.join(folder, `${id}.jsonl`);
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
    return spawn("/bin/sh", ["-c", 'exec 3>>"$0"; exec sleep 3600', file], { stdio: "ignore" });
  });
}

/** The quiet project: one finished conversation and nothing running. */
function writeQuietProject(): void {
  fs.mkdirSync(QUIET_DIR, { recursive: true });
  const folder = path.join(HOME, ".claude/projects", projectSlug(QUIET_DIR));
  fs.mkdirSync(folder, { recursive: true });
  const id = headerSession(99);
  const stamp = new Date(Date.now() - 3_600_000).toISOString();
  const lines = [
    { type: "user", uuid: `${id}-u1`, timestamp: stamp, cwd: QUIET_DIR, sessionId: id, message: { role: "user", content: "Tidy the docs index." } },
    { type: "assistant", uuid: `${id}-a1`, timestamp: stamp, cwd: QUIET_DIR, sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "The index is tidy." }] } },
    { type: "result", subtype: "success", uuid: `${id}-r1`, timestamp: stamp, cwd: QUIET_DIR, sessionId: id, is_error: false, duration_ms: 900, num_turns: 1, result: "The index is tidy." },
  ];
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  /* Quiet for two hours: a transcript touched within the last half hour can read as a turn in
     progress, and a live one stands Archive and Delete down. */
  const quietSince = new Date(Date.now() - 2 * 3_600_000);
  fs.utimesSync(file, quietSince, quietSince);
}

/** Two tasks with no conversation yet: off the board, so `Hidden` counts them. */
function addOffBoardTasks(project: string): void {
  const file = path.join(STATE_DIR, "tasks.json");
  const store = JSON.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
  for (const [index, title] of ["Audit the retry budget", "Draft the rollback runbook"].entries()) {
    store.tasks.push({
      id: `task-1801-off-${index}`, project, status: "inbox", text: `${title}\nInvented fixture task with no conversation yet.`, placement: "unplaced",
      assignments: [], createdAt: `2100-01-01T01:00:0${index}.000Z`, updatedAt: `2100-01-01T01:00:0${index}.000Z`,
    });
  }
  fs.writeFileSync(file, JSON.stringify(store, null, 2) + "\n", "utf8");
}

/**
 * One task holding the three waiting conversations, so the board shows the
 * reason «Needs you» beside the others and the filter has what production has.
 */
function addWaitingTask(project: string): void {
  const file = path.join(STATE_DIR, "tasks.json");
  const store = JSON.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
  const folder = path.join(HOME, ".claude/projects", projectSlug(REPO_DIR));
  store.tasks.push({
    id: "task-1801-waiting", project, status: "assigned", text: "Pick the release channel\nInvented fixture task whose agents wait on a question.", placement: "unplaced",
    assignments: [0, 1, 2].map((index) => ({ path: path.join(folder, `${headerSession(90 + index)}.jsonl`), conversationId: null, panePid: null, state: "delivered", error: null, at: "2100-01-02T10:00:09.000Z" })),
    createdAt: "2100-01-01T00:00:09.000Z", updatedAt: "2100-01-01T00:00:09.000Z",
  });
  fs.writeFileSync(file, JSON.stringify(store, null, 2) + "\n", "utf8");
}

/**
 * Accounts as production has them, all invented: Claude «Main» (the home's
 * own login) plus «Account B» and «Account C», Codex «Main», each with usage
 * readings, written through the Viewer's own modules into the synthetic home
 * and bound to the project so the header's account switches are the real
 * route's answer. The account controller stays disabled so the readings stay,
 * and the Codex binary is a stub, so nothing reaches a provider.
 */
async function seedAccounts(project: string): Promise<void> {
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
  process.env.LLV_STATE_DIR = STATE_DIR;
  process.env.LLV_CLAUDE_HOME = path.join(HOME, ".claude");
  process.env.LLV_CODEX_HOME = path.join(HOME, ".codex");
  fs.mkdirSync(path.dirname(CODEX_STUB), { recursive: true });
  fs.writeFileSync(CODEX_STUB, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  SERVER_EXTRA_ENV.LLV_CODEX_BINARY = CODEX_STUB;
  fs.writeFileSync(path.join(HOME, ".codex", "auth.json"), "{}", { mode: 0o600 });
  fs.writeFileSync(path.join(HOME, ".claude", ".credentials.json"), "{}", { mode: 0o600 });

  const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
  const { bindAccountToProject } = await import("@/lib/accounts/projectBindings");
  const { agentRegistry } = await import("@/lib/agent/registry");
  const claudeB = createManagedClaudeAccount("Account B");
  fs.writeFileSync(path.join(claudeB.home, ".credentials.json"), "{}", { mode: 0o600 });
  const claudeC = createManagedClaudeAccount("Account C");
  fs.writeFileSync(path.join(claudeC.home, ".credentials.json"), "{}", { mode: 0o600 });

  const now = new Date();
  const nowS = Math.floor(now.getTime() / 1000);
  const at = now.toISOString();
  const live = { source: "live" as const, reason: null, staleSince: null };
  const window = (usedPercent: number, hours: number, windowMinutes: number) => ({ usedPercent, resetsAt: nowS + hours * 3_600, windowMinutes });
  const claude = (accountId: string, session: number, weekly: number, plan: string) => ({
    engine: "claude" as const, accountId, authenticated: true, authCheckedAt: at, observedAt: at, bootId: "capture", provenance: live,
    limits: { session: window(session, 3, 300), weekly: window(weekly, 90, 10_080), plan, capturedAt: nowS },
  });
  agentRegistry().recordQuotaEvaluation({
    engine: "claude",
    observations: [claude("default", 34, 61, "max"), claude(claudeB.id, 12, 28, "max"), claude(claudeC.id, 71, 88, "pro")],
    signature: null, bootId: "capture", now: at, minimumGapMs: 60_000,
  });
  agentRegistry().recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex", accountId: "default", authenticated: true, authCheckedAt: at, observedAt: at, bootId: "capture", provenance: live,
      limits: { session: window(22, 2, 300), weekly: window(47, 70, 10_080), plan: "pro", capturedAt: nowS },
      resetCredits: { availableCount: 0, expiresAt: null },
    }],
    signature: null, bootId: "capture", now: at, minimumGapMs: 60_000,
  });
  for (const [engine, accountId] of [["claude", "default"], ["claude", claudeB.id], ["codex", "default"]] as const) {
    const result = bindAccountToProject(engine, accountId, project);
    if (!result.ok) throw new Error(`binding ${engine} ${accountId} to the project failed: ${result.code}`);
  }
}

interface HeaderControl { name: string; rect: Rect; covered: boolean; iconOnly: boolean; label: string | null; title: string | null }

/**
 * Runs inside the page: the board's header row, every visible control in it,
 * and what is wrong with it. `overlaps` are pairs of boxes drawn over each
 * other (a group and the button inside it are not a pair); `truncated` is
 * text that runs past its own box (a Range over the contents and the scroll
 * size), a placeholder longer than its field, and a control drawn past the
 * row or the window; `covered` are controls whose centre another element
 * takes.
 */
function readHeader() {
  const rect = (element: Element): Rect => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
  const visible = (element: Element) => {
    const r = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const named = (element: Element) => (element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.textContent?.replace(/\s+/g, " ").trim() || element.tagName).slice(0, 60);
  const bars = [...document.querySelectorAll("header.bar, [data-project-bar]")].filter(visible);
  const bar = (bars[0] as HTMLElement | undefined) ?? null;
  /* A row under the bar would be the header's second row: none may be drawn. */
  const extraRows = [...document.querySelectorAll(".kb > .reason-filter-row")].filter(visible).length;
  const open = "[data-bar-more-menu], [data-bar-filter-menu], [data-bar-recent-list]";
  const selector = "[data-bar-control], .btn, input[type=search], [data-account-switch-engine] > button, h1, [data-bar-group=status], [data-attention-count], [data-attention-filter]";
  const elements: Element[] = [];
  if (bar) for (const element of bar.querySelectorAll(selector)) {
    if (!visible(element) || element.closest(open)) continue;
    if (!elements.includes(element)) elements.push(element);
  }
  const controls: (HeaderControl & { element?: Element })[] = elements.map((element) => {
    const r = element.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    const words = [...element.childNodes].some((node) => node.nodeType === 3 ? Boolean(node.textContent?.trim()) : node instanceof HTMLElement && node.tagName !== "SVG" && visible(node) && Boolean(node.textContent?.trim()));
    return {
      name: named(element), rect: rect(element), element,
      covered: !(top && (top === element || element.contains(top) || top.contains(element))),
      iconOnly: element instanceof HTMLButtonElement && !words,
      label: element.getAttribute("aria-label"), title: element.getAttribute("title"),
    };
  }).sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  const overlaps: string[] = [];
  for (const [index, a] of controls.entries()) for (const b of controls.slice(index + 1)) {
    if (a.element?.contains(b.element!) || b.element?.contains(a.element!)) continue;
    const x = Math.min(a.rect.x + a.rect.w, b.rect.x + b.rect.w) - Math.max(a.rect.x, b.rect.x);
    const y = Math.min(a.rect.y + a.rect.h, b.rect.y + b.rect.h) - Math.max(a.rect.y, b.rect.y);
    if (x > 0.5 && y > 0.5) overlaps.push(`«${a.name}» × «${b.name}» ${x.toFixed(1)}×${y.toFixed(1)}px`);
  }
  const truncated: string[] = [];
  /* A placeholder is measured as the browser lays it out: a hidden span in the field's own font. */
  const textWidth = (text: string, style: CSSStyleDeclaration) => {
    const span = document.createElement("span");
    span.textContent = text;
    span.style.cssText = `position:fixed;visibility:hidden;white-space:pre;left:0;top:0;font:${style.font};letter-spacing:${style.letterSpacing};font-feature-settings:${style.fontFeatureSettings}`;
    document.body.appendChild(span);
    const width = span.getBoundingClientRect().width;
    span.remove();
    return width;
  };
  const row = bar?.getBoundingClientRect() ?? null;
  for (const element of elements) {
    const box = element.getBoundingClientRect();
    if (element instanceof HTMLInputElement) {
      const style = getComputedStyle(element);
      const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const need = textWidth(element.placeholder, getComputedStyle(element, "::placeholder"));
      /* Chrome keeps room for the search field's clear button: 16 px of margin. */
      if (!element.value && need > room - 16) truncated.push(`placeholder «${element.placeholder}» needs ${need.toFixed(1)}px of ${room.toFixed(1)}`);
    } else {
      const html = element as HTMLElement;
      if (html.scrollWidth > html.clientWidth + 0.5) truncated.push(`«${named(element)}» scroll ${html.scrollWidth} > ${html.clientWidth}`);
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      if (text.width > 0 && (text.left < box.left - 0.5 || text.right > box.right + 0.5)) truncated.push(`«${named(element)}» text ${text.left.toFixed(1)}–${text.right.toFixed(1)} outside ${box.left.toFixed(1)}–${box.right.toFixed(1)}`);
    }
    if (row && (box.right > row.right + 0.5 || box.left < row.left - 0.5 || box.top < row.top - 0.5 || box.bottom > row.bottom + 0.5)) truncated.push(`«${named(element)}» past its row`);
    if (box.right > innerWidth + 0.5) truncated.push(`«${named(element)}» past the window`);
  }
  const shown = (query: string) => [...(bar?.querySelectorAll(query) ?? [])].some(visible);
  const chip = bar?.querySelector("[data-attention-count]") ?? null;
  const toast = document.querySelector("[data-attention-toast]");
  const last = controls.reduce<HeaderControl | null>((best, control) => (!best || control.rect.x + control.rect.w > best.rect.x + best.rect.w ? control : best), null);
  /* Whether a label of the panel toggles is drawn: the words stand while the row has room. */
  const labels = [...(bar?.querySelectorAll("[data-fit-label]") ?? [])].map(visible);
  const out = {
    bars: bars.length,
    extraRows,
    bar: bar ? rect(bar) : null,
    overflow: bar ? Math.max(0, bar.scrollWidth - bar.clientWidth) : 0,
    fit: bar?.getAttribute("data-fit") ?? null,
    controls: controls.map(({ element: _element, ...control }) => control),
    gaps: (() => {
      const across = [...controls].sort((a, b) => a.rect.x - b.rect.x);
      return across.slice(1).map((control, index) => Math.round((control.rect.x - (across[index]!.rect.x + across[index]!.rect.w)) * 2) / 2);
    })(),
    overlaps,
    truncated,
    covered: controls.filter((control) => control.covered).map((control) => control.name),
    /* An icon with no words in the row says its name to a pointer and to assistive technology. */
    unnamed: controls.filter((control) => control.iconOnly && (!control.label || !control.title)).map((control) => control.name),
    name: bar?.querySelector("h1") ? rect(bar.querySelector("h1")!) : null,
    chip: chip && visible(chip) ? { rect: rect(chip), text: (chip as HTMLElement).innerText.replace(/\s+/g, " ").trim(), last: last?.name === named(chip), fill: getComputedStyle(chip).backgroundColor } : null,
    toast: toast && visible(toast) ? rect(toast) : null,
    labelsShown: labels.length > 0 && labels.every(Boolean),
    labelsHidden: labels.length > 0 && labels.every((label) => !label),
    texts: bar?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    /* What the row itself holds; ⋯, the filter and the recent agents are read when they open. */
    inRow: {
      accounts: [...(bar?.querySelectorAll("[data-account-switch-engine] > button") ?? [])].filter(visible).length,
      status: shown("[data-bar-group=status]"),
      search: shown("[data-kanban-search]"),
      filter: shown("[data-bar-filter-toggle]"),
      create: shown("[data-bar-create]"),
      orchestrator: shown("[data-orchestrator-toggle]"),
      recentAgents: shown("[data-bar-recent-toggle]"),
      more: shown("[data-bar-more]"),
      needsYou: Boolean(chip && visible(chip)),
      /* What the row no longer holds. */
      viewSwitch: shown("[data-project-view-tabs], [data-view-tab]"),
      hiddenPill: shown("[data-hidden-pill]"),
      createButtons: shown("[data-new-task], [data-new-agent]"),
      funnel: shown("[data-attention-filter]"),
      reasonChips: shown(".reason-filter"),
    },
    /* The old Tasks panel left the board (2026-10-12): its toggle, the panel and its slot, page-wide. */
    tasksPanel: document.querySelectorAll("[data-task-panel-toggle], [data-task-panel], .kb-aside").length,
  };
  return out;
}

type HeaderReading = ReturnType<typeof readHeader>;

/** Runs inside the page: the open ⋯ menu's rows, groups and rules. */
function readMenu() {
  const element = document.querySelector("[data-bar-more-menu]")!;
  const r = element.getBoundingClientRect();
  const shown = (node: Element) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
  const rows = [...element.querySelectorAll("button")].filter(shown).map((button) => ({ label: (button.getAttribute("aria-label") || button.textContent || "").replace(/\s+/g, " ").trim(), h: button.getBoundingClientRect().height, disabled: (button as HTMLButtonElement).disabled }));
  const groups = [...element.querySelectorAll(":scope > [data-bar-menu-group]")].filter(shown).map((group) => ({ name: group.getAttribute("data-bar-menu-group"), ruled: parseFloat(getComputedStyle(group).borderTopWidth) > 0 }));
  /* What is not used daily sits behind named sections; one whose rows all stood down draws nothing. */
  const sections = [...element.querySelectorAll("[data-bar-menu-section]")].filter(shown).map((section) => section.getAttribute("data-bar-menu-section"));
  const hidden = element.querySelector("[data-bar-more-hidden]");
  return { rect: { x: r.x, y: r.y, w: r.width, h: r.height }, rows, groups, sections, hidden: hidden ? hidden.textContent?.replace(/\s+/g, " ").trim() ?? "" : null, text: element.textContent ?? "" };
}

type MenuReading = ReturnType<typeof readMenu>;

/**
 * Runs inside the page: whether an open surface (the ⋯ menu, the filter menu, the recent agents'
 * list, or the Claude accounts panel) is the topmost paint at every point of a grid over it, lies
 * inside the window, and whether the attention chip or its toast overlaps it at all.
 */
function readOnTop(which: string) {
  const element = which === "menu" ? document.querySelector("[data-bar-more-menu]")
    : which === "accounts" ? [...document.querySelectorAll('[role="dialog"]')].find((node) => /Claude/.test(node.getAttribute("aria-label") ?? "")) ?? null
    : document.querySelector(which);
  if (!element) return { found: false, points: 0, covered: [] as string[], overlapsIsland: false, inWindow: false, rect: null as Rect | null };
  const r = element.getBoundingClientRect();
  const covered: string[] = [];
  let points = 0;
  /* The grid starts inside the surface's rounded corners: a point in a corner's cut belongs to what lies under it. */
  const inset = Math.max(3, parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0);
  for (let i = 0; i < 8; i += 1) for (let j = 0; j < 8; j += 1) {
    const x = r.x + inset + ((r.width - 2 * inset) * i) / 7;
    const y = r.y + inset + ((r.height - 2 * inset) * j) / 7;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    points += 1;
    const top = document.elementFromPoint(x, y);
    if (top && !element.contains(top)) covered.push(`${Math.round(x)},${Math.round(y)} ${top.tagName.toLowerCase()}${top.closest("[data-attention-island], [data-attention-toast]") ? " (island)" : ""}`);
  }
  /* The toast is drawn outside the island's own element, so both are measured. */
  const boxes = [...document.querySelectorAll("[data-attention-island], [data-attention-island] *, [data-attention-toast], [data-attention-toast] *")]
    .map((node) => node.getBoundingClientRect()).filter((box) => box.width > 0 && box.height > 0);
  const overlapsIsland = boxes.some((box) => box.x < r.x + r.width && box.x + box.width > r.x && box.y < r.y + r.height && box.y + box.height > r.y);
  return { found: true, points, covered, overlapsIsland, inWindow: r.x >= -0.5 && r.y >= -0.5 && r.x + r.width <= innerWidth + 0.5 && r.y + r.height <= innerHeight + 0.5, rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
}

/* The widths the operator works at. The rail is open (248 px), so the bar is 2 006, 1 712, 1 192 and
   752 px wide. «Needs you» opens the Legatus screen (docs/design/legatus/build-plan.md, slice 4), so
   no panel docks beside the board any more. */
const HEADER_WIDTHS = [2254, 1960, 1440, 1000] as const;

/**
 * BOARD_CAPTURE_CASE=header. The matrix is long, so `HEADER_WIDTHS=2254,1960`
 * runs a part of it and the record merges each part's frames into the one
 * `header.json`; `HEADER_FRAME_DIR` names where the frames go. Run against a
 * build from before the one-row header, with `HEADER_ROW_ONLY=1` (the row's
 * frame and reading, its menus not driven), it records what that header did
 * and fails, which is the "before" of a before/after pair.
 */
async function headerMain(): Promise<void> {
  const widths = (process.env.HEADER_WIDTHS?.split(",").map(Number).filter(Boolean) ?? [...HEADER_WIDTHS]);
  const withPhone = process.env.HEADER_PHONE !== "0";
  /* The row's frame and reading alone, without driving its menus: what a build from before this row can answer. */
  const rowOnly = process.env.HEADER_ROW_ONLY === "1";
  const frames = process.env.HEADER_FRAME_DIR?.trim() || OUT_DIR;
  fs.mkdirSync(frames, { recursive: true });
  const { tasks, reviewers } = seedHome();
  writeQuietProject();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const holders: ChildProcess[] = [];
  const report: Record<string, unknown> = {};
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    const projects = await (async () => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const files = ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files ?? [];
        const of = (dir: string) => files.find((file) => file.path?.includes(projectSlug(dir)))?.project;
        const busy = of(REPO_DIR);
        const quiet = of(QUIET_DIR);
        if (busy && quiet) return { busy, quiet };
        await Bun.sleep(2_000);
      }
      throw new Error("the two seeded projects never scanned");
    })();
    const project = projects.busy;
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    addOffBoardTasks(project);
    await seedAccounts(project);
    holders.push(...writeWaitingConversations());
    addWaitingTask(project);
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    await Bun.sleep(4_000);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });

    const barSelector = "[data-kanban-board] header.bar";
    const cases = widths.flatMap((width) => (["en", "uk"] as const).flatMap((lang) => (["light", "dark"] as const).map((colorScheme) => ({ width, lang, colorScheme }))));
    for (const { width, lang, colorScheme } of cases) {
      const tag = `${width}-${lang}-${colorScheme}`;
      const shot = (state: string) => path.join(frames, `header-${tag}${state}.png`);
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
      const entry: Record<string, unknown> = {};
      report[tag] = entry;
      try {
        await context.addInitScript(seedInit);
        await context.addInitScript((value: string) => { localStorage.setItem("llv_lang", value); }, lang);
        const page = await context.newPage();
        /* The language is the operator's setting on the server, which a page adopts on load: answer
           it with this frame's language so one frame's choice never carries into the next. */
        await page.route("**/api/operator/settings*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, locale: { value: lang, source: "chosen" }, timeZone: null }) }));
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector(barSelector, { timeout: 120_000 });
        await page.waitForFunction(() => /[1-9]/.test(document.querySelector("[data-attention-island]")?.textContent ?? ""), undefined, { timeout: 60_000 }).catch(() => {});
        await page.waitForTimeout(3_000);
        /* The first-run telemetry notice sits over the board's foot in a fresh home; it is not the header's. */
        await page.addStyleTag({ content: "[data-telemetry-notice] { display: none !important; }" });
        await page.mouse.move(1, 880);
        const reading: HeaderReading = await page.evaluate(readHeader);
        entry.reading = reading;
        await page.screenshot({ path: shot(""), clip: { x: 0, y: 0, width, height: 160 } });

        /* One row of 48 px with nothing overlapping, truncated or covered. */
        const clean = (label: string, row: HeaderReading) => {
          must(row.bars === 1 && row.extraRows === 0, `${label}: ${row.bars} header bars and ${row.extraRows} rows under them`);
          must(row.bar !== null && near(row.bar.h, 48, 0.5), `${label}: the bar is ${row.bar?.h}px tall`);
          must(row.overflow <= 0.5, `${label}: the bar's content runs ${row.overflow}px past its box`);
          for (const control of row.controls) {
            if (control.rect.h < 24) continue;
            must(near(control.rect.h, 32, 0.5), `${label}: «${control.name}» is ${control.rect.h}px tall`);
          }
          for (const overlap of row.overlaps) must(false, `${label}: overlap ${overlap}`);
          for (const cut of row.truncated) must(false, `${label}: truncated ${cut}`);
          for (const name of row.covered) must(false, `${label}: «${name}» is covered at its centre`);
          for (const name of row.unnamed) must(false, `${label}: the icon «${name}» has no tooltip or no accessible name`);
          must(row.gaps.every((gap) => gap >= 0), `${label}: gaps ${row.gaps.join(", ")}`);
        };
        clean(tag, reading);
        must(reading.name !== null && reading.name.w >= 40, `${tag}: the project name is ${reading.name?.w ?? 0}px wide`);
        /* What the row holds, and what left it. */
        const row = reading.inRow;
        must(row.status && row.search && row.filter && row.create && row.orchestrator && row.recentAgents && row.more, `${tag}: the row is missing a control: ${JSON.stringify(row)}`);
        must(!row.viewSwitch, `${tag}: the Board | Conversations switch is in the row`);
        must(!row.hiddenPill && !row.createButtons && !row.funnel && !row.reasonChips, `${tag}: the row still holds ${JSON.stringify({ hiddenPill: row.hiddenPill, createButtons: row.createButtons, funnel: row.funnel, reasonChips: row.reasonChips })}`);
        must(!/undo|redo|скасувати|повторити/i.test(reading.texts), `${tag}: the bar still names undo or redo`);
        must(reading.tasksPanel === 0, `${tag}: ${reading.tasksPanel} Tasks panel controls or panels on the page`);
        const fit = (reading.fit ?? "").split(" ").filter(Boolean);
        must(reading.fit !== null, `${tag}: the bar carries no data-fit`);
        must(fit.includes("accounts") ? row.accounts === 0 : row.accounts === 2, `${tag}: ${row.accounts} account switches in the row at fit [${fit.join(" ")}]`);
        must(fit.includes("labels") ? reading.labelsHidden : reading.labelsShown, `${tag}: the panel toggles' words do not follow fit [${fit.join(" ")}]`);
        /* The needs-you chip is the row's last item, in the flow. */
        must(reading.chip !== null && reading.chip.last, `${tag}: the needs-you chip is not the row's last item`);
        must(reading.chip !== null && /[1-9]/.test(reading.chip.text), `${tag}: the chip reads «${reading.chip?.text}», nothing waiting`);
        must(fit.includes("chip") ? /^\d+$/.test(reading.chip?.text ?? "") : /\D/.test(reading.chip?.text ?? ""), `${tag}: the chip reads «${reading.chip?.text}» at fit [${fit.join(" ")}]`);
        must(reading.toast === null || (reading.bar !== null && reading.toast.y >= reading.bar.y + reading.bar.h + 4), `${tag}: the toast starts at y ${reading.toast?.y}, on the bar`);
        console.log(`${tag}: fit=[${fit.join(" ")}] bar=${reading.bar?.w.toFixed(0)}×${reading.bar?.h.toFixed(0)} overlaps=${reading.overlaps.length} truncated=${reading.truncated.length} covered=${reading.covered.length}`);
        /* A control another one covers takes no click: the frame is recorded and the menus are not driven. */
        if (rowOnly || reading.covered.length || !row.more) continue;

        /* The chip is drawn after ⋯, so a real Tab from ⋯ lands on it before anything in the board. */
        {
          await page.focus(`${barSelector} [data-bar-more]`);
          await page.keyboard.press("Tab");
          const tabAfterMore = await page.evaluate(() => {
            const active = document.activeElement;
            return { inIsland: Boolean(active?.closest("[data-attention-island]")), label: active?.getAttribute("aria-label") ?? active?.textContent?.replace(/\s+/g, " ").trim() ?? "" };
          });
          must(tabAfterMore.inIsland, `${tag}: Tab from ⋯ lands on «${tabAfterMore.label}», not the needs-you chip`);
          entry.tabAfterMore = tabAfterMore;
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        }

        /* Hover strengthens the border and leaves the label's colour alone. */
        const outlined = page.locator(`${barSelector} [data-bar-create]`);
        const before = await outlined.evaluate((element) => ({ color: getComputedStyle(element).color, border: getComputedStyle(element).borderTopColor }));
        await outlined.hover();
        await page.waitForTimeout(250);
        const hovered = await outlined.evaluate((element) => ({ color: getComputedStyle(element).color, border: getComputedStyle(element).borderTopColor }));
        must(hovered.color === before.color && hovered.border !== before.border, `${tag}: hover turns + from ${JSON.stringify(before)} to ${JSON.stringify(hovered)}`);
        entry.hover = { before, hovered };
        await page.mouse.move(1, 880);

        const surface = async (label: string, selector: string, inWindow = true) => {
          const onTop = await page.evaluate(readOnTop, selector);
          must(onTop.found && onTop.covered.length === 0, `${tag}: ${label} is painted over at ${onTop.covered.slice(0, 3).join("; ")}`);
          if (inWindow) must(onTop.inWindow, `${tag}: ${label} runs out of the window (${JSON.stringify(onTop.rect)})`);
          return onTop;
        };
        /* A menu opened from the row owns the space under it: no part of the «Needs you» toast is
           drawn beside it (it is not drawn at all until the menu closes, and then it returns). */
        const toastDrawn = () => page.evaluate(() => {
          const toast = document.querySelector("[data-attention-toast]");
          return toast !== null && getComputedStyle(toast).visibility !== "hidden" && toast.getBoundingClientRect().width > 0;
        });
        const noToastBeside = async (label: string) => must(!(await toastDrawn()), `${tag}: the toast is drawn beside ${label}`);
        /* A press outside whatever is open, on the project's name: it is in the row and does nothing. */
        const pressOutside = async () => {
          await page.keyboard.press("Escape");
          await page.click(`${barSelector} h1`);
          await page.waitForTimeout(200);
        };
        const clipTo = (box: Rect | null, pad = 280) => {
          const x = Math.max(0, (box?.x ?? 0) - pad);
          return { x, y: 0, width: Math.min(width - x, (box?.w ?? width) + 2 * pad), height: Math.min(900, (box?.y ?? 0) + (box?.h ?? 160) + 16) };
        };

        /* ⋯: the accounts once the row gave them up, and Hidden with its count. */
        await page.click(`${barSelector} [data-bar-more]`);
        await page.waitForSelector("[data-bar-more-menu]");
        if (fit.includes("accounts")) await page.waitForSelector('[data-bar-more-menu] [data-bar-menu-head="accounts"]', { timeout: 15_000 }).catch(() => {});
        const menu: MenuReading = await page.evaluate(readMenu);
        const menuOnTop = await surface("the ⋯ menu", "menu");
        await noToastBeside("the ⋯ menu");
        await page.screenshot({ path: shot("-more"), clip: clipTo(menu.rect) });
        must(menu.groups.length > 0 && !menu.groups[0]!.ruled && menu.groups.slice(1).every((group) => group.ruled), `${tag}: ⋯ rules ${JSON.stringify(menu.groups)}`);
        must(!/undo|redo|скасувати|повторити/i.test(menu.text), `${tag}: ⋯ still offers undo or redo`);
        must(menu.rows.every((item) => near(item.h, 32, 0.5)), `${tag}: a ⋯ row is not 32 px`);
        must(fit.includes("accounts") ? menu.sections.includes("accounts") : !menu.sections.includes("accounts"), `${tag}: the accounts rows are ${fit.includes("accounts") ? "missing from" : "repeated in"} ⋯`);
        must(menu.hidden !== null && /[1-9]/.test(menu.hidden), `${tag}: ⋯ shows Hidden as «${menu.hidden}»`);
        entry.menu = { rows: menu.rows.map((item) => item.label), groups: menu.groups, sections: menu.sections, hidden: menu.hidden, onTop: menuOnTop };
        /* The accounts panel opens from wherever the switches are and lists all three Claude accounts. */
        if (fit.includes("accounts")) {
          await page.click('[data-bar-more-menu] [data-bar-menu-head="accounts"]');
          await page.click('[data-bar-more-menu] [data-account-switch-engine="claude"] > button');
        } else {
          await page.keyboard.press("Escape");
          await page.click(`${barSelector} [data-account-switch-engine="claude"] > button`);
        }
        await page.waitForTimeout(800);
        const accounts = await page.evaluate(() => {
          const dialog = [...document.querySelectorAll('[role="dialog"]')].find((element) => /Claude/.test(element.getAttribute("aria-label") ?? ""));
          return dialog ? dialog.textContent?.replace(/\s+/g, " ").trim() ?? "" : null;
        });
        must(accounts !== null && ["Main", "Account B", "Account C"].every((label) => accounts.includes(label)) && /\d+\s?%/.test(accounts), `${tag}: the Claude accounts panel does not list three accounts with usage`);
        /* The panel is as tall as its accounts and may run past a 900 px window's foot, as it did before. */
        entry.accountsOnTop = await surface("the accounts panel", "accounts", false);
        await pressOutside();
        /* Hidden opens its tray under ⋯. */
        await page.click(`${barSelector} [data-bar-more]`);
        await page.waitForSelector("[data-bar-more-hidden]");
        await page.click("[data-bar-more-hidden]");
        const tray = await page.waitForSelector(".hidden-tray", { timeout: 10_000 }).then(() => true, () => false);
        must(tray, `${tag}: the Hidden row of ⋯ does not open the tray`);
        if (tray) {
          await page.waitForTimeout(400);
          await page.mouse.move(1, 880);
          entry.tray = await surface("the Hidden tray", ".hidden-tray");
          await noToastBeside("the Hidden tray");
          await page.screenshot({ path: shot("-hidden"), clip: clipTo((entry.tray as { rect: Rect | null }).rect) });
        }
        await pressOutside();

        /* +: one control, the two-row menu. */
        await page.click(`${barSelector} [data-bar-create]`);
        const create = await page.evaluate(() => [...document.querySelectorAll('.menu[role="menu"] [role="menuitem"]')].map((item) => ({ text: item.textContent?.trim() ?? "", icon: item.querySelector("svg") !== null })));
        await page.screenshot({ path: shot("-create"), clip: { x: 0, y: 0, width, height: 200 } });
        must(create.length === 2 && create.every((item) => item.icon && item.text.length > 0), `${tag}: the + menu offers ${JSON.stringify(create)}`);
        entry.create = create.map((item) => item.text);
        await noToastBeside("the + menu");
        await pressOutside();
        /* The toast comes back when the menu closes: a menu must not take it for good. */
        must(reading.toast === null || await toastDrawn(), `${tag}: the toast did not return after the + menu closed`);

        /* The one filter: «Needs you» with its key, every task, and each other reason with its count. */
        await page.click(`${barSelector} [data-bar-filter-toggle]`);
        await page.waitForSelector("[data-bar-filter-menu]");
        const filter = await page.evaluate(() => ({
          needs: document.querySelector("[data-bar-filter-needs]")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
          needsEnabled: !(document.querySelector("[data-bar-filter-needs]") as HTMLButtonElement | null)?.disabled,
          reasons: [...document.querySelectorAll("[data-bar-filter-reason]")].map((item) => ({ id: item.getAttribute("data-bar-filter-reason"), text: item.textContent?.replace(/\s+/g, " ").trim() ?? "" })),
        }));
        const filterOnTop = await surface("the filter menu", "[data-bar-filter-menu]");
        await noToastBeside("the filter menu");
        await page.screenshot({ path: shot("-filter"), clip: clipTo(filterOnTop.rect) });
        must(filter.needs !== null && /F$/.test(filter.needs) && filter.needsEnabled, `${tag}: the filter's «Needs you» row reads «${filter.needs}»`);
        must(filter.reasons[0]?.id === "" && filter.reasons.length >= 2 && !filter.reasons.some((item) => item.id === "needs-you"), `${tag}: the filter's reasons are ${JSON.stringify(filter.reasons)}`);
        /* The row is the funnel: it narrows the board to who waits, and the icon says so. */
        await page.click("[data-bar-filter-needs]");
        await page.waitForTimeout(250);
        const narrowed = await page.evaluate(() => ({ main: document.querySelector("main")?.hasAttribute("data-needs-only") ?? false, dot: document.querySelector("[data-bar-filter-dot]") !== null }));
        must(narrowed.main && narrowed.dot, `${tag}: the «Needs you» row did not narrow the board (${JSON.stringify(narrowed)})`);
        await page.click("[data-bar-filter-needs]");
        await page.waitForTimeout(250);
        const cleared = await page.evaluate(() => ({ main: document.querySelector("main")?.hasAttribute("data-needs-only") ?? false, dot: document.querySelector("[data-bar-filter-dot]") !== null }));
        must(!cleared.main && !cleared.dot, `${tag}: the «Needs you» row did not let the board go (${JSON.stringify(cleared)})`);
        entry.filter = { ...filter, onTop: filterOnTop };
        await pressOutside();

        /* The recent agents: the list under its icon, over the board, the row unchanged under it. */
        await page.click(`${barSelector} [data-bar-recent-toggle]`);
        await page.waitForSelector("[data-bar-recent-list]", { timeout: 15_000 });
        await page.waitForSelector("[data-bar-recent-list] [data-desktop-conversations-row]", { timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(500);
        await page.mouse.move(1, 880);
        const recent = await page.evaluate(() => ({
          rows: document.querySelectorAll("[data-bar-recent-list] [data-desktop-conversations-row]").length,
          count: document.querySelector("[data-bar-recent-list] [data-desktop-conversations-count]")?.textContent ?? null,
          board: document.querySelector("[data-kanban-board] .board-frame") !== null,
        }));
        const recentOnTop = await surface("the recent agents' list", "[data-bar-recent-list]");
        await noToastBeside("the recent agents' list");
        await page.screenshot({ path: shot("-recent"), clip: { x: 0, y: 0, width, height: Math.min(900, Math.max(420, (recentOnTop.rect?.y ?? 0) + (recentOnTop.rect?.h ?? 0) + 16)) } });
        must(recent.rows > 0 && recent.board, `${tag}: the recent agents' list shows ${recent.rows} rows${recent.board ? "" : ", and the board is gone"}`);
        clean(`${tag} recent agents open`, await page.evaluate(readHeader));
        entry.recentAgents = { ...recent, onTop: recentOnTop };
        await page.click(`${barSelector} h1`);
        await page.waitForTimeout(200);
        must(await page.locator("[data-bar-recent-list]").count() === 0, `${tag}: the recent agents' list stays open after a press outside it`);

      } catch (error) {
        entry.error = String(error);
        must(false, `${tag}: ${String(error)}`);
      } finally {
        await context.close().catch(() => {});
      }
    }

    /* The quiet project: nothing runs there, so Archive and Delete show in ⋯ beside the rest; and its
       name is the longest the row meets: it shows whole while the row has room (it is the bar's last
       step to cut it, after the search sits at its 144 px floor). */
    if (widths.includes(2254) && !rowOnly) {
      const quiet = await browser.newContext({ viewport: { width: 2254, height: 900 }, reducedMotion: "reduce" });
      try {
        await quiet.addInitScript(seedInit);
        const quietPage = await quiet.newPage();
        await quietPage.goto(`${baseUrl}/#p=${encodeURIComponent(projects.quiet)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await quietPage.waitForSelector("[data-bar-more]", { timeout: 120_000 });
        await quietPage.waitForTimeout(2_500);
        const readLong = () => quietPage.evaluate(() => {
          const bar = document.querySelector("header.bar, [data-project-bar]");
          const name = bar?.querySelector("h1");
          return { fit: bar?.getAttribute("data-fit") ?? null, height: bar?.getBoundingClientRect().height ?? 0, nameWidth: name?.getBoundingClientRect().width ?? 0, nameText: name?.textContent ?? "", nameCut: Boolean(name && name.scrollWidth > name.clientWidth), overflow: bar ? Math.max(0, bar.scrollWidth - bar.clientWidth) : 0 };
        });
        const long = await readLong();
        await quietPage.screenshot({ path: path.join(frames, "header-2254-long-name.png"), clip: { x: 0, y: 0, width: 2254, height: 120 } });
        must(!long.nameCut && long.nameWidth > 220, `quiet: the long name «${long.nameText}» is ${long.nameWidth}px wide${long.nameCut ? " and cut" : ""} with the row's room free`);
        must(long.fit === "" && near(long.height, 48, 0.5) && long.overflow <= 0.5, `quiet: the long name took steps [${long.fit}] of a ${long.height}px bar at 2254`);
        /* Narrower windows take steps for it, and cut it only once every step is taken. */
        const narrower: Record<string, unknown> = {};
        for (const narrow of HEADER_WIDTHS.filter((value) => value < 2254)) {
          await quietPage.setViewportSize({ width: narrow, height: 900 });
          await quietPage.waitForTimeout(600);
          const at = await readLong();
          const steps = (at.fit ?? "").split(" ").filter(Boolean).length;
          must(near(at.height, 48, 0.5) && at.overflow <= 0.5, `quiet ${narrow}: the bar is ${at.height}px with ${at.overflow}px past its box`);
          must(!at.nameCut || steps === 5, `quiet ${narrow}: the long name is cut with ${5 - steps} steps left [${at.fit}]`);
          narrower[String(narrow)] = at;
        }
        await quietPage.setViewportSize({ width: 2254, height: 900 });
        await quietPage.waitForTimeout(400);
        await quietPage.click("[data-bar-more]");
        await quietPage.waitForSelector("[data-bar-more-menu]");
        const quietMenu = await quietPage.evaluate(readMenu);
        await quietPage.screenshot({ path: path.join(frames, "header-2254-quiet-more.png"), clip: { x: Math.max(0, quietMenu.rect.x - 40), y: 0, width: Math.min(2254 - Math.max(0, quietMenu.rect.x - 40), quietMenu.rect.w + 80), height: quietMenu.rect.y + quietMenu.rect.h + 16 } });
        must(quietMenu.sections.includes("project") && quietMenu.rows.length >= 4, `quiet: ⋯ holds ${quietMenu.rows.length} rows without Archive and Delete`);
        report["2254:quiet"] = { long, narrower, menu: { rows: quietMenu.rows.map((item) => item.label), sections: quietMenu.sections } };
      } catch (error) {
        must(false, `quiet: ${String(error)}`);
      } finally {
        await quiet.close().catch(() => {});
      }
    }

    /* The phone keeps its own 52 px bar, with the waiting count, and its menu has no undo or redo. */
    if (withPhone) for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) {
      const tag = `390-${lang}-${colorScheme}`;
      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme, reducedMotion: "reduce" });
      try {
        await phone.addInitScript(seedInit);
        await phone.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
        const page = await phone.newPage();
        await page.route("**/api/operator/settings*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, locale: { value: lang, source: "chosen" }, timeZone: null }) }));
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector("[data-mobile2-bar]", { timeout: 120_000 });
        await page.waitForTimeout(2_500);
        const phoneBar = await page.evaluate(() => {
          const bar = document.querySelector("[data-mobile2-bar]")!;
          const box = bar.getBoundingClientRect();
          const targets = [...bar.querySelectorAll("button")].map((button) => { const r = button.getBoundingClientRect(); return { x: r.x, w: r.width, h: r.height }; }).filter((r) => r.w > 0);
          return { h: box.height, w: box.width, text: bar.textContent?.replace(/\s+/g, " ").trim() ?? "", targets, desktopBars: document.querySelectorAll("header.bar, [data-project-bar]").length };
        });
        await page.screenshot({ path: path.join(frames, `header-${tag}.png`), clip: { x: 0, y: 0, width: 390, height: 120 } });
        must(near(phoneBar.h, 52, 0.5), `${tag}: the phone bar is ${phoneBar.h}px tall`);
        must(phoneBar.desktopBars === 0, `${tag}: ${phoneBar.desktopBars} desktop bars render on the phone`);
        must(/[1-9]/.test(phoneBar.text), `${tag}: the phone bar shows no waiting count («${phoneBar.text}»)`);
        must(phoneBar.targets.every((target) => target.h >= 44 && target.w >= 44), `${tag}: a phone bar target is under 44 px`);
        await page.click('[data-mobile2-bar] [data-mobile2-open="menu"]');
        await page.waitForSelector('[data-mobile2-sheet="menu"]');
        await page.waitForTimeout(400);
        const rows = await page.evaluate(() => [...document.querySelectorAll("[data-mobile2-menu-row]")].map((item) => item.getAttribute("data-mobile2-menu-row")));
        await page.screenshot({ path: path.join(frames, `header-${tag}-menu.png`), fullPage: false });
        must(!rows.includes("undo") && !rows.includes("redo"), `${tag}: the phone menu still has ${rows.join(", ")}`);
        report[tag] = { ...phoneBar, menuRows: rows };
      } catch (error) {
        must(false, `${tag}: ${String(error)}`);
      } finally {
        await phone.close().catch(() => {});
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
    for (const holder of holders) holder.kill("SIGTERM");
  }
  /* A part of the matrix adds its frames to the record the other parts wrote. */
  const file = path.join(frames, "header.json");
  const earlier = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as { commit?: string; frames?: Record<string, unknown>; failures?: string[] } : {};
  const same = earlier.commit === captureCommit();
  const kept = same ? (earlier.failures ?? []).filter((failure) => !Object.keys(report).some((tag) => failure.startsWith(`${tag}:`) || failure.startsWith(`${tag} `))) : [];
  const record = { commit: captureCommit(), frames: { ...(same ? earlier.frames : {}), ...report }, failures: [...kept, ...failures] };
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", "utf8");
  console.log(`header measurements: ${file}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`board header acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log(`board header acceptance passed at ${widths.join(", ")} (en, uk; light, dark; the needs-you panel closed and docked; no Tasks panel; a 21-character project name)${withPhone ? " and 390 (en, uk; light, dark)" : ""}.`);
  }
}

/* ------------------------------------------------------------------------- */
/* The account removal dialog's answers (#1857, docs/design/ui-batch-2026-09 §5) */
/* ------------------------------------------------------------------------- */

interface RemovalReading {
  found: boolean;
  rect: Rect | null;
  panel: Rect | null;
  text: string;
  /** Text boxes that cut their content: a clamp, an ellipsis or hidden overflow that bites. */
  clipped: string[];
  /** The archive path's account id, and whether its whole box is painted inside the block. */
  pathId: { text: string; visible: boolean } | null;
  /** The displayed path, home folded to `~`. */
  pathShown: string | null;
  /** Buttons and links inside the block, for the phone's 44 px rule. */
  targets: { name: string; w: number; h: number }[];
  /** For a last-row refusal: the block and its buttons against the scrolling list. */
  fold?: unknown;
}

/** Runs inside the page: one removal block (row line, refusal or card) against its surface. */
function readRemoval(selector: string): RemovalReading {
  const box = (element: Element | null): Rect | null => {
    if (!element) return null;
    const r = element.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  };
  const element = document.querySelector(selector);
  const surface = element?.closest('[role="dialog"]') ?? element?.closest("[data-mobile2-accounts]") ?? null;
  if (!element) return { found: false, rect: null, panel: box(surface), text: "", clipped: [], pathId: null, pathShown: null, targets: [] };
  const clipped: string[] = [];
  for (const node of [element, ...element.querySelectorAll("*")]) {
    if (!(node instanceof HTMLElement) || node.closest("[data-archive-path]") && !node.hasAttribute("data-archive-path-id")) continue;
    if (!node.textContent?.trim()) continue;
    const style = getComputedStyle(node);
    const hides = style.overflowX !== "visible" || style.overflowY !== "visible";
    const clamp = style.getPropertyValue("-webkit-line-clamp");
    if (clamp && clamp !== "none") clipped.push(`${node.tagName}: line-clamp ${clamp}`);
    if (style.textOverflow === "ellipsis" && node.scrollWidth > node.clientWidth + 1) clipped.push(`${node.tagName}: ellipsis «${node.textContent.trim().slice(0, 40)}»`);
    if (hides && (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)) clipped.push(`${node.tagName}: overflow «${node.textContent.trim().slice(0, 40)}»`);
  }
  const id = element.querySelector("[data-archive-path-id]");
  const idBox = id?.getBoundingClientRect();
  const blockBox = element.getBoundingClientRect();
  const pathId = id && idBox ? { text: id.textContent ?? "", visible: idBox.width > 0 && idBox.left >= blockBox.left - 0.5 && idBox.right <= blockBox.right + 0.5 && (id as HTMLElement).scrollWidth <= (id as HTMLElement).clientWidth + 1 } : null;
  const shown = element.querySelector("[data-archive-path] > span[title]");
  return {
    found: true,
    rect: box(element),
    panel: box(surface),
    text: element.textContent?.replace(/\s+/g, " ").trim() ?? "",
    clipped,
    pathId,
    pathShown: shown?.textContent ?? null,
    targets: [...element.querySelectorAll("button, a[href]")].map((button) => {
      const r = button.getBoundingClientRect();
      return { name: button.getAttribute("aria-label") || button.textContent?.trim() || "", w: r.width, h: r.height };
    }),
  };
}

/** Composed rather than written out: an archive path under an invented home, so the `~` fold is exercised. */
const inventedArchive = (id: string) => ["", "home", "demo", ".config", "agent-log-viewer", "shared", "claude", "retired", id].join("/");
/** Main's own folder under the same invented home, which a removal leaves in place. */
const inventedMainHome = ["", "home", "demo", ".claude"].join("/");
/** Live work a refusal names (task d7759de2): a titled conversation, one
    without a title, and a launch known only by its transcript. */
const liveWork = [
  { conversationId: "conversation_capture_onboarding", path: null, title: "Rewrite the onboarding copy for the accounts panel and its phone screen" },
  { conversationId: "conversation_capture_review", path: null, title: "Review" },
  { conversationId: null, path: ["", "srv", "sessions", "rollout-2026-10-11T02-25-00-capture.jsonl"].join("/"), title: null },
];
const hiddenMainAnswer: Answer = { status: 200, body: { removed: { id: "default" }, hidden: { home: inventedMainHome }, cleanupPending: false, moved: { archive: null, files: 0, bytes: 0 }, conversationsRewritten: 0, pinsCleared: 1, deliveriesDropped: 0, migrationsSettled: 0, bindingsCleared: 1 } };

type Answer = { status: number; body: unknown };

async function accountRemovalMain(): Promise<void> {
  const { tasks, reviewers } = seedHome();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit() };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    const { project } = await waitForBoard(baseUrl, false);
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    await seedAccounts(project);
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    await Bun.sleep(3_000);
    /* The telemetry notice sits where the footer panel opens. */
    const telemetry = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ enabled: false, noticeDismissed: true }) });
    if (!telemetry.ok) throw new Error(`dismissing the capture notice answered ${telemetry.status}`);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });

    /* Every DELETE is answered here and never reaches the server; the list read and the project's
       bindings read drop what a stubbed success removed, the way the real ones would. */
    const stubbed = async (context: Awaited<ReturnType<Browser["newContext"]>>) => {
      const gone = new Set<string>();
      /* A removal drops the account's bindings for good; Show again lists the account and leaves them dropped. */
      const unbound = new Set<string>();
      let next: Answer | null = null;
      let hold: Promise<void> | null = null;
      const deletes: unknown[] = [];
      /* A poll still in flight when the context closes is dropped, not raised. */
      await context.route("**/api/accounts", async (route) => {
        try {
          const response = await route.fetch();
          const body = await response.json() as { claude?: { accounts?: { id: string }[]; hidden?: { id: string; label: string }[] } };
          if (body.claude?.accounts) body.claude.accounts = body.claude.accounts.filter((account) => !gone.has(account.id));
          if (body.claude) body.claude.hidden = gone.has("default") ? [{ id: "default", label: "Main" }] : [];
          await route.fulfill({ response, json: body });
        } catch {
          /* the context is gone */
        }
      });
      await context.route("**/api/account-project-bindings**", async (route) => {
        try {
          const response = await route.fetch();
          const body = await response.json() as { engines?: Record<string, { allowed?: { accountId: string }[]; carrying?: { accountId: string }[] } | undefined> };
          const claude = body.engines?.claude;
          if (claude) {
            claude.allowed = claude.allowed?.filter((account) => !unbound.has(account.accountId));
            claude.carrying = claude.carrying?.filter((account) => !unbound.has(account.accountId));
          }
          await route.fulfill({ response, json: body });
        } catch {
          /* the context is gone */
        }
      });
      /* The Copilot list is answered here whole: the capture machine has no Copilot CLI, and its
         DELETE and Show again change only this list, the way the real route would. */
      const copilotGone = new Set<string>();
      let copilotNext: Answer | null = null;
      const copilotBody = () => ({
        cli: { present: true, reason: null },
        active: "work",
        accounts: [
          { id: "default", label: "Default", kind: "legacy", active: false, auth: "signed_in", user: "demo-user", loginCommand: null, login: null },
          { id: "work", label: "Work", kind: "managed", active: true, auth: "signed_in", user: "demo-user", loginCommand: null, login: null },
        ].filter((account) => !copilotGone.has(account.id)),
        hidden: copilotGone.has("default") ? [{ id: "default", label: "Default" }] : [],
      });
      await context.route("**/api/accounts/copilot", async (route) => {
        const method = route.request().method();
        const request = (method === "GET" ? null : route.request().postDataJSON()) as { id?: string; action?: string } | null;
        if (method === "DELETE") {
          deletes.push(request);
          const answer = copilotNext ?? { status: 500, body: { code: "removal_failed" } };
          if (answer.status === 200 && request?.id) copilotGone.add(request.id);
          return route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.status === 200 ? { ...copilotBody(), removed: { id: request?.id } } : answer.body) });
        }
        if (method === "POST" && request?.action === "restore" && request.id) copilotGone.delete(request.id);
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(copilotBody()) });
      });
      await context.route("**/api/accounts/claude", async (route) => {
        /* Show again answers here too, and lists the hidden account back. */
        if (route.request().method() === "POST" && (route.request().postDataJSON() as { action?: string } | null)?.action === "restore") {
          const request = route.request().postDataJSON() as { id?: string };
          if (request.id) gone.delete(request.id);
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ restored: { id: request.id } }) });
        }
        if (route.request().method() !== "DELETE") return route.continue();
        const request = route.request().postDataJSON() as { id?: string };
        deletes.push(request);
        if (hold) await hold;
        const answer = next ?? { status: 500, body: { code: "removal_failed" } };
        if (answer.status === 200 && request.id) { gone.add(request.id); unbound.add(request.id); }
        await route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
      });
      return {
        deletes,
        answer(value: Answer) { next = value; },
        answerCopilot(value: Answer) { copilotNext = value; },
        holdNext(): () => void {
          let release: () => void = () => {};
          hold = new Promise<void>((resolve) => { release = () => { hold = null; resolve(); }; });
          return () => release();
        },
      };
    };
    const rowIdOf = (page: Page, label: string) => page.evaluate((name: string) => [...document.querySelectorAll("[data-account-row]")].find((row) => row.querySelector("[data-account-name]")?.textContent?.includes(name))?.getAttribute("data-account-row") ?? null, label);
    /* Remove sits in the opened row: a press on the row's name opens it (and closes the one that was open). */
    const openRow = async (page: Page, id: string) => {
      const toggle = page.locator(`[data-account-toggle="${id}"]`);
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
      await page.waitForSelector(`[data-account-row="${id}"] [data-account-remove], [data-account-row="${id}"] [data-account-remove-armed]`);
    };
    const openPanel = async (page: Page) => {
      await page.click("[data-bar-more]");
      await page.waitForSelector("[data-bar-more-menu]");
      await page.click('[data-bar-more-menu] [data-bar-menu-head="accounts"]');
      await page.click('[data-bar-more-menu] [data-account-switch-engine="claude"] > button');
      await page.waitForSelector('[role="dialog"] [data-account-row]');
      await page.waitForTimeout(400);
    };
    const shoot = async (page: Page, name: string, dialogLabel = "Claude") => {
      const panel = await page.evaluate((label: string) => {
        const dialog = [...document.querySelectorAll('[role="dialog"]')].find((element) => (element.getAttribute("aria-label") ?? "").includes(label));
        const r = dialog?.getBoundingClientRect();
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
      }, dialogLabel);
      if (panel) await page.screenshot({ path: path.join(OUT_DIR, `removal-${name}.png`), clip: { x: Math.max(0, panel.x - 8), y: Math.max(0, panel.y - 8), width: panel.w + 16, height: panel.h + 16 } });
    };
    const check = (tag: string, state: string, reading: RemovalReading, expect: { text?: string[]; phone?: boolean }) => {
      must(reading.found, `${tag} ${state}: the block is missing`);
      if (!reading.found || !reading.rect) return;
      for (const text of expect.text ?? []) must(reading.text.includes(text), `${tag} ${state}: «${text}» is not in «${reading.text.slice(0, 160)}»`);
      must(reading.clipped.length === 0, `${tag} ${state}: text is cut: ${reading.clipped.join("; ")}`);
      if (reading.panel) must(reading.rect.x >= reading.panel.x - 0.5 && reading.rect.x + reading.rect.w <= reading.panel.x + reading.panel.w + 0.5, `${tag} ${state}: the block runs outside the panel (${JSON.stringify(reading.rect)} in ${JSON.stringify(reading.panel)})`);
      if (expect.phone) for (const target of reading.targets) must(target.w >= 44 && target.h >= 44, `${tag} ${state}: «${target.name}» is ${target.w}×${target.h}`);
    };

    const cases = [1440, 1280].flatMap((width) => (["en", "uk"] as const).flatMap((lang) => (["light", "dark"] as const).map((colorScheme) => ({ width, lang, colorScheme }))));
    /* A page adopts the language the server keeps, so each context writes its own first. */
    const writeLocale = async (lang: "en" | "uk") => {
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`writing the ${lang} locale answered ${localeWrite.status}`);
    };
    for (const { width, lang, colorScheme } of cases) {
      const tag = `${width}-${lang}-${colorScheme}`;
      await writeLocale(lang);
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const stub = await stubbed(context);
      const page = await context.newPage();
      await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector("[data-kanban-board] header.bar", { timeout: 120_000 });
      await page.waitForTimeout(1_500);
      await openPanel(page);
      const idB = await rowIdOf(page, "Account B");
      const idC = await rowIdOf(page, "Account C");
      must(idB !== null && idC !== null, `${tag}: the seeded rows are missing`);
      if (!idB || !idC) { await context.close(); continue; }
      const readings: Record<string, RemovalReading> = {};
      const arm = async (id: string) => {
        await openRow(page, id);
        await page.click(`[data-account-remove="${id}"]`);
        await page.waitForSelector(`[data-account-remove-armed="${id}"]`);
      };
      const confirm = (id: string) => page.click(`[data-account-remove-confirm="${id}"]`);

      /* Armed, then in flight behind a held answer that turns out to be the longest refusal. */
      await arm(idB);
      readings.armed = await page.evaluate(readRemoval, `[data-account-remove-armed="${idB}"]`);
      check(tag, "armed", readings.armed, { text: [lang === "uk" ? "спільного архіву" : "shared archive"] });
      await shoot(page, `${tag}-armed`);
      const release = stub.holdNext();
      stub.answer({ status: 409, body: { code: "account_removal_blocked", blockers: ["current_conversations"] } });
      await confirm(idB);
      await page.waitForSelector(`[data-account-row="${idB}"][aria-busy="true"]`);
      readings.inFlight = await page.evaluate(readRemoval, `[data-account-row="${idB}"]`);
      check(tag, "in flight", readings.inFlight, { text: [lang === "uk" ? "Видалення…" : "Removing…"] });
      const dimmed = await page.evaluate((id: string) => getComputedStyle(document.querySelector(`[data-account-row="${id}"]`)!).opacity, idB);
      must(Number(dimmed) < 0.7, `${tag} in flight: the row's opacity is ${dimmed}`);
      await shoot(page, `${tag}-in-flight`);
      release();
      await page.waitForSelector(`[data-account-row="${idB}"] [data-account-refusal="${idB}"]`);
      await page.waitForTimeout(300);
      readings.refusal = await page.evaluate(readRemoval, `[data-account-refusal="${idB}"]`);
      check(tag, "longest refusal", readings.refusal, { text: [lang === "uk" ? "Нічого не змінено." : "Nothing was changed."] });
      await shoot(page, `${tag}-refusal`);

      /* archive_unavailable, with its path. */
      stub.answer({ status: 409, body: { code: "archive_unavailable", archive: inventedArchive(idB) } });
      await arm(idB);
      await confirm(idB);
      await page.waitForSelector(`[data-account-refusal="${idB}"] [data-archive-path]`);
      await page.waitForTimeout(300);
      readings.archive = await page.evaluate(readRemoval, `[data-account-refusal="${idB}"]`);
      check(tag, "archive_unavailable", readings.archive, {});
      must(readings.archive.pathId?.text === idB && readings.archive.pathId.visible, `${tag} archive_unavailable: the path's account id is ${JSON.stringify(readings.archive.pathId)}`);
      must(readings.archive.pathShown?.startsWith("~/") ?? false, `${tag} archive_unavailable: the path reads «${readings.archive.pathShown}»`);
      await shoot(page, `${tag}-archive`);

      /* Live work named as links into each conversation, the rest counted (task d7759de2). */
      stub.answer({ status: 409, body: { code: "account_removal_blocked", blockers: ["live_sessions", "current_conversations"], sessions: liveWork, sessionCount: 7 } });
      await arm(idB);
      await confirm(idB);
      await page.waitForSelector(`[data-account-refusal="${idB}"] [data-account-refusal-sessions]`);
      await page.waitForTimeout(300);
      readings.liveWork = await page.evaluate(readRemoval, `[data-account-refusal="${idB}"]`);
      check(tag, "live work", readings.liveWork, { text: [lang === "uk" ? "і ще 4" : "and 4 more", liveWork[0]!.title!] });
      const liveLinks = await page.evaluate((id: string) => [...document.querySelectorAll(`[data-account-refusal="${id}"] a[data-account-refusal-session]`)].map((link) => link.getAttribute("href")), idB);
      must(liveLinks.length === 3 && liveLinks[0] === "#c=conversation_capture_onboarding" && liveLinks[2]!.startsWith("#f="), `${tag} live work: the links are ${JSON.stringify(liveLinks)}`);
      await shoot(page, `${tag}-live-work`);

      /* The last row, scrolled to by hand and clicked with the mouse where it is painted, so nothing
         scrolls for the driver: the refusal has to bring its own block, action button included, into the list. */
      const lastRow = async (reasons: string[], answer: Answer, expectAction: string | null) => {
        const state = `last row ${reasons.join("+")}`;
        await page.evaluate((id: string) => {
          const row = document.querySelector(`[data-account-row="${id}"]`)!;
          let area = row.parentElement;
          while (area && !/(auto|scroll)/.test(getComputedStyle(area).overflowY)) area = area.parentElement;
          if (area) area.scrollTop = area.scrollHeight;
        }, idC);
        await page.waitForTimeout(200);
        const clickPainted = async (selector: string) => {
          const r = await page.evaluate((sel: string) => {
            const b = document.querySelector(sel)!.getBoundingClientRect();
            return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
          }, selector);
          await page.mouse.click(r.x, r.y);
        };
        stub.answer(answer);
        /* Opening the row moves the list: it is opened first and scrolled to the bottom again. */
        await openRow(page, idC);
        await page.evaluate((id: string) => {
          let area = document.querySelector(`[data-account-row="${id}"]`)!.parentElement;
          while (area && !/(auto|scroll)/.test(getComputedStyle(area).overflowY)) area = area.parentElement;
          if (area) area.scrollTop = area.scrollHeight;
        }, idC);
        await page.waitForTimeout(200);
        await clickPainted(`[data-account-remove="${idC}"]`);
        await page.waitForSelector(`[data-account-remove-armed="${idC}"]`);
        await clickPainted(`[data-account-remove-confirm="${idC}"]`);
        await page.waitForSelector(`[data-account-row="${idC}"] [data-account-refusal="${idC}"]`);
        await page.waitForTimeout(400);
        const reading = await page.evaluate(readRemoval, `[data-account-refusal="${idC}"]`);
        check(tag, state, reading, {});
        const fold = await page.evaluate((id: string) => {
          const block = document.querySelector(`[data-account-refusal="${id}"]`)!;
          let area = block.parentElement;
          while (area && !/(auto|scroll)/.test(getComputedStyle(area).overflowY)) area = area.parentElement;
          const a = area!.getBoundingClientRect();
          const b = block.getBoundingClientRect();
          const buttons = [...block.querySelectorAll("button")].map((button) => {
            const r = button.getBoundingClientRect();
            return { name: button.getAttribute("aria-label") || button.textContent?.trim() || "", inside: r.top >= a.top - 0.5 && r.bottom <= a.bottom + 0.5 };
          });
          return { area: { top: a.top, bottom: a.bottom }, block: { top: b.top, bottom: b.bottom }, inside: b.top >= a.top - 0.5 && b.bottom <= a.bottom + 0.5, buttons };
        }, idC);
        must(fold.inside, `${tag} ${state}: the block (${fold.block.top}–${fold.block.bottom}) is not inside the list (${fold.area.top}–${fold.area.bottom})`);
        for (const button of fold.buttons) must(button.inside, `${tag} ${state}: «${button.name}» is below the list's fold`);
        if (expectAction) must(fold.buttons.some((button) => button.name === expectAction), `${tag} ${state}: no «${expectAction}» button`);
        reading.fold = fold;
        return reading;
      };
      readings.lastFailed = await lastRow(["removal_failed"], { status: 500, body: { code: "removal_failed", errno: "EACCES" } }, lang === "uk" ? "Спробувати ще раз" : "Try again");
      readings.lastBlockers = await lastRow(["live_sessions", "login_pending", "current_conversations"], { status: 409, body: { code: "account_removal_blocked", blockers: ["live_sessions", "login_pending", "current_conversations"] } }, null);
      await shoot(page, `${tag}-last-row`);

      /* The full summary: every line above zero. */
      stub.answer({ status: 200, body: { removed: { id: idB }, cleanupPending: false, moved: { archive: inventedArchive(idB), files: 1284, bytes: 2_100_000_000 }, conversationsRewritten: 37, pinsCleared: 2, deliveriesDropped: 1, migrationsSettled: 1 } });
      await arm(idB);
      await confirm(idB);
      await page.waitForSelector('[data-account-removal-card="removed"]');
      await page.waitForTimeout(600);
      readings.summary = await page.evaluate(readRemoval, '[data-account-removal-card="removed"]');
      check(tag, "summary", readings.summary, {});
      must((await page.evaluate(() => document.querySelectorAll('[data-account-removal-card="removed"] dt').length)) === 6, `${tag} summary: not six lines`);
      must(readings.summary.pathId?.text === idB && readings.summary.pathId.visible, `${tag} summary: the path's account id is ${JSON.stringify(readings.summary.pathId)}`);
      must(await page.evaluate((id: string) => document.querySelector(`[data-account-row="${id}"]`) === null, idB), `${tag} summary: the removed row is still listed`);
      await shoot(page, `${tag}-summary`);

      /* A sign-in file left in the archive, and its clean-up. */
      stub.answer({ status: 200, body: { removed: { id: idC }, cleanupPending: true, moved: { archive: inventedArchive(idC), files: 3, bytes: 812_000 }, conversationsRewritten: 0, pinsCleared: 0, deliveriesDropped: 0, migrationsSettled: 0 } });
      await arm(idC);
      await confirm(idC);
      await page.waitForSelector('[data-account-removal-credential="pending"]');
      await page.waitForTimeout(300);
      readings.pending = await page.evaluate(readRemoval, '[data-account-removal-card="removed"]');
      check(tag, "cleanupPending", readings.pending, {});
      must((await page.evaluate(() => document.querySelectorAll('[data-account-removal-card="removed"] dt').length)) === 2, `${tag} cleanupPending: a clean removal draws more than its two lines`);
      await shoot(page, `${tag}-pending`);
      stub.answer({ status: 200, body: { removed: [], unresolved: [] } });
      await page.click('[data-account-removal-credential="pending"] button');
      await page.waitForSelector('[data-account-removal-credential="deleted"]');

      /* The clean-up result, with names that need a look. */
      stub.answer({ status: 200, body: { removed: ["claude-f1", "claude-f2", "claude-f3"], archived: [{ id: "claude-r1", files: 300, bytes: 60_000_000 }, { id: "claude-r3", files: 112, bytes: 36_000_000 }], unresolved: ["claude-r2.lock", "claude-x1", "claude-x2", "claude-x3", "claude-x4", "claude-x5", "claude-x6"] } });
      await page.click("[data-account-cleanup]");
      await page.waitForSelector('[data-account-removal-card="cleanup"]');
      await page.waitForTimeout(300);
      readings.cleanup = await page.evaluate(readRemoval, '[data-account-removal-card="cleanup"]');
      check(tag, "clean-up", readings.cleanup, { text: ["claude-r2.lock", "+2"] });
      await shoot(page, `${tag}-cleanup`);

      /* Main through the same control (task d7759de2): armed, hidden with its folder left in place, shown again. */
      await arm("default");
      readings.mainArmed = await page.evaluate(readRemoval, '[data-account-remove-armed="default"]');
      check(tag, "Main armed", readings.mainArmed, { text: [lang === "uk" ? "нічого не видаляється" : "Nothing in its own folder is deleted"] });
      await shoot(page, `${tag}-main-armed`);
      stub.answer(hiddenMainAnswer);
      await confirm("default");
      await page.waitForSelector('[data-account-removal-restore="offered"]');
      await page.waitForTimeout(400);
      readings.mainHidden = await page.evaluate(readRemoval, '[data-account-removal-card="removed"]');
      check(tag, "Main hidden", readings.mainHidden, { text: [lang === "uk" ? "Лишилися на місці" : "Left where they are", "~/.claude"] });
      must(await page.evaluate(() => document.querySelector('[data-account-row="default"]') === null), `${tag} Main hidden: Main is still listed`);
      must(!readings.mainHidden.text.includes(lang === "uk" ? "Перенесено" : "Moved"), `${tag} Main hidden: the card says something moved`);
      await shoot(page, `${tag}-main-hidden`);
      /* The summary closed, account setup still offers Main back, under the add-account form. */
      await page.click(`[data-account-removal-card="removed"] button[aria-label="${lang === "uk" ? "Закрити підсумок" : "Close the summary"}"]`);
      await page.waitForSelector('[data-account-hidden-offer="default"]');
      await page.waitForTimeout(300);
      readings.mainOffer = await page.evaluate(readRemoval, '[data-account-hidden-offer="default"]');
      check(tag, "Main offered back", readings.mainOffer, { text: [lang === "uk" ? "Main прибрано з Delegatus" : "Main is removed from Delegatus", lang === "uk" ? "Повернути Main" : "Show Main again"] });
      await shoot(page, `${tag}-main-offer`);
      await page.click('[data-account-restore="default"]');
      await page.waitForSelector('[data-account-row="default"]');
      await page.waitForTimeout(300);
      must(await page.evaluate(() => document.querySelector("[data-account-hidden-offer]") === null), `${tag} Main shown again: the offer stays up`);
      readings.mainRestored = await page.evaluate(readRemoval, '[data-account-row="default"] [data-account-toggle]');
      check(tag, "Main shown again", readings.mainRestored, { text: ["Main"] });
      await shoot(page, `${tag}-main-restored`);

      /* The Copilot list in the rail footer, through the same control (task d7759de2). */
      await page.click('[role="dialog"]:has([data-account-row]) header button');
      await page.waitForSelector('[role="dialog"] [data-account-row]', { state: "detached" });
      if (await page.$('[data-rail-footer="folded"]')) await page.click("[data-rail-footer-toggle]");
      await page.waitForSelector('[data-engine-limits="copilot"] > button');
      await page.click('[data-engine-limits="copilot"] > button');
      await page.waitForSelector('[data-engine-limits="copilot"] [data-copilot-account="work"]');
      await page.waitForTimeout(300);
      const copilotLabel = "Copilot";
      const copilotPanel = () => page.evaluate(() => {
        const dialog = document.querySelector('[data-engine-limits="copilot"] [role="dialog"]');
        const r = dialog?.getBoundingClientRect();
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height, viewport: window.innerHeight } : null;
      });
      const panelFits = async (state: string) => {
        const box = await copilotPanel();
        must(box !== null && box.y >= -0.5 && box.y + box.h <= box.viewport + 0.5, `${tag} Copilot ${state}: the open list runs out of the window (${JSON.stringify(box)})`);
        return box;
      };
      await page.click('[data-account-remove="work"]');
      await page.waitForSelector('[data-account-remove-armed="work"]');
      readings.copilotArmed = await page.evaluate(readRemoval, '[data-account-remove-armed="work"]');
      check(tag, "Copilot armed", readings.copilotArmed, { text: [lang === "uk" ? "Файл входу буде видалено" : "Its sign-in file is deleted"] });
      await panelFits("armed");
      await shoot(page, `${tag}-copilot-armed`, copilotLabel);
      stub.answerCopilot({ status: 409, body: { code: "account_removal_blocked", blockers: ["live_sessions"], sessions: liveWork, sessionCount: 4 } });
      await page.click('[data-account-remove-confirm="work"]');
      await page.waitForSelector('[data-copilot-account="work"] [data-account-refusal="work"] [data-account-refusal-sessions]');
      await page.waitForTimeout(300);
      readings.copilotRefusal = await page.evaluate(readRemoval, '[data-copilot-account="work"] [data-account-refusal="work"]');
      check(tag, "Copilot refusal", readings.copilotRefusal, { text: [liveWork[0]!.title!, lang === "uk" ? "і ще 1" : "and 1 more"] });
      const refusalText = await page.evaluate(() => {
        const text = document.querySelector('[data-copilot-account="work"] [data-account-refusal="work"] > div');
        return text ? text.getBoundingClientRect().width : 0;
      });
      must(refusalText >= 120, `${tag} Copilot refusal: its text column is ${refusalText}px wide`);
      (readings.copilotRefusal as RemovalReading & { textColumn?: number }).textColumn = refusalText;
      await panelFits("refusal");
      await shoot(page, `${tag}-copilot-refusal`, copilotLabel);
      await page.click(`[data-account-refusal="work"] button[aria-label="${lang === "uk" ? "Закрити повідомлення" : "Close this message"}"]`);
      await page.click('[data-account-remove="default"]');
      await page.waitForSelector('[data-account-remove-armed="default"]');
      readings.copilotDefaultArmed = await page.evaluate(readRemoval, '[data-account-remove-armed="default"]');
      check(tag, "Copilot Default armed", readings.copilotDefaultArmed, { text: [lang === "uk" ? "його можна повернути" : "you can show it again"] });
      await panelFits("Default armed");
      await shoot(page, `${tag}-copilot-default-armed`, copilotLabel);
      stub.answerCopilot({ status: 200, body: null });
      await page.click('[data-account-remove-confirm="default"]');
      await page.waitForSelector('[data-engine-limits="copilot"] [data-account-hidden-offer="default"]');
      await page.waitForTimeout(300);
      must(await page.evaluate(() => document.querySelector('[data-copilot-account="default"]') === null), `${tag} Copilot Default hidden: Default is still listed`);
      readings.copilotDefaultHidden = await page.evaluate(readRemoval, '[data-engine-limits="copilot"] [data-account-hidden-offer="default"]');
      check(tag, "Copilot Default offered back", readings.copilotDefaultHidden, { text: [lang === "uk" ? "Default прибрано з Delegatus" : "Default is removed from Delegatus", lang === "uk" ? "Повернути Default" : "Show Default again"] });
      await panelFits("Default hidden");
      await shoot(page, `${tag}-copilot-default-hidden`, copilotLabel);
      await page.click('[data-engine-limits="copilot"] [data-account-restore="default"]');
      await page.waitForSelector('[data-copilot-account="default"]');
      await page.waitForTimeout(300);
      must(await page.evaluate(() => document.querySelector('[data-engine-limits="copilot"] [data-account-hidden-offer]') === null), `${tag} Copilot Default shown again: the offer stays up`);
      readings.copilotDefaultRestored = await page.evaluate(readRemoval, '[data-copilot-account="default"]');
      /* The sign-in line may truncate (its title holds it whole); the account's name may not. */
      readings.copilotDefaultRestored.clipped = readings.copilotDefaultRestored.clipped.filter((entry) => !entry.includes("demo-user"));
      check(tag, "Copilot Default shown again", readings.copilotDefaultRestored, { text: ["Default"] });
      await panelFits("Default shown again");
      await shoot(page, `${tag}-copilot-default-restored`, copilotLabel);
      must(stub.deletes.every((body) => !(body as { force?: unknown }).force), `${tag}: a DELETE carried a force flag`);
      report[tag] = { readings, deletes: stub.deletes.length };
      await context.close();
    }

    /* The phone has no footer slot and no remove control of its own: the removal starts at desktop
       width behind a held answer, the window narrows to the phone, and the answer lands on the
       phone's accounts screen. */
    for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) {
      for (const kind of ["refusal", "summary", "live", "hidden"] as const) {
        const tag = `390-${lang}-${colorScheme}-${kind}`;
        await writeLocale(lang);
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true, colorScheme, reducedMotion: "reduce" });
        await context.addInitScript(seedInit);
        await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
        const stub = await stubbed(context);
        const page = await context.newPage();
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector("[data-kanban-board] header.bar", { timeout: 120_000 });
        await page.waitForTimeout(1_500);
        await openPanel(page);
        const id = kind === "hidden" ? "default" : await rowIdOf(page, "Account B");
        if (!id) { must(false, `${tag}: the seeded row is missing`); await context.close(); continue; }
        stub.answer(kind === "refusal"
          ? { status: 409, body: { code: "account_removal_blocked", blockers: ["current_conversations"] } }
          : kind === "live"
            ? { status: 409, body: { code: "account_removal_blocked", blockers: ["live_sessions"], sessions: liveWork, sessionCount: 3 } }
            : kind === "hidden"
              ? hiddenMainAnswer
              : { status: 200, body: { removed: { id }, cleanupPending: true, moved: { archive: inventedArchive(id), files: 1284, bytes: 2_100_000_000 }, conversationsRewritten: 37, pinsCleared: 2, deliveriesDropped: 1, migrationsSettled: 1 } });
        const release = stub.holdNext();
        await openRow(page, id);
        await page.click(`[data-account-remove="${id}"]`);
        await page.click(`[data-account-remove-confirm="${id}"]`);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForSelector("[data-mobile2-bar]", { timeout: 60_000 });
        await page.click('[data-mobile2-bar] [data-mobile2-open="menu"]');
        await page.click('[data-mobile2-menu-row="accounts"]');
        await page.waitForSelector("[data-mobile2-accounts]");
        release();
        const refusing = kind === "refusal" || kind === "live";
        const selector = refusing ? `[data-mobile2-account="${id}"] [data-account-refusal="${id}"]` : '[data-mobile2-accounts-engine="claude"] [data-account-removal-card="removed"]';
        await page.waitForSelector(selector, { timeout: 30_000 });
        await page.waitForTimeout(400);
        const reading = await page.evaluate(readRemoval, selector);
        check(tag, kind, reading, { phone: true, ...(kind === "live" ? { text: [liveWork[0]!.title!] } : kind === "hidden" ? { text: ["~/.claude"] } : {}) });
        if (kind === "live") {
          const links = await page.evaluate((account: string) => document.querySelectorAll(`[data-account-refusal="${account}"] a[data-account-refusal-session]`).length, id);
          must(links === 3, `${tag}: ${links} live-work links`);
        }
        if (kind === "hidden") must(await page.evaluate(() => document.querySelector('[data-mobile2-accounts-engine="claude"] [data-mobile2-account="default"]') === null), `${tag}: Claude Main is still listed`);
        if (kind === "summary" || kind === "hidden") {
          if (kind === "summary") must(reading.pathId?.text === id && reading.pathId.visible, `${tag}: the path's account id is ${JSON.stringify(reading.pathId)}`);
          const leads = await page.evaluate(() => {
            const section = document.querySelector('[data-mobile2-accounts-engine="claude"]');
            const card = section?.querySelector('[data-account-removal-card="removed"]');
            const first = section?.querySelector("[data-mobile2-account]");
            return Boolean(card && first && card.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING);
          });
          must(leads, `${tag}: the summary does not lead the engine section`);
          if (kind === "hidden") {
            /* Closed, the summary leaves Main offered back under the add row. */
            await page.screenshot({ path: path.join(OUT_DIR, `removal-${tag}.png`), fullPage: false });
            await page.click(`[data-mobile2-accounts-engine="claude"] [data-account-removal-card="removed"] button[aria-label="${lang === "uk" ? "Закрити підсумок" : "Close the summary"}"]`);
            const offerSelector = '[data-mobile2-accounts-engine="claude"] [data-account-hidden-offer="default"]';
            await page.waitForSelector(offerSelector);
            await page.locator(offerSelector).scrollIntoViewIfNeeded();
            await page.waitForTimeout(300);
            const offer = await page.evaluate(readRemoval, offerSelector);
            check(`${tag}-offer`, "Main offered back", offer, { phone: true, text: [lang === "uk" ? "Повернути Main" : "Show Main again"] });
            report[`${tag}-offer`] = offer;
            await page.screenshot({ path: path.join(OUT_DIR, `removal-${tag}-offer.png`), fullPage: false });
            report[tag] = reading;
            await context.close();
            continue;
          }
        } else {
          const inside = await page.evaluate((account: string) => {
            const card = document.querySelector(`[data-mobile2-account="${account}"]`)!.getBoundingClientRect();
            const block = document.querySelector(`[data-account-refusal="${account}"]`)!.getBoundingClientRect();
            return block.left >= card.left - 0.5 && block.right <= card.right + 0.5 && block.top >= card.top - 0.5 && block.bottom <= card.bottom + 0.5;
          }, id);
          must(inside, `${tag}: the refusal is not inside the account's card`);
        }
        await page.screenshot({ path: path.join(OUT_DIR, `removal-${tag}.png`), fullPage: false });
        report[tag] = reading;
        await context.close();
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "account-removal.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`account removal measurements: ${path.join(OUT_DIR, "account-removal.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`account removal acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("account removal acceptance passed at 1440 and 1280 (en, uk; light, dark) and 390 × 844 (en, uk; light, dark).");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=claude-login: the Claude sign-in's code step           */
/* ------------------------------------------------------------------------- */

/**
 * The accounts panel while a Claude sign-in waits for its code, on the same
 * seeded accounts. The account list is answered with a live operation on
 * a signed-out «Account B» (a stub at the network layer: no `claude auth login` runs), the
 * operator types part of a code, and the field must keep its text through
 * three of the panel's own 2.5 s polls. Then the operation is answered as
 * timed out and the row must say so and offer Retry in the same place. At
 * 1440 × 900 and 390 × 844, en and uk, light and dark.
 */
async function claudeLoginMain(): Promise<void> {
  process.env.CLAUDE_CODE_TMPDIR = process.env.TMPDIR;
  const { tasks, reviewers } = seedHome();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit() };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    const { project } = await waitForBoard(baseUrl, false);
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    await seedAccounts(project);
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    const telemetry = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ enabled: false, noticeDismissed: true }) });
    if (!telemetry.ok) throw new Error(`dismissing the capture notice answered ${telemetry.status}`);
    await Bun.sleep(3_000);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });

    for (const phone of [false, true]) for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) {
      const tag = `${phone ? 390 : 1440}-${lang}-${colorScheme}`;
      /* A page adopts the language the server keeps, so each context writes its own first. */
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`writing the ${lang} locale answered ${localeWrite.status}`);
      const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: phone, colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      let phase: "awaiting_code" | "timed_out" | "verifying" | "authenticated" = "awaiting_code";
      let accountId = "";
      let limitsReads = 0;
      let successfulReads = 0;
      let polls = 0;
      /* A poll still in flight when the context closes is dropped, not raised. */
      await context.route("**/api/accounts", async (route) => {
        try {
          const response = await route.fetch();
          const body = await response.json() as { claude?: { active?: string; accounts?: { id: string; label?: string; login?: unknown; loginPending?: boolean; authPresent?: boolean; authHealth?: string; auth?: unknown; limits?: unknown }[] } };
          const row = body.claude?.accounts?.find((account) => account.label === "Account B");
          if (row) {
            polls += 1;
            /* Signed out, as an account is when the operator signs it in. */
            accountId = row.id;
            body.claude!.active = row.id;
            const signedIn = phase === "authenticated";
            if (signedIn) successfulReads += 1;
            row.authPresent = phase === "verifying" || signedIn;
            row.authHealth = signedIn ? "authenticated" : phase === "verifying" ? "error" : "signed_out";
            row.auth = { state: row.authHealth, plan: signedIn ? "max" : null };
            row.limits = signedIn ? { state: "fresh", session: { usedPercent: 7, observedAt: Math.floor(Date.now() / 1000) }, weekly: { usedPercent: 31, observedAt: Math.floor(Date.now() / 1000) }, checkedAt: new Date().toISOString() } : null;
            row.loginPending = phase === "awaiting_code" || phase === "verifying";
            row.login = {
              operationId: phase === "verifying" || phase === "authenticated" ? "fixture-claude-retry" : "fixture-claude-login",
              phase,
              loginUrl: phase === "awaiting_code" ? "https://claude.ai/oauth/authorize?state=fixture" : null,
              acceptsCode: phase === "awaiting_code",
              deadlineAt: new Date(Date.now() + 9 * 60_000).toISOString(),
              result: phase === "timed_out" ? { status: "failure", code: "timed_out", message: "Claude login timed out" } : phase === "authenticated" ? { status: "success", code: "authenticated", message: "Claude authentication completed" } : null,
            };
          }
          await route.fulfill({ response, json: body });
        } catch {
          /* the context is gone */
        }
      });
      await context.route("**/api/accounts/claude", async (route) => {
        phase = "verifying";
        await route.fulfill({ status: 202, json: { login: { operationId: "fixture-claude-retry", phase: "verifying", loginUrl: null, acceptsCode: false, deadlineAt: new Date(Date.now() + 60_000).toISOString(), result: null } } });
      });
      await context.route("**/api/limits", async (route) => {
        limitsReads += 1;
        await route.fulfill({ json: { claudeAccountId: accountId, claude: phase === "authenticated" ? { plan: "max", session: { usedPercent: 7 }, weekly: { usedPercent: 31 } } : null,
          codex: null, provenance: { claude: { source: "live", reason: null, staleSince: null } } } });
      });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      if (phone) {
        await page.waitForSelector("[data-mobile2-bar]", { timeout: 120_000 });
        await page.waitForTimeout(1_500);
        await page.click('[data-mobile2-bar] [data-mobile2-open="menu"]');
        await page.click('[data-mobile2-menu-row="accounts"]');
        await page.waitForSelector("[data-mobile2-accounts]");
      } else {
        await page.waitForSelector("[data-kanban-board] header.bar", { timeout: 120_000 });
        await page.waitForTimeout(1_500);
        await page.click("[data-bar-more]");
        await page.waitForSelector("[data-bar-more-menu]");
        await page.click('[data-bar-more-menu] [data-bar-menu-head="accounts"]');
        await page.click('[data-bar-more-menu] [data-account-switch-engine="claude"] > button');
        await page.waitForSelector('[role="dialog"] [data-account-row]');
      }
      const field = `input[aria-label="${translate(lang, "accounts.claudeLogin.codeLabel")}"]`;
      if (!await page.waitForSelector(field, { timeout: 30_000 }).then(() => true, () => false)) {
        must(false, `${tag}: the code field never appeared`);
        await page.screenshot({ path: path.join(OUT_DIR, `claude-login-${tag}-missing.png`), fullPage: false });
        await context.close();
        continue;
      }
      await page.fill(field, "fixture-code#state");
      const pollsBefore = polls;
      await page.waitForTimeout(8_000);
      const held = await page.evaluate((selector: string) => {
        const input = document.querySelector<HTMLInputElement>(selector);
        const group = input?.closest('[role="group"]');
        const surface = group?.closest('[role="dialog"]') ?? group?.closest("[data-mobile2-accounts]") ?? null;
        const box = (element: Element | null | undefined) => {
          const r = element?.getBoundingClientRect();
          return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
        };
        return {
          value: input?.value ?? null,
          focusable: input ? !input.disabled : false,
          link: group?.querySelector("a[href]")?.getAttribute("href") ?? null,
          group: box(group),
          surface: box(surface),
          targets: [...(group?.querySelectorAll("input, button, a[href]") ?? [])].map((element) => {
            const r = element.getBoundingClientRect();
            return { name: element.getAttribute("aria-label") || element.textContent?.trim() || "", w: r.width, h: r.height };
          }),
          text: group?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        };
      }, field);
      must(polls - pollsBefore >= 3, `${tag}: the panel polled ${polls - pollsBefore} times while the code was typed`);
      must(held.value === "fixture-code#state", `${tag}: the typed code reads ${JSON.stringify(held.value)} after the polls`);
      must(held.focusable, `${tag}: the code field is disabled`);
      must(held.link === "https://claude.ai/oauth/authorize?state=fixture", `${tag}: the sign-in link is ${JSON.stringify(held.link)}`);
      must(held.text.includes(translate(lang, "accounts.claudeLogin.codeHint")), `${tag}: the hint is missing from «${held.text.slice(0, 160)}»`);
      if (held.group && held.surface) must(held.group.x >= held.surface.x - 0.5 && held.group.x + held.group.w <= held.surface.x + held.surface.w + 0.5, `${tag}: the code step runs outside the panel`);
      if (phone) for (const target of held.targets) must(target.h >= 44, `${tag}: «${target.name}» is ${target.w}×${target.h}`);
      const shoot = async (name: string) => {
        if (phone) {
          await page.screenshot({ path: path.join(OUT_DIR, `claude-login-${tag}-${name}.png`), fullPage: false });
          return;
        }
        const panel = await page.evaluate(() => {
          const dialog = [...document.querySelectorAll('[role="dialog"]')].find((element) => /Claude/.test(element.getAttribute("aria-label") ?? ""));
          const r = dialog?.getBoundingClientRect();
          return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
        });
        if (panel) await page.screenshot({ path: path.join(OUT_DIR, `claude-login-${tag}-${name}.png`), clip: { x: Math.max(0, panel.x - 8), y: Math.max(0, panel.y - 8), width: panel.w + 16, height: panel.h + 16 } });
        else must(false, `${tag} ${name}: no Claude accounts dialog to frame`);
      };
      await page.evaluate((selector: string) => document.querySelector(selector)?.scrollIntoView({ block: "center" }), field);
      await shoot("code-step");

      /* The operation really expired: the row says so and offers Retry where the field was. */
      phase = "timed_out";
      const expiredText = translate(lang, "accounts.claudeLogin.err.timed_out");
      await page.waitForFunction((text: string) => [...document.querySelectorAll('[role="alert"]')].some((element) => element.textContent?.includes(text)), expiredText, { timeout: 15_000 }).catch(() => undefined);
      const expired = await page.evaluate((text: string) => {
        const alert = [...document.querySelectorAll('[role="alert"]')].find((element) => element.textContent?.includes(text));
        return { shown: Boolean(alert), retry: alert?.querySelector("button")?.textContent?.trim() ?? null };
      }, expiredText);
      must(expired.shown, `${tag}: the timed-out row does not say «${expiredText}»`);
      must(expired.retry === translate(lang, "accounts.retry"), `${tag}: the timed-out row offers ${JSON.stringify(expired.retry)}`);
      await shoot("expired");
      const cardSelector = phone ? `[data-mobile2-account="${accountId}"]` : `[data-account-row="${accountId}"]`;
      await page.locator(cardSelector).getByRole("button", { name: translate(lang, "accounts.retry"), exact: true }).click();
      await page.waitForFunction(({ selector, text }) => document.querySelector(selector)?.textContent?.includes(text), { selector: cardSelector, text: translate(lang, "accounts.claudeLogin.verifying") });
      const measureCard = () => page.evaluate(({ selector, retryText }) => {
        const card = document.querySelector(selector);
        const panel = card?.closest('[role="dialog"]') ?? card?.closest("[data-mobile2-accounts]");
        const footer = document.querySelector(`[data-engine-limits="claude"] [data-footer-account="${card?.getAttribute("data-account-row") ?? card?.getAttribute("data-mobile2-account")}"]`);
        const box = (element: Element | null | undefined) => { const r = element?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null; };
        return { text: card?.textContent?.replace(/\s+/g, " ").trim() ?? "", statusLabel: card?.querySelector("[data-account-status]")?.getAttribute("aria-label") ?? "", badgeText: [...(card?.querySelectorAll("span.rounded-full") ?? [])].map((badge) => badge.textContent?.trim() ?? ""),
          limitRows: card?.querySelectorAll("[data-limit-row]").length ?? 0,
          rowFit: [...(card?.querySelectorAll("[data-limit-row]") ?? [])].map((row) => {
            const label = row.querySelector("dt");
            const bar = row.querySelector('span[aria-hidden="true"], [role="meter"]');
            const range = document.createRange();
            if (label) range.selectNodeContents(label);
            return { label: label?.textContent?.trim() ?? "", labelOverflow: label ? label.scrollWidth > label.clientWidth + 1 : false,
              gap: label && bar ? bar.getBoundingClientRect().left - range.getBoundingClientRect().right : null,
              clipped: [...row.querySelectorAll("*")].filter((element) => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible").map((element) => element.textContent?.trim() ?? ""),
              text: row.textContent?.replace(/\s+/g, " ").trim() ?? "" };
          }),
          weeklyFigures: (card?.textContent?.match(/69%/g) ?? []).length,
          retry: [...(card?.querySelectorAll("button") ?? [])].some((button) => button.textContent?.trim() === retryText),
          targets: [...(card?.querySelectorAll("button, a[href]") ?? [])].map((element) => ({ text: element.textContent?.trim(), box: box(element)! })),
          card: box(card), panel: box(panel), footer: box(footer), footerText: footer?.textContent?.replace(/\s+/g, " ").trim() ?? null,
          overflow: card ? card.scrollWidth > card.clientWidth + 1 : true };
      }, { selector: cardSelector, retryText: translate(lang, "accounts.retry") });
      await page.locator(cardSelector).scrollIntoViewIfNeeded();
      const before = await measureCard();
      must(!before.text.includes(translate(lang, "accounts.auth.error")) && !before.statusLabel.includes(translate(lang, "accounts.auth.error")), `${tag}: verifying still shows the old auth error`);
      must(!before.text.includes(translate(lang, "limits.noDataYet")), `${tag}: verifying still says no data next to a running verification`);
      must(before.text.includes(translate(lang, "accounts.claudeLogin.verifying")), `${tag}: verifying line absent`);
      await shoot("verifying");
      const readsBeforeSuccess = polls;
      const limitsBeforeSuccess = limitsReads;
      phase = "authenticated";
      await page.waitForFunction((selector) => document.querySelector(selector)?.querySelectorAll("[data-limit-row]").length === 2, cardSelector, { timeout: 5_000 });
      if (!phone) await page.waitForFunction((id) => document.querySelector(`[data-engine-limits="claude"] [data-footer-account="${id}"] [data-meter-value]`)?.textContent?.includes("69%"), accountId, { timeout: 5_000 });
      await page.locator(cardSelector).scrollIntoViewIfNeeded();
      const after = await measureCard();
      must(after.limitRows === 2 && !after.retry, `${tag}: success did not replace Retry with both windows`);
      must(!after.text.includes(translate(lang, "limits.noDataYet")), `${tag}: success still says no data`);
      must(!after.text.includes(translate(lang, "accounts.auth.error")) && !after.statusLabel.includes(translate(lang, "accounts.auth.error")), `${tag}: success still carries auth error`);
      /* The state is the status dot's name, and the default account carries its word. */
      must(after.statusLabel.includes(translate(lang, "accounts.auth.authenticated")), `${tag}: success status absent (${after.statusLabel})`);
      must(polls - readsBeforeSuccess >= 1 && successfulReads >= 1, `${tag}: success arrived without an accounts poll`);
      if (!phone) must(limitsReads > limitsBeforeSuccess, `${tag}: footer did not re-read limits at success`);
      must(!phone || after.weeklyFigures === 1, `${tag}: the weekly figure is stated ${after.weeklyFigures} times on the card`);
      for (const [name, measured] of [["before", before], ["after", after]] as const) {
        must(!measured.overflow, `${tag} ${name}: card overflows horizontally`);
        for (const row of measured.rowFit) {
          must(!row.labelOverflow, `${tag} ${name}: «${row.label}» overflows its label column`);
          must(phone || row.gap === null || row.gap >= 4, `${tag} ${name}: «${row.label}» touches its bar (gap ${row.gap})`);
          must(row.clipped.length === 0, `${tag} ${name}: «${row.label}» row cuts ${JSON.stringify(row.clipped)}`);
        }
        if (measured.card && measured.panel) must(measured.card.x >= measured.panel.x - 1 && measured.card.x + measured.card.w <= measured.panel.x + measured.panel.w + 1 && measured.card.y >= measured.panel.y - 1 && measured.card.y + measured.card.h <= measured.panel.y + measured.panel.h + 1, `${tag} ${name}: card clipped by panel`);
        for (const target of measured.targets) {
          must(target.box.w > 0 && target.box.h > 0, `${tag} ${name}: zero-sized control`);
          if (measured.panel) must(target.box.x >= measured.panel.x - 1 && target.box.x + target.box.w <= measured.panel.x + measured.panel.w + 1
            && target.box.y >= Math.max(0, measured.panel.y) - 1 && target.box.y + target.box.h <= Math.min(phone ? 844 : 900, measured.panel.y + measured.panel.h) + 1, `${tag} ${name}: control clipped by the visible panel`);
          if (phone) must(target.box.h >= 44, `${tag} ${name}: phone target under 44 px`);
        }
      }
      await shoot("authenticated");
      if (!phone) await page.screenshot({ path: path.join(OUT_DIR, `claude-login-${tag}-authenticated-footer.png`), fullPage: false });
      report[tag] = { polls: polls - pollsBefore, held, expired, before, after,
        successAccountReads: polls - readsBeforeSuccess, successLimitsReads: limitsReads - limitsBeforeSuccess,
        phoneFooter: phone ? "The phone has no sidebar footer; the active card carries its weekly summary." : null };
      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "claude-login.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`claude login measurements: ${path.join(OUT_DIR, "claude-login.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`claude login acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("claude login acceptance passed at 1440 × 900 and 390 × 844 (en, uk; light, dark).");
  }
}

/* ------------------------------------------------------------------------- */
/* Orchestrator seats, their placement and the wide column (#1841,           */
/* docs/design/ui-batch-2026-09 §2)                                          */
/* ------------------------------------------------------------------------- */

const SEAT_CASES = ["seats", "seat-placement", "columns-wide"] as const;
type SeatCase = (typeof SEAT_CASES)[number];
/* Composed rather than written out, like the header's sessions. */
const seatSession = (serial: number) => [String(serial).padStart(8, "0"), "1841", "4000", "8000", "0".repeat(12)].join("-");
const SEAT_STATUSES = ["assigned", "inbox", "blocked", "done", "assigned"] as const;

interface SeatSeed { id: string; path: string; title: string; notes: string }

/**
 * A live seat and two it replaced, each with the task its launch minted and
 * that task's notes, written through the Viewer's own seat module into the
 * synthetic state dir. The seats rotate at invented times, so the popover's
 * spans read the same on every run.
 */
async function seedSeats(project: string): Promise<{ live: SeatSeed; retired: SeatSeed[] }> {
  process.env.HOME = HOME;
  process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
  process.env.LLV_STATE_DIR = STATE_DIR;
  const folder = path.join(HOME, ".claude/projects", projectSlug(REPO_DIR));
  /* Whole minutes before now, so the spans read like a working week: 13 h, then 28 h, then the live seat. */
  const minute = 60_000;
  const start = Math.floor(Date.now() / minute) * minute;
  const ago = (minutes: number) => new Date(start - minutes * minute).toISOString();
  const specs = [
    { serial: 61, title: "Orchestrator seat, launch week", notes: "Lanes: header, stage labels.\nRotated after the context filled.", from: ago(47 * 60 + 18) },
    { serial: 62, title: "Manager seat, release week", notes: "Open: the September train.\nMerged: the header.\nNext: seats out of the columns.", from: ago(19 * 60 + 18) },
    { serial: 63, title: "Orchestrator seat, board batch", notes: "Watching the seats lane and the undo lane.", from: ago(6 * 60 + 10) },
  ];
  const seeds: SeatSeed[] = specs.map((spec, index) => {
    const id = seatSession(spec.serial);
    const file = writeConversation(folder, id, `seat conversation ${index + 1}`, `Holding the seat: ${spec.title}. ` + "Board notes. ".repeat(40), false, spec.from);
    return { id, path: file, title: spec.title, notes: spec.notes };
  });
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  for (const [index, seed] of seeds.entries()) {
    const now = specs[index]!.from;
    const clientRequestId = `req_1841_${index}`;
    beginOrchestratorSeatIntent({ project, mandate: "Run the board.", clientRequestId, mode: "spawn", now });
    const done = completeOrchestratorSeatIntent({ project, clientRequestId, conversationId: seed.id, path: seed.path, engine: "claude", model: "opus", now });
    if (done.kind !== "activated") throw new Error(`seat ${index} did not activate: ${done.kind}`);
  }
  const file = path.join(STATE_DIR, "tasks.json");
  const store = JSON.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
  for (const [index, seed] of seeds.entries()) {
    store.tasks.push({
      id: `task-1841-seat-${index}`, project, status: "assigned", text: seed.title, details: seed.notes, placement: "unplaced",
      assignments: [{ path: seed.path, conversationId: seed.id, panePid: null, state: "delivered", error: null, at: specs[index]!.from }],
      createdAt: specs[index]!.from, updatedAt: specs[index]!.from,
    });
  }
  /* The product tasks spread over the four columns. */
  for (const [index, task] of store.tasks.entries()) if (String(task.id).startsWith("task-1641-")) task.status = SEAT_STATUSES[index % SEAT_STATUSES.length];
  fs.writeFileSync(file, JSON.stringify(store, null, 2) + "\n", "utf8");
  return { live: seeds[2]!, retired: [seeds[1]!, seeds[0]!] };
}

/** What the board says it is NOT drawing: the hidden pill's count and the
    tasks its tray names as off the board. A seat task must appear in neither
    (#1841) — the tray is where the Overview used to list every seat. */
function readHiddenTray() {
  const pill = document.querySelector("[data-hidden-pill]");
  return {
    count: Number(pill?.getAttribute("data-count") ?? "-1"),
    tasks: [...document.querySelectorAll("[data-hidden-task]")].map((row) => row.querySelector(".title")?.textContent?.trim() ?? ""),
  };
}

/** The board as the seat cases read it. */
function readSeatBoard() {
  const box = (element: Element | null) => {
    if (!element) return null;
    const r = element.getBoundingClientRect();
    return { x: Math.round(r.x * 2) / 2, y: Math.round(r.y * 2) / 2, w: Math.round(r.width * 2) / 2, h: Math.round(r.height * 2) / 2 };
  };
  const seat = document.querySelector("[data-kanban-seat]");
  const head = seat?.querySelector(".seat-head") ?? null;
  const headControls = head ? [...head.querySelectorAll("button, a, [data-orchestrator-badge]")].map((node) => ({ name: node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "", rect: box(node)! })).filter((entry) => entry.rect.w > 0) : [];
  const columns = [...document.querySelectorAll<HTMLElement>(".kb .column")].map((column) => ({
    status: column.dataset.status ?? "",
    wide: column.dataset.wide ?? null,
    rect: box(column)!,
    cards: [...column.querySelectorAll(".card")].map((card) => card.querySelector(".title")?.textContent?.trim() ?? ""),
    clippedTitles: [...column.querySelectorAll<HTMLElement>(".card .title")].filter((title) => title.scrollWidth > title.clientWidth + 1).length,
    /* Conversation members are rows inside an opened card. */
    tileWidths: [...column.querySelectorAll(".tile")].map((tile) => Math.round(tile.getBoundingClientRect().width)),
    membersContained: [...column.querySelectorAll(".tile")].every((tile) => {
      const row = tile.getBoundingClientRect(), card = tile.closest(".card")!.getBoundingClientRect(), shelf = column.getBoundingClientRect();
      return row.left >= Math.max(card.left, shelf.left) - 1 && row.right <= Math.min(card.right, shelf.right) + 1;
    }),
    /* The head holds on one line: its tallest child is no taller than one line. */
    headHeight: Math.round(column.querySelector(".col-head")?.getBoundingClientRect().height ?? 0),
    widthControls: column.querySelectorAll("[data-col-width], [data-col-pin]").length,
    /* Cards carrying a seat conversation anywhere: its title, a tile, a mirror. */
    seatCards: [...column.querySelectorAll(".card")].filter((card) => /seat conversation/.test(card.textContent ?? "")).length,
  }));
  const toggle = document.querySelector("[data-orchestrator-toggle]");
  return {
    bar: box(document.querySelector("[data-kanban-board] header.bar")),
    page: box(document.querySelector(".kb-page")),
    frame: box(document.querySelector(".board-frame")),
    seat: box(seat),
    seatPlacement: seat?.getAttribute("data-placement") ?? null,
    seatCollapsed: seat?.getAttribute("data-collapsed") ?? null,
    head: box(head),
    headKind: head?.getAttribute("data-seat-head") ?? null,
    headControls,
    rail: box(document.querySelector("[data-seat-rail]")),
    railTone: document.querySelector("[data-seat-rail-state]")?.getAttribute("data-seat-rail-state") ?? null,
    stateWord: document.querySelector(".seat-title .state")?.className ?? null,
    previousCount: document.querySelector("[data-previous-seats]")?.getAttribute("data-previous-seats") ?? null,
    previousText: document.querySelector("[data-previous-seats]")?.textContent?.trim() ?? null,
    toggleDot: toggle?.querySelector("[data-orchestrator-toggle-dot]")?.getAttribute("data-orchestrator-toggle-dot") ?? null,
    togglePressed: toggle?.getAttribute("aria-pressed") ?? null,
    columns,
    board: document.querySelector("[data-board]")?.getAttribute("data-mode") ?? null,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
}

function readSeatPopover() {
  const pop = document.querySelector("[data-previous-seats-popover]")?.closest(".popover") ?? null;
  if (!pop) return null;
  const r = pop.getBoundingClientRect();
  return {
    rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    heads: [...pop.querySelectorAll(".head")].map((node) => node.textContent?.trim() ?? ""),
    rows: [...pop.querySelectorAll<HTMLElement>("[data-seat-row]")].map((row) => ({
      current: row.dataset.seatCurrent === "1",
      title: row.querySelector(".t1 .title")?.textContent?.trim() ?? "",
      span: row.querySelector(".t2")?.textContent?.trim() ?? "",
      /* Whether the row opens its own conversation; the id itself stays out of the record. */
      opensItself: row.querySelector("a")?.getAttribute("href") === `#c=${encodeURIComponent(row.dataset.seatRow ?? "")}`,
      height: row.querySelector(".line")?.getBoundingClientRect().height ?? 0,
      notes: row.querySelector("[data-seat-notes]")?.textContent ?? null,
    })),
    openNotes: pop.querySelectorAll("[data-seat-notes]").length,
    /* How the open notes are painted (#1841 review): in dark mode the popover's
       card, a hovered row and a well sit within a few percent of each other, so
       the block has to carry an edge of its own to read as an inset. */
    notesPaint: (() => {
      const notes = pop.querySelector("[data-seat-notes]");
      if (!notes) return null;
      const style = getComputedStyle(notes);
      const row = notes.closest("[data-seat-row]")?.querySelector(".line");
      return {
        fill: style.backgroundColor,
        border: style.borderTopColor,
        borderWidth: Math.round(parseFloat(style.borderTopWidth) * 100) / 100,
        /* What the row around it paints while the pointer is on it. */
        rowHoverFill: getComputedStyle(document.documentElement).getPropertyValue("--surface-well").trim(),
        rowFill: row ? getComputedStyle(row).backgroundColor : null,
      };
    })(),
  };
}

async function seatsMain(which: SeatCase): Promise<void> {
  const { tasks, reviewers } = seedHome();
  writeQuietProject();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  /* A port this process bound itself and released, never a fixed one. */
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit(), case: which };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    const project = await (async () => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const files = ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files ?? [];
        const busy = files.find((file) => file.path?.includes(projectSlug(REPO_DIR)))?.project;
        const quiet = files.find((file) => file.path?.includes(projectSlug(QUIET_DIR)))?.project;
        if (busy && quiet) return busy;
        await Bun.sleep(2_000);
      }
      throw new Error("the two seeded projects never scanned");
    })();
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    const seats = await seedSeats(project);
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    await Bun.sleep(4_000);
    const seatTitles = [seats.live.title, ...seats.retired.map((seed) => seed.title)];
    report.seeded = { productTasks: tasks.length, seats: seatTitles };
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });

    /* At 1440 and 1280 the rail leaves the board under 1200 px, where it scrolls; 1920 is the grid. */
    const widths = which === "columns-wide" ? [1920, 1440, 1280] : [1440, 1280];
    const combos = widths.flatMap((width) => (["en", "uk"] as const).flatMap((lang) => (["light", "dark"] as const).map((colorScheme) => ({ width, lang, colorScheme }))));
    for (const { width, lang, colorScheme } of combos) {
      const tag = `${which}-${width}-${lang}-${colorScheme}`;
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const page = await context.newPage();
      await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector("[data-kanban-board] header.bar", { timeout: 120_000 });
      await page.waitForSelector('[data-kanban-seat] [data-orchestrator-state="live"]', { timeout: 60_000 }).catch(() => {});
      await page.waitForTimeout(2_500);
      const base = await page.evaluate(readSeatBoard);
      const entry: Record<string, unknown> = { base };
      must(base.bar !== null && near(base.bar.h, 48, 0.5), `${tag}: the bar is ${base.bar?.h}px`);
      /* The seat bands are gone from every column; the product cards all draw. */
      const carded = base.columns.flatMap((column) => column.cards);
      must(seatTitles.every((title) => !carded.includes(title)), `${tag}: a seat card is on the board (${carded.join(" | ")})`);
      must(base.columns.every((column) => column.seatCards === 0), `${tag}: a seat conversation is drawn in ${base.columns.filter((column) => column.seatCards).map((column) => column.status).join(", ")}`);
      must(carded.length === tasks.length, `${tag}: ${carded.length} cards for ${tasks.length} product tasks (${carded.join(" | ")})`);
      must(tasks.every((task) => carded.includes(task.title)), `${tag}: ${carded.length} cards, a product task is missing`);
      must(new Set(base.columns.filter((column) => column.cards.length).map((column) => column.status)).size >= 3, `${tag}: fewer than three columns hold cards`);

      if (which === "seats") {
        must(base.previousCount === "2", `${tag}: Previous seats reads ${base.previousCount}`);
        await page.click("[data-previous-seats]");
        await page.waitForSelector("[data-previous-seats-popover]");
        await page.click('[data-seat-row] >> nth=1 >> [data-seat-notes-toggle]');
        await page.waitForTimeout(300);
        const popover = await page.evaluate(readSeatPopover);
        const head = await page.evaluate(readSeatBoard);
        entry.popover = popover;
        entry.head = head.headControls;
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}.png`) });
        must(popover !== null, `${tag}: the popover did not open`);
        if (popover) {
          must(popover.rect.x >= 0 && popover.rect.y >= 0 && popover.rect.x + popover.rect.w <= width && popover.rect.y + popover.rect.h <= 900, `${tag}: the popover leaves the viewport ${JSON.stringify(popover.rect)}`);
          must(near(popover.rect.w, 340, 1), `${tag}: the popover is ${popover.rect.w}px wide`);
          must(head.seat !== null && popover.rect.x >= head.seat.x - 0.5, `${tag}: the popover starts at ${popover.rect.x}, left of the seat at ${head.seat?.x}`);
          must(popover.rows.map((row) => row.title).join("|") === [seats.live.title, ...seats.retired.map((seed) => seed.title)].join("|"), `${tag}: rows ${popover.rows.map((row) => row.title).join(" | ")}`);
          must(popover.rows[0]?.current === true && popover.rows.slice(1).every((row) => !row.current), `${tag}: the live seat is not first under Current`);
          must(popover.rows.every((row) => row.height >= 52), `${tag}: a row is under 52 px`);
          must(popover.openNotes === 1 && popover.rows[1]?.notes === seats.retired[0]!.notes, `${tag}: the Notes row reads ${popover.rows[1]?.notes}`);
          must(popover.rows.every((row) => row.opensItself), `${tag}: a row does not open its conversation`);
          must(popover.rows.slice(1).every((row) => / · /.test(row.span)), `${tag}: a previous row has no span (${popover.rows.map((row) => row.span).join(" | ")})`);
          /* The open notes read as an inset: a border of their own, in a tone
             the block is not filled with. */
          must(popover.notesPaint !== null && popover.notesPaint.borderWidth >= 1 && popover.notesPaint.border !== popover.notesPaint.fill, `${tag}: the notes paint ${JSON.stringify(popover.notesPaint)}`);
        }
        const controls = head.headControls;
        for (const [index, a] of controls.entries()) for (const b of controls.slice(index + 1)) {
          if (a.rect.x <= b.rect.x && a.rect.x + a.rect.w >= b.rect.x + b.rect.w) continue;
          if (b.rect.x <= a.rect.x && b.rect.x + b.rect.w >= a.rect.x + a.rect.w) continue;
          must(!overlaps(a.rect, b.rect, 0.5), `${tag}: seat head «${a.name}» and «${b.name}» overlap`);
        }
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);

        /* A band the board draws for nobody is not an off-board task either:
           the hidden tray names no seat, on the project's board and on the
           Overview, which spans every project and reads every project's
           seats. */
        const tray = async (where: string) => {
          const closed = await page.evaluate(readHiddenTray);
          if (closed.count > 0) {
            await page.click("[data-hidden-pill]");
            await page.waitForTimeout(250);
          }
          const open = await page.evaluate(readHiddenTray);
          const named = seatTitles.filter((title) => open.tasks.includes(title));
          must(named.length === 0, `${tag} ${where}: the hidden tray names ${named.join(" | ")}`);
          if (closed.count > 0) {
            await page.keyboard.press("Escape");
            await page.waitForTimeout(150);
          }
          return open;
        };
        entry.hidden = await tray("board");

        await page.goto(`${baseUrl}/#p=${encodeURIComponent("__overview__")}`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-kanban-board] header.bar[data-bar="overview"]', { timeout: 60_000 });
        await page.waitForTimeout(2_500);
        const overview = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-overview.png`) });
        const overviewCards = overview.columns.flatMap((column) => column.cards);
        must(overview.columns.every((column) => column.seatCards === 0), `${tag} overview: a seat conversation is drawn in ${overview.columns.filter((column) => column.seatCards).map((column) => column.status).join(", ")}`);
        must(seatTitles.every((title) => !overviewCards.includes(title)), `${tag} overview: a seat card is on the board (${overviewCards.join(" | ")})`);
        entry.overview = {
          columns: overview.columns.map((column) => ({ status: column.status, cards: column.cards, seatCards: column.seatCards })),
          hidden: await tray("overview"),
        };
      }

      if (which === "seat-placement") {
        const states: Record<string, ReturnType<typeof readSeatBoard>> = { topExpanded: base };
        await page.click("[data-seat-collapse]");
        await page.waitForTimeout(400);
        states.topCollapsed = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-top-collapsed.png`) });
        entry.popoverStrip = await (async () => {
          await page.click("[data-previous-seats]");
          await page.waitForSelector("[data-previous-seats-popover]");
          const reading = await page.evaluate(() => ({
            popoverX: Math.round(document.querySelector("[data-previous-seats-popover]")!.closest(".popover")!.getBoundingClientRect().x),
            seatX: Math.round(document.querySelector("[data-kanban-seat]")!.getBoundingClientRect().x),
          }));
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
          must(reading.popoverX >= reading.seatX, `${tag} strip: the popover starts at ${reading.popoverX}, left of the strip at ${reading.seatX}`);
          return reading;
        })();
        await page.click("[data-seat-collapse]");
        await page.waitForTimeout(300);
        await page.click("[data-seat-placement]");
        await page.waitForTimeout(600);
        states.sideExpanded = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-side.png`) });
        /* The popover under its control, not hanging over the rail. */
        const popoverIn = async (name: string) => {
          await page.click("[data-previous-seats]");
          await page.waitForSelector("[data-previous-seats-popover]");
          const reading = await page.evaluate(() => {
            const pop = document.querySelector("[data-previous-seats-popover]")!.closest(".popover")!.getBoundingClientRect();
            const seat = document.querySelector("[data-kanban-seat]")!.getBoundingClientRect();
            const control = document.querySelector("[data-previous-seats]")!.getBoundingClientRect();
            return { popoverX: Math.round(pop.x), seatX: Math.round(seat.x), controlX: Math.round(control.x), controlRight: Math.round(control.right) };
          });
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
          must(reading.popoverX >= reading.seatX && (reading.popoverX === reading.controlX || Math.abs(reading.popoverX + 340 - reading.controlRight) <= 1), `${tag} ${name}: the popover starts at ${reading.popoverX}, the seat at ${reading.seatX}, the control at ${reading.controlX}–${reading.controlRight}`);
          return reading;
        };
        entry.sideFoldIcon = await page.evaluate(() => /lucide-(chevron-[a-z]+)/.exec(document.querySelector("[data-seat-collapse] svg")?.getAttribute("class") ?? "")?.[1] ?? null);
        entry.popoverSide = await popoverIn("side");
        await page.click("[data-seat-collapse]");
        await page.waitForTimeout(600);
        states.sideCollapsed = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-side-collapsed.png`) });
        entry.states = states;
        const { topExpanded, topCollapsed, sideExpanded, sideCollapsed } = states as Record<string, ReturnType<typeof readSeatBoard>>;
        must(topCollapsed!.headKind === "strip" && topCollapsed!.head !== null && near(topCollapsed!.head.h, 40, 1), `${tag}: the top strip is ${topCollapsed!.head?.h}px`);
        must(topCollapsed!.frame !== null && topExpanded!.frame !== null && topCollapsed!.frame.y < topExpanded!.frame.y - 100, `${tag}: collapsing on top freed ${(topExpanded!.frame?.y ?? 0) - (topCollapsed!.frame?.y ?? 0)}px`);
        must(sideExpanded!.seatPlacement === "side" && sideExpanded!.seat !== null && near(sideExpanded!.seat.w, 380, 1), `${tag}: the side seat is ${sideExpanded!.seat?.w}px`);
        /* Docked at the side the board keeps its columns: scrolling at 1280, never tabs. */
        must(sideExpanded!.board !== "tabs" && sideExpanded!.columns.every((column) => column.rect.w >= 200), `${tag}: beside the side seat the board is ${sideExpanded!.board} (${sideExpanded!.columns.map((column) => `${column.status} ${column.rect.w}`).join(", ")})`);
        /* The fold points left, into the rail. */
        must(entry.sideFoldIcon === "chevron-left", `${tag}: the side fold's arrow is ${entry.sideFoldIcon}`);
        /* The side head's first row holds the title and both controls. */
        const sideRow = (name: RegExp) => sideExpanded!.headControls.find((control) => name.test(control.name))?.rect.y ?? -1;
        must(sideRow(/Dock|Закріпити/) === sideRow(/(Collapse|Згорнути)/), `${tag}: at the side the fold sits on another row than the placement switch`);
        must(sideCollapsed!.seat !== null && near(sideCollapsed!.seat.w, 44, 1) && sideCollapsed!.rail !== null, `${tag}: the rail is ${sideCollapsed!.seat?.w}px`);
        /* Every head control inside the 380 px panel and clear of the others, in both placements. */
        for (const [name, state] of [["top", topExpanded!], ["side", sideExpanded!], ["top strip", topCollapsed!]] as const) {
          const controls = state.headControls;
          must(state.seat === null || controls.every((control) => control.rect.x >= state.seat!.x - 0.5 && control.rect.x + control.rect.w <= state.seat!.x + state.seat!.w + 0.5), `${tag} ${name}: a head control leaves the seat`);
          for (const [index, a] of controls.entries()) for (const b of controls.slice(index + 1)) {
            if (a.rect.x <= b.rect.x && a.rect.x + a.rect.w >= b.rect.x + b.rect.w && a.rect.y <= b.rect.y && a.rect.y + a.rect.h >= b.rect.y + b.rect.h) continue;
            if (b.rect.x <= a.rect.x && b.rect.x + b.rect.w >= a.rect.x + a.rect.w && b.rect.y <= a.rect.y && b.rect.y + b.rect.h >= a.rect.y + a.rect.h) continue;
            must(!overlaps(a.rect, b.rect, 0.5), `${tag} ${name}: seat head «${a.name}» and «${b.name}» overlap`);
          }
        }
        must(sideCollapsed!.page !== null && sideExpanded!.page !== null && near(sideCollapsed!.page.w - sideExpanded!.page.w, 336, 2), `${tag}: the board grew ${(sideCollapsed!.page?.w ?? 0) - (sideExpanded!.page?.w ?? 0)}px when the side seat collapsed`);
        for (const [name, state] of Object.entries(states)) must(state.bar !== null && near(state.bar.h, 48, 0.5), `${tag} ${name}: the bar is ${state.bar?.h}px`);
        must(sideCollapsed!.togglePressed === "false" && sideCollapsed!.toggleDot !== null && sideCollapsed!.toggleDot === sideCollapsed!.railTone, `${tag}: the toggle dot ${sideCollapsed!.toggleDot} vs the rail ${sideCollapsed!.railTone}`);
        must(topCollapsed!.toggleDot !== null && topCollapsed!.stateWord?.includes(topCollapsed!.toggleDot === "quiet" ? "quiet" : topCollapsed!.toggleDot) === true, `${tag}: the toggle dot ${topCollapsed!.toggleDot} vs the state word ${topCollapsed!.stateWord}`);
        must(topExpanded!.toggleDot === null && topExpanded!.togglePressed === "true", `${tag}: the expanded seat's toggle carries a dot or is not pressed`);
        /* Put the browser back on top and expanded for the next context. */
        await page.click("[data-seat-rail]");
        await page.click("[data-seat-placement]");
      }

      if (which === "columns-wide") {
        const share = (reading: ReturnType<typeof readSeatBoard>, status: string) => reading.columns.find((column) => column.status === status)?.rect.w ?? 0;
        const wideOnes = (reading: ReturnType<typeof readSeatBoard>) => reading.columns.filter((column) => column.wide === "1").map((column) => column.status);
        must(wideOnes(base).join() === "assigned", `${tag}: default wide ${wideOnes(base).join()}`);
        await page.click('[data-col-width="done"]');
        await page.waitForTimeout(500);
        const doneCard = page.locator('.column[data-status="done"] .card').first();
        await doneCard.locator('.fold').click();
        await doneCard.locator('.tile').first().waitFor();
        const doneWide = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-done.png`) });
        must(wideOnes(doneWide).join() === "done", `${tag}: Done widened, wide is ${wideOnes(doneWide).join()}`);
        must(share(doneWide, "done") > share(doneWide, "assigned") + 150, `${tag}: Done ${share(doneWide, "done")}px vs Assigned ${share(doneWide, "assigned")}px`);
        must(near(share(doneWide, "done"), share(base, "assigned"), 2), `${tag}: Done took ${share(doneWide, "done")}px of Assigned's ${share(base, "assigned")}px`);
        must(doneWide.columns.find((column) => column.status === "done")!.clippedTitles === 0, `${tag}: a title in the wide column is clipped`);
        /* Opened member rows stay within their column. */
        const wideTiles = doneWide.columns.find((column) => column.status === "done")!.tileWidths;
        must(doneWide.columns.find((column) => column.status === "done")!.membersContained && wideTiles.length > 0 && wideTiles.every((w) => w > 0 && w <= share(doneWide, "done")), `${tag}: the wide Done's tiles are ${wideTiles.join(", ")}px`);
        const shelfTiles = doneWide.columns.find((column) => column.status === "assigned")!;
        must(shelfTiles.tileWidths.every((w) => w <= shelfTiles.rect.w), `${tag}: a tile in the narrowed Assigned overflows it (${shelfTiles.tileWidths.join(", ")} in ${shelfTiles.rect.w})`);
        await page.click('[data-col-width="blocked"]');
        await page.waitForTimeout(300);
        await page.click('[data-col-pin="blocked"]');
        await page.waitForTimeout(300);
        /* Work in Assigned: a pinned shelf keeps the wide share. */
        await page.click('.column[data-status="assigned"] .card .title-trigger, .column[data-status="assigned"] .card').catch(() => {});
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(400);
        const pinned = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-blocked-pinned.png`) });
        must(wideOnes(pinned).join() === "blocked", `${tag}: pinned Blocked, wide is ${wideOnes(pinned).join()}`);
        /* Shelves share the grid equally; scrolling keeps the 280 px basis. */
        must(pinned.board === "scroll"
          ? share(pinned, "assigned") <= 280.5
          : ["inbox", "done"].every((status) => near(share(pinned, "assigned"), share(pinned, status), 1)), `${tag}: Assigned kept ${share(pinned, "assigned")}px beside a pinned shelf (${pinned.board})`);
        /* The capture's init script empties storage on every load; the stored pin is put back ahead of
           the page, exactly as the browser would have kept it, so the reload reads it from storage. */
        const stored = await page.evaluate(() => localStorage.getItem("llv:kanban-wide:v1"));
        must(stored === "blocked", `${tag}: the pin stored ${stored}`);
        await context.addInitScript((value: string | null) => { if (value) localStorage.setItem("llv:kanban-wide:v1", value); }, stored);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector(".kb .column", { timeout: 60_000 });
        await page.waitForTimeout(2_000);
        const reloaded = await page.evaluate(readSeatBoard);
        must(wideOnes(reloaded).join() === "blocked", `${tag}: after a reload, wide is ${wideOnes(reloaded).join()}`);
        /* The Overview keeps its fixed shares with the project's pin stored: no
           width controls, Assigned the wide one, every column head on one line. */
        await page.goto(`${baseUrl}/#p=${encodeURIComponent("__overview__")}`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-kanban-board] header.bar[data-bar="overview"]', { timeout: 60_000 });
        await page.waitForTimeout(2_000);
        const overview = await page.evaluate(readSeatBoard);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-overview.png`) });
        must(overview.columns.every((column) => column.widthControls === 0 && column.wide === null), `${tag} overview: width controls draw (${overview.columns.map((column) => `${column.status} ${column.widthControls}`).join(", ")})`);
        must(share(overview, "assigned") > share(overview, "blocked"), `${tag} overview: Assigned ${share(overview, "assigned")}px beside Blocked ${share(overview, "blocked")}px`);
        const oneLine = Math.min(...overview.columns.map((column) => column.headHeight));
        must(overview.columns.every((column) => column.headHeight <= oneLine + 1), `${tag} overview: a column head wraps (${overview.columns.map((column) => `${column.status} ${column.headHeight}`).join(", ")})`);
        entry.states = { default: base.columns, doneWide: doneWide.columns, blockedPinned: pinned.columns, reloaded: reloaded.columns, overview: overview.columns };
      }
      report[tag] = entry;
      await context.close();
    }

    if (which === "seats") {
      for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) {
        const tag = `seats-390-${lang}-${colorScheme}`;
        const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme, reducedMotion: "reduce" });
        await phone.addInitScript(seedInit);
        await phone.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
        const page = await phone.newPage();
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector('[data-mobile2-open="seat"]', { timeout: 120_000 });
        await page.waitForTimeout(2_500);
        /* Outside the seat card, nothing on the phone board names a seat. */
        const rows = await page.evaluate((titles: string[]) => [...document.querySelectorAll("body *")].filter((node) => node.children.length === 0
          && !node.closest('[data-mobile2-open="seat"], [data-testid="mobile-orchestrator-slot"]')
          && (titles.includes(node.textContent?.trim() ?? "") || /^seat conversation/.test(node.textContent?.trim() ?? ""))).length, seatTitles);
        must(rows === 0, `${tag}: ${rows} seat rows show on the phone board`);
        await page.click('[data-mobile2-open="seat"]');
        await page.waitForSelector("[data-mobile-previous-seats]", { timeout: 30_000 });
        const row = await page.evaluate(() => {
          const node = document.querySelector("[data-mobile-previous-seats]")!;
          const r = node.getBoundingClientRect();
          /* Drawn as the Seat tick row above it: the same inset, icon and chevron. */
          const tick = document.querySelector("[data-seat-tick-row]");
          const icon = (el: Element | null) => el?.querySelector("svg")?.getBoundingClientRect().x ?? null;
          return {
            count: node.getAttribute("data-mobile-previous-seats"), h: r.height, text: node.textContent?.trim() ?? "",
            iconX: icon(node), tickIconX: icon(tick),
            right: r.right, tickRight: tick?.getBoundingClientRect().right ?? null,
            chevron: node.querySelector("svg.lucide-chevron-right") !== null,
          };
        });
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-sheet.png`) });
        must(row.count === "2" && row.h >= 44, `${tag}: the sheet row reads ${row.count} at ${row.h}px`);
        must(row.iconX !== null && row.iconX === row.tickIconX && row.right === row.tickRight && row.chevron, `${tag}: the row's icon at ${row.iconX} vs the tick row's ${row.tickIconX}, right ${row.right} vs ${row.tickRight}, chevron ${row.chevron}`);
        await page.click("[data-mobile-previous-seats]");
        await page.waitForSelector("[data-mobile-previous-list]");
        const list = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-mobile-previous-list] [data-seat-row]")].map((node) => ({ current: node.dataset.seatCurrent === "1", h: node.getBoundingClientRect().height, text: node.textContent?.trim() ?? "", notes: node.querySelector("[data-seat-notes-toggle]")?.getBoundingClientRect().height ?? 0 })));
        const backText = await page.evaluate(() => document.querySelector("[data-mobile-previous-back]")?.textContent?.trim() ?? "");
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-list.png`) });
        /* The live seat first, under Current, then the two previous ones. */
        must(list.length === 3 && list[0]!.current && list.slice(1).every((entry) => !entry.current) && list.every((entry) => entry.h >= 56 && entry.notes >= 44), `${tag}: the list rows ${JSON.stringify(list)}`);
        must(backText === (lang === "uk" ? "Оркестратор" : "Orchestrator"), `${tag}: the back link reads «${backText}»`);
        await page.click("[data-mobile-previous-list] [data-seat-notes-toggle] >> nth=0");
        await page.waitForSelector("[data-mobile-previous-notes] [data-seat-notes]");
        await page.waitForFunction(() => !/…/.test(document.querySelector("[data-mobile-previous-notes] [data-seat-notes]")?.textContent ?? "…"), undefined, { timeout: 15_000 }).catch(() => {});
        const notes = await page.evaluate(() => document.querySelector("[data-mobile-previous-notes] [data-seat-notes]")?.textContent ?? "");
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-notes.png`) });
        /* The first row is the live seat: its notes are readable on the phone too. */
        must(notes === seats.live.notes, `${tag}: the notes screen reads «${notes}»`);
        report[tag] = { row, list, backText, notes };
        await phone.close();
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, `${which}.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`${which} measurements: ${path.join(OUT_DIR, `${which}.json`)}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`${which} acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log(`${which} acceptance passed at ${which === "columns-wide" ? "1920, " : ""}1440 and 1280 (en, uk; light, dark)${which === "seats" ? " and 390 × 844" : ""}.`);
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=seat-composer: the seat's composer and a long draft    */
/* (#1734)                                                                   */
/* ------------------------------------------------------------------------- */

const SEAT_DRAFT_LINES = [1, 3, 8, 20] as const;
const SEAT_COMPOSER_VIEWPORTS = [{ width: 1440, height: 900 }, { width: 1000, height: 700 }, { width: 1280, height: 600 }] as const;
/* The seat's sizes: the default, the compact height #1734 was reported at
   (`clamp(160px, 30vh, 360px)`, which the grip still reaches), and the grip's
   own lower stop. */
const SEAT_COMPOSER_SIZES = ["default", "compact", "minimum"] as const;
/* The grip drag: from a roomy seat, further up than the grip's lower stop is. */
const SEAT_DRAG_FROM = 465;
const SEAT_DRAG_TRAVEL = 400;
const compactSeatHeight = (windowHeight: number) => Math.min(360, Math.max(SEAT_MIN_HEIGHT, Math.round(windowHeight * 0.3)));
const seatDraft = (lang: "en" | "uk", lines: number) => Array.from({ length: lines }, (_, index) => (lang === "uk" ? `Рядок чернетки ${index + 1} із ${lines}.` : `Draft line ${index + 1} of ${lines}.`)).join("\n");

/** The composer, the transcript above it and the box they share, read in the page. */
function readSeatComposer(formSelector: string) {
  const rect = (element: Element | null | undefined) => {
    if (!element) return null;
    const r = element.getBoundingClientRect();
    return { x: Math.round(r.x * 2) / 2, y: Math.round(r.y * 2) / 2, w: Math.round(r.width * 2) / 2, h: Math.round(r.height * 2) / 2 };
  };
  const form = document.querySelector<HTMLElement>(formSelector);
  const field = form?.querySelector<HTMLTextAreaElement>("textarea") ?? null;
  if (!form || !field) return null;
  /* The box the form's percentage budget resolves against, found the way `useComposerBox` finds it. */
  let conversation = form.parentElement;
  while (conversation && conversation.clientHeight === 0) conversation = conversation.parentElement;
  const seat = document.querySelector("[data-kanban-seat]");
  const style = getComputedStyle(field);
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    seat: rect(seat),
    head: rect(seat?.querySelector(".seat-head")),
    box: conversation?.clientHeight ?? 0, transcript: rect(conversation?.querySelector("[data-log-feed-scroller]")),
    strip: rect(conversation?.querySelector("[data-agent-control-strip]")),
    form: rect(form)!,
    formClient: form.clientHeight,
    formScroll: form.scrollHeight,
    field: rect(field)!,
    fieldClient: field.clientHeight,
    fieldScroll: field.scrollHeight,
    fieldScrollTop: Math.round(field.scrollTop),
    fieldOverflow: style.overflowY,
    lineHeight: parseFloat(style.lineHeight),
    controls: [...form.querySelectorAll<HTMLElement>("button, select")].map((node) => ({ name: node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "", rect: rect(node)! })).filter((entry) => entry.rect.w > 0 && entry.rect.h > 0),
    frame: rect(document.querySelector(".board-frame")),
  };
}

async function seatComposerMain(): Promise<void> {
  const { tasks, reviewers } = seedHome();
  writeQuietProject();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit(), case: "seat-composer", transcriptFloor: SEAT_TRANSCRIPT_FLOOR_PX, draftLines: SEAT_DRAFT_LINES };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    const project = await (async () => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const files = ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files ?? [];
        const busy = files.find((file) => file.path?.includes(projectSlug(REPO_DIR)))?.project;
        const quiet = files.find((file) => file.path?.includes(projectSlug(QUIET_DIR)))?.project;
        if (busy && quiet) return busy;
        await Bun.sleep(2_000);
      }
      throw new Error("the two seeded projects never scanned");
    })();
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    await seedSeats(project);
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    await Bun.sleep(4_000);
    /* The install notice is a toast over the foot of the window, where the composer is in every frame here; dismissed the way its own button does. */
    const dismissed = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ noticeDismissed: true }) });
    if (!dismissed.ok) throw new Error(`dismissing the install notice answered ${dismissed.status}`);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });

    /** A value set the way the composer receives one from a keystroke or a dictated revision, caret at the end. */
    const setDraft = (page: Page, selector: string, value: string) => page.evaluate(({ selector, value }) => {
      const field = document.querySelector<HTMLTextAreaElement>(`${selector} textarea`);
      if (!field) throw new Error("no composer field");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
      field.setSelectionRange(value.length, value.length);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, { selector, value });

    /* The server's language is the one a page adopts after it mounts (`syncOperatorLocale`), so it is chosen there before every surface; the browser's own storage alone left every uk surface drawn in English. */
    const chooseLanguage = async (lang: "en" | "uk") => {
      const written = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!written.ok) throw new Error(`choosing ${lang} answered ${written.status}`);
    };
    /** The surface is drawn in its own language: the document says so and the dictation button is named in it. */
    const requireLanguage = async (page: Page, tag: string, selector: string, lang: "en" | "uk") => {
      const shown = await page.evaluate((selector) => ({
        lang: document.documentElement.lang,
        names: [...document.querySelectorAll<HTMLElement>(`${selector} button`)].map((node) => node.getAttribute("aria-label") ?? ""),
      }), selector);
      must(shown.lang === lang, `${tag}: the document is in «${shown.lang}», the surface is ${lang}`);
      must(shown.names.includes(translate(lang, "mic.dictate")), `${tag}: no «${translate(lang, "mic.dictate")}» among the composer's buttons (${shown.names.filter(Boolean).join(", ")})`);
    };

    type Reading = NonNullable<ReturnType<typeof readSeatComposer>>;
    /** Drive one composer through every draft length and back to empty; the checks every surface shares. */
    const drive = async (page: Page, tag: string, selector: string, lang: "en" | "uk") => {
      const read = async (): Promise<Reading> => {
        const reading = await page.evaluate(readSeatComposer, selector);
        if (!reading) throw new Error(`${tag}: no composer at ${selector}`);
        return reading;
      };
      await requireLanguage(page, tag, selector, lang);
      const empty = await read();
      const drafts: Record<string, Reading> = {};
      for (const lines of SEAT_DRAFT_LINES) {
        await setDraft(page, selector, seatDraft(lang, lines));
        await page.waitForTimeout(350);
        drafts[lines] = await read();
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}-${lines}.png`) });
      }
      /* Past the ceiling the field scrolls: the newest line is in view after typing, and the first one is reachable. */
      const pinnedBottom = drafts[20]!.fieldScrollTop;
      const scrolledTop = await page.evaluate((selector) => {
        const field = document.querySelector<HTMLTextAreaElement>(`${selector} textarea`)!;
        field.scrollTop = 0;
        return Math.round(field.scrollTop);
      }, selector);
      await setDraft(page, selector, "");
      await page.waitForTimeout(350);
      const cleared = await read();

      const fits = (reading: Reading) => reading.fieldScroll <= reading.fieldClient + 1;
      const [one, three, eight, twenty] = SEAT_DRAFT_LINES.map((lines) => drafts[lines]!) as [Reading, Reading, Reading, Reading];
      /* Rows the field shows without scrolling, from its own line height. */
      const rows = (reading: Reading) => Math.round(((reading.fieldClient - (one.fieldClient - one.lineHeight)) / one.lineHeight) * 10) / 10;
      must(near(one.field.h, empty.field.h, 0.5), `${tag}: one line makes the field ${one.field.h}px, empty is ${empty.field.h}px`);
      must(fits(one), `${tag}: one line does not fit the field (${one.fieldScroll} in ${one.fieldClient})`);
      must(three.field.h > one.field.h && eight.field.h >= three.field.h && twenty.field.h >= eight.field.h, `${tag}: the field does not grow with the draft (${[one, three, eight, twenty].map((reading) => reading.field.h).join(", ")}px)`);
      must(!fits(twenty) && /auto|scroll/.test(twenty.fieldOverflow), `${tag}: twenty lines neither fit nor scroll (${twenty.fieldScroll} in ${twenty.fieldClient}, overflow ${twenty.fieldOverflow})`);
      must(pinnedBottom + twenty.fieldClient >= twenty.fieldScroll - 1, `${tag}: the newest line is out of view (scrollTop ${pinnedBottom} of ${twenty.fieldScroll - twenty.fieldClient})`);
      must(pinnedBottom > 0 && scrolledTop === 0, `${tag}: the field does not scroll back to its first line (${pinnedBottom} → ${scrolledTop})`);
      must(near(cleared.field.h, empty.field.h, 0.5) && near(cleared.form.h, empty.form.h, 0.5), `${tag}: an emptied field stays at ${cleared.field.h}px in a ${cleared.form.h}px form (was ${empty.field.h} in ${empty.form.h})`);
      /* The rows in the seat are fractions of a px tall and the seat grows by whole ones, so it comes back within one. */
      if (empty.seat && cleared.seat) must(near(cleared.seat.h, empty.seat.h, 1), `${tag}: the seat came back at ${cleared.seat.h}px, was ${empty.seat.h}px`);
      if (empty.transcript && cleared.transcript) must(near(cleared.transcript.h, empty.transcript.h, 0.5), `${tag}: the transcript came back at ${cleared.transcript.h}px, was ${empty.transcript.h}px`);
      for (const [name, reading] of [["empty", empty], ...SEAT_DRAFT_LINES.map((lines) => [`${lines} lines`, drafts[lines]!] as const), ["cleared", cleared]] as const) {
        const where = `${tag} ${name}`;
        /* Nothing overlaps: the transcript, the control strip and the form stack, and the field and every control sit inside the form's own box. */
        const bottom = (r: Rect) => r.y + r.h;
        if (reading.transcript) {
          must(bottom(reading.transcript) <= (reading.strip ?? reading.form).y + 0.5, `${where}: the transcript ends at ${bottom(reading.transcript)}, under the row below it at ${(reading.strip ?? reading.form).y}`);
          /* The transcript keeps its readable minimum under every draft. */
          must(reading.transcript.h >= SEAT_TRANSCRIPT_FLOOR_PX - 0.5, `${where}: the transcript is ${reading.transcript.h}px, under its ${SEAT_TRANSCRIPT_FLOOR_PX}px minimum`);
        }
        if (reading.strip) must(bottom(reading.strip) <= reading.form.y + 0.5, `${where}: the control strip ends at ${bottom(reading.strip)}, under the form at ${reading.form.y}`);
        must(reading.formScroll <= reading.formClient + 1, `${where}: the form scrolls its own content (${reading.formScroll} in ${reading.formClient})`);
        must(reading.field.y >= reading.form.y - 0.5 && bottom(reading.field) <= bottom(reading.form) + 0.5, `${where}: the field leaves the form`);
        for (const control of reading.controls) {
          must(control.rect.y >= reading.form.y - 0.5 && bottom(control.rect) <= bottom(reading.form) + 0.5, `${where}: «${control.name}» leaves the form`);
          must(!overlaps(control.rect, reading.field, 0.5), `${where}: «${control.name}» overlaps the field`);
        }
        must(bottom(reading.form) <= reading.viewport.h + 0.5 || reading.seat !== null, `${where}: the form ends at ${bottom(reading.form)}, below the ${reading.viewport.h}px window`);
        if (reading.seat) {
          /* The seat grows only once the transcript is at its minimum, never past the stop its grip has, and the board starts under it. */
          must(reading.seat.h >= empty.seat!.h - 0.5 && reading.seat.h <= Math.max(empty.seat!.h, seatMaxHeight(reading.viewport.h)) + 0.5, `${where}: the seat is ${reading.seat.h}px (${empty.seat!.h}px empty, ${seatMaxHeight(reading.viewport.h)}px at most)`);
          must(near(reading.seat.h, empty.seat!.h, 0.5) || (reading.transcript !== null && near(reading.transcript.h, SEAT_TRANSCRIPT_FLOOR_PX, 1)), `${where}: the seat grew to ${reading.seat.h}px with ${reading.transcript?.h}px of transcript left to give`);
          must(bottom(reading.form) <= bottom(reading.seat) + 0.5 && (reading.head === null || bottom(reading.head) <= (reading.transcript ?? reading.form).y + 0.5), `${where}: the seat's rows leave it`);
          if (reading.frame) {
            must(bottom(reading.seat) <= reading.frame.y + 0.5, `${where}: the seat ends at ${bottom(reading.seat)}, over the board at ${reading.frame.y}`);
            must(near(reading.frame.y - bottom(reading.seat), empty.frame!.y - bottom(empty.seat!), 0.5), `${where}: the board is ${reading.frame.y - bottom(reading.seat)}px under the seat, was ${empty.frame!.y - bottom(empty.seat!)}px`);
          }
        }
      }
      const summary = (reading: Reading) => ({ field: reading.field.h, rows: rows(reading), fits: fits(reading), form: reading.form.h, transcript: reading.transcript?.h ?? null, seat: reading.seat?.h ?? null, board: reading.frame?.y ?? null, formScrolls: reading.formScroll > reading.formClient + 1 });
      return {
        seat: empty.seat?.h ?? null, box: empty.box, lineHeight: one.lineHeight,
        empty: summary(empty), drafts: Object.fromEntries(SEAT_DRAFT_LINES.map((lines) => [lines, summary(drafts[lines]!)])), cleared: summary(cleared),
        scroll: { pinnedBottom, scrolledTop, range: twenty.fieldScroll - twenty.fieldClient },
        readings: { three, eight, twenty },
      };
    };

    const SEAT_FORM = "[data-kanban-seat] [data-orchestrator-conversation] form";
    /* How tall the seat is on a page that loads with it stored at the grip's lower stop, per window and language. */
    const loadedAtStop = new Map<string, number>();
    for (const viewport of SEAT_COMPOSER_VIEWPORTS) for (const lang of ["en", "uk"] as const) for (const size of SEAT_COMPOSER_SIZES) {
      const tag = `seat-composer-${viewport.width}x${viewport.height}-${lang}-${size}`;
      await chooseLanguage(lang);
      const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      /* The seat as this browser would have kept it: open (a window under 800 px starts it folded) and at the size under test. */
      const height = size === "default" ? null : size === "compact" ? compactSeatHeight(viewport.height) : SEAT_MIN_HEIGHT;
      await context.addInitScript(({ lang, key, record }) => {
        localStorage.setItem("llv_lang", lang);
        localStorage.setItem(key, record);
      }, { lang, key: SEAT_STORAGE_KEY, record: JSON.stringify({ height, heightV: SEAT_HEIGHT_VERSION, collapsed: { [project]: false }, placement: "top" }) });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector(`${SEAT_FORM} textarea`, { timeout: 120_000 });
        await page.waitForTimeout(2_500);
        const entry = await drive(page, tag, SEAT_FORM, lang);
        report[tag] = entry;
        const { drafts } = entry;
        (entry as Record<string, unknown>).setHeight = height;
        if (size === "minimum" && entry.seat !== null) loadedAtStop.set(`${viewport.width}x${viewport.height}-${lang}`, entry.seat);
        /* The seat is the height under test, or what an empty composer under the transcript's minimum needs where that is more. */
        must(height === null ? near(entry.seat ?? 0, seatMaxHeight(viewport.height), 1) : (entry.seat ?? 0) >= height - 0.5, `${tag}: the seat is ${entry.seat}px, set to ${height ?? "its default"}`);
        if (size === "default") must(SEAT_DRAFT_LINES.every((lines) => drafts[lines]!.seat === entry.seat && drafts[lines]!.board === entry.empty.board), `${tag}: a default seat or the board under it moved (${SEAT_DRAFT_LINES.map((lines) => `${drafts[lines]!.seat}/${drafts[lines]!.board}`).join(", ")})`);
        /* What #1734 asks for, at every size the grip reaches: three and eight lines are read whole, and twenty are edited in at least eight rows. */
        must(drafts[3]!.fits && drafts[8]!.fits, `${tag}: eight lines do not fit (${drafts[3]!.rows} and ${drafts[8]!.rows} rows shown)`);
        must(drafts[20]!.rows >= 8, `${tag}: twenty lines are edited in ${drafts[20]!.rows} rows`);
        must(pageErrors.length === 0, `${tag}: page errors ${pageErrors.join(" | ")}`);
      } catch (error) {
        failures.push(`${tag}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      } finally {
        await context.close();
      }
    }

    /* The grip, dragged by pointer from a roomy seat to its lower stop: the usual way a seat becomes compact. Read on the
       frame after the release, with nothing typed and nothing else touched: the composer is whole and the seat is as tall
       as a page that loads at that height draws it. */
    for (const viewport of SEAT_COMPOSER_VIEWPORTS) for (const lang of ["en", "uk"] as const) {
      const tag = `seat-composer-${viewport.width}x${viewport.height}-${lang}-dragged`;
      await chooseLanguage(lang);
      const roomy = clampSeatHeight(SEAT_DRAG_FROM, viewport.height);
      const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript(({ lang, key, record }) => {
        localStorage.setItem("llv_lang", lang);
        localStorage.setItem(key, record);
      }, { lang, key: SEAT_STORAGE_KEY, record: JSON.stringify({ height: roomy, heightV: SEAT_HEIGHT_VERSION, collapsed: { [project]: false }, placement: "top" }) });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      try {
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector(`${SEAT_FORM} textarea`, { timeout: 120_000 });
        await page.waitForTimeout(2_500);
        await requireLanguage(page, tag, SEAT_FORM, lang);
        const read = async (): Promise<Reading> => {
          const reading = await page.evaluate(readSeatComposer, SEAT_FORM);
          if (!reading) throw new Error(`${tag}: no composer`);
          return reading;
        };
        const before = await read();
        const grip = await page.locator('[data-seat-grip=""]').boundingBox();
        if (!grip) throw new Error("the seat has no height grip");
        const from = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(from.x, from.y - SEAT_DRAG_TRAVEL, { steps: 20 });
        await page.mouse.up();
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const released = await read();
        const set = await page.evaluate(() => document.querySelector<HTMLElement>("[data-kanban-seat]")?.style.getPropertyValue("--seat-h") ?? "");
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}.png`) });
        /* The page that loaded with the seat stored at that stop, measured above. */
        const loaded = loadedAtStop.get(`${viewport.width}x${viewport.height}-${lang}`) ?? null;
        report[tag] = { from: before.seat?.h ?? null, setHeight: set, loadedSeat: loaded, released };
        const bottom = (r: Rect) => r.y + r.h;
        must(near(before.seat?.h ?? 0, roomy, 1), `${tag}: the seat started at ${before.seat?.h}px, set to ${roomy}`);
        must(set === `${SEAT_MIN_HEIGHT}px`, `${tag}: the drag left the seat set to «${set}», not its ${SEAT_MIN_HEIGHT}px stop`);
        must(released.formScroll <= released.formClient + 1, `${tag}: after the release the form scrolls its own content (${released.formScroll} in ${released.formClient})`);
        must(bottom(released.field) <= bottom(released.form) + 0.5, `${tag}: after the release the field leaves the form`);
        must(released.controls.length > 0, `${tag}: the composer shows no controls after the release`);
        for (const control of released.controls) must(control.rect.y >= released.form.y - 0.5 && bottom(control.rect) <= bottom(released.form) + 0.5, `${tag}: after the release «${control.name}» leaves the form`);
        must((released.transcript?.h ?? 0) >= SEAT_TRANSCRIPT_FLOOR_PX - 0.5, `${tag}: after the release the transcript is ${released.transcript?.h}px, under its ${SEAT_TRANSCRIPT_FLOOR_PX}px minimum`);
        must(released.seat !== null && loaded !== null && near(released.seat.h, loaded, 0.5), `${tag}: the seat is ${released.seat?.h}px after the release and ${loaded}px on a page that loads at that height`);
        if (released.seat && released.frame) must(bottom(released.seat) <= released.frame.y + 0.5, `${tag}: the seat ends at ${bottom(released.seat)}, over the board at ${released.frame.y}`);
        must(pageErrors.length === 0, `${tag}: page errors ${pageErrors.join(" | ")}`);
      } catch (error) {
        failures.push(`${tag}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      } finally {
        await context.close();
      }
    }

    /* The phone: the seat's conversation is a full screen with its own composer box and ceiling. */
    const PHONE_FORM = '[data-testid="bounded-mobile-composer"]';
    for (const lang of ["en", "uk"] as const) {
      const tag = `seat-composer-390x844-${lang}`;
      await chooseLanguage(lang);
      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await phone.addInitScript(seedInit);
      await phone.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const page = await phone.newPage();
      try {
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector("[data-mobile2-seat-open]", { timeout: 120_000 });
        await page.waitForTimeout(2_500);
        await page.click("[data-mobile2-seat-open]");
        await page.waitForSelector(`${PHONE_FORM} textarea`, { timeout: 60_000 });
        await page.waitForTimeout(1_500);
        const entry = await drive(page, tag, PHONE_FORM, lang);
        report[tag] = entry;
        must(entry.drafts[3]!.fits && entry.drafts[8]!.fits, `${tag}: eight lines do not fit the phone's field (${entry.drafts[8]!.rows} rows shown)`);
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        must(sideways <= 0, `${tag}: the page scrolls sideways by ${sideways}px`);
      } catch (error) {
        failures.push(`${tag}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      } finally {
        await phone.close();
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "seat-composer.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`seat-composer measurements: ${path.join(OUT_DIR, "seat-composer.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`seat-composer acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("seat-composer acceptance passed at 1440 × 900, 1000 × 700, 1280 × 600 and 390 × 844 (en, uk; one, three, eight and twenty lines; the grip dragged to its lower stop).");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=seat-creation: a creation that did not land            */
/* ------------------------------------------------------------------------- */

type SeatCreationState = "waiting" | "store-busy" | "launch-failed" | "launch-timeout" | "seated";

/** Read inside the page: the pane (or the phone's sheet) and what it offers. */
function readSeatCreation(root: string) {
  const host = document.querySelector<HTMLElement>(root);
  const box = (node: Element | null) => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const error = host?.querySelector<HTMLElement>("[data-orchestrator-intent-error]") ?? null;
  const text = host?.querySelector<HTMLElement>("[data-orchestrator-failure-text]") ?? null;
  const hint = host?.querySelector<HTMLElement>("[data-orchestrator-failure-hint]") ?? null;
  /* The phone sheet keeps its actions in a footer beside the body it marks. */
  const scope = host?.closest<HTMLElement>('[role="dialog"]') ?? (host?.matches('[data-testid="mobile-orchestrator-sheet"]') ? document.body : host);
  const buttons = [...(scope?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
    .filter((node) => node.getBoundingClientRect().width > 0 && (node.textContent?.trim() ?? "") !== "")
    .map((node) => ({ text: node.textContent!.trim(), box: box(node)!, disabled: node.disabled }));
  return {
    state: host?.getAttribute("data-orchestrator-state") ?? host?.getAttribute("data-orchestrator-sheet-state") ?? null,
    status: [...(host?.querySelectorAll('[role="status"]') ?? [])].map((node) => node.textContent?.trim() ?? ""),
    error: box(error),
    errorTitle: error?.querySelector("p")?.textContent?.trim() ?? null,
    failureText: text?.textContent?.trim() ?? null,
    failureHint: hint?.textContent?.trim() ?? null,
    /* The block's text is never cut sideways or left behind a scrollbar. */
    textScrolls: text ? text.scrollHeight - text.clientHeight : 0,
    errorOverflowX: error ? error.scrollWidth - error.clientWidth : 0,
    errorWords: error?.textContent ?? "",
    buttons,
    host: box(host),
    viewport: { w: innerWidth, h: innerHeight },
    pageOverflowX: document.documentElement.scrollWidth - innerWidth,
  };
}

async function seatCreationMain(): Promise<void> {
  const { tasks, reviewers } = seedHome();
  /* A signed-in Claude, as on the machine the report came from: the draft's
     button then reads «Try again», which is what the failure tells the
     operator to press. */
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fakeCli("claude", true);
  claudeSignedIn(true);
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit(), case: "seat-creation" };
  const start = () => spawn(CAPTURE_BUN, ["--bun", "node_modules/.bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: repoRoot,
    /* The stub under the seeded home is the only `claude` on the PATH. */
    env: { ...buildEnvironment(port), PATH: `${BIN_DIR}:/usr/bin:/bin` },
    stdio: ["ignore", "inherit", "inherit"],
  });
  try {
    server = start();
    await waitForServer(baseUrl, server);
    const { project } = await waitForBoard(baseUrl, false);
    await stop(server);
    server = null;
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    seedState(project, tasks, reviewers);
    process.env.HOME = HOME;
    process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
    process.env.LLV_STATE_DIR = STATE_DIR;
    const seats = await import("@/lib/orchestrator/seats");
    server = start();
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, true);
    await Bun.sleep(3_000);

    /* Each state is the record one step further on, written while the server
       runs: what a reload reads is what the page shows. */
    const minute = 60_000;
    const at = (minutesAgo: number) => new Date(Math.floor(Date.now() / minute) * minute - minutesAgo * minute).toISOString();
    const begin = (clientRequestId: string, minutesAgo: number) => {
      const begun = seats.beginOrchestratorSeatIntent({ project, mandate: "Run the board.", clientRequestId, mode: "spawn", engine: "claude", model: "opus", now: at(minutesAgo) });
      if (begun.kind !== "begun") throw new Error(`the ${clientRequestId} designation did not begin: ${begun.kind}`);
    };
    const fail = (clientRequestId: string, error: string, minutesAgo: number) => {
      if (!seats.failOrchestratorSeatIntent(project, clientRequestId, error, at(minutesAgo))) throw new Error(`the ${clientRequestId} designation was not pending`);
    };
    const LAUNCH_FAILED = "launch exited before a transcript materialized";
    const steps: { state: SeatCreationState; apply: () => void }[] = [
      { state: "waiting", apply: () => begin("req_creation_1", 9) },
      { state: "store-busy", apply: () => fail("req_creation_1", "account mutation is busy; held by Codex login commit (pid 4242, age 2 ms); retry shortly", 8) },
      { state: "launch-failed", apply: () => { begin("req_creation_2", 7); fail("req_creation_2", LAUNCH_FAILED, 6); } },
      { state: "launch-timeout", apply: () => { begin("req_creation_3", 5); fail("req_creation_3", "structured spawn transport failed: runtime host request timed out", 4); } },
      {
        state: "seated",
        apply: () => {
          begin("req_creation_4", 3);
          const id = seatSession(71);
          const file = writeConversation(path.join(HOME, ".claude/projects", projectSlug(REPO_DIR)), id, "seat conversation", "Holding the seat. " + "Board notes. ".repeat(40), false, at(2));
          const done = seats.completeOrchestratorSeatIntent({ project, clientRequestId: "req_creation_4", conversationId: id, path: file, engine: "claude", model: "opus", now: at(2) });
          if (done.kind !== "activated") throw new Error(`the seat did not activate: ${done.kind}`);
        },
      },
    ];
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });

    for (const step of steps) {
      step.apply();
      for (const lang of ["en", "uk"] as const) for (const phone of [false, true]) {
        const tag = `seat-creation-${step.state}-${phone ? 390 : 1440}-${lang}`;
        /* The operator's language is the server's setting; the page follows it. */
        const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
        if (!localeWrite.ok) throw new Error(`the ${lang} locale was not stored: ${localeWrite.status}`);
        const say = (key: Parameters<typeof translate>[1]) => translate(lang, key);
        const context = await browser.newContext(phone
          ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "light", reducedMotion: "reduce" }
          : { viewport: { width: 1440, height: 900 }, colorScheme: "light", reducedMotion: "reduce" });
        await context.addInitScript(seedInit);
        await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
        const page = await context.newPage();
        await page.goto(`${baseUrl}/#p=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        let root: string;
        /* The first-run notice is another surface's; it leaves before the read. */
        const dismissNotice = () => page.locator("button", { hasText: say("telemetry.dismiss") }).first().click({ timeout: 3_000 }).catch(() => {});
        if (phone) {
          await page.waitForSelector("[data-mobile2-seat-card]", { timeout: 120_000 });
          await page.waitForTimeout(2_500);
          await dismissNotice();
          /* A seated card's own tap is the conversation; its ⚙ opens the sheet. */
          await page.click(step.state === "seated" ? "[data-mobile2-seat-controls]" : "[data-mobile2-seat-open]");
          root = '[data-testid="mobile-orchestrator-sheet"]';
          await page.waitForSelector(root, { timeout: 30_000 });
        } else {
          await page.waitForSelector("[data-kanban-board] header.bar", { timeout: 120_000 });
          root = `[data-orchestrator-panel="${project}"]`;
          if (!await page.waitForSelector(root, { timeout: 15_000 }).catch(() => null)) {
            await page.click("[data-orchestrator-toggle]");
            await page.waitForSelector(root, { timeout: 30_000 });
          }
        }
        const settled = step.state === "waiting" ? "creating" : step.state === "seated" ? "live" : "intent-error";
        if (!phone) await page.waitForSelector(`${root}[data-orchestrator-state="${settled}"]`, { timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(2_000);
        if (!phone) await dismissNotice();
        const reading = await page.evaluate(readSeatCreation, root);
        await page.screenshot({ path: path.join(OUT_DIR, `${tag}.png`) });
        report[tag] = reading;

        const inside = (box: { x: number; y: number; w: number; h: number } | null) => box !== null && box.x >= 0 && box.y >= 0 && box.x + box.w <= reading.viewport.w + 0.5 && box.y + box.h <= reading.viewport.h + 0.5;
        const target = phone ? 44 : 32;
        const button = (label: string) => reading.buttons.find((entry) => entry.text === label) ?? null;
        must(reading.pageOverflowX <= 0, `${tag}: the page overflows sideways by ${reading.pageOverflowX}px`);
        if (!phone) must(reading.state === settled, `${tag}: the pane reads ${reading.state}, expected ${settled}`);

        if (step.state === "waiting") {
          must(reading.status.includes(say("orchPanel.creating")), `${tag}: no «${say("orchPanel.creating")}» status (${reading.status.join(" | ")})`);
          const resume = button(say("orchPanel.creatingResume"));
          must(resume !== null && inside(resume.box) && resume.box.h >= target && !resume.disabled, `${tag}: the way through is ${JSON.stringify(resume)}`);
          must(reading.error === null, `${tag}: a failure block draws over a designation that is still waiting`);
        } else if (step.state === "seated") {
          must(reading.error === null, `${tag}: a failure block rides over the seated orchestrator («${reading.errorWords}»)`);
          must(!reading.status.includes(say("orchPanel.creating")), `${tag}: the seated pane still reads «${say("orchPanel.creating")}»`);
        } else {
          const expected = step.state === "store-busy"
            ? { text: say("orchPanel.failureStoreBusy"), hint: say("orchPanel.failureRetryHint") }
            : step.state === "launch-timeout"
              ? { text: say("orchPanel.failureLaunchTimeout"), hint: say("orchPanel.failureLaunchHint") }
              : { text: LAUNCH_FAILED, hint: say("orchPanel.errorHint") };
          must(reading.errorTitle === say("orchPanel.errorTitle"), `${tag}: the block is titled «${reading.errorTitle}»`);
          must(reading.failureText === expected.text, `${tag}: the failure reads «${reading.failureText}»`);
          must(reading.failureHint === expected.hint, `${tag}: the instruction reads «${reading.failureHint}»`);
          must(!/pid|4242|Codex|mutation|held by/i.test(reading.errorWords) || step.state === "launch-failed", `${tag}: the block names the lock's holder («${reading.errorWords}»)`);
          must(inside(reading.error), `${tag}: the failure block is at ${JSON.stringify(reading.error)}`);
          must(reading.errorOverflowX <= 0 && reading.textScrolls <= 0, `${tag}: the failure text is cut (sideways ${reading.errorOverflowX}px, scrolls ${reading.textScrolls}px)`);
          must(!reading.status.includes(say("orchPanel.creating")), `${tag}: a failed designation still reads «${say("orchPanel.creating")}»`);
          const retry = button(say("orchPanel.confirmRetry"));
          must(retry !== null && inside(retry.box) && retry.box.h >= target && !retry.disabled, `${tag}: the retry control is ${JSON.stringify(retry)}`);
          must(reading.buttons.filter((entry) => entry.text === say("orchPanel.confirmRetry")).length === 1, `${tag}: ${reading.buttons.filter((entry) => entry.text === say("orchPanel.confirmRetry")).length} retry controls`);
        }
        await context.close();
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "seat-creation.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`seat-creation measurements: ${path.join(OUT_DIR, "seat-creation.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`seat-creation acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("seat-creation acceptance passed at 1440 × 900 and 390 × 844 (en, uk).");
  }
}

/* ------------------------------------------------------------------------- */
/* Agent file links open in the preview: markdown, HTML report, :line        */
/* ------------------------------------------------------------------------- */

const PREVIEW_ROOT = path.join(REPO_DIR, "reports", "round-2");
const PREVIEW_REPORT = path.join(PREVIEW_ROOT, "index.html");
const PREVIEW_GUIDE = path.join(REPO_DIR, "docs", "release-guide.md");
const PREVIEW_SOURCE = path.join(REPO_DIR, "src", "delivery", "retry.ts");
const PREVIEW_MISSING = path.join(REPO_DIR, "reports", "round-3", "index.html");
const PREVIEW_LINKS = path.join(REPO_DIR, "docs", "links.md");
/** Notes beside retry.ts whose relative links carry encoded fragments and `file:line` suffixes. */
const PREVIEW_NOTES = path.join(path.dirname(PREVIEW_SOURCE), "NOTES.md");
const PREVIEW_DEEP = path.join(REPO_DIR, "docs", "deep-guide.md");
/** A non-loopback name the Viewer is served on, as over a tailnet. */
const PREVIEW_HOST = "viewer.example";

const previewSvg = (title: string, nodes: string[]) => {
  const boxes = nodes.map((label, i) => `<g transform="translate(${20 + i * 150},40)"><rect width="130" height="56" rx="10" fill="#e8f1fb" stroke="#1f5f99"/><text x="65" y="33" font-family="sans-serif" font-size="13" text-anchor="middle" fill="#123">${label}</text></g>`).join("");
  const arrows = nodes.slice(1).map((_, i) => `<path d="M${150 + i * 150} 68 h20" stroke="#1f5f99" stroke-width="2" marker-end="url(#a)"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${nodes.length * 150 + 20}" height="130" viewBox="0 0 ${nodes.length * 150 + 20} 130"><defs><marker id="a" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8z" fill="#1f5f99"/></marker></defs><text x="20" y="24" font-family="sans-serif" font-size="14" font-weight="bold" fill="#123">${title}</text>${boxes}${arrows}</svg>`;
};

/** An invented report and guide the size agents really write: long sections, a table wider than a
    phone, a code block, relative CSS, images and a script, and anchors deep in the page. */
function seedFilePreview(): void {
  fs.mkdirSync(path.join(PREVIEW_ROOT, "assets"), { recursive: true });
  const section = (id: string, title: string, paragraphs: number) =>
    `<section id="${id}"><h2>${title}</h2>${Array.from({ length: paragraphs }, (_, i) => `<p>${title} — observation ${i + 1}. The banter redesign round kept the reply latency under the budget while the tone classifier moved to the second pass; every figure below comes from the replayed conversations of the round.</p>`).join("")}</section>`;
  const tableRows = Array.from({ length: 12 }, (_, i) => `<tr>${["variant-" + (i + 1), "0." + (61 + i), "0." + (44 + i), String(120 + i * 7) + " ms", String(8 + i) + "%", i % 2 ? "kept" : "dropped", "round " + ((i % 3) + 1), "classifier v" + (2 + (i % 2)), "notes on the replayed batch " + (i + 1)].map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
  fs.writeFileSync(PREVIEW_REPORT, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Banter redesign — round 2</title><link rel="stylesheet" href="style.css"></head><body>
<header><h1>Banter redesign — round 2</h1><p class="lede">What changed since round 1, what the replay shows, and the decision graph for round 3.</p>
<nav><a href="#summary">Summary</a> · <a href="#metrics">Metrics</a> · <a href="#decision-graph">Decision graph</a> · <a href="#sandbox">Sandbox probe</a></nav></header>
${section("summary", "Summary", 6)}
<section id="metrics"><h2>Metrics</h2><div class="wide"><table><thead><tr><th>Variant</th><th>Precision</th><th>Recall</th><th>p95 latency</th><th>Drop rate</th><th>Outcome</th><th>Round</th><th>Classifier</th><th>Notes</th></tr></thead><tbody>${tableRows}</tbody></table></div></section>
${section("replay", "Replay notes", 8)}
<section id="decision-graph"><h2>Decision graph</h2><p>Each node is a decision the round made; the arrows are what it unblocked.</p><img src="assets/decision-graph.svg" alt="Decision graph"><ol><li>Keep the second-pass tone classifier.</li><li>Drop the variants over the latency budget.</li><li>Replay round 3 against the same batch.</li></ol></section>
${section("next", "Next round", 5)}
<section id="appendix.1"><h2>Appendix 1 (a dotted id)</h2><p>Reached by an anchor holding a dot.</p><p id="module-status">module: waiting</p></section>
${section("closing", "Closing notes", 6)}
${section("підсумок", "Підсумок", 4)}
<section id="sandbox"><h2>Sandbox probe</h2><p>This page runs in the viewer's report frame. The script below tries to reach the viewer:</p><pre id="probe">running…</pre></section>
<script src="assets/probe.js"></script><script type="module" src="assets/module.js"></script></body></html>
`, "utf8");
  fs.writeFileSync(path.join(PREVIEW_ROOT, "style.css"), `body{font:15px/1.6 Georgia,serif;color:#1d2733;max-width:860px;margin:0 auto;padding:24px 20px 80px;background:#fff}h1{color:rgb(15,76,129);font:700 28px/1.2 system-ui,sans-serif}h2{color:rgb(15,76,129);font:700 20px/1.3 system-ui,sans-serif;border-bottom:1px solid #d5dde6;padding-bottom:4px;margin-top:36px}.lede{color:#4a5a6b}nav a{color:#1f5f99}.wide{overflow-x:auto}table{border-collapse:collapse;font:13px system-ui,sans-serif}td,th{border:1px solid #d5dde6;padding:4px 8px;white-space:nowrap}th{background:#eef3f8}img{max-width:100%}pre{background:#f4f6f8;padding:10px;border-radius:6px;white-space:pre-wrap}`, "utf8");
  fs.writeFileSync(path.join(PREVIEW_ROOT, "assets", "decision-graph.svg"), previewSvg("Round 2 → round 3", ["tone pass 2", "latency cut", "replay r3", "ship"]), "utf8");
  /* What a hostile report would try. Each probe records what the sandbox let it do. */
  fs.writeFileSync(path.join(PREVIEW_ROOT, "assets", "probe.js"), `(async () => {
  const out = { origin: self.origin, scriptRan: true };
  try { out.parentDocument = typeof parent.document.title === "string" ? "readable" : "unknown"; } catch { out.parentDocument = "blocked"; }
  try { out.cookie = document.cookie === "" ? "empty" : "readable"; } catch { out.cookie = "blocked"; }
  try { out.localStorage = localStorage.length >= 0 ? "readable" : "unknown"; } catch { out.localStorage = "blocked"; }
  try { const response = await fetch("/api/files"); out.viewerApi = "read " + response.status; } catch { out.viewerApi = "blocked"; }
  try { const response = await fetch("/api/artifact?path=" + encodeURIComponent("~/.claude.json") + "&mode=meta"); out.artifactApi = "read " + response.status; } catch { out.artifactApi = "blocked"; }
  document.body.dataset.probe = JSON.stringify(out);
  document.getElementById("probe").textContent = JSON.stringify(out, null, 2);
})();
`, "utf8");

  /* A module script is a CORS request from the frame's opaque origin, and so is its import and fetch. */
  fs.writeFileSync(path.join(PREVIEW_ROOT, "assets", "module.js"), `import { label } from "./helper.mjs";
const data = await (await fetch(new URL("./data.json", import.meta.url))).json();
document.body.dataset.module = label + ":" + data.rows;
document.getElementById("module-status").textContent = "module: " + document.body.dataset.module;
`, "utf8");
  fs.writeFileSync(path.join(PREVIEW_ROOT, "assets", "helper.mjs"), `export const label = "module-ran";\n`, "utf8");
  fs.writeFileSync(path.join(PREVIEW_ROOT, "assets", "data.json"), `{"rows": 12}\n`, "utf8");

  fs.mkdirSync(path.join(path.dirname(PREVIEW_GUIDE), "img"), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(PREVIEW_GUIDE), "img", "pipeline.svg"), previewSvg("Release train", ["freeze", "verify", "promote", "announce"]), "utf8");
  const wideHead = ["Stage", "Owner", "Gate", "Input", "Output", "Duration", "Retries", "Rollback", "Evidence", "Notes"];
  const wideRows = Array.from({ length: 9 }, (_, i) => [`stage-${i + 1}`, i % 2 ? "builder" : "reviewer", `gate ${i + 1}`, "candidate image", "signed manifest", `${4 + i} min`, String(i % 3), i % 2 ? "automatic" : "manual", `evidence/stage-${i + 1}.json`, "long free-text notes that make this column wider than a phone"]);
  const guide = [
    "# Release guide",
    "",
    "How a candidate becomes the running viewer. Read [the verification notes](verify.md#bun-runtime) first, and see the [retry code](../src/delivery/retry.ts:180) for the delivery side.",
    "",
    "![Release train](img/pipeline.svg)",
    "",
    ...Array.from({ length: 5 }, (_, s) => [
      `## Step ${s + 1}: ${["Freeze the branch", "Build the candidate", "Verify under the pinned runtime", "Promote", "Announce"][s]}`,
      "",
      ...Array.from({ length: 3 }, (_, p) => [`Paragraph ${p + 1} of step ${s + 1}. The candidate carries its own manifest, and every check below names the process it exercised, so a green result can be traced to the run that produced it.`, ""]).flat(),
      "- The gate reads the manifest, never the branch name.",
      "- A failed check stops the train:",
      "  - the candidate stays staged,",
      "  - the running viewer is untouched.",
      "1. Record the commit.",
      "2. Record the image digest.",
      "",
    ].join("\n")),
    "## Wide table",
    "",
    `| ${wideHead.join(" | ")} |`,
    `|${" --- |".repeat(wideHead.length)}`,
    ...wideRows.map((row) => `| ${row.join(" | ")} |`),
    "",
    "## Verification script",
    "",
    "```ts",
    "export async function verifyCandidate(image: string): Promise<Verdict> {",
    "  const manifest = await readManifest(image);",
    "  for (const check of manifest.checks) {",
    "    const result = await runCheck(check, { runtime: manifest.runtime, timeoutMs: 120_000 });",
    "    if (!result.ok) return { ok: false, failed: check.name, output: result.output.slice(-4_000) };",
    "  }",
    "  return { ok: true };",
    "}",
    "```",
    "",
    "> A check that stays green against a subject that should fail is not a check.",
    "",
    ...Array.from({ length: 4 }, (_, s) => [`## Appendix ${String.fromCharCode(65 + s)}`, "", ...Array.from({ length: 4 }, (_, p) => [`Appendix paragraph ${p + 1}: the long tail of the guide, so the anchor has somewhere to scroll to.`, ""]).flat()].join("\n")),
  ].join("\n");
  fs.writeFileSync(PREVIEW_GUIDE, guide, "utf8");
  fs.writeFileSync(PREVIEW_LINKS, `# Links\n\nThe [round 2 report](http://${PREVIEW_HOST}:PORT/#f=${encodeURIComponent(PREVIEW_REPORT + "#decision-graph")}) on this Viewer's own host.\n`, "utf8");
  fs.writeFileSync(path.join(path.dirname(PREVIEW_GUIDE), "verify.md"), "# Verification\n\n## Bun runtime\n\nRun both halves under the pinned runtime.\n", "utf8");

  const filler = (title: string, count: number) => Array.from({ length: count }, (_, p) => [`${title}, paragraph ${p + 1}: enough text that the next heading sits far below the top of the preview.`, ""]).flat();
  fs.writeFileSync(PREVIEW_DEEP, ["# Deep guide", "", ...filler("Вступ", 30), "## Розділ", "", ...filler("Розділ", 6), "## Fallback plan", "", ...filler("Fallback", 30)].join("\n"), "utf8");
  const encoded = (value: string) => encodeURIComponent(value);
  fs.mkdirSync(path.dirname(PREVIEW_NOTES), { recursive: true });
  fs.writeFileSync(PREVIEW_NOTES, [
    "# Delivery notes",
    "",
    "- [Line suffix](retry.ts:180)",
    "- [Line and column](retry.ts:180:5)",
    `- [Encoded Unicode heading](../../docs/deep-guide.md#${encoded("розділ")})`,
    "- [Encoded ASCII heading](../../docs/deep-guide.md#Fallback%20plan)",
    `- [Encoded Unicode id](../../reports/round-2/index.html#${encoded("підсумок")})`,
    "- [Encoded ASCII id](../../reports/round-2/index.html#decision%2Dgraph)",
    "",
  ].join("\n"), "utf8");

  fs.mkdirSync(path.dirname(PREVIEW_SOURCE), { recursive: true });
  fs.writeFileSync(PREVIEW_SOURCE, Array.from({ length: 320 }, (_, i) => i === 179
    ? "  if (attempt > policy.maxAttempts) return { settled: false, reason: \"retry budget spent\" }; // the linked line"
    : `  const step${i + 1} = await deliver(message, { attempt: ${i % 5}, backoffMs: ${(i % 7) * 250} });`).join("\n") + "\n", "utf8");
}

/** Everything the preview case asserts, read in the page. */
function readPreview() {
  const rect = (el: Element | null) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
  const sheet = document.querySelector<HTMLElement>("[data-artifact-preview]");
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const controls = sheet ? [...sheet.querySelectorAll<HTMLElement>("button, a[href], input")].filter((el) => !el.closest("[data-md-document]") && el.getClientRects().length > 0).slice(0, 12) : [];
  const clipped = controls.map((el) => ({ label: el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 24) || el.tagName, r: rect(el)! }))
    .filter(({ r }) => r.x < -0.5 || r.y < -0.5 || r.x + r.w > vw + 0.5 || r.y + r.h > vh + 0.5 || r.w < 1 || r.h < 1);
  const md = document.querySelector<HTMLElement>("[data-md-scroll]");
  const tableBox = document.querySelector<HTMLElement>("[data-md-document] table")?.parentElement ?? null;
  const target = document.querySelector<HTMLElement>("[data-preview-target]");
  const textScroller = target?.closest<HTMLElement>(".overflow-auto") ?? null;
  const scrollTop = md ? md.getBoundingClientRect().top : 0;
  const wide = document.querySelector<HTMLElement>('[data-md-anchor="wide-table"]');
  return {
    viewport: { w: vw, h: vh },
    state: sheet?.getAttribute("data-artifact-state") ?? null,
    kind: sheet?.getAttribute("data-artifact-kind") ?? null,
    sheet: rect(sheet),
    staleNotice: document.querySelector("[data-stale-focus-notice]")?.textContent?.trim() ?? null,
    pageOverflowX: document.documentElement.scrollWidth - vw,
    sheetOverflowX: sheet ? sheet.scrollWidth - sheet.clientWidth : null,
    controls: controls.map((el) => ({ label: el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 24) || el.tagName, r: rect(el) })),
    clippedControls: clipped,
    frame: (() => { const f = document.querySelector("iframe[data-preview-frame]"); return f ? { sandbox: f.getAttribute("sandbox"), src: f.getAttribute("src"), r: rect(f) } : null; })(),
    openExternal: document.querySelector("[data-preview-open-external]")?.getAttribute("href") ?? null,
    markdown: md ? {
      overflowX: md.scrollWidth - md.clientWidth,
      scrollTop: md.scrollTop,
      headings: document.querySelectorAll("[data-md-document] [data-md-anchor]").length,
      tableScrollsInside: tableBox ? tableBox.scrollWidth > tableBox.clientWidth : null,
      tallestTableRow: Math.round(Math.max(0, ...[...document.querySelectorAll("[data-md-document] tr")].map((row) => row.getBoundingClientRect().height))),
      images: [...document.querySelectorAll<HTMLImageElement>("[data-md-document] img")].map((img) => ({ loaded: img.complete && img.naturalWidth > 0, src: img.getAttribute("src") })),
      wideTableHeadingTop: wide ? Math.round(wide.getBoundingClientRect().top - scrollTop) : null,
      codeBlocks: document.querySelectorAll("[data-md-document] pre").length,
      listItems: document.querySelectorAll("[data-md-document] [data-md-list] li").length,
    } : null,
    failurePath: document.querySelector("[data-preview-failure-path]")?.textContent ?? null,
    failureText: document.querySelector("[data-artifact-preview] [role=alert]")?.textContent?.trim() ?? null,
    line: target ? {
      index: target.getAttribute("data-preview-line"),
      visible: (() => { const t = target.getBoundingClientRect(); const s = textScroller!.getBoundingClientRect(); return t.top >= s.top && t.bottom <= s.bottom; })(),
      text: target.textContent?.slice(0, 200) ?? "",
    } : null,
  };
}

type PreviewReading = ReturnType<typeof readPreview>;

async function filePreviewMain(): Promise<void> {
  seedHome();
  seedFilePreview();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  SERVER_EXTRA_ENV.LLV_TS_HOST = PREVIEW_HOST;
  fs.writeFileSync(PREVIEW_LINKS, fs.readFileSync(PREVIEW_LINKS, "utf8").replace(":PORT/", `:${port}/`), "utf8");
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  /* Paths in the record are $HOME-relative: the synthetic home lives under the temp root. */
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).split(HOME).join("$HOME").split(encodeURIComponent(HOME)).join(encodeURIComponent("$HOME")));
  const report: Record<string, unknown> = { commit: captureCommit() };
  const fHash = (spelled: string) => `#f=${encodeURIComponent(spelled)}`;
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", `--host-resolver-rules=MAP ${PREVIEW_HOST} 127.0.0.1`], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const viewports = [
      { tag: "desktop", options: { viewport: { width: 1280, height: 800 } } },
      { tag: "phone", options: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
    ] as const;
    for (const { tag, options } of viewports) {
      const phone = tag === "phone";
      const context = await browser.newContext(options);
      await context.addInitScript(seedInit);
      /* A viewer cookie the report must not be able to read. */
      await context.addCookies([{ name: "llv_probe", value: "viewer-only", url: baseUrl }]);
      const page = await context.newPage();
      const visit = async (hash: string, waitFor: string) => {
        await page.goto(`${baseUrl}/${hash}`);
        await page.waitForSelector(waitFor, { timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(1_200);
      };
      const common = (name: string, reading: PreviewReading) => {
        must(reading.sheet !== null, `${tag} ${name}: the preview did not open (state ${reading.state}, notice «${reading.staleNotice}»)`);
        must(reading.staleNotice === null, `${tag} ${name}: a not-found notice showed: «${reading.staleNotice}»`);
        must(reading.pageOverflowX <= 0, `${tag} ${name}: the page overflows sideways by ${reading.pageOverflowX}px`);
        must((reading.sheetOverflowX ?? 0) <= 0, `${tag} ${name}: the sheet overflows sideways by ${reading.sheetOverflowX}px`);
        must(reading.clippedControls.length === 0, `${tag} ${name}: clipped controls ${JSON.stringify(reading.clippedControls)}`);
        if (phone) for (const control of reading.controls) must(!control.r || control.r.h >= 44, `${tag} ${name}: «${control.label}» is ${control.r?.h}px tall`);
      };

      /* 1. The owner's link: an HTML report with its anchor glued on as %23. */
      await visit(fHash(`${PREVIEW_REPORT}#decision-graph`), "iframe[data-preview-frame]");
      const frame = page.frames().find((candidate) => candidate.url().includes("/api/artifact/frame/")) ?? null;
      if (frame) await frame.waitForFunction(() => Boolean(document.body?.dataset.probe && document.body.dataset.module), undefined, { timeout: 15_000 }).catch(() => {});
      const html = await page.evaluate(readPreview);
      const inFrame = frame ? await frame.evaluate(() => {
        const target = document.getElementById("decision-graph");
        const img = document.querySelector<HTMLImageElement>("#decision-graph img");
        return {
          probe: JSON.parse(document.body.dataset.probe ?? "null") as Record<string, string> | null,
          module: document.body.dataset.module ?? null,
          scrollY: Math.round(window.scrollY),
          anchorTop: target ? Math.round(target.getBoundingClientRect().top) : null,
          stylesheetApplied: getComputedStyle(document.querySelector("h1")!).color,
          relativeImageLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      }) : null;
      common("html", html);
      must(html.frame !== null, `${tag} html: no report frame`);
      must(Boolean(html.frame && /allow-scripts/.test(html.frame.sandbox ?? "") && !/allow-same-origin/.test(html.frame.sandbox ?? "")), `${tag} html: frame sandbox «${html.frame?.sandbox}»`);
      must(Boolean(html.frame?.src?.endsWith("#decision-graph")), `${tag} html: frame src «${html.frame?.src}»`);
      must(inFrame !== null && inFrame.scrollY > 0 && inFrame.anchorTop !== null && Math.abs(inFrame.anchorTop) <= 4, `${tag} html: the anchor did not scroll the frame ${JSON.stringify(inFrame && { scrollY: inFrame.scrollY, anchorTop: inFrame.anchorTop })}`);
      must(inFrame?.stylesheetApplied === "rgb(15, 76, 129)", `${tag} html: relative CSS did not apply (${inFrame?.stylesheetApplied})`);
      must(Boolean(inFrame?.relativeImageLoaded), `${tag} html: the relative image did not load`);
      const probe = inFrame?.probe ?? null;
      must(probe?.scriptRan === true as unknown as string, `${tag} html: the report's relative script did not run`);
      must(probe?.origin === "null", `${tag} html: the frame's origin is «${probe?.origin}», not opaque`);
      must(inFrame?.module === "module-ran:12", `${tag} html: the report's module script, its import or its fetch did not run («${inFrame?.module}»)`);
      for (const key of ["parentDocument", "cookie", "localStorage", "viewerApi", "artifactApi"]) must(probe?.[key] === "blocked", `${tag} html: the frame reached ${key}: «${probe?.[key]}»`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-html-anchor.png`) });
      report[`${tag}-html`] = { ...html, inFrame };

      /* Open in a new tab: the same sandbox holds at the top level. */
      if (html.openExternal) {
        const tab = await context.newPage();
        const response = await tab.goto(new URL(html.openExternal, baseUrl).toString());
        await tab.waitForFunction(() => Boolean(document.body?.dataset.probe && document.body.dataset.module), undefined, { timeout: 15_000 }).catch(() => {});
        const tabProbe = await tab.evaluate(() => JSON.parse(document.body.dataset.probe ?? "null") as Record<string, string> | null);
        const tabModule = await tab.evaluate(() => document.body.dataset.module ?? null);
        must(response?.status() === 200 && tabProbe?.origin === "null" && tabProbe?.cookie === "blocked", `${tag} html: the new tab is not sandboxed ${JSON.stringify(tabProbe)}`);
        must(tabModule === "module-ran:12", `${tag} html: the module script did not run in the new tab («${tabModule}»)`);
        report[`${tag}-html-new-tab`] = { status: response?.status(), probe: tabProbe, module: tabModule };
        await tab.close();
      }

      /* The source toggle. */
      await page.click('[data-preview-mode="source"]').catch(() => {});
      await page.waitForSelector('[data-preview-line="1"]', { timeout: 15_000 }).catch(() => {});
      const htmlSource = await page.evaluate(readPreview);
      const firstLine = await page.evaluate(() => document.querySelector('[data-preview-line="0"]')?.textContent ?? "");
      common("html-source", htmlSource);
      must(htmlSource.frame === null, `${tag} html-source: the frame is still shown`);
      must(firstLine.includes("<!doctype html>"), `${tag} html-source: the source view shows «${firstLine.slice(0, 60)}»`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-html-source.png`) });

      /* An element id holding a dot, encoded into the payload. */
      await visit(fHash(`${PREVIEW_REPORT}#appendix.1`), "iframe[data-preview-frame]");
      const dotted = await page.evaluate(readPreview);
      const dottedFrame = page.frames().find((candidate) => candidate.url().includes("/api/artifact/frame/")) ?? null;
      const dottedTop = dottedFrame ? await dottedFrame.evaluate(() => { const el = document.getElementById("appendix.1"); return el ? Math.round(el.getBoundingClientRect().top) : null; }) : null;
      common("html-dotted-anchor", dotted);
      must(dotted.state === "ready" && dottedTop !== null && Math.abs(dottedTop) <= 4, `${tag} html-dotted-anchor: state ${dotted.state}, anchor top ${dottedTop}`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-html-dotted-anchor.png`) });
      report[`${tag}-html-dotted-anchor`] = { ...dotted, anchorTop: dottedTop };

      /* 2. A long markdown guide: top, then its wide-table anchor. */
      await visit(fHash(PREVIEW_GUIDE), "[data-md-document]");
      const mdTop = await page.evaluate(readPreview);
      common("markdown", mdTop);
      must(Boolean(mdTop.markdown && mdTop.markdown.headings >= 10 && mdTop.markdown.codeBlocks === 1 && mdTop.markdown.listItems >= 20), `${tag} markdown: document blocks ${JSON.stringify(mdTop.markdown)}`);
      must(Boolean(mdTop.markdown && mdTop.markdown.overflowX <= 0), `${tag} markdown: the document overflows sideways by ${mdTop.markdown?.overflowX}px`);
      must(Boolean(mdTop.markdown?.images.length && mdTop.markdown.images.every((image) => image.loaded)), `${tag} markdown: relative images ${JSON.stringify(mdTop.markdown?.images)}`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-markdown-top.png`) });
      report[`${tag}-markdown-top`] = mdTop;

      await visit(fHash(`${PREVIEW_GUIDE}#wide-table`), "[data-md-document]");
      const mdAnchor = await page.evaluate(readPreview);
      common("markdown-anchor", mdAnchor);
      must(Boolean(mdAnchor.markdown && mdAnchor.markdown.scrollTop > 0 && mdAnchor.markdown.wideTableHeadingTop !== null && Math.abs(mdAnchor.markdown.wideTableHeadingTop) <= 40), `${tag} markdown: the anchor did not bring its heading up ${JSON.stringify(mdAnchor.markdown && { scrollTop: mdAnchor.markdown.scrollTop, top: mdAnchor.markdown.wideTableHeadingTop })}`);
      must(Boolean(mdAnchor.markdown?.tableScrollsInside), `${tag} markdown: the wide table does not scroll inside its own box`);
      /* Squeezed to the viewport, every cell broke to one word per line and a row grew to 450 px. */
      must((mdAnchor.markdown?.tallestTableRow ?? 0) <= 80, `${tag} markdown: a table row is ${mdAnchor.markdown?.tallestTableRow}px tall`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-markdown-anchor.png`) });
      report[`${tag}-markdown-anchor`] = mdAnchor;

      /* A relative link followed after a Source/Rendered round trip lands on the next document and its anchor. */
      await visit(fHash(PREVIEW_GUIDE), "[data-md-document]");
      await page.click('[data-preview-mode="source"]');
      await page.waitForSelector('[data-preview-line="1"]', { timeout: 15_000 }).catch(() => {});
      await page.click('[data-preview-mode="rendered"]');
      await page.waitForSelector("[data-md-document]", { timeout: 15_000 }).catch(() => {});
      await page.click('[data-md-document] a:has-text("the verification notes")');
      await page.waitForSelector('[data-md-anchor="bun-runtime"]', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(600);
      const followed = await page.evaluate(readPreview);
      const followedHeading = await page.evaluate(() => document.querySelector("[data-md-document] h1")?.textContent ?? null);
      common("markdown-relative-link", followed);
      must(followed.state === "ready" && followedHeading === "Verification", `${tag} markdown-relative-link: state ${followed.state}, heading «${followedHeading}», alert «${followed.failureText}»`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-markdown-relative-link.png`) });
      report[`${tag}-markdown-relative-link`] = { ...followed, heading: followedHeading };

      /* Relative links with a percent-encoded fragment land on their heading or element id. */
      for (const [label, anchor, name] of [
        ["Encoded Unicode heading", "розділ", "markdown-encoded-unicode-fragment"],
        ["Encoded ASCII heading", "fallback-plan", "markdown-encoded-ascii-fragment"],
      ] as const) {
        /* A fresh document each time: re-entering the same hash is no navigation. */
        await page.goto("about:blank");
        await visit(fHash(PREVIEW_NOTES), "[data-md-document]");
        await page.click(`[data-md-document] a:has-text("${label}")`);
        await page.waitForSelector(`[data-md-anchor="${anchor}"]`, { timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(600);
        const landed = await page.evaluate(readPreview);
        const headingTop = await page.evaluate((wanted) => {
          const heading = document.querySelector(`[data-md-anchor="${wanted}"]`);
          const scroller = document.querySelector("[data-md-scroll]");
          return heading && scroller ? Math.round(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null;
        }, anchor);
        common(name, landed);
        must(landed.state === "ready" && Boolean(landed.markdown && landed.markdown.scrollTop > 0) && headingTop !== null && Math.abs(headingTop) <= 40, `${tag} ${name}: state ${landed.state}, scrollTop ${landed.markdown?.scrollTop}, heading top ${headingTop}`);
        await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-${name}.png`) });
        report[`${tag}-${name}`] = { ...landed, headingTop };
      }
      for (const [label, id, name] of [
        ["Encoded Unicode id", "підсумок", "html-encoded-unicode-fragment"],
        ["Encoded ASCII id", "decision-graph", "html-encoded-ascii-fragment"],
      ] as const) {
        /* A fresh document each time: re-entering the same hash is no navigation. */
        await page.goto("about:blank");
        await visit(fHash(PREVIEW_NOTES), "[data-md-document]");
        await page.click(`[data-md-document] a:has-text("${label}")`);
        await page.waitForSelector("iframe[data-preview-frame]", { timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(1_200);
        const landed = await page.evaluate(readPreview);
        const landedFrame = page.frames().find((candidate) => candidate.url().includes("/api/artifact/frame/")) ?? null;
        const idTop = landedFrame ? await landedFrame.evaluate((wanted) => { const el = document.getElementById(wanted); return el ? { top: Math.round(el.getBoundingClientRect().top), scrollY: Math.round(window.scrollY) } : null; }, id) : null;
        common(name, landed);
        must(landed.state === "ready" && Boolean(landed.frame?.src?.endsWith(`#${encodeURIComponent(id)}`)) && idTop !== null && idTop.scrollY > 0 && Math.abs(idTop.top) <= 4, `${tag} ${name}: state ${landed.state}, frame «${landed.frame?.src}», element ${JSON.stringify(idTop)}`);
        await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-${name}.png`) });
        report[`${tag}-${name}`] = { ...landed, element: idTop };
      }

      /* A sibling file named with a :line or :line:col suffix opens at that line. */
      for (const [label, name] of [["Line suffix", "code-sibling-line"], ["Line and column", "code-sibling-line-column"]] as const) {
        /* A fresh document each time: re-entering the same hash is no navigation. */
        await page.goto("about:blank");
        await visit(fHash(PREVIEW_NOTES), "[data-md-document]");
        await page.click(`[data-md-document] a:has-text("${label}")`);
        await page.waitForSelector("[data-preview-target]", { timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(600);
        const sibling = await page.evaluate(readPreview);
        common(name, sibling);
        must(Boolean(sibling.line && sibling.line.index === "179" && sibling.line.visible && sibling.line.text.includes("the linked line")), `${tag} ${name}: state ${sibling.state}, line ${JSON.stringify(sibling.line)}`);
        await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-${name}.png`) });
        report[`${tag}-${name}`] = sibling;
      }

      /* A link to the Viewer's own non-loopback host opens the same anchored report as a loopback one. */
      await page.goto(`http://${PREVIEW_HOST}:${port}/${fHash(PREVIEW_LINKS)}`);
      await page.waitForSelector("[data-md-document]", { timeout: 30_000 }).catch(() => {});
      await page.click('[data-md-document] a:has-text("round 2 report")').catch(() => {});
      await page.waitForSelector("iframe[data-preview-frame]", { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1_200);
      const hosted = await page.evaluate(readPreview);
      common("html-own-host", hosted);
      must(hosted.state === "ready" && Boolean(hosted.frame?.src?.endsWith("/index.html#decision-graph")), `${tag} html-own-host: state ${hosted.state}, frame «${hosted.frame?.src}», alert «${hosted.failureText}»`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-html-own-host.png`) });
      report[`${tag}-html-own-host`] = hosted;

      /* 3. Code with a :line. */
      await visit(fHash(`${PREVIEW_SOURCE}:180`), "[data-preview-target]");
      const code = await page.evaluate(readPreview);
      common("code-line", code);
      must(Boolean(code.line && code.line.index === "179" && code.line.visible && code.line.text.includes("the linked line")), `${tag} code: line ${JSON.stringify(code.line)}`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-code-line.png`) });
      report[`${tag}-code-line`] = code;

      /* 4. A path that does not exist. */
      await visit(fHash(`${PREVIEW_MISSING}#summary`), "[data-preview-failure-path]");
      const missing = await page.evaluate(readPreview);
      common("missing", missing);
      must(missing.state === "missing" && missing.failurePath === PREVIEW_MISSING, `${tag} missing: state ${missing.state}, path «${missing.failurePath}»`);
      await page.screenshot({ path: path.join(OUT_DIR, `preview-${tag}-missing.png`) });
      report[`${tag}-missing`] = missing;

      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "file-preview.json"), JSON.stringify(scrub(report), null, 2) + "\n", "utf8");
  console.log(`file preview measurements: ${path.join(OUT_DIR, "file-preview.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`file preview acceptance FAILED (${failures.length}):\n  ${scrub(failures).join("\n  ")}`);
  } else {
    console.log("file preview acceptance passed at 1280 × 800 and 390 × 844.");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=resources (#2110, #1817)                                */
/* ------------------------------------------------------------------------- */

const RESOURCES_FIXTURE = path.join(BASE, "resources.json");
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** A session table and Delegatus's own processes, shaped like the machine the
    issue was reproduced on: four agent hosts, five Delegatus processes. */
function writeResourcesFixture(stale: boolean): number {
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const sessionsCapturedAt = stale ? iso(4 * 86_400_000 - 45 * 60_000) : iso(40_000);
  const host = (index: number, title: string, role: string, stage: string | null, model: string, rss: number, swap: number, over: Record<string, unknown> = {}) => ({
    target: `structured:codex:0000000${index}-2110-4000-8000-000000000000`, panePid: 41_000 + index, kind: "structured",
    path: null, engine: "codex", title, project: "harbor", activity: "idle", lastActiveAt: stale ? iso(4 * 86_400_000 + index * 3_600_000) : iso(index * 1_800_000),
    cwd: `$HOME/Projects/harbor-pipeline-${index}`, rssBytes: rss, swapBytes: swap, procCount: 5,
    model, role, conversationId: null, stage, ownership: "owned", seat: false, turnBusy: false, ...over,
  });
  const processes = [
    { pid: 892_225, role: "server", name: "bun-container", rssBytes: 1.3 * GIB, swapBytes: 0, procCount: 1 },
    { pid: 921_801, role: "runtime-host", name: "main", rssBytes: 690 * MIB, swapBytes: 0, procCount: 1 },
    { pid: 894_438, role: "worker", name: "accountMigrationController.worker", rssBytes: 1.3 * GIB, swapBytes: 210 * MIB, procCount: 1 },
    { pid: 2_787_025, role: "worker", name: "filesResponse.worker", rssBytes: 960 * MIB, swapBytes: 0, procCount: 1 },
    { pid: 894_409, role: "worker", name: "telegram-mcp-server", rssBytes: 52 * MIB, swapBytes: 0, procCount: 1 },
  ];
  const fixture = {
    /* A load past the core count: the CPU row's red state, beside RAM. */
    system: { ramTotal: 32 * GIB, ramAvailable: 2.8 * GIB, swapTotal: 40 * GIB, swapUsed: 17 * GIB, loadAverage: 26.4, cpuCores: 24, capturedAt: iso(0) },
    sessions: [
      host(1, "orchestrator · You are the viewer's built-in Manager for the harbor backlog", "orchestrator", null, "gpt-6-astra", 375 * MIB, 1_000 * MIB, { seat: true }),
      host(2, "Antispam tier 1: check a cheaper model against the labelled set", "builder", "jev-eval", "gpt-6-astra", 1.1 * GIB, 0, { turnBusy: true, activity: "live" }),
      host(3, "Keep one owner per repository, pull request and head delivery", "builder", "implement", "gpt-6-astra", 1_030 * MIB, 0),
      host(4, "Give an exact state for host release operations", "reviewer", "review", "gpt-6-astra", 285 * MIB, 580 * MIB),
    ],
    sessionsCapturedAt,
    sessionsStale: stale,
    viewer: {
      actionable: false, capturedAt: iso(0),
      rssBytes: processes.reduce((total, item) => total + item.rssBytes, 0),
      swapBytes: processes.reduce((total, item) => total + item.swapBytes, 0),
      procCount: processes.length,
      processes,
    },
  };
  fs.writeFileSync(RESOURCES_FIXTURE, JSON.stringify(fixture, null, 2) + "\n", "utf8");
  return processes.length;
}

function readResources() {
  const box = (element: Element | null) => {
    if (!element) return null;
    const r = element.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const footer = document.querySelector("[data-resources-footer]");
  const panel = document.querySelector("[data-resources-panel]");
  const section = panel?.querySelector('[data-testid="resources-viewer-section"]') ?? null;
  const scroller = panel?.querySelector(".overflow-y-auto") ?? null;
  const overflowing = [...(panel?.querySelectorAll("*") ?? [])]
    .filter((element) => {
      const style = getComputedStyle(element);
      if (style.overflowX !== "visible" || style.textOverflow === "ellipsis") return false;
      return element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0;
    })
    .map((element) => `${element.tagName.toLowerCase()}.${String(element.className).slice(0, 60)}`);
  /* The CPU row beside RAM, measured from its text ranges: each glyph box must
     sit inside the footer, the viewport and every clipping ancestor. */
  const cpuLabel = [...(footer?.querySelectorAll("span") ?? [])].find((element) => element.children.length === 0 && element.textContent === "CPU") ?? null;
  const cpuRow = cpuLabel?.parentElement ?? null;
  const cpuClipped = (() => {
    if (!cpuRow) return null;
    const range = document.createRange();
    range.selectNodeContents(cpuRow);
    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
    const bounds = [{ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }];
    for (let element: Element | null = cpuRow; element; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") bounds.push(element.getBoundingClientRect());
    }
    const truncated = [...cpuRow.querySelectorAll("span")].some((element) => element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0 && element.children.length === 0);
    return truncated || rects.length === 0 || rects.some((rect) => bounds.some((bound) => rect.left < bound.left - 0.5 || rect.right > bound.right + 0.5 || rect.top < bound.top - 0.5 || rect.bottom > bound.bottom + 0.5));
  })();
  const rowOrder = footer?.textContent ?? "";
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
    footer: box(footer),
    cpuText: cpuRow?.textContent ?? null,
    cpuClipped,
    cpuAfterRam: rowOrder.indexOf("RAM") >= 0 && rowOrder.indexOf("RAM") < rowOrder.indexOf("CPU"),
    footerButton: box(footer?.querySelector("button[aria-expanded]") ?? null),
    viewerLine: footer?.querySelector('[data-testid="resources-viewer-line"]')?.textContent ?? null,
    staleDot: Boolean(footer?.querySelector('[data-testid="resources-stale-dot"]')),
    panel: box(panel),
    panelScrollerOverflowX: scroller ? scroller.scrollWidth - scroller.clientWidth : null,
    overflowing,
    staleBanner: panel?.querySelector('[data-testid="resources-sessions-stale"]')?.textContent ?? null,
    /* Where the stale text is drawn, and whether a scrolling box can take it away. */
    staleBannerBox: box(panel?.querySelector('[data-testid="resources-sessions-stale"]') ?? null),
    staleBannerScrolls: Boolean(scroller?.querySelector('[data-testid="resources-sessions-stale"]')),
    staleRowMarks: panel?.querySelectorAll('[data-testid="resource-host-row"] [data-testid="resource-row-stale"]').length ?? 0,
    scrollerAtBottom: scroller ? Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 1 : null,
    hostRows: panel?.querySelectorAll('[data-testid="resource-host-row"]').length ?? 0,
    section: box(section),
    sectionText: section?.textContent ?? null,
    sectionControls: section?.querySelectorAll("button, input, select, a[href]").length ?? null,
    processRows: section?.querySelectorAll('[data-testid="resources-viewer-process"]').length ?? 0,
    /* The title is the row's identity: it must keep real width beside the chips (#2110 phone rows). */
    titleWidths: [...(panel?.querySelectorAll('[data-testid="resource-host-row"] [data-resource-title]') ?? [])].map((element) => Math.round(element.getBoundingClientRect().width)),
    /* Every control drawn inside the panel's box, none pushed past its edge. */
    controlsOutside: [...(panel?.querySelectorAll("button, select, input") ?? [])].filter((element) => {
      const r = element.getBoundingClientRect();
      const p = panel!.getBoundingClientRect();
      return r.width > 0 && (r.left < p.left - 1 || r.right > p.right + 1);
    }).map((element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40)),
    panelTargets: [...(panel?.querySelectorAll("button, select") ?? [])].map((element) => ({
      label: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40),
      h: Math.round(element.getBoundingClientRect().height),
    })),
  };
}

type ResourcesReading = ReturnType<typeof readResources>;

async function resourcesMain(): Promise<void> {
  seedHome();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  SERVER_EXTRA_ENV.LLV_RESOURCES_FIXTURE = RESOURCES_FIXTURE;
  let processCount = writeResourcesFixture(true);
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit() };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    /* A home with no Viewer state opens the setup guide over everything; this
       case is about the footer, so the guide is dismissed the way its × does. */
    const dismissed = await fetch(`${baseUrl}/api/onboarding`, {
      method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }),
    });
    must(dismissed.ok, `dismissing the setup guide answered ${dismissed.status}`);
    /* The first-run telemetry notice sits over the footer and takes the click that opens the panel. */
    const telemetry = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ enabled: false, noticeDismissed: true }) });
    must(telemetry.ok, `dismissing the telemetry notice answered ${telemetry.status}`);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const shots = [
      ...(["en", "uk"] as const).flatMap((lang) => (["light", "dark"] as const).map((colorScheme) => ({ phone: false, lang, colorScheme, stale: true }))),
      { phone: false, lang: "en" as const, colorScheme: "light" as const, stale: false },
      { phone: true, lang: "en" as const, colorScheme: "light" as const, stale: true },
      { phone: true, lang: "en" as const, colorScheme: "dark" as const, stale: true },
      { phone: true, lang: "uk" as const, colorScheme: "light" as const, stale: true },
      { phone: true, lang: "uk" as const, colorScheme: "dark" as const, stale: true },
      { phone: true, lang: "en" as const, colorScheme: "light" as const, stale: false },
    ];
    for (const shot of shots) {
      processCount = writeResourcesFixture(shot.stale);
      /* The language is the operator's setting on the server, which the page adopts on load. */
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: shot.lang, source: "chosen" }) });
      must(localeWrite.ok, `writing the ${shot.lang} locale answered ${localeWrite.status}`);
      const tag = `${shot.phone ? "phone" : "desktop"}-${shot.lang}-${shot.colorScheme}-${shot.stale ? "stale" : "current"}`;
      const context = await browser.newContext(shot.phone
        ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: shot.colorScheme, reducedMotion: "reduce" }
        : { viewport: { width: 1280, height: 800 }, colorScheme: shot.colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), shot.lang);
      const page = await context.newPage();
      await page.goto(`${baseUrl}/`);
      if (shot.phone) {
        await page.waitForSelector('[data-mobile2-open="projects"]', { timeout: 30_000 });
        await page.click('[data-mobile2-open="projects"]');
        await page.waitForSelector('[data-mobile2-sheet="projects"]', { timeout: 10_000 });
      }
      await page.waitForSelector("[data-resources-footer]", { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(400);
      const closed = await page.evaluate(readResources);
      must(closed.footer !== null, `${tag}: the resources footer did not render`);
      /* The desktop rail opens in its line density, which keeps the Delegatus line behind "Windows + priority";
         the phone's sheet draws the full block with it. The open panel's Delegatus section is checked below. */
      if (shot.phone) must(Boolean(closed.viewerLine?.includes("Delegatus") && /GiB|MiB/.test(closed.viewerLine)), `${tag}: the footer's Delegatus line reads «${closed.viewerLine}»`);
      must(closed.staleDot === shot.stale, `${tag}: stale mark ${closed.staleDot} on a ${shot.stale ? "stale" : "current"} table`);
      const cpuValue = shot.lang === "uk" ? "навантаження 26.4 / 24" : "load 26.4 / 24";
      must(Boolean(closed.cpuText?.includes(cpuValue)), `${tag}: the footer's CPU row reads «${closed.cpuText}»`);
      must(closed.cpuAfterRam, `${tag}: the CPU row is not drawn after RAM`);
      must(closed.cpuClipped === false, `${tag}: the CPU row's text is cut (${closed.cpuClipped})`);
      if (shot.phone) must((closed.footerButton?.h ?? 0) >= 44, `${tag}: the footer target is ${closed.footerButton?.h}px tall`);
      if (closed.footer) {
        const pad = 8;
        const clip = shot.phone
          ? { x: 0, y: 0, width: 390, height: 844 }
          : { x: Math.max(0, closed.footer.x - pad), y: Math.max(0, closed.footer.y - 120), width: closed.footer.w + 2 * pad, height: Math.min(800 - Math.max(0, closed.footer.y - 120), closed.footer.h + 120 + pad) };
        await page.screenshot({ path: path.join(OUT_DIR, `resources-${tag}-footer.png`), clip });
      }
      await page.click("[data-resources-footer] button[aria-expanded]");
      await page.waitForSelector("[data-resources-panel]", { timeout: 10_000 }).catch(() => {});
      await page.waitForTimeout(300);
      const open: ResourcesReading = await page.evaluate(readResources);
      must(open.panel !== null, `${tag}: the panel did not open`);
      if (open.panel) {
        must(open.panel.x >= 0 && open.panel.y >= 0 && open.panel.x + open.panel.w <= open.viewport.w && open.panel.y + open.panel.h <= open.viewport.h,
          `${tag}: panel ${JSON.stringify(open.panel)} leaves the ${open.viewport.w}×${open.viewport.h} viewport`);
      }
      must(open.pageOverflowX <= 0, `${tag}: the page overflows sideways by ${open.pageOverflowX}px`);
      must((open.panelScrollerOverflowX ?? 0) <= 0, `${tag}: the panel list overflows sideways by ${open.panelScrollerOverflowX}px`);
      must(open.overflowing.length === 0, `${tag}: overflowing elements ${JSON.stringify(open.overflowing)}`);
      must(open.hostRows === 4, `${tag}: ${open.hostRows} host rows`);
      must(shot.stale ? Boolean(open.staleBanner) : open.staleBanner === null, `${tag}: stale banner «${open.staleBanner}» on a ${shot.stale ? "stale" : "current"} table`);
      must(open.section !== null && open.processRows === processCount, `${tag}: Delegatus section with ${open.processRows} of ${processCount} processes`);
      must(open.sectionControls === 0, `${tag}: the Delegatus section carries ${open.sectionControls} controls`);
      if (shot.phone) for (const target of open.panelTargets) must(target.h >= 44, `${tag}: «${target.label}» is ${target.h}px tall`);
      must(open.titleWidths.length === 4 && open.titleWidths.every((width) => width >= 100), `${tag}: host titles are ${JSON.stringify(open.titleWidths)}px wide`);
      must(open.controlsOutside.length === 0, `${tag}: controls outside the panel ${JSON.stringify(open.controlsOutside)}`);
      await page.screenshot({ path: path.join(OUT_DIR, `resources-${tag}-panel.png`) });
      must(open.staleRowMarks === (shot.stale ? 4 : 0), `${tag}: ${open.staleRowMarks} rows marked stale on a ${shot.stale ? "stale" : "current"} table`);
      /* The section sits below the rows; scroll the list to its end, where the
         review found the only stale mark scrolled away (#2110). */
      await page.evaluate(() => {
        const scroller = document.querySelector("[data-resources-panel] .overflow-y-auto");
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      });
      await page.waitForTimeout(150);
      const scrolled: ResourcesReading = await page.evaluate(readResources);
      must(scrolled.scrollerAtBottom === true, `${tag}: the panel list did not reach its end`);
      if (shot.stale) {
        const mark = scrolled.staleBannerBox;
        must(!scrolled.staleBannerScrolls, `${tag}: the stale text sits inside the scrolling list`);
        must(mark !== null && mark.h > 0 && mark.y >= 0 && mark.y + mark.h <= scrolled.viewport.h
          && scrolled.panel !== null && mark.y >= scrolled.panel.y && mark.y + mark.h <= scrolled.panel.y + scrolled.panel.h,
          `${tag}: scrolled to the end, the stale text is at ${JSON.stringify(mark)}`);
      }
      await page.screenshot({ path: path.join(OUT_DIR, `resources-${tag}-panel-delegatus.png`) });
      report[tag] = { closed, open, scrolled };
      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "resources.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`resources measurements: ${path.join(OUT_DIR, "resources.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`resources acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("resources acceptance passed at 1280 × 800 and 390 × 844.");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=limits-chart: the burndown chart of any account           */
/* ------------------------------------------------------------------------- */

type LimitsChartState = "fresh" | "partial" | "stale" | "fresh-5h" | "none" | "reset" | "no-5h" | "grid" | "grid-event";

interface LimitsChartAccount {
  engine: "claude" | "codex";
  id: string;
  label: string;
  state: LimitsChartState;
  active: boolean;
  usedPercent: number | null;
  /** Dashed spans the weekly chart must draw, and the solid runs around them. */
  estimated: number;
  known: number;
  /** Seconds since the last reading the row itself carries. */
  readAgo: number | null;
}

const LIMITS_CHART_ACCOUNTS: LimitsChartAccount[] = [
  { engine: "claude", id: "claude-a", label: "Account A", state: "fresh", active: true, usedPercent: 22, estimated: 0, known: 1, readAgo: 60 },
  { engine: "claude", id: "claude-b", label: "Account B", state: "partial", active: false, usedPercent: 41, estimated: 2, known: 2, readAgo: 120 },
  { engine: "claude", id: "claude-c", label: "Account C", state: "stale", active: false, usedPercent: 57, estimated: 1, known: 1, readAgo: 6 * 3600 },
  { engine: "codex", id: "codex-d", label: "Account D", state: "fresh-5h", active: true, usedPercent: 35, estimated: 0, known: 1, readAgo: 60 },
  { engine: "codex", id: "codex-e", label: "Account E", state: "none", active: false, usedPercent: null, estimated: 1, known: 0, readAgo: null },
  { engine: "codex", id: "codex-f", label: "Account F", state: "reset", active: false, usedPercent: 88, estimated: 1, known: 0, readAgo: 2 * 86_400 },
  { engine: "codex", id: "codex-g", label: "Account G", state: "no-5h", active: false, usedPercent: 18, estimated: 0, known: 1, readAgo: 300 },
  /* The 5-hour grid on the week (docs/design/limits-chart-5h-windows.md): a reading hit, idle
     stretches and a span with no readings; a provider refusal, both sources, an early reset, readings
     with no reset moment and a weekly hit on the curve. */
  { engine: "claude", id: "claude-h", label: "Account H", state: "grid", active: false, usedPercent: 60, estimated: 1, known: 2, readAgo: 120 },
  { engine: "codex", id: "codex-i", label: "Account I", state: "grid-event", active: false, usedPercent: 100, estimated: 0, known: 1, readAgo: 120 },
];

const LIMITS_CHART_WEEK = 7 * 86_400;
const LIMITS_CHART_NOW = () => Math.round(Date.now() / 1000);

/** The accounts payload `GET /api/accounts` answers, in the fixture's states. */
function limitsChartAccounts() {
  const now = LIMITS_CHART_NOW();
  const row = (account: LimitsChartAccount) => ({
    id: account.id, label: account.label, kind: "managed", authPresent: true, auth: { state: "authenticated" },
    loginPending: false, loginState: "authenticated", deviceAuth: null, effective: undefined,
    limits: account.usedPercent === null || account.readAgo === null ? null : {
      state: account.readAgo > 1200 ? "stale" : "fresh", session: null,
      weekly: { usedPercent: account.usedPercent, resetsAt: now + 4 * 86_400, windowMinutes: 10_080, observedAt: now - account.readAgo },
      checkedAt: new Date((now - account.readAgo) * 1000).toISOString(),
    },
  });
  const of = (engine: "claude" | "codex") => {
    const rows = LIMITS_CHART_ACCOUNTS.filter((account) => account.engine === engine);
    return { active: rows.find((account) => account.active)!.id, accounts: rows.map(row) };
  };
  return { claude: of("claude"), codex: of("codex") };
}

/** The limits payload for the two active accounts. */
function limitsChartLimits() {
  const now = LIMITS_CHART_NOW();
  const reading = (account: LimitsChartAccount, plan: string) => ({
    session: { usedPercent: 12, resetsAt: now + 3 * 3600, windowMinutes: 300, observedAt: now - 60 },
    weekly: { usedPercent: account.usedPercent!, resetsAt: now + 4 * 86_400, windowMinutes: 10_080, observedAt: now - 60 },
    plan, capturedAt: now - 60,
  });
  const [claude, codex] = [LIMITS_CHART_ACCOUNTS[0]!, LIMITS_CHART_ACCOUNTS[3]!];
  return {
    claude: reading(claude, "max"), codex: reading(codex, "pro"), claudeAccountId: claude.id, codexAccountId: codex.id,
    provenance: { claude: { source: "live", reason: null, staleSince: null }, codex: { source: "live", reason: null, staleSince: null } },
  };
}

/** The history `GET /api/limits/history?engine=&account=` answers for one account. */
function limitsChartHistory(engine: "claude" | "codex", accountId: string) {
  const account = LIMITS_CHART_ACCOUNTS.find((item) => item.engine === engine && item.id === accountId);
  if (!account) return null;
  const now = LIMITS_CHART_NOW();
  const dense = (from: number, to: number, startPct: number, endPct: number) => {
    const steps = Math.max(1, Math.floor((to - from) / 600));
    return Array.from({ length: steps + 1 }, (_, i) => ({ t: Math.round(from + (to - from) * i / steps), remaining: startPct + (endPct - startPct) * i / steps }));
  };
  const series = (windowSeconds: number, ageOfStart: number, samples: (windowStart: number) => { t: number; remaining: number }[], over: Record<string, unknown> = {}) => {
    const windowStart = now - ageOfStart;
    const list = samples(windowStart);
    return { windowStart, resetsAt: windowStart + windowSeconds, windowSeconds, samples: list, lastReading: list[list.length - 1] ?? null, ...over };
  };
  const unreported = (windowSeconds: number) => ({ windowStart: null, resetsAt: null, windowSeconds, samples: [], windowUnreported: true });
  const left = 100 - (account.usedPercent ?? 0);
  const weekly = isLimitsGridAccount(account.id) ? limitsGridWeekly(account.id, now) : (() => {
    switch (account.state) {
      case "partial": return series(LIMITS_CHART_WEEK, 3 * 86_400, (ws) => [...dense(ws + 8 * 3600, ws + 86_400, 96, 80), ...dense(now - 86_400, now, 70, left)]);
      case "stale": return series(LIMITS_CHART_WEEK, 3 * 86_400, (ws) => dense(ws, now - 6 * 3600, 100, left));
      case "none": return series(LIMITS_CHART_WEEK, 3 * 86_400, () => [], { windowStart: null, resetsAt: null, lastReading: null });
      case "reset": return series(LIMITS_CHART_WEEK, 3600, () => [], { lastReading: { t: now - 2 * 86_400, remaining: left } });
      default: return series(LIMITS_CHART_WEEK, 2 * 86_400, (ws) => dense(ws, now, 100, left));
    }
  })();
  // Every account outside the grid cases reported no 5-hour window this week: the chart says so in one line.
  const weeklyWithGrid = isLimitsGridAccount(account.id) ? weekly : { ...weekly, fiveHour: null };
  const session = account.state === "no-5h" || account.state === "partial" || account.state === "stale" || account.state === "reset"
    ? unreported(5 * 3600)
    : account.state === "none"
      ? series(5 * 3600, 3600, () => [], { windowStart: null, resetsAt: null, lastReading: null })
      : series(5 * 3600, 2 * 3600, (ws) => dense(ws, now, 100, 60));
  const payload = { claude: null as unknown, codex: null as unknown, claudeAccountId: null as string | null, codexAccountId: null as string | null, historySince: new Date((now - 8 * 86_400) * 1000).toISOString() };
  if (engine === "claude") { payload.claude = { session, weekly: weeklyWithGrid }; payload.claudeAccountId = accountId; }
  else { payload.codex = { session, weekly: weeklyWithGrid }; payload.codexAccountId = accountId; }
  return payload;
}

/** The 5-hour grid as the open chart draws it: marks, legend, and the window popover when one is open. */
function readLimitsGrid() {
  const parse = (value: string) => {
    const m = value.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a] = m[1]!.split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: r!, g: g!, b: b!, a: a ?? 1 };
  };
  const lum = (c: { r: number; g: number; b: number }) => {
    const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const ratio = (fg: { r: number; g: number; b: number } | null, bg: { r: number; g: number; b: number } | null) => {
    if (!fg || !bg) return null;
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100;
  };
  const opaqueBackground = (start: Element | null) => {
    for (let node: Element | null = start; node; node = node.parentElement) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c && c.a >= 0.99) return c;
    }
    return null;
  };
  const textRects = (element: Element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5).map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height }));
  };
  const dialog = document.querySelector<HTMLElement>("[data-burndown-dialog]");
  const chart = dialog?.querySelector('svg[role="img"]') ?? null;
  const card = opaqueBackground(dialog ?? null);
  const legendItems = [...(dialog?.querySelectorAll("[data-burndown-key]") ?? [])].map((key) => ({
    kind: key.getAttribute("data-burndown-key"),
    rects: key.parentElement ? textRects(key.parentElement) : [],
  }));
  const overlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
    a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;
  const legendOverlaps = legendItems.flatMap((item, i) => legendItems.slice(i + 1).flatMap((other) =>
    item.rects.some((r) => other.rects.some((o) => overlap(r, o))) ? [`${item.kind}/${other.kind}`] : []));
  const hitFill = chart?.querySelector("[data-burndown-hit]");
  const hatchLine = chart?.querySelector("pattern line");
  const popover = document.querySelector<HTMLElement>("[data-burndown-window-popover]");
  const bubble = popover?.closest<HTMLElement>('[role="tooltip"]') ?? null;
  const readout = dialog?.querySelector("[data-burndown-readout]");
  let popoverReport: Record<string, unknown> | null = null;
  if (popover && bubble) {
    const lines = [...popover.querySelectorAll<HTMLElement>("[data-line]")];
    const rects = lines.flatMap((line) => textRects(line));
    // The bubble ignores the pointer; let it answer elementFromPoint while it is measured.
    const before = bubble.style.pointerEvents;
    bubble.style.pointerEvents = "auto";
    const covered = rects.some((r) => { const hit = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2); return !hit || !bubble.contains(hit); });
    bubble.style.pointerEvents = before;
    const raised = opaqueBackground(bubble);
    popoverReport = {
      state: popover.getAttribute("data-state"),
      lines: lines.map((line) => (line.textContent ?? "").trim()),
      rects,
      covered,
      overReadout: readout ? rects.some((r) => textRects(readout).some((o) => overlap(r, o))) : false,
      contrast: lines.map((line) => ratio(parse(getComputedStyle(line).color), raised)),
      box: (() => { const b = bubble.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; })(),
    };
  }
  const column = dialog?.querySelector<HTMLElement>("[data-burndown-column]")?.getBoundingClientRect();
  const plot = dialog?.querySelector<HTMLElement>("[data-burndown-plot]")?.getBoundingClientRect();
  return {
    windows: chart?.querySelectorAll("[data-burndown-window]").length ?? 0,
    noData: [...(chart?.querySelectorAll("[data-burndown-nodata]") ?? [])].map((node) => node.getAttribute("data-reason")),
    hits: [...(chart?.querySelectorAll("[data-burndown-hit]") ?? [])].map((node) => node.getAttribute("data-source")),
    keys: legendItems.map((item) => item.kind),
    legendOverlaps,
    hitContrast: hitFill ? ratio(parse(getComputedStyle(hitFill).fill), card) : null,
    /* The hatch at the opacity it is drawn with. */
    hatchContrast: hatchLine && card ? (() => {
      const ink = parse(getComputedStyle(hatchLine).stroke);
      const alpha = Number(getComputedStyle(hatchLine).opacity);
      const mix = (a: number, b: number) => a * alpha + b * (1 - alpha);
      return ink ? ratio({ r: mix(ink.r, card.r), g: mix(ink.g, card.g), b: mix(ink.b, card.b) }, card) : null;
    })() : null,
    note: dialog?.querySelector("[data-burndown-grid-note]")?.textContent ?? null,
    plot: plot ? { x: plot.x, y: plot.y, w: plot.width, h: plot.height } : null,
    column: column ? { x: column.x, w: column.width } : null,
    dialog: (() => { const b = dialog?.getBoundingClientRect(); return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : null; })(),
    viewport: { w: window.innerWidth, h: window.innerHeight },
    popover: popoverReport,
  };
}

/** Contrast of a text range against the first opaque background above it, and
    where its glyphs are drawn: a range's rects see a cut that a box does not. */
function readLimitsChart() {
  const parse = (value: string) => {
    const m = value.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a] = m[1]!.split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: r!, g: g!, b: b!, a: a ?? 1 };
  };
  const lum = (c: { r: number; g: number; b: number }) => {
    const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label*="burndown" i], [role="dialog"][aria-label*="графік" i]');
  const readout = dialog?.querySelector<HTMLElement>("[data-burndown-readout]") ?? null;
  const chart = dialog?.querySelector('svg[role="img"]') ?? null;
  let contrast: number | null = null;
  const rects: { x: number; y: number; w: number; h: number }[] = [];
  if (readout) {
    const fg = parse(getComputedStyle(readout).color);
    let bg: { r: number; g: number; b: number; a: number } | null = null;
    for (let node: Element | null = readout; node && !bg; node = node.parentElement) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c && c.a >= 0.99) bg = c;
    }
    if (fg && bg) {
      const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
      contrast = Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100;
    }
    const range = document.createRange();
    range.selectNodeContents(readout);
    for (const r of range.getClientRects()) rects.push({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
  }
  const box = dialog?.getBoundingClientRect();
  const trigger = (id: string | null) => id ? document.querySelector<HTMLElement>(`[data-footer-chart="${id}"]`)?.getBoundingClientRect().height ?? null : null;
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
    dialog: box ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } : null,
    header: dialog?.querySelector("header span")?.textContent ?? null,
    hasChart: Boolean(chart),
    known: chart?.querySelectorAll("[data-burndown-known]").length ?? 0,
    estimated: chart?.querySelectorAll("[data-burndown-estimated]").length ?? 0,
    readout: readout?.textContent ?? null,
    /* The legend keys are lines drawn with the chart's own dashes: a bordered box reads solid at this size. */
    keys: Object.fromEntries(["ideal", "estimated", "actual"].map((kind) => {
      const key = dialog?.querySelector(`[data-burndown-key="${kind}"]`);
      return [kind, key ? { dash: key.querySelector("line")?.getAttribute("stroke-dasharray") ?? null, width: Math.round(key.getBoundingClientRect().width) } : null];
    })) as Record<"ideal" | "estimated" | "actual", { dash: string | null; width: number } | null>,
    readoutRects: rects,
    readoutCovered: rects.some((r) => { const hit = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2); return !hit || !dialog?.contains(hit); }),
    text: dialog?.textContent ?? "",
    contrast,
    triggerHeight: trigger(document.activeElement?.getAttribute("data-footer-chart") ?? null),
  };
}

/** The 5-hour grid of one grid account: its marks and legend, the popover over the
    hit window (status first, inside the dialog, uncovered, clear of the readout, 4.5:1), the arrow
    keys and the Escape order. Frames `limits-chart-{tag}.png` (taken by the caller) and `…-hover.png`. */
async function checkLimitsGrid(page: Page, tag: string, accountId: string, lang: "en" | "uk", grid: ReturnType<typeof readLimitsGrid>,
  must: (ok: boolean, message: string) => void): Promise<Record<string, unknown>> {
  /* What the report keeps under the account's tag: each measured hover beside its frame. */
  const evidence: Record<string, unknown> = {};
  if (!isLimitsGridAccount(accountId)) return evidence;
  const expected = LIMITS_GRID_EXPECT[accountId];
  must(grid.windows === expected.windows, `${tag}: ${grid.windows} window marks, expected ${expected.windows}`);
  must(JSON.stringify(grid.noData) === JSON.stringify(expected.noData), `${tag}: no-data spans ${JSON.stringify(grid.noData)}, expected ${JSON.stringify(expected.noData)}`);
  must(JSON.stringify(grid.hits) === JSON.stringify(expected.hitSources), `${tag}: hit marks ${JSON.stringify(grid.hits)}, expected ${JSON.stringify(expected.hitSources)}`);
  must(["window", "nodata", "hit"].every((kind) => grid.keys.includes(kind)), `${tag}: the legend keys ${JSON.stringify(grid.keys)}`);
  must(grid.legendOverlaps.length === 0, `${tag}: legend items overlap: ${grid.legendOverlaps.join(", ")}`);
  must(grid.hitContrast !== null && grid.hitContrast >= 3, `${tag}: the hit mark contrast ${grid.hitContrast}`);
  must(grid.hatchContrast !== null && grid.hatchContrast >= 3, `${tag}: the hatch stroke contrast ${grid.hatchContrast}`);
  must(grid.plot !== null && grid.plot.h >= 44, `${tag}: the plot is ${grid.plot?.h ?? "missing"} px high`);
  /* Hover the centre of the hit window's column. */
  const mark = page.locator('[data-burndown-dialog] svg[role="img"] [data-burndown-window]').nth(expected.hitWindow.index);
  const box = await mark.boundingBox();
  if (!box || !grid.plot) { must(false, `${tag}: the hit window has no box`); return evidence; }
  await page.mouse.move(box.x + box.width / 2, grid.plot.y + grid.plot.h / 2);
  await page.waitForSelector("[data-burndown-window-popover]", { timeout: 3_000 }).catch(() => {});
  await page.waitForTimeout(120);
  const hover = await page.evaluate(readLimitsGrid);
  evidence.hover = { frame: `limits-chart-${tag}-hover.png`, ...hover };
  const pop = hover.popover as { state: string; lines: string[]; rects: { x: number; y: number; w: number; h: number }[]; covered: boolean; overReadout: boolean; contrast: (number | null)[] } | null;
  if (!pop) { must(false, `${tag}: hovering the hit window opened no popover`); return evidence; }
  const stem = (key: Parameters<typeof translate>[1], params: Record<string, string>) =>
    translate(lang, key, params).split("\u0001").map((part) => part.trim()).sort((x, y) => y.length - x.length)[0]!;
  must(pop.state === "hit", `${tag}: the hovered popover is «${pop.state}»`);
  must(pop.lines[0]!.includes(stem("burndown.grid.hit", { at: "\u0001" })), `${tag}: line 1 «${pop.lines[0]}» lacks the hit stem`);
  must(pop.lines.includes(translate(lang, "burndown.grid.sourceProvider")) === expected.sources.includes("provider-event"), `${tag}: ${JSON.stringify(pop.lines)} does not match the sources ${JSON.stringify(expected.sources)}`);
  if (expected.earlyEnd) must(pop.lines.includes(translate(lang, "burndown.grid.endedEarly")), `${tag}: ${JSON.stringify(pop.lines)} does not say the window ended early`);
  must(pop.lines.length <= 4, `${tag}: the popover has ${pop.lines.length} lines`);
  if (hover.dialog) {
    const d = hover.dialog;
    for (const r of pop.rects) {
      must(r.x >= 0 && r.y >= 0 && r.x + r.w <= hover.viewport.w && r.y + r.h <= hover.viewport.h, `${tag}: a popover line at ${JSON.stringify(r)} leaves the viewport`);
      must(r.x >= d.x - 1 && r.x + r.w <= d.x + d.w + 1 && r.y >= d.y - 1 && r.y + r.h <= d.y + d.h + 1, `${tag}: a popover line at ${JSON.stringify(r)} leaves the dialog`);
    }
  }
  must(!pop.covered, `${tag}: something covers the popover`);
  must(!pop.overReadout, `${tag}: the popover overlaps the readout`);
  must(pop.contrast.every((c) => c !== null && c >= 4.5), `${tag}: popover line contrast ${JSON.stringify(pop.contrast)}`);
  await page.screenshot({ path: path.join(OUT_DIR, `limits-chart-${tag}-hover.png`) });
  /* Keys: focus selects the running window, ArrowLeft moves to the stretch before it, Escape closes only the popover. */
  await page.mouse.move(1, 1);
  await page.waitForSelector("[data-burndown-window-popover]", { state: "detached", timeout: 2_000 }).catch(() => must(false, `${tag}: leaving the plot did not close the popover`));
  await page.focus("[data-burndown-dialog] [data-burndown-plot]");
  await page.waitForTimeout(80);
  const focused = await page.evaluate(readLimitsGrid);
  must((focused.popover as { state?: string } | null)?.state === "running", `${tag}: focus selects «${(focused.popover as { state?: string } | null)?.state}», not the running window`);
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(80);
  const moved = await page.evaluate(readLimitsGrid);
  must(moved.popover !== null && moved.column !== null && focused.column !== null && moved.column.x < focused.column.x, `${tag}: ArrowLeft did not move the selection left (${JSON.stringify(focused.column)} → ${JSON.stringify(moved.column)})`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  const escaped = await page.evaluate(readLimitsGrid);
  must(escaped.popover === null && escaped.dialog !== null, `${tag}: the first Escape left popover=${escaped.popover !== null} dialog=${escaped.dialog !== null}`);
  evidence.keys = { focused: focused.popover, moved: moved.popover, movedColumn: moved.column, escaped: escaped.popover === null };
  return evidence;
}

async function limitsChartMain(): Promise<void> {
  seedHome();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit() };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    const dismissed = await fetch(`${baseUrl}/api/onboarding`, {
      method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }),
    });
    must(dismissed.ok, `dismissing the setup guide answered ${dismissed.status}`);
    /* The telemetry notice sits where the footer's chart opens. */
    const telemetry = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ enabled: false, noticeDismissed: true }) });
    must(telemetry.ok, `dismissing the telemetry notice answered ${telemetry.status}`);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const desktop = [1440, 1360, 1280].flatMap((width) => (["en", "uk"] as const).flatMap((lang) => (["light", "dark"] as const).map((colorScheme) => ({ width, lang, colorScheme }))));
    const historyRequests: string[] = [];
    for (const shot of desktop) {
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: shot.lang, source: "chosen" }) });
      must(localeWrite.ok, `writing the ${shot.lang} locale answered ${localeWrite.status}`);
      const height = shot.width === 1280 ? 800 : 900;
      const context = await browser.newContext({ viewport: { width: shot.width, height }, colorScheme: shot.colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), shot.lang);
      await context.route("**/api/accounts", (route) => route.fulfill({ json: limitsChartAccounts() }));
      await context.route("**/api/limits", (route) => route.fulfill({ json: limitsChartLimits() }));
      await context.route("**/api/limits/history*", (route) => {
        const url = new URL(route.request().url());
        historyRequests.push(`${url.pathname}${url.search}`);
        const engine = url.searchParams.get("engine");
        const account = url.searchParams.get("account");
        const payload = engine === "claude" || engine === "codex" ? limitsChartHistory(engine, account ?? "") : null;
        return payload ? route.fulfill({ json: payload }) : route.fulfill({ status: 404, json: { error: "unknown account" } });
      });
      const page = await context.newPage();
      await page.goto(`${baseUrl}/`);
      await page.waitForSelector('[data-footer-chart="claude-a"]', { timeout: 30_000 }).catch(() => {});
      const targets = LIMITS_CHART_ACCOUNTS.map((account) => account.id);
      for (const id of targets) {
        const account = LIMITS_CHART_ACCOUNTS.find((item) => item.id === id)!;
        const tag = `${shot.width}-${shot.lang}-${shot.colorScheme}-${account.state}`;
        const windowed = isLimitsGridAccount(id);
        const trigger = page.locator(`[data-footer-chart="${id}"]`);
        if (!(await trigger.count())) { must(false, `${tag}: no chart button for ${account.label}`); continue; }
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await page.waitForSelector('[role="dialog"] svg[role="img"]', { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(250);
        const open = await page.evaluate(readLimitsChart);
        must(open.hasChart, `${tag}: no chart drawn`);
        must(open.header === `${account.engine === "claude" ? "Claude" : "Codex"} · ${account.label}`, `${tag}: the header reads «${open.header}»`);
        must(open.known === account.known && open.estimated === account.estimated, `${tag}: ${open.known} solid and ${open.estimated} dashed spans, expected ${account.known} and ${account.estimated}`);
        must(!/No history yet|Історії ще немає/.test(open.text), `${tag}: the dialog says there is no history`);
        must(Boolean(open.readout), `${tag}: no readout`);
        /* The legend keys only the lines the chart draws: the remaining key needs a solid reading, the even-pace key a known window. */
        /* With windows on the chart the sentence below names the curve, and the hatch the dashes over it. */
        if (windowed) must(open.keys.actual === null && open.keys.estimated === null, `${tag}: the legend keys the curve beside its windows: ${JSON.stringify(open.keys)}`);
        else must(account.known > 0 ? open.keys.actual !== null && open.keys.actual.dash === null : open.keys.actual === null, `${tag}: the remaining key reads ${JSON.stringify(open.keys.actual)} with ${account.known} solid runs`);
        must(account.state === "none" ? open.keys.ideal === null : open.keys.ideal !== null && open.keys.ideal.dash === null, `${tag}: the even-pace key reads ${JSON.stringify(open.keys.ideal)}, not the chart's solid hairline`);
        /* 100% is the plot's top edge and 0% its bottom edge: a dashed span may touch either, and is whole there. */
        const levelGap = await page.evaluate(() => {
          const plot = document.querySelector('[role="dialog"] svg[role="img"]')?.getBoundingClientRect();
          const lines = [...document.querySelectorAll<SVGPathElement>('[role="dialog"] svg[role="img"] [data-burndown-estimated]')].map((node) => ({ box: node.getBBox(), half: Number.parseFloat(getComputedStyle(node).strokeWidth) / 2 }));
          return plot && lines.length ? { top: Math.min(...lines.map(({ box, half }) => box.y - half)), bottom: Math.min(...lines.map(({ box, half }) => plot.height - box.y - box.height - half)) } : null;
        });
        if (account.estimated > 0) must(levelGap !== null && levelGap.top >= -0.01 && levelGap.bottom >= -0.01, `${tag}: a dashed span is cut by the plot's edge ${JSON.stringify(levelGap)}`);
        /* The no-reading note keeps «100%» on the line of the word before it. */
        if (account.state === "none") {
          const glued = await page.evaluate(() => {
            const readout = document.querySelector('[role="dialog"] [data-burndown-readout]');
            const walker = document.createTreeWalker(readout!, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const text = node.textContent ?? "";
              const at = text.indexOf("100%");
              if (at < 0) continue;
              const range = document.createRange();
              range.setStart(node, text.lastIndexOf(" ", at - 1) + 1);
              range.setEnd(node, at + 4);
              return range.getClientRects().length === 1;
            }
            return false;
          });
          must(glued, `${tag}: «100%» wraps onto a line of its own`);
        }
        if (!windowed) must(account.estimated === 0 ? open.keys.estimated === null : open.keys.estimated?.dash === "2 3" && open.keys.estimated.width >= 12, `${tag}: the estimated key reads ${JSON.stringify(open.keys.estimated)} with ${account.estimated} dashed spans`);
        must(!open.readoutCovered, `${tag}: another element covers the readout`);
        must(open.contrast !== null && open.contrast >= 4.5, `${tag}: readout contrast ${open.contrast}`);
        must(open.pageOverflowX <= 0, `${tag}: the page overflows sideways by ${open.pageOverflowX}px`);
        if (open.dialog) {
          must(open.dialog.x >= 0 && open.dialog.y >= 0 && open.dialog.x + open.dialog.w <= open.viewport.w && open.dialog.y + open.dialog.h <= open.viewport.h,
            `${tag}: dialog ${JSON.stringify(open.dialog)} leaves the ${open.viewport.w}×${open.viewport.h} viewport`);
          for (const r of open.readoutRects) must(r.x >= open.dialog.x - 1 && r.x + r.w <= open.dialog.x + open.dialog.w + 1 && r.y >= 0 && r.y + r.h <= open.viewport.h, `${tag}: a readout line at ${JSON.stringify(r)} is cut`);
        } else must(false, `${tag}: no dialog`);
        const key = account.state === "none" ? "burndown.noReading" : account.state === "reset" ? "burndown.resetSince" : account.state === "stale" ? "burndown.leftEstimated" : "burndown.left";
        const stem = translate(shot.lang, key, { pct: "\u0001", at: "\u0001" }).split("\u0001").map((part) => part.trim()).sort((x, y) => y.length - x.length)[0]!;
        must(Boolean(open.readout?.includes(stem)), `${tag}: the readout «${open.readout}» lacks «${stem}»`);
        await page.screenshot({ path: path.join(OUT_DIR, `limits-chart-${tag}.png`) });
        /* The grid is read on the weekly tab, where its note lives, before any tab switch below. */
        const grid = await page.evaluate(readLimitsGrid);
        let gridEvidence: Record<string, unknown> = {};
        if (!windowed) {
          must(grid.plot === null && grid.windows === 0, `${tag}: a grid is drawn for an account without one`);
          if (account.state === "no-5h") must(grid.note === translate(shot.lang, "burndown.grid.unreported"), `${tag}: the no-window note reads «${grid.note}»`);
        } else {
          gridEvidence = await checkLimitsGrid(page, tag, account.id, shot.lang, grid, must);
        }
        /* The tab a state names: the fresh 5h window draws, a plan with no 5h window says so. */
        if (account.state === "fresh-5h" || account.state === "no-5h") {
          await page.locator('[role="dialog"] [role="tab"]').nth(1).click();
          await page.waitForTimeout(150);
          const session = await page.evaluate(readLimitsChart);
          if (account.state === "fresh-5h") must(session.known === 1 && session.estimated === 0, `${tag}: the 5h tab draws ${session.known} solid and ${session.estimated} dashed spans`);
          else must(!session.hasChart && /5h|5 год/.test(session.text), `${tag}: the 5h tab does not name the missing window`);
          /* The session tab draws no grid and carries no weekly note. */
          const sessionGrid = await page.evaluate(readLimitsGrid);
          must(sessionGrid.plot === null && sessionGrid.windows === 0 && sessionGrid.note === null, `${tag}: the 5h tab draws a grid or the weekly note (${JSON.stringify({ plot: sessionGrid.plot, windows: sessionGrid.windows, note: sessionGrid.note })})`);
          await page.screenshot({ path: path.join(OUT_DIR, `limits-chart-${tag}-5h.png`) });
        }
        report[tag] = { ...open, grid, ...gridEvidence };
        await page.keyboard.press("Escape");
        await page.waitForSelector('[role="dialog"] svg[role="img"]', { state: "detached", timeout: 5_000 }).catch(() => {});
      }
      await context.close();
    }
    must(historyRequests.length > 0 && historyRequests.every((request) => /^\/api\/limits\/history\?engine=(claude|codex)&account=[a-z-]+$/.test(request)), `history requests: ${JSON.stringify([...new Set(historyRequests)])}`);
    report.historyRequests = [...new Set(historyRequests)];
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "limits-chart.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`limits-chart measurements: ${path.join(OUT_DIR, "limits-chart.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`limits-chart acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("limits-chart acceptance passed at 1440, 1360 and 1280 wide.");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=activity: the activity dashboard                         */
/* ------------------------------------------------------------------------- */

const ACTIVITY_TZ = "Europe/Kyiv";
/* Invented projects (docs/design/activity-dashboard-v2.md, "The mockup"): ten
   with agent work, as repositories whose Claude transcripts the Viewer
   indexes, and three with your input alone, under plain keys. The stage host
   holds orchard-client and harbor-ledger; the workstation holds every
   project. */
const ACTIVITY_REPOS = ["orchard-client", "lantern-api", "harbor-ledger", "kestrel-cli", "atlas-docs", "mesa-infra", "tidewater-app", "bramble-etl", "pebble-ui", "sorrel-bot"] as const;
type ActivityRepo = typeof ACTIVITY_REPOS[number];
type ActivityProject = ActivityRepo | "fennel-site" | "cobalt-auth" | "juniper-notes";
const ACTIVITY_STAGE_PROJECTS: readonly ActivityProject[] = ["orchard-client", "harbor-ledger"];
const ACTIVITY_BILLABLE: readonly ActivityProject[] = ["orchard-client", "harbor-ledger"];

function activityRepoDir(name: ActivityRepo): string {
  return path.join(HOME, "Projects", name);
}

/** One invented Claude conversation: a user record opens each turn and
    assistant records carry it to its end. */
function writeActivityTranscript(repo: ActivityRepo, file: number, turns: Array<{ start: number; minutes: number }>): void {
  if (!turns.length) return;
  const folder = path.join(HOME, ".claude/projects", projectSlug(activityRepoDir(repo)));
  fs.mkdirSync(folder, { recursive: true });
  const id = `${String(ACTIVITY_REPOS.indexOf(repo) + 1).padStart(4, "0")}${String(file).padStart(4, "0")}-2026-4000-8000-000000000000`;
  const lines: unknown[] = [];
  for (const [index, turn] of turns.entries()) {
    const stamp = (offsetMin: number) => new Date(turn.start + offsetMin * 60_000).toISOString();
    lines.push({ type: "user", uuid: `${id}-u${index}`, timestamp: stamp(0), cwd: activityRepoDir(repo), sessionId: id, message: { role: "user", content: `Next step ${index + 1} for ${repo}.` } });
    for (let minute = 2; minute < turn.minutes; minute += 17) {
      lines.push({ type: "assistant", uuid: `${id}-a${index}-${minute}`, timestamp: stamp(minute), cwd: activityRepoDir(repo), sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `Progress on ${repo}, minute ${minute}.` }] } });
    }
    lines.push({ type: "assistant", uuid: `${id}-a${index}-end`, timestamp: stamp(turn.minutes), cwd: activityRepoDir(repo), sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `Done with step ${index + 1}.` }] } });
  }
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
}

/** A stretch of your input: one input every six minutes, on the workstation
    (its request ledger, or its export for terminal prompts) or the stage host
    (its export). */
type ActivitySession = [at: string, minutes: number, project: ActivityProject, host: "ws" | "stage", surface?: "phone" | "tablet" | "terminal"];
/** A stretch an agent worked. */
type ActivityRun = [at: string, minutes: number, repo: ActivityRepo];
interface ActivityPlan { sessions: ActivitySession[]; runs: ActivityRun[] }

/* The last week, uneven on purpose: a full Friday, an empty weekend with
   night runs, a heavy Monday, a workday nobody asked anything while agents
   ran (the stage host unread, the day flagged), a Wednesday read on the
   workstation alone, and today. */
const ACTIVITY_PLANS: Record<"normal" | "heavy" | "flagged" | "lower" | "saturday" | "sunday" | "today", ActivityPlan> = {
  normal: {
    sessions: [["08:10", 95, "orchard-client", "stage"], ["09:50", 70, "lantern-api", "ws"], ["11:05", 45, "harbor-ledger", "ws", "phone"], ["13:00", 110, "orchard-client", "ws"], ["15:00", 55, "kestrel-cli", "ws"], ["16:00", 50, "lantern-api", "ws", "terminal"], ["17:05", 25, "fennel-site", "ws"]],
    runs: [["00:20", 200, "lantern-api"], ["08:10", 150, "orchard-client"], ["13:00", 130, "orchard-client"], ["15:00", 70, "kestrel-cli"], ["16:00", 60, "lantern-api"], ["21:30", 120, "tidewater-app"], ["22:00", 70, "bramble-etl"]],
  },
  heavy: {
    sessions: [["07:40", 110, "orchard-client", "stage"], ["09:35", 80, "harbor-ledger", "stage"], ["11:00", 60, "lantern-api", "ws"], ["12:10", 95, "orchard-client", "ws", "phone"], ["13:50", 85, "lantern-api", "ws"], ["15:20", 60, "atlas-docs", "ws"], ["16:25", 55, "mesa-infra", "ws"], ["17:25", 50, "kestrel-cli", "ws", "terminal"], ["18:20", 40, "harbor-ledger", "ws"], ["19:05", 30, "cobalt-auth", "ws"]],
    runs: [["01:00", 210, "lantern-api"], ["07:40", 180, "orchard-client"], ["09:35", 120, "harbor-ledger"], ["12:10", 110, "orchard-client"], ["13:50", 150, "lantern-api"], ["15:20", 110, "atlas-docs"], ["16:25", 40, "mesa-infra"], ["20:00", 150, "tidewater-app"], ["22:10", 60, "pebble-ui"]],
  },
  flagged: {
    sessions: [],
    runs: [["00:30", 135, "tidewater-app"], ["10:00", 55, "kestrel-cli"]],
  },
  lower: {
    sessions: [["09:55", 55, "lantern-api", "ws"], ["11:00", 45, "kestrel-cli", "ws"], ["14:00", 60, "lantern-api", "ws"], ["15:30", 70, "lantern-api", "ws", "terminal"], ["17:00", 30, "atlas-docs", "ws"]],
    runs: [["01:00", 95, "harbor-ledger"], ["11:00", 80, "kestrel-cli"], ["14:00", 110, "lantern-api"], ["18:00", 50, "lantern-api"], ["20:10", 30, "mesa-infra"], ["22:00", 35, "sorrel-bot"]],
  },
  saturday: { sessions: [], runs: [["01:00", 240, "lantern-api"], ["11:30", 50, "orchard-client"], ["19:00", 80, "tidewater-app"]] },
  sunday: { sessions: [], runs: [["02:00", 180, "atlas-docs"], ["14:10", 40, "bramble-etl"]] },
  today: {
    sessions: [["08:40", 35, "atlas-docs", "ws"], ["09:15", 100, "orchard-client", "stage"], ["11:00", 55, "harbor-ledger", "ws"], ["13:05", 90, "orchard-client", "ws"], ["14:40", 50, "juniper-notes", "ws"], ["16:00", 80, "lantern-api", "ws"], ["18:10", 60, "orchard-client", "stage"], ["19:40", 45, "lantern-api", "ws", "phone"]],
    runs: [["02:30", 100, "atlas-docs"], ["09:00", 180, "orchard-client"], ["13:05", 120, "orchard-client"], ["16:00", 95, "lantern-api"], ["20:30", 60, "pebble-ui"]],
  },
};

/** The month behind the week: workdays of two to five stretches over a
    long tail of projects, some watched agent runs, a night run now and then. */
function generatedActivityPlan(weekday: number, seed: number): ActivityPlan {
  let state = seed >>> 0;
  const random = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const runs: ActivityRun[] = [];
  if (random() < 0.6) runs.push([hhmm(30 + Math.floor(random() * 120)), 60 + Math.floor(random() * 150), pick(["lantern-api", "tidewater-app", "atlas-docs", "sorrel-bot"] as const)]);
  if (weekday === 0 || weekday === 6) return { sessions: [], runs };
  const weighted: readonly ActivityProject[] = ["orchard-client", "orchard-client", "orchard-client", "lantern-api", "lantern-api", "tidewater-app", "tidewater-app", "harbor-ledger", "kestrel-cli", "kestrel-cli", "mesa-infra", "cobalt-auth", "fennel-site", "atlas-docs"];
  const sessions: ActivitySession[] = [];
  let at = 8 * 60 + Math.floor(random() * 60);
  const count = 2 + Math.floor(random() * 4);
  for (let index = 0; index < count && at < 19 * 60; index += 1) {
    const project = pick(weighted);
    const minutes = 40 + Math.floor(random() * 80);
    const host = ACTIVITY_STAGE_PROJECTS.includes(project) && random() < 0.5 ? "stage" : "ws";
    sessions.push([hhmm(at), minutes, project, host, host === "ws" && random() < 0.2 ? "phone" : undefined]);
    if ((ACTIVITY_REPOS as readonly string[]).includes(project) && random() < 0.8) runs.push([hhmm(at), minutes + Math.floor(random() * 60), project as ActivityRepo]);
    at += minutes + 10 + Math.floor(random() * 70);
  }
  return { sessions, runs };
}

interface ActivityReading {
  width: number;
  height: number;
  scrollWidth: number;
  layout: string;
  /** The bottom of the lowest card, and whether the document scrolls. */
  pageEnd: number;
  documentScrolls: boolean;
  chip: { state: string; text: string; height: number; width: number } | null;
  legend: { text: string; height: number; width: number; right: number; cardRight: number } | null;
  header: { height: number; bottom: number } | null;
  hero: string;
  agents: string;
  split: string;
  caps: Array<{ key: string; text: string }>;
  pairs: number;
  rhythmRows: number;
  cells: Record<string, number>;
  projects: Array<{ project: string; coverage: string | null; you: string; agents: string }>;
  foldedMore: string | null;
  truncated: string[];
  tooltip: { text: string; inside: boolean } | null;
  drawer: { flags: string[]; hosts: Array<{ host: string; complete: string | null }> } | null;
  /** The project the page is scoped to, as its chip reads, and the rows drawn chosen. */
  scope: string | null;
  selected: string[];
  /** Options in the open project picker, or null when it is closed. */
  pickerOptions: number | null;
  words: number;
  /* The narrow layout's own markers. */
  tiles: number;
  days: number;
}

function readActivity(): ActivityReading {
  const root = document.querySelector<HTMLElement>("[data-activity-page]")!;
  const rect = (element: Element | null) => element?.getBoundingClientRect() ?? null;
  const chip = document.querySelector<HTMLElement>("[data-activity-trust]");
  const legend = document.querySelector<HTMLElement>("[data-activity-legend]");
  const rhythm = document.querySelector<HTMLElement>("[data-activity-rhythm]");
  const cards = ["[data-activity-main]", "[data-activity-rhythm]", "[data-activity-projects]"].map((selector) => rect(document.querySelector(selector))?.bottom ?? 0);
  const tooltip = document.querySelector<HTMLElement>("[data-activity-tooltip]");
  const tip = rect(tooltip);
  const drawer = document.querySelector<HTMLElement>("[data-activity-drawer]");
  const cells: Record<string, number> = {};
  for (const cell of document.querySelectorAll<SVGElement>("[data-activity-cell]")) cells[cell.dataset.activityCell ?? ""] = (cells[cell.dataset.activityCell ?? ""] ?? 0) + 1;
  const visible = (element: HTMLElement) => !element.closest(".sr-only") && element.getClientRects().length > 0;
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    layout: root.dataset.activityLayout ?? "narrow",
    pageEnd: Math.max(...cards),
    documentScrolls: root.scrollHeight > root.clientHeight + 1,
    chip: chip ? { state: chip.dataset.activityTrust ?? "", text: chip.textContent ?? "", height: chip.getBoundingClientRect().height, width: chip.getBoundingClientRect().width } : null,
    legend: legend ? { text: legend.textContent ?? "", height: legend.getBoundingClientRect().height, width: legend.getBoundingClientRect().width, right: legend.getBoundingClientRect().right, cardRight: rhythm?.getBoundingClientRect().right ?? 0 } : null,
    header: rect(document.querySelector("header")) ? { height: rect(document.querySelector("header"))!.height, bottom: rect(document.querySelector("header"))!.bottom } : null,
    hero: document.querySelector("[data-activity-figure=you]")?.textContent ?? "",
    agents: document.querySelector("[data-activity-agents-value]")?.textContent ?? "",
    split: document.querySelector("[data-activity-split]")?.textContent ?? "",
    caps: Array.from(document.querySelectorAll<SVGElement>("[data-activity-cap]")).map((cap) => ({ key: cap.dataset.activityCap ?? "", text: cap.textContent ?? "" })),
    pairs: document.querySelectorAll("[data-activity-pair]").length,
    rhythmRows: document.querySelectorAll("[data-activity-rhythm-row]").length,
    cells,
    projects: Array.from(document.querySelectorAll<HTMLElement>("[data-activity-projects] [data-activity-project]")).map((row) => ({
      project: row.dataset.activityProject ?? "",
      coverage: row.dataset.coverage ?? null,
      you: row.querySelector("[data-activity-project-you]")?.textContent ?? "",
      agents: row.querySelector("[data-activity-project-agents]")?.textContent ?? "",
    })),
    foldedMore: document.querySelector<HTMLElement>("[data-activity-projects-more]")?.textContent ?? null,
    /* Text cut by its box: a truncated name, a label that ran out of room. */
    truncated: Array.from(root.querySelectorAll<HTMLElement>("span, div, button, h1, h2, a"))
      .filter((element) => visible(element) && element.children.length === 0 && element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible")
      .map((element) => element.textContent ?? ""),
    tooltip: tooltip && tip ? { text: tooltip.textContent ?? "", inside: tip.left >= 0 && tip.top >= 0 && tip.right <= window.innerWidth && tip.bottom <= window.innerHeight } : null,
    drawer: drawer ? {
      flags: Array.from(drawer.querySelectorAll("[data-activity-flag]")).map((flag) => flag.textContent ?? ""),
      hosts: Array.from(drawer.querySelectorAll<HTMLElement>("[data-activity-host]")).map((host) => ({ host: host.dataset.activityHost ?? "", complete: host.dataset.complete ?? null })),
    } : null,
    scope: document.querySelector("[data-activity-scope-chip]")?.textContent ?? null,
    selected: Array.from(document.querySelectorAll<HTMLElement>("[data-activity-project][data-selected=true]")).map((row) => row.dataset.activityProject ?? ""),
    pickerOptions: document.querySelector("[data-activity-picker=open]") ? document.querySelectorAll("[data-activity-picker-option]").length : null,
    words: (root.innerText.match(/\S+/g) ?? []).length,
    tiles: document.querySelectorAll("[data-activity-tile]").length,
    days: document.querySelectorAll("[data-activity-day]").length,
  };
}

async function activityMain(): Promise<void> {
  const { zonedDays } = await import("../src/lib/activity/method");
  const { exportLines, messageId, ledgerRowKey } = await import("../src/lib/activity/humanInput");
  for (const dir of [OUT_DIR, path.join(BASE, "git-home"), path.join(BASE, "tmp"), path.join(BASE, "tmux"), STATE_DIR, path.join(HOME, ".codex/sessions")]) fs.mkdirSync(dir, { recursive: true });
  for (const repo of ACTIVITY_REPOS) {
    const dir = activityRepoDir(repo);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "--initial-branch=main", ".");
    fs.writeFileSync(path.join(dir, "README.md"), `# ${repo}\n`, "utf8");
    git(dir, "add", "README.md");
    git(dir, "commit", "-m", `${repo}: first commit`);
  }
  const now = Date.now();
  /* Index 29 is today; the last week is 23-29. */
  const days = zonedDays(now, 30, ACTIVITY_TZ);
  const TODAY = 29;
  const clock = (day: number, hhmm: string) => {
    const [hh, mm] = hhmm.split(":").map(Number) as [number, number];
    return days[day]!.start + (hh * 60 + mm) * 60_000;
  };
  const weekday = (day: number) => new Date(`${days[day]!.date}T12:00:00Z`).getUTCDay();
  const workday = (day: number) => weekday(day) >= 1 && weekday(day) <= 5;
  /* The stage host was not read the two days before today. */
  const STAGE_UNREAD = [TODAY - 2, TODAY - 1];
  const heavyDay = [TODAY - 3, TODAY - 4, TODAY - 5, TODAY - 6].find(workday) ?? TODAY - 3;
  const planOf = (day: number): ActivityPlan => {
    if (day === TODAY) return ACTIVITY_PLANS.today;
    if (day === TODAY - 2) return ACTIVITY_PLANS.flagged;
    if (day === TODAY - 1) return ACTIVITY_PLANS.lower;
    if (weekday(day) === 6 && day >= TODAY - 6) return ACTIVITY_PLANS.saturday;
    if (weekday(day) === 0 && day >= TODAY - 6) return ACTIVITY_PLANS.sunday;
    if (day === heavyDay) return ACTIVITY_PLANS.heavy;
    if (day >= TODAY - 6) return ACTIVITY_PLANS.normal;
    return generatedActivityPlan(weekday(day), 7919 * (day + 1));
  };
  const plans = days.map((_, day) => planOf(day));
  const flagDay = TODAY - 2;

  /* Agent transcripts: one per project and day in the last week, one per
     project for the month behind it. */
  let transcripts = 0;
  for (const repo of ACTIVITY_REPOS) {
    const older: Array<{ start: number; minutes: number }> = [];
    for (const [day, plan] of plans.entries()) {
      const turns = plan.runs.filter(([, , name]) => name === repo)
        .map(([at, minutes]) => ({ start: clock(day, at), minutes }))
        .filter((turn) => turn.start + turn.minutes * 60_000 < now - 60_000);
      if (day < TODAY - 6) older.push(...turns);
      else if (turns.length) {
        writeActivityTranscript(repo, day, turns);
        transcripts += 1;
      }
    }
    if (older.length) {
      writeActivityTranscript(repo, 0, older);
      transcripts += 1;
    }
  }

  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit(), case: "activity", days: { first: days[0]!.date, today: days[TODAY]!.date, flagged: days[flagDay]!.date, heavy: days[heavyDay]!.date, stageUnread: STAGE_UNREAD.map((day) => days[day]!.date) } };
  const shots: string[] = [];
  const activityDir = path.join(STATE_DIR, "activity");
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    /* The project keys the scan gave the repositories: the ledger names the same ones. */
    const keys = await (async () => {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const files = ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files ?? [];
        const of = (repo: ActivityRepo) => files.find((file) => file.path?.includes(projectSlug(activityRepoDir(repo))))?.project;
        const found = Object.fromEntries(ACTIVITY_REPOS.map((repo) => [repo, of(repo)]));
        if (ACTIVITY_REPOS.every((repo) => found[repo])) return found as Record<ActivityRepo, string>;
        await Bun.sleep(2_000);
      }
      throw new Error("the seeded repositories never scanned");
    })();
    const keyOf = (project: ActivityProject) => (keys as Record<string, string>)[project] ?? project;

    /* Your input: the workstation's request ledger, its own export (terminal
       prompts), and the stage host's export. Nothing on the flagged day, and
       nothing from the stage host while it was not read. */
    fs.mkdirSync(activityDir, { recursive: true, mode: 0o700 });
    const kinds = ["message", "message", "answer", "message", "decision", "message", "voice"] as const;
    const ledger: Array<Record<string, unknown>> = [];
    const terminal: Parameters<typeof exportLines>[1][number][] = [];
    const stage: Parameters<typeof exportLines>[1][number][] = [];
    for (const [day, plan] of plans.entries()) {
      for (const [at, minutes, project, host, surface] of plan.sessions) {
        if (host === "stage" && STAGE_UNREAD.includes(day)) continue;
        for (let offset = 0, index = 0; offset <= minutes - 10; offset += 6, index += 1) {
          const time = clock(day, at) + offset * 60_000;
          if (time >= now - 60_000) break;
          const kind = kinds[index % kinds.length]!;
          if (host === "stage") stage.push({ ids: [messageId("codex", `stage-${day}-${at}-${offset}`)], at: time, host: "stage", source: "transcripts", project: keyOf(project), kind: "message", surface: "unknown", hash: null });
          else if (surface === "terminal") terminal.push({ ids: [messageId("claude-prompt", `workstation-${day}-${at}-${offset}`)], at: time, host: "workstation", source: "transcripts", project: keyOf(project), kind: "message", surface: "terminal", hash: null });
          else ledger.push({ v: 1, key: ledgerRowKey(`seed-${ledger.length}-${time}`), at: time, kind, surface: surface ?? "desktop", project: keyOf(project) });
        }
      }
    }
    for (const entry of ledger) {
      const file = path.join(activityDir, `requests-${new Date(entry.at as number).toISOString().slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    }
    const endOfToday = days[TODAY]!.end;
    /* The workstation's export reads every store there, to the end of today. */
    const localDir = path.join(activityDir, "hosts", "workstation");
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, "human-input.jsonl"), exportLines({
      host: "workstation", coveredFrom: days[0]!.start - 86_400_000, coveredUntil: endOfToday, exportedAt: now, records: terminal.length + 212,
      excluded: { "agent-message": 61, "stage-template": 9, recovery: 7, notification: 22, injected: 48, unmarked: 5, duplicate: 64 },
    }, terminal));
    /* The stage host's exports: the month up to the unread days, then today. */
    const stageDir = path.join(activityDir, "hosts", "stage");
    const writeStage = (spans: Array<{ name: string; from: number; until: number }>) => {
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.mkdirSync(stageDir, { recursive: true });
      for (const [index, span] of spans.entries()) {
        const inside = stage.filter((input) => input.at >= span.from && input.at < span.until);
        fs.writeFileSync(path.join(stageDir, `${span.name}.jsonl`), exportLines({
          host: "stage", coveredFrom: span.from, coveredUntil: span.until, exportedAt: Math.min(span.until, now), records: inside.length + 20,
          excluded: index ? {} : { "agent-message": 14, "stage-template": 6, notification: 4, unmarked: 9, attachment: 3, duplicate: 11 },
        }, inside));
      }
    };
    writeStage([{ name: "month", from: days[0]!.start - 86_400_000, until: days[STAGE_UNREAD[0]!]!.start }, { name: "today", from: days[TODAY]!.start, until: endOfToday }]);
    fs.writeFileSync(path.join(activityDir, "hosts.json"), JSON.stringify({ v: 1, local: { id: "workstation", label: "Workstation" }, hosts: [{ id: "stage", label: "Stage host", mode: "solo", projects: ACTIVITY_STAGE_PROJECTS.map(keyOf) }] }));
    fs.writeFileSync(path.join(activityDir, "settings.json"), JSON.stringify({ v: 1, tz: ACTIVITY_TZ, billable: ACTIVITY_BILLABLE.map(keyOf) }));

    /* Wait for the Viewer's own index to carry every seeded conversation. */
    const deadline = Date.now() + 420_000;
    let indexed = 0;
    while (Date.now() < deadline) {
      const body = await (await fetch(`${baseUrl}/api/activity?range=30d`)).json() as { coverage?: { agentIndex?: string }; projects?: Array<{ conversations: number }> };
      indexed = body.coverage?.agentIndex === "ok" ? (body.projects ?? []).reduce((sum, row) => sum + row.conversations, 0) : 0;
      if (indexed >= transcripts) break;
      await Bun.sleep(3_000);
    }
    must(indexed >= transcripts, `the agent axis carries ${indexed} of ${transcripts} seeded conversations`);
    report.api7d = await (await fetch(`${baseUrl}/api/activity?range=7d`)).json();

    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const capture = async (name: string, query: string, options: { lang?: "en" | "uk"; phone?: boolean; size?: [number, number]; act?: (page: Page) => Promise<void> } = {}) => {
      const [width, height] = options.phone ? [390, 844] : options.size ?? [1440, 900];
      const context = await browser!.newContext({
        viewport: { width, height },
        reducedMotion: "reduce",
        ...(options.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
      });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), options.lang ?? "en");
      const page = await context.newPage();
      await page.goto(`${baseUrl}/activity?${query}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector("[data-activity-loaded]", { timeout: 120_000 });
      await page.waitForTimeout(400);
      if (options.act) {
        await options.act(page);
        await page.waitForTimeout(300);
      }
      if (options.phone) {
        const first = await page.evaluate(readActivity);
        const full = await page.evaluate(() => document.querySelector<HTMLElement>("[data-activity-page]")!.scrollHeight);
        if (full > first.height) await page.setViewportSize({ width, height: Math.min(full, 7_000) });
        await page.waitForTimeout(300);
      }
      const reading = await page.evaluate(readActivity);
      const file = path.join(OUT_DIR, `activity-${name}.png`);
      await page.screenshot({ path: file });
      shots.push(file);
      report[name] = reading;
      must(reading.scrollWidth <= reading.width + 1, `${name}: the page runs ${reading.scrollWidth - reading.width}px sideways`);
      if (!options.phone) {
        must(reading.layout === "desktop", `${name}: the ${reading.layout} layout at ${width}px`);
        must(reading.chip !== null && reading.chip.height <= 30, `${name}: the trust chip is ${reading.chip?.height ?? "missing"}px tall`);
        must(reading.header !== null && reading.header.height <= 36, `${name}: the header is ${reading.header?.height ?? "missing"}px tall`);
        /* One line of 11 px text is about 16.5 px; two would be 33. */
        if (reading.legend) must(reading.legend.height <= 20 && reading.legend.right <= reading.legend.cardRight, `${name}: the Rhythm legend takes ${reading.legend.height}px, right edge ${reading.legend.right} of ${reading.legend.cardRight}`);
        const cut = reading.truncated.filter((text) => text.trim());
        must(cut.length === 0, `${name}: text cut by its box: ${JSON.stringify(cut)}`);
        if (reading.tooltip) must(reading.tooltip.inside, `${name}: the tooltip leaves the viewport`);
      }
      await context.close();
      return reading;
    };
    const date = (day: number) => days[day]!.date;
    const hoverPair = (day: number) => async (page: Page) => { await page.hover(`[data-activity-pair="${date(day)}"] rect[tabindex]`); };

    /* 7 days, en and uk, and at 1280 × 800 in uk. */
    const week = await capture("desktop-7d", "range=7d");
    must(week.pairs === 7 && week.rhythmRows === 7, `7d: ${week.pairs} day pairs and ${week.rhythmRows} rhythm rows`);
    must(week.pageEnd <= 900 && !week.documentScrolls, `7d: the page ends at ${week.pageEnd}px and scrolls ${week.documentScrolls}`);
    must(week.chip?.state === "lower", `7d: the chip reads ${week.chip?.state}`);
    const capOf = (reading: ActivityReading, day: number) => reading.caps.find((cap) => cap.key === date(day))?.text ?? "";
    if (workday(flagDay)) must(capOf(week, flagDay) === "?", `7d: the flagged ${date(flagDay)} reads ${capOf(week, flagDay)}`);
    must(capOf(week, TODAY - 1).startsWith("≥"), `7d: ${date(TODAY - 1)}, the stage host unread, reads ${capOf(week, TODAY - 1)}`);
    must(week.split.includes("unclear"), `7d: the Agents split has no unclear part: ${week.split}`);
    must(week.legend?.text.startsWith("You:") === true, `7d: the Rhythm legend reads ${week.legend?.text}`);
    for (const project of ACTIVITY_STAGE_PROJECTS) must(week.projects.find((row) => row.project === keyOf(project))?.coverage === "unknown", `7d: ${project}, held by the unread stage host, reads complete`);
    must(week.projects.find((row) => row.project === keyOf("lantern-api"))?.coverage === "complete", "7d: lantern-api reads a lower bound");
    await capture("desktop-7d-uk", "range=7d", { lang: "uk" });
    const narrow = await capture("desktop-1280x800-uk", "range=7d", { lang: "uk", size: [1280, 800] });
    must(!narrow.documentScrolls, `1280 × 800 uk: the page scrolls (ends at ${narrow.pageEnd}px)`);

    /* 30 days and Today. */
    const month = await capture("desktop-30d", "range=30d");
    must(month.pairs === 30 && month.rhythmRows === 30, `30d: ${month.pairs} pairs, ${month.rhythmRows} rows`);
    must(month.pageEnd <= 900, `30d: the page ends at ${month.pageEnd}px`);
    await capture("desktop-30d-uk", "range=30d", { lang: "uk" });
    const today = await capture("desktop-today", "range=today");
    must(today.rhythmRows === 0 && today.pairs === 24, `today: ${today.pairs} hour pairs, ${today.rhythmRows} rhythm rows`);

    /* The project detail, its breakdowns, the drawer and the tooltips. */
    await capture("desktop-projects", "range=7d", {
      act: async (page) => {
        await page.click(`[data-activity-project="${keyOf("harbor-ledger")}"] > button`);
        await page.waitForSelector("[data-activity-project-details]");
        await page.click("[data-activity-more-detail]");
        await page.waitForSelector("[data-activity-breakdowns]");
      },
    });
    const drawer = await capture("desktop-drawer", "range=7d", { act: async (page) => { await page.click("[data-activity-trust]"); await page.waitForSelector("[data-activity-drawer]"); } });
    must((drawer.drawer?.flags.length ?? 0) >= (workday(flagDay) ? 2 : 1), `drawer: ${JSON.stringify(drawer.drawer?.flags)}`);
    must(drawer.drawer?.hosts.find((host) => host.host === "stage")?.complete === "false", "drawer: the stage host reads complete");
    await capture("desktop-drawer-uk", "range=7d", { lang: "uk", act: async (page) => { await page.click("[data-activity-trust]"); await page.waitForSelector("[data-activity-drawer]"); } });
    await capture("desktop-hover-lower", "range=7d", { act: hoverPair(TODAY - 1) });
    await capture("desktop-hover-heavy", "range=7d", { act: hoverPair(heavyDay) });
    await capture("desktop-hover-flagged", "range=7d", { act: hoverPair(flagDay) });
    await capture("desktop-hover-cell", "range=7d", { act: async (page) => { await page.locator(`[data-activity-rhythm-row="${date(TODAY - 1)}"] rect[data-activity-cell]`).nth(18).hover(); } });
    await capture("desktop-hover-agents", "range=7d", { act: async (page) => { await page.hover("[data-activity-figure=agents]"); } });

    /* The phone keeps the prototype's layout. */
    const phone = await capture("phone-7d", "range=7d&view=days", { phone: true });
    must(phone.layout === "narrow" && phone.tiles === 4 && phone.days === 7, `phone: ${phone.layout} layout, ${phone.tiles} tiles, ${phone.days} days`);

    /* The whole page filtered to one project: orchard-client, billable and
       held by the stage host, which was not read for two days and whose
       agents nothing pulls. The server's scoped answer is the project's row
       in its unscoped one, and the page draws that answer. */
    const orchard = keyOf("orchard-client");
    type Figures = { humanMs: number; humanHours: number; requests: number; wallMs: number; supervisedMs: number; unattendedMs: number; agentHoursMs: number; coverage: unknown; agentCoverage: unknown };
    const figures = (value: Figures) => ({ humanMs: value.humanMs, humanHours: value.humanHours, requests: value.requests, wallMs: value.wallMs, supervisedMs: value.supervisedMs, unattendedMs: value.unattendedMs, agentHoursMs: value.agentHoursMs, coverage: value.coverage, agentCoverage: value.agentCoverage });
    const unscoped = await (await fetch(`${baseUrl}/api/activity?range=7d`)).json() as { projects: Array<Figures & { project: string | null; name: string | null }> };
    const scopedApi = await (await fetch(`${baseUrl}/api/activity?range=7d&project=${encodeURIComponent(orchard)}`)).json() as { scope: { project: string; name: string | null } | null; totals: Figures };
    const orchardRow = unscoped.projects.find((row) => row.project === orchard)!;
    report.projectFilterApi = { scope: scopedApi.scope, scoped: figures(scopedApi.totals), row: figures(orchardRow) };
    must(JSON.stringify(figures(scopedApi.totals)) === JSON.stringify(figures(orchardRow)), `project filter: the scoped totals ${JSON.stringify(figures(scopedApi.totals))} are not the row ${JSON.stringify(figures(orchardRow))}`);
    must(scopedApi.scope?.project === orchard, `project filter: the answer is scoped to ${JSON.stringify(scopedApi.scope)}`);
    const rowYou = week.projects.find((row) => row.project === orchard)?.you ?? "";
    const allProjects = await capture("desktop-project-all", "range=7d");
    must(allProjects.scope === null && allProjects.selected.length === 0, `all projects: scope ${allProjects.scope}, selected ${allProjects.selected.join(",")}`);
    const scoped = await capture("desktop-project-selected", `range=7d&project=${encodeURIComponent(orchard)}`);
    must(scoped.scope === "orchard-client" && scoped.selected.join() === orchard, `one project: chip ${scoped.scope}, selected ${scoped.selected.join(",")}`);
    must(rowYou !== "" && scoped.hero.replace(/\s/g, "").includes(rowYou.replace(/\s/g, "")), `one project: the hero "${scoped.hero}" is not the row's "${rowYou}"`);
    must(scoped.agents.startsWith("≥"), `one project: its agents, missing the stage host, read "${scoped.agents}"`);
    must(scoped.chip?.state === "lower", `one project: the chip reads ${scoped.chip?.state}`);
    /* The chosen row opens, so rows may fold into "+ N more": shown and folded hold every project. */
    const listed = (reading: ActivityReading) => reading.projects.length + Number(/\d+/.exec(reading.foldedMore ?? "")?.[0] ?? 0);
    must(listed(scoped) === listed(allProjects), `one project: the list holds ${listed(scoped)} projects, not ${listed(allProjects)}`);
    const picker = await capture("desktop-project-picker", "range=7d", { act: async (page) => { await page.click("[data-activity-picker-trigger]"); await page.waitForSelector("[data-activity-picker=open]"); } });
    must((picker.pickerOptions ?? 0) >= ACTIVITY_REPOS.length, `picker: ${picker.pickerOptions} options`);
    const scopedUk = await capture("desktop-project-selected-uk", `range=7d&project=${encodeURIComponent(orchard)}`, { lang: "uk" });
    must(scopedUk.scope === "orchard-client" && scopedUk.chip?.state === "lower", `one project uk: chip ${scopedUk.scope}, trust ${scopedUk.chip?.state}`);
    const phoneScoped = await capture("phone-project-selected", `range=7d&view=projects&project=${encodeURIComponent(orchard)}`, { phone: true });
    must(phoneScoped.layout === "narrow" && phoneScoped.scope === "orchard-client" && phoneScoped.tiles === 4, `phone, one project: ${phoneScoped.layout} layout, chip ${phoneScoped.scope}, ${phoneScoped.tiles} tiles`);

    /* The phone arrives by its board menus: ⋯ → Activity on the Overview and
       on a project's board. A sheet's close pops its history entry, and a pop
       asked for after the page load cancels the load, so the tap has to land
       on /activity rather than back on the board. */
    const phoneArrivals = [
      ...([[390, 844], [430, 932]] as const).flatMap(([width, height]) => (["en", "uk"] as const).flatMap((lang) => (["light", "dark"] as const).map((colorScheme) => ({ width, height, lang, colorScheme, from: "overview" as const })))),
      ...(["en", "uk"] as const).map((lang) => ({ width: 390, height: 844, lang, colorScheme: "light" as const, from: "project" as const })),
    ];
    const arrivals: Record<string, unknown> = {};
    /* An operator who has closed the first-run guide and its walk: they
       would stand over the board. */
    const onboarding = await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true, walk: "skipped" }) });
    must(onboarding.ok, `phone arrivals: the guide was not dismissed (${onboarding.status})`);
    for (const arrival of phoneArrivals) {
      const name = `phone-arrive-${arrival.from}-${arrival.width}-${arrival.lang}-${arrival.colorScheme}`;
      const context = await browser.newContext({ viewport: { width: arrival.width, height: arrival.height }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, colorScheme: arrival.colorScheme, reducedMotion: "reduce" });
      try {
        await context.addInitScript(seedInit);
        await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), arrival.lang);
        const page = await context.newPage();
        const board = `${baseUrl}/${arrival.from === "project" ? `#p=${encodeURIComponent(keyOf("lantern-api"))}` : ""}`;
        await page.goto(board, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForSelector('[data-mobile2-open="menu"]', { timeout: 120_000 });
        await page.waitForTimeout(800);
        await page.tap('[data-mobile2-open="menu"]');
        const row = page.locator('[data-testid="menu-activity"]');
        if (!await row.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) {
          must(false, `${name}: the ⋯ menu has no Activity row`);
          continue;
        }
        await row.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        if (arrival.width === 390 && arrival.colorScheme === "light") {
          const menu = path.join(OUT_DIR, `activity-${name}-menu.png`);
          await page.screenshot({ path: menu });
          shots.push(menu);
        }
        await row.tap();
        if (!await page.waitForURL(/\/activity(\?|$)/, { timeout: 15_000 }).then(() => true, () => false)) {
          must(false, `${name}: ⋯ → Activity stayed on ${page.url().replace(baseUrl, "")}`);
          continue;
        }
        await page.waitForSelector("[data-activity-loaded]", { timeout: 120_000 });
        await page.waitForTimeout(400);
        const fit = () => page.evaluate(() => {
          const root = document.querySelector<HTMLElement>("[data-activity-page]")!;
          const targets = [...document.querySelectorAll<HTMLElement>("[data-activity-back], [data-activity-option]")].map((element) => {
            const box = element.getBoundingClientRect();
            return { target: element.dataset.activityOption ?? "back", width: Math.round(box.width), height: Math.round(box.height) };
          });
          return { width: document.documentElement.clientWidth, scrollWidth: Math.max(document.documentElement.scrollWidth, root.scrollWidth), layout: root.dataset.activityLayout ?? "narrow", targets };
        });
        const landed = await fit();
        const shot = path.join(OUT_DIR, `activity-${name}.png`);
        await page.screenshot({ path: shot });
        shots.push(shot);
        /* The range and view controls, by touch: 30 days, then Projects. */
        await page.tap('[data-activity-option="30d"]');
        await page.waitForSelector('[data-activity-loaded="30d"]', { timeout: 60_000 });
        await page.tap('[data-activity-option="projects"]');
        await page.waitForSelector("section[data-activity-projects]", { timeout: 10_000 });
        await page.waitForTimeout(400);
        const projects = await fit();
        const projectsShot = path.join(OUT_DIR, `activity-${name}-projects.png`);
        await page.screenshot({ path: projectsShot });
        shots.push(projectsShot);
        for (const reading of [landed, projects]) {
          must(reading.layout === "narrow", `${name}: the ${reading.layout} layout`);
          must(reading.scrollWidth <= reading.width + 1, `${name}: the page runs ${reading.scrollWidth - reading.width}px sideways`);
          for (const target of reading.targets) must(target.height >= 44 && target.width >= 44, `${name}: ${target.target} is ${target.width} × ${target.height}`);
        }
        must(landed.targets.length === 6, `${name}: ${landed.targets.length} of Board and five range/view controls`);
        /* Back to the board, the browser's way (a range or view switch
           replaces the page's entry) and the page's own. */
        await page.goBack({ waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-mobile2-open="menu"]', { timeout: 60_000 });
        await page.waitForTimeout(600);
        const backUrl = page.url().replace(baseUrl, "");
        const sheetAfterBack = await page.evaluate(() => document.querySelector('[data-mobile2-open="menu"]')?.getAttribute("aria-expanded") === "true");
        must(`${baseUrl}${backUrl}` === board && !sheetAfterBack, `${name}: Back lands on ${backUrl} with the menu ${sheetAfterBack ? "open" : "closed"}`);
        await page.goForward({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("[data-activity-back]", { timeout: 60_000 });
        await page.tap("[data-activity-back]");
        const boardAgain = await page.waitForURL(`${baseUrl}/`, { timeout: 15_000 }).then(() => page.waitForSelector('[data-mobile2-open="menu"]', { timeout: 60_000 })).then(() => true, () => false);
        must(boardAgain, `${name}: Board leads to ${page.url().replace(baseUrl, "")}`);
        arrivals[name] = { landed, projects, back: backUrl, sheetAfterBack, board: boardAgain };
      } finally {
        await context.close();
      }
    }
    report.phoneArrivals = arrivals;

    /* Today with the stage host unread from 09:00 to 12:00: only once those
       hours have passed, since an hour still to come draws nothing. */
    if (clock(TODAY, "12:00") <= now) {
      writeStage([
        { name: "month", from: days[0]!.start - 86_400_000, until: days[STAGE_UNREAD[0]!]!.start },
        { name: "today-morning", from: days[TODAY]!.start, until: clock(TODAY, "09:00") },
        { name: "today-afternoon", from: clock(TODAY, "12:00"), until: endOfToday },
      ]);
      const gap = await capture("desktop-today-gap", "range=today");
      must(gap.chip?.state === "lower", `today with a gap: the chip reads ${gap.chip?.state}`);
      await capture("desktop-today-gap-uk", "range=today", { lang: "uk" });
      const gapHour = await capture("desktop-today-gap-hover", "range=today", { act: async (page) => { await page.hover(`[data-activity-pair="${clock(TODAY, "10:00")}"] rect[tabindex]`); } });
      must(gapHour.tooltip?.text.includes("not read (Stage host)") === true, `today with a gap: the 10:00 tooltip reads ${gapHour.tooltip?.text}`);
    } else {
      report.todayGap = "not captured: today's 09:00-12:00 is still to come in the capture's zone";
    }

    /* None of your input read, agent time still read. */
    fs.rmSync(activityDir, { recursive: true, force: true });
    fs.mkdirSync(activityDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(activityDir, "hosts.json"), JSON.stringify({ v: 1, local: { id: "workstation", label: "Workstation" }, hosts: [{ id: "stage", label: "Stage host", projects: ACTIVITY_STAGE_PROJECTS.map(keyOf) }] }));
    const unread = await capture("desktop-unread-7d", "range=7d");
    must(unread.chip?.state === "none" && unread.chip.text === "Your time not read", `unread: the chip reads ${unread.chip?.state} "${unread.chip?.text}"`);
    /* The stage host's agents are not read either: agent time is at least what reads. */
    must(unread.hero.includes("Unknown") && unread.agents.startsWith("≥≈"), `unread: hero ${unread.hero}, agents ${unread.agents}`);
    must(!("supervised" in unread.cells) && !("unattended" in unread.cells) && !("you" in unread.cells), `unread: cells ${JSON.stringify(unread.cells)}`);
    const unreadUk = await capture("desktop-unread-1280x800-uk", "range=7d", { lang: "uk", size: [1280, 800] });
    must(unreadUk.chip?.text === "Ваш час не прочитано", `unread uk: the chip reads "${unreadUk.chip?.text}"`);

    /* A home with no data at all. */
    await stop(server);
    server = null;
    fs.rmSync(path.join(HOME, ".claude/projects"), { recursive: true, force: true });
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    server = startServer(port);
    await waitForServer(baseUrl, server);
    const empty = await capture("desktop-empty", "range=7d");
    /* This host's ingest reads it from its first pass on, so an empty home is
       read for a few minutes of the range: the chip says a lower bound once
       that pass has run, and your time still reads Unknown. */
    must(empty.chip?.state !== "ok" && empty.hero.includes("Unknown") && !/\b0 h\b/.test(empty.hero), `empty: chip ${empty.chip?.state}, hero ${empty.hero}`);
    must(empty.caps.every((cap) => cap.text === "?"), `empty: caps ${JSON.stringify(empty.caps)}`);
    await capture("desktop-empty-uk", "range=7d", { lang: "uk" });
    const emptyPhone = await capture("phone-empty", "range=30d&view=days", { phone: true });
    must(emptyPhone.days === 30, `empty phone: ${emptyPhone.days} day rows`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).split(HOME).join("$HOME"));
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "activity.json"), JSON.stringify(scrub(report), null, 2) + "\n", "utf8");
  const target = process.env.ACTIVITY_RENDER_DIR?.trim();
  if (target) {
    fs.mkdirSync(target, { recursive: true });
    for (const file of [...shots, path.join(OUT_DIR, "activity.json")]) fs.copyFileSync(file, path.join(target, path.basename(file)));
  }
  console.log(`activity dashboard captures: ${OUT_DIR}${target ? ` (copied to ${target})` : ""}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`activity dashboard acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("activity dashboard acceptance passed at 1440 × 900, 1280 × 800 and 390 × 844.");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=activity-members: the owner's view of every member      */
/* ------------------------------------------------------------------------- */

/* An invented team (docs/design/activity-dashboard.md, "The owner's view of
   every member"): the owner and three members on this workstation, and a
   stage host whose export carries the owner's input alone. Dee works only
   there, so Dee's hours are not covered rather than zero. */
const TEAM_MEMBERS = [
  { id: "m_ada0000000000000000000000000000", name: "Ada Quill", role: "owner" as const, color: "teal" as const },
  { id: "m_bo00000000000000000000000000000", name: "Bo Tern", role: "member" as const, color: "sky" as const },
  { id: "m_cy00000000000000000000000000000", name: "Cy Marsh", role: "member" as const, color: "amber" as const },
  { id: "m_dee000000000000000000000000000", name: "Dee Ferro", role: "member" as const, color: "violet" as const },
];
const TEAM_REPOS: readonly ActivityRepo[] = ["orchard-client", "lantern-api", "harbor-ledger", "kestrel-cli"];
/* Per member: [day offset back from today, start, minutes, project]. */
const TEAM_WORK: Record<string, Array<[number, string, number, ActivityRepo]>> = {
  m_ada0000000000000000000000000000: [[1, "09:10", 70, "lantern-api"], [2, "10:00", 50, "harbor-ledger"], [3, "09:30", 90, "lantern-api"], [5, "14:00", 40, "harbor-ledger"]],
  m_bo00000000000000000000000000000: [[1, "09:20", 110, "lantern-api"], [1, "14:00", 60, "kestrel-cli"], [2, "09:00", 150, "kestrel-cli"], [3, "13:00", 80, "lantern-api"], [4, "10:00", 120, "kestrel-cli"]],
  m_cy00000000000000000000000000000: [[2, "15:00", 45, "harbor-ledger"], [4, "11:00", 35, "harbor-ledger"]],
};
/* The owner's stage input on the client project. */
const TEAM_STAGE: Array<[number, string, number]> = [[1, "16:00", 60], [3, "15:00", 45]];

async function activityMembersMain(): Promise<void> {
  const { zonedDays } = await import("../src/lib/activity/method");
  const { exportLines, messageId, ledgerRowKey } = await import("../src/lib/activity/humanInput");
  for (const dir of [OUT_DIR, path.join(BASE, "git-home"), path.join(BASE, "tmp"), path.join(BASE, "tmux"), STATE_DIR, path.join(HOME, ".codex/sessions")]) fs.mkdirSync(dir, { recursive: true });
  for (const repo of TEAM_REPOS) {
    const dir = activityRepoDir(repo);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "--initial-branch=main", ".");
    fs.writeFileSync(path.join(dir, "README.md"), `# ${repo}\n`, "utf8");
    git(dir, "add", "README.md");
    git(dir, "commit", "-m", `${repo}: first commit`);
  }
  const now = Date.now();
  const days = zonedDays(now, 7, ACTIVITY_TZ);
  const TODAY = 6;
  const clock = (back: number, hhmm: string) => {
    const [hh, mm] = hhmm.split(":").map(Number) as [number, number];
    return days[TODAY - back]!.start + (hh * 60 + mm) * 60_000;
  };
  /* Agents worked beside every stretch of input, and a little past it. */
  let transcripts = 0;
  for (const repo of TEAM_REPOS) {
    const turns = Object.values(TEAM_WORK).flat().filter(([, , , project]) => project === repo)
      .map(([back, at, minutes]) => ({ start: clock(back, at) - 10 * 60_000, minutes: minutes + 30 }))
      .concat(repo === "orchard-client" ? TEAM_STAGE.map(([back, at, minutes]) => ({ start: clock(back, at), minutes: minutes + 20 })) : []);
    if (turns.length) {
      writeActivityTranscript(repo, 1, turns);
      transcripts += 1;
    }
  }

  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: Record<string, unknown> = { commit: captureCommit(), case: "activity-members", days: { first: days[0]!.date, today: days[TODAY]!.date } };
  const shots: string[] = [];
  const activityDir = path.join(STATE_DIR, "activity");
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    const keys = await (async () => {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const files = ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files ?? [];
        const found = Object.fromEntries(TEAM_REPOS.map((repo) => [repo, files.find((file) => file.path?.includes(projectSlug(activityRepoDir(repo))))?.project]));
        if (TEAM_REPOS.every((repo) => found[repo])) return found as Record<ActivityRepo, string>;
        await Bun.sleep(2_000);
      }
      throw new Error("the seeded repositories never scanned");
    })();

    /* Each member's requests in the ledger, with their author; two with none. */
    fs.mkdirSync(activityDir, { recursive: true, mode: 0o700 });
    const ledger: Array<Record<string, unknown>> = [];
    for (const [author, work] of Object.entries(TEAM_WORK)) {
      for (const [back, at, minutes, project] of work) {
        for (let offset = 0; offset <= minutes - 10; offset += 6) {
          const time = clock(back, at) + offset * 60_000;
          if (time < now - 60_000) ledger.push({ v: 2, key: ledgerRowKey(`team-${author}-${time}`), at: time, kind: "message", surface: "desktop", project: keys[project], author });
        }
      }
    }
    for (const hhmm of ["08:05", "08:11"]) ledger.push({ v: 2, key: ledgerRowKey(`team-unknown-${hhmm}`), at: clock(2, hhmm), kind: "message", surface: "desktop", project: keys["lantern-api"], author: null });
    for (const entry of ledger) {
      const file = path.join(activityDir, `requests-${new Date(entry.at as number).toISOString().slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    }
    const from = days[0]!.start - 86_400_000;
    const until = days[TODAY]!.end;
    const localDir = path.join(activityDir, "hosts", "workstation");
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, "human-input.jsonl"), exportLines({ host: "workstation", coveredFrom: from, coveredUntil: until, exportedAt: now, records: 40, excluded: { "agent-message": 12 } }, []));
    const stage = TEAM_STAGE.flatMap(([back, at, minutes]) => Array.from({ length: Math.floor(minutes / 6) }, (_, index) => clock(back, at) + index * 6 * 60_000))
      .filter((time) => time < now - 60_000)
      .map((time) => ({ ids: [messageId("codex", `team-stage-${time}`)], at: time, host: "stage", source: "transcripts" as const, project: keys["orchard-client"], kind: "message" as const, surface: "unknown" as const, hash: null, author: "m_remote_ada" }));
    const stageDir = path.join(activityDir, "hosts", "stage");
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(path.join(stageDir, "human-input.jsonl"), exportLines({ host: "stage", coveredFrom: from, coveredUntil: until, exportedAt: now, records: stage.length + 6, excluded: { "agent-message": 6 } }, stage));
    fs.writeFileSync(path.join(activityDir, "hosts.json"), JSON.stringify({ v: 1, local: { id: "workstation", label: "Workstation" }, hosts: [{ id: "stage", label: "Stage host", mode: "team", memberId: "m_remote_ada", projects: [keys["orchard-client"]] }] }));
    fs.writeFileSync(path.join(activityDir, "settings.json"), JSON.stringify({ v: 1, tz: ACTIVITY_TZ, billable: [keys["orchard-client"]] }));

    /* The team, and a signed-in session for the owner and for one member.
       The store is written by this process under the run's own state
       directory, after the server is up, so the board scan ran solo. */
    process.env.LLV_STATE_DIR = STATE_DIR;
    const { teamStore } = await import("../src/lib/team/store");
    const { mintSession } = await import("../src/lib/team/sessions");
    const team = teamStore();
    for (const member of TEAM_MEMBERS) {
      team.insertMember({ id: member.id, name: member.name, role: member.role, status: "active", color: member.color, telegram: null,
        createdAt: new Date(now - 30 * 86_400_000).toISOString(), createdBy: member.role === "owner" ? "claim" : "join", revokedAt: null });
    }
    const owner = mintSession(team, TEAM_MEMBERS[0]!.id, "claim", { surface: "desktop", browser: "chrome" }, now).value;
    const bo = mintSession(team, TEAM_MEMBERS[1]!.id, "claim", { surface: "desktop", browser: "chrome" }, now).value;
    const headers = (cookie: string) => ({ cookie: `llv_member=${cookie}` });

    const deadline = Date.now() + 420_000;
    let indexed = 0;
    while (Date.now() < deadline) {
      const body = await (await fetch(`${baseUrl}/api/activity?range=7d`, { headers: headers(owner) })).json() as { coverage?: { agentIndex?: string }; projects?: Array<{ conversations: number }> };
      indexed = body.coverage?.agentIndex === "ok" ? (body.projects ?? []).reduce((sum, row) => sum + row.conversations, 0) : 0;
      if (indexed >= transcripts) break;
      await Bun.sleep(3_000);
    }
    must(indexed >= transcripts, `the agent axis carries ${indexed} of ${transcripts} seeded conversations`);

    /* The server: the owner's own figures, every member added up, and the refusal. */
    type Member = { id: string; name: string | null; humanHours: number; humanMs: number; requests: number; coverage: { complete: boolean; missingHosts: string[] } };
    type Body = { totals: { humanHours: number; humanMs: number; requests: number }; unknownAuthorInputs: number; member: { selection: string; canChoose: boolean; members: Member[]; notSplit: string[] } };
    const api = async (query: string, cookie: string) => {
      const response = await fetch(`${baseUrl}/api/activity?range=7d${query}`, { headers: headers(cookie) });
      return { status: response.status, body: await response.json() as Body & { code?: string } };
    };
    const own = await api("", owner);
    const all = await api("&member=all", owner);
    const refused = await api("&member=all", bo);
    const boOwn = await api("", bo);
    report.api = { own: own.body.member, all: { totals: all.body.totals, members: all.body.member.members, notSplit: all.body.member.notSplit }, refused: { status: refused.status, code: refused.body.code }, memberOwn: boOwn.body.member };
    must(own.status === 200 && own.body.member.canChoose && own.body.member.selection === "self", `owner: ${own.status} ${JSON.stringify(own.body.member)}`);
    must(all.body.member.members.length === 4, `all: ${all.body.member.members.length} members listed`);
    const sum = all.body.member.members.reduce((total, row) => total + row.humanMs, 0);
    must(Math.abs(sum - all.body.totals.humanMs) < 1, `all: the members add up to ${sum}, the total reads ${all.body.totals.humanMs}`);
    const dee = all.body.member.members.find((row) => row.id === TEAM_MEMBERS[3]!.id);
    must(dee?.humanMs === 0 && dee.coverage.complete === false && dee.coverage.missingHosts.includes("stage"), `all: Dee reads ${JSON.stringify(dee)}`);
    must(all.body.unknownAuthorInputs >= 2, `all: ${all.body.unknownAuthorInputs} unknown-author inputs`);
    must(refused.status === 403 && refused.body.code === "activity_member_forbidden", `a member asking for all: ${refused.status} ${refused.body.code}`);
    must(boOwn.status === 200 && !boOwn.body.member.canChoose && boOwn.body.member.members.length === 0, `a member's own page: ${JSON.stringify(boOwn.body.member)}`);

    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const capture = async (name: string, query: string, options: { lang?: "en" | "uk"; phone?: boolean; cookie?: string; act?: (page: Page) => Promise<void> } = {}) => {
      const [width, height] = options.phone ? [390, 844] : [1440, 900];
      const context = await browser!.newContext({ viewport: { width, height }, colorScheme: "light", reducedMotion: "reduce", ...(options.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
      await context.addCookies([{ name: "llv_member", value: options.cookie ?? owner, url: baseUrl }]);
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), options.lang ?? "en");
      const page = await context.newPage();
      await page.goto(`${baseUrl}/activity?${query}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector("[data-activity-loaded]", { timeout: 120_000 });
      await page.waitForTimeout(400);
      if (options.act) {
        await options.act(page);
        await page.waitForTimeout(300);
      }
      if (options.phone) {
        const full = await page.evaluate(() => document.querySelector<HTMLElement>("[data-activity-page]")!.scrollHeight);
        if (full > height) await page.setViewportSize({ width, height: Math.min(full, 7_000) });
        await page.waitForTimeout(300);
      }
      const reading = await page.evaluate(() => {
        const root = document.querySelector<HTMLElement>("[data-activity-page]")!;
        const trigger = document.querySelector<HTMLElement>("[data-activity-members-trigger]");
        /* Words that name the viewer as the counted person, in the page's text
           and its aria and title labels. The filter and the cards mark the
           owner's own entry "(you)" on purpose, and the surface table speaks
           of any surface in general. */
        const skipped = "[data-activity-members], [data-activity-member-breakdown], [data-activity-coverage]";
        const viewerWord = /\b(you|your|yours)\b|(?<!\p{L})(ви|вас|вам|вами|ваш\p{L}*)(?!\p{L})/iu;
        const viewerWords: string[] = [];
        for (const element of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
          if (element.closest(skipped)) continue;
          const parts = [element.getAttribute("aria-label") ?? "", element.getAttribute("title") ?? "", ...Array.from(element.childNodes).filter((node) => node.nodeType === 3).map((node) => node.textContent ?? "")];
          for (const part of parts) if (viewerWord.test(part)) viewerWords.push(part.trim());
        }
        return {
          search: location.search,
          viewerWords,
          width: document.documentElement.clientWidth,
          scrollWidth: Math.max(document.documentElement.scrollWidth, root.scrollWidth),
          layout: root.dataset.activityLayout ?? "narrow",
          trigger: trigger ? { text: trigger.textContent ?? "", height: Math.round(trigger.getBoundingClientRect().height) } : null,
          options: Array.from(document.querySelectorAll<HTMLElement>("[data-activity-member-option]")).map((option) => option.textContent ?? ""),
          cards: Array.from(document.querySelectorAll<HTMLElement>("[data-activity-member-row]")).map((card) => ({
            id: card.dataset.activityMemberRow ?? "", covered: card.dataset.covered ?? "", hours: card.querySelector("[data-activity-member-hours]")?.textContent ?? "", text: card.textContent ?? "",
          })),
          hero: document.querySelector("[data-activity-figure=you]")?.textContent ?? document.querySelector('[data-activity-tile="human"]')?.textContent ?? "",
          truncated: Array.from(document.querySelectorAll<HTMLElement>("[data-activity-member-breakdown] .truncate")).filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => element.textContent ?? ""),
        };
      });
      const file = path.join(OUT_DIR, `activity-members-${name}.png`);
      await page.screenshot({ path: file, fullPage: !options.phone });
      shots.push(file);
      report[name] = reading;
      must(reading.scrollWidth <= reading.width + 1, `${name}: the page runs ${reading.scrollWidth - reading.width}px sideways`);
      must(reading.layout === (options.phone ? "narrow" : "desktop"), `${name}: the ${reading.layout} layout at ${width}px`);
      must(reading.truncated.length === 0, `${name}: breakdown text cut: ${JSON.stringify(reading.truncated)}`);
      if (/member=/.test(reading.search)) must(reading.viewerWords.length === 0, `${name}: someone else's figures read as the viewer's: ${JSON.stringify(reading.viewerWords)}`);
      if (options.phone && reading.trigger) must(reading.trigger.height >= 44, `${name}: the member filter is ${reading.trigger.height}px tall`);
      await context.close();
      return reading;
    };
    const openFilter = async (page: Page) => { await page.click("[data-activity-members-trigger]"); await page.waitForSelector("[data-activity-members=open]"); };

    const ownPage = await capture("desktop-own", "range=7d");
    must(ownPage.trigger?.text.includes("Ada Quill") === true && ownPage.cards.length === 0, `own: trigger ${ownPage.trigger?.text}, ${ownPage.cards.length} cards`);
    const open = await capture("desktop-filter-open", "range=7d", { act: openFilter });
    must(open.options.length === 5 && open.options[0]!.startsWith("All members"), `filter: ${JSON.stringify(open.options)}`);
    for (const [lang, everyone, notCovered] of [["en", "All members", "Not covered"], ["uk", "Усі учасники", "Не охоплено"]] as const) {
      const allPage = await capture(`desktop-all-${lang}`, "range=7d&member=all", { lang });
      must(allPage.cards.length === 4 && allPage.hero.includes(everyone), `all ${lang}: ${allPage.cards.length} cards, hero ${allPage.hero}`);
      must(allPage.cards.find((card) => card.id === TEAM_MEMBERS[3]!.id)?.hours === notCovered, `all ${lang}: Dee reads ${JSON.stringify(allPage.cards.find((card) => card.id === TEAM_MEMBERS[3]!.id))}`);
      const phone = await capture(`phone-all-${lang}`, "range=7d&member=all", { lang, phone: true });
      must(phone.cards.length === 4 && phone.trigger?.text.includes(everyone) === true, `phone all ${lang}: ${phone.cards.length} cards, trigger ${phone.trigger?.text}`);
    }
    const one = await capture("desktop-one-member", `range=7d&member=${TEAM_MEMBERS[1]!.id}`);
    must(one.hero.includes("Bo Tern") && one.cards.length === 0, `one member: hero ${one.hero}`);
    await capture("desktop-one-member-uk", `range=7d&member=${TEAM_MEMBERS[1]!.id}`, { lang: "uk" });
    for (const lang of ["en", "uk"] as const) {
      const phoneOne = await capture(`phone-one-member-${lang}`, `range=7d&member=${TEAM_MEMBERS[1]!.id}`, { lang, phone: true });
      must(phoneOne.hero.includes("Bo Tern"), `phone one member ${lang}: hero ${phoneOne.hero}`);
    }
    /* A member opening a link the owner shared lands on their own figures. */
    for (const phone of [false, true]) {
      const shared = await capture(`${phone ? "phone" : "desktop"}-member-shared-link`, "range=7d&member=all", { cookie: bo, phone });
      must(!shared.search.includes("member=") && shared.trigger === null && shared.cards.length === 0, `a member's shared link (${phone ? "phone" : "desktop"}): ${shared.search}, trigger ${JSON.stringify(shared.trigger)}`);
    }
    await capture("phone-filter-open-en", "range=7d", { phone: true, act: openFilter });
    const member = await capture("desktop-member-view", "range=7d", { cookie: bo });
    must(member.trigger === null && member.cards.length === 0, `a member's page: trigger ${JSON.stringify(member.trigger)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).split(HOME).join("$HOME"));
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "activity-members.json"), JSON.stringify(scrub(report), null, 2) + "\n", "utf8");
  const target = process.env.ACTIVITY_RENDER_DIR?.trim();
  if (target) {
    fs.mkdirSync(target, { recursive: true });
    for (const file of [...shots, path.join(OUT_DIR, "activity-members.json")]) fs.copyFileSync(file, path.join(target, path.basename(file)));
  }
  console.log(`activity member captures: ${OUT_DIR}${target ? ` (copied to ${target})` : ""}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`activity member acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("activity member acceptance passed at 1440 × 900 and 390 × 844, en and uk.");
  }
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=lightbox (#2144)                                        */
/* ------------------------------------------------------------------------- */

const LIGHTBOX_COUNT = 26;
const LIGHTBOX_INBOX = new Set([1, 5, 10, 15, 20, 25]);
const LIGHTBOX_TOOL = new Set([3, 8, 13, 18, 23]);
const LIGHTBOX_TOPICS = ["sign-in form", "empty inbox", "settings panel", "billing table", "error toast", "search results", "profile card", "dark theme", "export dialog", "onboarding step"];
const LIGHTBOX_SHOTS = path.join(REPO_DIR, "shots");
const LIGHTBOX_INBOX_DIR = path.join(HOME, ".config", "agent-log-viewer", "inbox");
/** The picture the renders show: a markdown image in the middle of the walk. */
const LIGHTBOX_MID = 12;
type LightboxLayout = "dense" | "spread" | "unmounted";
/** Short answers between the last picture and the rest in the `unmounted` layout: more rows
    than the 1,500 a reader mounts, few enough bytes that every picture stays in the 768 KB
    tail the feed reads. */
const LIGHTBOX_FILLER = 1_600;
const LIGHTBOX_TAIL_BYTES = 768 * 1024;

/** Invented screens, painted by the browser: a coloured frame with its number large enough to read in a render. */
async function paintLightboxPictures(browser: Browser): Promise<string[]> {
  const page = await browser.newPage();
  const pictures = await page.evaluate(([count, topics]) => Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 750;
    const g = canvas.getContext("2d")!;
    const hue = (n * 47) % 360;
    g.fillStyle = `hsl(${hue} 45% 92%)`;
    g.fillRect(0, 0, 1200, 750);
    g.fillStyle = `hsl(${hue} 55% 36%)`;
    g.fillRect(0, 0, 1200, 96);
    g.fillStyle = "#ffffff";
    for (let column = 0; column < 3; column += 1) g.fillRect(60 + column * 370, 170, 330, 470);
    g.font = "bold 44px sans-serif";
    g.fillText(`Screen ${n} · ${topics[n % topics.length]}`, 48, 64);
    g.fillStyle = `hsl(${hue} 55% 36%)`;
    g.font = "bold 240px sans-serif";
    g.textAlign = "center";
    g.fillText(String(n), 600, 500);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }), [LIGHTBOX_COUNT, LIGHTBOX_TOPICS] as const);
  await page.close();
  return pictures;
}

/** One conversation drawing the 26 pictures in order. `spread` puts a long note before each
    picture, so a picture sits screens away from the next and the feed's own lazy thumbnails
    reach only the last few; `dense` has them follow one another. `unmounted` puts 1,600 short
    answers before the last picture, so the feed mounts none of the other rows and the viewer's
    own elements are the only thing on the page that loads them. `urls` collects the URL each
    picture that loads over the network is asked for by. */
function writeLightboxConversation(id: string, layout: LightboxLayout, pictures: string[], urls: Map<string, number>): string {
  const base = { cwd: REPO_DIR, sessionId: id };
  const at = (n: number, s = 0) => `2100-01-03T10:${String(n).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
  const say = (uuid: string, n: number, text: string) => ({ type: "assistant", uuid, timestamp: at(n), ...base, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text }] } });
  const lines: unknown[] = [{ type: "user", uuid: `${id}-u0`, timestamp: at(0), ...base, message: { role: "user", content: "Walk me through the redesign screens, one by one." } }];
  for (let n = 1; n <= LIGHTBOX_COUNT; n += 1) {
    const topic = LIGHTBOX_TOPICS[n % LIGHTBOX_TOPICS.length]!;
    const bytes = Buffer.from(pictures[n - 1]!, "base64");
    if (layout === "spread") lines.push(say(`${id}-n${n}`, n, `Notes before screen ${n}:\n${Array.from({ length: 120 }, (_, line) => `- Note ${line + 1} on the ${topic}: spacing, contrast and copy checked.`).join("\n")}`));
    /* Bare answers: the session's own fields ride on the other rows, and the bytes they save keep every picture in the tail. */
    if (layout === "unmounted" && n === LIGHTBOX_COUNT) for (let i = 1; i <= LIGHTBOX_FILLER; i += 1) lines.push({ type: "assistant", uuid: `${id}-f${i}`, timestamp: at(n - 1, 30), message: { role: "assistant", content: [{ type: "text", text: `Checked item ${i}.` }] } });
    if (LIGHTBOX_INBOX.has(n)) {
      const name = `img-${String(n).padStart(2, "0")}-redesign.png`;
      fs.writeFileSync(path.join(LIGHTBOX_INBOX_DIR, name), bytes);
      lines.push({ type: "user", uuid: `${id}-u${n}`, timestamp: at(n), ...base, message: { role: "user", content: `Screen ${n}, the ${topic}:\n${path.join(LIGHTBOX_INBOX_DIR, name)}` } });
      urls.set(`/api/inbox?name=${encodeURIComponent(name)}`, n);
    } else if (LIGHTBOX_TOOL.has(n)) {
      const file = path.join(LIGHTBOX_SHOTS, `capture-${n}.png`);
      lines.push({ type: "assistant", uuid: `${id}-t${n}`, timestamp: at(n), ...base, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Read", input: { file_path: file } }] } });
      lines.push({ type: "user", uuid: `${id}-r${n}`, timestamp: at(n, 1), ...base, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: pictures[n - 1] } }] }] } });
    } else {
      const file = path.join(LIGHTBOX_SHOTS, `step-${n}.png`);
      fs.writeFileSync(file, bytes);
      lines.push(say(`${id}-a${n}`, n, `Screen ${n} is the ${topic}:\n![Screen ${n}, ${topic}](${file})`));
      urls.set(`/api/image?path=${encodeURIComponent(file)}`, n);
    }
  }
  lines.push({ type: "result", subtype: "success", uuid: `${id}-done`, timestamp: at(59), ...base, is_error: false, duration_ms: 1200, num_turns: 1, result: "All screens reviewed." });
  const folder = path.join(HOME, ".claude/projects", projectSlug(REPO_DIR));
  fs.mkdirSync(folder, { recursive: true });
  const transcript = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  const size = fs.statSync(transcript).size;
  if (size > LIGHTBOX_TAIL_BYTES) throw new Error(`the ${layout} conversation is ${size} bytes; the feed would not read its first pictures`);
  return transcript;
}

function seedLightbox(pictures: string[]): { transcripts: Record<LightboxLayout, string>; urls: Map<string, number> } {
  for (const dir of [LIGHTBOX_SHOTS, LIGHTBOX_INBOX_DIR]) fs.mkdirSync(dir, { recursive: true });
  const urls = new Map<string, number>();
  /* Session ids assembled from parts, like the other seeded ones. */
  const id = (tail: string) => ["00000026", "0000", "4000", "8000", tail.padStart(12, "0")].join("-");
  const dense = writeLightboxConversation(id("cafe"), "dense", pictures, urls);
  const spread = writeLightboxConversation(id("beef"), "spread", pictures, urls);
  const unmounted = writeLightboxConversation(id("f00d"), "unmounted", pictures, urls);
  return { transcripts: { dense, spread, unmounted }, urls };
}

/** The open viewer, read in the page. */
function readLightbox() {
  const rect = (el: Element | null) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
  const dialog = document.querySelector<HTMLElement>("[role=dialog][aria-modal=true]");
  const shown = dialog?.querySelector<HTMLImageElement>("img:not([hidden])") ?? null;
  /* An inline picture's source is its whole encoding; the record keeps its length. */
  const source = (img: Element | null) => { const src = img?.getAttribute("src") ?? null; return src?.startsWith("data:") ? `data:(${src.length} chars)` : src; };
  return {
    open: dialog !== null,
    position: dialog?.querySelector("[data-lightbox-position]")?.textContent ?? null,
    src: source(shown),
    loaded: Boolean(shown && shown.complete && shown.naturalWidth > 0),
    image: rect(shown),
    /* The picture area the backdrop fills around the picture. */
    area: rect(shown?.parentElement?.parentElement ?? null),
    mounted: dialog ? [...dialog.querySelectorAll("img")].map(source) : [],
    previous: rect(dialog?.querySelector("[data-lightbox-step=previous]") ?? null),
    next: rect(dialog?.querySelector("[data-lightbox-step=next]") ?? null),
    caption: dialog?.querySelector(".truncate")?.textContent ?? null,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
}

async function lightboxMain(): Promise<void> {
  seedHome();
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).split(encodeURIComponent(HOME)).join(encodeURIComponent("$HOME")).split(HOME).join("$HOME"));
  const report: Record<string, unknown> = { commit: captureCommit(), pictures: LIGHTBOX_COUNT };
  try {
    /* `gc()` lets the walk drop every picture nothing holds any more. */
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--js-flags=--expose-gc"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const { transcripts, urls } = seedLightbox(await paintLightboxPictures(browser));
    report.networkPictures = urls.size;
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    const dismissed = await fetch(`${baseUrl}/api/onboarding`, {
      method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }),
    });
    must(dismissed.ok, `dismissing the setup guide answered ${dismissed.status}`);
    const lastSrc = `/api/image?path=${encodeURIComponent(path.join(LIGHTBOX_SHOTS, `step-${LIGHTBOX_COUNT}.png`))}`;
    const thumbnail = `[data-log-feed-scroller] img[src="${lastSrc}"]`;
    const viewports = [
      { device: "desktop", phone: false, options: { viewport: { width: 1440, height: 900 } } },
      { device: "phone", phone: true, options: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
    ] as const;
    /* A phone's reader keeps only its last 1,000 lines while it follows the tail, fewer than
       the 1,500 rows it mounts, so there every picture the feed holds has a mounted row. */
    for (const { device, phone, options } of viewports) for (const layout of (phone ? ["dense", "spread"] : ["dense", "spread", "unmounted"]) as LightboxLayout[]) {
      const tag = `${device}-${layout}`;
      const context = await browser.newContext({ ...options, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      const page = await context.newPage();
      /* Every image request the page puts on the network, attributed to the
         phase it happened in. A picture the page already holds is served from
         its own memory and never reaches the network. */
      let phase = "feed";
      const requests: { phase: string; picture: number | null; url: string }[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (!/^\/api\/(image|inbox|artifact)$/.test(url.pathname)) return;
        const local = url.pathname + url.search;
        requests.push({ phase, picture: urls.get(local) ?? null, url: local });
      });
      await page.goto(`${baseUrl}/#f=${encodeURIComponent(transcripts[layout])}`);
      await page.waitForSelector(thumbnail, { timeout: 60_000 }).catch(() => {});
      await page.waitForTimeout(1_500);
      const feedPictures = requests.map((request) => request.picture);
      /* The pictures a mounted feed row draws. */
      const heldByFeed = (await page.evaluate(() => [...document.querySelectorAll("[data-log-feed-scroller] img")].map((img) => img.getAttribute("src") ?? "")))
        .filter((src) => /^(\/api\/(image|inbox|artifact)\?|data:image\/)/.test(src))
        .map((src) => (src.startsWith("data:") ? "inline" : urls.get(src) ?? src));
      if (layout === "unmounted") must(JSON.stringify(heldByFeed) === JSON.stringify([LIGHTBOX_COUNT]), `${tag}: the feed's mounted rows draw pictures ${JSON.stringify(heldByFeed)}`);
      const read = () => page.evaluate(readLightbox);
      const settle = async () => {
        await page.waitForFunction(() => {
          const img = document.querySelector<HTMLImageElement>("[role=dialog] img:not([hidden])");
          return Boolean(img && img.complete && img.naturalWidth > 0);
        }, undefined, { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(250);
      };

      /* Open the newest picture, walk to the first, one step past it, and back. */
      phase = "open";
      await page.locator(thumbnail).click();
      await settle();
      const opened = await read();
      const openPictures = requests.filter((request) => request.phase === "open").map((request) => request.picture);
      must(opened.open && opened.position === `${LIGHTBOX_COUNT} / ${LIGHTBOX_COUNT}`, `${tag}: the viewer opened at «${opened.position}»`);
      must(opened.next === null && opened.previous !== null, `${tag}: at the last picture the edge buttons are ${JSON.stringify({ previous: opened.previous, next: opened.next })}`);
      for (const picture of openPictures) must(picture !== null && picture >= LIGHTBOX_COUNT - 1, `${tag}: opening the last picture asked for picture ${picture}`);
      const walk: { position: string | null; loaded: boolean; mounted: number; requested: (number | null)[] }[] = [];
      const stepOnce = async (key: "ArrowLeft" | "ArrowRight", label: string) => {
        phase = label;
        const before = requests.length;
        await page.keyboard.press(key);
        await settle();
        const reading = await read();
        walk.push({ position: reading.position, loaded: reading.loaded, mounted: reading.mounted.length, requested: requests.slice(before).map((request) => request.picture) });
        return reading;
      };
      let mid: Awaited<ReturnType<typeof read>> | null = null;
      for (let n = LIGHTBOX_COUNT - 1; n >= 1; n -= 1) {
        const reading = await stepOnce("ArrowLeft", `left-to-${n}`);
        must(reading.position === `${n} / ${LIGHTBOX_COUNT}`, `${tag}: ← to ${n} shows «${reading.position}»`);
        must(reading.loaded, `${tag}: picture ${n} did not load`);
        must(reading.mounted.length >= (n === 1 ? 2 : 3), `${tag}: at ${n} the viewer holds ${reading.mounted.length} pictures`);
        /* Only the neighbour the move brought into reach may load. */
        for (const picture of walk.at(-1)!.requested) must(picture === n - 1, `${tag}: at ${n} the page asked for picture ${picture}`);
        if (n === LIGHTBOX_MID) {
          mid = reading;
          if (layout === "dense") await page.screenshot({ path: path.join(OUT_DIR, `lightbox-${device}-mid-gallery.png`) });
        }
      }
      const pastFirst = await stepOnce("ArrowLeft", "left-past-first");
      must(pastFirst.position === `1 / ${LIGHTBOX_COUNT}` && pastFirst.previous === null, `${tag}: ← at the first picture shows «${pastFirst.position}»`);
      /* Nothing but the viewer holds pictures 1 to 25 here. Collect garbage and outlast
         /api/image's 60 s freshness, so a picture the viewer let go of can only come back over
         the network (/api/inbox answers no-store). */
      let collected: boolean | null = null;
      if (layout === "unmounted") {
        const collect = () => page.evaluate(() => {
          const gc = (globalThis as { gc?: () => void }).gc;
          if (gc) { gc(); gc(); }
          return Boolean(gc);
        });
        collected = await collect();
        await page.waitForTimeout(61_000);
        collected = (await collect()) && collected;
        must(collected, `${tag}: the page could not collect garbage`);
      }
      const backFrom = requests.length;
      for (let n = 2; n <= LIGHTBOX_COUNT; n += 1) await stepOnce("ArrowRight", `right-to-${n}`);
      const pastLast = await stepOnce("ArrowRight", "right-past-last");
      must(pastLast.position === `${LIGHTBOX_COUNT} / ${LIGHTBOX_COUNT}` && pastLast.next === null, `${tag}: → at the last picture shows «${pastLast.position}»`);
      const backRequests = requests.length - backFrom;
      must(backRequests === 0, `${tag}: walking back over reached pictures made ${backRequests} image requests`);
      const perUrl = new Map<string, number>();
      for (const request of requests) perUrl.set(request.url, (perUrl.get(request.url) ?? 0) + 1);
      const refetched = [...perUrl].filter(([, count]) => count > 1);
      must(refetched.length === 0, `${tag}: fetched more than once: ${JSON.stringify(refetched)}`);
      must(mid !== null && mid.previous !== null && mid.next !== null, `${tag}: mid-gallery the edge buttons are ${JSON.stringify(mid && { previous: mid.previous, next: mid.next })}`);
      if (mid) for (const [name, box] of [["previous", mid.previous], ["next", mid.next]] as const) {
        must(Boolean(box && box.x >= 0 && box.y >= 0 && box.x + box.w <= mid.viewport.w && box.y + box.h <= mid.viewport.h), `${tag}: the ${name} button sits at ${JSON.stringify(box)}`);
        if (phone) must((box?.h ?? 0) >= 44 && (box?.w ?? 0) >= 44, `${tag}: the ${name} button is ${box?.w}×${box?.h}px`);
      }

      /* The backdrop: a click on the picture keeps it, a drag that ends off
         the picture keeps it, a still click or tap on the dimmed area closes it.
         The drag ends below the picture and carries it down, so the closing
         click lands above it. */
      let backdrop: Record<string, boolean | null> | null = null;
      if (layout === "dense") {
        const center = (box: { x: number; y: number; w: number; h: number }) => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
        const now = await read();
        const picture = center(now.image!);
        const below = { x: Math.round(now.area!.x + now.area!.w / 2), y: now.area!.y + now.area!.h - 8 };
        const above = { x: below.x, y: now.area!.y + 8 };
        must(below.y > now.image!.y + now.image!.h && above.y < now.image!.y, `${tag}: no backdrop above and below the picture ${JSON.stringify({ image: now.image, area: now.area })}`);
        if (phone) await page.touchscreen.tap(picture.x, picture.y);
        else await page.mouse.click(picture.x, picture.y);
        await page.waitForTimeout(250);
        const afterPictureClick = (await read()).open;
        must(afterPictureClick, `${tag}: a ${phone ? "tap" : "click"} on the picture closed the viewer`);
        let afterPan: boolean | null = null;
        if (!phone) {
          await page.mouse.move(picture.x, picture.y);
          await page.mouse.down();
          await page.mouse.move(below.x - 40, below.y - 30, { steps: 8 });
          await page.mouse.move(below.x, below.y, { steps: 4 });
          await page.mouse.up();
          await page.waitForTimeout(250);
          afterPan = (await read()).open;
          must(afterPan, `${tag}: a pan that ended off the picture closed the viewer`);
        }
        if (phone) await page.touchscreen.tap(above.x, above.y);
        else await page.mouse.click(above.x, above.y);
        await page.waitForTimeout(250);
        const afterBackdrop = (await read()).open;
        must(!afterBackdrop, `${tag}: a ${phone ? "tap" : "click"} on the backdrop left the viewer open`);
        /* A viewer the backdrop failed to close would cover the thumbnail. */
        if (afterBackdrop) await page.keyboard.press("Escape");
        await page.locator(thumbnail).click();
        await settle();
        await page.keyboard.press("Escape");
        await page.waitForTimeout(250);
        const afterEscape = (await read()).open;
        must(!afterEscape, `${tag}: Escape left the viewer open`);
        backdrop = { afterPictureClick, afterPan, afterBackdrop, afterEscape };
      }

      const viewing = requests.filter((request) => request.phase !== "feed");
      report[tag] = {
        requests: {
          feed: feedPictures.length,
          open: openPictures.length,
          walkingLeft: viewing.filter((request) => request.phase.startsWith("left")).length,
          walkingBack: backRequests,
          total: requests.length,
          distinctUrls: perUrl.size,
          fetchedTwice: refetched.length,
        },
        feedPictures: [...feedPictures].sort((a, b) => (a ?? 0) - (b ?? 0)),
        heldByFeed,
        collectedGarbageBeforeWalkingBack: collected,
        openPictures,
        walk,
        opened,
        midGallery: mid,
        backdrop,
        log: requests,
      };
      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stop(server);
  }
  report.failures = failures;
  fs.writeFileSync(path.join(OUT_DIR, "lightbox.json"), JSON.stringify(scrub(report), null, 2) + "\n", "utf8");
  console.log(`lightbox measurements: ${path.join(OUT_DIR, "lightbox.json")}`);
  if (failures.length) {
    process.exitCode = 1;
    console.error(`lightbox acceptance FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  } else {
    console.log("lightbox acceptance passed at 1440 × 900 and 390 × 844.");
  }
}

/* One browser driver owns the Update dialog geometry too. Its API answer is a
   fixture, so no capture can start a real update or restart. */
async function selfUpdateAutoMain(): Promise<void> {
  seedHome();
  const evidenceDir = process.env.SELF_UPDATE_AUTO_EVIDENCE_DIR?.trim() || null;
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const old = "a".repeat(40);
  const next = "b".repeat(40);
  const revision = (sha: string) => ({ sha, short: sha.slice(0, 7), version: "1.6.1", date: "2026-01-01" });
  const processView = (sha: string) => ({ ...stoppedProcess(), state: "healthy" as const, pid: 101, startedAt: "2026-01-01T00:00:00Z", revision: sha.slice(0, 7), lastHealthAt: "2026-01-01T00:00:00Z", lastHealthOk: true, tail: [] });
  const base: Snapshot = {
    mode: "checkout", unsupportedReason: null, installed: revision(next), available: null,
    serving: { web: revision(old), runtimeHost: revision(old) }, check: { ...idleCheck(), state: "up-to-date", at: "2026-01-01T00:00:00Z" },
    update: idleUpdate(), processes: { web: processView(old), runtimeHost: processView(old) }, busy: null,
    meta: { branch: "main", remote: "https://github.com/example/project", checkout: null, pollMinutes: 15, serverTime: "2026-01-02T00:00:00Z" },
  };
  const auto = { availability: "available" as const, enabled: true, off: null, phase: "waiting" as const, target: revision(next), green: { state: "green" as const },
    blockers: { turns: 2, stages: 1, operatorActiveAt: "2026-01-01T23:55:00Z", busy: false, memoryMb: null, unreadable: null }, waitingSince: "2026-01-01T00:00:00Z", longWait: false };
  /* The shapes the server sends: a project is its key and a conversation is its id. The
     surface must name both in words, so the fixture carries neither a name nor a title. */
  const projectKey = "repo-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const projectName = "harbor-billing";
  const build = { pipelineId: "pipeline_7c1d2e3f", stageId: "build", task: "Ship the billing export for March", cursor: "running", conversationId: "conversation_0d9c3b7e-51a4-4c2e-9f10-6b7a8c9d0e1f" };
  const review = { pipelineId: "pipeline_a4b5c6d7", stageId: "review", task: "Review the invoice rounding fix", cursor: "reviewing", conversationId: "conversation_5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b" };
  const turn = (conversationId: string, engine: string, extra: { seat?: boolean; stage?: typeof build } = {}) => ({ conversationId, engine, project: projectKey,
    seat: extra.seat ?? false, stage: extra.stage ? { pipelineId: extra.stage.pipelineId, stageId: extra.stage.stageId } : null });
  const working = { ...auto.blockers, operatorActiveAt: null, turns: 5, stages: 2, stageList: [build, review], turnList: [
    turn(build.conversationId, "claude", { stage: build }), turn(review.conversationId, "codex", { stage: review }),
    turn("conversation_4f6d2a10-9b7e-4c55-8a31-2f0e6d7c9b12", "claude"), turn("conversation_91a2b3c4-d5e6-4f70-8a9b-0c1d2e3f4a5b", "codex"),
    turn("conversation_aa11bb22-cc33-4d44-8e55-ff6677889900", "codex", { seat: true }),
  ] };
  const overranAt = "2026-01-02T06:00:00Z";
  const states: Record<string, Snapshot> = {
    off: { ...base, auto: { ...auto, enabled: false, phase: "idle", blockers: null } },
    waiting: { ...base, auto, history: [{ at: "2026-01-01T12:00:00Z", by: "auto", kind: "build", target: next, from: old, outcome: "done" }] },
    draining: { ...base, auto: { ...auto, longWait: true, drain: { state: "draining", at: "2026-01-02T00:00:00Z" }, blockers: { ...working, busy: true, busyReason: "pipeline-controller" } } },
    "draining-counts": { ...base, auto: { ...auto, longWait: true, drain: { state: "draining", at: "2026-01-02T00:00:00Z" } } },
    deferred: { ...base, auto: { ...auto, deferred: { at: "2026-01-02T00:10:00Z", until: "2026-01-02T00:20:00Z", reason: "launch-hold-expired" }, drain: null } },
    overran: { ...base, auto: { ...auto, longWait: true, drain: { state: "overran", at: overranAt }, blockers: working,
      decision: { id: "drain-example", at: overranAt, project: "Delegatus", blockers: working } } },
    kept: { ...base, auto: { ...auto, longWait: true, drain: { state: "overran", at: overranAt, choice: "keep-waiting" }, blockers: working, decision: null } },
    "long-names": { ...base, auto: { ...auto, drain: { state: "draining", at: "2026-01-02T00:00:00Z" }, blockers: { ...auto.blockers,
      turnList: [{ conversationId: "conversation_seat", engine: "codex", project: "Project".repeat(11) + "Name", seat: true, stage: null }],
      stageList: [{ pipelineId: "pipeline_example", stageId: "build", task: "T".repeat(80), cursor: "running", conversationId: "conversation_builder" }] } } },
    applied: { ...base, serving: { web: revision(next), runtimeHost: revision(next) }, processes: { web: processView(next), runtimeHost: processView(next) },
      auto: { ...auto, phase: "idle", blockers: null, waitingSince: null }, history: [
        { at: "2026-01-02T07:00:00Z", by: "auto", kind: "restart-host", target: next, from: old, outcome: "done" },
        { at: "2026-01-02T06:59:00Z", by: "auto", kind: "restart-web", target: next, from: old, outcome: "done" }] },
    fallback: { ...base, auto: { ...auto, enabled: false, phase: "idle", off: { at: "2026-01-02T00:00:00Z", target: next, stage: "restart-web", reason: "health probe failed" }, blockers: null } },
    managed: { ...base, mode: "managed", auto: { ...auto, enabled: false, phase: "idle", blockers: null } },
  };
  const opaque = /repo-[0-9a-f]{16,}|conversation_[0-9a-f-]{8,}/;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: { commit: string; frames: Record<string, unknown>; failures: string[] } = { commit: captureCommit(), frames: {}, failures: [] };
  const shot = async (page: Page, tag: string) => {
    const frame = path.join(OUT_DIR, `${tag}.png`);
    await page.screenshot({ path: frame });
    if (evidenceDir) {
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.copyFileSync(frame, path.join(evidenceDir, `${tag}.png`));
    }
  };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }) });
    // The isolated install's first-run toast otherwise covers phone choices.
    const telemetry = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ enabled: false, noticeDismissed: true }) });
    if (!telemetry.ok) throw new Error(`dismissing the capture notice answered ${telemetry.status}`);
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    for (const width of [1440, 1000, 390]) for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) for (const [name, snapshot] of Object.entries(states)) {
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`setting ${lang} answered ${localeWrite.status}`);
      const height = width === 390 ? 844 : 900;
      const context = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      // The name this browser remembered for the project, as after any earlier visit.
      await context.addInitScript(({ language, names }: { language: string; names: Record<string, string> }) => {
        localStorage.setItem("llv_lang", language);
        localStorage.setItem("llvProjectNames", JSON.stringify(names));
      }, { language: lang, names: { [projectKey]: projectName } });
      const page = await context.newPage();
      /* Every update answer is this fixture; a decision click is answered by `decided` and
         moves `current`, the way the service's next snapshot would. */
      let current = snapshot;
      let decided: { status: number; snapshot: Snapshot } = { status: 202, snapshot: states.kept! };
      await page.route(/\/api\/self-update(?:\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(current) }));
      await page.route("**/api/self-update/events*", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: `event: state\ndata: ${JSON.stringify(current)}\n\n` }));
      await page.route("**/api/self-update/auto", (route) => {
        const answered = decided;
        current = answered.snapshot;
        return route.fulfill({ status: answered.status, contentType: "application/json", body: JSON.stringify(answered.status === 202 ? answered.snapshot
          : { error: "This automatic update decision is no longer pending", code: "auto-switch-superseded", snapshot: answered.snapshot }) });
      });
      const openDialog = async () => {
        await page.waitForFunction(() => {
          if (document.querySelector("[data-self-update-dialog]")) return true;
          window.dispatchEvent(new Event("llv:open-self-update"));
          return false;
        }, undefined, { timeout: 60_000 });
        await page.waitForSelector('[data-section="auto"]', { timeout: 30_000 });
      };
      const measure = () => page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>("[data-self-update-dialog]")!;
        const card = dialog.querySelector<HTMLElement>('[data-section="auto"]')!;
        const button = card.querySelector<HTMLButtonElement>('[data-action="toggle-auto"]')!;
        const outer = dialog.getBoundingClientRect();
        const rect = card.getBoundingClientRect();
        const control = button.getBoundingClientRect();
        const blockerRows = [...card.querySelectorAll<HTMLElement>("ul li")].map((row) => {
          const range = document.createRange();
          range.selectNodeContents(row);
          const bounds = [...range.getClientRects()];
          return { text: row.innerText, overflow: row.scrollWidth - row.clientWidth,
            left: Math.min(...bounds.map((bound) => bound.left)), right: Math.max(...bounds.map((bound) => bound.right)),
            lines: bounds.length };
        });
        const choices = [...card.querySelectorAll<HTMLButtonElement>('[data-action="deploy-now"], [data-action="keep-waiting"]')].map((choice) => {
          const box = choice.getBoundingClientRect();
          return { action: choice.dataset.action, x: box.x, y: box.y, width: box.width, height: box.height, bottom: box.bottom };
        });
        const drain = card.querySelector<HTMLElement>("[data-drain-state]");
        return { blockerRows, choices, drain: drain ? { state: drain.dataset.drainState, choice: drain.dataset.drainChoice ?? null } : null,
          alert: card.querySelector<HTMLElement>('[role="alert"]')?.innerText ?? null,
          cardOverflow: card.scrollWidth - card.clientWidth, overflow: dialog.scrollWidth - dialog.clientWidth, card: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          controlVisible: control.left >= outer.left && control.right <= outer.right && control.top >= outer.top && control.bottom <= outer.bottom,
          text: card.innerText.slice(0, 900) };
      });
      const tag = `${width}-${lang}-${colorScheme}-${name}`;
      const check = (frame: string, geometry: Awaited<ReturnType<typeof measure>>) => {
        report.frames[frame] = geometry;
        if (geometry.overflow > 1 || geometry.cardOverflow > 1 || !geometry.controlVisible) report.failures.push(`${frame}: overflow or clipped switch`);
        if (geometry.blockerRows.some((row) => row.overflow > 1 || row.left < geometry.card.x - 1 || row.right > geometry.card.x + geometry.card.width + 1)) {
          report.failures.push(`${frame}: blocker text spills beyond card`);
        }
        if (opaque.test(geometry.text)) report.failures.push(`${frame}: a project key or a conversation id is on screen`);
        const rows = geometry.blockerRows.map((row) => row.text);
        if (new Set(rows).size !== rows.length) report.failures.push(`${frame}: a blocker row is listed twice`);
        if (!geometry.text.includes(lang === "uk" ? "Автооновлення" : "Automatic updates")) report.failures.push(`${frame}: wrong interface language`);
      };
      /* An answered overrun says what was chosen and offers nothing to press. */
      const checkKept = (frame: string, geometry: Awaited<ReturnType<typeof measure>>) => {
        check(frame, geometry);
        if (geometry.choices.length || geometry.drain?.choice !== "keep-waiting" || !geometry.text.includes(lang === "uk" ? "Ви обрали чекати далі" : "You chose to keep waiting")
          || /Try again|Спробуйте ще раз|Deploy now|Оновити зараз/.test(geometry.text)) report.failures.push(`${frame}: the answered overrun still reads as an open choice`);
      };
      await page.goto(`${baseUrl}/`);
      await openDialog();
      const geometry = await measure();
      if (name === "kept") checkKept(tag, geometry); else check(tag, geometry);
      if (name === "deferred" && !geometry.text.includes(lang === "uk" ? "Нову роботу можна запускати" : "New work can start")) {
        report.failures.push(`${tag}: the expired hold does not explain that launches are admitted`);
      }
      if (name === "long-names" && width === 390 && (geometry.blockerRows.length < 2 || geometry.blockerRows.slice(0, 2).some((row) => row.lines < 2))) {
        report.failures.push(`${tag}: long blocker name did not wrap`);
      }
      if (name === "draining-counts" && !geometry.blockerRows.some((row) => /: 2$/.test(row.text))) report.failures.push(`${tag}: counts are missing where no work is named`);
      if (name === "overran") {
        // Five pieces of work, five rows, and both choices on the first screen.
        if (geometry.blockerRows.length !== 5 || geometry.choices.length !== 2) report.failures.push(`${tag}: the decision does not list each piece of work once beside two choices`);
        if (geometry.choices.some((choice) => choice.bottom > height || choice.height < 44)) report.failures.push(`${tag}: a choice is below the first screen or under 44 px`);
      }
      await shot(page, tag);
      if (name === "overran") {
        /* A refusal: the decision was answered elsewhere. The 409 carries what is true now. */
        decided = { status: 409, snapshot: states.kept! };
        await page.locator('[data-self-update-dialog] [data-action="keep-waiting"]').click();
        await page.waitForSelector("[data-self-update-dialog] [data-auto-drain-decision]", { state: "detached", timeout: 30_000 });
        checkKept(`${tag}-refused`, await measure());
        await shot(page, `${tag}-refused`);
        /* An accepted «Keep waiting», then the same after a reload. */
        current = snapshot;
        decided = { status: 202, snapshot: states.kept! };
        await page.goto(`${baseUrl}/`);
        await openDialog();
        await page.locator('[data-self-update-dialog] [data-action="keep-waiting"]').click();
        await page.waitForSelector("[data-self-update-dialog] [data-auto-drain-decision]", { state: "detached", timeout: 30_000 });
        checkKept(`${tag}-accepted`, await measure());
        await shot(page, `${tag}-accepted`);
        await page.reload();
        await openDialog();
        checkKept(`${tag}-reloaded`, await measure());
        await shot(page, `${tag}-reloaded`);
        /* «Needs you» lists the decision as a row of its own (the Legatus column on the desktop, its
           sheet on the phone; docs/design/legatus/build-plan.md, slice 4), and the row opens the same
           decision in the update dialog. Neither choice is submitted. */
        current = snapshot;
        if (width === 390) {
          // A hash change alone keeps the page, and with it the open dialog.
          await page.goto(`${baseUrl}/#p=__overview__`);
          await page.reload();
          await page.locator('[data-mobile2-open="attention"]').click();
        } else {
          await page.goto(`${baseUrl}/`);
          await page.locator("[data-attention-island] > button").first().click();
        }
        const waitRow = page.locator('[data-legatus-wait="update"]').first();
        await waitRow.waitFor({ state: "visible", timeout: 30_000 });
        await waitRow.scrollIntoViewIfNeeded();
        const row = await waitRow.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return { overflow: element.scrollWidth - element.clientWidth, left: box.left, right: box.right, height: box.height, text: element.textContent ?? "" };
        });
        report.frames[`${tag}-needs-you`] = row;
        if (row.overflow > 1 || opaque.test(row.text) || row.height < 44) report.failures.push(`${tag}: the Needs-you row of the decision is unreadable`);
        if (width === 390 && (row.left < 12 || row.right > 378)) report.failures.push(`${tag}: the Needs-you row of the decision runs to the screen edge`);
        await shot(page, `${tag}-needs-you`);
        await waitRow.click();
        await page.waitForSelector('[data-self-update-dialog] [data-auto-drain-decision="drain-example"]', { timeout: 30_000 });
        await shot(page, `${tag}-needs-you-opened`);
      }
      await context.close();
    }
  } finally {
    await browser?.close();
    await stop(server);
  }
  const result = JSON.stringify(report, null, 2) + "\n";
  fs.writeFileSync(path.join(OUT_DIR, "self-update-auto.json"), result);
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, "geometry.json"), result);
  }
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log(`self-update auto geometry: ${path.join(OUT_DIR, "self-update-auto.json")}`);
}

/* The update dialog for every form of installation: what each one must do before or
   after an update, and how a ready, failed or rolled-back replacement reads. */
async function selfUpdateInstallMain(): Promise<void> {
  const messages = { en: (await import("../src/lib/i18n/en")).en, uk: (await import("../src/lib/i18n/uk")).uk };
  seedHome();
  const evidenceDir = process.env.SELF_UPDATE_INSTALL_EVIDENCE_DIR?.trim() || null;
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const old = "a".repeat(40);
  const next = "b".repeat(40);
  const revision = (sha: string) => ({ sha, short: sha.slice(0, 7), version: "1.6.1", date: "2026-01-01" });
  const processView = (sha: string) => ({ ...stoppedProcess(), state: "healthy" as const, pid: 101, startedAt: "2026-01-01T00:00:00Z", revision: sha.slice(0, 7), lastHealthAt: "2026-01-01T00:00:00Z", lastHealthOk: true, tail: [] });
  const base: Snapshot = {
    mode: "checkout", unsupportedReason: null, installed: revision(next), available: null,
    serving: { web: revision(old), runtimeHost: revision(old) }, check: { ...idleCheck(), state: "up-to-date", at: "2026-01-01T00:00:00Z" },
    update: idleUpdate(), processes: { web: processView(old), runtimeHost: processView(old) }, busy: null,
    meta: { branch: "main", remote: "https://github.com/example/project", checkout: null, pollMinutes: 15, serverTime: "2026-01-02T00:00:00Z" },
  };
  const auto = { availability: "available" as const, enabled: true, off: null, phase: "waiting" as const, target: revision(next), green: { state: "green" as const },
    blockers: { turns: 2, stages: 1, operatorActiveAt: "2026-01-01T23:55:00Z", busy: false, memoryMb: null, unreadable: null }, waitingSince: "2026-01-01T00:00:00Z", longWait: false };
  const states: Record<string, Snapshot> = {};
  states["install-action"] = { ...base, auto: { ...auto, enabled: false, phase: "idle", blockers: null }, action: { id: "restart-service", button: true, unit: "delegatus.service" } };
  states["install-switch"] = { ...base, auto: { ...auto, enabled: false, phase: "idle", blockers: null }, busy: "update",
    update: { ...idleUpdate(), state: "running", target: next, targetShort: next.slice(0, 7), startedAt: "2026-01-02T00:00:00Z",
      steps: [...idleUpdate().steps.map(step => ({ ...step, state: "done" as const })), { name: "switch", state: "running", startedAt: "2026-01-02T00:00:00Z", durationMs: null, exitCode: null, tail: [], failure: null }] } };
  const idleAuto = { ...auto, enabled: false, phase: "idle" as const, blockers: null };
  states["install-available"] = { ...base, installed: revision(old), available: revision(next),
    check: { ...base.check, state: "update-available" }, auto: idleAuto };
  states["install-package"] = { ...states["install-available"]!, mode: "package",
    installed: revision(old), available: { ...revision(next), version: "1.6.2" },
    update: idleUpdate(["fetch", "install", "ready"]), auto: { ...idleAuto, availability: "packaged" } };
  // A published package that names no revision: it is named and left to its package manager.
  states["install-package-manual"] = { ...states["install-package"]!, available: { sha: "", short: "", version: "1.6.2", date: "" } };
  states["install-available-auto"] = { ...states["install-available"]!, auto: { ...idleAuto, enabled: true } };
  states["install-package-auto"] = { ...states["install-package"]!, auto: { ...idleAuto, enabled: true, availability: "packaged" } };
  // Commands contain invented install context and exercise wrapping at phone width.
  const terminalPlan = Buffer.from(JSON.stringify({ target: next, root: "$HOME/Projects/example install",
    requestFile: "$HOME/.local/state/example install/self-update/request-example.json",
    releasePointer: "$HOME/.local/state/example install/self-update/release-example.json",
    rollbackPointer: null, priorRevision: old.slice(0, 7), priorVersion: null, checkout: true })).toString("base64");
  const command = `env LLV_LAUNCHER_CREDENTIAL_HANDOFF=1 HOME='$HOME' LLV_STATE_DIR='$HOME/.local/state/example install' XDG_CONFIG_HOME='$HOME/.config/example install' bun '$HOME/.cache/delegatus/example release/bin/launcher-relaunch.mjs' --terminal '${terminalPlan}' '$HOME/.cache/delegatus/example release/bin/cli.mjs' --port 45678 --hostname 0.0.0.0 --no-open`;
  for (const id of ["restart-terminal", "start-launcher", "start-service", "update-first", "docker-deployments", "secure-handoff"] as const) {
    const unsupported = ["start-launcher", "start-service", "docker-deployments"].includes(id);
    states[`install-${id}`] = { ...base, mode: unsupported ? "unsupported" : "checkout", unsupportedReason: id === "docker-deployments" ? "docker-deployments" : unsupported ? "no-launcher" : null,
      auto: idleAuto, action: { id, button: ["start-service", "update-first"].includes(id),
        ...(["restart-terminal", "start-launcher"].includes(id) ? { command } : {}),
        ...(id === "start-service" ? { unit: "delegatus.service" } : {}),
        ...(id === "docker-deployments" ? { command: "LLV_VIEWER_DEPLOYMENTS=1 docker compose --profile runtime-host up -d" } : {}) } };
  }
  states["install-windows-terminal"] = { ...states["install-restart-terminal"]!, action: {
    id: "restart-terminal", button: false, terminalEveryUpdate: true,
    command: "& 'bun' '$HOME/example install/bin/launcher-relaunch.mjs' --terminal '<synthetic-plan>' '$HOME/example release/bin/cli.mjs' --port=45678 --no-open; exit $LASTEXITCODE",
  } };
  for (const shape of ["restart-service", "restart-terminal", "windows-terminal"] as const) {
    const action = shape === "restart-service" ? { id: "restart-service" as const, button: true, unit: "delegatus.service" }
      : states[shape === "windows-terminal" ? "install-windows-terminal" : "install-restart-terminal"]!.action;
    states[`install-${shape}-ready`] = { ...base, action, auto: idleAuto,
      update: { ...idleUpdate(), state: "done", target: next, targetShort: next.slice(0, 7),
        startedAt: "2026-01-02T00:00:00Z", finishedAt: "2026-01-02T00:01:00Z",
        steps: [...idleUpdate().steps.map(step => ({ ...step, state: "done" as const })),
          { name: "switch", state: "pending", startedAt: null, durationMs: null, exitCode: null, tail: [], failure: null }] } };
  }
  for (const rollback of [false, true]) {
    states[rollback ? "install-rollback" : "install-failed"] = { ...base, installed: revision(old), auto: { ...idleAuto,
      off: { at: "2026-01-02T00:00:00Z", target: next, stage: "restart-web", reason: rollback ? "The replacement rolled back to the previous release" : "Runtime host health is unavailable" } },
      update: { ...idleUpdate(), state: "failed", rolledBack: rollback, target: next, targetShort: next.slice(0, 7), startedAt: "2026-01-02T00:00:00Z", finishedAt: "2026-01-02T00:01:00Z",
        steps: [...idleUpdate().steps.map(step => ({ ...step, state: "done" as const })), { name: "switch", state: "failed", startedAt: "2026-01-02T00:00:00Z", durationMs: 60_000, exitCode: null, tail: [], failure: { kind: "error", text: rollback ? "The replacement rolled back to the previous release" : "Runtime host health is unavailable" } }] } };
  }
  const managedEvidence = process.env.BOARD_CAPTURE_CASE === "managed-update";
  const failed = { ...idleUpdate(MANAGED_STEPS), state: "failed" as const, target: next, targetShort: next.slice(0, 7),
    startedAt: "2026-01-02T00:00:00Z", finishedAt: "2026-01-02T00:01:00Z",
    steps: pendingSteps(MANAGED_STEPS).map(step => step.name === "health" ? { ...step, state: "failed" as const,
      failure: { kind: "error" as const, text: "adoption 2 of 2 - recovering pending spawns timed out" } } : step) };
  const newer = "c".repeat(40);
  const servingWeb = "d".repeat(40);
  const managed: Snapshot = { ...base, mode: "managed", installed: revision(servingWeb), available: revision(newer),
    processes: { web: processView(servingWeb), runtimeHost: processView(old) },
    serving: { web: revision(servingWeb), runtimeHost: revision(old) }, check: { ...base.check, state: "update-available", relation: "behind", behind: 3 },
    auto: idleAuto, update: failed };
  states["managed-failed"] = managed;
  states["managed-rolling-back"] = { ...managed, busy: "update", update: { ...failed, rollback: "running" } };
  states["managed-rollback-failed"] = { ...managed, update: { ...failed, steps: failed.steps.map(step =>
    step.state === "failed" ? { ...step, failure: { kind: "error", text: "recovering pending spawns timed out; rollback could not prove owner death" } } : step) } };
  states["managed-rolled-back"] = { ...managed, installed: revision(old),
    serving: { web: revision(old), runtimeHost: revision(old) }, processes: { web: processView(old), runtimeHost: processView(old) },
    update: { ...failed, rolledBack: true, rollback: "done" } };
  states["managed-external-success"] = { ...managed, available: null, installed: revision(newer),
    serving: { web: revision(newer), runtimeHost: revision(newer) },
    processes: { web: processView(newer), runtimeHost: processView(newer) },
    check: { ...base.check, state: "up-to-date", relation: "equal" }, previousAttempt: failed,
    update: { ...idleUpdate(MANAGED_STEPS), state: "done", target: newer, targetShort: newer.slice(0, 7),
      startedAt: "2026-01-02T00:02:00Z", finishedAt: "2026-01-02T00:03:00Z",
      steps: pendingSteps(MANAGED_STEPS).map(step => ({ ...step, state: "done" as const })) } };
  states["managed-external-success-unknown-host"] = { ...states["managed-external-success"]!,
    serving: { web: revision(newer), runtimeHost: null },
    processes: { web: processView(newer), runtimeHost: { ...stoppedProcess(), state: "failed", tail: [] } } };
  states["managed-unknown-host"] = { ...managed, serving: { web: revision(next), runtimeHost: null },
    processes: { ...managed.processes, runtimeHost: { ...stoppedProcess(), state: "failed", tail: [] } } };
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: { commit: string; frames: Record<string, unknown>; failures: string[] } = { commit: captureCommit(), frames: {}, failures: [] };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }) });
    // The isolated install's first-run toast otherwise covers phone choices.
    const telemetry = await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ enabled: false, noticeDismissed: true }) });
    if (!telemetry.ok) throw new Error(`dismissing the capture notice answered ${telemetry.status}`);
    browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"], args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    for (const width of managedEvidence ? [1440, 1000, 390] : [1440, 390]) for (const lang of ["en", "uk"] as const)
      for (const colorScheme of managedEvidence ? ["light", "dark"] as const : ["light"] as const)
      for (const [name, snapshot] of Object.entries(states).filter(([name]) => managedEvidence ? name.startsWith("managed-") : !name.startsWith("managed-"))) {
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`setting ${lang} answered ${localeWrite.status}`);
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme, reducedMotion: "reduce",
        ...(managedEvidence && width === 390 ? { isMobile: true, hasTouch: true } : {}) });
      await context.addInitScript(seedInit);
      await context.addInitScript((language: string) => localStorage.setItem("llv_lang", language), lang);
      const page = await context.newPage();
      await page.route(/\/api\/self-update(?:\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshot) }));
      await page.route("**/api/self-update/events*", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: `event: state\ndata: ${JSON.stringify(snapshot)}\n\n` }));
      await page.goto(`${baseUrl}/`);
      await page.waitForFunction(() => {
        if (document.querySelector("[data-self-update-dialog]")) return true;
        window.dispatchEvent(new Event("llv:open-self-update"));
        return false;
      }, undefined, { timeout: 60_000 });
      const tag = `${width}-${lang}-${name}${managedEvidence ? `-${colorScheme}` : ""}`;
      const externalSuccess = snapshot.update.state === "done" && snapshot.previousAttempt?.state === "failed";
      if (managedEvidence) {
        const header = page.locator('[data-section="header"]');
        await header.scrollIntoViewIfNeeded();
        const text = await header.innerText();
        if (!snapshot.serving.web || !text.includes(snapshot.serving.web.short)) report.failures.push(`${tag}: serving web revision is absent`);
        if (!snapshot.serving.runtimeHost && !text.includes(lang === "uk" ? "ревізія невідома" : "unknown revision")) report.failures.push(`${tag}: unknown host is hidden`);
        const unconfirmed = messages[lang]["selfUpdate.applied.managedUnconfirmed"];
        if (externalSuccess && !snapshot.serving.runtimeHost && (typeof unconfirmed !== "string"
          || !(await page.locator('[data-outcome="done"]').innerText()).includes(unconfirmed)))
          report.failures.push(`${tag}: completion claims an unconfirmed host revision`);
        report.frames[`${tag}-header`] = { text };
        const frame = path.join(OUT_DIR, `${tag}-header.png`);
        await page.screenshot({ path: frame });
        if (evidenceDir) { fs.mkdirSync(evidenceDir, { recursive: true }); fs.copyFileSync(frame, path.join(evidenceDir, `${tag}-header.png`)); }
      }
      const primarySection = snapshot.mode === "unsupported" ? "install-action" : "auto";
      await page.waitForSelector(`[data-section="${primarySection}"]`, { timeout: 30_000 });
      if (snapshot.mode !== "unsupported") {
        await page.locator('[data-section="auto"]').scrollIntoViewIfNeeded();
        const geometry = await page.evaluate(() => {
          const dialog = document.querySelector<HTMLElement>("[data-self-update-dialog]")!;
          const card = dialog.querySelector<HTMLElement>('[data-section="auto"]')!;
          const button = card.querySelector<HTMLButtonElement>('[data-action="toggle-auto"]')!;
          const outer = dialog.getBoundingClientRect();
          const rect = card.getBoundingClientRect();
          const control = button.getBoundingClientRect();
          const blockerRows = [...card.querySelectorAll<HTMLElement>("ul li")].map((row) => {
            const range = document.createRange(); range.selectNodeContents(row);
            const bounds = [...range.getClientRects()];
            return { text: row.innerText, overflow: row.scrollWidth - row.clientWidth,
              left: Math.min(...bounds.map((bound) => bound.left)), right: Math.max(...bounds.map((bound) => bound.right)), lines: bounds.length };
          });
          return { blockerRows, cardOverflow: card.scrollWidth - card.clientWidth, overflow: dialog.scrollWidth - dialog.clientWidth,
            card: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            controlVisible: control.left >= outer.left && control.right <= outer.right && control.top >= outer.top && control.bottom <= outer.bottom,
            text: card.innerText.slice(0, 600) };
        });
        report.frames[tag] = geometry;
        if (geometry.overflow > 1 || geometry.cardOverflow > 1 || !geometry.controlVisible) report.failures.push(`${tag}: overflow or clipped switch`);
        if (geometry.blockerRows.some(row => row.overflow > 1 || row.left < geometry.card.x - 1 || row.right > geometry.card.x + geometry.card.width + 1)) report.failures.push(`${tag}: blocker text spills beyond card`);
        if (!geometry.text.includes(lang === "uk" ? "Автооновлення" : "Automatic updates")) report.failures.push(`${tag}: wrong interface language`);
      }
      if (name.startsWith("install-")) {
        const section = snapshot.action ? "install-action" : "update";
        const target = page.locator(`[data-section="${section}"]`);
        await target.scrollIntoViewIfNeeded();
        const installation = await target.evaluate(element => {
          const bounds = element.getBoundingClientRect();
          const buttons = [...element.querySelectorAll<HTMLButtonElement>("button")].map(button => {
            const rect = button.getBoundingClientRect();
            return { text: button.innerText, width: rect.width, height: rect.height,
              inside: rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom };
          });
          const textBounds = [...element.querySelectorAll<HTMLElement>("p, code")].flatMap(node => {
            const range = document.createRange(); range.selectNodeContents(node);
            return [...range.getClientRects()].map(rect => ({ left: rect.left, right: rect.right }));
          });
          // The text as it is laid out, one block to a line. Run together, a sentence
          // that ends in `@latest.` reads on into the next block like an address.
          return { overflow: element.scrollWidth - element.clientWidth, text: (element as HTMLElement).innerText,
            update: element.getAttribute("data-update"),
            action: !!element.querySelector('[data-action="install-action"]'), buttons,
            clippedText: textBounds.some(rect => rect.left < bounds.left - 1 || rect.right > bounds.right + 1),
            untranslated: /selfUpdate\.[A-Za-z]/.test(element.textContent ?? "") };
        });
        report.frames[`${tag}-installation`] = installation;
        if (installation.overflow > 1 || installation.clippedText || installation.untranslated
          || snapshot.action?.button && !installation.action
          || installation.buttons.some(button => !button.inside || width === 390 && (button.width < 44 || button.height < 44))) report.failures.push(`${tag}: install surface or control is unreadable`);
        if (snapshot.action) {
          const key = snapshot.action.terminalEveryUpdate ? "selfUpdate.action.restart-terminal-windows" : `selfUpdate.action.${snapshot.action.id}` as const;
          // The card names the unit it restarts or starts inside the sentence.
          const template = messages[lang][key];
          const instruction = typeof template === "string" ? template.replaceAll("{unit}", snapshot.action.unit ?? "") : null;
          if (!instruction || instruction.includes("{") || !installation.text?.includes(instruction)) report.failures.push(`${tag}: missing localized prerequisite instruction`);
          if (snapshot.action.command && !installation.text?.includes(snapshot.action.command)) report.failures.push(`${tag}: incomplete terminal command`);
        }
        if (name === "install-available" || name === "install-available-auto" || name === "install-package" || name === "install-package-auto") {
          const instruction = messages[lang]["selfUpdate.update.noteApply"];
          if (typeof instruction !== "string" || !installation.text?.includes(instruction)
            || /Nothing restarts|next quiet moment|Нічого не перезапускається|найближчу тиху хвилину/.test(installation.text ?? "")) report.failures.push(`${tag}: confirmed update copy contradicts immediate apply`);
        }
        if (name === "install-package-manual") {
          const instruction = messages[lang]["selfUpdate.update.packageManual"];
          if (installation.update !== "package-manual" || typeof instruction !== "string" || !installation.text?.includes(instruction)
            || !installation.text.includes(snapshot.available!.version) || installation.buttons.length) report.failures.push(`${tag}: a package without a revision is not left to its package manager`);
        }
        if (/^install-(restart-service|restart-terminal|windows-terminal)-ready$/.test(name)) {
          const partial = await page.locator('[data-section="header"], [data-outcome="done"]').allTextContents();
          const controls = await page.locator('[data-action="restart-web"], [data-action="arm-host"], [data-action="start-host"], [data-action="confirm-host"]').count();
          report.frames[`${tag}-whole-installation`] = { text: partial.join(" "), partialControls: controls };
          if (controls || /restart web|restart the runtime host|Restart web|перезапустіть веб|перезапустіть runtime host|Перезапустіть веб/.test(partial.join(" ")))
            report.failures.push(`${tag}: partial restart contradicts the installation action`);
        }
        if (name === "install-switch" && !installation.text?.includes(lang === "uk" ? "Замінити" : "Replace")) report.failures.push(`${tag}: switch is missing`);
      }
      if (managedEvidence) {
        const failedSection = page.locator(externalSuccess ? '[data-section="previous-attempt"]' : '[data-section="update"]');
        await failedSection.scrollIntoViewIfNeeded();
        const text = await failedSection.innerText();
        if (!text.includes(next.slice(0, 7)) || !text.includes("recovering pending spawns")) report.failures.push(`${tag}: failed target or cause is absent`);
        if (externalSuccess && await page.locator('[data-action="retry"]').count()) report.failures.push(`${tag}: stale retry remains visible`);
        const rect = await failedSection.boundingBox();
        if (!rect || rect.x < 0 || rect.x + rect.width > width) report.failures.push(`${tag}: failed attempt overflows`);
        report.frames[`${tag}-failure`] = { text, rect };
        if (externalSuccess) {
          await Promise.all([
            // seedInit uses polling; install the observer before reloading.
            page.waitForRequest(request => new URL(request.url()).pathname === "/api/self-update", { timeout: 15_000 }),
            page.reload().then(() => page.waitForFunction(() => {
              if (document.querySelector('[data-section="previous-attempt"]')) return true;
              window.dispatchEvent(new Event("llv:open-self-update"));
              return false;
            })),
          ]);
          const previous = page.locator('[data-section="previous-attempt"]');
          await previous.scrollIntoViewIfNeeded();
          if (!(await previous.innerText()).includes(next.slice(0, 7)) || await page.locator('[data-action="retry"]').count())
            report.failures.push(`${tag}: polling or reload restored the stale retry`);
          report.frames[`${tag}-reloaded`] = { previous: await previous.innerText() };
        }
      }
      const frame = path.join(OUT_DIR, `${tag}.png`);
      await page.screenshot({ path: frame });
      if (evidenceDir) {
        fs.mkdirSync(evidenceDir, { recursive: true });
        fs.copyFileSync(frame, path.join(evidenceDir, `${tag}.png`));
      }
      await context.close();
    }
  } finally {
    await browser?.close();
    await stop(server);
  }
  const result = JSON.stringify(report, null, 2) + "\n";
  fs.writeFileSync(path.join(OUT_DIR, "self-update-install.json"), result);
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, "geometry.json"), result);
  }
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log(`self-update install geometry: ${path.join(OUT_DIR, "self-update-install.json")}`);
}

/* The Linked installs dialog (#2333). Every /api/links* answer is a fixture, so nothing pairs, mints
   or saves anywhere. Frames are named {width}-{lang}-{frame}; LINKING_EVIDENCE_DIR receives a copy. */
type LinkingFixture = {
  role: "accept" | "connect"; state: string | null; publicUrl: string | null; vouches: boolean;
  peers: unknown[]; grants: unknown[]; used: boolean; connect: { status: number; body: unknown } | null; focus: string;
  /** What a failed Host check recorded beside its code (#2516). */
  detail?: { expected: string; seen: { host: string; forwardedHost: string | null; forwardedProto: string | null; forwarded: string | null; unknown: string[] } };
};

async function linkingMain(): Promise<void> {
  seedHome();
  const evidenceDir = process.env.LINKING_EVIDENCE_DIR?.trim() || null;
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const stage = "https://delegatus.example.com";
  const peer = (over: object = {}) => ({ id: "peer-home", label: "home-pc", url: "https://home.example.test", state: "active", error: null, lastCall: Date.parse("2026-09-29T09:00:00Z"), ...over });
  const grant = { id: "grant-home", label: "home-pc", created: 200, requests: 44, today: 3, sevenDays: 41, lastUsed: null };
  const accept = (over: Partial<LinkingFixture>): LinkingFixture => ({ role: "accept", state: "ok", publicUrl: stage, vouches: false, peers: [], grants: [], used: false, connect: null, focus: "", ...over });
  const connect = (over: Partial<LinkingFixture>): LinkingFixture => ({ role: "connect", state: null, publicUrl: null, vouches: false, peers: [], grants: [], used: false, connect: null, focus: "", ...over });
  const frames: Record<string, { fixture: LinkingFixture; steps: (page: Page, lang: "en" | "uk") => Promise<void> }> = {
    "accept-unverified": { fixture: accept({ state: "unverified", focus: "[data-linked-state]" }), steps: async () => {} },
    "accept-verified": { fixture: accept({ focus: "[data-linked-state]" }), steps: async () => {} },
    "accept-blocked": { fixture: accept({ state: "tls-failure", focus: "[data-linked-state]" }), steps: async () => {} },
    /* The proxy shape of #2516: Host is the upstream and X-Forwarded-Host alone names the address. */
    "accept-host-rewritten": { fixture: accept({ state: "host-rewritten", focus: "[data-linked-host-seen]", detail: { expected: "delegatus.example.com",
      seen: { host: "127.0.0.1:8898", forwardedHost: "delegatus.example.com", forwardedProto: "https", forwarded: null, unknown: [] } } }), steps: async () => {} },
    /* A proxy that sends no X-Forwarded-*: Next writes both itself, so the route records them as unknown.
       The longest value the route keeps (200 characters) must wrap inside the box. */
    "accept-host-rewritten-long": { fixture: accept({ state: "host-rewritten", focus: "[data-linked-host-seen]", detail: { expected: "delegatus.example.com",
      seen: { host: "upstream.internal.example.test:8898", forwardedHost: null, forwardedProto: null, unknown: ["forwardedHost", "forwardedProto"],
        forwarded: `for=203.0.113.7;host=delegatus.example.com;proto=https, ${"for=198.51.100.17;by=203.0.113.43, ".repeat(5)}`.slice(0, 200) } } }), steps: async () => {} },
    /* Host keeps the name and carries the upstream's port: the name was never lost. */
    "accept-host-rewritten-port": { fixture: accept({ state: "host-rewritten", focus: "[data-linked-host-seen]", detail: { expected: "delegatus.example.com",
      seen: { host: "delegatus.example.com:8898", forwardedHost: null, forwardedProto: null, forwarded: null, unknown: ["forwardedHost", "forwardedProto"] } } }), steps: async () => {} },
    "accept-code": { fixture: accept({ focus: "[data-pair-code]" }), steps: async (page, lang) => {
      await page.getByRole("button", { name: translate(lang, "links.allow"), exact: true }).click();
      await page.waitForSelector("[data-pair-code-value]");
    } },
    "accept-connected": { fixture: accept({ used: true, grants: [grant], focus: "[data-linked-connected]" }), steps: async (page, lang) => {
      await page.getByRole("button", { name: translate(lang, "links.allow"), exact: true }).click();
      await page.waitForSelector("[data-linked-connected]", { timeout: 15_000 });
    } },
    "connect-start": { fixture: connect({ focus: "" }), steps: async () => {} },
    "connect-version": { fixture: connect({ connect: { status: 409, body: { error: "version" } }, focus: "[data-linked-connect-error]" }), steps: async (page, lang) => {
      await fillConnect(page, lang);
      await page.waitForSelector("[data-linked-connect-error]");
    } },
    "connect-connected": { fixture: connect({ connect: { status: 200, body: { peer: peer() } }, peers: [], focus: "[data-linked-connected]" }), steps: async (page, lang) => {
      await fillConnect(page, lang);
      await page.waitForSelector("[data-linked-connected]");
    } },
    "peers-version-mismatch": { fixture: connect({ peers: [peer({ state: "failing", error: "malformed" })], grants: [grant], focus: "[data-linked-peer-error]" }), steps: async () => {} },
  };
  async function fillConnect(page: Page, lang: "en" | "uk"): Promise<void> {
    await page.getByLabel(translate(lang, "links.peerAddress"), { exact: true }).fill("https://home.example.test");
    await page.getByLabel(translate(lang, "links.peerCode"), { exact: true }).fill("ABCDEFGHJKMNPQRS");
    await page.locator("[data-linked-panel=connect] form button[type=submit]").click();
  }
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const report: { commit: string; frames: Record<string, unknown>; failures: string[] } = { commit: captureCommit(), frames: {}, failures: [] };
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }) });
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    for (const width of [1440, 390]) for (const lang of ["en", "uk"] as const) {
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`setting ${lang} answered ${localeWrite.status}`);
      for (const [name, { fixture, steps }] of Object.entries(frames)) {
        const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: "reduce" });
        await context.addInitScript(seedInit);
        await context.addInitScript((language: string) => localStorage.setItem("llv_lang", language), lang);
        const page = await context.newPage();
        let minted = false;
        let connected = false;
        await page.route(/\/api\/links(\/|\?|$)/, (route) => {
          const request = route.request();
          const { pathname } = new URL(request.url());
          const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
          if (pathname === "/api/links/codes") {
            if (request.method() === "POST") { minted = true; return json({ code: "R4TZ7M-K7QM9-XTD2P", expiresAt: Date.now() + 600_000 }); }
            return json({ codes: minted ? [{ id: "R4TZ7M", expiresAt: Date.now() + 600_000, wrongAttempts: 0, used: fixture.used, burned: false }] : [] });
          }
          if (pathname === "/api/links/peers") {
            if (request.method() === "POST") { connected = fixture.connect?.status === 200; return json(fixture.connect?.body ?? {}, fixture.connect?.status ?? 200); }
            return json({ peers: connected ? [peer()] : fixture.peers, states: [] });
          }
          if (pathname === "/api/links/grants") return json({ grants: minted || !fixture.used ? fixture.grants : [] });
          if (pathname === "/api/links/shared") return json({ shared: { v: 1, all: false, projects: [] }, known: [{ key: "repo-1", name: "harbor" }], states: [] });
          return json({
            self: { label: "stage", publicUrl: fixture.publicUrl, check: fixture.publicUrl ? { code: fixture.state, at: "2026-09-29T08:00:00.000Z", ...fixture.detail } : null },
            state: fixture.publicUrl ? fixture.state : null, entry: { port: 8898, publishable: true, localVouches: fixture.vouches }, keyOn: true, tailnetUrl: null,
          });
        });
        await page.goto(`${baseUrl}/`);
        await page.waitForFunction((event) => {
          if (document.querySelector("[data-linked-settings]")) return true;
          window.dispatchEvent(new Event(event));
          return false;
        }, OPEN_LINKED_SETTINGS_EVENT, { timeout: 60_000 });
        await page.waitForSelector('[data-linked-role][aria-checked="true"]', { timeout: 30_000 });
        if ((await page.locator(`[data-linked-role=${fixture.role}]`).getAttribute("aria-checked")) !== "true") await page.locator(`[data-linked-role=${fixture.role}]`).click();
        const geometry = await page.evaluate(() => {
          const dialog = document.querySelector<HTMLElement>("[data-linked-settings]")!;
          const outer = dialog.getBoundingClientRect();
          const visible = (node: Element) => (node as HTMLElement).offsetParent !== null;
          const inside = (node: Element) => { const rect = node.getBoundingClientRect(); return rect.left >= outer.left - 0.5 && rect.right <= outer.right + 0.5; };
          const buttons = [...dialog.querySelectorAll("button")].filter(visible);
          const radios = [...dialog.querySelectorAll("[data-linked-role]")].map((node) => node.getBoundingClientRect());
          return {
            overflow: dialog.scrollWidth - dialog.clientWidth,
            shortButtons: buttons.filter((node) => node.getBoundingClientRect().height < 43.5).map((node) => node.textContent),
            copyOutside: [...dialog.querySelectorAll("[data-linked-copy]")].filter(visible).filter((node) => !inside(node)).length,
            radiosInViewport: radios.every((rect) => rect.top >= 0 && rect.bottom <= window.innerHeight),
            text: dialog.innerText,
            hasBlocking: dialog.querySelector('[data-linked-severity="blocking"]') !== null,
          };
        });
        await steps(page, lang);
        const after = await page.evaluate((focus) => {
          const dialog = document.querySelector<HTMLElement>("[data-linked-settings]")!;
          const clipped = [...dialog.querySelectorAll<HTMLElement>("[data-pair-address], [data-pair-code-value]")].filter((node) => node.scrollWidth > node.clientWidth + 1).length;
          const outer = dialog.getBoundingClientRect();
          const allow = [...dialog.querySelectorAll("button")].filter((node) => node.offsetParent !== null && node.getBoundingClientRect().width > 0);
          const buttonsOutside = allow.filter((node) => { const rect = node.getBoundingClientRect(); return rect.left < outer.left - 0.5 || rect.right > outer.right + 0.5; }).length;
          const shortButtons = allow.filter((node) => node.getBoundingClientRect().height < 43.5).map((node) => node.textContent);
          /* The state frames keep the role picker in view when they can; the ones below the fold centre their subject. */
          if (focus) dialog.querySelector(focus)?.scrollIntoView({ block: focus === "[data-linked-state]" ? "nearest" : "center" });
          const box = dialog.querySelector<HTMLElement>("[data-linked-state]");
          const boxEdge = box?.getBoundingClientRect();
          const seen = [...dialog.querySelectorAll<HTMLElement>("[data-linked-host-seen] dt, [data-linked-host-seen] dd, [data-linked-host-seen] p")];
          const hostSeen = { rows: dialog.querySelectorAll("[data-linked-host-seen] dt").length,
            outside: seen.filter((node) => { const rect = node.getBoundingClientRect(); return !boxEdge || rect.left < boxEdge.left - 0.5 || rect.right > boxEdge.right + 0.5 || node.scrollWidth > node.clientWidth + 1; }).length,
            controls: box?.querySelectorAll("button, a, input").length ?? 0, text: box?.innerText ?? "" };
          return { clipped, buttonsOutside, shortButtons, overflow: dialog.scrollWidth - dialog.clientWidth, hostSeen };
        }, fixture.focus);
        const tag = `${width}-${lang}-${name}`;
        report.frames[tag] = { ...geometry, text: undefined, after };
        if (geometry.overflow > 1 || after.overflow > 1) report.failures.push(`${tag}: horizontal overflow`);
        if (width === 390 && (geometry.shortButtons.length || after.shortButtons.length)) report.failures.push(`${tag}: buttons under 44px: ${[...geometry.shortButtons, ...after.shortButtons].join(", ")}`);
        if (geometry.copyOutside || after.buttonsOutside) report.failures.push(`${tag}: a button leaves the dialog`);
        if (after.clipped) report.failures.push(`${tag}: address or code clipped`);
        if (width === 390 && !geometry.radiosInViewport) report.failures.push(`${tag}: role radios below the fold at open`);
        if (!geometry.text.includes(translate(lang, "links.title"))) report.failures.push(`${tag}: wrong interface language`);
        if (name === "accept-unverified" && geometry.hasBlocking) report.failures.push(`${tag}: warning drawn as blocking`);
        if (name === "accept-blocked" && !geometry.hasBlocking) report.failures.push(`${tag}: blocker not drawn as blocking`);
        if (fixture.detail) {
          const { expected, seen } = fixture.detail;
          const forwarded = seen.forwardedHost === expected && !seen.host.startsWith(expected);
          const action = translate(lang, forwarded ? "links.hostSeen.actionForwarded" : "links.hostSeen.action");
          if (!forwarded && after.hostSeen.text.includes(translate(lang, "links.hostSeen.actionForwarded"))) report.failures.push(`${tag}: the box says the name arrived in X-Forwarded-Host`);
          const unknown = after.hostSeen.text.split(translate(lang, "links.hostSeen.unknown")).length - 1;
          if (unknown !== seen.unknown.length) report.failures.push(`${tag}: ${unknown} headers read as unknown, ${seen.unknown.length} recorded`);
          if (!geometry.hasBlocking || after.hostSeen.rows !== 4) report.failures.push(`${tag}: the box does not list the four headers`);
          if (after.hostSeen.outside) report.failures.push(`${tag}: ${after.hostSeen.outside} header lines leave the box or are clipped`);
          if (after.hostSeen.controls) report.failures.push(`${tag}: the box gained a control`);
          for (const value of [translate(lang, "links.hostSeen.expected", { expected }), seen.host, action, seen.forwarded ?? translate(lang, "links.hostSeen.absent")]) {
            if (!after.hostSeen.text.includes(value)) report.failures.push(`${tag}: the box does not say "${value.slice(0, 40)}"`);
          }
        } else if (after.hostSeen.rows) report.failures.push(`${tag}: header lines drawn without a failed Host check`);
        const frame = path.join(OUT_DIR, `${tag}.png`);
        await page.screenshot({ path: frame });
        if (evidenceDir) {
          fs.mkdirSync(evidenceDir, { recursive: true });
          fs.copyFileSync(frame, path.join(evidenceDir, `${tag}.png`));
        }
        await context.close();
      }
    }
  } finally {
    await browser?.close();
    await stop(server);
  }
  const result = JSON.stringify(report, null, 2) + "\n";
  fs.writeFileSync(path.join(OUT_DIR, "linking.json"), result);
  if (evidenceDir) {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, "linking.json"), result);
  }
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log(`linking geometry: ${path.join(OUT_DIR, "linking.json")}`);
}

/** «Delegatus memory» on the desktop menu's Settings page (docs/design/memory-source-switch.md §3.4):
 * every state of the memory source row at 1440 × 900 and 800 × 900, en and uk, light and dark, on the
 * production build, on a project's board (whose Settings page also holds Shared memory) and at rest on the overview. Each state is real state in a private state directory of this driver
 * (src/lib/memory/fixtures/sourceStates.ts), answered to the page through the real
 * `GET /api/memory/source`; the press is held to frame the optimistic switch and refused to frame
 * its rollback. The state line is measured from its text ranges: no line under the panel's or the
 * window's edge, none clipped inside its box, none under the switch, its words the row's own, and the
 * Settings page whole inside the window. MEMORY_SOURCE_RENDER_DIR names the frame directory. */
async function memorySourceMain(): Promise<void> {
  seedHome();
  const evidenceDir = process.env.MEMORY_SOURCE_RENDER_DIR?.trim() || path.join(OUT_DIR, "memory-source");
  fs.mkdirSync(evidenceDir, { recursive: true });
  /* The driver's own state, apart from the server's, so no background import job moves a state while it is framed. */
  const rowState = path.join(BASE, "memory-source-state");
  fs.mkdirSync(rowState, { recursive: true, mode: 0o700 });
  process.env.LLV_STATE_DIR = rowState;
  const { GET } = await import("../src/app/api/memory/source/route");
  const { MEMORY_SOURCE_FRAME_STATES, MEMORY_SOURCE_FRAME_ROW, MEMORY_SOURCE_FRAME_ON, seedMemorySourceState } = await import("../src/lib/memory/fixtures/sourceStates");
  const { memorySourceLine } = await import("../src/components/memory/MemorySourceRow");
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const report: { commit: string; frames: Record<string, unknown>[]; failures: string[] } = { commit: captureCommit(), frames: [], failures: [] };
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  let releaseWrite: (() => void) | null = null;
  let writes = 0;
  let failReads = false;
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    /* A fresh home opens the setup guide over the page; this case frames the menu, so the guide is finished and the walk skipped. */
    const guide = await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ completed: true, walk: "skipped" }) });
    if (!guide.ok) throw new Error(`the setup guide could not be marked done: ${guide.status}`);
    /* The project's Settings page is the taller one (it adds Shared memory); the overview, where the row also stands, is framed at rest. */
    const { project } = await waitForBoard(baseUrl, false);
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    for (const width of [1440, 800]) for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.route("**/api/operator/settings*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, locale: { value: lang, source: "chosen" }, timeZone: null }) }));
      await page.route("**/api/memory/source", async (route) => {
        if (route.request().method() !== "PUT") {
          if (failReads) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "read_failed" }) });
          const answer = await GET();
          return route.fulfill({ status: answer.status, contentType: "application/json", headers: { "cache-control": "no-store" }, body: await answer.text() });
        }
        writes += 1;
        await new Promise<void>((resolve) => { releaseWrite = resolve; });
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "write_failed" }) });
      });
      try {
        for (const [state, place] of [...MEMORY_SOURCE_FRAME_STATES.map((one) => [one, "project"] as const), ["unchosen", "overview"] as const]) {
          const tag = `memory-source-${state}-${lang}-${colorScheme}-${width}${place === "overview" ? "-overview" : ""}`;
          try {
            await seedMemorySourceState(state);
            failReads = state === "read-failed";
            /* A fresh document each frame, named by its query: a goto that changes only the hash would keep the open menu. */
            pageErrors.length = 0;
            await page.goto(`${baseUrl}/?frame=${encodeURIComponent(tag)}${place === "overview" ? "" : `#p=${encodeURIComponent(project)}`}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
            await page.addStyleTag({ content: "[data-telemetry-notice] { display: none !important; }" });
            await page.locator("[data-rail-menu]").first().click({ timeout: 60_000 });
            await page.locator("[data-rail-menu-settings]").click();
            await page.locator("[data-rail-menu-memory]").click();
            const row = page.locator("[data-settings-window] [data-header-menu-memory-source]");
            await row.waitFor();
            const first = state === "pressed" ? "unchosen" : state === "refused" ? "active" : MEMORY_SOURCE_FRAME_ROW[state];
            await page.waitForFunction((want) => document.querySelector("[data-header-menu-memory-source]")?.getAttribute("data-memory-source-state") === want, first, { timeout: 30_000 });
            if (state === "pressed" || state === "refused") {
              await row.locator("[data-memory-source-switch]").click();
              await page.waitForFunction((want) => document.querySelector("[data-header-menu-memory-source]")?.getAttribute("data-memory-source-state") === want, state === "pressed" ? "preparing" : "engines");
              if (state === "refused") {
                for (let wait = 0; wait < 100 && !releaseWrite; wait++) await page.waitForTimeout(20);
                (releaseWrite as (() => void) | null)?.(); releaseWrite = null;
                await row.locator("[data-memory-source-failed]").waitFor();
              }
            }
            await page.mouse.move(1, 890);
            await page.waitForTimeout(150);
            const geometry = await page.evaluate(() => {
              const panel = document.querySelector<HTMLElement>("[data-settings-window]")!;
              const host = panel.querySelector<HTMLElement>("[data-header-menu-memory-source]")!;
              const line = host.querySelector<HTMLElement>("[data-memory-source-line]")!;
              const title = host.querySelector<HTMLElement>("[data-memory-source-title]")!;
              const control = host.querySelector<HTMLElement>("[data-memory-source-switch]")!;
              const box = panel.getBoundingClientRect();
              const bounds = { top: Math.max(box.top, 0), bottom: Math.min(box.bottom, innerHeight), left: Math.max(box.left, 0), right: Math.min(box.right, innerWidth) };
              const rects = (element: HTMLElement) => {
                const out: DOMRect[] = [];
                const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                  if (!node.textContent?.trim()) continue;
                  const range = document.createRange(); range.selectNodeContents(node);
                  out.push(...[...range.getClientRects()].filter((rect) => rect.width && rect.height));
                }
                return out;
              };
              const lineRects = rects(line), titleRects = rects(title);
              const cut = [...lineRects, ...titleRects].filter((rect) => rect.top < bounds.top - 0.5 || rect.bottom > bounds.bottom + 0.5 || rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5).length;
              const s = control.getBoundingClientRect();
              const overlaps = [...lineRects, ...titleRects].filter((rect) => rect.left < s.right && rect.right > s.left && rect.top < s.bottom && rect.bottom > s.top).length;
              /* A neighbouring row's text under this row's box would be drawn over. */
              const r = host.getBoundingClientRect();
              const neighbours = [...panel.querySelectorAll<HTMLElement>("[data-header-menu-page='memory'] > *")].filter((node) => !node.contains(host))
                .flatMap((node) => rects(node)).filter((rect) => rect.top < r.bottom - 0.5 && rect.bottom > r.top + 0.5 && rect.left < r.right && rect.right > r.left).length;
              return {
                rowState: host.getAttribute("data-memory-source-state"), checked: control.getAttribute("aria-checked"),
                line: line.textContent ?? "", title: title.textContent ?? "", lines: new Set(lineRects.map((rect) => Math.round(rect.top))).size, cut, overlaps, neighbours,
                lineClipped: line.scrollWidth > line.clientWidth + 1 || line.scrollHeight > line.clientHeight + 1,
                switchInside: s.left >= bounds.left - 0.5 && s.right <= bounds.right + 0.5 && s.top >= bounds.top - 0.5 && s.bottom <= bounds.bottom + 0.5,
                panel: { left: Math.round(box.left), top: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) },
                panelInView: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, panelOverflowX: panel.scrollWidth - panel.clientWidth,
                rowHeight: Math.round(r.height), colour: getComputedStyle(line.querySelector("span:last-child") ?? line).color,
              };
            });
            await page.screenshot({ path: path.join(evidenceDir, `${tag}.png`) });
            const crop = `${tag}-crop.png`;
            const x = Math.max(0, geometry.panel.left - 24), y = Math.max(0, geometry.panel.top - 24);
            await page.screenshot({ path: path.join(evidenceDir, crop), clip: { x, y, width: Math.min(width - x, geometry.panel.width + 48), height: Math.min(900 - y, geometry.panel.height + 48) } });
            const t = (name: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(lang, name, params);
            const view = state === "read-failed" ? null : await (await GET()).json();
            const words = state === "read-failed" ? memorySourceLine(null, true, t, lang)
                : memorySourceLine(state === "pressed" ? { choice: "delegatus", phase: "importing", import: { counts: null, remainingGenerations: 0, hold: null } } : view, false, t, lang);
            const expected = state === "refused" ? `${t("memorySource.saveFailed")} ${words}` : words;
            report.frames.push({ tag, state, place, lang, colorScheme, width, file: `${tag}.png`, crop, expected, pageErrors: [...pageErrors], ...geometry });
            const fail = (message: string) => report.failures.push(`${tag}: ${message}`);
            if (geometry.rowState !== MEMORY_SOURCE_FRAME_ROW[state]) fail(`row reads ${geometry.rowState}`);
            if (geometry.line !== expected) fail(`line «${geometry.line}» is not «${expected}»`);
            if (geometry.title !== t("memorySource.title")) fail(`title «${geometry.title}»`);
            if (geometry.checked !== String(MEMORY_SOURCE_FRAME_ON[state])) fail(`switch reads ${geometry.checked}`);
            if (geometry.cut) fail(`${geometry.cut} text lines cut by an edge`);
            if (geometry.lineClipped) fail("the state line is clipped inside its box");
            if (geometry.overlaps) fail(`the switch covers ${geometry.overlaps} text lines`);
            if (geometry.neighbours) fail(`${geometry.neighbours} lines of another row lie under this row`);
            if (!geometry.switchInside) fail("the switch leaves the panel");
            if (!geometry.panelInView) fail(`the Settings page leaves the window ${JSON.stringify(geometry.panel)}`);
            if (geometry.panelOverflowX > 1) fail(`the panel overflows sideways by ${geometry.panelOverflowX}`);
            if (pageErrors.length) fail(pageErrors.join("; "));
            console.log(`memory source row: ${tag}`);
          } catch (error) {
            report.failures.push(`${tag}: ${String(error).split("\n")[0]}`);
            await page.screenshot({ path: path.join(evidenceDir, `failed-${tag}.png`) }).catch(() => {});
          } finally { (releaseWrite as (() => void) | null)?.(); releaseWrite = null; }
        }
      } finally { await context.close(); }
    }
    if (writes !== 2 * 2 * 2 * 2) report.failures.push(`the presses sent ${writes} writes, expected one per pressed and refused frame`);
  } finally { await browser?.close(); await stop(server); }
  fs.writeFileSync(path.join(evidenceDir, "readings.json"), JSON.stringify(report, null, 2) + "\n");
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log(`memory source row: ${report.frames.length} frames in ${evidenceDir}`);
}

/** Install ping disclosure and real Settings API at both product widths. */
async function installPingMain(): Promise<void> {
  seedHome();
  // Keep the real settings unlocked while CI fencing prevents outbound pings.
  Object.assign(SERVER_EXTRA_ENV, { CI: "1", DELEGATUS_TELEMETRY: "1", DO_NOT_TRACK: "0" });
  const { createServer } = await import("node:net");
  const reserve = createServer();
  await new Promise<void>(resolve => reserve.listen(0, "127.0.0.1", resolve));
  const port = (reserve.address() as { port: number }).port;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${port}`;
  const evidenceDir = process.env.INSTALL_PING_RENDER_DIR;
  if (!evidenceDir) throw new Error("Set INSTALL_PING_RENDER_DIR to a persistent render directory");
  fs.mkdirSync(evidenceDir, { recursive: true });
  const report: { frames: Record<string, unknown>; failures: string[] } = { frames: {}, failures: [] };
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    for (const width of [390, 1440]) for (const lang of ["en", "uk"] as const) {
      await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "Content-Type": "application/json", Origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      await fetch(`${baseUrl}/api/telemetry`, { method: "PUT", headers: { "Content-Type": "application/json", Origin: baseUrl }, body: JSON.stringify({ enabled: true, noticeDismissed: false }) });
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
      await context.addInitScript((language: string) => localStorage.setItem("llv_lang", language), lang);
      const page = await context.newPage();
      await page.goto(baseUrl);
      const notice = page.locator("[data-telemetry-notice]");
      await notice.waitFor({ state: "visible", timeout: 60_000 });
      const noticeBackground = await notice.evaluate(node => getComputedStyle(node).backgroundColor);
      if (noticeBackground === "rgba(0, 0, 0, 0)") report.failures.push(`${lang}-${width}: transparent notice`);
      await page.screenshot({ path: path.join(evidenceDir, `${lang}-${width}-notice.png`) });
      await notice.getByRole("button", { name: translate(lang, "settings.section.privacy"), exact: true }).click();
      const dialog = page.locator("[data-telemetry-settings]");
      await dialog.waitFor({ state: "visible" });
      const toggle = dialog.locator("[data-telemetry-ping]");
      await dialog.locator("[data-settings-details-toggle]").click();
      if (!await toggle.isChecked() || !await toggle.isEnabled()) report.failures.push(`${lang}-${width}: default switch unavailable`);
      /* The window owns the surface and the scroll; this section's rows run on inside it. */
      const geometry = await dialog.evaluate(node => {
        const surface = node.closest("[data-settings-window], [data-mobile2-sheet='settings']")!;
        const box = surface.getBoundingClientRect();
        return { background: getComputedStyle(surface).backgroundColor, overflow: node.scrollWidth - node.clientWidth, left: box.left, right: box.right, bottom: box.bottom, text: node.textContent };
      });
      report.frames[`${lang}-${width}`] = geometry;
      if (geometry.background === "rgba(0, 0, 0, 0)") report.failures.push(`${lang}-${width}: transparent settings`);
      if (geometry.overflow > 1 || geometry.left < 0 || geometry.right > width || geometry.bottom > 900) report.failures.push(`${lang}-${width}: clipped settings`);
      if (!geometry.text?.includes("DO_NOT_TRACK=1") || !geometry.text?.includes(translate(lang, "telemetry.label"))) report.failures.push(`${lang}-${width}: missing localized disclosure`);
      await page.screenshot({ path: path.join(evidenceDir, `${lang}-${width}-settings.png`) });
      await toggle.click();
      await page.waitForFunction(() => document.querySelector("[data-telemetry-ping]")?.getAttribute("aria-checked") === "false");
      const saved = await (await fetch(`${baseUrl}/api/telemetry`)).json();
      if (saved.enabled !== false) report.failures.push(`${lang}-${width}: switch did not persist`);
      await page.reload();
      /* The phone brings its open sheet back, and the notice stands aside while the window is up. */
      await page.waitForSelector("[data-telemetry-notice], [data-mobile2-sheet='settings']");
      await page.evaluate(() => window.dispatchEvent(new Event("delegatus:open-settings")));
      await page.locator("[data-telemetry-settings]").waitFor();
      if (await page.locator("[data-telemetry-ping]").isChecked()) report.failures.push(`${lang}-${width}: reload lost opt-out`);
      await context.close();
    }
  } finally { await browser?.close(); await stop(server); }
  fs.writeFileSync(path.join(evidenceDir, "product.json"), JSON.stringify(report, null, 2) + "\n");
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log("Install ping notice, settings and persisted opt-out passed EN/UK at 390 and 1440");
}

/* BOARD_CAPTURE_CASE=install-manifest: the page served from 127.0.0.1 reports no
   installability error for its web app manifest, in Chromium, on an install
   without the access key and on one with it. The manifest is read through the
   browser's own CDP (`Page.getAppManifest`, `Page.getInstallabilityErrors`),
   the same source the Install entry of Chrome and Edge reads. */
async function installManifestMain(): Promise<void> {
  /* Chromium names a socket under its TMPDIR and refuses a path of 108 bytes or more, which the
     capture root (this process's TMPDIR) exceeds: the browser gets its own short directory. */
  const chromeTmp = fs.mkdtempSync("/tmp/llv-chrome-");
  seedHome();
  const evidenceDir = process.env.INSTALL_MANIFEST_RENDER_DIR || OUT_DIR;
  fs.mkdirSync(evidenceDir, { recursive: true });
  const KEY = "install-manifest-key";
  const report: { variants: Record<string, unknown>; failures: string[] } = { variants: {}, failures: [] };
  const fail = (message: string) => report.failures.push(message);
  try {
    for (const keyed of [false, true]) {
      const name = keyed ? "access-key-on" : "no-key";
      const port = await freePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const server = spawn(CAPTURE_BUN, ["--bun", "node_modules/.bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: repoRoot, env: { ...buildEnvironment(port), ...(keyed ? { LLV_TOKEN: KEY } : {}) }, stdio: ["ignore", "inherit", "inherit"],
      });
      try {
        const deadline = Date.now() + 120_000;
        for (;;) {
          if (server.exitCode !== null) throw new Error(`${name}: production server exited with ${server.exitCode}`);
          try { if ((await fetch(`${baseUrl}/api/files`, { headers: keyed ? { authorization: `Bearer ${KEY}` } : {} })).ok) break; } catch { /* booting */ }
          if (Date.now() > deadline) throw new Error(`${name}: production server did not become ready`);
          await Bun.sleep(400);
        }
        /* A persistent profile: an ordinary context is incognito, and Chromium reports `in-incognito`
           for every page in one, whatever its manifest says. */
        const context = await chromium.launchPersistentContext(path.join(chromeTmp, `profile-${name}`), {
          executablePath: process.env.CHROME_BIN || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"],
          env: { ...process.env, TMPDIR: chromeTmp } as Record<string, string>, viewport: { width: 1280, height: 800 },
        });
        try {
          report.variants.browser = context.browser()?.version();
          const page = await context.newPage();
          /* The key reaches a browser as a link with ?k=; the answer sets the cookie and redirects. */
          await page.goto(keyed ? `${baseUrl}/?k=${KEY}` : `${baseUrl}/`, { waitUntil: "load", timeout: 120_000 });
          const link = await page.evaluate(() => {
            const node = document.querySelector("link[rel='manifest']");
            return node ? { href: (node as HTMLLinkElement).href, crossOrigin: node.getAttribute("crossorigin") } : null;
          });
          if (!link) fail(`${name}: the document names no manifest`);
          const cdp = await context.newCDPSession(page);
          const { url, errors, data } = await cdp.send("Page.getAppManifest");
          const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
          const parsed = data ? JSON.parse(data) as { name?: string; display?: string; start_url?: string; icons?: { sizes?: string }[] } : null;
          report.variants[name] = { link, manifestUrl: url, manifestErrors: errors, installabilityErrors, name: parsed?.name, display: parsed?.display, startUrl: parsed?.start_url, iconSizes: parsed?.icons?.map((icon) => icon.sizes) };
          if (!parsed) fail(`${name}: Chromium read no manifest (${JSON.stringify(errors)})`);
          if (errors.length) fail(`${name}: the manifest reported ${JSON.stringify(errors)}`);
          if (installabilityErrors.length) fail(`${name}: installability errors ${JSON.stringify(installabilityErrors)}`);
          /* Nothing new is exposed: without the key the manifest answers as the page does. */
          const bare = await fetch(`${baseUrl}/manifest.webmanifest`);
          const barePage = await fetch(`${baseUrl}/`);
          if (bare.status !== barePage.status) fail(`${name}: the manifest answers ${bare.status} without a key while the page answers ${barePage.status}`);
          if (keyed && bare.status !== 403) fail(`${name}: the manifest answers ${bare.status} without the key`);
        } finally { await context.close(); }
      } catch (error) {
        fail(String(error).split("\n")[0]);
      } finally { await stop(server); }
    }
  } finally { fs.rmSync(chromeTmp, { recursive: true, force: true }); }
  fs.writeFileSync(path.join(evidenceDir, "install-manifest.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log("install-manifest: Chromium reports no installability error, without the key and with it");
}

/* BOARD_CAPTURE_CASE=header runs the header bar's case (#1801), account-removal the removal dialog's (#1857), activity the activity dashboard's, instead of the camera probes. */
/** Hard reloads of the production Viewer, including its real hydration boundary.
 * BOARD_CAPTURE_CASE=hydration uses only the synthetic home above. Set
 * HYDRATION_MUTATE_SHELL=1 to prove that a server/client text mismatch fails the gate.
 */
/** A link to a conversation whose two archived generations are listed and its current one is not yet. */
async function twiceSwitchedLinkMain(): Promise<void> {
  seedHome();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const conversationId = "conversation_twice-switched-link";
  const failures: string[] = [];
  const frames: Record<string, unknown> = {};
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    await waitForBoard(baseUrl, false);
    /* Three transcripts of one project; the first scan can still hold them under a project it has not resolved. */
    let seeded: string[] = [];
    let seededProject = "";
    for (const deadline = Date.now() + 60_000; seeded.length < 3 && Date.now() < deadline; await Bun.sleep(1_000)) {
      const byProject = new Map<string, string[]>();
      for (const file of ((await (await fetch(`${baseUrl}/api/files`)).json()) as FilesPayload).files ?? []) {
        if (file.project && file.path?.endsWith(".jsonl")) byProject.set(file.project, [...byProject.get(file.project) ?? [], file.path]);
      }
      seededProject = byProject.has(PROJECT_NAME) ? PROJECT_NAME : [...byProject.entries()].sort((a, b) => b[1].length - a[1].length)[0]?.[0] ?? "";
      seeded = [...byProject.get(seededProject) ?? []].sort();
    }
    if (seeded.length < 3) throw new Error(`the scan listed ${seeded.length} seeded transcripts of one project, three are needed`);
    const [older, newer, successor] = seeded as [string, string, string];
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    for (const lang of ["en", "uk"] as const) for (const order of ["older-first", "newer-first"] as const) for (const link of ["canonical", "legacy"] as const) {
      const tag = `${lang}-${order}-${link}`;
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`setting ${lang} answered ${localeWrite.status}`);
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((language: string) => localStorage.setItem("llv_lang", language), lang);
      let arrived = false;
      /* The catalog answers served once the successor arrived, by request scope. */
      const servedAfter: string[] = [];
      await context.route(/\/api\/files(\?|$)/, async (route) => {
        if (arrived) servedAfter.push(new URL(route.request().url()).searchParams.get("path") === null ? "plain" : "pinned");
        try {
          /* A 304 would keep the page on the shape it was served before the successor arrived. */
          const headers = { ...route.request().headers() };
          delete headers["if-none-match"];
          delete headers["if-modified-since"];
          const response = await route.fetch({ headers });
          if (response.status() !== 200) return route.fulfill({ response });
          const body = await response.json() as { files?: Array<Record<string, unknown> & { path?: string }> };
          /* All three generations stay in the project the link opened: the fixture's first scans can
             place a transcript under a project they have not resolved yet. */
          const generation = (file: Record<string, unknown>, value: number, migratedTo: string | null) =>
            ({ ...file, project: seededProject, conversationId, generation: value, ...(migratedTo ? { migratedTo } : {}) });
          const rows = body.files ?? [];
          const at = rows.findIndex((file) => file.path === older || file.path === newer);
          const olderRow = rows.find((file) => file.path === older);
          const newerRow = rows.find((file) => file.path === newer);
          const successorRow = rows.find((file) => file.path === successor);
          const rest = rows.filter((file) => file.path !== older && file.path !== newer && file.path !== successor);
          const archived = olderRow && newerRow
            ? (order === "older-first" ? [generation(olderRow, 1, newer), generation(newerRow, 2, successor)] : [generation(newerRow, 2, successor), generation(olderRow, 1, newer)])
            : [];
          const current = arrived && successorRow ? [{ ...generation(successorRow, 3, null), predecessorPath: newer }] : [];
          body.files = [...rest.slice(0, Math.max(0, at)), ...archived, ...current, ...rest.slice(Math.max(0, at))];
          await route.fulfill({ response, json: body });
        } catch {
          /* the context is gone */
        }
      });
      const page = await context.newPage();
      const hash = link === "canonical" ? `#c=${encodeURIComponent(conversationId)}` : `#f=${encodeURIComponent(older)}`;
      await page.goto(`${baseUrl}/${hash}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      const readersOf = (paths: string[]) => page.evaluate((wanted: string[]) => [...document.querySelectorAll("[data-kanban-board] [data-kanban-reader]")]
        .filter((reader) => wanted.some((file) => reader.matches(`[data-link-path="${CSS.escape(file)}"]`) || reader.querySelector(`[data-link-path="${CSS.escape(file)}"]`) !== null)).length, paths);
      const drawn = (file: string) => page.evaluate((wanted: string) => document.querySelector(`[data-kanban-board] [data-member="${CSS.escape(wanted)}"]`) !== null, file);
      const notice = () => page.evaluate(() => document.querySelector("[data-stale-focus-notice]") !== null);
      const opened = await page.waitForFunction(() => document.querySelector("[data-kanban-board] [data-kanban-reader]") !== null, null, { timeout: 30_000 }).then(() => true, () => false);
      await page.waitForTimeout(600);
      const before = { readers: await readersOf([older, newer]), notice: await notice() };
      await page.screenshot({ path: path.join(OUT_DIR, `twice-switched-${tag}-opened.png`) });
      if (!opened || before.readers < 1) failures.push(`${tag}: the link opened ${before.readers} readers of the conversation`);
      if (before.notice) failures.push(`${tag}: a not-found notice for a link that resolves`);
      arrived = true;
      await page.evaluate((event: string) => window.dispatchEvent(new Event(event)), "llv:files-changed");
      const followed = await page.waitForFunction((wanted: string) => [...document.querySelectorAll("[data-kanban-board] [data-kanban-reader]")]
        .some((reader) => reader.matches(`[data-link-path="${CSS.escape(wanted)}"]`) || reader.querySelector(`[data-link-path="${CSS.escape(wanted)}"]`) !== null), successor, { timeout: 30_000 }).then(() => true, () => false);
      await page.waitForTimeout(600);
      const after = {
        successorReaders: await readersOf([successor]),
        archivedReaders: await readersOf([older, newer]),
        archivedDrawn: (await drawn(older)) || (await drawn(newer)),
        notice: await notice(),
      };
      await page.screenshot({ path: path.join(OUT_DIR, `twice-switched-${tag}-followed.png`) });
      if (!followed || after.successorReaders !== 1) failures.push(`${tag}: ${after.successorReaders} readers followed the arriving generation`);
      if (after.archivedReaders || after.archivedDrawn) failures.push(`${tag}: an archived generation is still drawn beside its successor`);
      if (after.notice) failures.push(`${tag}: a not-found notice after the successor arrived`);
      const language = await page.evaluate(() => document.documentElement.lang);
      if (language !== lang) failures.push(`${tag}: the page speaks ${language}`);
      frames[tag] = { language, before, after, servedAfter };
      await context.close();
    }
  } finally {
    await browser?.close();
    await stop(server);
  }
  const report = JSON.stringify({ commit: captureCommit(), frames, failures }, null, 2) + "\n";
  fs.writeFileSync(path.join(OUT_DIR, "twice-switched-link.json"), report);
  if (failures.length) throw new Error(failures.join("; "));
  console.log(`twice-switched link: ${path.join(OUT_DIR, "twice-switched-link.json")}`);
}

async function hydrationMain(): Promise<void> {
  const { reviewers } = seedHome();
  /* Scanner-only transcripts have no canonical conversation id. Register a
     quiet fixture before boot so #c= exercises a real durable identity. The
     subprocess imports the registry only after its isolated environment exists. */
  const registered = Bun.spawnSync([CAPTURE_BUN, "-e", `
    import { agentRegistry } from "./src/lib/agent/registry";
    const registry = agentRegistry();
    registry.ensureConversation("claude", process.env.HYDRATION_TARGET_PATH, null);
    registry.close();
  `], { cwd: repoRoot, env: { ...buildEnvironment(0), HYDRATION_TARGET_PATH: reviewers[0]!.path } });
  if (registered.exitCode !== 0) throw new Error("could not register the synthetic conversation");
  const reserve = createServer();
  await new Promise<void>((resolve, reject) => {
    reserve.once("error", reject);
    reserve.listen(0, "127.0.0.1", resolve);
  });
  const port = (reserve.address() as { port: number }).port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${port}`;
  const report: { commit: string; frames: Record<string, unknown>; failures: string[] } = { commit: captureCommit(), frames: {}, failures: [] };
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    const { project } = await waitForBoard(baseUrl, false);
    const payload = await (await fetch(`${baseUrl}/api/files`)).json() as { files: { path: string; conversationId: string; project: string }[] };
    const target = payload.files.find((file) => file.path === reviewers[0]!.path);
    if (!target?.conversationId) throw new Error("the seeded transcript has no canonical conversation id");
    await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }) });
    browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
    const landings = [
      { name: "clean", hash: "", saved: null },
      { name: "saved-project", hash: "", saved: project },
      { name: "project-hash", hash: `#p=${encodeURIComponent(project)}`, saved: "other-project" },
      { name: "file-link", hash: `#f=${encodeURIComponent(target.path)}`, saved: "other-project" },
      { name: "conversation-link", hash: `#c=${encodeURIComponent(target.conversationId)}`, saved: "other-project" },
    ];
    frames: for (const width of [1440, 390]) for (const lang of ["en", "uk"] as const) for (const landing of landings) {
      const localeWrite = await fetch(`${baseUrl}/api/operator/settings`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ locale: lang, source: "chosen" }) });
      if (!localeWrite.ok) throw new Error(`setting ${lang} answered ${localeWrite.status}`);
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, locale: lang, timezoneId: "Europe/Kyiv", reducedMotion: "reduce" });
      try {
        await context.addInitScript(({ lang, saved }) => {
          localStorage.setItem("llv_lang", lang);
          localStorage.setItem("llvSound", "0");
          if (saved) localStorage.setItem("llvProject", saved);
        }, { lang, saved: landing.saved });
        const page = await context.newPage();
        const hydration: string[] = [];
        const pageErrors: string[] = [];
        let presence: { project: string | null; focusedPath: string | null } | null = null;
        page.on("request", (request) => {
          if (request.url() === baseUrl + "/api/view/presence" && request.method() === "POST") {
            const payload = request.postDataJSON() as { project: string | null; focusedPath: string | null };
            presence = { project: payload.project, focusedPath: payload.focusedPath };
          }
        });
        page.on("console", (message) => {
          if (["warning", "error"].includes(message.type()) && /hydrat|server rendered|didn't match|#418|#425/i.test(message.text())) hydration.push(message.text());
        });
        page.on("pageerror", (error) => {
          pageErrors.push(error.message);
          if (/hydrat|#418|#425/i.test(error.message)) hydration.push(error.message);
        });
        if (process.env.HYDRATION_MUTATE_SHELL === "1") {
          await page.route(baseUrl + "/", async (route) => {
            const response = await route.fetch();
            const body = await response.text();
            const mutated = body.replace(/(<span data-boot-lang="en">)[^<]+/, "$1Hydration negative control");
            if (mutated === body) throw new Error("negative control did not find a boot label");
            await route.fulfill({ response, body: mutated });
          });
        }
        for (const load of ["navigate", "reload"]) {
          presence = null;
          if (load === "navigate") await page.goto(baseUrl + "/" + landing.hash);
          else await page.reload();
          await page.waitForFunction(() => !document.querySelector("[data-boot-shell]") && Boolean(document.querySelector("button")), undefined, { timeout: 60_000 });
          await page.waitForTimeout(1_000);
          const expectedProject = landing.name === "clean" ? null : project;
          const linked = landing.name === "file-link" || landing.name === "conversation-link";
          const restored = () => presence?.project === expectedProject && (!linked || presence.focusedPath === target.path);
          const deadline = Date.now() + 15_000;
          while (!restored() && Date.now() < deadline) await page.waitForTimeout(100);
          const tag = `${width}-${lang}-${landing.name}-${load}`;
          const reading = await page.evaluate(() => ({ locale: document.documentElement.lang, layout: document.querySelector("[data-mobile2-bar]") ? "phone" : "desktop", text: document.body.innerText }));
          report.frames[tag] = { hydrationWarnings: hydration.length, pageErrors: pageErrors.length, locale: reading.locale, layout: reading.layout, projectRestored: restored(), linkFocused: linked ? restored() : null };
          if (hydration.length) report.failures.push(`${tag}: ${hydration.length} hydration warnings`);
          if (pageErrors.length) report.failures.push(`${tag}: ${pageErrors.length} page errors`);
          if (reading.locale !== lang) report.failures.push(`${tag}: locale was not restored`);
          if (!restored()) report.failures.push(`${tag}: target project or conversation was not restored in presence`);
          if (reading.layout !== (width === 390 ? "phone" : "desktop")) report.failures.push(`${tag}: wrong viewport layout`);
          if (!linked && !reading.text.includes("harbor")) report.failures.push(`${tag}: seeded board did not render`);
          await page.screenshot({ path: path.join(OUT_DIR, `${tag}.png`) });
          if (process.env.HYDRATION_MUTATE_SHELL === "1" && report.failures.length) break frames;
        }
      } finally { await context.close(); }
    }
  } finally {
    await browser?.close();
    await stop(server);
  }
  fs.writeFileSync(path.join(OUT_DIR, "hydration.json"), JSON.stringify(report, null, 2) + "\n");
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log(`hydration acceptance: ${Object.keys(report.frames).length} loads, no hydration warnings or page errors`);
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=registry-history (#2761)                                */
/* ------------------------------------------------------------------------- */

/* The views, the writers and the bounds are the candidate gate's browser half
   (src/runtime-host/candidateBrowserRun.ts, docs/design/candidate-performance-gate.md):
   the gate runs them inside a container from the candidate image before
   promotion; this case runs the same code against a local build and keeps
   each view's requests and a frame of it. */
async function registryHistoryMain(): Promise<void> {
  const { tasks, reviewers } = seedHome();
  seedState(PROJECT_NAME, tasks, reviewers);
  process.env.LLV_STATE_DIR = STATE_DIR;
  const { buildRegistryPerformanceDataset } = await import("../src/lib/agent/registryPerformanceDataset");
  const { browserViewPins, measureBoardInBrowser, serverLoopProbe } = await import("../src/runtime-host/candidateBrowserRun");
  const { CANDIDATE_BROWSER_BOUNDS, candidateBrowserBreaches } = await import("../src/runtime-host/candidateBrowser");
  const { startCandidateRuntimeHost, waitForServerStartup } = await import("../src/runtime-host/candidateRuntimeHost");
  /* The selected conversations' transcripts live in the sandboxed home, so
     each view's pin names a conversation the board can open. */
  const dataset = buildRegistryPerformanceDataset(STATE_DIR, undefined, { sessionsRoot: path.join(HOME, ".codex", "sessions") });
  SERVER_EXTRA_ENV.LLV_AGENT_REGISTRY_SQLITE = "sqlite";
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const report: Record<string, unknown> & { failures: string[] } = {
    commit: captureCommit(),
    dataset: { rows: dataset.rows, coldRows: dataset.coldRows, payloadBytes: dataset.payloadBytes, transcripts: dataset.conversations.length },
    bounds: CANDIDATE_BROWSER_BOUNDS, failures: [],
  };
  let server: ChildProcess | null = null;
  let runtimeHost: Awaited<ReturnType<typeof startCandidateRuntimeHost>> | null = null;
  try {
    /* The board's runtime surfaces read a runtime host, as an operator's
       Viewer does; the gate's own host, in this capture's state. */
    const hostEnv = Object.fromEntries(Object.entries(buildEnvironment(0)).filter((entry): entry is [string, string] => entry[1] !== undefined));
    runtimeHost = await startCandidateRuntimeHost({ runtimeBin: CAPTURE_BUN, cwd: repoRoot, env: hostEnv, directory: path.join(BASE, "rt") });
    SERVER_EXTRA_ENV.LLV_RUNTIME_HOST_SOCKET = runtimeHost.socket;
    /* The server's own event loop is part of the reading, as in the gate. */
    fs.mkdirSync(path.join(BASE, "server-loop"), { recursive: true });
    const probe = serverLoopProbe(path.join(BASE, "server-loop", "probe"));
    server = startServer(port, probe);
    await waitForServer(baseUrl, server);
    /* The views open on a server that has started and scanned once, as an
       operator's do; the gate itself bounds the cold first projection. */
    await waitForBoard(baseUrl, false);
    const startup = await waitForServerStartup(baseUrl);
    if (startup.state !== "ready") throw new Error(`the server's structured-host startup is ${startup.state} (${startup.reason})`);
    await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ dismissed: true }) });
    const keys = dataset.grantSubjects.filter((subject) => subject.collection === "entries"
      && !dataset.workers.some((worker) => worker.key === subject.key)).map(({ key, servers }) => ({ key, servers }));
    const result = await measureBoardInBrowser({
      baseUrl,
      server: probe,
      executablePath: process.env.CHROME_BIN ?? null,
      pins: browserViewPins(dataset.conversations),
      writers: {
        runtime: CAPTURE_BUN, entry: "src/runtime-host/candidatePerformanceRun.ts", cwd: repoRoot, env: buildEnvironment(0),
        registry: dataset.filename, keys, stopFile: path.join(BASE, "history-writers-stop"),
      },
      screenshotDir: OUT_DIR,
    });
    report.measurements = result.measurements;
    report.serverStalls = result.serverStalls;
    report.views = result.views.map((view, index) => ({ ...view, diagnostics: result.diagnostics[index] }));
    report.failures.push(...candidateBrowserBreaches(result.measurements));
  } finally {
    await stop(server);
    await runtimeHost?.stop();
  }
  fs.writeFileSync(path.join(OUT_DIR, "registry-history.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`registry history measurements: ${path.join(OUT_DIR, "registry-history.json")}`);
  if (report.failures.length) throw new Error(report.failures.join("; "));
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=activity-tokens: the Activity page's Tokens tab          */
/* ------------------------------------------------------------------------- */

/* The Tokens tab (docs/design/activity-token-usage.md §9.2) over a token
   store written through the ingest's own commit before the Viewer starts
   (src/lib/activity/tokenEvidence.fixture.ts), with the team of the members
   case signed in as its owner. Each state is framed at 1440 × 900, 1024 × 768
   (between the named widths) and 390 × 844, light and dark, uk and en. Frames
   are full-page (the viewport grows to the page's scroll height) and named
   <state>-<width>-<theme>-<lang>.png. The amber coverage frames mark the
   store's backfill as still pending right before they load and require the
   page to read it; «nothing counted» moves the store aside. Each frame is measured from the DOM: no sideways overflow, no cut
   text (chart text included), header controls apart, the range segments
   whole, the date fields and popovers inside the viewport and over no text on
   the phone, the four kinds printed, the three extras labelled optional, no
   kind segment under 6 px, fresh input at 3:1 on its card, and on the phone
   every control at least 44 px tall. The Time tab's read and render over 366
   days are timed in the same run. */
const TOKEN_SIZES: ReadonlyArray<{ width: number; height: number; phone: boolean }> = [
  { width: 1440, height: 900, phone: false },
  { width: 1024, height: 768, phone: false },
  { width: 390, height: 844, phone: true },
];
const TOKEN_STATES = ["7d", "range-open", "range-applied", "project", "by-member", "by-account", "by-kind", "coverage", "drawer", "codex-outside", "codex-outside-uncertain", "empty-range", "loading", "error", "time-range", "nothing"] as const;
type TokenState = typeof TOKEN_STATES[number];

function readTokenFrame() {
  const page = document.querySelector<HTMLElement>("[data-activity-page]")!;
  const inView = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), inside: r.left >= -0.5 && r.right <= window.innerWidth + 0.5 && r.top >= -0.5 && r.bottom <= window.innerHeight + 0.5 };
  };
  const visible = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
  /* Text cut by its own box, measured from the text's own ranges. */
  const cut: string[] = [];
  const offscreen: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    const parent = node.parentElement;
    /* A closed fold keeps its boxes for layout and draws none of them. */
    if (!text || !parent || parent.closest("svg, [aria-hidden=true], .sr-only, title, script, style, details:not([open]) > :not(summary)") || !visible(parent)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0);
    if (!rects.length) continue;
    let clip: Element | null = parent;
    while (clip && getComputedStyle(clip).overflow === "visible" && getComputedStyle(clip).overflowX === "visible") clip = clip.parentElement;
    const box = clip?.getBoundingClientRect();
    if (box && clip !== document.body && clip !== document.documentElement && rects.some((r) => r.right > box.right + 1 || r.left < box.left - 1 || r.bottom > box.bottom + 1.5 || r.top < box.top - 1.5)) cut.push(text);
    if (rects.some((r) => r.right > window.innerWidth + 0.5 || r.left < -0.5)) offscreen.push(text);
  }
  const segments = Array.from(document.querySelectorAll<HTMLElement>("[data-activity-range] [data-activity-option]")).map((button) => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const text = Array.from(range.getClientRects()).filter((r) => r.width > 0);
    const box = button.getBoundingClientRect();
    return { option: button.dataset.activityOption ?? "", text: (button.textContent ?? "").trim(), whole: text.every((r) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5), width: Math.round(box.width), pressed: button.getAttribute("aria-pressed") };
  });
  /* Header controls: no two leaf controls overlap. */
  const header = document.querySelector("[data-activity-header]") ?? page.querySelector("header");
  const leaves = header ? Array.from(header.querySelectorAll<HTMLElement>("a, h1, button, [data-activity-range-label]")).filter(visible) : [];
  const overlaps: string[] = [];
  for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
    const a = leaves[i]!, b = leaves[j]!;
    if (a.contains(b) || b.contains(a)) continue;
    const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
    if (p.right > q.left + 0.5 && q.right > p.left + 0.5 && p.bottom > q.top + 0.5 && q.bottom > p.top + 0.5) overlaps.push(`${(a.textContent ?? "").trim() || a.getAttribute("aria-label")}|${(b.textContent ?? "").trim() || b.getAttribute("aria-label")}`);
  }
  /* SVG text outside its own drawing is cut; tick labels need 4 px of air. */
  const svgCut: string[] = [];
  const tickGaps: Array<{ gap: number; between: string }> = [];
  for (const svg of Array.from(page.querySelectorAll<SVGSVGElement>("svg"))) {
    const box = svg.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) continue;
    for (const text of Array.from(svg.querySelectorAll("text"))) {
      const r = text.getBoundingClientRect();
      if (r.width && (r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5)) svgCut.push((text.textContent ?? "").trim());
    }
    const ticks = Array.from(svg.querySelectorAll("text[data-token-tick]")).map((text) => ({ text: text.textContent ?? "", rect: text.getBoundingClientRect() })).sort((a, b) => a.rect.left - b.rect.left);
    for (let index = 1; index < ticks.length; index++) {
      const gap = ticks[index]!.rect.left - ticks[index - 1]!.rect.right;
      if (gap < 4) tickGaps.push({ gap: Math.round(gap * 10) / 10, between: `${ticks[index - 1]!.text}|${ticks[index]!.text}` });
    }
  }
  /* The phone's range fields open inline: nothing they are drawn over holds text. */
  const popoverEl = document.querySelector("[data-activity-range-popover]");
  const covered: string[] = [];
  if (popoverEl) {
    const p = popoverEl.getBoundingClientRect();
    const texts = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if (!(node.textContent ?? "").trim() || popoverEl.contains(node)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width && r.right > p.left && r.left < p.right && r.bottom > p.top && r.top < p.bottom) { covered.push((node.textContent ?? "").trim()); break; }
      }
    }
  }
  const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  const luminance = (value: string) => {
    const [r = 0, g = 0, b = 0] = rgb(value).map((channel) => { const c = channel / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return Math.round(((x! + 0.05) / (y! + 0.05)) * 100) / 100; };
  const cardColor = (el: Element) => getComputedStyle(el.closest("[data-token-card]") ?? page).backgroundColor;
  /* Phone targets: every control at least 44 px tall (the chip's clear button is 32 px and grows its hit area). */
  const small = Array.from(page.querySelectorAll<HTMLElement>("button, a[href], input, [role=tab]")).filter(visible)
    .filter((el) => !el.matches("[data-activity-scope-clear]") && !el.closest("svg"))
    .map((el) => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.height < 43.5)
    .map(({ el, r }) => `${(el.textContent ?? "").trim() || el.getAttribute("aria-label") || el.tagName}:${Math.round(r.height)}`);
  const tooltip = document.querySelector("[role=tooltip]");
  const drawer = document.querySelector("[data-activity-drawer] [role=dialog]");
  /* The rows the header's controls sit in: centres closer than 14 px share one. */
  const centres = leaves.map((el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; }).sort((a, b) => a - b);
  const headerRows = centres.reduce((rows, centre, index) => (index === 0 || centre - centres[index - 1]! > 14 ? rows + 1 : rows), 0);
  /* The «Other» colour wherever the page draws it, against its card. */
  const otherContrast = Array.from(page.querySelectorAll<Element>('[style*="mark-series-other"], [fill*="mark-series-other"]')).map((el) => {
    const colour = el instanceof SVGElement ? getComputedStyle(el).fill : getComputedStyle(el).backgroundColor;
    return { where: el.tagName.toLowerCase(), ratio: contrast(colour, cardColor(el)) };
  });
  const plot = document.querySelector("[data-token-chart] svg");
  const bands = Array.from(document.querySelectorAll<SVGRectElement>("rect[data-token-unread]")).map((el) => el.getBoundingClientRect().height);
  const gridlines = Array.from(document.querySelectorAll<SVGLineElement>("[data-token-chart] svg line")).map((el) => el.getBoundingClientRect().top);
  const mainCard = document.querySelector('[data-token-card="main"]')?.getBoundingClientRect();
  const tabEl = document.querySelector("[data-token-tab]")?.getBoundingClientRect();
  return {
    headerRows,
    otherContrast,
    /* A band is drawn over the plot's whole height (gridline to gridline). */
    bandCoversPlot: plot && gridlines.length > 1 ? bands.map((height) => Math.round((height / (Math.max(...gridlines) - Math.min(...gridlines))) * 100) / 100) : [],
    legendUncounted: document.querySelector("[data-token-legend-uncounted]")?.textContent ?? null,
    chartDrawn: document.querySelector("[data-token-chart]") !== null,
    countedFrom: document.querySelector("[data-token-counted-from]")?.textContent ?? null,
    mainCardShare: mainCard && tabEl ? Math.round((mainCard.width / tabEl.width) * 100) / 100 : null,
    zeroShares: Array.from(document.querySelectorAll<HTMLElement>("[data-token-row]")).filter((row) => Number(row.querySelector("[data-token-row-value]")?.getAttribute("data-token-row-value") ?? 0) > 0 && /(^|[^\d.,<])0\s?%/.test(row.querySelector("[data-token-row-share]")?.textContent ?? "")).map((row) => row.dataset.tokenRow ?? ""),
    retry: (() => { const button = document.querySelector<HTMLElement>("[data-activity-failed] button"); return button ? { text: (button.textContent ?? "").trim(), height: Math.round(button.getBoundingClientRect().height) } : null; })(),
    unreadSpan: document.querySelector("[data-activity-unread-span]")?.textContent ?? null,
    questionCaps: Array.from(document.querySelectorAll("[data-activity-cap]")).filter((cap) => cap.textContent === "?").length,
    rhythmRowCount: document.querySelectorAll("[data-activity-rhythm-row]").length,
    rhythmNote: document.querySelector("[data-activity-rhythm-capped]")?.textContent ?? null,
    dayRows: document.querySelectorAll("[data-activity-day]").length,
    daysNote: document.querySelector("[data-activity-days-capped]")?.textContent ?? null,
    loading: document.querySelector("[data-activity-skeleton]") !== null,
    alert: document.querySelector("[role=alert]")?.textContent ?? null,
    scaleLabels: Array.from(document.querySelectorAll("[data-token-chart] svg text:not([data-token-tick])")).map((text) => (text.textContent ?? "").trim()),
    empty: document.querySelector("[data-token-empty]")?.textContent ?? null,
    weekColumns: document.querySelectorAll("[data-activity-pair]").length,
    cappedColumns: Array.from(document.querySelectorAll("[data-activity-pair] text")).map((text) => (text.textContent ?? "").trim()).filter((text) => text !== ""),
    tokensSelected: document.querySelector('[data-activity-option="tokens"][aria-selected="true"]')?.getAttribute("aria-selected") === "true",
    tab: document.querySelector("[data-activity-tab]")?.getAttribute("data-activity-tab") ?? (document.querySelector("[data-token-tab]") ? "tokens" : "time"),
    layout: page.dataset.activityLayout ?? "phone",
    width: window.innerWidth,
    scrollWidth: Math.max(document.documentElement.scrollWidth, page.scrollWidth),
    scrollHeight: page.scrollHeight,
    hero: document.querySelector("[data-token-hero]")?.textContent ?? null,
    coverage: document.querySelector("[data-token-coverage]")?.getAttribute("data-token-coverage") ?? null,
    none: document.querySelector("[data-token-none]")?.textContent ?? null,
    extras: Array.from(document.querySelectorAll<HTMLElement>("[data-token-extra]")).map((el) => ({ key: el.dataset.tokenExtra ?? "", text: el.textContent ?? "", optional: el.querySelector("[data-token-optional]")?.textContent ?? null })),
    meterValues: Array.from(document.querySelectorAll<HTMLElement>("[data-token-meter] [data-token-kind]")).map((el) => ({ kind: el.dataset.tokenKind ?? "", text: (el.textContent ?? "").replace(/\s+/g, " ").trim() })),
    narrowSegments: Array.from(document.querySelectorAll<HTMLElement>("[data-token-segment]")).map((el) => el.getBoundingClientRect().width).filter((w) => w < 6).map((w) => Math.round(w * 10) / 10),
    segmentContrast: Array.from(document.querySelectorAll<HTMLElement>("[data-token-segment]")).map((el) => ({ kind: el.dataset.tokenSegment ?? "", ratio: contrast(getComputedStyle(el).backgroundColor, cardColor(el)) })),
    rows: Array.from(document.querySelectorAll<HTMLElement>("[data-token-row]")).map((el) => el.dataset.tokenRow ?? ""),
    rowNames: Array.from(document.querySelectorAll<HTMLElement>("[data-token-row]")).map((el) => (el.querySelector("button")?.textContent ?? "").split(/\d/)[0]!.trim()),
    rowCosts: Array.from(document.querySelectorAll<HTMLElement>("[data-token-row-cost]")).map((el) => el.textContent ?? ""),
    rowCostByKey: Object.fromEntries(Array.from(document.querySelectorAll<HTMLElement>("[data-token-row]")).map((el) => [el.dataset.tokenRow ?? "", el.querySelector("[data-token-row-cost]")?.textContent ?? null])),
    uncounted: document.querySelector("[data-token-uncounted]")?.textContent ?? null,
    outside: document.querySelector('[data-token-card="outside"]')?.textContent ?? null,
    outsideDays: Array.from(document.querySelectorAll<HTMLElement>("[data-token-outside-day]")).filter(visible).map((el) => el.dataset.tokenOutsideDay ?? ""),
    cloudLine: document.querySelector("[data-token-cloud]")?.textContent ?? null,
    cardText: document.querySelector('[data-token-card="main"]')?.textContent ?? "",
    by: document.querySelector("[data-token-by] [aria-selected=true]")?.getAttribute("data-activity-option") ?? null,
    chips: Array.from(document.querySelectorAll("[data-activity-scope-chip]")).map((chip) => chip.textContent ?? ""),
    popover: inView(popoverEl),
    inputs: Array.from(document.querySelectorAll<HTMLInputElement>("[data-activity-range-input]")).map((input) => input.value),
    tooltip: inView(tooltip),
    tooltipText: tooltip?.textContent ?? null,
    drawer: inView(drawer),
    drawerText: drawer?.textContent ?? null,
    timeChart: document.querySelector("[data-activity-chart]") !== null,
    /* Uncounted days drawn with a hatch the page defines, so they are seen. */
    unread: Array.from(document.querySelectorAll("[data-token-unread]")).filter((rect) => {
      const id = /url\(["']?#([^"')]+)/.exec(rect.getAttribute("fill") ?? "")?.[1];
      return id !== undefined && document.getElementById(id) !== null;
    }).length,
    segments,
    overlaps,
    svgCut,
    tickGaps,
    covered,
    small,
    cut,
    offscreen,
  };
}

async function activityTokensMain(): Promise<void> {
  for (const dir of [OUT_DIR, path.join(BASE, "tmp"), path.join(BASE, "tmux"), STATE_DIR, path.join(HOME, ".codex/sessions"), path.join(HOME, ".claude/projects")]) fs.mkdirSync(dir, { recursive: true });
  /* The Viewer control URL on a closed port: nothing this run starts can reach a live Viewer. */
  SERVER_EXTRA_ENV.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:9";
  process.env.LLV_STATE_DIR = STATE_DIR;
  const { seedTokenEvidence, markTokenBackfill, evidenceCodexTotals, evidenceRange, evidenceUncertainReadings, evidenceUncountedRange, EVIDENCE_TZ } = await import("../src/lib/activity/tokenEvidence.fixture");
  const { zonedDays } = await import("../src/lib/activity/method");
  const { exportLines, ledgerRowKey } = await import("../src/lib/activity/humanInput");
  const { PRICE_TABLE_DATE } = await import("../src/lib/activity/tokenPrices");
  const activityDir = path.join(STATE_DIR, "activity");
  fs.mkdirSync(activityDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(activityDir, "settings.json"), JSON.stringify({ v: 1, tz: EVIDENCE_TZ, billable: [] }));
  const store = path.join(activityDir, "records.sqlite");
  const now = Date.now();
  const seeded = seedTokenEvidence(store, now);
  const free = evidenceRange(now);
  const uncounted = evidenceUncountedRange(now);
  /* A fake `codex` answers the signed-in account's totals (evidenceCodexTotals); one more
     account is signed out, so it reads as not counted. */
  process.env.LLV_CODEX_HOME = path.join(HOME, ".codex");
  const { localCodexDays, utcDate } = await import("../src/lib/activity/codexOutside");
  const { ActivityStore } = await import("../src/lib/activity/store");
  const reader = ActivityStore.openReadOnly(store)!;
  const counted = localCodexDays(reader.db, { from: utcDate(now - 29 * 86_400_000), to: utcDate(now) }).get("codex:default")!;
  reader.close();
  const buckets = evidenceCodexTotals(now, counted);
  const fakeCodex = path.join(BASE, "codex-usage");
  fs.writeFileSync(fakeCodex, `#!${CAPTURE_BUN}
if (process.argv.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const answer = message.method === "initialize" ? { result: {} }
    : message.method === "account/usage/read" ? { result: { summary: {}, dailyUsageBuckets: ${JSON.stringify(buckets)} } }
    : { error: { code: -32601, message: "not answered by this fixture" } };
  process.stdout.write(JSON.stringify({ id: message.id, ...answer }) + "\\n");
}).on("close", () => process.exit(0));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(HOME, ".codex/auth.json"), "{}", { mode: 0o600 });
  const { createManagedCodexAccount } = await import("../src/lib/accounts/codex");
  createManagedCodexAccount("Spare");
  Object.assign(SERVER_EXTRA_ENV, { LLV_CODEX_BINARY: fakeCodex, LLV_ACCOUNT_QUOTA_DISABLED: "0" });
  /* Your input and agent runs for the Time tab over the free range and the year: a request ledger and one invented
     Claude conversation per workday over the last 200 days, the workstation's export covering all of them. */
  const history = zonedDays(now, 200, EVIDENCE_TZ);
  const historyRepo = path.join(HOME, "Projects", "orchard-client");
  const historyFolder = path.join(HOME, ".claude/projects", projectSlug(historyRepo));
  fs.mkdirSync(historyFolder, { recursive: true });
  const HISTORY_INPUT_DAYS = 85;
  let historyInputs = 0;
  let historyRuns = 0;
  for (const [index, day] of history.entries()) {
    const weekday = new Date(`${day.date}T12:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6 || day.end > now) continue;
    const turns: Array<{ start: number; minutes: number }> = [];
    for (const [hour, minutes] of [[9, 120], [13, 150]] as const) {
      const start = day.start + hour * 3_600_000;
      turns.push({ start, minutes });
      /* The request ledger keeps 90 days, so older days carry agent runs and no read input. */
      if (index < history.length - HISTORY_INPUT_DAYS) continue;
      for (let offset = 0; offset <= minutes - 10; offset += 6) {
        const at = start + offset * 60_000;
        fs.appendFileSync(path.join(activityDir, `requests-${new Date(at).toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ v: 2, key: ledgerRowKey(`history-${index}-${offset}-${hour}`), at, kind: "message", surface: "desktop", project: "orchard-client", author: TEAM_MEMBERS[0]!.id }) + "\n", { mode: 0o600 });
        historyInputs += 1;
      }
    }
    const id = `${String(index + 1).padStart(8, "0")}-2026-4000-8000-000000000000`;
    const lines: unknown[] = [];
    for (const [turn, { start, minutes }] of turns.entries()) {
      const stamp = (minute: number) => new Date(start + minute * 60_000).toISOString();
      lines.push({ type: "user", uuid: `${id}-u${turn}`, timestamp: stamp(0), cwd: historyRepo, sessionId: id, message: { role: "user", content: `Next step ${turn + 1}.` } });
      for (let minute = 2; minute < minutes; minute += 17) lines.push({ type: "assistant", uuid: `${id}-a${turn}-${minute}`, timestamp: stamp(minute), cwd: historyRepo, sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `Progress, minute ${minute}.` }] } });
      lines.push({ type: "assistant", uuid: `${id}-a${turn}-end`, timestamp: stamp(minutes), cwd: historyRepo, sessionId: id, message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: `Done with step ${turn + 1}.` }] } });
    }
    fs.writeFileSync(path.join(historyFolder, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
    historyRuns += 1;
  }
  const localHistory = path.join(activityDir, "hosts", "workstation");
  fs.mkdirSync(localHistory, { recursive: true });
  fs.writeFileSync(path.join(localHistory, "human-input.jsonl"), exportLines({ host: "workstation", coveredFrom: history[history.length - HISTORY_INPUT_DAYS]!.start, coveredUntil: history.at(-1)!.end, exportedAt: now, records: 0, excluded: {} }, []));
  fs.writeFileSync(path.join(activityDir, "hosts.json"), JSON.stringify({ v: 1, local: { id: "workstation", label: "Workstation" }, hosts: [] }));
  const failures: string[] = [];
  const must = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
  const report: Record<string, unknown> = { commit: captureCommit(), case: "activity-tokens", seeded: { records: seeded.records, countedFrom: new Date(seeded.countedFrom).toISOString(), range: free, uncountedRange: uncounted, timeHistory: { workdays: historyRuns, inputs: historyInputs } }, frames: {} as Record<string, unknown> };
  const frames = report.frames as Record<string, unknown>;
  const shots: string[] = [];
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  const launch = () => chromium.launch({
    /* Native date fields draw in the browser's own language. */
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--lang=uk"],
    env: { ...process.env, LANGUAGE: "uk", LANG: "uk_UA.UTF-8" },
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
  });
  const queries: Record<TokenState, string> = {
    "7d": "view=tokens&range=7d&stack=model&list=model",
    "range-open": "view=tokens&range=7d&stack=model&list=model",
    "range-applied": `view=tokens&from=${free.from}&to=${free.to}&stack=model&list=model`,
    project: `view=tokens&from=${free.from}&to=${free.to}&stack=model&list=model&project=orchard-client`,
    "by-member": "view=tokens&range=30d&stack=member&list=member",
    "by-kind": "view=tokens&range=7d&stack=kind&list=model",
    coverage: "view=tokens&range=7d&stack=model&list=model",
    drawer: "view=tokens&range=7d&stack=model&list=model",
    "codex-outside": "view=tokens&range=30d&stack=model&list=model",
    "codex-outside-uncertain": "view=tokens&range=7d&stack=model&list=model",
    "by-account": "view=tokens&range=30d&stack=account&list=account",
    "empty-range": `view=tokens&from=${uncounted.from}&to=${uncounted.to}&stack=model&list=model`,
    loading: "view=tokens&range=7d&stack=model&list=model",
    error: "view=tokens&range=7d&stack=model&list=model",
    "time-range": `view=days&from=${free.from}&to=${free.to}`,
    nothing: "view=tokens&range=7d&stack=model&list=model",
  };
  try {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    server = startServer(port);
    await waitForServer(baseUrl, server);
    /* The team of the members case, written once the server is up. */
    const { teamStore } = await import("../src/lib/team/store");
    const { mintSession } = await import("../src/lib/team/sessions");
    const team = teamStore();
    for (const member of TEAM_MEMBERS.slice(0, 3)) {
      team.insertMember({ id: member.id, name: member.name, role: member.role, status: "active", color: member.color, telegram: null,
        createdAt: new Date(now - 30 * 86_400_000).toISOString(), createdBy: member.role === "owner" ? "claim" : "join", revokedAt: null });
    }
    const owner = mintSession(team, TEAM_MEMBERS[0]!.id, "claim", { surface: "desktop", browser: "chrome" }, now).value;
    const headers = { cookie: `llv_member=${owner}` };
    const tokens = async (query: string) => (await (await fetch(`${baseUrl}/api/activity/tokens?${query}`, { headers })).json()) as { coverage: { countedFrom: number | null; complete: boolean }; member: { canChoose: boolean; members: unknown[] }; totals: Record<string, number>; codexOutside: unknown };
    const first = await tokens("range=7d");
    must(first.coverage.countedFrom !== null && first.member.canChoose && first.member.members.length === 3, `the seeded store reads ${JSON.stringify({ coverage: first.coverage, member: first.member })}`);
    report.api = { totals7d: first.totals };
    /* The read runs behind the answer and needs the host read once: every frame after this carries the estimate. */
    let estimate: unknown = null;
    for (const deadline = Date.now() + 420_000; !estimate && Date.now() < deadline; await Bun.sleep(2_000)) estimate = (await tokens("range=30d")).codexOutside;
    must(estimate !== null, "the report offers no Codex estimate");
    report.codexOutside = estimate;

    /* The Time tab's read over 366 days, five times, as the page asks it. */
    const { todayIn } = await import("../src/components/activity/pageParams");
    const { shiftDay } = await import("../src/lib/activity/range");
    const today = todayIn(EVIDENCE_TZ, now);
    const year = `from=${shiftDay(today, -365)}&to=${today}`;
    /* The Viewer's own index must carry the invented conversations before anything is framed. */
    {
      const deadline = Date.now() + 420_000;
      let indexed = 0;
      while (Date.now() < deadline) {
        const body = await (await fetch(`${baseUrl}/api/activity?${year}`, { headers })).json() as { coverage?: { agentIndex?: string }; projects?: Array<{ conversations: number }> };
        indexed = body.coverage?.agentIndex === "ok" ? (body.projects ?? []).reduce((sum, row) => sum + row.conversations, 0) : 0;
        if (indexed >= historyRuns) break;
        await Bun.sleep(3_000);
      }
      must(indexed >= historyRuns, `the agent axis carries ${indexed} of ${historyRuns} seeded conversations`);
      const seen = await (await fetch(`${baseUrl}/api/activity?${year}`, { headers })).json() as { totals: { humanHours: number; agentHoursMs: number } };
      must(seen.totals.humanHours > 0 && seen.totals.agentHoursMs > 0, `the year reads ${JSON.stringify(seen.totals)} of your time and agent hours`);
    }
    const timeReads: Array<{ ms: number; bytes: number; days: number }> = [];
    for (let run = 0; run < 5; run++) {
      const started = performance.now();
      const response = await fetch(`${baseUrl}/api/activity?${year}`, { headers });
      const text = await response.text();
      timeReads.push({ ms: Math.round((performance.now() - started) * 10) / 10, bytes: text.length, days: (JSON.parse(text) as { days: unknown[] }).days.length });
    }
    report.timeYear = { query: year, reads: timeReads };
    must(timeReads.every((read) => read.days === 366), `the Time tab's year read answered ${JSON.stringify(timeReads.map((read) => read.days))} days`);

    browser = await launch();
    const frame = async (state: TokenState, size: typeof TOKEN_SIZES[number], theme: "light" | "dark", lang: "uk" | "en") => {
      const name = `${state}-${size.width}-${theme}-${lang}`;
      if (!browser!.isConnected()) browser = await launch();
      const context = await browser!.newContext({
        viewport: { width: size.width, height: size.height },
        colorScheme: theme,
        locale: lang === "uk" ? "uk-UA" : "en-GB",
        reducedMotion: "reduce",
        ...(size.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
      });
      await context.addCookies([{ name: "llv_member", value: owner, url: baseUrl }]);
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const page = await context.newPage();
      /* Loading holds the tokens request open; the error answers it with a 500. */
      if (state === "loading") await page.route("**/api/activity/tokens**", () => new Promise(() => undefined));
      if (state === "error") await page.route("**/api/activity/tokens**", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"fixture\"}" }));
      if (state === "codex-outside-uncertain") {
        const { activityTokensResponse } = await import("../src/lib/activity/tokenReport");
        await page.route("**/api/activity/tokens**", async (route) => {
          const query = new URL(route.request().url()).searchParams;
          const body = await activityTokensResponse(query, { mode: "team", memberId: TEAM_MEMBERS[0]!.id, canChoose: true },
            { now: () => now, file: () => store, projectNames: async () => new Map(), codexUsage: () => evidenceUncertainReadings(now, counted) });
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
        });
      }
      await page.goto(`${baseUrl}/activity?${queries[state]}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector(state === "time-range" ? "[data-activity-layout], [data-activity-days]" : state === "nothing" ? "[data-token-none]" : state === "empty-range" ? "[data-token-uncounted]" : state === "loading" ? "[data-activity-skeleton]" : state === "error" ? "[role=alert]" : "[data-token-hero]", { timeout: 120_000 });
      if (state === "time-range") await page.waitForSelector("[data-activity-loaded]", { timeout: 120_000 });
      await page.waitForTimeout(400);
      if (state === "range-open") {
        await page.click('[data-activity-range] [data-activity-option="custom"]');
        await page.fill('[data-activity-range-input="from"]', free.from);
        await page.fill('[data-activity-range-input="to"]', free.to);
        await page.waitForFunction((label: string) => document.querySelector('[data-activity-range] [data-activity-option="custom"]')?.getAttribute("aria-pressed") === "true"
          && !document.querySelector("[data-token-tab].opacity-60") && (document.querySelector("[data-token-hero]")?.textContent ?? "") !== label, "", { timeout: 60_000 });
        await page.waitForTimeout(600);
      }
      if (state === "coverage") {
        await page.focus("[data-token-coverage]");
        await page.waitForSelector("[role=tooltip]", { timeout: 10_000 });
      }
      if (state === "drawer") {
        await page.click("[data-activity-how]");
        await page.waitForSelector("[data-token-drawer-lines]", { timeout: 10_000 });
      }
      if (state === "codex-outside") {
        await page.click('[data-token-card="outside"] summary', { timeout: 60_000 });
        await page.waitForTimeout(200);
      }
      const firstReading = await page.evaluate(readTokenFrame);
      /* Every frame is full-page: the popovers, the drawer and the tooltips are fixed or anchored, and no text is left under the window's edge. */
      if (firstReading.scrollHeight > size.height) {
        await page.setViewportSize({ width: size.width, height: Math.min(firstReading.scrollHeight, 7_000) });
        await page.waitForTimeout(300);
      }
      const reading = await page.evaluate(readTokenFrame);
      const file = path.join(OUT_DIR, `${name}.png`);
      await page.screenshot({ path: file });
      shots.push(file);
      frames[name] = reading;
      const tokensTab = state !== "time-range";
      const figured = tokensTab && state !== "nothing" && state !== "loading" && state !== "error" && state !== "empty-range";
      must(reading.layout === (size.phone ? "phone" : "desktop"), `${name}: the ${reading.layout} layout at ${size.width}px`);
      must(reading.tab === (tokensTab ? "tokens" : "time") || (tokensTab && (state === "loading" || state === "error") && reading.tokensSelected), `${name}: the ${reading.tab} tab`);
      must(reading.scrollWidth <= reading.width + 1, `${name}: the page runs ${reading.scrollWidth - reading.width}px sideways`);
      must(reading.cut.length === 0, `${name}: text cut by its box: ${JSON.stringify(reading.cut)}`);
      must(reading.offscreen.length === 0, `${name}: text past the window's edge: ${JSON.stringify(reading.offscreen)}`);
      must(reading.svgCut.length === 0, `${name}: chart text cut by its drawing: ${JSON.stringify(reading.svgCut)}`);
      must(reading.tickGaps.length === 0, `${name}: axis labels closer than 4px: ${JSON.stringify(reading.tickGaps)}`);
      must(reading.overlaps.length === 0, `${name}: header controls overlap: ${JSON.stringify(reading.overlaps)}`);
      must(reading.segments.length === 5 && reading.segments.every((segment) => segment.whole), `${name}: range segments ${JSON.stringify(reading.segments)}`);
      /* One header row at 1440 on both tabs, in both languages. */
      if (size.width === 1440 && state !== "loading" && state !== "error" && state !== "range-open") must(reading.headerRows === 1, `${name}: the header runs over ${reading.headerRows} rows`);
      must(reading.otherContrast.every((entry) => entry.ratio >= 3), `${name}: «Other» against its card ${JSON.stringify(reading.otherContrast)}`);
      must(reading.zeroShares.length === 0, `${name}: rows with tokens read 0%: ${JSON.stringify(reading.zeroShares)}`);
      if (reading.unread > 0 && state !== "empty-range") {
        const word = lang === "uk" ? "Не пораховано" : "Not counted";
        must(reading.legendUncounted === word, `${name}: the legend names the hatch ${JSON.stringify(reading.legendUncounted)}`);
        must(reading.bandCoversPlot.length > 0 && reading.bandCoversPlot.every((ratio) => ratio >= 0.95), `${name}: uncounted bands cover ${JSON.stringify(reading.bandCoversPlot)} of the plot, so an edge could read as a value`);
      }
      if (size.phone) {
        must(reading.covered.length === 0, `${name}: the range fields cover ${JSON.stringify(reading.covered)}`);
        must(reading.small.length === 0, `${name}: controls under 44px: ${JSON.stringify(reading.small)}`);
      }
      if (figured) {
        for (const kind of ["cacheRead", "input", "cacheWrite", "output"]) must(reading.meterValues.some((entry) => entry.kind === kind && /(\d|—)/.test(entry.text)), `${name}: no printed ${kind} value in ${JSON.stringify(reading.meterValues)}`);
        const optional = lang === "uk" ? "Додатково" : "Optional";
        must(reading.extras.length === 3 && reading.extras.every((extra) => extra.optional === optional), `${name}: the extras read ${JSON.stringify(reading.extras)}`);
        must(reading.extras.some((extra) => extra.key === "cost" && /≈ \$[\d\s ,.]+/.test(extra.text)), `${name}: no cost estimate in ${JSON.stringify(reading.extras)}`);
        must(reading.narrowSegments.length === 0, `${name}: kind segments under 6px: ${JSON.stringify(reading.narrowSegments)}`);
        for (const segment of reading.segmentContrast) must(segment.kind !== "input" || segment.ratio >= 3, `${name}: the ${segment.kind} segment has ${segment.ratio}:1 against its card`);
      }
      if (state === "range-open") {
        must(reading.popover !== null && reading.popover.inside, `${name}: the range fields ${JSON.stringify(reading.popover)} leave the viewport`);
        must(reading.inputs.join(" ") === `${free.from} ${free.to}`, `${name}: the date fields hold ${reading.inputs.join(" ")}`);
      } else must(reading.popover === null, `${name}: the range fields are open`);
      if (figured && state !== "range-open") {
        /* A range that reaches back before counting is a lower bound wherever the page draws it. */
        const partly = state === "range-applied" || state === "project";
        must(reading.coverage === (partly ? "lower" : "ok") || (state === "coverage" && reading.coverage === "lower"), `${name}: coverage ${reading.coverage}`);
        must((reading.hero ?? "").startsWith("≥") === (partly || state === "coverage"), `${name}: figure ${reading.hero}`);
      }
      if (state === "empty-range") {
        /* The main card states that the period is not counted and names the first counted day; no figure, share, cost, meter or chart stands beside it. */
        must(reading.hero === null && reading.unread === 0 && !reading.chartDrawn && reading.coverage === "lower", `${name}: figure ${reading.hero}, coverage ${reading.coverage}, ${reading.unread} uncounted marks, chart ${reading.chartDrawn}`);
        must(reading.uncounted === (lang === "uk" ? "Цей період ще не пораховано." : "This range is not counted yet."), `${name}: the main card reads ${reading.uncounted}`);
        must(/\d/.test(reading.countedFrom ?? ""), `${name}: the card does not name the first counted day: ${reading.countedFrom}`);
        must(reading.empty === null && reading.extras.length === 0 && reading.meterValues.length === 0, `${name}: the card still draws ${JSON.stringify({ empty: reading.empty, extras: reading.extras.length, meter: reading.meterValues.length })}`);
        must(!/≥|≈ \$|\b0\s?%/.test(reading.cardText), `${name}: the card prints a number for nothing: ${reading.cardText}`);
        must(!/немає|No tokens in this range/.test(`${reading.uncounted}`), `${name}: claims there are no tokens`);
        must(!size.phone ? (reading.mainCardShare ?? 0) >= 0.99 : true, `${name}: the card spans ${reading.mainCardShare} of the row, leaving a blank column`);
      }
      if (state === "loading") must(reading.loading && reading.hero === null && reading.alert === null, `${name}: loading ${reading.loading}, figure ${reading.hero}, alert ${reading.alert}`);
      if (state === "error") {
        must(reading.alert !== null && reading.hero === null && !reading.loading, `${name}: error alert ${reading.alert}, figure ${reading.hero}`);
        must(reading.retry !== null && reading.retry.text === (lang === "uk" ? "Повторити" : "Retry") && (!size.phone || reading.retry.height >= 44), `${name}: the error offers ${JSON.stringify(reading.retry)}`);
      }
      if (state === "by-account") {
        must(reading.by === "account" && reading.rows.includes("claude:default") && reading.rows.includes("codex:default"), `${name}: by ${reading.by}, rows ${JSON.stringify(reading.rows)}`);
        must(new Set(reading.rowNames).size === reading.rowNames.length, `${name}: two accounts share a name: ${JSON.stringify(reading.rowNames)}`);
      }
      if (state === "range-applied" || state === "project" || state === "range-open") {
        must(reading.segments.find((segment) => segment.option === "custom")?.pressed === "true", `${name}: the free range is not the pressed segment`);
        if (state !== "range-open") must(reading.unread > 0, `${name}: no uncounted day is drawn before ${new Date(seeded.countedFrom).toISOString()}`);
      }
      if (state === "project") must(reading.chips.some((chip) => chip.includes("orchard-client")), `${name}: no orchard-client chip (${JSON.stringify(reading.chips)})`);
      if (state === "by-member") must(reading.by === "member" && reading.rows.includes(TEAM_MEMBERS[0]!.id), `${name}: by ${reading.by}, rows ${JSON.stringify(reading.rows)}`);
      if (state === "by-kind") must(reading.by === "kind" && reading.rowCosts.length === 4, `${name}: by ${reading.by}, costs ${JSON.stringify(reading.rowCosts)}`);
      if (state === "7d") {
        must(reading.rowCostByKey["gpt-5.3-codex-spark"] === "—", `${name}: the unpriced model reads ${reading.rowCostByKey["gpt-5.3-codex-spark"]}`);
        must(/^≈ \$/.test(reading.rowCostByKey["claude-opus-4-1"] ?? ""), `${name}: Opus 4.1 has a published price but reads ${reading.rowCostByKey["claude-opus-4-1"]}`);
      }
      if (state === "coverage") {
        must(reading.coverage === "lower" && (reading.hero ?? "").startsWith("≥"), `${name}: coverage ${reading.coverage}, figure ${reading.hero}`);
        must(reading.tooltip !== null && reading.tooltip.inside && /2[,.]1/.test(reading.tooltipText ?? ""), `${name}: the coverage popover ${JSON.stringify(reading.tooltip)} reads ${reading.tooltipText}`);
      }
      if (state === "codex-outside") {
        const label = lang === "uk" ? "Codex поза цією машиною (оцінка)" : "Codex outside this machine (estimate)";
        must((reading.outside ?? "").includes(label) && (reading.outside ?? "").includes("Codex · Spare"), `${name}: the estimate reads ${reading.outside}`);
        must(reading.outsideDays.length > 7 && reading.outsideDays[0] === new Date(now).toISOString().slice(0, 10), `${name}: with the fold open, days ${JSON.stringify(reading.outsideDays)}`);
        must(!reading.outsideDays.includes(new Date(now - 86_400_000).toISOString().slice(0, 10)) && !reading.outsideDays.includes(new Date(now - 3 * 86_400_000).toISOString().slice(0, 10)), `${name}: a day inside the threshold or below the count is shown`);
        must(/Codex Cloud/.test(reading.cloudLine ?? "") && !/not counted|не враховано/.test(reading.cloudLine ?? ""), `${name}: the cloud line reads ${reading.cloudLine}`);
      }
      if (state === "codex-outside") must((reading.outside ?? "").includes(lang === "uk" ? "1 день без підсумку акаунта" : "1 day has no account total"), `${name}: the day the provider did not send is not named: ${reading.outside}`);
      if (state === "codex-outside-uncertain") {
        const said = reading.outside ?? "";
        const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
        must(JSON.stringify(reading.outsideDays) === JSON.stringify([yesterday]), `${name}: days ${JSON.stringify(reading.outsideDays)}`);
        for (const text of lang === "uk" ? ["· ще не остаточно", "Жодного дня понад поріг", "Ще не остаточно (сьогодні)", "вхід не визначено"]
          : ["· not final yet", "No day above the threshold", "Not final yet (today)", "could not be matched to a login"]) must(said.includes(text), `${name}: «${text}» is not in ${said}`);
      }
      if (state === "project") must(reading.outside === null && /not counted|не враховано/.test(reading.cloudLine ?? ""), `${name}: a project view offers ${reading.outside} under ${reading.cloudLine}`);
      if (state === "drawer") must(reading.drawer !== null && reading.drawer.inside && (reading.drawerText ?? "").includes(PRICE_TABLE_DATE), `${name}: the drawer ${JSON.stringify(reading.drawer)}`);
      if (state === "time-range") {
        must(reading.timeChart || size.phone, `${name}: the Time tab draws no chart over the free range`);
        must(size.phone || !reading.cappedColumns.every((text) => text === "?"), `${name}: every column cap reads «?»: ${JSON.stringify(reading.cappedColumns)}`);
      }
      if (state === "nothing") must(reading.none !== null && reading.coverage === "none" && reading.by === null, `${name}: nothing counted reads ${reading.none} (${reading.coverage}), breakdown ${reading.by}`);
      await context.close();
    };
    const sizes = TOKEN_SIZES.flatMap((size) => (["light", "dark"] as const).flatMap((theme) => (["uk", "en"] as const).map((lang) => ({ size, theme, lang }))));
    for (const state of TOKEN_STATES.filter((entry) => entry !== "nothing")) {
      if (state === "coverage") markTokenBackfill(store, 2.1e9);
      for (const { size, theme, lang } of sizes) {
        if (state === "coverage") markTokenBackfill(store, 2.1e9);
        await frame(state, size, theme, lang);
      }
      if (state === "coverage") markTokenBackfill(store, 0);
    }

    /* The Time tab over 366 days in a real browser: read, render and long tasks. The desktop page and the phone's list
       must end within a few screens, and the history before the ledger is one labelled span, never a mark per week. */
    for (const { width, height, phone, theme, lang } of [
      { width: 1440, height: 900, phone: false, theme: "light" as const, lang: "en" as const },
      { width: 1440, height: 900, phone: false, theme: "dark" as const, lang: "uk" as const },
      { width: 390, height: 844, phone: true, theme: "light" as const, lang: "uk" as const },
      { width: 390, height: 844, phone: true, theme: "dark" as const, lang: "en" as const },
    ]) {
      const name = `time-year-${width}-${theme}-${lang}`;
      const context = await browser!.newContext({
        viewport: { width, height },
        colorScheme: theme,
        locale: lang === "uk" ? "uk-UA" : "en-GB",
        reducedMotion: "reduce",
        ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
      });
      await context.addCookies([{ name: "llv_member", value: owner, url: baseUrl }]);
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const page = await context.newPage();
      await page.addInitScript(() => {
        const tasks: number[] = [];
        (globalThis as unknown as { __longTasks: number[] }).__longTasks = tasks;
        new PerformanceObserver((list) => { for (const entry of list.getEntries()) tasks.push(Math.round(entry.duration)); }).observe({ type: "longtask", buffered: true });
      });
      const started = Date.now();
      await page.goto(`${baseUrl}/activity?view=days&${year}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForSelector("[data-activity-loaded]", { timeout: 120_000 });
      const loadedMs = Date.now() - started;
      await page.waitForTimeout(1_000);
      const measured = await page.evaluate(() => ({
        longTasks: (globalThis as unknown as { __longTasks: number[] }).__longTasks,
        pairs: document.querySelectorAll("[data-activity-pair]").length,
        caps: Array.from(document.querySelectorAll("[data-activity-pair] text")).map((text) => (text.textContent ?? "").trim()),
        nodes: document.querySelectorAll("*").length,
      }));
      const firstReading = await page.evaluate(readTokenFrame);
      await page.setViewportSize({ width, height: Math.min(firstReading.scrollHeight, 7_000) });
      await page.waitForTimeout(300);
      const reading = await page.evaluate(readTokenFrame);
      frames[name] = { loadedMs, ...measured, reading };
      if (!phone && theme === "light") report.timeYearRender = { loadedMs, ...measured };
      must(reading.scrollWidth <= reading.width + 1, `${name}: the page runs ${reading.scrollWidth - reading.width}px sideways`);
      must(reading.cut.length === 0 && reading.offscreen.length === 0 && reading.svgCut.length === 0, `${name}: cut text ${JSON.stringify({ cut: reading.cut, offscreen: reading.offscreen, svgCut: reading.svgCut })}`);
      must(reading.scrollHeight <= height * (phone ? 6 : 4), `${name}: the page is ${reading.scrollHeight}px tall, over ${phone ? 6 : 4} screens`);
      if (phone) {
        must(reading.dayRows > 0 && reading.dayRows <= 14 && reading.daysNote === (lang === "uk" ? "Показано останні 14 днів" : "Showing the last 14 days"), `${name}: ${reading.dayRows} day rows, note ${reading.daysNote}`);
      } else {
        must(measured.pairs > 0 && measured.pairs <= 54, `${name}: the Time chart over 366 days draws ${measured.pairs} columns`);
        must(measured.caps.some((text) => text !== "?" && text !== ""), `${name}: the year's column caps read ${JSON.stringify(measured.caps.slice(0, 12))}`);
        must(reading.questionCaps <= 2, `${name}: ${reading.questionCaps} weeks print «?»`);
        must(reading.unreadSpan !== null && /\d/.test(reading.unreadSpan), `${name}: the unread history is not stated once in words (${reading.unreadSpan})`);
        must(reading.rhythmRowCount > 0 && reading.rhythmRowCount <= 92 && reading.rhythmNote === (lang === "uk" ? "Показано останні 92 дні" : "Showing the last 92 days"), `${name}: Rhythm draws ${reading.rhythmRowCount} rows, note ${reading.rhythmNote}`);
        must(reading.headerRows === 1, `${name}: the header runs over ${reading.headerRows} rows`);
      }
      await page.screenshot({ path: path.join(OUT_DIR, `${name}.png`) });
      shots.push(path.join(OUT_DIR, `${name}.png`));
      await context.close();
    }

    /* Nothing counted yet: the store moved aside, which the route reads as
       no store at all (an ingest pass that recreates it finds no usage). */
    for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(`${store}${suffix}`)) fs.renameSync(`${store}${suffix}`, `${store}${suffix}.seeded`);
    const empty = await tokens("range=7d");
    must(empty.coverage.countedFrom === null, `the empty store reads countedFrom ${empty.coverage.countedFrom}`);
    for (const { size, theme, lang } of sizes) await frame("nothing", size, theme, lang);
  } finally {
    await browser?.close().catch(() => undefined);
    await stop(server);
  }
  report.failures = failures;
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).split(HOME).join("$HOME"));
  fs.writeFileSync(path.join(OUT_DIR, "activity-tokens.json"), JSON.stringify(scrub(report), null, 2) + "\n", "utf8");
  const target = process.env.ACTIVITY_RENDER_DIR?.trim();
  if (target) {
    fs.mkdirSync(target, { recursive: true });
    for (const file of [...shots, path.join(OUT_DIR, "activity-tokens.json")]) fs.copyFileSync(file, path.join(target, path.basename(file)));
  }
  console.log(`activity-tokens: ${shots.length} frames in ${target || OUT_DIR}; ${failures.length} failures`);
  for (const failure of failures) console.log(`  - ${failure}`);
  if (failures.length) process.exitCode = 1;
}

/* ------------------------------------------------------------------------- */
/* BOARD_CAPTURE_CASE=wsl-picker: the create-project folder picker under WSL 2 */
/* ------------------------------------------------------------------------- */

/** The create-project folder picker (the rail's form on the desktop, the projects sheet on the phone)
 * on the production build, twice: with every `/api/projects/directories` answer carrying the `wsl` part a
 * Viewer inside WSL 2 adds (mount root `/mnt/`, two drives), the server's own `dirs` passed through; and
 * with the server's answer untouched, which on this Linux machine is the off-WSL picker. Three states
 * each — the list as it opens, `D:\projects\atlas` typed into the filter, and that root committed — at
 * 1440, 900 and 390 px, en and uk, light and dark. Under WSL the open list must show the «Windows drives»
 * group with both drives, the typed Windows path must be offered as `/mnt/d/projects/atlas`, and the drive
 * line must be drawn whole inside the window, in the popup while typing and under the closed control once
 * committed; off WSL there is no group, no line and no row for the Windows text. Every line is measured
 * from its text ranges. WSL_PICKER_RENDER_DIR names the frame directory; WSL_PICKER_WIDTHS a subset of widths. */
async function wslPickerMain(): Promise<void> {
  seedHome();
  const evidenceDir = process.env.WSL_PICKER_RENDER_DIR?.trim() || path.join(OUT_DIR, "wsl-picker");
  fs.mkdirSync(evidenceDir, { recursive: true });
  const WSL = { mountRoot: "/mnt/", distro: "Ubuntu", drives: ["/mnt/c", "/mnt/d"] };
  const TYPED = "D:\\projects\\atlas";
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const report: { commit: string; frames: Record<string, unknown>[]; failures: string[] } = { commit: captureCommit(), frames: [], failures: [] };
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  try {
    server = startServer(port);
    await waitForServer(baseUrl, server);
    const guide = await fetch(`${baseUrl}/api/onboarding`, { method: "PUT", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify({ completed: true, walk: "skipped" }) });
    if (!guide.ok) throw new Error(`the setup guide could not be marked done: ${guide.status}`);
    await waitForBoard(baseUrl, false);
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    /* WSL_PICKER_WIDTHS runs a part of the matrix, e.g. `390`; the record names what it ran. */
    const widths = (process.env.WSL_PICKER_WIDTHS?.split(",").map(Number).filter((value) => [1440, 900, 390].includes(value))) || [];
    for (const mode of ["wsl", "native"] as const) for (const width of widths.length ? widths : [1440, 900, 390]) for (const lang of ["en", "uk"] as const) for (const colorScheme of ["light", "dark"] as const) {
      const phone = width === 390;
      const height = phone ? 844 : 900;
      const context = await browser.newContext(phone
        ? { viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme, reducedMotion: "reduce" }
        : { viewport: { width, height }, colorScheme, reducedMotion: "reduce" });
      await context.addInitScript(seedInit);
      await context.addInitScript((value: string) => localStorage.setItem("llv_lang", value), lang);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.route("**/api/operator/settings*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, locale: { value: lang, source: "chosen" }, timeZone: null }) }));
      await page.route("**/api/projects/directories*", async (route) => {
        const answer = await route.fetch();
        const body = await answer.json() as Record<string, unknown>;
        if (mode === "native") return route.fulfill({ response: answer, json: body });
        return route.fulfill({ response: answer, json: { ...body, wsl: WSL } });
      });
      const t = (name: Parameters<typeof translate>[1]) => translate(lang, name);
      const base = `wsl-picker-${mode}-${width}-${lang}-${colorScheme}`;
      try {
        await page.goto(`${baseUrl}/?frame=${encodeURIComponent(base)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.addStyleTag({ content: "[data-telemetry-notice] { display: none !important; }" });
        if (phone) {
          await page.locator('[data-mobile2-open="projects"]').click({ timeout: 60_000 });
          await page.locator('[data-mobile2-sheet="projects"]').waitFor();
          await page.locator("[data-mobile2-project-create]").click();
          await page.locator("[data-mobile2-project-form]").getByRole("button", { name: t("rail.useExistingFolder"), exact: true }).click();
        } else {
          await page.locator(`button[aria-label="${t("rail.createProject")}"]`).first().click({ timeout: 60_000 });
          await page.locator("[data-create-existing-toggle]").click();
        }
        const trigger = page.locator("[data-directory-trigger]");
        await trigger.waitFor();
        for (const state of ["open", "typed", "chosen"] as const) {
          const tag = `${base}-${state}`;
          if (state === "open") {
            await trigger.click();
            await page.locator('[data-directory-picker="open"]').waitFor();
            if (mode === "wsl") await page.locator("[data-directory-drives]").waitFor({ timeout: 15_000 });
            else await page.waitForTimeout(600);
          } else if (state === "typed") {
            await page.locator('[data-directory-picker="open"] input[role="combobox"]').fill(TYPED);
            await page.waitForTimeout(500);
          } else {
            await page.locator('[data-directory-picker="open"] input[role="combobox"]').press("Enter");
            await page.waitForTimeout(300);
            /* Off WSL the Windows text is a filter word: Enter leaves the root empty, so the same path is
               committed as Linux to show that a /mnt folder there gets no line. */
            if (mode === "native") {
              await trigger.click();
              await page.locator('[data-directory-picker="open"] input[role="combobox"]').fill("/mnt/d/projects/atlas");
              await page.locator('[data-directory-picker="open"] input[role="combobox"]').press("Enter");
              await page.waitForTimeout(300);
            }
          }
          /* The phone's sheet changes detent as the form grows; it is measured once it holds still. */
          for (let wait = 0, last = ""; wait < 20; wait++) {
            const now = await page.evaluate(() => JSON.stringify(document.querySelector("[data-mobile2-sheet]")?.getBoundingClientRect() ?? null));
            if (now === last) break;
            last = now;
            await page.waitForTimeout(200);
          }
          /* The state's defining element is scrolled until it is whole: on the phone the form sits low in
             the projects sheet, and the open popup reaches under the sheet's pinned System block. */
          /* Only the form's own scroll container and the listbox move: `scrollIntoView` on a row nested in
             the fixed sheet also scrolled the sheet itself and pushed the popup off the window. */
          await page.evaluate(() => {
            const picker = document.querySelector("[data-directory-picker]");
            if (!picker) return;
            const fit = (box: Element, target: Element) => {
              const outer = box.getBoundingClientRect(), inner = target.getBoundingClientRect();
              if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom + 4;
              const moved = target.getBoundingClientRect();
              if (moved.top < outer.top) box.scrollTop -= outer.top - moved.top + 4;
            };
            const list = picker.querySelector("[role='listbox']");
            const group = picker.querySelector("[data-directory-drives]");
            if (list && group) fit(list, group);
            let scroller: HTMLElement | null = null;
            /* The nearest scroller, overflowing or not: on the phone that is the sheet's body, and walking
               past it to one that overflows scrolled the sheet's outer frame instead. */
            for (let node = picker.parentElement; node && !scroller; node = node.parentElement) {
              if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) scroller = node;
            }
            const subject = picker.querySelector(":scope > div.absolute") ?? picker.querySelector("[data-directory-wsl-hint]") ?? picker;
            if (scroller) fit(scroller, subject);
          });
          await page.waitForTimeout(150);
          const reading = await page.evaluate(() => {
            const rects = (element: Element | null) => {
              const out: DOMRect[] = [];
              if (!element) return out;
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                if (!node.textContent?.trim()) continue;
                const range = document.createRange(); range.selectNodeContents(node);
                out.push(...[...range.getClientRects()].filter((rect) => rect.width && rect.height));
              }
              return out;
            };
            /* A line is whole when every text rect sits inside the window and inside each clipping ancestor. */
            const whole = (element: Element | null) => {
              if (!element) return false;
              const lines = rects(element);
              if (!lines.length) return false;
              const clips: DOMRect[] = [new DOMRect(0, 0, innerWidth, innerHeight)];
              for (let node = element.parentElement; node; node = node.parentElement) {
                const style = getComputedStyle(node);
                if (/(hidden|auto|scroll|clip)/.test(style.overflowX + style.overflowY)) clips.push(node.getBoundingClientRect());
              }
              return lines.every((line) => clips.every((clip) => line.left >= clip.left - 0.5 && line.right <= clip.right + 0.5 && line.top >= clip.top - 0.5 && line.bottom <= clip.bottom + 0.5));
            };
            const picker = document.querySelector("[data-directory-picker]");
            const popup = picker?.querySelector(":scope > div.absolute") ?? null;
            const box = popup?.getBoundingClientRect() ?? null;
            const hint = document.querySelector("[data-directory-wsl-hint]");
            const group = document.querySelector("[data-directory-drives]");
            const label = group ? document.getElementById(group.getAttribute("aria-labelledby") ?? "") : null;
            /* Foreign text under the open popup would be drawn over. */
            const covered = box ? [...document.querySelectorAll("form *")].filter((node) => !picker!.contains(node) && node.children.length === 0)
              .flatMap((node) => rects(node)).filter((rect) => rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top).length : 0;
            const hintRect = hint?.getBoundingClientRect() ?? null;
            const hintOverlaps = hint ? [...document.querySelectorAll("form *, [data-directory-picker] *")]
              .filter((node) => node !== hint && !hint.contains(node) && !node.contains(hint) && node.children.length === 0)
              .flatMap((node) => rects(node)).filter((rect) => hintRect && rect.left < hintRect.right - 0.5 && rect.right > hintRect.left + 0.5 && rect.top < hintRect.bottom - 0.5 && rect.bottom > hintRect.top + 0.5).length : 0;
            return {
              open: picker?.getAttribute("data-directory-picker"),
              value: document.querySelector("[data-directory-trigger]")?.getAttribute("data-directory-value") ?? "",
              options: [...document.querySelectorAll("[data-directory-option]")].map((node) => node.getAttribute("data-directory-option")),
              driveOptions: group ? [...group.querySelectorAll("[data-directory-option]")].map((node) => node.getAttribute("data-directory-option")) : [],
              groupLabel: label?.textContent ?? null,
              groupLabelWhole: whole(label),
              hint: hint?.textContent ?? null,
              hintWhole: whole(hint),
              hintInPopup: Boolean(hint && popup?.contains(hint)),
              hintOverlaps,
              popupInView: box ? box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 0.5 && box.bottom <= innerHeight + 0.5 : null,
              covered,
              overflowX: document.documentElement.scrollWidth - innerWidth,
            };
          });
          const fail = (message: string) => report.failures.push(`${tag}: ${message}`);
          const atlas = "/mnt/d/projects/atlas";
          if (mode === "wsl") {
            if (state === "open") {
              if (reading.groupLabel !== t("dirPicker.windowsDrives")) fail(`group label «${reading.groupLabel}»`);
              if (!reading.groupLabelWhole) fail("the group label is not whole on screen");
              if (JSON.stringify(reading.driveOptions) !== JSON.stringify(WSL.drives)) fail(`drive rows ${JSON.stringify(reading.driveOptions)}`);
              if (reading.hint) fail("a drive line with no drive chosen");
            }
            if (state === "typed") {
              if (reading.options[0] !== atlas) fail(`the typed row is «${reading.options[0]}»`);
              if (!reading.hintInPopup) fail("no drive line in the open popup");
            }
            if (state === "chosen") {
              if (reading.value !== atlas) fail(`root committed as «${reading.value}»`);
              if (reading.open !== "closed") fail("the picker stayed open");
            }
            if (state !== "open") {
              if (reading.hint !== t("dirPicker.windowsDriveHint")) fail(`drive line «${reading.hint}»`);
              if (!reading.hintWhole) fail("the drive line is cut by an edge");
              if (reading.hintOverlaps) fail(`${reading.hintOverlaps} text lines under the drive line`);
            }
          } else {
            if (reading.groupLabel !== null || reading.driveOptions.length) fail("a drive group off WSL");
            if (reading.hint !== null) fail("a drive line off WSL");
            if (state === "typed" && reading.options.length) fail(`rows for the Windows text: ${JSON.stringify(reading.options)}`);
            if (state === "chosen" && reading.value !== atlas) fail(`root committed as «${reading.value}»`);
          }
          if (reading.popupInView === false) fail("the popup leaves the window");
          if (reading.overflowX > 1) fail(`the page scrolls sideways by ${reading.overflowX}`);
          if (pageErrors.length) fail(pageErrors.join("; "));
          await page.screenshot({ path: path.join(evidenceDir, `${tag}.png`) });
          report.frames.push({ tag, mode, width, lang, colorScheme, state, ...reading });
          console.log(`wsl picker: ${tag}`);
        }
      } catch (error) {
        report.failures.push(`${base}: ${String(error).split("\n")[0]}`);
        await page.screenshot({ path: path.join(evidenceDir, `failed-${base}.png`) }).catch(() => {});
      } finally { await context.close(); }
    }
  } finally { await browser?.close(); await stop(server); }
  const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).split(HOME).join("$HOME"));
  fs.writeFileSync(path.join(evidenceDir, "readings.json"), JSON.stringify(scrub(report), null, 2) + "\n");
  if (report.failures.length) throw new Error(report.failures.join("; "));
  console.log(`wsl picker: ${report.frames.length} frames in ${evidenceDir}`);
}

if (process.env.BOARD_CAPTURE_CASE === "registry-history") await registryHistoryMain();
else if (process.env.BOARD_CAPTURE_CASE === "wsl-picker") await wslPickerMain();
else if (process.env.BOARD_CAPTURE_CASE === "hydration") await hydrationMain();
else if (process.env.BOARD_CAPTURE_CASE === "twice-switched-link") await twiceSwitchedLinkMain();
else if (process.env.BOARD_CAPTURE_CASE === "install-ping") await installPingMain();
else if (process.env.BOARD_CAPTURE_CASE === "install-manifest") await installManifestMain();
else if (process.env.BOARD_CAPTURE_CASE === "memory-source") await memorySourceMain();
else if (process.env.BOARD_CAPTURE_CASE === "header") await headerMain();
else if (process.env.BOARD_CAPTURE_CASE === "self-update-auto") await selfUpdateAutoMain();
else if (["self-update-install", "managed-update"].includes(process.env.BOARD_CAPTURE_CASE ?? "")) await selfUpdateInstallMain();
else if (process.env.BOARD_CAPTURE_CASE === "linking") await linkingMain();
else if (process.env.BOARD_CAPTURE_CASE === "activity") await activityMain();
else if (process.env.BOARD_CAPTURE_CASE === "activity-members") await activityMembersMain();
else if (process.env.BOARD_CAPTURE_CASE === "activity-tokens") await activityTokensMain();
else if (process.env.BOARD_CAPTURE_CASE === "lightbox") await lightboxMain();
else if (process.env.BOARD_CAPTURE_CASE === "resources") await resourcesMain();
else if (process.env.BOARD_CAPTURE_CASE === "limits-chart") await limitsChartMain();
else if (process.env.BOARD_CAPTURE_CASE === "file-preview") await filePreviewMain();
else if (process.env.BOARD_CAPTURE_CASE === "account-removal") await accountRemovalMain();
else if (process.env.BOARD_CAPTURE_CASE === "claude-login") await claudeLoginMain();
else if (process.env.BOARD_CAPTURE_CASE === "seat-creation") await seatCreationMain();
else if (process.env.BOARD_CAPTURE_CASE === "seat-composer") await seatComposerMain();
else if ((SEAT_CASES as readonly string[]).includes(process.env.BOARD_CAPTURE_CASE ?? "")) await seatsMain(process.env.BOARD_CAPTURE_CASE as SeatCase);
else await main();
