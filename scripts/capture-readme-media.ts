/**
 * Regenerate every screenshot the README shows:
 *
 *   bun run build && bun scripts/capture-readme-media.ts
 *
 * The driver seeds an invented home (scripts/readme-demo-state.ts) under a
 * fresh capture directory under /var/tmp for normal captures (seed/layout
 * checks use TMPDIR). The run allocates it
 * beneath an existing `llv-readme-*` parent if LLV_README_CAPTURE_ROOT names one.
 * It serves the production build against that home on a port the OS assigns
 * and captures each shot twice: a PNG for human
 * review, copied to the evidence directory and never committed, and a vector
 * SVG, which is what the README uses. An SVG reaches the repository only
 * after Chrome, rendering it back the way a README shows it, draws what its
 * PNG shows (judgeRenderBack); the rendered-back frame and a heat map of the
 * difference land in the evidence directory beside the PNG.
 *
 * Why vectors: the publication gate (scripts/privacy-publication-gate.ts)
 * admits a committed raster only when its checked-in generator reproduces it
 * byte for byte inside the gate, and a browser screenshot cannot be
 * reproduced that way. Chrome prints the frame to PDF and poppler turns the
 * page into an SVG whose glyphs are paths, so the file carries no raster and
 * no font dependency. The driver checks the visible text for sensitive values,
 * inspects PNG metadata and compares the rendered vector with the screenshot.
 * It also checks for this machine's home, user name and host name. Each shot declares
 * the text it must and must not show.
 *
 * Flags: --serve keeps the server up for inspection instead of capturing.
 * --seed-only checks the complete seed without a build or browser.
 * --check-layout checks every frame in the built Viewer without vector conversion
 * or changing repository media; PNGs and bounds stay in its private capture root.
 * --only=<id,...> captures selected frames and writes their provenance to the
 * evidence directory.
 * Requirements: a completed `bun run build`, Chrome (CHROME_BIN, default
 * /usr/bin/google-chrome-stable) and poppler's `pdftocairo`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { errors, type Browser, type Page } from "playwright-core";

import { createCaptureDirectory } from "./capture-directory";
import { inspectPaths, sensitiveClasses } from "./privacy-publication-gate";
import { ORCHESTRATOR_CONVERSATION, seedDemoAccounts, seedDemoHome, seedDemoOrchestrator, WORKING_CONVERSATIONS, type DemoProject } from "./readme-demo-state";

export const README_MEDIA_DIR = "docs/media/readme";
/** Runs are allocated under this root; LLV_README_CAPTURE_ROOT may name an
    existing `llv-readme-*` directory beneath it to hold them instead. */
export const SCRATCH_ROOT = "/var/tmp";
export const EVIDENCE_DIR = process.env.LLV_README_EVIDENCE_DIR ?? "/var/tmp/llv-readme-evidence";

/** Normal capture storage is independent of caller TMPDIR; checks use their isolated temp root. */
export function captureTempRoot(checkOnly: boolean): string {
  return checkOnly ? os.tmpdir() : SCRATCH_ROOT;
}

type Target =
  | { kind: "overview" }
  | { kind: "project"; project: DemoProject }
  | { kind: "conversation"; key: string };

export type ReadmeShot = {
  id: string;
  target: Target;
  viewport: { width: number; height: number };
  /** Text that must be on the frame, so a silent empty state fails. */
  requiredText: string[];
  /** Subjects that must fit whole, including inside any clipping ancestors. */
  subjects: string[];
  /** Text that must not be on it: retired vocabulary, broken states. */
  absentText?: string[];
  /** In-page preparation after the target opened. */
  prepare?: (page: Page) => Promise<void>;
  /** The part of the screen the frame keeps, when its subject is a window or
      panel over the board: everything outside it would show the screen
      behind sliced into fragments. */
  crop?: (page: Page) => Promise<CropRect>;
  description: string;
};

/* Wide enough for the sidebar and all four status columns. */
const DESKTOP = { width: 1440, height: 896 };
/* In progress holds the wide share, so a whole Done column and a stage chain
   on one line need more room. */
const WIDE = { width: 1728, height: 944 };
/* A phone frame at 416 × 896 px: Chrome printed a 390 × 844 px page as
   293.04 × 633.12 pt instead of 292.5 × 633, so its vector drew the frame a
   fraction smaller than its PNG. Sizes in multiples of 8 px print exact. At
   392 px the conversation bar's meta line («done · 30m ago · Opus 5.5 · high»)
   ran 16 px past its cell and the bar cut the reasoning tier to «h». 416 px,
   the nearest multiple of 8 above a common 412 px phone, draws it whole.
   896 px holds a test run and the answer after it together. */
const PHONE = { width: 416, height: 896 };

/* The card the seat-tick monitor files in Inbox when it finds the demo seat's
   Viewer MCP unavailable. A board that shows it has a second Inbox task the
   seed never wrote. */
const MONITOR_ALARM_TEXT = ["Orchestrator seat cannot use its", "Viewer MCP"];

const clickLabel = (page: Page, label: string) => page.locator(`[aria-label="${label}"]`).first().click();
/** Unfold every finished block of calls, then open the calls named. */
async function openCalls(page: Page, titles: string[]): Promise<void> {
  const folded = page.locator('[data-block="folded"] [data-block-line]');
  await folded.first().waitFor();
  while (await folded.count()) {
    await folded.first().click();
    await page.waitForTimeout(300);
  }
  for (const title of titles) {
    const call = page.locator("[data-call]", { hasText: title }).first();
    await call.locator(".tl-line").click();
    await call.locator("[data-call-detail]").waitFor();
  }
  await page.waitForTimeout(500);
}
/* A project without an orchestrator opens with the create draft unfolded;
   the board shots fold it to its one-line bar. A screen too short for the
   chat opens with it folded already. */
const foldOrchestrator = async (page: Page) => {
  await page.locator("[data-orchestrator-panel] [data-seat-collapse]").first().waitFor({ state: "visible" });
  const fold = page.locator('[aria-label="Collapse the orchestrator chat (O)"]');
  if (await fold.count()) await fold.first().click();
  await page.locator('[data-orchestrator-panel] [data-seat-collapse][aria-expanded="false"]').first().waitFor({ state: "visible" });
};
/* The frame ends at the element's border box. Its corners go square, since
   the frame's own edge is now its edge: a rounded corner would show the
   screen behind it. */
const cropTo = (selector: string) => async (page: Page): Promise<CropRect> => {
  const target = page.locator(selector).first();
  await target.evaluate((element) => (element as HTMLElement).style.setProperty("border-radius", "0", "important"));
  const box = await target.boundingBox();
  if (!box) throw new Error(`crop target ${selector} is not on the screen`);
  return box;
};
/* The frame keeps the named board columns whole across, from just above
   their heads to just below the lowest card or open menu in them. At README
   width a frame of the sidebar and all four columns shrinks a card's state
   line below reading size, and the board under the cards is empty. The
   margin stays inside the gap between two columns. */
const cropToColumns = (statuses: string[]) => async (page: Page): Promise<CropRect> => await page.evaluate((statuses) => {
  const margin = 8;
  const columns = statuses.map((status) => {
    const column = document.querySelector(`.kb .column[data-status="${status}"]`);
    if (!column) throw new Error(`no ${status} column on the board`);
    return column;
  });
  const boxes = columns.map((column) => column.getBoundingClientRect());
  const content = [...columns.flatMap((column) => [...column.querySelectorAll(".card")]), ...document.querySelectorAll('[role="menu"]')].map((element) => element.getBoundingClientRect().bottom);
  const left = Math.min(...boxes.map((box) => box.left)) - margin;
  const top = Math.min(...boxes.map((box) => box.top)) - margin;
  const right = Math.max(...boxes.map((box) => box.right)) + margin;
  const bottom = Math.max(...content) + 2 * margin;
  return { x: left, y: top, width: right - left, height: bottom - top };
}, statuses);
/* The window shows one tab per stage and the selected stage's pane under
   them. The named stages each have a tab, and the selected pane lies whole
   inside the pane area, with no other pane drawn beside it. A tab's label
   starts with its position and name («1 Build»). */
async function assertStageTabsAndPane(page: Page, names: string[]): Promise<void> {
  const problems = await page.evaluate((names) => {
    const sheet = document.querySelector<HTMLElement>("[data-stages-sheet]");
    const lane = sheet?.querySelector<HTMLElement>(".lane");
    if (!sheet || !lane) return ["no stage pane area on the sheet"];
    const bounds = lane.getBoundingClientRect();
    const problems: string[] = [];
    const tabs = [...sheet.querySelectorAll<HTMLElement>('[role="tab"][data-tab-stage]')];
    for (const name of names) {
      if (!tabs.some((tab) => new RegExp(`\\b${name}\\b`).test(tab.innerText))) problems.push(`${name}: no tab`);
    }
    const panes = [...lane.querySelectorAll<HTMLElement>(".pane[data-stage]")];
    if (panes.length !== 1) problems.push(`${panes.length} panes under the tabs, one expected`);
    for (const pane of panes) {
      const rect = pane.getBoundingClientRect();
      if (rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5) problems.push(`pane ${pane.dataset.stage}: ${Math.round(rect.left)}..${Math.round(rect.right)} outside the pane area ${Math.round(bounds.left)}..${Math.round(bounds.right)}`);
    }
    return problems;
  }, names);
  if (problems.length) throw new Error(`pipeline: stage tabs and pane not whole: ${problems.join("; ")}`);
}

/* A stage's reader rests on the tail of its conversation, and its top edge
   would cut a line of text in half. Each reader gets just enough room under
   its last message for its tail to start on a whole message. */
async function alignReadersToMessages(page: Page, scope: string): Promise<void> {
  await page.evaluate((scope) => {
    for (const scroller of document.querySelectorAll<HTMLElement>(`${scope} [data-log-feed-scroller]`)) {
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      if (bottom <= 0) continue;
      const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
      const starts = [...scroller.querySelectorAll<HTMLElement>("[data-feed-key]")].map((item) => Math.round(item.getBoundingClientRect().top - origin));
      const next = starts.filter((start) => start >= bottom).sort((a, b) => a - b)[0];
      if (next === undefined || next === bottom) continue;
      const padding = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      scroller.style.setProperty("padding-bottom", `${padding + next - bottom}px`, "important");
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, scope);
}

/* Rest a feed on the tail of its conversation with the step whose row names
   `label` at its top edge: the feed gets just enough room under its tail to
   scroll that step's row to the edge, so no earlier step shows a cut box. */
async function restFeedOnStep(page: Page, scope: string, label: string): Promise<void> {
  const rested = await page.evaluate(({ scope, label }) => {
    for (const scroller of document.querySelectorAll<HTMLElement>(`${scope} [data-log-feed-scroller]`)) {
      const row = [...scroller.querySelectorAll<HTMLElement>("[data-call]")].find((item) => item.textContent?.includes(label));
      if (!row) continue;
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      const start = Math.round(row.getBoundingClientRect().top - (scroller.getBoundingClientRect().top - scroller.scrollTop));
      if (start > bottom) {
        const padding = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
        scroller.style.setProperty("padding-bottom", `${padding + start - bottom}px`, "important");
      }
      /* The reader's own hand: a feed puts back a move nobody made. */
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
      scroller.scrollTop = scroller.scrollHeight;
      return true;
    }
    return false;
  }, { scope, label });
  if (!rested) throw new Error(`no step row «${label}» in ${scope}`);
}

/* A reader resting on the tail of its conversation can stop with a line of
   text under its top edge, which the frame shows as loose glyph fragments.
   The feed gets just enough room under its tail for its top edge to fall in
   the gap above a whole line. */
export async function alignFeedsToWholeLines(page: Page, scope: string): Promise<void> {
  await page.evaluate((scope) => {
    for (const scroller of document.querySelectorAll<HTMLElement>(`${scope} [data-log-feed-scroller]`)) {
      if (scroller.scrollHeight - scroller.clientHeight <= 0) continue;
      const edge = scroller.getBoundingClientRect().top;
      const lines: { top: number; bottom: number }[] = [];
      const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const box of range.getClientRects()) if (box.width > 0 && box.height > 0) lines.push({ top: box.top, bottom: box.bottom });
      }
      const cuts = (at: number) => lines.some((line) => line.top < at - 0.01 && line.bottom > at + 0.01);
      let shift = 0;
      while (shift < scroller.clientHeight && cuts(edge + shift)) shift += 1;
      if (shift === 0) continue;
      /* Rest on the first whole line rather than in the gap above it. */
      const next = Math.min(...lines.map((line) => line.top).filter((top) => top >= edge + shift));
      if (Number.isFinite(next) && !cuts(edge + Math.floor(next - edge))) shift = Math.floor(next - edge);
      const padding = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      scroller.style.setProperty("padding-bottom", `${padding + shift}px`, "important");
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, scope);
}

/** Every line of text the frame draws is whole: none crosses the frame's
    edge, and none is cut by a box that clips it without an ellipsis (a
    scrolling feed's top edge, a meta line that runs out of room). A line
    scrolled wholly out of its box is not drawn and passes. Sideways scrolling
    boxes (code blocks) and ellipsis or line-clamp truncation are the product's
    own way of shortening a line and pass. */
export async function assertTextWhole(page: Page, shot: Pick<ReadmeShot, "id" | "viewport">, crop: CropRect | null = null): Promise<void> {
  const frame = crop ?? { x: 0, y: 0, ...shot.viewport };
  const cut = await page.evaluate((frame) => {
    const tolerance = 1;
    const crosses = (low: number, high: number, edgeLow: number, edgeHigh: number) =>
      high > edgeLow + tolerance && low < edgeHigh - tolerance && (low < edgeLow - tolerance || high > edgeHigh + tolerance);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      const owner = node.parentElement;
      if (!text || !owner) continue;
      const ownStyle = getComputedStyle(owner);
      if (ownStyle.visibility !== "visible" || owner.closest('[aria-hidden="true"], .sr-only')) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const line of range.getClientRects()) {
        if (line.width < 1 || line.height < 1) continue;
        /* What a truncating box keeps of the line is all that is drawn. */
        const box = { left: line.left, right: line.right, top: line.top, bottom: line.bottom };
        /* Off the frame altogether: not drawn. */
        if (box.right <= frame.x || box.left >= frame.x + frame.width || box.bottom <= frame.y || box.top >= frame.y + frame.height) continue;
        let hidden = false;
        let clippedBy: string | null = null;
        /* The part of the line left on screen, where the occlusion test looks. */
        let shown = { left: Math.max(box.left, frame.x), right: Math.min(box.right, frame.x + frame.width), top: Math.max(box.top, frame.y), bottom: Math.min(box.bottom, frame.y + frame.height) };
        for (let parent: HTMLElement | null = owner; parent && parent !== document.documentElement; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          const clipX = /(hidden|clip|auto|scroll)/.test(style.overflowX);
          const clipY = /(hidden|clip|auto|scroll)/.test(style.overflowY);
          if (!clipX && !clipY) continue;
          const area = parent.getBoundingClientRect();
          if ((clipX && (box.right <= area.left || box.left >= area.right)) || (clipY && (box.bottom <= area.top || box.top >= area.bottom))) {
            hidden = true;
            break;
          }
          const truncates = style.textOverflow === "ellipsis" || (style.webkitLineClamp && style.webkitLineClamp !== "none");
          if (truncates) {
            if (clipX) Object.assign(box, { left: Math.max(box.left, area.left), right: Math.min(box.right, area.right) });
            if (clipY) Object.assign(box, { top: Math.max(box.top, area.top), bottom: Math.min(box.bottom, area.bottom) });
            if (box.right - box.left < 1 || box.bottom - box.top < 1) {
              hidden = true;
              break;
            }
            continue;
          }
          /* A sideways scroller shows the start of a long line and a way to
             reach the rest. */
          if (clipX && /(auto|scroll)/.test(style.overflowX)) Object.assign(box, { left: Math.max(box.left, area.left), right: Math.min(box.right, area.right) });
          if (clipY && crosses(box.top, box.bottom, area.top, area.bottom)) clippedBy = `${parent.tagName.toLowerCase()}.${[...parent.classList].slice(0, 3).join(".")} (top/bottom)`;
          if (clipX && crosses(box.left, box.right, area.left, area.right)) clippedBy = `${parent.tagName.toLowerCase()}.${[...parent.classList].slice(0, 3).join(".")} (left/right)`;
          if (clippedBy) {
            shown = { left: Math.max(shown.left, area.left), right: Math.min(shown.right, area.right), top: Math.max(shown.top, area.top), bottom: Math.min(shown.bottom, area.bottom) };
            break;
          }
        }
        if (hidden) continue;
        if (!clippedBy && (crosses(box.left, box.right, frame.x, frame.x + frame.width) || crosses(box.top, box.bottom, frame.y, frame.y + frame.height))) clippedBy = "the frame's edge";
        /* A line under a window or panel drawn over it is not on the frame. */
        if (clippedBy) {
          const top = document.elementFromPoint((shown.left + shown.right) / 2, (shown.top + shown.bottom) / 2);
          if (!top || !(owner === top || owner.contains(top) || top.contains(owner))) clippedBy = null;
        }
        if (clippedBy) return { text: text.slice(0, 60), clippedBy, box };
      }
    }
    return null;
  }, frame);
  if (cut) throw new Error(`${shot.id}: text cut in ${shot.viewport.width}x${shot.viewport.height}: ${JSON.stringify({ ...cut, frame })}`);
}

export const SHOTS: ReadmeShot[] = [
  {
    id: "board",
    subjects: ['.column[data-status="assigned"] .card', '.column[data-status="blocked"] .card'],
    target: { kind: "project", project: "harbor-api" },
    /* The shortest screen the desktop board draws at: below 600 px the phone
       layout takes over. */
    viewport: { width: WIDE.width, height: 600 },
    requiredText: ["Idempotent refunds", "Rotate webhook signing keys", "Move invoices to the new ledger", "Document refund error codes", "Needs your answer", "1 card needs your answer", "Waiting outside: finance to confirm the rounding rule"],
    /* "resume ·" is a pane recovery opened for the seat: a stray agent card. */
    absentText: ["tmux", "Untitled task", "resume ·", "no reason given", ...MONITOR_ALARM_TEXT],
    prepare: foldOrchestrator,
    crop: cropToColumns(["inbox", "assigned", "blocked"]),
    description: "Three columns of a project's board: a task in Inbox; in In progress the agents working on each task, a running pipeline's stages and a card waiting on your answer, counted in the column's head; in Waiting a card that names what it waits for.",
  },
  {
    id: "orchestrator",
    subjects: ["[data-orchestrator-panel]", '[data-decision-card="open"]', "[data-decision-send]"],
    target: { kind: "project", project: "harbor-api" },
    /* Below 800 px the seat folds its Reports log away; at this height the
       whole three-question form, each question's «Already decided» row, its
       Telegram line and the Answer row fit in the column. */
    viewport: { width: WIDE.width, height: 1200 },
    /* The column opens on Needs you while a form waits: the seeded retry
       window, which the seat handed on and Telegram received. */
    requiredText: ["Orchestrator", "workers ", "Reports", "Take the open harbor-api work", "it waits in Needs you with two related questions", "Retry policy for failed webhook deliveries", "Sent to Telegram"],
    /* A seat nothing hosts reads as finished, with the resume banner. */
    absentText: ["Decisions", "tmux", "Untitled task", "resume ·", "has not reported anything yet", "finished", "has finished its run"],
    /* The demo seat's conversation is not in the agent registry, so the
       header has no model to size the context window by and would show a
       bare byte estimate; a real seat shows its share of the window. */
    /* The seat's resize grip straddles its bottom edge, half over the board
       below, and the frame of the panel would slice it. */
    prepare: async (page) => {
      await page.getByRole("tab", { name: /^Needs you\b/, selected: true }).waitFor({ state: "visible" });
      await page.locator("[data-orchestrator-context], [data-seat-grip]").evaluateAll((elements) => {
        for (const element of elements) (element as HTMLElement).style.setProperty("display", "none", "important");
      });
    },
    /* The panel alone: the board under it and the sidebar beside it would
       shrink the form below reading size at README width. */
    crop: cropTo("[data-orchestrator-panel]"),
    description: "A project's orchestrator: its chat with the operator, its worker count against the limit, and beside it a task's decision form waiting for an answer, already sent to Telegram.",
  },
  {
    id: "conversation",
    subjects: [".reader.conv"],
    target: { kind: "conversation", key: "refunds-builder" },
    viewport: { width: 1440, height: 1080 },
    requiredText: ["Idempotency-Key", "4 pass", "idempotency.lookup"],
    /* A conversation opens in the agent window; the frame is its reader. */
    prepare: async (page) => {
      await openCalls(page, ["Edit handler.ts", "Run the refunds tests"]);
      /* The reader rests on the edit, whole. */
      await restFeedOnStep(page, ".reader.conv", "Edit handler.ts");
      await alignFeedsToWholeLines(page, ".reader.conv");
    },
    crop: cropTo(".reader.conv"),
    description: "A Claude Code conversation read as a chat: an edit shown as a diff, a test run with its output, and the answer.",
  },
  {
    id: "pipeline",
    subjects: ["[data-stages-sheet]"],
    target: { kind: "project", project: "harbor-api" },
    /* The stage tabs run along the top of the sheet and the selected stage's
       pane stands under them, so the frame holds one conversation whole
       beside no sliver of another. */
    viewport: { width: 1272, height: WIDE.height },
    /* The tabs name every stage and its state, and the selected Review pane
       is mid-turn and carries its commentary ("Reading the diff"); the
       tabs-and-pane check in prepare covers the layout. */
    requiredText: ["Idempotent refunds", "Build", "Review", "Verify", "passed", "running", "waiting", "Reading the diff"],
    prepare: async (page) => {
      await foldOrchestrator(page);
      await page.waitForTimeout(500);
      /* A card is closed until opened; the lane row's head inside it opens
         the pipeline: its graph over the stages. */
      await clickLabel(page, "Expand «Idempotent refunds»");
      await page.waitForTimeout(500);
      await page.locator('[data-open-stages][aria-label^="Idempotent refunds"]').first().click();
      await page.waitForSelector("[data-stages-sheet]");
      await page.waitForTimeout(1_000);
      /* The sheet opens on the stage the lane row named (the running Review):
         its tab is selected and its conversation stands under the tabs, whole,
         beside a tab for every other stage. */
      await page.waitForTimeout(500);
      await alignReadersToMessages(page, "[data-stages-sheet]");
      await assertStageTabsAndPane(page, ["Build", "Review"]);
    },
    crop: cropTo("[data-stages-sheet]"),
    description: "A pipeline opened from its card: the stage tabs with the fail rule under them, and the selected stage's conversation.",
  },
  {
    id: "card-menu",
    subjects: ['[role="menu"]'],
    target: { kind: "project", project: "harbor-api" },
    /* The menu hangs from the card's ⋯ over the cards under it and is 300 px
       wide, so In progress has to be wider than the longest title or waiting
       line plus the menu for those lines to stay readable beside it. Its
       track grows with the screen. */
    viewport: { width: 2560, height: WIDE.height },
    /* The priority hints («Top of the Inbox») belong to an Inbox card; this card is assigned, so its menu shows the three priorities as bare segments. */
    requiredText: ["Idempotent refunds", "Inbox", "Done", "High", "Normal", "Low", "Appearance", "Pipeline actions", "keeps working"],
    absentText: ["tmux", "Untitled task", "resume ·", "Top of the Inbox", "Bottom of the Inbox"],
    prepare: async (page) => {
      await foldOrchestrator(page);
      await page.waitForTimeout(500);
      await clickLabel(page, "Actions for «Idempotent refunds»");
      await page.waitForSelector('[role="menu"]');
      await page.waitForTimeout(400);
    },
    /* The card's own column: the menu and the cards beside it read at README width. */
    crop: cropToColumns(["assigned"]),
    description: "A task card's ⋯ menu: the columns in a row, icon actions with what hiding leaves running, the priorities, and the sections that open in place.",
  },
  {
    id: "accounts",
    subjects: ['[role="dialog"][aria-label="Claude accounts"]'],
    target: { kind: "project", project: "harbor-api" },
    viewport: DESKTOP,
    requiredText: ["Claude accounts", "Work", "Main", "Opus"],
    prepare: async (page) => {
      await foldOrchestrator(page);
      await page.waitForTimeout(500);
      /* Every account has a line of its own in the sidebar, and any of them opens the engine's panel. */
      await page.locator('[data-engine-limits="claude"] [data-account-open]').first().click();
      await page.waitForSelector('[role="dialog"][aria-label="Claude accounts"]');
    },
    crop: cropTo('[role="dialog"][aria-label="Claude accounts"]'),
    description: "Claude accounts with their five-hour, weekly and per-model limits; switch the active account or add one here.",
  },
  {
    id: "phone-conversation",
    subjects: ['[data-call]:has-text("bun test src/refunds")'],
    target: { kind: "conversation", key: "refunds-builder" },
    viewport: PHONE,
    requiredText: ["Idempotency-Key", "4 pass"],
    prepare: async (page) => {
      await openCalls(page, ["Run the refunds tests"]);
      /* The shot is the test run and the answer after it: press the way back
         to the feed's end, as a reader would. Away from the end the feed fades
         its last lines under that button with a CSS mask, which Chrome's print
         drops. */
      const wayBack = page.locator("[data-feed-jump-pill]").first();
      if (await wayBack.isVisible()) await wayBack.click();
      await wayBack.waitFor({ state: "hidden" });
      await page.waitForTimeout(500);
    },
    description: "The same conversation on a phone screen, its test run expanded.",
  },
  {
    id: "phone-board",
    subjects: ["[data-phone-kanban-tabs]", '[data-phone-kanban-column="assigned"] [data-phone-card]'],
    target: { kind: "project", project: "harbor-api" },
    viewport: PHONE,
    requiredText: ["Inbox", "In progress", "Waiting", "Done", "Back off webhook retries", "Idempotent refunds"],
    absentText: ["Untitled task", "resume ·", ...MONITOR_ALARM_TEXT],
    prepare: async (page) => {
      await page.locator('[data-phone-kanban-tab="assigned"]').first().click();
      await page.waitForTimeout(600);
      /* Cards that need the operator come first in their column. */
      const text = await page.evaluate(() => document.body.innerText);
      if (!(text.indexOf("Back off webhook retries") < text.indexOf("Idempotent refunds"))) throw new Error("phone-board: the card waiting on your answer is not first in In progress");
    },
    description: "A project's board on a phone: the four status columns as tabs, In progress counting the card that needs you and showing it first.",
  },
];

/* ── seeded home ────────────────────────────────────────────────────────── */

export function buildCaptureEnvironment(root: string, source = process.env): NodeJS.ProcessEnv {
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const config = path.join(home, ".config");
  const state = path.join(config, "agent-log-viewer", "state");
  return {
    NODE_ENV: "production",
    PATH: [path.join(root, "bin"), source.PATH].filter(Boolean).join(path.delimiter),
    HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    TMUX_TMPDIR: path.join(root, "notmux"),
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_RUNTIME_DIR: path.join(root, "runtime"),
    LLV_STATE_OWNER: "viewer",
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
    LLV_STATE_DIR: state,
    LLV_CLAUDE_HOME: path.join(home, ".claude"),
    LLV_CODEX_HOME: path.join(home, ".codex"),
    /* A stub that exits, so nothing the page triggers reaches a real engine. */
    LLV_CODEX_BINARY: path.join(root, "bin", "codex"),
    LLV_ACCOUNT_CONTROLLER_DISABLED: "1",
    LLV_ACCOUNT_QUOTA_DISABLED: "1",
    LLV_REAPER_ENABLED: "0",
    /* The seat-tick monitor sweeps once as the server boots and again every
       few minutes. The demo seat's conversation is not in the agent registry,
       so every sweep reads its Viewer MCP as unverified and files the alarm
       card «Orchestrator seat cannot use its Viewer MCP» in Inbox. Whether a
       frame shows that card then depends on whether the first sweep, a few
       seconds after boot, lands before the board page loads. 0 switches the
       monitor off, which is what a capture of invented state wants. */
    LLV_SEAT_TICK_CHECK_MINUTES: "0",
    LLV_RESOURCES_FIXTURE: path.join(state, "resources.json"),
    NEXT_TELEMETRY_DISABLED: "1",
    /* A production server: without this it would send the install ping. */
    DELEGATUS_TELEMETRY: "0",
    DELEGATUS_AGENT_CPU: source.DELEGATUS_AGENT_CPU,
    /* One multiplexed stream is a request that never ends, so a page using
       it never reaches network idle; each stream on its own connection
       draws the same page and lets the capture wait for it. */
    LLV_STREAM_MUX: "0",
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    LOGNAME: "demo",
    "USER": "demo",
    SHELL: "/bin/sh",
  };
}

async function materialize(env: NodeJS.ProcessEnv, now: number) {
  const uid = process.getuid?.() ?? 1000;
  for (const directory of [env.HOME!, env.TMPDIR!, path.join(env.TMPDIR!, `claude-${uid}`), env.TMUX_TMPDIR!, env.XDG_CACHE_HOME!, env.XDG_RUNTIME_DIR!, env.LLV_STATE_DIR!, path.dirname(env.LLV_CODEX_BINARY!)]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(env.LLV_CODEX_BINARY!, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  /* The same stub answers for claude, found first on PATH. */
  fs.writeFileSync(path.join(path.dirname(env.LLV_CODEX_BINARY!), "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const layout = seedDemoHome(env.HOME!, env.LLV_STATE_DIR!, now);
  /* The account modules resolve their directories from this process's
     environment, so point it at the demo home before loading them. */
  for (const key of ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_CLAUDE_HOME", "LLV_CODEX_HOME"] as const) process.env[key] = env[key];
  // Keep the entire invented home under this process's temp exemption, even
  // when the caller's scratch root sits inside the installation's state tree.
  process.env.TMPDIR = path.dirname(env.TMPDIR!);
  await seedDemoAccounts(env.HOME!, now);
  await seedDemoOrchestrator(layout);
  return layout;
}

/* ── server ─────────────────────────────────────────────────────────────── */

/** A port the OS hands out, never one this script picked and hoped was free. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (typeof address === "string" || address === null) {
        probe.close(() => reject(new Error("no port assigned")));
        return;
      }
      const port = address.port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(url: string, child: ChildProcess, logs: () => string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited: ${logs()}`);
    try {
      const response = await fetch(`${url}/api/files`, { signal: AbortSignal.timeout(10_000) });
      if (response.ok) return;
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`server did not become ready: ${logs()}`);
}

function collectOutput(child: ChildProcess): () => string {
  const lines: string[] = [];
  const keep = (chunk: Buffer) => {
    lines.push(chunk.toString());
    if (lines.length > 200) lines.shift();
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  return () => lines.join("");
}

/* ── vector conversion ──────────────────────────────────────────────────── */

/** cairo 1.18 writes the page size unitless (`width="960"`, CSS px) where
    older builds wrote points (`width="960pt"`); a unitless size would draw
    the frame at three quarters of its width in the README. The root
    element's size is put back in points, which is what the page measures. */
export function withPointSize(svg: string): string {
  return svg.replace(/(<svg\b[^>]*?\bwidth=")([\d.]+)(" height=")([\d.]+)(")/, "$1$2pt$3$4pt$5");
}

export type CropRect = { x: number; y: number; width: number; height: number };

/** The crop on whole CSS pixels, shrunk inward to the pixels the box fills
    and kept on the screen, so the PNG clip and the vector's view box cut the
    same pixels and neither shows a sliver of what lies behind the box. */
export function snapCrop(box: CropRect, viewport: { width: number; height: number }): CropRect {
  const left = Math.max(0, Math.ceil(box.x));
  const top = Math.max(0, Math.ceil(box.y));
  const right = Math.min(viewport.width, Math.floor(box.x + box.width));
  const bottom = Math.min(viewport.height, Math.floor(box.y + box.height));
  if (right <= left || bottom <= top) throw new Error(`crop ${JSON.stringify(box)} leaves nothing of a ${viewport.width} × ${viewport.height} screen`);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Narrows a printed frame to the crop: the root's size and view box move to
    the crop's rectangle in points (a CSS pixel prints as 0.75 pt). The paths
    outside it stay in the file and are never drawn. */
export function cropSvg(svg: string, crop: CropRect): string {
  const pt = (px: number) => String(Math.round(px * 0.75 * 1000) / 1000);
  const root = svg.match(/<svg\b[^>]*>/);
  if (!root || !/\bviewBox="[^"]*"/.test(root[0]) || !/\bwidth="[\d.]+pt" height="[\d.]+pt"/.test(root[0])) throw new Error("the printed frame has no sized root to crop");
  const cropped = root[0]
    .replace(/\bwidth="[\d.]+pt" height="[\d.]+pt"/, `width="${pt(crop.width)}pt" height="${pt(crop.height)}pt"`)
    .replace(/\bviewBox="[^"]*"/, `viewBox="${pt(crop.x)} ${pt(crop.y)} ${pt(crop.width)} ${pt(crop.height)}"`);
  return svg.replace(root[0], cropped);
}

/** Count embedded raster tiles in the vector frame. Chrome can print CSS
    gradients as image patterns. The render-back check compares the full frame. */
export function pdfToSvg(pdf: Buffer, target: string, scratchParent: string): number {
  const scratch = fs.mkdtempSync(path.join(scratchParent, "svg-"));
  try {
    const pdfPath = path.join(scratch, "frame.pdf");
    fs.writeFileSync(pdfPath, pdf);
    const svgPath = path.join(scratch, "frame.svg");
    const conversion = spawnSync("pdftocairo", ["-svg", "-f", "1", "-l", "1", pdfPath, svgPath], { encoding: "utf8" });
    /* Some poppler/cairo builds assert while tearing down after the page is
       fully written; a complete document is kept, anything else fails. */
    const svg = fs.existsSync(svgPath) ? fs.readFileSync(svgPath, "utf8") : "";
    if (!svg.trimEnd().endsWith("</svg>")) throw new Error(`pdftocairo failed: ${conversion.stderr || conversion.stdout}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, withPointSize(svg));
    return (svg.match(/<image\b/g) ?? []).length;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/* ── print path ─────────────────────────────────────────────────────────── */

/** A ring's box: its border-box size, where its content box starts on each
    side (border plus padding), and its corner radii in px as
    [horizontal, vertical], clockwise from the top left. */
export type RingBox = {
  width: number;
  height: number;
  inset: { top: number; right: number; bottom: number; left: number };
  radii: [[number, number], [number, number], [number, number], [number, number]];
};

type Corners = RingBox["radii"];

const round = (value: number) => Number(value.toFixed(3));

/** CSS shrinks every radius by one factor when adjacent radii overflow a side. */
function fitRadii(radii: Corners, width: number, height: number): Corners {
  const [tl, tr, br, bl] = radii;
  const sides = [[tl[0] + tr[0], width], [bl[0] + br[0], width], [tl[1] + bl[1], height], [tr[1] + br[1], height]];
  const factor = Math.min(1, ...sides.map(([sum, side]) => (sum > 0 ? side / sum : 1)));
  return radii.map(([x, y]) => [x * factor, y * factor]) as Corners;
}

function roundedRect(x0: number, y0: number, x1: number, y1: number, radii: Corners): string {
  const [tl, tr, br, bl] = fitRadii(radii, x1 - x0, y1 - y0).map(([x, y]) => [round(x), round(y)]);
  const arc = ([rx, ry]: number[], x: number, y: number) => `A ${rx} ${ry} 0 0 1 ${round(x)} ${round(y)}`;
  return [
    `M ${round(x0 + tl[0])} ${round(y0)}`,
    `H ${round(x1 - tr[0])}`, arc(tr, x1, y0 + tr[1]),
    `V ${round(y1 - br[1])}`, arc(br, x1 - br[0], y1),
    `H ${round(x0 + bl[0])}`, arc(bl, x0, y1 - bl[1]),
    `V ${round(y0 + tl[1])}`, arc(tl, x0 + tl[0], y0),
    "Z",
  ].join(" ");
}

/** The even-odd clip that keeps exactly what `mask: linear-gradient(#000 0 0)
    content-box, linear-gradient(#000 0 0); mask-composite: exclude` keeps: the
    border box minus the content box, whose corners curve with the outer radii
    less the inset on each side, as a content-box background clip does. */
export function ringClipPath(box: RingBox): string {
  const { width, height, inset } = box;
  const [tl, tr, br, bl] = fitRadii(box.radii, width, height);
  const inner: Corners = [
    [Math.max(0, tl[0] - inset.left), Math.max(0, tl[1] - inset.top)],
    [Math.max(0, tr[0] - inset.right), Math.max(0, tr[1] - inset.top)],
    [Math.max(0, br[0] - inset.right), Math.max(0, br[1] - inset.bottom)],
    [Math.max(0, bl[0] - inset.left), Math.max(0, bl[1] - inset.bottom)],
  ];
  const outer = roundedRect(0, 0, width, height, [tl, tr, br, bl]);
  const hole = roundedRect(inset.left, inset.top, width - inset.right, height - inset.bottom, inner);
  return `path(evenodd, "${outer} ${hole}")`;
}

type MaskedSurface = { token: string; pseudo: "" | "::before" | "::after"; ring: RingBox | null; label: string };

/** Chrome prints `mask-composite: exclude` as a plain union of its layers, and
    pdftocairo writes every soft mask as an opaque image, so a gradient ring cut
    out by a mask (the ribbon role frames, the orchestrator bar) comes out of
    the vector frame as a filled box over the content it frames. For the print
    only, each such ring is drawn by an even-odd clip-path on the same geometry,
    which both steps carry as a vector clip; the live page and its PNG keep the
    product's own CSS, and the render-back comparison checks that the two agree.
    Returns the masks that are not rings, which stay as they are. */
/** The halo's gradient composed over the opaque colour behind it, so every
    stop is opaque. poppler turns a radial gradient with alpha stops into a
    dark disc, which printed a running stage's glow as a black ring. */
export function haloOverBackground(gradient: string, background: [number, number, number]): string {
  const over = (value: number, alpha: number, behind: number) => Math.round(value * alpha + behind * (1 - alpha));
  const channel = (value: string) => Number(value) * 255;
  const [br, bg, bb] = background;
  const composed = (r: number, g: number, b: number, a: number) => `rgb(${over(r, a, br)}, ${over(g, a, bg)}, ${over(b, a, bb)})`;
  return gradient
    .replace(/color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)/g, (_, r, g, b, a) => composed(channel(r), channel(g), channel(b), Number(a ?? 1)))
    .replace(/rgba\((\d+(?:\.\d+)?), (\d+(?:\.\d+)?), (\d+(?:\.\d+)?), ([\d.]+)\)/g, (_, r, g, b, a) => composed(Number(r), Number(g), Number(b), Number(a)))
    .replace(/\btransparent\b/g, `rgb(${br}, ${bg}, ${bb})`);
}

/** Pins each running model glyph's halo (a `::before` radial gradient) as
    opaque stops over its backdrop (haloOverBackground), so the print paints
    the glow the screen shows. Returns how many halos were pinned. */
export async function pinGlyphHalosForPrint(page: Page): Promise<number> {
  const halos = await page.evaluate(() => {
    const found: { index: number; gradient: string; backdrop: [number, number, number] }[] = [];
    const opaque = (element: Element | null): [number, number, number] => {
      for (let node = element; node; node = node.parentElement) {
        const match = getComputedStyle(node).backgroundColor.match(/rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)/);
        if (match && (match[4] === undefined || Number(match[4]) === 1)) return [Number(match[1]), Number(match[2]), Number(match[3])];
      }
      return [0, 0, 0];
    };
    document.querySelectorAll<HTMLElement>(".mglyph").forEach((glyph, index) => {
      const halo = getComputedStyle(glyph, "::before");
      if (halo.opacity !== "1" || halo.backgroundImage === "none") return;
      glyph.dataset.printHalo = String(index);
      found.push({ index, gradient: halo.backgroundImage, backdrop: opaque(glyph) });
    });
    return found;
  });
  const rules = halos.map(({ index, gradient, backdrop }) => `.mglyph[data-print-halo="${index}"]::before { background-image: ${haloOverBackground(gradient, backdrop)} !important; animation: none !important; }`);
  return await page.evaluate((rules) => {
    if (rules.length) {
      const style = document.createElement("style");
      style.textContent = rules.join("\n");
      document.head.append(style);
    }
    return rules.length;
  }, rules);
}

export async function unmaskRingsForPrint(page: Page): Promise<{ rings: number; otherMasks: string[] }> {
  const surfaces: MaskedSurface[] = await page.evaluate(() => {
    const found: MaskedSurface[] = [];
    const px = (value: string) => Number.parseFloat(value) || 0;
    const radius = (value: string, width: number, height: number): [number, number] => {
      const parts = value.trim().split(/\s+/);
      const resolve = (part: string, side: number) => (part.endsWith("%") ? (px(part) / 100) * side : px(part));
      return [resolve(parts[0] ?? "0", width), resolve(parts[1] ?? parts[0] ?? "0", height)];
    };
    let next = 0;
    for (const element of Array.from(document.querySelectorAll<HTMLElement>("*"))) {
      for (const pseudo of ["", "::before", "::after"] as const) {
        const style = getComputedStyle(element, pseudo || null);
        if (pseudo && (style.content === "none" || style.content === "normal")) continue;
        if (style.display === "none") continue;
        const image = style.maskImage && style.maskImage !== "none" ? style.maskImage : style.webkitMaskImage;
        if (!image || image === "none") continue;
        const token = `r${next++}`;
        element.dataset.captureMask = `${element.dataset.captureMask ?? ""} ${token}`.trim();
        const composite = `${style.maskComposite} ${style.webkitMaskComposite}`;
        const clip = style.maskClip || style.webkitMaskClip;
        const label = `${element.tagName.toLowerCase()}${element.className && typeof element.className === "string" ? `.${element.className.trim().split(/\s+/).slice(0, 3).join(".")}` : ""}${pseudo}`;
        if (!/exclude|xor/.test(composite) || !/content-box/.test(clip) || image.split("gradient(").length !== 3) {
          found.push({ token, pseudo, ring: null, label: `${label} (${image.slice(0, 60)})` });
          continue;
        }
        const borderBox = style.boxSizing === "border-box";
        const edges = {
          top: px(style.paddingTop) + px(style.borderTopWidth),
          right: px(style.paddingRight) + px(style.borderRightWidth),
          bottom: px(style.paddingBottom) + px(style.borderBottomWidth),
          left: px(style.paddingLeft) + px(style.borderLeftWidth),
        };
        const width = pseudo ? px(style.width) + (borderBox ? 0 : edges.left + edges.right) : element.offsetWidth;
        const height = pseudo ? px(style.height) + (borderBox ? 0 : edges.top + edges.bottom) : element.offsetHeight;
        found.push({
          token,
          pseudo,
          label,
          ring: {
            width,
            height,
            inset: edges,
            radii: [
              radius(style.borderTopLeftRadius, width, height),
              radius(style.borderTopRightRadius, width, height),
              radius(style.borderBottomRightRadius, width, height),
              radius(style.borderBottomLeftRadius, width, height),
            ],
          },
        });
      }
    }
    return found;
  });
  const rules = surfaces
    .filter((surface) => surface.ring)
    .map((surface) => `[data-capture-mask~="${surface.token}"]${surface.pseudo} { -webkit-mask: none !important; mask: none !important; clip-path: ${ringClipPath(surface.ring!)} !important; }`);
  if (rules.length) await page.addStyleTag({ content: rules.join("\n") });
  return { rings: rules.length, otherMasks: surfaces.filter((surface) => !surface.ring).map((surface) => surface.label) };
}

/* ── render-back ────────────────────────────────────────────────────────── */

/** A frame's vector is judged against its PNG in square tiles of this many
    device pixels (16 CSS px at the capture's scale of 2): a defect as small as
    one mis-painted chip fills a tile, where a frame-wide average would dilute
    it below any threshold that glyph antialiasing also stays under. */
export const RENDER_BACK_TILE = 32;
/** The largest mean per-pixel difference (the larger of the three channel
    differences, 0–255) any tile may show. Glyphs drawn as paths and as text,
    and gradients sampled by two rasterizers, stay well below it; a filled box
    where a ring belongs, a lost mask or a missing element does not. */
export const RENDER_BACK_TILE_LIMIT = 24;
/** The largest share of tiles that may differ at all (mean above 6). */
export const RENDER_BACK_CHANGED_TILE_SHARE = 0.25;

export type RenderBackVerdict = {
  ok: boolean;
  worstTile: { x: number; y: number; mean: number };
  changedTileShare: number;
  meanDifference: number;
};

/** Judges a per-pixel difference map (one byte per pixel, the largest channel
    difference) between a frame's PNG and its SVG rendered back. */
export function judgeRenderBack(difference: Uint8Array, width: number, height: number, tile = RENDER_BACK_TILE): RenderBackVerdict {
  if (difference.length !== width * height) throw new Error(`difference map holds ${difference.length} pixels, expected ${width * height}`);
  let total = 0;
  let worst = { x: 0, y: 0, mean: 0 };
  let tiles = 0;
  let changed = 0;
  for (let top = 0; top < height; top += tile) {
    for (let left = 0; left < width; left += tile) {
      let sum = 0;
      let count = 0;
      for (let y = top; y < Math.min(top + tile, height); y++) {
        for (let x = left; x < Math.min(left + tile, width); x++) {
          sum += difference[y * width + x]!;
          count++;
        }
      }
      total += sum;
      tiles++;
      const mean = sum / count;
      if (mean > 6) changed++;
      if (mean > worst.mean) worst = { x: left, y: top, mean: round(mean) };
    }
  }
  const changedTileShare = round(changed / tiles);
  return {
    ok: worst.mean <= RENDER_BACK_TILE_LIMIT && changedTileShare <= RENDER_BACK_CHANGED_TILE_SHARE,
    worstTile: worst,
    changedTileShare,
    meanDifference: round(total / (width * height)),
  };
}

/** Opens the SVG the way a README shows it, an <img> at the frame's CSS size,
    and screenshots it at the capture's device scale. */
export async function renderBack(browser: Browser, svg: Buffer, viewport: ReadmeShot["viewport"]): Promise<Buffer> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: "dark" });
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff"><img id="frame" alt="" width="${viewport.width}" height="${viewport.height}" style="display:block" src="data:image/svg+xml;base64,${svg.toString("base64")}"></body></html>`);
    await page.locator("#frame").evaluate((image: HTMLImageElement) => image.decode());
    return await page.screenshot({ clip: { x: 0, y: 0, ...viewport } });
  } finally {
    await context.close();
  }
}

/** The per-pixel difference between two PNGs of one size, decoded by Chrome,
    and a heat map of it for the evidence directory. */
export async function pixelDifference(browser: Browser, reference: Buffer, candidate: Buffer): Promise<{ width: number; height: number; difference: Uint8Array; heatmap: Buffer }> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const result = await page.evaluate(async ({ reference, candidate }) => {
      const load = async (base64: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height);
      };
      const [a, b] = [await load(reference), await load(candidate)];
      if (a.width !== b.width || a.height !== b.height) return { error: `${a.width}×${a.height} against ${b.width}×${b.height}` };
      const difference = new Uint8Array(a.width * a.height);
      const heat = new ImageData(a.width, a.height);
      for (let pixel = 0; pixel < difference.length; pixel++) {
        const offset = pixel * 4;
        const value = Math.max(
          Math.abs(a.data[offset]! - b.data[offset]!),
          Math.abs(a.data[offset + 1]! - b.data[offset + 1]!),
          Math.abs(a.data[offset + 2]! - b.data[offset + 2]!),
        );
        difference[pixel] = value;
        const shade = a.data[offset]! * 0.2;
        heat.data[offset] = Math.max(shade, value * 4);
        heat.data[offset + 1] = shade;
        heat.data[offset + 2] = shade;
        heat.data[offset + 3] = 255;
      }
      const canvas = document.createElement("canvas");
      canvas.width = a.width;
      canvas.height = a.height;
      canvas.getContext("2d")!.putImageData(heat, 0, 0);
      let binary = "";
      for (let start = 0; start < difference.length; start += 0x8000) binary += String.fromCharCode(...difference.subarray(start, start + 0x8000));
      return { width: a.width, height: a.height, difference: btoa(binary), heatmap: canvas.toDataURL("image/png").split(",")[1]! };
    }, { reference: reference.toString("base64"), candidate: candidate.toString("base64") });
    if ("error" in result) throw new Error(`render-back size differs from the PNG: ${result.error}`);
    return {
      width: result.width,
      height: result.height,
      difference: new Uint8Array(Buffer.from(result.difference, "base64")),
      heatmap: Buffer.from(result.heatmap, "base64"),
    };
  } finally {
    await context.close();
  }
}

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Strings that identify this machine and must never appear on a committed
    frame. The capture root is not among them: it names nothing, and a
    conversation's off-screen header carries it as the working directory. */
function forbiddenHostText(): string[] {
  const values = [os.homedir(), os.userInfo().username, os.hostname()];
  return values.filter((value) => value && value.length >= 3);
}

/* ── run ────────────────────────────────────────────────────────────────── */

export function readmeCaptureInputs(repoRoot: string) {
  const generator = "scripts/capture-readme-media.ts";
  const seed = "scripts/readme-demo-state.ts";
  return {
    generator, generatorSha256: sha256(fs.readFileSync(path.join(repoRoot, generator))),
    seed, seedSha256: sha256(fs.readFileSync(path.join(repoRoot, seed))),
  };
}

export function writeReadmeCaptureRecord(
  evidenceDir: string, outputDir: string, runId: string, startedAt: number,
  inputs: ReturnType<typeof readmeCaptureInputs>, assets: readonly { path: string; sha256: string }[],
): void {
  const record = {
    schemaVersion: 2,
    classification: "synthetic",
    runId,
    capturedAt: new Date(startedAt).toISOString(),
    ...inputs,
    command: "bun run build && bun scripts/capture-readme-media.ts",
    assets,
  };
  const original = path.join(evidenceDir, `${runId}.json`);
  fs.writeFileSync(original, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  fs.copyFileSync(original, path.join(outputDir, "capture-run.json"));
  fs.copyFileSync(original, path.join(outputDir, "provenance.json"));
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const checkOnly = process.argv.includes("--seed-only") || process.argv.includes("--check-layout");
  /* A fresh directory this run owns; nothing that existed before is cleared. */
  const captureRoot = createCaptureDirectory({
    envName: "LLV_README_CAPTURE_ROOT",
    prefix: "llv-readme",
    raw: process.env.LLV_README_CAPTURE_ROOT,
    repoRoot,
    tempRoot: captureTempRoot(checkOnly),
  });
  process.stdout.write(`capture root ${captureRoot}\n`);
  const env = buildCaptureEnvironment(captureRoot);
  const now = process.argv.includes("--seed-only") ? Date.parse("2026-10-19T12:00:00Z") : Date.now();
  const inputs = readmeCaptureInputs(repoRoot);
  const layout = await materialize(env, now);
  if (process.argv.includes("--seed-only")) {
    process.stdout.write("README seed completed\n");
    return;
  }
  /* With no runtime plane in the capture, the scanner decides whether the
     seat's conversation is hosted, and it calls a transcript running only
     while a process holds it open for writing. This process holds the
     orchestrator's for the run, so the seat reads attached and waiting, the
     way a seat reads between turns, and not finished. */
  const seatHold = fs.openSync(layout.files[ORCHESTRATOR_CONVERSATION]!.path, "a");

  const port = await freePort();
  const server = spawn(
    process.execPath,
    ["--bun", path.join(repoRoot, "node_modules/.bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(port)],
    { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const serverPid = server.pid;
  fs.writeFileSync(path.join(captureRoot, "server.pid"), `${serverPid}\n`);
  const stop = () => {
    if (serverPid !== undefined && server.exitCode === null) process.kill(serverPid, "SIGTERM");
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stop();
      process.exit(130);
    });
  }
  const logs = collectOutput(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForServer(baseUrl, server, logs);
    process.stdout.write(`serving ${baseUrl} (server pid ${serverPid})\n`);
    if (process.argv.includes("--serve")) {
      await new Promise(() => {});
      return;
    }
    await captureShots(repoRoot, baseUrl, layout, captureRoot, now, inputs);
  } finally {
    fs.closeSync(seatHold);
    stop();
    /* A tmux server the page caused lives on the capture's own socket
       directory; stop that one server and nothing else. */
    spawnSync("tmux", ["kill-server"], { env, stdio: "ignore" });
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (serverPid !== undefined && server.exitCode === null) process.kill(serverPid, "SIGKILL");
  }
}

type Layout = Awaited<ReturnType<typeof materialize>>;

export async function openTarget(page: Page, baseUrl: string, target: Target, layout: Layout): Promise<void> {
  let fragment = "";
  if (target.kind === "project") {
    fragment = `#p=${encodeURIComponent(layout.ids[target.project])}`;
  } else if (target.kind === "conversation") {
    const file = layout.files[target.key];
    if (!file) throw new Error(`no transcript seeded for ${target.key}`);
    fragment = `#f=${encodeURIComponent(file.path)}`;
  }
  // Put the target in the initial URL. A later hash-only navigation can land
  // between the Viewer's first render and its hashchange listener mounting.
  // Background requests may stay open after the frame is ready. Its content
  // and preparation controls below provide their own bounded readiness waits.
  await page.goto(`${baseUrl}/${fragment}`, { waitUntil: "domcontentloaded" });
}

/** Wait for the whole frame before freezing its clock: network idle and elapsed
 * time do not prove that React has painted the seeded board. All required text
 * shares one deadline, including frames whose preparation opens more content. */
export async function waitForFrameText(page: Page, shot: Pick<ReadmeShot, "id" | "requiredText">, timeout = 30_000): Promise<void> {
  if (!shot.requiredText.length) return;
  try {
    const ready = await page.waitForFunction((required) => {
      const text = document.body.innerText;
      return required.every(value => text.includes(value));
    }, shot.requiredText, { timeout });
    await ready.dispose();
  } catch (error) {
    if (error instanceof errors.TimeoutError) {
      const text = await page.evaluate(() => document.body.innerText);
      const missing = shot.requiredText.find(value => !text.includes(value));
      if (missing !== undefined) throw new Error(`${shot.id}: missing text ${JSON.stringify(missing)}`);
    }
    throw error;
  }
}

/** Pin Date before pausing timers so a slow browser cannot overtake the pause
 * target between reading its clock and delivering the pause command. */
export async function freezeFrameClock(page: Page): Promise<number> {
  const moment = await page.evaluate(() => Date.now() + 1_000);
  await page.clock.setFixedTime(moment);
  await page.clock.pauseAt(moment);
  return moment;
}

/** Use the same prepared page and crop as the README capture. Never scroll a
 * subject into view: that would repair the frame the check is meant to judge. */
export async function assertFrameLayout(page: Page, shot: ReadmeShot, crop: CropRect | null = null) {
  if (!shot.subjects.length) throw new Error(`${shot.id}: no defining subjects`);
  const frame = crop ?? { x: 0, y: 0, ...shot.viewport };
  const bounds = [];
  for (const selector of shot.subjects) {
    const subject = page.locator(selector).first();
    await subject.waitFor({ state: "visible" });
    const geometry = await subject.evaluate((element) => {
      const rect = (node: Element) => {
        const box = node.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      };
      const clips = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (/(auto|scroll|hidden|clip)/.test(style.overflowX + style.overflowY)) {
          clips.push({ ...rect(parent), clipX: /(auto|scroll|hidden|clip)/.test(style.overflowX), clipY: /(auto|scroll|hidden|clip)/.test(style.overflowY) });
        }
      }
      return { box: rect(element), clips };
    });
    const { box } = geometry;
    const inside = (clip: CropRect, clipX = true, clipY = true) =>
      (!clipX || (box.x >= clip.x - 1 && box.x + box.width <= clip.x + clip.width + 1))
      && (!clipY || (box.y >= clip.y - 1 && box.y + box.height <= clip.y + clip.height + 1));
    if (!inside({ x: 0, y: 0, ...shot.viewport }) || !inside(frame)
      || geometry.clips.some(clip => !inside(clip, clip.clipX, clip.clipY))) {
      throw new Error(`${shot.id}: ${selector} clipped in ${shot.viewport.width}x${shot.viewport.height}: ${JSON.stringify({ ...geometry, frame })}`);
    }
    bounds.push({ selector, ...geometry });
  }
  return bounds;
}

/** The moment every frame's page clock starts from. Each shot opens later
    than the one before, and a page on the real clock read the same
    conversation as 29 minutes old in one frame and 30 in the next. The seed
    dates the lanes in whole minutes; a board reads a clock taken at its first
    render, a few seconds after this moment, and the desktop board steps it
    down to 15 seconds. 82 seconds puts every such age 7 to 25 seconds into its
    minute on both boards, so rounded and floored ages name the same minute. */
export const FRAME_MOMENT_AFTER_SEED_MS = 82_000;

async function captureShots(
  repoRoot: string, baseUrl: string, layout: Layout, captureRoot: string,
  seededAt: number, inputs: ReturnType<typeof readmeCaptureInputs>,
): Promise<void> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN ?? "/usr/bin/google-chrome-stable",
    args: ["--font-render-hinting=none", "--force-color-profile=srgb"],
    ignoreDefaultArgs: ["--hide-scrollbars"],
    env: { ...process.env, TMPDIR: process.env.LLV_CHROME_TMPDIR ?? process.env.TMPDIR },
  });
  const forbidden = forbiddenHostText();
  const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length).split(",");
  const checkLayout = process.argv.includes("--check-layout");
  const evidenceDir = checkLayout ? path.join(captureRoot, "layout") : EVIDENCE_DIR;
  const manifest = [];
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    for (const shot of SHOTS) {
      if (only && !only.includes(shot.id)) continue;
      /* Reduced motion: a running stage keeps its halo and drops the pulse,
         which Chrome prints at another phase than the screen shows. */
      const context = await browser.newContext({ viewport: shot.viewport, deviceScaleFactor: 2, colorScheme: "dark", reducedMotion: "reduce", isMobile: shot.viewport.width < 600, hasTouch: shot.viewport.width < 600 });
      const page = await context.newPage();
      /* Runs from the frame's one moment until the frame is frozen below. The
         working conversations are still touched on the real clock, which the
         server reads them by; a working row draws its turn's elapsed time,
         counted from the seeded records, and no age of the file. */
      await page.clock.install({ time: seededAt + FRAME_MOMENT_AFTER_SEED_MS });
      const recent = new Date(Date.now() - 20_000);
      for (const key of WORKING_CONVERSATIONS) fs.utimesSync(layout.files[key]!.path, recent, recent);
      await page.addInitScript(() => {
        localStorage.setItem("llv_lang", "en");
        localStorage.setItem("llvSound", "0");
      });
      await openTarget(page, baseUrl, shot.target, layout);
      await page.waitForTimeout(2_500);
      if (shot.prepare) await shot.prepare(page);
      await waitForFrameText(page, shot);
      /* The print is taken seconds after the PNG, and a live timer or a
         pulsing dot would read differently in each: stop the page's clock and
         every animation where they stand, so both show one frame. */
      await freezeFrameClock(page);
      await page.evaluate(() => {
        for (const animation of document.getAnimations()) animation.pause();
      });
      /* A phone's overlay scrollbar takes no room and the print never draws
         it, so the screen frame drops its thumb too, leaving the layout as is. */
      /* A desktop scrollbar keeps its room, which the layout check measures,
         and is painted transparent on screen and in the print, so neither
         frame carries the capture browser's track, thumb or arrows. */
      if (shot.viewport.width < 600) await page.addStyleTag({ content: "* { scrollbar-width: none !important; }" });
      else await page.addStyleTag({ content: "* { scrollbar-color: transparent transparent !important; }" });
      await page.waitForTimeout(300);

      const text = await page.evaluate(() => document.body.innerText);
      for (const required of shot.requiredText) {
        if (!text.includes(required)) throw new Error(`${shot.id}: missing text ${JSON.stringify(required)}`);
      }
      for (const absent of [...(shot.absentText ?? []), ...(checkLayout ? [] : forbidden)]) {
        if (text.includes(absent)) throw new Error(`${shot.id}: frame shows ${JSON.stringify(absent)}`);
      }

      // Geometry checks run under arbitrary private scratch paths, which can
      // appear in a stage reader. Publication privacy belongs to full capture.
      const textFindings = checkLayout ? [] : [...sensitiveClasses(text)];
      if (textFindings.length) throw new Error(`${shot.id}: the gate classifies the frame text as ${textFindings.join(", ")}`);

      const crop = shot.crop ? snapCrop(await shot.crop(page), shot.viewport) : null;
      const size = crop ? { width: crop.width, height: crop.height } : shot.viewport;
      const png = path.join(evidenceDir, `${shot.id}.png`);
      if (checkLayout) {
        // Keep the failed frame too, so CI explains the geometry refusal.
        await page.screenshot({ path: png });
        const bounds = await assertFrameLayout(page, shot, crop);
        await assertTextWhole(page, shot, crop);
        fs.writeFileSync(path.join(evidenceDir, `${shot.id}.json`), `${JSON.stringify(bounds, null, 2)}\n`);
        await context.close();
        process.stdout.write(`layout passed ${shot.id}\n`);
        continue;
      }
      await assertTextWhole(page, shot, crop);
      const frame = await page.screenshot({ path: png, ...(crop ? { clip: crop } : {}) });
      // The private screenshot has no publication manifest. Its metadata still
      // passes the same content checks as a published PNG.
      const rasterFindings = [...inspectPaths([png]).keys()].filter(finding => !finding.startsWith("provenance_"));
      if (rasterFindings.length) throw new Error(`${shot.id}: the gate finds ${rasterFindings.join(", ")} in the rendered frame`);
      await page.emulateMedia({ media: "screen", colorScheme: "dark" });
      /* The print is one page the size of the screen: a card that crosses its
         bottom edge must stay on it, where an unbreakable box would move to a
         second page and leave a hole in the first. */
      await page.addStyleTag({ content: "* { break-inside: auto !important; break-before: auto !important; break-after: auto !important; }" });
      /* A board card (`content-visibility: auto`) the screen draws can print
         as skipped. Each card that meets the viewport already has its real
         size, so making it visible keeps its box; cards off screen stay as
         they are. */
      /* The board's scrolling boxes take their height from the viewport, and
         under the seat the print gave the column bodies none. Each one keeps
         the height the screen gave it. */
      await page.evaluate(() => {
        for (const element of document.querySelectorAll<HTMLElement>(".kb *")) {
          const style = getComputedStyle(element);
          if (!/(auto|scroll|hidden)/.test(style.overflowY)) continue;
          const height = element.getBoundingClientRect().height;
          if (height > 0) element.style.setProperty("height", `${height}px`, "important");
        }
      });
      await page.evaluate(() => {
        for (const element of document.querySelectorAll<HTMLElement>(".kb .card")) {
          if (getComputedStyle(element).contentVisibility !== "auto") continue;
          const box = element.getBoundingClientRect();
          if (!(box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth)) continue;
          /* `auto` also contains layout, style and paint; keep that, or the
             card's rows settle a pixel or two away from the screen's. */
          element.style.setProperty("content-visibility", "visible", "important");
          element.style.setProperty("contain", "layout style paint", "important");
        }
      });
      /* An account's open row hangs over its neighbours by negative margins,
         which the print drops: the row grew 9 px and the panel's list, now
         too tall for its fixed height, took a scrollbar. The row keeps the
         height the screen gave it. */
      await page.evaluate(() => {
        for (const element of document.querySelectorAll<HTMLElement>("[data-account-opening]")) {
          element.style.setProperty("height", `${element.getBoundingClientRect().height}px`, "important");
        }
      });
      const halos = await pinGlyphHalosForPrint(page);
      const unmasked = await unmaskRingsForPrint(page);
      if (unmasked.otherMasks.length) process.stdout.write(`${shot.id}: masks left to the render-back check: ${unmasked.otherMasks.join("; ")}\n`);
      const printOptions = {
        width: `${shot.viewport.width}px`,
        height: `${shot.viewport.height}px`,
        printBackground: true,
        pageRanges: "1",
        margin: { top: "0", bottom: "0", left: "0", right: "0" },
      };
      /* The first print of a page drew the board page behind an open
         conversation 260 px off the scroll offset the screen shows; a second
         print of the same page draws it where the screen has it. The first is
         thrown away, and the render-back comparison judges the one kept. */
      await page.pdf(printOptions);
      const pdf = await page.pdf(printOptions);
      /* The vector is drafted in the capture root and reaches the repository
         only once Chrome, rendering it back as a README shows it, draws what
         the PNG shows. */
      const draft = path.join(captureRoot, `${shot.id}.svg`);
      const rasterTiles = pdfToSvg(Buffer.from(pdf), draft, captureRoot);
      const printed = fs.readFileSync(draft, "utf8").slice(0, 600).match(/<svg\b[^>]*\bwidth="([\d.]+)pt" height="([\d.]+)pt"/);
      const expected = [shot.viewport.width * 0.75, shot.viewport.height * 0.75];
      if (!printed || Math.abs(Number(printed[1]) - expected[0]) > 0.01 || Math.abs(Number(printed[2]) - expected[1]) > 0.01) {
        throw new Error(`${shot.id}: Chrome printed a ${printed?.[1]} × ${printed?.[2]} pt page for a ${expected.join(" × ")} pt frame, which draws the vector at another scale than its PNG; pick a viewport it prints exactly (multiples of 8 px do)`);
      }
      if (crop) fs.writeFileSync(draft, cropSvg(fs.readFileSync(draft, "utf8"), crop));
      const svg = fs.readFileSync(draft);
      const rendered = await renderBack(browser, svg, size);
      fs.writeFileSync(path.join(EVIDENCE_DIR, `${shot.id}.svg.png`), rendered);
      const { width, height, difference, heatmap } = await pixelDifference(browser, frame, rendered);
      fs.writeFileSync(path.join(EVIDENCE_DIR, `${shot.id}.diff.png`), heatmap);
      const renderBackVerdict = judgeRenderBack(difference, width, height);
      if (!renderBackVerdict.ok) {
        throw new Error(`${shot.id}: the SVG rendered back differs from its PNG (worst tile at ${renderBackVerdict.worstTile.x},${renderBackVerdict.worstTile.y} device px, mean ${renderBackVerdict.worstTile.mean} over the limit ${RENDER_BACK_TILE_LIMIT}; ${renderBackVerdict.changedTileShare} of tiles changed); see ${draft} and ${EVIDENCE_DIR}/${shot.id}.diff.png`);
      }
      const svgPath = path.join(repoRoot, README_MEDIA_DIR, `${shot.id}.svg`);
      fs.mkdirSync(path.dirname(svgPath), { recursive: true });
      fs.writeFileSync(svgPath, svg);
      manifest.push({
        path: `${shot.id}.svg`,
        description: shot.description,
        viewport: shot.viewport,
        ...(crop ? { crop } : {}),
        colorScheme: "dark",
        rasterTiles,
        renderBack: { worstTileMean: renderBackVerdict.worstTile.mean, changedTileShare: renderBackVerdict.changedTileShare, meanDifference: renderBackVerdict.meanDifference, ringsClipped: unmasked.rings },
        sha256: sha256(svg),
      });
      await context.close();
      process.stdout.write(`captured ${shot.id} → ${png} (render-back worst tile ${renderBackVerdict.worstTile.mean}, ${unmasked.rings} rings clipped, ${halos} halos pinned)\n`);
    }
  } finally {
    await browser.close();
  }
  if (!checkLayout) {
    const outputDir = only ? evidenceDir : path.join(repoRoot, README_MEDIA_DIR);
    writeReadmeCaptureRecord(evidenceDir, outputDir, path.basename(captureRoot), seededAt, inputs, manifest);
  }
}

if (import.meta.main) {
  await main();
}
